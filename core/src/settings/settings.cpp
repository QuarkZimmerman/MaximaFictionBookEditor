// Settings store (T018). See mfbe/settings.hpp.
#include "util/sha256.hpp"

#include <mfbe/ai_address.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/log.hpp>
#include <mfbe/maxima_lookup_url.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/settings.hpp>
#include <mfbe/single_byte.hpp>
#include <mfbe/store_lock.hpp>
#include <mfbe/unicode.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cctype>
#include <functional>
#include <set>
#include <system_error>

namespace mfbe::settings {

// Feature 017 (D11): defined below, used by the settings' rules.
std::vector<std::string> txt_encodings();
namespace {

using json = nlohmann::json;

constexpr std::size_t kMaxHistory = 20;

// ---------------------------------------------------------------- schema -------------------

enum class Kind {
    boolean,
    integer,
    string,
    enumeration,
    color,
    string_array,
    nullable_object,
    window_geometry,  // {x, y, width, height: integers, maximized?: boolean} | null
    bool_map,
    string_list_map,     // object whose values are arrays of strings (toolbar layouts)
    optional_timestamp,  // "YYYY-MM-DDTHH:MM:SS[.sss]Z" or absent: no default, null removes it
    // Feature 005 (rpc-api §3.7, resource-formats §B):
    text,             // a string without control characters, min..max characters (max < 0: any)
    address,          // "" or a service address (mfbe/ai_address.hpp: absolute http(s) URL ...)
    verified_record,  // {fingerprint: "" | 64 lower-case hex, model <= 256 chars, at: "" | UTC}
    agreement_list,   // [{service, host, at}] - replaced whole; malformed elements dropped on load
    // Feature 010 (US11, resource-formats §2):
    effort_record,  // null, or {target: "free:<id>" | "custom", model, value, param?}
    // Feature 020 (data-model.md §1.2): non-empty unique list of valid Tesseract pack codes.
    ocr_language_list,
    // Feature 021 (data-model.md §1): Maxima Library normalized base URL and SHA-256 hex digest.
    maxima_domain,
    maxima_fingerprint
};

struct Field {
    std::string path;  // dotted
    Kind kind;
    int min;
    int max;
    std::vector<std::string> values;  // enumeration
};

Field field(const char* path, Kind kind) {
    return Field{path, kind, 0, -1, {}};
}
Field integer(const char* path, int min, int max) {
    return Field{path, Kind::integer, min, max, {}};
}
Field enumeration(const char* path, std::vector<std::string> values) {
    return Field{path, Kind::enumeration, 0, -1, std::move(values)};
}
// An array of strings, each one of `values` (feature 009: the status bar's panes).
Field string_set(const char* path, std::vector<std::string> values) {
    return Field{path, Kind::string_array, 0, -1, std::move(values)};
}
// A string of min_chars..max_chars code points without control characters.
Field text(const char* path, int min_chars, int max_chars) {
    return Field{path, Kind::text, min_chars, max_chars, {}};
}

constexpr int kMaxKeyLength = 4096;
constexpr int kMaxModelLength = 256;
constexpr int kMaxAgreementServiceLength = 2100;  // "custom:" + an address of 2048 characters

const std::vector<Field>& schema() {
    static const std::vector<Field> fields = {
        integer("schemaVersion", 1, 1),
        enumeration("view.uiLanguage", {"system", "en", "ru", "uk"}),
        enumeration("view.theme", {"system", "light", "dark"}),
        field("view.bodyFont", Kind::string),
        integer("view.bodyFontSize", 6, 96),
        field("view.bodyTextColor", Kind::color),
        field("view.bodyBackground", Kind::color),
        field("view.sourceFont", Kind::string),
        field("view.sourceWrap", Kind::boolean),
        field("view.sourceSyntaxHighlight", Kind::boolean),
        field("view.sourceShowEol", Kind::boolean),
        field("view.sourceShowWhitespace", Kind::boolean),
        field("view.sourceLineNumbers", Kind::boolean),
        field("view.sourceMatchTags", Kind::boolean),
        field("view.sourceTagCompletion", Kind::boolean),
        field("view.spellEnabled", Kind::boolean),
        field("view.spellHighlight", Kind::boolean),
        // Dictionaries used in addition to the book's own (feature 008, FR-030 to FR-036).
        field("view.spellExtraDictionaries", Kind::string_array),
        field("view.customDictionaryPath", Kind::string),
        field("view.fastMode", Kind::boolean),
        // The status bar panes shown (feature 009, FR-056); the message pane always shows.
        string_set("view.statusBarPanes", {"path", "position", "selection", "character", "encoding",
                                           "validity", "insmode"}),
        // The Document tree's Elements choices (feature 011, D34): kind -> shown; a kind not in
        // the object takes the original's default (ui/src/views/tree/elementKinds.ts).
        field("view.treeElements", Kind::bool_map),
        // Whether the Body view and the tree mark elements that have an id (feature 011, D51).
        field("view.showIds", Kind::boolean),
        // Feature 012 (D36, DP-17): whether the Body view draws the book's own stylesheets.
        field("view.showBookStyles", Kind::boolean),
        // Feature 014 (D25, FR-070): the PDF export's settings. The text font is a shipped
        // family's id or an added font's id (the SHA-256 of its file); one that no longer exists
        // reads as noto-serif wherever it is used (plan DP-7), so only its form is checked here.
        enumeration("pdf.defaultPageSize",
                    {"a4", "b5", "a5", "b6", "a6", "legal", "letter", "executive", "statement"}),
        text("pdf.textFont", 1, 80),
        enumeration("pdf.textSize", {"smaller", "standard", "larger", "custom"}),
        enumeration("pdf.margins", {"narrow", "standard", "wide", "custom"}),
        // The values a "custom" choice uses (requester, rc.3): the text size in tenths of a point
        // (6 to 24 pt), the margins in millimetres.
        integer("pdf.customTextSize", 60, 240),
        integer("pdf.customMargin", 5, 50),
        // Feature 017 (D17 to D21, DP-7; specs/017-txt-export-import/contracts/settings.md): the
        // defaults of the export dialogs' options. Encodings are checked against D11's lists.
        field("pdf.zip", Kind::boolean),
        field("markdown.includePictures", Kind::boolean),
        enumeration("txt.encodingMode", {"utf-8", "language"}),
        enumeration("txt.encodings.en",
                    {"utf-8", "windows-1252", "iso-8859-1", "iso-8859-15", "macintosh"}),
        enumeration("txt.encodings.ru", {"utf-8", "windows-1251", "koi8-r", "ibm866", "iso-8859-5",
                                         "koi8-u", "x-mac-cyrillic"}),
        enumeration("txt.encodings.uk", {"utf-8", "windows-1251", "koi8-u", "x-mac-cyrillic"}),
        enumeration("txt.encodings.other", txt_encodings()),
        field("txt.bom", Kind::boolean),
        field("txt.zip", Kind::boolean),
        enumeration("txt.imagePlaceholders", {"none", "titledOnly", "all"}),
        // Feature 018 (contracts/settings.md): MOBI export defaults.
        enumeration("mobi.format", {"mobi7", "joint", "kf8"}),
        enumeration("mobi.tocPlacement", {"afterTitle", "end", "none"}),
        enumeration("mobi.seriesInTitle", {"off", "numberBefore", "seriesAndNumber"}),
        enumeration("mobi.openAt", {"titlePage", "mainText"}),
        field("mobi.kf8PopupFootnotes", Kind::boolean),
        field("mobi.zip", Kind::boolean),
        // Feature 023/024 (contracts/settings.md): Document (DOCX / ODT) export defaults.
        enumeration("docx.defaultFormat", {"docx", "odt"}),
        enumeration("docx.defaultPageSize",
                    {"a4", "b5", "a5", "b6", "a6", "legal", "letter", "executive", "statement"}),
        enumeration("docx.margins", {"narrow", "standard", "wide", "custom"}),
        integer("docx.customMargin", 5, 50),
        enumeration("docx.fontFamily",
                    {"Georgia", "Times New Roman", "Cambria", "Garamond", "Noto Serif",
                     "DejaVu Serif", "Liberation Serif", "Calibri", "Arial", "custom"}),
        text("docx.customFontFamily", 0, 80),
        integer("docx.textSizePt", 10, 14),
        enumeration("docx.tocPlacement", {"afterTitle", "end", "none"}),
        enumeration("docx.notesPlacement", {"footnotes", "endnotes"}),
        field("docx.zip", Kind::boolean),
        // Feature 020 (data-model.md §1): PDF import OCR defaults and global OCR settings.
        field("imports.pdf.useOcr", Kind::boolean),
        field("ocr.folder", Kind::string),
        field("ocr.autoDetect", Kind::boolean),
        field("ocr.enabledLanguages", Kind::ocr_language_list),
        enumeration("ocr.importDpiMode", {"current", "fixed"}),
        integer("ocr.importDpi", 100, 600),
        enumeration("ocr.defaultPageView", {"fitPage", "fitWidth", "actualSize"}),
        // Feature 029 (data-model.md §1): OCR typography & title auto-detection toggles.
        field("ocr.autoDetectTitles", Kind::boolean),
        field("ocr.autoDetectInlineStyles", Kind::boolean),
        field("ocr.autoDetectScripts", Kind::boolean),
        // Feature 025/029 (data-model.md §1): Manual OCR Generate FB2 assembly defaults.
        field("ocrEditor.rejoinHyphens", Kind::boolean),
        field("ocrEditor.mergeParagraphs", Kind::boolean),
        field("ocrEditor.linkSuperscriptNotes", Kind::boolean),
        // Feature 021 (data-model.md §1): Maxima Library Lookup Service v2 integration
        // (non-secret).
        field("maximaLibrary.enabled", Kind::boolean),
        field("maximaLibrary.domain", Kind::maxima_domain),
        field("maximaLibrary.verifiedFingerprint", Kind::maxima_fingerprint),
        // Feature 022: Package mode automatic cover import defaults (Settings -> Package).
        field("package.autoCoverPdf", Kind::boolean),
        field("package.autoCoverEpub", Kind::boolean),
        field("package.autoCoverMobi", Kind::boolean),
        enumeration("other.defaultEncoding", supported_encodings()),
        field("other.keepEncoding", Kind::boolean),
        // A backup of the previous version beside the saved file (feature 009, FR-006).
        field("other.keepBackup", Kind::boolean),
        field("other.restorePosition", Kind::boolean),
        field("other.scriptsFolder", Kind::string),
        field("other.genresFolder", Kind::string),
        field("other.dictionariesFolder", Kind::string),
        field("other.templateFolder", Kind::string),
        field("other.askOnNonClearImage", Kind::boolean),
        field("other.insertClearImages", Kind::boolean),
        enumeration("other.pasteImageFormat", {"jpeg", "png"}),
        integer("other.jpegQuality", 1, 100),
        // The original's choices: the plain non-breaking space (no marker), □, ▫ and ◦; any
        // other stored value (0.0.1's "°" default) reads as the default.
        enumeration("other.nbspDisplayChar", {"\u00A0", "\u25A1", "\u25AB", "\u25E6"}),
        // How often the editor checks for a new version at start-up (feature 003).
        enumeration("other.versionCheck", {"everyStart", "daily", "weekly", "monthly", "never"}),
        // Keyboard layout switched when a document is opened (feature 004, FR-090): the
        // shell's layout identifier (a platform string, not enumerated) and the name the system
        // gave it when it was picked, shown as "<name> (not installed)" when no longer listed.
        field("other.switchKeyboardLayout", Kind::boolean),
        field("other.keyboardLayoutId", Kind::string),
        field("other.keyboardLayoutName", Kind::string),
        // What a book opened from outside the editor does while a copy runs (feature 008, FR-008).
        enumeration("other.openFromOutside", {"ask", "thisWindow", "newWindow"}),
        // Default editing mode on startup without a file argument (feature 022, FR-006).
        enumeration("other.startupMode", {"fb2", "package"}),
        field("words.showExclusionsInWordsDialog", Kind::boolean),
        // {x, y, width, height, maximized?: boolean} | null - the normal bounds plus the
        // maximised state, written by the shell at quit; replaced as a whole.
        field("session.windowGeometry", Kind::window_geometry),
        field("session.toolbars", Kind::bool_map),
        field("session.treeVisible", Kind::boolean),
        // Width of the Document Tree pane in CSS pixels (feature 004, FR-003); an out-of-range
        // or non-integer value is replaced by the default, never clamped - the UI clamps what it
        // applies to the window without rewriting the setting.
        integer("session.treeWidth", 100, 10000),
        field("session.findHistory", Kind::string_array),
        field("session.replaceHistory", Kind::string_array),
        // Toolbar layouts by toolbar ("commands", "scripts"): ordered button ids and "-"; ids
        // the UI does not know are kept as stored and dropped by the UI when it loads them.
        field("session.toolbarLayouts", Kind::string_list_map),
        field("session.lastFileDialogFolder", Kind::string),
        // When the last version check got an answer (feature 003); absent until one did.
        field("session.lastVersionCheck", Kind::optional_timestamp),
        // Width of the AI panel in CSS pixels (feature 005, FR-040): as session.treeWidth,
        // defaulted and never clamped.
        integer("session.aiPanelWidth", 100, 10000),
        // Whether the AI panel is shown (feature 005, FR-040 as amended 2026-10-23): written
        // by the UI like session.treeVisible; open at the first start.
        field("session.aiPanelVisible", Kind::boolean),
        // Feature 006, FR-002: the Table properties dialog's last confirmed values, written
        // whole by its OK; an out-of-range or mistyped stored value is replaced by its default.
        integer("session.tableDialog.rows", 1, 999),
        integer("session.tableDialog.columns", 1, 64),
        field("session.tableDialog.headerRow", Kind::boolean),
        field("session.tableDialog.headerColumn", Kind::boolean),
        // The AI assistant (feature 005, rpc-api §3.7 / resource-formats §B): the mode
        // ("disabled" by default - FR-001, requester 2026-10-23: the assistant works only after
        // the user has chosen a service), the chosen free entry, the custom triple, the
        // verification record the UI writes with the triple (kept only while its fingerprint
        // matches, see apply_fingerprint_invariant) and the first-use agreements.
        enumeration("ai.mode", {"free", "custom", "disabled"}),
        text("ai.freeServiceId", 1, -1),
        field("ai.custom.address", Kind::address),
        text("ai.custom.key", 0, kMaxKeyLength),
        text("ai.custom.model", 0, kMaxModelLength),
        field("ai.customVerified", Kind::verified_record),
        field("ai.agreements", Kind::agreement_list),
        field("ai.effort", Kind::effort_record),
    };
    return fields;
}

std::vector<std::string> split_path(const std::string& dotted) {
    std::vector<std::string> parts;
    std::string current;
    for (char c : dotted) {
        if (c == '.') {
            parts.push_back(current);
            current.clear();
        } else {
            current.push_back(c);
        }
    }
    parts.push_back(current);
    return parts;
}

const json* find_path(const json& root, const std::string& dotted) {
    const json* node = &root;
    for (const auto& part : split_path(dotted)) {
        if (!node->is_object()) {
            return nullptr;
        }
        auto it = node->find(part);
        if (it == node->end()) {
            return nullptr;
        }
        node = &*it;
    }
    return node;
}

json* find_or_create_path(json& root, const std::string& dotted) {
    json* node = &root;
    for (const auto& part : split_path(dotted)) {
        if (!node->is_object()) {
            *node = json::object();
        }
        node = &(*node)[part];
    }
    return node;
}

void erase_path(json& root, const std::string& dotted) {
    const auto parts = split_path(dotted);
    json* node = &root;
    for (std::size_t i = 0; i + 1 < parts.size(); ++i) {
        if (!node->is_object()) {
            return;
        }
        auto it = node->find(parts[i]);
        if (it == node->end()) {
            return;
        }
        node = &*it;
    }
    if (node->is_object()) {
        node->erase(parts.back());
    }
}

bool is_color(const json& v) {
    if (!v.is_string()) {
        return false;
    }
    const std::string s = v.get<std::string>();
    if (s.size() != 7 || s[0] != '#') {
        return false;
    }
    return std::all_of(s.begin() + 1, s.end(),
                       [](unsigned char c) { return std::isxdigit(c) != 0; });
}

// "YYYY-MM-DDTHH:MM:SSZ", optionally with three fractional digits before the "Z" (the form
// JavaScript's Date.toISOString() writes).
bool is_utc_timestamp(const std::string& s) {
    if (s.size() != 20 && s.size() != 24) {
        return false;
    }
    const auto digits = [&s](std::size_t from, std::size_t count) {
        return std::all_of(s.begin() + static_cast<std::ptrdiff_t>(from),
                           s.begin() + static_cast<std::ptrdiff_t>(from + count),
                           [](unsigned char c) { return std::isdigit(c) != 0; });
    };
    const bool shape = digits(0, 4) && s[4] == '-' && digits(5, 2) && s[7] == '-' && digits(8, 2) &&
                       s[10] == 'T' && digits(11, 2) && s[13] == ':' && digits(14, 2) &&
                       s[16] == ':' && digits(17, 2) && s.back() == 'Z' &&
                       (s.size() == 20 || (s[19] == '.' && digits(20, 3)));
    if (!shape) {
        return false;
    }
    const auto number = [&s](std::size_t from, std::size_t count) {
        return std::stoi(s.substr(from, count));
    };
    const int year = number(0, 4);
    const int month = number(5, 2);
    const int day = number(8, 2);
    if (month < 1 || month > 12 || day < 1) {
        return false;
    }
    const bool leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    static constexpr int kDays[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    const int days = month == 2 && leap ? 29 : kDays[month - 1];
    return day <= days && number(11, 2) <= 23 && number(14, 2) <= 59 && number(17, 2) <= 60;
}

bool is_window_geometry(const json& v) {
    if (!v.is_object()) {
        return false;
    }
    for (const char* key : {"x", "y", "width", "height"}) {
        auto it = v.find(key);
        if (it == v.end() || !it->is_number_integer()) {
            return false;
        }
    }
    auto maximized = v.find("maximized");
    return maximized == v.end() || maximized->is_boolean();
}

// ---- feature 005 shapes (rpc-api §3.7) ----

// A string without control characters of min_chars..max_chars code points (max < 0: no cap).
std::string check_text(const json& value, int min_chars, int max_chars) {
    if (!value.is_string()) {
        return "expected a string";
    }
    const std::string s = value.get<std::string>();
    if (!unicode::is_valid_utf8(s)) {
        return "invalid UTF-8";
    }
    if (ai::has_control_characters(s)) {
        return "control characters are not allowed";
    }
    const std::size_t length = unicode::length(s);
    if (length < static_cast<std::size_t>(min_chars)) {
        return min_chars == 1 ? "expected a non-empty string"
                              : "expected at least " + std::to_string(min_chars) + " characters";
    }
    if (max_chars >= 0 && length > static_cast<std::size_t>(max_chars)) {
        return "expected at most " + std::to_string(max_chars) + " characters";
    }
    return "";
}

bool is_fingerprint(const std::string& s) {
    return s.empty() || (s.size() == 64 && std::all_of(s.begin(), s.end(), [](unsigned char c) {
                             return std::isdigit(c) != 0 || (c >= 'a' && c <= 'f');
                         }));
}

// The string member `key` of `object` (nullptr when absent or not a string).
const json* string_member(const json& object, const char* key) {
    auto it = object.find(key);
    return it != object.end() && it->is_string() ? &*it : nullptr;
}

// {fingerprint: "" | 64 lower-case hex, model: <= 256 chars without control characters,
// at: "" | ISO 8601 UTC} - exactly these three members.
bool is_effort_record(const json& v) {
    if (v.is_null()) {
        return true;
    }
    if (!v.is_object() || (v.size() != 3 && v.size() != 4)) {
        return false;
    }
    // The member that carries the choice, kept with it so that a restart can send it without
    // the model list (optional; `reasoning_effort`, `reasoning.effort`).
    if (v.size() == 4) {
        const json* param = string_member(v, "param");
        if (param == nullptr || param->get<std::string>().empty() ||
            param->get<std::string>().size() > 64 ||
            param->get<std::string>().find_first_not_of(
                "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.") !=
                std::string::npos) {
            return false;
        }
    }
    const json* target = string_member(v, "target");
    const json* model = string_member(v, "model");
    const json* value = string_member(v, "value");
    if (target == nullptr || model == nullptr || value == nullptr) {
        return false;
    }
    const std::string t = target->get<std::string>();
    return (t == "custom" || (t.rfind("free:", 0) == 0 && t.size() > 5)) &&
           check_text(*target, 1, 300).empty() && check_text(*model, 1, kMaxModelLength).empty() &&
           check_text(*value, 1, 64).empty();
}

bool is_verified_record(const json& v) {
    if (!v.is_object() || v.size() != 3) {
        return false;
    }
    const json* fingerprint = string_member(v, "fingerprint");
    const json* model = string_member(v, "model");
    const json* at = string_member(v, "at");
    return fingerprint != nullptr && is_fingerprint(fingerprint->get<std::string>()) &&
           model != nullptr && check_text(*model, 0, kMaxModelLength).empty() && at != nullptr &&
           (at->get<std::string>().empty() || is_utc_timestamp(at->get<std::string>()));
}

// {service: non-empty, <= 2100 chars, no control characters; host: <= 2048 chars, no
// whitespace or control characters; at: ISO 8601 UTC} - exactly these three members.
bool is_agreement(const json& v) {
    if (!v.is_object() || v.size() != 3) {
        return false;
    }
    const json* service = string_member(v, "service");
    const json* host = string_member(v, "host");
    const json* at = string_member(v, "at");
    if (service == nullptr || host == nullptr || at == nullptr) {
        return false;
    }
    const std::string host_text = host->get<std::string>();
    return check_text(*service, 1, kMaxAgreementServiceLength).empty() &&
           unicode::is_valid_utf8(host_text) && !ai::has_whitespace_or_control(host_text) &&
           unicode::length(host_text) <= ai::kMaxAddressLength &&
           is_utc_timestamp(at->get<std::string>());
}

// Returns an empty string when valid, otherwise the reason.
std::string check_value(const Field& field, const json& value) {
    switch (field.kind) {
        case Kind::boolean:
            return value.is_boolean() ? "" : "expected a boolean";
        case Kind::integer: {
            if (!value.is_number_integer()) {
                return "expected an integer";
            }
            const auto v = value.get<long long>();
            if (field.max >= field.min && (v < field.min || v > field.max)) {
                return "expected an integer between " + std::to_string(field.min) + " and " +
                       std::to_string(field.max);
            }
            return "";
        }
        case Kind::string:
            if (!value.is_string()) {
                return "expected a string";
            }
            return unicode::is_valid_utf8(value.get<std::string>()) ? "" : "invalid UTF-8";
        case Kind::enumeration: {
            if (!value.is_string()) {
                return "expected a string";
            }
            const std::string s = value.get<std::string>();
            if (std::find(field.values.begin(), field.values.end(), s) == field.values.end()) {
                return "unsupported value";
            }
            return "";
        }
        case Kind::color:
            return is_color(value) ? "" : "expected a colour like #rrggbb";
        case Kind::string_array: {
            if (!value.is_array()) {
                return "expected an array of strings";
            }
            for (const auto& item : value) {
                if (!item.is_string()) {
                    return "expected an array of strings";
                }
                if (!field.values.empty() &&
                    std::find(field.values.begin(), field.values.end(), item.get<std::string>()) ==
                        field.values.end()) {
                    return "unsupported value";
                }
            }
            return "";
        }
        case Kind::nullable_object:
            return (value.is_null() || value.is_object()) ? "" : "expected an object or null";
        case Kind::window_geometry:
            return (value.is_null() || is_window_geometry(value))
                       ? ""
                       : "expected {x, y, width, height, maximized?} or null";
        case Kind::bool_map: {
            if (!value.is_object()) {
                return "expected an object";
            }
            for (auto it = value.begin(); it != value.end(); ++it) {
                if (!it->is_boolean()) {
                    return "expected boolean values";
                }
            }
            return "";
        }
        case Kind::string_list_map: {
            if (!value.is_object()) {
                return "expected an object";
            }
            for (auto it = value.begin(); it != value.end(); ++it) {
                if (it->is_null()) {
                    continue;  // a patch resetting one toolbar
                }
                if (!it->is_array()) {
                    return "expected arrays of strings";
                }
                for (const auto& item : *it) {
                    if (!item.is_string()) {
                        return "expected arrays of strings";
                    }
                }
            }
            return "";
        }
        case Kind::optional_timestamp:
            return (value.is_string() && is_utc_timestamp(value.get<std::string>()))
                       ? ""
                       : "expected an ISO 8601 UTC timestamp like 2026-10-17T12:34:56Z";
        case Kind::text:
            return check_text(value, field.min, field.max);
        case Kind::address: {
            if (!value.is_string()) {
                return "expected a string";
            }
            const std::string s = value.get<std::string>();
            return (s.empty() || ai::parse_address(s).has_value())
                       ? ""
                       : "expected an empty string or an absolute http(s) URL with a host and "
                         "without query, fragment or user information";
        }
        case Kind::verified_record:
            return is_verified_record(value) ? "" : "expected {fingerprint, model, at}";
        case Kind::effort_record:
            return is_effort_record(value) ? "" : "expected null or {target, model, value, param?}";
        case Kind::agreement_list: {
            if (!value.is_array()) {
                return "expected an array of {service, host, at}";
            }
            for (const auto& item : value) {
                if (!is_agreement(item)) {
                    return "expected an array of {service, host, at}";
                }
            }
            return "";
        }
        case Kind::ocr_language_list: {
            if (!value.is_array() || value.empty()) {
                return "expected a non-empty array of OCR language codes";
            }
            std::set<std::string> seen;
            for (const auto& item : value) {
                if (!item.is_string()) {
                    return "expected an array of strings";
                }
                const std::string code = item.get<std::string>();
                if (!ocr::is_valid_pack_code(code)) {
                    return "invalid OCR language code";
                }
                std::string key = code;
                std::transform(key.begin(), key.end(), key.begin(),
                               [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
                if (!seen.insert(key).second) {
                    return "duplicate OCR language code";
                }
            }
            return "";
        }
        case Kind::maxima_domain: {
            if (!value.is_string()) {
                return "expected a string";
            }
            const auto check = lookup::normalize_and_validate_domain(value.get<std::string>());
            if (!check.ok) {
                return check.code;
            }
            return "";
        }
        case Kind::maxima_fingerprint: {
            if (!value.is_string()) {
                return "expected a string";
            }
            const std::string fp = value.get<std::string>();
            if (!fp.empty() && !lookup::is_valid_fingerprint_hex(fp)) {
                return "expected empty string or 64 lowercase hex characters";
            }
            return "";
        }
    }
    return "invalid";
}

void log_invalid(const Invalid& invalid) {
    log::warning("core", "settings.invalidValue", "invalid setting replaced by its default",
                 log::extras({{"field", invalid.field}, {"reason", invalid.reason}}));
}

std::string string_at(const json& settings, const char* dotted) {
    const json* v = find_path(settings, dotted);
    return (v != nullptr && v->is_string()) ? v->get<std::string>() : std::string();
}

// The invariant of rpc-api §3.7: `ai.customVerified.fingerprint` is "" or the SHA-256 of the
// current stored triple. A non-empty fingerprint that differs resets the record to its default
// - no error and no log line: this is the normal effect of an edit (FR-009 "red again the
// moment the user edits"), of a hand edit of settings.json, or of a client-written record that
// does not belong to the triple of its own patch (nobody can make the status green without the
// service having answered). Runs on a sanitized document (the record has its three strings).
void apply_fingerprint_invariant(json& settings) {
    json* record = find_or_create_path(settings, "ai.customVerified");
    const json* stored = string_member(*record, "fingerprint");
    if (stored == nullptr || stored->get<std::string>().empty()) {
        return;
    }
    const std::string expected = util::ai_fingerprint(string_at(settings, "ai.custom.address"),
                                                      string_at(settings, "ai.custom.key"),
                                                      string_at(settings, "ai.custom.model"));
    if (stored->get<std::string>() != expected) {
        *record = *find_path(defaults(), "ai.customVerified");
    }
}

// The exception class of a parse failure for the log - never the text that failed to parse
// (`e.what()` of nlohmann's parse_error quotes the last bytes read, which may be the key).
std::string exception_class(const std::exception& e) {
    if (dynamic_cast<const json::parse_error*>(&e) != nullptr) {
        return "parse_error";
    }
    if (dynamic_cast<const json::exception*>(&e) != nullptr) {
        return "json_exception";
    }
    if (dynamic_cast<const atomic_file::WriteError*>(&e) != nullptr) {
        return "read_error";
    }
    return "exception";
}

}  // namespace

// ---------------------------------------------------------------- defaults -----------------

// Feature 017 (D11): the TXT export's encodings, UTF-8 and the 28 single-byte ones.
std::vector<std::string> txt_encodings() {
    std::vector<std::string> names{"utf-8"};
    for (const std::string& name : text::single_byte_names()) {
        names.push_back(name);
    }
    return names;
}

const std::vector<std::string>& supported_encodings() {
    static const std::vector<std::string> encodings = {
        "utf-8",      "utf-16",     "windows-1251", "windows-1252", "iso-8859-1",
        "iso-8859-2", "iso-8859-5", "iso-8859-15",  "koi8-r"};
    return encodings;
}

json defaults() {
    return json{
        {"schemaVersion", kSchemaVersion},
        {"view",
         {{"uiLanguage", "system"},
          {"theme", "system"},
          {"bodyFont", ""},
          {"bodyFontSize", 14},
          {"bodyTextColor", "#000000"},
          {"bodyBackground", "#ffffff"},
          {"sourceFont", ""},
          {"sourceWrap", true},
          {"sourceSyntaxHighlight", true},
          {"sourceShowEol", false},
          {"sourceShowWhitespace", false},
          {"sourceLineNumbers", true},
          {"sourceMatchTags", true},
          {"sourceTagCompletion", true},
          {"spellEnabled", true},
          {"spellHighlight", true},
          {"spellExtraDictionaries", json::array({"en_US", "ru_RU"})},
          {"customDictionaryPath", ""},
          {"fastMode", false},
          {"statusBarPanes", json::array({"path", "position", "selection", "character", "encoding",
                                          "validity", "insmode"})},
          {"treeElements", json::object()},
          {"showIds", true},
          {"showBookStyles", false}}},
        {"other",
         {{"defaultEncoding", "utf-8"},
          {"keepEncoding", false},
          {"keepBackup", true},
          {"restorePosition", true},
          {"scriptsFolder", ""},
          {"genresFolder", ""},
          {"dictionariesFolder", ""},
          {"templateFolder", ""},
          {"askOnNonClearImage", true},
          {"insertClearImages", false},
          {"pasteImageFormat", "jpeg"},
          {"jpegQuality", 90},
          {"nbspDisplayChar", "\u00A0"},
          {"versionCheck", "everyStart"},
          {"switchKeyboardLayout", false},
          {"keyboardLayoutId", ""},
          {"keyboardLayoutName", ""},
          {"openFromOutside", "ask"},
          {"startupMode", "fb2"}}},
        {"words", {{"showExclusionsInWordsDialog", false}}},
        {"pdf",
         {{"defaultPageSize", "a4"},
          {"textFont", "noto-serif"},
          {"textSize", "standard"},
          {"margins", "standard"},
          {"customTextSize", 115},
          {"customMargin", 22},
          {"zip", false}}},
        {"markdown", {{"includePictures", true}}},
        {"txt",
         {{"encodingMode", "utf-8"},
          {"encodings",
           {{"en", "windows-1252"},
            {"ru", "windows-1251"},
            {"uk", "windows-1251"},
            {"other", "utf-8"}}},
          {"bom", false},
          {"zip", false},
          {"imagePlaceholders", "all"}}},
        {"mobi",
         {{"format", "joint"},
          {"tocPlacement", "afterTitle"},
          {"seriesInTitle", "seriesAndNumber"},
          {"openAt", "titlePage"},
          {"kf8PopupFootnotes", true},
          {"zip", false}}},
        {"docx",
         {{"defaultFormat", "docx"},
          {"defaultPageSize", "a4"},
          {"margins", "standard"},
          {"customMargin", 22},
          {"fontFamily", "Georgia"},
          {"customFontFamily", ""},
          {"textSizePt", 12},
          {"tocPlacement", "afterTitle"},
          {"notesPlacement", "footnotes"},
          {"zip", false}}},
        {"imports", {{"pdf", {{"useOcr", true}}}}},
        {"ocr",
         {{"folder", ""},
          {"autoDetect", true},
          {"enabledLanguages", json::array({"eng", "rus"})},
          {"importDpiMode", "current"},
          {"importDpi", 300},
          {"defaultPageView", "fitPage"},
          {"autoDetectTitles", true},
          {"autoDetectInlineStyles", true},
          {"autoDetectScripts", true}}},
        {"ocrEditor",
         {{"rejoinHyphens", true}, {"mergeParagraphs", true}, {"linkSuperscriptNotes", true}}},
        {"maximaLibrary",
         {{"enabled", false},
          {"domain", std::string(lookup::kDefaultMaximaLibraryDomain)},
          {"verifiedFingerprint", ""}}},
        {"package", {{"autoCoverPdf", true}, {"autoCoverEpub", true}, {"autoCoverMobi", true}}},
        {"session",
         {{"windowGeometry", nullptr},
          {"toolbars",
           {{"commands", true},
            {"scripts", true},
            {"links", true},
            {"table", true},
            {"status", true}}},
          {"treeVisible", true},
          {"treeWidth", 260},
          {"findHistory", json::array()},
          {"replaceHistory", json::array()},
          {"toolbarLayouts", json::object()},
          {"lastFileDialogFolder", ""},
          {"aiPanelWidth", 360},
          {"aiPanelVisible", true},
          {"tableDialog",
           {{"rows", 2}, {"columns", 2}, {"headerRow", false}, {"headerColumn", false}}}}},
        {"ai",
         {{"mode", "disabled"},
          {"freeServiceId", "ovhcloud"},
          {"custom", {{"address", "https://api.openai.com/v1"}, {"key", ""}, {"model", ""}}},
          {"customVerified", {{"fingerprint", ""}, {"model", ""}, {"at", ""}}},
          {"agreements", json::array()},
          {"effort", nullptr}}},
    };
}

// ---------------------------------------------------------------- validation ---------------

std::vector<Invalid> sanitize(json& settings) {
    std::vector<Invalid> invalid;
    if (!settings.is_object()) {
        invalid.push_back({"", "settings root is not an object"});
        settings = defaults();
        return invalid;
    }
    const json def = defaults();
    for (const auto& field : schema()) {
        const json* default_value = find_path(def, field.path);
        json* value = find_or_create_path(settings, field.path);
        if (field.kind == Kind::optional_timestamp) {
            // No default: a missing or null value leaves the key out, an invalid one is removed.
            const std::string reason = value->is_null() ? "" : check_value(field, *value);
            if (!reason.empty()) {
                invalid.push_back({field.path, reason});
            }
            if (value->is_null() || !reason.empty()) {
                erase_path(settings, field.path);
            }
            continue;
        }
        const bool missing = value->is_null() && field.kind != Kind::nullable_object &&
                             field.kind != Kind::window_geometry;
        if (missing) {
            *value = *default_value;
            continue;
        }
        if (field.kind == Kind::agreement_list && value->is_array()) {
            // Malformed elements are dropped on load; the well-formed ones stay (reported once
            // by the field name).
            json kept = json::array();
            for (const auto& item : *value) {
                if (is_agreement(item)) {
                    kept.push_back(item);
                }
            }
            if (kept.size() != value->size()) {
                invalid.push_back({field.path, "malformed agreements dropped"});
                *value = std::move(kept);
            }
            continue;
        }
        const std::string reason = check_value(field, *value);
        if (!reason.empty()) {
            invalid.push_back({field.path, reason});
            *value = *default_value;
            continue;
        }
        if (field.kind == Kind::string_array && value->size() > kMaxHistory) {
            value->erase(value->begin() + static_cast<std::ptrdiff_t>(kMaxHistory), value->end());
        }
        if (field.kind == Kind::bool_map) {
            // Fill missing toolbar flags with defaults.
            for (auto it = default_value->begin(); it != default_value->end(); ++it) {
                if (!value->contains(it.key())) {
                    (*value)[it.key()] = it.value();
                }
            }
        }
    }
    (*find_or_create_path(settings, "schemaVersion")) = kSchemaVersion;
    apply_fingerprint_invariant(settings);
    return invalid;
}

void validate_patch(const json& patch) {
    if (!patch.is_object()) {
        throw SettingsError("", "patch must be an object");
    }
    for (const auto& field : schema()) {
        const json* value = find_path(patch, field.path);
        if (value == nullptr || value->is_null()) {
            continue;  // absent or reset-to-default
        }
        const std::string reason = check_value(field, *value);
        if (!reason.empty()) {
            throw SettingsError(field.path, reason);
        }
    }
    // Sections must stay objects.
    for (const char* section :
         {"view", "other", "words", "session", "ai", "imports", "ocr", "maximaLibrary"}) {
        auto it = patch.find(section);
        if (it != patch.end() && !it->is_null() && !it->is_object()) {
            throw SettingsError(section, "expected an object");
        }
    }
    // So must every nested group a known key lives in ("ai.custom").
    for (const auto& field : schema()) {
        const auto parts = split_path(field.path);
        std::string prefix;
        for (std::size_t i = 0; i + 1 < parts.size(); ++i) {
            prefix += (i == 0 ? "" : ".") + parts[i];
            const json* node = find_path(patch, prefix);
            if (node == nullptr) {
                break;
            }
            if (!node->is_null() && !node->is_object()) {
                throw SettingsError(prefix, "expected an object");
            }
        }
    }
}

void merge_patch(json& target, const json& patch, const json& defaults_node) {
    if (!patch.is_object()) {
        target = patch;
        return;
    }
    if (!target.is_object()) {
        target = json::object();
    }
    for (auto it = patch.begin(); it != patch.end(); ++it) {
        const json* def = defaults_node.is_object() && defaults_node.contains(it.key())
                              ? &defaults_node[it.key()]
                              : nullptr;
        if (it->is_null()) {
            if (def != nullptr) {
                target[it.key()] = *def;
            } else {
                target.erase(it.key());
            }
            continue;
        }
        // Objects merge member-wise except the two records that are always written whole: the
        // window placement and the AI verification record.
        if (it->is_object() && (def == nullptr || def->is_object() || def->is_null()) &&
            it.key() != "windowGeometry" && it.key() != "customVerified") {
            json& child = target[it.key()];
            merge_patch(child, *it, def != nullptr ? *def : json());
        } else {
            target[it.key()] = *it;
        }
    }
}

// ---------------------------------------------------------------- store --------------------

SettingsStore::SettingsStore(std::filesystem::path file)
    : file_(std::move(file)), settings_(defaults()) {}

void SettingsStore::load() {
    settings_ = defaults();
    std::error_code ec;
    if (!std::filesystem::exists(file_, ec)) {
        return;
    }
    json parsed;
    try {
        parsed = json::parse(atomic_file::read_file(file_), nullptr, true, true);
    } catch (const json::parse_error& e) {
        // The exception class and the byte position only - never the text around it (the file
        // may hold the AI key; review D5, R10.2).
        log::error("core", "settings.unreadable", "settings.json could not be read; defaults used",
                   log::extras({{"path", platform::utf8_from_path(file_)},
                                {"exception", exception_class(e)},
                                {"position", std::to_string(e.byte)}}));
        return;
    } catch (const std::exception& e) {
        log::error("core", "settings.unreadable", "settings.json could not be read; defaults used",
                   log::extras({{"path", platform::utf8_from_path(file_)},
                                {"exception", exception_class(e)}}));
        return;
    }
    settings_ = std::move(parsed);
    for (const auto& invalid : sanitize(settings_)) {
        log_invalid(invalid);
    }
}

bool SettingsStore::save() const {
    try {
        std::error_code ec;
        std::filesystem::create_directories(file_.parent_path(), ec);
        // Several copies share the file (feature 008): under the lock, write this copy's changed
        // keys into the file as it is now; keys missing there (new defaults) are filled in, every
        // other key of the file stays as another copy left it.
        store_lock::StoreLock lock(file_);
        json out = settings_;
        if (std::filesystem::exists(file_, ec)) {
            json on_disk = json::parse(atomic_file::read_file(file_), nullptr, false, true);
            if (on_disk.is_object()) {
                for (const auto& pointer : changed_) {
                    const json::json_pointer at(pointer);
                    if (settings_.contains(at)) {
                        on_disk[at] = settings_.at(at);
                    } else if (on_disk.contains(at) && on_disk.contains(at.parent_pointer())) {
                        on_disk[at.parent_pointer()].erase(at.back());  // removed by a null
                    }
                }
                for (auto& [section, values] : settings_.items()) {
                    if (!on_disk.contains(section) || !on_disk[section].is_object() ||
                        !values.is_object()) {
                        if (!on_disk.contains(section))
                            on_disk[section] = values;
                        continue;
                    }
                    for (auto& [key, value] : values.items()) {
                        if (!on_disk[section].contains(key))
                            on_disk[section][key] = value;
                    }
                }
                out = std::move(on_disk);
            }
        }
        atomic_file::write_atomic(file_, out.dump(2) + "\n");
        changed_.clear();
        return true;
    } catch (const atomic_file::WriteError& e) {
        log::error("core", "settings.writeFailed", "settings.json could not be written",
                   log::extras({{"path", e.path}, {"reason", e.reason}}));
        return false;
    }
}

ApplyResult SettingsStore::apply_patch(const json& patch) {
    validate_patch(patch);
    const std::string old_language = get_string("view.uiLanguage", "system");
    json updated = settings_;
    merge_patch(updated, patch, defaults());
    for (const auto& invalid : sanitize(updated)) {
        // Only reachable through nested invalid structure not covered by validate_patch.
        throw SettingsError(invalid.field, invalid.reason);
    }
    for (const auto& op : json::diff(settings_, updated)) {
        const std::string path = op.value("path", std::string{});
        const auto second = path.find('/', path.find('/', 1) + 1);
        changed_.insert(second == std::string::npos ? path : path.substr(0, second));
    }
    settings_ = std::move(updated);
    save();
    ApplyResult result;
    result.settings = settings_;
    result.restartRequired = get_string("view.uiLanguage", "system") != old_language;
    return result;
}

std::string SettingsStore::get_string(const std::string& dotted_path,
                                      const std::string& fallback) const {
    const json* v = find_path(settings_, dotted_path);
    return (v != nullptr && v->is_string()) ? v->get<std::string>() : fallback;
}

bool SettingsStore::get_bool(const std::string& dotted_path, bool fallback) const {
    const json* v = find_path(settings_, dotted_path);
    return (v != nullptr && v->is_boolean()) ? v->get<bool>() : fallback;
}

int SettingsStore::get_int(const std::string& dotted_path, int fallback) const {
    const json* v = find_path(settings_, dotted_path);
    return (v != nullptr && v->is_number_integer()) ? v->get<int>() : fallback;
}

const std::vector<std::string>& export_section_names() {
    static const std::vector<std::string> names = {"pdf", "markdown", "txt", "mobi", "docx"};
    return names;
}

json export_sections_copy(const json& full_settings) {
    return sanitize_export_sections(json::object(), full_settings);
}

json sanitize_export_sections(const json& stored_exports, const json& fallback_global) {
    const json def = defaults();
    json synth = def;
    const auto& names = export_section_names();
    for (const std::string& sec : names) {
        const json& sec_def = def.at(sec);
        if (stored_exports.is_object() && stored_exports.contains(sec) &&
            stored_exports.at(sec).is_object()) {
            merge_patch(synth[sec], stored_exports.at(sec), sec_def);
        } else if (fallback_global.is_object() && fallback_global.contains(sec) &&
                   fallback_global.at(sec).is_object()) {
            merge_patch(synth[sec], fallback_global.at(sec), sec_def);
        }
    }
    sanitize(synth);

    json out = json::object();
    for (const std::string& sec : names) {
        out[sec] = std::move(synth[sec]);
    }
    if (stored_exports.is_object()) {
        for (auto it = stored_exports.begin(); it != stored_exports.end(); ++it) {
            if (!out.contains(it.key()) && it->is_object()) {
                out[it.key()] = it.value();
            }
        }
    }
    return out;
}

}  // namespace mfbe::settings
