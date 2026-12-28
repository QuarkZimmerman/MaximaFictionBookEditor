// Feature 025 (T044; contracts/project-format.md §1.1):
// Structured UTF-8 XML serializer and hardened libxml2 (`XML_PARSE_NONET`) parser for
// `.fb2ocr` `project.xml`.
#include "xml/xml_security.hpp"

#include <mfbe/ocr_project.hpp>

#include <libxml/tree.h>

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <sstream>
#include <string>
#include <string_view>

namespace mfbe::ocr_project {
namespace {

constexpr const char* kProjectNs = "urn:mfbe:ocr-project:4";

// Strips ASCII control chars disallowed by XML 1.0 (preserving \t, \n, \r).
std::string sanitize_xml10(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        const unsigned char u = static_cast<unsigned char>(c);
        if (u >= 0x20u || u == 0x09u || u == 0x0Au || u == 0x0Du) {
            out.push_back(c);
        }
    }
    return out;
}

std::string escape_text_preserving_lf(std::string_view s) {
    const std::string clean = sanitize_xml10(s);
    const std::string base = xml::escape_text(clean);
    std::string out;
    out.reserve(base.size());
    for (char c : base) {
        if (c == '\n') {
            out += "&#10;";
        } else {
            out.push_back(c);
        }
    }
    return out;
}

std::string fmt_double(double v) {
    if (!std::isfinite(v)) {
        return "0";
    }
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%.6f", v);
    std::string s(buf);
    while (s.size() > 1 && s.back() == '0') {
        s.pop_back();
    }
    if (!s.empty() && s.back() == '.') {
        s.pop_back();
    }
    if (s == "-0") {
        s = "0";
    }
    return s;
}

std::string bool_str(bool v) {
    return v ? "true" : "false";
}

bool name_eq(const xmlChar* a, const char* b) {
    return a != nullptr && std::strcmp(reinterpret_cast<const char*>(a), b) == 0;
}

std::optional<std::string> get_attr(xmlNodePtr node, const char* name) {
    xmlChar* raw = xmlGetProp(node, reinterpret_cast<const xmlChar*>(name));
    if (raw == nullptr) {
        return std::nullopt;
    }
    std::string val(reinterpret_cast<const char*>(raw));
    xmlFree(raw);
    return val;
}

std::string get_attr_str(xmlNodePtr node, const char* name, std::string fallback = {}) {
    if (auto v = get_attr(node, name)) {
        return *v;
    }
    return fallback;
}

int get_attr_int(xmlNodePtr node, const char* name, int fallback = 0) {
    auto v = get_attr(node, name);
    if (!v || v->empty()) {
        return fallback;
    }
    int out = fallback;
    const auto [ptr, ec] = std::from_chars(v->data(), v->data() + v->size(), out);
    return ec == std::errc{} && ptr == v->data() + v->size() ? out : fallback;
}

double get_attr_double(xmlNodePtr node, const char* name, double fallback = 0.0) {
    auto v = get_attr(node, name);
    if (!v || v->empty()) {
        return fallback;
    }
    char* end = nullptr;
    const double d = std::strtod(v->c_str(), &end);
    if (end == v->c_str() || !std::isfinite(d)) {
        return fallback;
    }
    return d;
}

bool get_attr_bool(xmlNodePtr node, const char* name, bool fallback = false) {
    auto v = get_attr(node, name);
    if (!v) {
        return fallback;
    }
    if (*v == "true" || *v == "1") {
        return true;
    }
    if (*v == "false" || *v == "0") {
        return false;
    }
    return fallback;
}

bool is_safe_xml_source_entry(std::string_view name) {
    if (name.empty() || name == "project.xml" || name.front() == '/' || name.front() == '\\' ||
        name.back() == '/') {
        return false;
    }
    if (name.find('\0') != std::string_view::npos || name.find('\\') != std::string_view::npos) {
        return false;
    }
    std::size_t pos = 0;
    while (pos <= name.size()) {
        const std::size_t slash = name.find('/', pos);
        const std::string_view seg = name.substr(
            pos, slash == std::string_view::npos ? std::string_view::npos : slash - pos);
        if (seg.empty() || seg == "." || seg == "..") {
            return false;
        }
        if (slash == std::string_view::npos) {
            break;
        }
        pos = slash + 1;
    }
    return true;
}

std::string node_text_content(xmlNodePtr node) {
    xmlChar* raw = xmlNodeGetContent(node);
    if (raw == nullptr) {
        return {};
    }
    std::string s(reinterpret_cast<const char*>(raw));
    xmlFree(raw);
    return s;
}

}  // namespace

std::string serialize_project_xml(const OcrProjectDocument& input_doc) {
    OcrProjectDocument doc = input_doc;
    doc.schema_version = kProjectSchemaVersion;
    normalize_project(doc);

    std::string out;
    out.reserve(4096 + doc.pages.size() * 512);
    out += "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n";
    out += "<fb2ocr-project version=\"" + std::to_string(doc.schema_version) + "\" xmlns=\"" +
           kProjectNs + "\"";
    if (!doc.source_file_name.empty()) {
        out +=
            " source-name=\"" + xml::escape_attribute(sanitize_xml10(doc.source_file_name)) + "\"";
    }
    if (!doc.default_language.empty()) {
        out += " default-language=\"" +
               xml::escape_attribute(sanitize_xml10(doc.default_language)) + "\"";
    }
    out += ">\n";

    if (doc.cover.has_value()) {
        out += "  <cover kind=\"" + xml::escape_attribute(doc.cover->kind) + "\" page-id=\"" +
               xml::escape_attribute(doc.cover->page_id) + "\"";
        if (doc.cover->kind == "area" && !doc.cover->area_id.empty()) {
            out += " area-id=\"" + xml::escape_attribute(doc.cover->area_id) + "\"";
        }
        out += " apply-page-cleanup=\"" + bool_str(doc.cover->apply_page_cleanup) + "\"/>\n";
    }

    if (!doc.description_xml.empty()) {
        out += "  <description-xml>" + xml::escape_text(sanitize_xml10(doc.description_xml)) +
               "</description-xml>\n";
    }

    if (!doc.trained_fonts.empty()) {
        out += "  <trained-fonts";
        if (!doc.default_trained_font_id.empty()) {
            out += " default-font-id=\"" +
                   xml::escape_attribute(sanitize_xml10(doc.default_trained_font_id)) + "\"";
        }
        if (!doc.default_trained_font_ids.empty()) {
            std::string joined_ids;
            for (std::size_t i = 0; i < doc.default_trained_font_ids.size(); ++i) {
                if (i > 0) {
                    joined_ids.push_back(',');
                }
                joined_ids += doc.default_trained_font_ids[i];
            }
            out +=
                " default-font-ids=\"" + xml::escape_attribute(sanitize_xml10(joined_ids)) + "\"";
        }
        out += ">\n";
        for (const auto& font : doc.trained_fonts) {
            out += "    <font id=\"" + xml::escape_attribute(sanitize_xml10(font.id)) +
                   "\" name=\"" + xml::escape_attribute(sanitize_xml10(font.name)) +
                   "\" base-language=\"" +
                   xml::escape_attribute(sanitize_xml10(font.base_language)) + "\"";
            if (font.has_model && !font.model_entry.empty()) {
                out += " model-entry=\"" + xml::escape_attribute(sanitize_xml10(font.model_entry)) +
                       "\"";
            }
            out += " iteration=\"" + std::to_string(font.iteration) + "\" baseline-cer=\"" +
                   fmt_double(font.baseline_cer) + "\" trained-cer=\"" +
                   fmt_double(font.trained_cer) + "\">\n";
            if (!font.samples.empty()) {
                out += "      <samples>\n";
                for (const auto& line : font.samples) {
                    out += "        <line id=\"" + xml::escape_attribute(sanitize_xml10(line.id)) +
                           "\"";
                    if (!line.page_id.empty()) {
                        out += " page-id=\"" + xml::escape_attribute(sanitize_xml10(line.page_id)) +
                               "\"";
                    }
                    if (!line.area_id.empty()) {
                        out += " area-id=\"" + xml::escape_attribute(sanitize_xml10(line.area_id)) +
                               "\"";
                    }
                    out += " x=\"" + fmt_double(line.rect.x) + "\" y=\"" + fmt_double(line.rect.y) +
                           "\" w=\"" + fmt_double(line.rect.w) + "\" h=\"" +
                           fmt_double(line.rect.h) + "\" image-entry=\"" +
                           xml::escape_attribute(sanitize_xml10(line.image_entry)) +
                           "\" status=\"" + xml::escape_attribute(line.status) +
                           "\" manual-crop=\"" + bool_str(line.manual_crop) + "\">\n";
                    out += "          <text>" + xml::escape_text(sanitize_xml10(line.text)) +
                           "</text>\n";
                    if (!line.raw_ocr_text.empty()) {
                        out += "          <raw-ocr>" +
                               xml::escape_text(sanitize_xml10(line.raw_ocr_text)) + "</raw-ocr>\n";
                    }
                    if (!line.styles.empty()) {
                        out += "          <styles>\n";
                        for (const auto& sp : line.styles) {
                            out += "            <span start=\"" + std::to_string(sp.start) +
                                   "\" end=\"" + std::to_string(sp.end) + "\" style=\"" +
                                   xml::escape_attribute(sp.style) + "\"/>\n";
                        }
                        out += "          </styles>\n";
                    }
                    out += "        </line>\n";
                }
                out += "      </samples>\n";
            }
            if (!font.history.empty()) {
                out += "      <history>\n";
                for (const auto& r : font.history) {
                    out += "        <round iteration=\"" + std::to_string(r.iteration) +
                           "\" timestamp=\"" + xml::escape_attribute(sanitize_xml10(r.timestamp)) +
                           "\" started-from=\"" + xml::escape_attribute(r.started_from) +
                           "\" preset=\"" + xml::escape_attribute(r.preset) + "\" steps-run=\"" +
                           std::to_string(r.steps_run) + "\" train-lines=\"" +
                           std::to_string(r.train_lines) + "\" eval-lines=\"" +
                           std::to_string(r.eval_lines) + "\" baseline-cer=\"" +
                           fmt_double(r.baseline_cer) + "\" trained-cer=\"" +
                           fmt_double(r.trained_cer) + "\"/>\n";
                }
                out += "      </history>\n";
            }
            if (font.style_calibration.has_value()) {
                const auto& cal = *font.style_calibration;
                out += "      <style-calibration";
                if (cal.normal_slant_deg.has_value()) {
                    out += " normal-slant-deg=\"" + fmt_double(*cal.normal_slant_deg) + "\"";
                }
                if (cal.italic_slant_deg.has_value()) {
                    out += " italic-slant-deg=\"" + fmt_double(*cal.italic_slant_deg) + "\"";
                }
                if (cal.italic_slant_threshold_deg.has_value()) {
                    out += " italic-slant-threshold-deg=\"" +
                           fmt_double(*cal.italic_slant_threshold_deg) + "\"";
                }
                if (cal.normal_stroke_width_px.has_value()) {
                    out += " normal-stroke-width-px=\"" + fmt_double(*cal.normal_stroke_width_px) +
                           "\"";
                }
                if (cal.bold_stroke_width_px.has_value()) {
                    out +=
                        " bold-stroke-width-px=\"" + fmt_double(*cal.bold_stroke_width_px) + "\"";
                }
                if (cal.bold_stroke_ratio.has_value()) {
                    out += " bold-stroke-ratio=\"" + fmt_double(*cal.bold_stroke_ratio) + "\"";
                }
                if (cal.sup_max_height_ratio.has_value()) {
                    out +=
                        " sup-max-height-ratio=\"" + fmt_double(*cal.sup_max_height_ratio) + "\"";
                }
                if (cal.sup_baseline_lift_ratio.has_value()) {
                    out += " sup-baseline-lift-ratio=\"" +
                           fmt_double(*cal.sup_baseline_lift_ratio) + "\"";
                }
                if (cal.sub_max_height_ratio.has_value()) {
                    out +=
                        " sub-max-height-ratio=\"" + fmt_double(*cal.sub_max_height_ratio) + "\"";
                }
                if (cal.sub_baseline_drop_ratio.has_value()) {
                    out += " sub-baseline-drop-ratio=\"" +
                           fmt_double(*cal.sub_baseline_drop_ratio) + "\"";
                }
                if (cal.has_sample_counts) {
                    out += " count-normal=\"" + std::to_string(cal.count_normal) +
                           "\" count-italic=\"" + std::to_string(cal.count_italic) +
                           "\" count-bold=\"" + std::to_string(cal.count_bold) + "\" count-sup=\"" +
                           std::to_string(cal.count_sup) + "\" count-sub=\"" +
                           std::to_string(cal.count_sub) + "\"";
                }
                out += "/>\n";
            }
            out += "    </font>\n";
        }
        out += "  </trained-fonts>\n";
    }

    const bool has_non_default_accuracy =
        !doc.accuracy.include_global_words || !doc.accuracy.apply_global_rules ||
        !doc.accuracy.suppressed_global_rule_ids.empty() || !doc.accuracy.words.empty() ||
        !doc.accuracy.rules.empty();
    if (has_non_default_accuracy) {
        out += "  <accuracy include-global-words=\"" + bool_str(doc.accuracy.include_global_words) +
               "\" apply-global-rules=\"" + bool_str(doc.accuracy.apply_global_rules) + "\">\n";
        if (!doc.accuracy.suppressed_global_rule_ids.empty()) {
            out += "    <suppressed-global-rules>\n";
            for (const auto& rid : doc.accuracy.suppressed_global_rule_ids) {
                out +=
                    "      <rule-ref id=\"" + xml::escape_attribute(sanitize_xml10(rid)) + "\"/>\n";
            }
            out += "    </suppressed-global-rules>\n";
        }
        if (!doc.accuracy.words.empty()) {
            out += "    <words>\n";
            for (const auto& w : doc.accuracy.words) {
                out += "      <word>" + xml::escape_text(sanitize_xml10(w)) + "</word>\n";
            }
            out += "    </words>\n";
        }
        if (!doc.accuracy.rules.empty()) {
            out += "    <substitutions>\n";
            for (const auto& rule : doc.accuracy.rules) {
                out += "      <rule id=\"" + xml::escape_attribute(sanitize_xml10(rule.id)) +
                       "\" match-case=\"" + bool_str(rule.match_case) + "\" regex=\"" +
                       bool_str(rule.regex) + "\" enabled=\"" + bool_str(rule.enabled) + "\">\n";
                out += "        <find>" + escape_text_preserving_lf(rule.find) + "</find>\n";
                out +=
                    "        <replace>" + escape_text_preserving_lf(rule.replace) + "</replace>\n";
                out += "      </rule>\n";
            }
            out += "    </substitutions>\n";
        }
        out += "  </accuracy>\n";
    }

    out += "  <pages>\n";
    for (const auto& page : doc.pages) {
        out += "    <page id=\"" + xml::escape_attribute(page.id) + "\" image=\"" +
               xml::escape_attribute(sanitize_xml10(page.image_entry)) + "\"";
        if (page.has_embedded_text && !page.text_entry.empty()) {
            out += " text=\"" + xml::escape_attribute(sanitize_xml10(page.text_entry)) + "\"";
        }
        if (page.width_px > 0) {
            out += " width=\"" + std::to_string(page.width_px) + "\"";
        }
        if (page.height_px > 0) {
            out += " height=\"" + std::to_string(page.height_px) + "\"";
        }
        out += " dpi=\"" + std::to_string(page.dpi) + "\" ignored=\"" + bool_str(page.ignored) +
               "\">\n";
        out += "      <transform rotation-cw=\"" + std::to_string(page.transform.rotation_cw) +
               "\" skew-deg=\"" + fmt_double(page.transform.skew_deg) + "\" crop-left=\"" +
               fmt_double(page.transform.crop.left) + "\" crop-top=\"" +
               fmt_double(page.transform.crop.top) + "\" crop-right=\"" +
               fmt_double(page.transform.crop.right) + "\" crop-bottom=\"" +
               fmt_double(page.transform.crop.bottom) + "\"/>\n";
        out += "      <cleanup background-norm=\"" + bool_str(page.cleanup.background_norm) +
               "\" despeckle=\"" + bool_str(page.cleanup.despeckle) + "\" brightness=\"" +
               std::to_string(page.cleanup.brightness) + "\" contrast=\"" +
               std::to_string(page.cleanup.contrast) + "\" invert=\"" +
               bool_str(page.cleanup.invert) + "\" adaptive-binarize=\"" +
               bool_str(page.cleanup.adaptive_binarize) + "\" binarize-threshold=\"" +
               std::to_string(page.cleanup.binarize_threshold) + "\" stroke-weight=\"" +
               std::to_string(page.cleanup.stroke_weight) + "\"/>\n";

        if (page.areas.empty()) {
            out += "      <areas/>\n";
        } else {
            out += "      <areas>\n";
            for (const auto& a : page.areas) {
                out += "        <area id=\"" + xml::escape_attribute(a.id) + "\" type=\"" +
                       xml::escape_attribute(a.type) + "\" order=\"" + std::to_string(a.order) +
                       "\" x=\"" + fmt_double(a.rect.x) + "\" y=\"" + fmt_double(a.rect.y) +
                       "\" w=\"" + fmt_double(a.rect.w) + "\" h=\"" + fmt_double(a.rect.h) + "\"";
                if (a.type == "text" || a.type == "notes") {
                    out += " language=\"" + xml::escape_attribute(a.language) + "\"";
                }
                if (a.type == "text") {
                    out += " section-title=\"" + bool_str(a.section_title) + "\"";
                    if (!a.semantic_role.empty() && a.semantic_role != "body") {
                        out += " semantic-role=\"" + xml::escape_attribute(a.semantic_role) + "\"";
                    }
                    if (a.role_user_edited) {
                        out += " role-user-edited=\"true\"";
                    }
                }
                if (a.type == "image") {
                    out += " apply-page-cleanup=\"" + bool_str(a.apply_page_cleanup) + "\"";
                }
                if (!a.recognition.has_value()) {
                    out += "/>\n";
                } else {
                    const auto& rec = *a.recognition;
                    out += ">\n";
                    out += "          <recognition source=\"" + xml::escape_attribute(rec.source) +
                           "\" detected-lang=\"" + xml::escape_attribute(rec.detected_lang) +
                           "\" user-edited=\"" + bool_str(rec.user_edited) + "\" stale=\"" +
                           bool_str(rec.stale) + "\">\n";
                    out += "            <text>" + escape_text_preserving_lf(rec.text) + "</text>\n";
                    if (!rec.uncertain_words.empty()) {
                        out += "            <uncertain>\n";
                        for (const auto& w : rec.uncertain_words) {
                            out += "              <word start=\"" + std::to_string(w.start) +
                                   "\" end=\"" + std::to_string(w.end) + "\" conf=\"" +
                                   std::to_string(w.conf) + "\"";
                            if (w.box.has_value()) {
                                out += " x=\"" + fmt_double(w.box->x) + "\" y=\"" +
                                       fmt_double(w.box->y) + "\" w=\"" + fmt_double(w.box->w) +
                                       "\" h=\"" + fmt_double(w.box->h) + "\"";
                            }
                            out += "/>\n";
                        }
                        out += "            </uncertain>\n";
                    }
                    if (!rec.styles.empty()) {
                        out += "            <styles>\n";
                        for (const auto& sp : rec.styles) {
                            out += "              <span start=\"" + std::to_string(sp.start) +
                                   "\" end=\"" + std::to_string(sp.end) + "\" style=\"" +
                                   xml::escape_attribute(sp.style) + "\"/>\n";
                        }
                        out += "            </styles>\n";
                    }
                    out += "          </recognition>\n";
                    out += "        </area>\n";
                }
            }
            out += "      </areas>\n";
        }
        out += "    </page>\n";
    }
    out += "  </pages>\n";
    out += "</fb2ocr-project>\n";
    return out;
}

XmlParseResult parse_project_xml(std::string_view xml_bytes) {
    XmlParseResult res;
    if (xml_bytes.empty()) {
        res.error = "project.xml is empty";
        return res;
    }

    std::vector<xml::CollectedError> errors;
    xmlDocPtr dom = xml::parse_memory(xml_bytes, "project.xml", "utf-8", errors, nullptr, nullptr,
                                      /*recover=*/false);
    if (dom == nullptr) {
        const auto primary = xml::primary_error(errors);
        res.error = primary.message.empty() ? "project.xml is malformed" : primary.message;
        return res;
    }
    struct DocGuard {
        xmlDocPtr d;
        ~DocGuard() { xmlFreeDoc(d); }
    } guard{dom};

    xmlNodePtr root = xmlDocGetRootElement(dom);
    if (root == nullptr || !name_eq(root->name, "fb2ocr-project")) {
        res.error = "root element must be <fb2ocr-project>";
        return res;
    }

    const int version = get_attr_int(root, "version", 0);
    res.loaded_schema_version = version;
    if (version <= 0) {
        res.error = "missing or invalid schema version on <fb2ocr-project>";
        return res;
    }
    if (version > kProjectSchemaVersion) {
        res.unsupported_version = true;
        res.error = "unsupported .fb2ocr schema version " + std::to_string(version) +
                    " (maximum supported version is " + std::to_string(kProjectSchemaVersion) + ")";
        return res;
    }

    OcrProjectDocument doc;
    doc.schema_version = version;
    if (auto src_name = get_attr(root, "source-name"); src_name && !src_name->empty()) {
        doc.source_file_name = *src_name;
    }
    if (auto def_lang = get_attr(root, "default-language"); def_lang && !def_lang->empty()) {
        doc.default_language = *def_lang;
    }

    for (xmlNodePtr child = root->children; child != nullptr; child = child->next) {
        if (child->type != XML_ELEMENT_NODE) {
            continue;
        }
        if (name_eq(child->name, "sources")) {
            if (auto project_name = get_attr(child, "name");
                project_name && !project_name->empty()) {
                doc.source_file_name = *project_name;
            }
            for (xmlNodePtr sn = child->children; sn != nullptr; sn = sn->next) {
                if (sn->type != XML_ELEMENT_NODE || !name_eq(sn->name, "source")) {
                    continue;
                }
                OcrProjectSource src;
                src.id = get_attr_str(sn, "id");
                src.entry = get_attr_str(sn, "entry");
                if (!src.entry.empty() && !is_safe_xml_source_entry(src.entry)) {
                    res.error = "project.xml contains unsafe source entry path";
                    return res;
                }
                src.file_name = get_attr_str(sn, "filename");
                src.media_type = get_attr_str(sn, "media-type", "application/pdf");
                src.page_count = std::max(1, get_attr_int(sn, "pages", 1));
                doc.sources.push_back(std::move(src));
            }
        } else if (name_eq(child->name, "source")) {
            // Backward compatibility with early pre-release v1 files that stored a single top-level
            // <source filename="..." pages="..."/> backed by `source.pdf`.
            OcrProjectSource src;
            src.id = get_attr_str(child, "id", "s_1");
            src.entry = get_attr_str(child, "entry", "source.pdf");
            if (!is_safe_xml_source_entry(src.entry)) {
                res.error = "project.xml contains unsafe source entry path";
                return res;
            }
            src.file_name = get_attr_str(child, "filename");
            src.media_type = get_attr_str(child, "media-type", "application/pdf");
            src.page_count = std::max(1, get_attr_int(child, "pages", 1));
            if (doc.source_file_name.empty()) {
                doc.source_file_name = src.file_name;
            }
            doc.source_page_count += src.page_count;
            doc.sources.push_back(std::move(src));
        } else if (name_eq(child->name, "cover")) {
            OcrCoverTarget cov;
            cov.kind = get_attr_str(child, "kind", "page");
            cov.page_id = get_attr_str(child, "page-id");
            cov.area_id = get_attr_str(child, "area-id");
            cov.apply_page_cleanup = get_attr_bool(child, "apply-page-cleanup", false);
            doc.cover = std::move(cov);
        } else if (name_eq(child->name, "description-xml")) {
            doc.description_xml = node_text_content(child);
        } else if (name_eq(child->name, "trained-fonts")) {
            auto trim_id = [](std::string s) {
                std::size_t a = 0;
                std::size_t b = s.size();
                while (a < b && std::isspace(static_cast<unsigned char>(s[a])) != 0)
                    ++a;
                while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1])) != 0)
                    --b;
                return s.substr(a, b - a);
            };
            doc.default_trained_font_id = trim_id(get_attr_str(child, "default-font-id"));
            const auto raw_ids_opt = get_attr(child, "default-font-ids");
            if (raw_ids_opt.has_value()) {
                const std::string& raw_ids = *raw_ids_opt;
                std::size_t pos = 0;
                while (pos <= raw_ids.size()) {
                    const std::size_t comma = raw_ids.find(',', pos);
                    std::string part =
                        trim_id(comma == std::string::npos ? raw_ids.substr(pos)
                                                           : raw_ids.substr(pos, comma - pos));
                    if (!part.empty()) {
                        doc.default_trained_font_ids.push_back(std::move(part));
                    }
                    if (comma == std::string::npos) {
                        break;
                    }
                    pos = comma + 1;
                }
                if (!doc.default_trained_font_id.empty() &&
                    std::find(doc.default_trained_font_ids.begin(),
                              doc.default_trained_font_ids.end(),
                              doc.default_trained_font_id) == doc.default_trained_font_ids.end()) {
                    doc.default_trained_font_id.clear();
                }
            }
            for (xmlNodePtr fn = child->children; fn != nullptr; fn = fn->next) {
                if (fn->type != XML_ELEMENT_NODE || !name_eq(fn->name, "font")) {
                    continue;
                }
                OcrProjectTrainedFont font;
                font.id = get_attr_str(fn, "id");
                font.name = get_attr_str(fn, "name");
                font.base_language = get_attr_str(fn, "base-language");
                font.model_entry = get_attr_str(fn, "model-entry");
                if (!font.model_entry.empty()) {
                    if (!is_safe_xml_source_entry(font.model_entry)) {
                        res.error = "project.xml contains unsafe trained font model path";
                        return res;
                    }
                    font.has_model = true;
                }
                font.iteration = std::max(0, get_attr_int(fn, "iteration", 0));
                font.baseline_cer = get_attr_double(fn, "baseline-cer", -1.0);
                font.trained_cer = get_attr_double(fn, "trained-cer", -1.0);

                for (xmlNodePtr fc = fn->children; fc != nullptr; fc = fc->next) {
                    if (fc->type != XML_ELEMENT_NODE) {
                        continue;
                    }
                    if (name_eq(fc->name, "samples")) {
                        for (xmlNodePtr ln = fc->children; ln != nullptr; ln = ln->next) {
                            if (ln->type != XML_ELEMENT_NODE || !name_eq(ln->name, "line")) {
                                continue;
                            }
                            OcrTrainingSampleLine line;
                            line.id = get_attr_str(ln, "id");
                            line.page_id = get_attr_str(ln, "page-id");
                            line.area_id = get_attr_str(ln, "area-id");
                            line.rect.x = get_attr_double(ln, "x", 0.0);
                            line.rect.y = get_attr_double(ln, "y", 0.0);
                            line.rect.w = get_attr_double(ln, "w", 0.0);
                            line.rect.h = get_attr_double(ln, "h", 0.0);
                            line.image_entry = get_attr_str(ln, "image-entry");
                            if (!line.image_entry.empty() &&
                                !is_safe_xml_source_entry(line.image_entry)) {
                                res.error = "project.xml contains unsafe training line image path";
                                return res;
                            }
                            line.status = get_attr_str(ln, "status", "pending");
                            line.manual_crop = get_attr_bool(ln, "manual-crop", false);
                            for (xmlNodePtr lc = ln->children; lc != nullptr; lc = lc->next) {
                                if (lc->type != XML_ELEMENT_NODE) {
                                    continue;
                                }
                                if (name_eq(lc->name, "text")) {
                                    line.text = node_text_content(lc);
                                } else if (name_eq(lc->name, "raw-ocr")) {
                                    line.raw_ocr_text = node_text_content(lc);
                                } else if (name_eq(lc->name, "styles")) {
                                    for (xmlNodePtr sn = lc->children; sn != nullptr;
                                         sn = sn->next) {
                                        if (sn->type != XML_ELEMENT_NODE ||
                                            !name_eq(sn->name, "span")) {
                                            continue;
                                        }
                                        OcrInlineStyleSpan sp;
                                        sp.start = std::max(0, get_attr_int(sn, "start", 0));
                                        sp.end =
                                            std::max(sp.start, get_attr_int(sn, "end", sp.start));
                                        sp.style = get_attr_str(sn, "style");
                                        if (sp.end > sp.start && is_valid_inline_style(sp.style)) {
                                            line.styles.push_back(std::move(sp));
                                        }
                                    }
                                }
                            }
                            font.samples.push_back(std::move(line));
                        }
                    } else if (name_eq(fc->name, "style-calibration")) {
                        OcrFontStyleCalibration cal;
                        auto opt_double = [&](const char* attr) -> std::optional<double> {
                            auto v = get_attr(fc, attr);
                            if (!v || v->empty()) {
                                return std::nullopt;
                            }
                            char* end = nullptr;
                            const double d = std::strtod(v->c_str(), &end);
                            if (end == v->c_str() || !std::isfinite(d)) {
                                return std::nullopt;
                            }
                            return d;
                        };
                        cal.normal_slant_deg = opt_double("normal-slant-deg");
                        cal.italic_slant_deg = opt_double("italic-slant-deg");
                        cal.italic_slant_threshold_deg = opt_double("italic-slant-threshold-deg");
                        cal.normal_stroke_width_px = opt_double("normal-stroke-width-px");
                        cal.bold_stroke_width_px = opt_double("bold-stroke-width-px");
                        cal.bold_stroke_ratio = opt_double("bold-stroke-ratio");
                        cal.sup_max_height_ratio = opt_double("sup-max-height-ratio");
                        cal.sup_baseline_lift_ratio = opt_double("sup-baseline-lift-ratio");
                        cal.sub_max_height_ratio = opt_double("sub-max-height-ratio");
                        cal.sub_baseline_drop_ratio = opt_double("sub-baseline-drop-ratio");
                        if (get_attr(fc, "count-normal").has_value() ||
                            get_attr(fc, "count-italic").has_value() ||
                            get_attr(fc, "count-bold").has_value() ||
                            get_attr(fc, "count-sup").has_value() ||
                            get_attr(fc, "count-sub").has_value()) {
                            cal.has_sample_counts = true;
                            cal.count_normal = std::max(0, get_attr_int(fc, "count-normal", 0));
                            cal.count_italic = std::max(0, get_attr_int(fc, "count-italic", 0));
                            cal.count_bold = std::max(0, get_attr_int(fc, "count-bold", 0));
                            cal.count_sup = std::max(0, get_attr_int(fc, "count-sup", 0));
                            cal.count_sub = std::max(0, get_attr_int(fc, "count-sub", 0));
                        }
                        font.style_calibration = std::move(cal);
                    } else if (name_eq(fc->name, "history")) {
                        for (xmlNodePtr rn = fc->children; rn != nullptr; rn = rn->next) {
                            if (rn->type != XML_ELEMENT_NODE || !name_eq(rn->name, "round")) {
                                continue;
                            }
                            OcrTrainingIterationRecord rec;
                            rec.iteration = std::max(1, get_attr_int(rn, "iteration", 1));
                            rec.timestamp = get_attr_str(rn, "timestamp");
                            rec.started_from = get_attr_str(rn, "started-from", "base");
                            rec.preset = get_attr_str(rn, "preset", "standard");
                            rec.steps_run = std::max(0, get_attr_int(rn, "steps-run", 0));
                            rec.train_lines = std::max(0, get_attr_int(rn, "train-lines", 0));
                            rec.eval_lines = std::max(0, get_attr_int(rn, "eval-lines", 0));
                            rec.baseline_cer = get_attr_double(rn, "baseline-cer", -1.0);
                            rec.trained_cer = get_attr_double(rn, "trained-cer", -1.0);
                            font.history.push_back(std::move(rec));
                        }
                    }
                }
                doc.trained_fonts.push_back(std::move(font));
            }
        } else if (name_eq(child->name, "accuracy")) {
            doc.accuracy.include_global_words = get_attr_bool(child, "include-global-words", true);
            doc.accuracy.apply_global_rules = get_attr_bool(child, "apply-global-rules", true);
            for (xmlNodePtr ac = child->children; ac != nullptr; ac = ac->next) {
                if (ac->type != XML_ELEMENT_NODE) {
                    continue;
                }
                if (name_eq(ac->name, "suppressed-global-rules")) {
                    for (xmlNodePtr rn = ac->children; rn != nullptr; rn = rn->next) {
                        if (rn->type != XML_ELEMENT_NODE || !name_eq(rn->name, "rule-ref")) {
                            continue;
                        }
                        std::string rid = get_attr_str(rn, "id");
                        if (!rid.empty()) {
                            doc.accuracy.suppressed_global_rule_ids.push_back(std::move(rid));
                        }
                    }
                } else if (name_eq(ac->name, "words")) {
                    for (xmlNodePtr wn = ac->children; wn != nullptr; wn = wn->next) {
                        if (wn->type != XML_ELEMENT_NODE || !name_eq(wn->name, "word")) {
                            continue;
                        }
                        std::string w = node_text_content(wn);
                        if (!w.empty()) {
                            doc.accuracy.words.push_back(std::move(w));
                        }
                    }
                } else if (name_eq(ac->name, "substitutions")) {
                    for (xmlNodePtr rn = ac->children; rn != nullptr; rn = rn->next) {
                        if (rn->type != XML_ELEMENT_NODE || !name_eq(rn->name, "rule")) {
                            continue;
                        }
                        OcrSubstitutionRule rule;
                        rule.id = get_attr_str(rn, "id");
                        rule.match_case = get_attr_bool(rn, "match-case", true);
                        rule.regex = get_attr_bool(rn, "regex", false);
                        rule.enabled = get_attr_bool(rn, "enabled", true);
                        for (xmlNodePtr rc = rn->children; rc != nullptr; rc = rc->next) {
                            if (rc->type != XML_ELEMENT_NODE) {
                                continue;
                            }
                            if (name_eq(rc->name, "find")) {
                                rule.find = node_text_content(rc);
                            } else if (name_eq(rc->name, "replace")) {
                                rule.replace = node_text_content(rc);
                            }
                        }
                        doc.accuracy.rules.push_back(std::move(rule));
                    }
                }
            }
        } else if (name_eq(child->name, "pages")) {
            for (xmlNodePtr pnode = child->children; pnode != nullptr; pnode = pnode->next) {
                if (pnode->type != XML_ELEMENT_NODE || !name_eq(pnode->name, "page")) {
                    continue;
                }
                OcrLogicalPage page;
                page.id = get_attr_str(pnode, "id");
                page.image_entry = get_attr_str(pnode, "image");
                if (!page.image_entry.empty() && !is_safe_xml_source_entry(page.image_entry)) {
                    res.error = "project.xml contains unsafe page image entry path";
                    return res;
                }
                page.text_entry = get_attr_str(pnode, "text");
                if (!page.text_entry.empty()) {
                    if (!is_safe_xml_source_entry(page.text_entry)) {
                        res.error = "project.xml contains unsafe page text entry path";
                        return res;
                    }
                    page.has_embedded_text = true;
                }
                page.width_px = std::max(0, get_attr_int(pnode, "width", 0));
                page.height_px = std::max(0, get_attr_int(pnode, "height", 0));
                page.dpi = get_attr_int(pnode, "dpi", 300);
                page.source_id = get_attr_str(pnode, "source-id");
                page.source_page = get_attr_int(pnode, "source-page", 1);
                page.ignored = get_attr_bool(pnode, "ignored", false);

                for (xmlNodePtr pc = pnode->children; pc != nullptr; pc = pc->next) {
                    if (pc->type != XML_ELEMENT_NODE) {
                        continue;
                    }
                    if (name_eq(pc->name, "split")) {
                        page.split.kind = get_attr_str(pc, "kind", "none");
                        page.split.ratio = get_attr_double(pc, "ratio", 0.5);
                    } else if (name_eq(pc->name, "transform")) {
                        page.transform.rotation_cw = get_attr_int(pc, "rotation-cw", 0);
                        page.transform.skew_deg = get_attr_double(pc, "skew-deg", 0.0);
                        page.transform.crop.left = get_attr_double(pc, "crop-left", 0.0);
                        page.transform.crop.top = get_attr_double(pc, "crop-top", 0.0);
                        page.transform.crop.right = get_attr_double(pc, "crop-right", 0.0);
                        page.transform.crop.bottom = get_attr_double(pc, "crop-bottom", 0.0);
                    } else if (name_eq(pc->name, "cleanup")) {
                        page.cleanup.background_norm = get_attr_bool(pc, "background-norm", false);
                        page.cleanup.despeckle = get_attr_bool(pc, "despeckle", false);
                        page.cleanup.brightness = get_attr_int(pc, "brightness", 0);
                        page.cleanup.contrast = get_attr_int(pc, "contrast", 0);
                        page.cleanup.invert = get_attr_bool(pc, "invert", false);
                        page.cleanup.adaptive_binarize =
                            get_attr_bool(pc, "adaptive-binarize", false);
                        page.cleanup.binarize_threshold = get_attr_int(pc, "binarize-threshold", 0);
                        page.cleanup.stroke_weight = get_attr_int(pc, "stroke-weight", 0);
                    } else if (name_eq(pc->name, "areas")) {
                        for (xmlNodePtr an = pc->children; an != nullptr; an = an->next) {
                            if (an->type != XML_ELEMENT_NODE || !name_eq(an->name, "area")) {
                                continue;
                            }
                            OcrPageArea area;
                            area.id = get_attr_str(an, "id");
                            area.type = get_attr_str(an, "type", "text");
                            const bool legacy_notes_type = (area.type == "notes");
                            if (legacy_notes_type) {
                                area.type = "text";
                            }
                            area.order = get_attr_int(an, "order", 0);
                            area.rect.x = get_attr_double(an, "x", 0.0);
                            area.rect.y = get_attr_double(an, "y", 0.0);
                            area.rect.w = get_attr_double(an, "w", 0.0);
                            area.rect.h = get_attr_double(an, "h", 0.0);
                            area.language = get_attr_str(an, "language", "auto");
                            area.section_title = get_attr_bool(an, "section-title", false);
                            if (legacy_notes_type) {
                                area.semantic_role = "note";
                                area.section_title = false;
                                area.role_user_edited = true;
                            } else if (auto role_attr = get_attr(an, "semantic-role");
                                       role_attr.has_value() && !role_attr->empty()) {
                                area.semantic_role =
                                    is_valid_semantic_role(*role_attr) ? *role_attr : "body";
                                area.role_user_edited =
                                    get_attr_bool(an, "role-user-edited", false);
                            } else if (area.section_title) {
                                // Legacy v1-v3 compatibility: promote section-title="true" to
                                // heading1 and protect it from Auto-Analyze overwrite.
                                area.semantic_role = "heading1";
                                area.role_user_edited = true;
                            } else {
                                area.semantic_role = "body";
                                area.role_user_edited =
                                    get_attr_bool(an, "role-user-edited", false);
                            }
                            area.apply_page_cleanup =
                                get_attr_bool(an, "apply-page-cleanup", false);

                            for (xmlNodePtr ac = an->children; ac != nullptr; ac = ac->next) {
                                if (ac->type != XML_ELEMENT_NODE ||
                                    !name_eq(ac->name, "recognition")) {
                                    continue;
                                }
                                OcrAreaRecognition rec;
                                rec.source = get_attr_str(ac, "source", "ocr");
                                rec.detected_lang = get_attr_str(ac, "detected-lang");
                                rec.user_edited = get_attr_bool(ac, "user-edited", false);
                                rec.stale = get_attr_bool(ac, "stale", false);
                                for (xmlNodePtr rc = ac->children; rc != nullptr; rc = rc->next) {
                                    if (rc->type != XML_ELEMENT_NODE) {
                                        continue;
                                    }
                                    if (name_eq(rc->name, "text")) {
                                        rec.text = node_text_content(rc);
                                    } else if (name_eq(rc->name, "uncertain")) {
                                        for (xmlNodePtr wn = rc->children; wn != nullptr;
                                             wn = wn->next) {
                                            if (wn->type != XML_ELEMENT_NODE ||
                                                !name_eq(wn->name, "word")) {
                                                continue;
                                            }
                                            OcrUncertainWord uw;
                                            uw.start = std::max(0, get_attr_int(wn, "start", 0));
                                            uw.end = std::max(uw.start,
                                                              get_attr_int(wn, "end", uw.start));
                                            uw.conf =
                                                std::clamp(get_attr_int(wn, "conf", 0), 0, 100);
                                            if (get_attr(wn, "x").has_value() &&
                                                get_attr(wn, "w").has_value()) {
                                                NormalizedRect box;
                                                box.x = get_attr_double(wn, "x", 0.0);
                                                box.y = get_attr_double(wn, "y", 0.0);
                                                box.w = get_attr_double(wn, "w", 0.0);
                                                box.h = get_attr_double(wn, "h", 0.0);
                                                uw.box = box;
                                            }
                                            if (uw.end > uw.start) {
                                                rec.uncertain_words.push_back(std::move(uw));
                                            }
                                        }
                                    } else if (name_eq(rc->name, "styles")) {
                                        for (xmlNodePtr sn = rc->children; sn != nullptr;
                                             sn = sn->next) {
                                            if (sn->type != XML_ELEMENT_NODE ||
                                                !name_eq(sn->name, "span")) {
                                                continue;
                                            }
                                            OcrInlineStyleSpan sp;
                                            sp.start = std::max(0, get_attr_int(sn, "start", 0));
                                            sp.end = std::max(sp.start,
                                                              get_attr_int(sn, "end", sp.start));
                                            sp.style = get_attr_str(sn, "style");
                                            if (sp.end > sp.start &&
                                                is_valid_inline_style(sp.style)) {
                                                rec.styles.push_back(std::move(sp));
                                            }
                                        }
                                    }
                                }
                                area.recognition = std::move(rec);
                            }
                            page.areas.push_back(std::move(area));
                        }
                    }
                }
                doc.pages.push_back(std::move(page));
            }
        }
    }

    normalize_project(doc);
    res.ok = true;
    res.project = std::move(doc);
    return res;
}

}  // namespace mfbe::ocr_project
