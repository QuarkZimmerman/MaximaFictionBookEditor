// FB2 validation: XSD + consistency checks (T044). See mfbe/validator.hpp.
#include "xml/css_rules.hpp"
#include "xml/validator_internal.hpp"
#include "xml/xml_security.hpp"

#include <mfbe/fb2_reader.hpp>
#include <mfbe/image_probe.hpp>
#include <mfbe/log.hpp>
#include <mfbe/node_ids.hpp>
#include <mfbe/platform.hpp>
#include <mfbe/table_grid.hpp>
#include <mfbe/validator.hpp>

#include <climits>
#include <libxml/parser.h>
#include <libxml/tree.h>
#include <libxml/xmlerror.h>
#include <libxml/xmlschemas.h>
#include <libxml/xmlstring.h>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <functional>
#include <mutex>
#include <set>
#include <system_error>
#include <unordered_map>
#include <unordered_set>
#include <utility>

namespace mfbe::validation {
namespace {

namespace fs = std::filesystem;
using model::Severity;
using model::ValidationIssue;
using model::ValidationReport;
using nlohmann::json;

/* ----------------------------------------------------------------------------------------- */
/* Schema cache                                                                               */
/* ----------------------------------------------------------------------------------------- */

struct SchemaCache {
    std::mutex mutex;
    // Serializes one-time XSD compilation for extra worker pool slots without blocking active
    // validations or schema returns.
    std::mutex parse_mutex;
    fs::path dir;
    fs::path main_file;
    bool loaded = false;
    bool schema_ok = false;
    std::uint64_t generation = 0;
    // Pool of compiled xmlSchemaPtr instances so concurrent threads validate in parallel while
    // each xmlSchemaPtr stays owned by a single thread during xmlSchemaValidateDoc.
    std::vector<xmlSchemaPtr> pool;
    std::string error;
    std::vector<std::string> genres;
    GenreCheck genre_check;

    ~SchemaCache() {
        for (xmlSchemaPtr s : pool) {
            xmlSchemaFree(s);
        }
    }
};

SchemaCache& cache() {
    static SchemaCache c;
    return c;
}

bool is_dir(const fs::path& p) {
    std::error_code ec;
    return !p.empty() && fs::is_directory(p, ec);
}

fs::path default_schema_dir() {
    const fs::path exe_dir = platform::executable_dir();
    const fs::path source_dir = platform::path_from_utf8(MFBE_RESOURCES_SOURCE_DIR) / "schema";
    for (const fs::path& candidate : {exe_dir / ".." / "share" / "mfbe" / "resources" / "schema",
                                      exe_dir / "resources" / "schema", source_dir}) {
        if (is_dir(candidate)) {
            std::error_code ec;
            auto canonical = fs::weakly_canonical(candidate, ec);
            return ec ? candidate : canonical;
        }
    }
    return source_dir;
}

struct SchemaErrorWithNode {
    SchemaError error;
    const xmlNode* element_node = nullptr;
    std::string attr_local_name;
};

void collect_schema_error_with_node(void* user_data, const xmlError* error) {
    auto* out = static_cast<std::vector<SchemaErrorWithNode>*>(user_data);
    if (out == nullptr || error == nullptr || error->level == XML_ERR_WARNING) {
        return;
    }
    SchemaErrorWithNode rec;
    SchemaError& e = rec.error;
    e.line = error->line;
    e.column = error->int2;
    e.code = error->code;
    if (error->message != nullptr) {
        e.message = error->message;
        while (!e.message.empty() && (e.message.back() == '\n' || e.message.back() == ' ')) {
            e.message.pop_back();
        }
    }
    if (error->node != nullptr) {
        auto* node = static_cast<xmlNodePtr>(error->node);
        if (node->type == XML_ELEMENT_NODE) {
            rec.element_node = node;
            e.element = reinterpret_cast<const char*>(node->name);
            const long line = xmlGetLineNo(node);
            if (line > 0) {
                e.line = static_cast<int>(line);
            }
            // libxml2 reports attribute-value XSD errors on the owning element node with
            // ", attribute 'name':" in the message; extract the attribute name so column lookup
            // lands on that attribute instead of the element start tag.
            constexpr std::string_view kAttrPrefix = ", attribute '";
            const std::size_t at = e.message.find(kAttrPrefix);
            if (at != std::string::npos) {
                const std::size_t start = at + kAttrPrefix.size();
                const std::size_t end = e.message.find('\'', start);
                if (end != std::string::npos && end > start) {
                    const std::string_view raw_attr(e.message.data() + start, end - start);
                    const std::size_t brace = raw_attr.rfind('}');
                    rec.attr_local_name = std::string(
                        brace == std::string_view::npos ? raw_attr : raw_attr.substr(brace + 1));
                }
            }
        } else if (node->type == XML_ATTRIBUTE_NODE && node->parent != nullptr) {
            rec.element_node = node->parent;
            if (node->name != nullptr) {
                rec.attr_local_name = reinterpret_cast<const char*>(node->name);
            }
            e.element = reinterpret_cast<const char*>(node->parent->name);
            const long line = xmlGetLineNo(node->parent);
            if (line > 0) {
                e.line = static_cast<int>(line);
            }
        }
    }
    if (out->size() < 1000) {
        out->push_back(std::move(rec));
    }
}

void collect_parser_error(void* user_data, const xmlError* error) {
    auto* out = static_cast<std::vector<SchemaError>*>(user_data);
    if (out == nullptr || error == nullptr || error->level == XML_ERR_WARNING) {
        return;
    }
    SchemaError e;
    e.line = error->line;
    e.column = error->int2;
    e.code = error->code;
    if (error->message != nullptr) {
        e.message = error->message;
        while (!e.message.empty() && (e.message.back() == '\n' || e.message.back() == ' ')) {
            e.message.pop_back();
        }
    }
    if (out->size() < 1000) {
        out->push_back(std::move(e));
    }
}

std::string_view local_xml_name(std::string_view qualified) {
    const std::size_t colon = qualified.rfind(':');
    return colon == std::string_view::npos ? qualified : qualified.substr(colon + 1);
}

// Finds the 1-based UTF-16 column of the `occurrence`-th opening tag matching `elem_local` on
// `line` (or its `attr_local` attribute when non-empty). Returns 0 if the tag is not on `line`.
int find_xml_tag_column_in_line(std::string_view line, std::string_view elem_local,
                                std::size_t occurrence, std::string_view attr_local) {
    std::size_t seen = 0;
    std::size_t i = 0;
    const std::size_t n = line.size();
    while (i < n) {
        if (line[i] != '<') {
            ++i;
            continue;
        }
        if (i + 4 <= n && line.compare(i, 4, "<!--") == 0) {
            const std::size_t end = line.find("-->", i + 4);
            i = end == std::string_view::npos ? n : end + 3;
            continue;
        }
        if (i + 9 <= n && line.compare(i, 9, "<![CDATA[") == 0) {
            const std::size_t end = line.find("]]>", i + 9);
            i = end == std::string_view::npos ? n : end + 3;
            continue;
        }
        if (i + 2 <= n && line[i + 1] == '?') {
            const std::size_t end = line.find("?>", i + 2);
            i = end == std::string_view::npos ? n : end + 2;
            continue;
        }
        if (i + 2 <= n && (line[i + 1] == '/' || line[i + 1] == '!')) {
            char quote = '\0';
            std::size_t j = i + 2;
            while (j < n) {
                const char ch = line[j];
                if (quote != '\0') {
                    if (ch == quote) {
                        quote = '\0';
                    }
                } else if (ch == '"' || ch == '\'') {
                    quote = ch;
                } else if (ch == '>') {
                    break;
                }
                ++j;
            }
            i = j < n ? j + 1 : n;
            continue;
        }

        const std::size_t tag_start = i;
        std::size_t name_end = i + 1;
        while (name_end < n) {
            const unsigned char ch = static_cast<unsigned char>(line[name_end]);
            if (std::isspace(ch) != 0 || ch == '/' || ch == '>') {
                break;
            }
            ++name_end;
        }
        const std::string_view raw_name = line.substr(tag_start + 1, name_end - (tag_start + 1));
        if (raw_name.empty()) {
            ++i;
            continue;
        }

        char quote = '\0';
        std::size_t tag_end = name_end;
        while (tag_end < n) {
            const char ch = line[tag_end];
            if (quote != '\0') {
                if (ch == quote) {
                    quote = '\0';
                }
            } else if (ch == '"' || ch == '\'') {
                quote = ch;
            } else if (ch == '>') {
                break;
            }
            ++tag_end;
        }

        if (local_xml_name(raw_name) == elem_local) {
            if (seen == occurrence) {
                if (!attr_local.empty()) {
                    std::size_t a = name_end;
                    while (a < tag_end) {
                        while (a < tag_end &&
                               std::isspace(static_cast<unsigned char>(line[a])) != 0) {
                            ++a;
                        }
                        if (a >= tag_end || line[a] == '/') {
                            break;
                        }
                        const std::size_t attr_start = a;
                        while (a < tag_end &&
                               std::isspace(static_cast<unsigned char>(line[a])) == 0 &&
                               line[a] != '=' && line[a] != '/') {
                            ++a;
                        }
                        const std::string_view attr_name = line.substr(attr_start, a - attr_start);
                        while (a < tag_end &&
                               std::isspace(static_cast<unsigned char>(line[a])) != 0) {
                            ++a;
                        }
                        if (a < tag_end && line[a] == '=') {
                            ++a;
                            while (a < tag_end &&
                                   std::isspace(static_cast<unsigned char>(line[a])) != 0) {
                                ++a;
                            }
                            if (a < tag_end && (line[a] == '"' || line[a] == '\'')) {
                                const char aq = line[a++];
                                while (a < tag_end && line[a] != aq) {
                                    ++a;
                                }
                                if (a < tag_end) {
                                    ++a;
                                }
                            }
                            if (local_xml_name(attr_name) == attr_local) {
                                return 1 + static_cast<int>(
                                               fb2::utf16_length(line.substr(0, attr_start)));
                            }
                        }
                    }
                }
                return 1 + static_cast<int>(fb2::utf16_length(line.substr(0, tag_start)));
            }
            ++seen;
        }
        i = tag_end < n ? tag_end + 1 : n;
    }
    return 0;
}

std::unordered_map<int, std::string_view> extract_xml_lines(
    std::string_view utf8_xml, const std::unordered_set<int>& wanted_lines) {
    std::unordered_map<int, std::string_view> out;
    if (wanted_lines.empty()) {
        return out;
    }
    int max_line = 0;
    for (int ln : wanted_lines) {
        if (ln > max_line) {
            max_line = ln;
        }
    }
    int cur = 1;
    std::size_t start = 0;
    while (start <= utf8_xml.size() && cur <= max_line) {
        const std::size_t nl = utf8_xml.find('\n', start);
        const std::size_t end = nl == std::string_view::npos ? utf8_xml.size() : nl;
        if (wanted_lines.count(cur) != 0) {
            std::size_t trimmed_end = end;
            if (trimmed_end > start && utf8_xml[trimmed_end - 1] == '\r') {
                --trimmed_end;
            }
            out.emplace(cur, utf8_xml.substr(start, trimmed_end - start));
        }
        if (nl == std::string_view::npos) {
            break;
        }
        start = nl + 1;
        ++cur;
    }
    return out;
}

// libxml2's xmlSchemaValidateDoc validates an already-parsed DOM tree, so `error->int2` (column)
// is always 0. Using the exact `error->node` pointer and a single pre-order walk, we resolve the
// 1-based UTF-16 column of the offending tag (or attribute) on its source line.
void resolve_schema_error_columns(xmlDocPtr doc, std::string_view utf8_xml,
                                  std::vector<SchemaErrorWithNode>& collected) {
    if (doc == nullptr || utf8_xml.empty() || collected.empty()) {
        return;
    }
    std::unordered_set<const xmlNode*> targets;
    std::unordered_set<int> target_lines;
    for (const auto& rec : collected) {
        if (rec.error.column <= 0 && rec.error.line > 0 && rec.element_node != nullptr &&
            !rec.error.element.empty()) {
            targets.insert(rec.element_node);
            target_lines.insert(rec.error.line);
        }
    }
    if (targets.empty()) {
        return;
    }

    // Iterative pre-order walk to count same-named elements on each targeted line.
    std::unordered_map<const xmlNode*, std::size_t> occurrence;
    std::unordered_map<int, std::unordered_map<std::string, std::size_t>> counts;
    std::vector<const xmlNode*> stack;
    if (const xmlNode* root = xmlDocGetRootElement(doc); root != nullptr) {
        stack.push_back(root);
    }
    while (!stack.empty()) {
        const xmlNode* cur = stack.back();
        stack.pop_back();
        if (cur->type == XML_ELEMENT_NODE && cur->name != nullptr) {
            const long ln = xmlGetLineNo(cur);
            if (ln > 0 && target_lines.count(static_cast<int>(ln)) != 0) {
                auto& cnt = counts[static_cast<int>(ln)][reinterpret_cast<const char*>(cur->name)];
                if (targets.count(cur) != 0) {
                    occurrence.emplace(cur, cnt);
                }
                ++cnt;
            }
        }
        std::vector<const xmlNode*> children;
        for (const xmlNode* ch = cur->children; ch != nullptr; ch = ch->next) {
            if (ch->type == XML_ELEMENT_NODE) {
                children.push_back(ch);
            }
        }
        for (auto it = children.rbegin(); it != children.rend(); ++it) {
            stack.push_back(*it);
        }
    }

    const auto line_views = extract_xml_lines(utf8_xml, target_lines);
    for (auto& rec : collected) {
        if (rec.error.column > 0 || rec.error.line <= 0 || rec.element_node == nullptr) {
            continue;
        }
        const auto occ_it = occurrence.find(rec.element_node);
        const auto line_it = line_views.find(rec.error.line);
        if (occ_it == occurrence.end() || line_it == line_views.end()) {
            continue;
        }
        const int col = find_xml_tag_column_in_line(line_it->second, rec.error.element,
                                                    occ_it->second, rec.attr_local_name);
        if (col > 0) {
            rec.error.column = col;
        }
    }
}

void load_genres_locked(SchemaCache& c) {
    const fs::path file = c.dir / "FictionBookGenres.xsd";
    std::vector<xml::CollectedError> errors;
    std::string bytes;
    try {
        bytes = fb2::read_file_bytes(file);
    } catch (const fb2::IoFailure&) {
        return;
    }
    xmlDocPtr doc =
        xml::parse_memory(bytes, platform::utf8_from_path(file).c_str(), nullptr, errors);
    if (doc == nullptr) {
        return;
    }
    std::set<std::string> codes;
    std::function<void(xmlNodePtr)> walk = [&](xmlNodePtr node) {
        for (xmlNodePtr el = node; el != nullptr; el = el->next) {
            if (el->type == XML_ELEMENT_NODE) {
                if (xmlStrEqual(el->name, reinterpret_cast<const xmlChar*>("enumeration")) != 0) {
                    xmlChar* value = xmlGetNoNsProp(el, reinterpret_cast<const xmlChar*>("value"));
                    if (value != nullptr) {
                        codes.insert(reinterpret_cast<const char*>(value));
                        xmlFree(value);
                    }
                }
                walk(el->children);
            }
        }
    };
    walk(xmlDocGetRootElement(doc));
    xmlFreeDoc(doc);
    c.genres.assign(codes.begin(), codes.end());
}

xmlSchemaPtr compile_schema(const fs::path& main, std::string& error_out) {
    std::vector<SchemaError> errors;
    // libxml2 reads file names as UTF-8 (wide API on Windows).
    xmlSchemaParserCtxtPtr pctxt = xmlSchemaNewParserCtxt(platform::utf8_from_path(main).c_str());
    if (pctxt == nullptr) {
        error_out = "cannot create schema parser";
        return nullptr;
    }
    xmlSchemaSetParserStructuredErrors(pctxt, collect_parser_error, &errors);
    xmlSchemaPtr compiled = xmlSchemaParse(pctxt);
    xmlSchemaFreeParserCtxt(pctxt);
    if (compiled == nullptr) {
        error_out = errors.empty() ? "schema could not be compiled" : errors.front().message;
    }
    return compiled;
}

// Requires c.mutex held.
void load_locked(SchemaCache& c) {
    if (c.loaded) {
        return;
    }
    c.loaded = true;
    xml::ensure_libxml_initialised();
    if (c.dir.empty()) {
        c.dir = default_schema_dir();
    }
    const fs::path main = c.dir / "FictionBook.xsd";
    std::error_code ec;
    if (!fs::is_regular_file(main, ec)) {
        c.error = "schema not found: " + platform::utf8_from_path(main);
        log::error("core", "validation.schemaMissing", "FictionBook.xsd not found",
                   log::extras({{"path", platform::utf8_from_path(main)}}));
        return;
    }
    std::string compile_error;
    xmlSchemaPtr compiled = nullptr;
    {
        std::lock_guard<std::mutex> parse_lock(c.parse_mutex);
        compiled = compile_schema(main, compile_error);
    }
    if (compiled == nullptr) {
        c.error = compile_error;
        log::error("core", "validation.schemaInvalid", "FictionBook.xsd could not be compiled",
                   log::extras({{"path", platform::utf8_from_path(main)}, {"reason", c.error}}));
        return;
    }
    c.main_file = main;
    c.schema_ok = true;
    c.pool.push_back(compiled);
    load_genres_locked(c);
}

std::string trim_message(std::string message) {
    // libxml2 messages look like "Element '{ns}name': ..."; the namespace URI is noise here.
    const std::string ns = std::string("{") + fb2::kFb2Namespace + "}";
    for (std::size_t pos = message.find(ns); pos != std::string::npos; pos = message.find(ns)) {
        message.erase(pos, ns.size());
    }
    return message;
}

ValidationIssue make_issue(Severity severity, std::string code,
                           std::map<std::string, json> params) {
    ValidationIssue issue;
    issue.severity = severity;
    issue.code = std::move(code);
    issue.params = std::move(params);
    return issue;
}

// Genre check on the parsed XML (title-info / src-title-info children named genre).
void check_genres_in_doc(xmlDocPtr doc, const fb2::LineMap* lines,
                         std::vector<ValidationIssue>& out) {
    xmlNodePtr root = xmlDocGetRootElement(doc);
    if (root == nullptr) {
        return;
    }
    const auto named = [](xmlNodePtr n, const char* name) {
        return n->type == XML_ELEMENT_NODE &&
               xmlStrEqual(n->name, reinterpret_cast<const xmlChar*>(name)) != 0;
    };
    for (xmlNodePtr desc = root->children; desc != nullptr; desc = desc->next) {
        if (!named(desc, "description")) {
            continue;
        }
        for (xmlNodePtr info = desc->children; info != nullptr; info = info->next) {
            if (!named(info, "title-info") && !named(info, "src-title-info")) {
                continue;
            }
            for (xmlNodePtr g = info->children; g != nullptr; g = g->next) {
                if (!named(g, "genre")) {
                    continue;
                }
                xmlChar* content = xmlNodeGetContent(g);
                std::string code = content == nullptr ? "" : reinterpret_cast<const char*>(content);
                xmlFree(content);
                code.erase(code.begin(),
                           std::find_if(code.begin(), code.end(),
                                        [](unsigned char ch) { return std::isspace(ch) == 0; }));
                code.erase(std::find_if(code.rbegin(), code.rend(),
                                        [](unsigned char ch) { return std::isspace(ch) == 0; })
                               .base(),
                           code.end());
                if (!is_known_genre(code)) {
                    ValidationIssue issue =
                        make_issue(Severity::error, "genre.unknown", {{"code", code}});
                    const long line = xmlGetLineNo(g);
                    if (line > 0) {
                        issue.line = static_cast<int>(line);
                        if (lines != nullptr) {
                            issue.nodeId = lines->node_at(static_cast<int>(line));
                        }
                    }
                    out.push_back(std::move(issue));
                }
            }
        }
    }
}

bool is_irregular_table_issue(const ValidationIssue& issue) {
    return issue.code == "table.irregular" && issue.nodeId.has_value();
}

// The document form's lines of table.irregular (feature 006; rpc-api.md §3.2): the line on
// which the writer started the table's `<table`, from its line map. No column: the writer
// starts every structural element on its own line, after its tabs.
void attach_table_lines(std::vector<ValidationIssue>& issues, const fb2::LineMap& lines) {
    std::unordered_map<std::string, int> line_of;
    for (const auto& issue : issues) {
        if (is_irregular_table_issue(issue)) {
            line_of.emplace(*issue.nodeId, 0);
        }
    }
    if (line_of.empty()) {
        return;
    }
    for (const auto& [line, id] : lines.entries) {  // sorted by line: the first one counts
        const auto it = line_of.find(id);
        if (it != line_of.end() && it->second == 0) {
            it->second = line;
        }
    }
    for (auto& issue : issues) {
        if (is_irregular_table_issue(issue)) {
            if (const int line = line_of[*issue.nodeId]; line > 0) {
                issue.line = line;
            }
        }
    }
}

}  // namespace

/* ----------------------------------------------------------------------------------------- */
/* Internal API (validator_internal.hpp)                                                     */
/* ----------------------------------------------------------------------------------------- */

std::vector<SchemaError> schema_validate(xmlDocPtr doc, std::string_view utf8_xml) {
    SchemaCache& c = cache();
    xmlSchemaPtr schema = nullptr;
    fs::path main_file;
    std::uint64_t gen = 0;
    std::vector<SchemaError> errors;
    {
        std::lock_guard<std::mutex> lock(c.mutex);
        load_locked(c);
        if (!c.schema_ok) {
            errors.push_back(SchemaError{0, 0, 0, c.error, ""});
            return errors;
        }
        gen = c.generation;
        main_file = c.main_file;
        if (!c.pool.empty()) {
            schema = c.pool.back();
            c.pool.pop_back();
        }
    }
    if (schema == nullptr) {
        std::string compile_error;
        std::lock_guard<std::mutex> parse_lock(c.parse_mutex);
        schema = compile_schema(main_file, compile_error);
        if (schema == nullptr) {
            errors.push_back(SchemaError{0, 0, 0, compile_error, ""});
            return errors;
        }
    }
    struct SchemaReturn {
        SchemaCache& cache_ref;
        xmlSchemaPtr ptr;
        std::uint64_t generation;
        ~SchemaReturn() {
            if (ptr == nullptr) {
                return;
            }
            std::lock_guard<std::mutex> lock(cache_ref.mutex);
            constexpr std::size_t kMaxPooledSchemas = 32;
            if (cache_ref.generation == generation && cache_ref.pool.size() < kMaxPooledSchemas) {
                cache_ref.pool.push_back(ptr);
            } else {
                xmlSchemaFree(ptr);
            }
        }
    } guard{c, schema, gen};

    xmlSchemaValidCtxtPtr vctxt = xmlSchemaNewValidCtxt(schema);
    if (vctxt == nullptr) {
        errors.push_back(SchemaError{0, 0, 0, "cannot create validation context", ""});
        return errors;
    }
    std::vector<SchemaErrorWithNode> collected;
    xmlSchemaSetValidStructuredErrors(vctxt, collect_schema_error_with_node, &collected);
    const int rc = xmlSchemaValidateDoc(vctxt, doc);
    xmlSchemaFreeValidCtxt(vctxt);
    resolve_schema_error_columns(doc, utf8_xml, collected);
    errors.reserve(collected.size());
    for (auto& rec : collected) {
        errors.push_back(std::move(rec.error));
    }
    if (rc != 0 && errors.empty()) {
        errors.push_back(SchemaError{0, 0, rc, "document is not valid", ""});
    }
    return errors;
}

std::vector<ValidationIssue> to_issues(const std::vector<SchemaError>& errors) {
    std::vector<ValidationIssue> out;
    out.reserve(errors.size());
    for (const auto& e : errors) {
        ValidationIssue issue;
        issue.severity = Severity::error;
        if (e.code == 0 && e.element.empty() && e.line == 0) {
            issue.code = "schema.unavailable";
            issue.params["reason"] = e.message;
        } else {
            issue.code = "schema.invalid";
            issue.params["message"] = trim_message(e.message);
            if (!e.element.empty()) {
                issue.params["element"] = e.element;
            }
            if (e.line > 0) {
                issue.line = e.line;
            }
            if (e.column > 0) {
                issue.column = e.column;
            }
        }
        out.push_back(std::move(issue));
    }
    return out;
}

/* ----------------------------------------------------------------------------------------- */
/* Public API                                                                                */
/* ----------------------------------------------------------------------------------------- */

void set_schema_dir(const fs::path& dir) {
    SchemaCache& c = cache();
    std::lock_guard<std::mutex> lock(c.mutex);
    if (c.loaded && c.dir == dir) {
        return;
    }
    ++c.generation;
    for (xmlSchemaPtr s : c.pool) {
        xmlSchemaFree(s);
    }
    c.pool.clear();
    c.main_file.clear();
    c.schema_ok = false;
    c.loaded = false;
    c.error.clear();
    c.genres.clear();
    c.dir = dir;
}

fs::path schema_dir() {
    SchemaCache& c = cache();
    std::lock_guard<std::mutex> lock(c.mutex);
    if (c.dir.empty()) {
        c.dir = default_schema_dir();
    }
    return c.dir;
}

bool schema_ready(std::string* error) {
    SchemaCache& c = cache();
    std::lock_guard<std::mutex> lock(c.mutex);
    load_locked(c);
    if (error != nullptr) {
        *error = c.error;
    }
    return c.schema_ok;
}

const std::vector<std::string>& schema_genres() {
    SchemaCache& c = cache();
    std::lock_guard<std::mutex> lock(c.mutex);
    load_locked(c);
    return c.genres;
}

void set_genre_validator(GenreCheck check) {
    SchemaCache& c = cache();
    std::lock_guard<std::mutex> lock(c.mutex);
    c.genre_check = std::move(check);
}

bool is_known_genre(const std::string& code) {
    SchemaCache& c = cache();
    GenreCheck check;
    {
        std::lock_guard<std::mutex> lock(c.mutex);
        load_locked(c);
        check = c.genre_check;
        if (!check) {
            return std::binary_search(c.genres.begin(), c.genres.end(), code);
        }
    }
    return check(code);
}

void finalize_report(ValidationReport& report) {
    std::stable_sort(report.issues.begin(), report.issues.end(),
                     [](const ValidationIssue& a, const ValidationIssue& b) {
                         return a.line.value_or(INT_MAX) < b.line.value_or(INT_MAX);
                     });
    report.errorCount = 0;
    report.warningCount = 0;
    for (const auto& issue : report.issues) {
        if (issue.severity == Severity::error) {
            ++report.errorCount;
        } else {
            ++report.warningCount;
        }
    }
}

// `…N bytes…` placeholders (Source view / elided serialisation) are not base64: validate the
// element as if it were empty, which xs:base64Binary accepts.
void blank_binary_placeholders(xmlDocPtr doc) {
    xmlNodePtr root = xmlDocGetRootElement(doc);
    if (root == nullptr) {
        return;
    }
    static const std::string kEllipsis = "\xE2\x80\xA6";
    for (xmlNodePtr c = root->children; c != nullptr; c = c->next) {
        if (c->type != XML_ELEMENT_NODE ||
            xmlStrEqual(c->name, reinterpret_cast<const xmlChar*>("binary")) == 0) {
            continue;
        }
        xmlChar* content = xmlNodeGetContent(c);
        if (content == nullptr) {
            continue;
        }
        std::string text(reinterpret_cast<const char*>(content));
        xmlFree(content);
        const std::size_t first = text.find_first_not_of(" \t\r\n");
        if (first != std::string::npos && text.compare(first, kEllipsis.size(), kEllipsis) == 0 &&
            text.find(" bytes" + kEllipsis, first) != std::string::npos) {
            xmlNodeSetContent(c, reinterpret_cast<const xmlChar*>(""));
        }
    }
}

ValidationReport validate_xml_text(std::string_view utf8_xml, const fb2::LineMap* lines) {
    const auto started = std::chrono::steady_clock::now();
    ValidationReport report;
    std::vector<xml::CollectedError> parse_errors;
    xmlDocPtr doc = xml::parse_memory(utf8_xml, nullptr, "UTF-8", parse_errors);
    if (doc != nullptr) {
        blank_binary_placeholders(doc);
    }
    if (doc == nullptr) {
        const xml::CollectedError e = xml::primary_error(parse_errors);
        ValidationIssue issue =
            make_issue(Severity::error, "xml.notWellFormed", {{"message", e.message}});
        if (e.line > 0) {
            issue.line = e.line;
        }
        if (e.column > 0) {
            issue.column = e.column;
        }
        report.issues.push_back(std::move(issue));
    } else {
        for (const auto& e : schema_validate(doc, utf8_xml)) {
            // Genre enumeration violations are replaced by the effective-list check below.
            if (e.element == "genre" && e.code == XML_SCHEMAV_CVC_ENUMERATION_VALID) {
                continue;
            }
            std::vector<ValidationIssue> converted = to_issues({e});
            for (auto& issue : converted) {
                if (issue.line && lines != nullptr) {
                    issue.nodeId = lines->node_at(*issue.line);
                }
                report.issues.push_back(std::move(issue));
            }
        }
        check_genres_in_doc(doc, lines, report.issues);
        xmlFreeDoc(doc);
    }
    finalize_report(report);
    report.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            std::chrono::steady_clock::now() - started)
                            .count();
    return report;
}

std::vector<ValidationIssue> consistency_issues(const model::Document& document,
                                                const BinaryStore* store) {
    std::vector<ValidationIssue> out;
    std::set<std::string> ids;
    if (store != nullptr) {
        for (const auto& id : store->ids()) {
            ids.insert(id);
        }
    }
    const auto collect_cover_ids = [&](const model::TitleInfo& info) {
        for (const auto& ref : info.coverpage) {
            if (ref.id && !ref.id->empty()) {
                ids.insert(*ref.id);
            }
        }
    };
    collect_cover_ids(document.description.titleInfo);
    if (document.description.srcTitleInfo) {
        collect_cover_ids(*document.description.srcTitleInfo);
    }
    model::visit_nodes(document, [&](const model::Node& node, const std::string&) {
        if (auto id = node.attr_string("id"); id && !id->empty()) {
            ids.insert(*id);
        }
        return true;
    });

    const auto image_issue = [&](const std::string& href, const std::optional<std::string>& node_id,
                                 const std::optional<std::string>& path) {
        std::optional<ValidationIssue> issue;
        if (href.empty()) {
            issue = make_issue(Severity::warning, "image.emptyHref", {});
        } else if (href[0] == '#') {
            const std::string id = href.substr(1);
            if (store == nullptr || !store->contains(id)) {
                issue = make_issue(Severity::warning, "image.missingBinary", {{"href", href}});
            }
        } else {
            issue = make_issue(Severity::warning, "image.externalHref", {{"href", href}});
        }
        if (issue) {
            issue->nodeId = node_id;
            issue->path = path;
            out.push_back(std::move(*issue));
        }
    };

    const auto cover_issues = [&](const model::TitleInfo& info, const char* where) {
        for (const auto& ref : info.coverpage) {
            image_issue(ref.href, std::nullopt, std::string(where) + "/coverpage");
        }
    };
    cover_issues(document.description.titleInfo, "title-info");
    if (document.description.srcTitleInfo) {
        cover_issues(*document.description.srcTitleInfo, "src-title-info");
    }

    model::visit_nodes(document, [&](const model::Node& node, const std::string& path) {
        if (node.type == "image" || node.type == "inline-image") {
            image_issue(node.attr_string("href").value_or(""), node.node_id(), path);
        }
        // Every table of the bodies, both annotations and the history whose grid is not
        // regular (feature 006, FR-062; contracts/document-model.md §4), with its summary.
        if (node.type == "table") {
            const tables::GridAnalysis grid = tables::analyse(node);
            if (!grid.regular()) {
                ValidationIssue issue = make_issue(Severity::warning, "table.irregular",
                                                   tables::irregularity_params(grid, node));
                issue.nodeId = node.node_id();
                issue.path = path;
                out.push_back(std::move(issue));
            }
        }
        // The link marks of every inline child: text, inline images and inline raw XML
        // (feature 006, FR-067), one warning per such node.
        for (const model::Node& child : node.content) {
            for (const model::Mark& mark : child.marks) {
                if (mark.type != "link" || !mark.attrs.is_object() ||
                    !mark.attrs.contains("href") || !mark.attrs["href"].is_string()) {
                    continue;
                }
                const std::string href = mark.attrs["href"].get<std::string>();
                if (href.size() > 1 && href[0] == '#' && !ids.count(href.substr(1))) {
                    ValidationIssue issue =
                        make_issue(Severity::warning, "link.dangling", {{"href", href}});
                    issue.nodeId = node.node_id();
                    issue.path = path;
                    out.push_back(std::move(issue));
                }
            }
        }
        return true;
    });

    if (store != nullptr) {
        for (const auto& meta : store->list()) {
            if (meta.referenceCount == 0) {
                out.push_back(
                    make_issue(Severity::warning, "binary.unreferenced", {{"id", meta.id}}));
            }
            if (store->is_raw_text(meta.id)) {
                out.push_back(
                    make_issue(Severity::warning, "binary.invalidBase64", {{"id", meta.id}}));
            } else if (!meta.decodable) {
                out.push_back(make_issue(Severity::warning, "binary.notImage",
                                         {{"id", meta.id}, {"contentType", meta.contentType}}));
            } else if (meta.willConvert) {
                out.push_back(make_issue(Severity::warning, "binary.willConvert",
                                         {{"id", meta.id}, {"contentType", meta.contentType}}));
            }
        }
    }

    const auto required = [&](bool empty, const char* element) {
        if (empty) {
            out.push_back(
                make_issue(Severity::warning, "description.emptyRequired", {{"element", element}}));
        }
    };
    const model::Description& d = document.description;
    required(d.titleInfo.bookTitle.empty(), "book-title");
    required(d.titleInfo.lang.empty(), "lang");
    required(d.documentInfo.id.empty(), "id");
    // Feature 011 (D3, FR-004): a warning like the empty book title's when no author of the book
    // has a name or a nickname - the empty author the schema allows is valid, not complete.
    const auto filled = [](const std::optional<std::string>& value) {
        return value && value->find_first_not_of(" \t\r\n") != std::string::npos;
    };
    const bool named_author = std::any_of(d.titleInfo.authors.begin(), d.titleInfo.authors.end(),
                                          [&](const model::Person& p) {
                                              return filled(p.firstName) || filled(p.middleName) ||
                                                     filled(p.lastName) || filled(p.nickname);
                                          });
    if (!named_author) {
        out.push_back(make_issue(Severity::warning, "description.emptyAuthor", {}));
    }
    required(d.documentInfo.version.empty(), "version");
    required(d.documentInfo.date.text.empty() &&
                 !(d.documentInfo.date.value && !d.documentInfo.date.value->empty()),
             "date");
    // Feature 011 (US8, contracts/styles.md §3): conflicting and unreadable stylesheets.
    auto styles = css::style_issues(document.stylesheets);
    out.insert(out.end(), std::make_move_iterator(styles.begin()),
               std::make_move_iterator(styles.end()));
    return out;
}

ValidationReport validate_document(const model::Document& document, const BinaryStore* store,
                                   const std::string& xlink_prefix) {
    const auto started = std::chrono::steady_clock::now();
    fb2::WriteOptions options;
    options.elide_binaries = true;
    options.xlink_prefix = xlink_prefix;
    const fb2::WriteResult written = fb2::write_document(document, store, options);
    ValidationReport report = validate_xml_text(written.text, &written.lines);
    for (auto& issue : report.issues) {
        if (issue.nodeId && !issue.path) {
            const std::string path = model::node_path(document, *issue.nodeId);
            if (!path.empty()) {
                issue.path = path;
            }
        }
    }
    auto extra = consistency_issues(document, store);
    attach_table_lines(extra, written.lines);
    report.issues.insert(report.issues.end(), std::make_move_iterator(extra.begin()),
                         std::make_move_iterator(extra.end()));
    finalize_report(report);
    report.durationMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                            std::chrono::steady_clock::now() - started)
                            .count();
    return report;
}

void attach_table_positions(std::vector<ValidationIssue>& issues, const fb2::PositionMap& positions,
                            std::string_view text) {
    // The tables' start tags in text order, so that one pass over the text finds every line.
    std::vector<std::pair<std::size_t, ValidationIssue*>> tags;
    for (auto& issue : issues) {
        if (!is_irregular_table_issue(issue)) {
            continue;
        }
        const fb2::PositionEntry* entry = positions.find(*issue.nodeId);
        if (entry != nullptr && entry->tagBegin < text.size()) {
            tags.emplace_back(entry->tagBegin, &issue);
        }
    }
    std::stable_sort(tags.begin(), tags.end(),
                     [](const auto& a, const auto& b) { return a.first < b.first; });
    int line = 1;
    std::size_t line_start = 0;
    for (const auto& [offset, issue] : tags) {
        // The line feeds between the previous tag's line and this tag.
        while (true) {
            const std::size_t feed = text.find('\n', line_start);
            if (feed == std::string_view::npos || feed >= offset) {
                break;
            }
            ++line;
            line_start = feed + 1;
        }
        issue->line = line;
        issue->column =
            1 + static_cast<int>(fb2::utf16_length(text.substr(line_start, offset - line_start)));
    }
}

}  // namespace mfbe::validation
