// Feature 025: JSON serialization/deserialization and invariant normalization for
// OcrProjectDocument, OcrLogicalPage, OcrPageArea, and OcrAreaRecognition (data-model.md §1).
#include <mfbe/case_fold.hpp>
#include <mfbe/ocr_project.hpp>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <map>
#include <random>
#include <set>
#include <sstream>
#include <string_view>

namespace mfbe::ocr_project {
namespace {

using nlohmann::json;

double clamp_finite(double v, double lo, double hi, double fallback = 0.0) {
    if (!std::isfinite(v)) {
        return fallback;
    }
    return std::clamp(v, lo, hi);
}

int normalize_rotation_cw(int r) {
    int m = ((r % 360) + 360) % 360;
    if (m >= 45 && m < 135) {
        return 90;
    }
    if (m >= 135 && m < 225) {
        return 180;
    }
    if (m >= 225 && m < 315) {
        return 270;
    }
    return 0;
}

NormalizedRect normalize_rect(NormalizedRect r) {
    r.x = clamp_finite(r.x, 0.0, 0.995, 0.0);
    r.y = clamp_finite(r.y, 0.0, 0.995, 0.0);
    r.w = clamp_finite(r.w, 0.005, 1.0 - r.x, 0.005);
    r.h = clamp_finite(r.h, 0.005, 1.0 - r.y, 0.005);
    if (r.x + r.w > 1.0) {
        r.w = std::max(0.005, 1.0 - r.x);
    }
    if (r.y + r.h > 1.0) {
        r.h = std::max(0.005, 1.0 - r.y);
    }
    return r;
}

OcrCropMargins normalize_crop(OcrCropMargins c) {
    c.left = clamp_finite(c.left, 0.0, 0.8, 0.0);
    c.right = clamp_finite(c.right, 0.0, 0.8, 0.0);
    c.top = clamp_finite(c.top, 0.0, 0.8, 0.0);
    c.bottom = clamp_finite(c.bottom, 0.0, 0.8, 0.0);
    if (c.left + c.right >= 0.85) {
        const double scale = 0.84 / (c.left + c.right);
        c.left *= scale;
        c.right *= scale;
    }
    if (c.top + c.bottom >= 0.85) {
        const double scale = 0.84 / (c.top + c.bottom);
        c.top *= scale;
        c.bottom *= scale;
    }
    return c;
}

bool valid_split_kind(const std::string& k) {
    return k == "none" || k == "verticalLeft" || k == "verticalRight" || k == "horizontalTop" ||
           k == "horizontalBottom";
}

bool valid_area_type(const std::string& t) {
    return t == "text" || t == "notes" || t == "image" || t == "ignored";
}

bool valid_rec_source(const std::string& s) {
    return s == "ocr" || s == "embedded" || s == "manual";
}

bool valid_sample_status(const std::string& s) {
    return s == "pending" || s == "confirmed" || s == "excluded";
}

bool valid_started_from(const std::string& s) {
    return s == "base" || s == "previous";
}

bool valid_training_preset(const std::string& s) {
    return s == "quick" || s == "standard" || s == "thorough";
}

std::string trim_copy(std::string_view s) {
    std::size_t a = 0;
    std::size_t b = s.size();
    while (a < b && std::isspace(static_cast<unsigned char>(s[a])) != 0) {
        ++a;
    }
    while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1])) != 0) {
        --b;
    }
    return std::string(s.substr(a, b - a));
}

std::string strip_newlines(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        if (c == '\r' || c == '\n') {
            out.push_back(' ');
        } else {
            out.push_back(c);
        }
    }
    return trim_copy(out);
}

std::string fold_ascii_copy(std::string_view s) {
    std::string out = trim_copy(s);
    std::transform(out.begin(), out.end(), out.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return out;
}

bool is_safe_id_token(std::string_view s) {
    if (s.empty() || s.size() > 64) {
        return false;
    }
    for (char c : s) {
        const unsigned char u = static_cast<unsigned char>(c);
        if (std::isalnum(u) == 0 && c != '_' && c != '-') {
            return false;
        }
    }
    return true;
}

std::string make_prefixed_id(const char* prefix) {
    std::random_device rd;
    std::ostringstream oss;
    oss << prefix << std::hex << rd();
    return oss.str();
}

// Clamps UTF-8 byte string to at most `max_codepoints` Unicode scalar values without splitting a
// multi-byte UTF-8 sequence.
std::string truncate_utf8_chars(std::string_view s, std::size_t max_codepoints) {
    std::size_t count = 0;
    std::size_t i = 0;
    while (i < s.size() && count < max_codepoints) {
        const unsigned char b = static_cast<unsigned char>(s[i]);
        std::size_t step = 1;
        if ((b & 0xE0u) == 0xC0u) {
            step = 2;
        } else if ((b & 0xF0u) == 0xE0u) {
            step = 3;
        } else if ((b & 0xF8u) == 0xF0u) {
            step = 4;
        }
        if (i + step > s.size()) {
            break;
        }
        i += step;
        ++count;
    }
    return std::string(s.substr(0, i));
}

bool is_safe_archive_entry(std::string_view name) {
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

std::string default_extension_for_media_type(std::string_view media_type) {
    if (media_type == "application/pdf") {
        return ".pdf";
    }
    if (media_type == "image/tiff") {
        return ".tif";
    }
    if (media_type == "image/jpeg") {
        return ".jpg";
    }
    if (media_type == "image/png") {
        return ".png";
    }
    if (media_type == "image/webp") {
        return ".webp";
    }
    if (media_type == "image/bmp") {
        return ".bmp";
    }
    if (media_type == "image/gif") {
        return ".gif";
    }
    return ".bin";
}

json source_to_json(const OcrProjectSource& src) {
    return json{{"id", src.id},
                {"entry", src.entry},
                {"fileName", src.file_name},
                {"mediaType", src.media_type},
                {"pageCount", src.page_count}};
}

OcrProjectSource source_from_json(const json& j) {
    OcrProjectSource s;
    if (!j.is_object()) {
        return s;
    }
    s.id = j.value("id", std::string{});
    s.entry = j.value("entry", std::string{});
    s.file_name = j.value("fileName", std::string{});
    s.media_type = j.value("mediaType", std::string("application/pdf"));
    s.page_count = std::max(1, j.value("pageCount", 1));
    return s;
}

json rect_to_json(const NormalizedRect& r) {
    return json{{"x", r.x}, {"y", r.y}, {"w", r.w}, {"h", r.h}};
}

NormalizedRect rect_from_json(const json& j) {
    NormalizedRect r;
    if (!j.is_object()) {
        return r;
    }
    r.x = j.value("x", 0.0);
    r.y = j.value("y", 0.0);
    r.w = j.value("w", 0.0);
    r.h = j.value("h", 0.0);
    return normalize_rect(r);
}

}  // namespace

bool is_valid_semantic_role(std::string_view role) {
    return role == "body" || role == "heading1" || role == "heading2" || role == "heading3" ||
           role == "subtitle" || role == "cite" || role == "epigraph" || role == "poem" ||
           role == "note";
}

bool is_heading_semantic_role(std::string_view role) {
    return role == "heading1" || role == "heading2" || role == "heading3";
}

bool is_valid_inline_style(std::string_view style) {
    return style == "italic" || style == "bold" || style == "sup" || style == "sub";
}

int utf16_length(std::string_view utf8) {
    int len = 0;
    std::size_t i = 0;
    while (i < utf8.size()) {
        const unsigned char b = static_cast<unsigned char>(utf8[i]);
        if (b < 0x80u) {
            ++len;
            ++i;
        } else if ((b & 0xE0u) == 0xC0u) {
            ++len;
            i += std::min<std::size_t>(2, utf8.size() - i);
        } else if ((b & 0xF0u) == 0xE0u) {
            ++len;
            i += std::min<std::size_t>(3, utf8.size() - i);
        } else if ((b & 0xF8u) == 0xF0u) {
            // Non-BMP code points encode as a UTF-16 surrogate pair (2 code units).
            len += 2;
            i += std::min<std::size_t>(4, utf8.size() - i);
        } else {
            ++len;
            ++i;
        }
    }
    return len;
}

void normalize_inline_styles(std::vector<OcrInlineStyleSpan>& styles, int text_utf16_len) {
    if (text_utf16_len <= 0 || styles.empty()) {
        styles.clear();
        return;
    }

    auto style_rank = [](std::string_view s) -> int {
        if (s == "bold")
            return 0;
        if (s == "italic")
            return 1;
        if (s == "sup")
            return 2;
        if (s == "sub")
            return 3;
        return 4;
    };

    // Pass 1: clamp ranges, drop invalid/empty spans, enforce sup/sub mutual exclusion (later
    // wins).
    std::vector<OcrInlineStyleSpan> cleaned;
    cleaned.reserve(styles.size());
    for (const auto& raw : styles) {
        if (!is_valid_inline_style(raw.style)) {
            continue;
        }
        const int s = std::clamp(raw.start, 0, text_utf16_len);
        const int e = std::clamp(raw.end, 0, text_utf16_len);
        if (e <= s) {
            continue;
        }
        if (raw.style == "sup" || raw.style == "sub") {
            const std::string opposite = raw.style == "sup" ? "sub" : "sup";
            std::vector<OcrInlineStyleSpan> next;
            next.reserve(cleaned.size() + 2);
            for (const auto& prev : cleaned) {
                if (prev.style != opposite || prev.end <= s || prev.start >= e) {
                    next.push_back(prev);
                    continue;
                }
                if (prev.start < s) {
                    next.push_back(OcrInlineStyleSpan{prev.start, s, prev.style});
                }
                if (prev.end > e) {
                    next.push_back(OcrInlineStyleSpan{e, prev.end, prev.style});
                }
            }
            cleaned = std::move(next);
        }
        cleaned.push_back(OcrInlineStyleSpan{s, e, raw.style});
    }

    // Pass 2: merge overlapping or adjacent spans of the same style.
    std::vector<OcrInlineStyleSpan> merged;
    for (const char* kind : {"bold", "italic", "sup", "sub"}) {
        std::vector<std::pair<int, int>> intervals;
        for (const auto& sp : cleaned) {
            if (sp.style == kind) {
                intervals.emplace_back(sp.start, sp.end);
            }
        }
        if (intervals.empty()) {
            continue;
        }
        std::sort(intervals.begin(), intervals.end());
        int cur_s = intervals[0].first;
        int cur_e = intervals[0].second;
        for (std::size_t i = 1; i < intervals.size(); ++i) {
            if (intervals[i].first <= cur_e) {
                cur_e = std::max(cur_e, intervals[i].second);
            } else {
                merged.push_back(OcrInlineStyleSpan{cur_s, cur_e, kind});
                cur_s = intervals[i].first;
                cur_e = intervals[i].second;
            }
        }
        merged.push_back(OcrInlineStyleSpan{cur_s, cur_e, kind});
    }

    // Pass 3: canonical sort by (start, end, style).
    std::sort(merged.begin(), merged.end(),
              [&](const OcrInlineStyleSpan& a, const OcrInlineStyleSpan& b) {
                  if (a.start != b.start)
                      return a.start < b.start;
                  if (a.end != b.end)
                      return a.end < b.end;
                  return style_rank(a.style) < style_rank(b.style);
              });
    styles = std::move(merged);
}

void normalize_style_calibration(OcrFontStyleCalibration& cal) {
    auto clamp_opt = [](std::optional<double>& v, double lo, double hi) {
        if (!v.has_value()) {
            return;
        }
        if (!std::isfinite(*v)) {
            v.reset();
            return;
        }
        *v = std::clamp(*v, lo, hi);
    };
    clamp_opt(cal.normal_slant_deg, -20.0, 20.0);
    clamp_opt(cal.italic_slant_deg, -20.0, 35.0);
    clamp_opt(cal.italic_slant_threshold_deg, 4.5, 14.0);
    clamp_opt(cal.normal_stroke_width_px, 0.2, 50.0);
    clamp_opt(cal.bold_stroke_width_px, 0.2, 80.0);
    clamp_opt(cal.bold_stroke_ratio, 1.15, 1.75);
    clamp_opt(cal.sup_max_height_ratio, 0.45, 0.80);
    clamp_opt(cal.sup_baseline_lift_ratio, 0.12, 0.45);
    clamp_opt(cal.sub_max_height_ratio, 0.45, 0.80);
    clamp_opt(cal.sub_baseline_drop_ratio, 0.08, 0.35);
    cal.count_normal = std::max(0, cal.count_normal);
    cal.count_italic = std::max(0, cal.count_italic);
    cal.count_bold = std::max(0, cal.count_bold);
    cal.count_sup = std::max(0, cal.count_sup);
    cal.count_sub = std::max(0, cal.count_sub);
}

json to_json(const OcrInlineStyleSpan& span) {
    return json{{"start", span.start}, {"end", span.end}, {"style", span.style}};
}

json to_json(const OcrFontStyleCalibration& cal) {
    json j = json::object();
    if (cal.normal_slant_deg.has_value())
        j["normalSlantDeg"] = *cal.normal_slant_deg;
    if (cal.italic_slant_deg.has_value())
        j["italicSlantDeg"] = *cal.italic_slant_deg;
    if (cal.italic_slant_threshold_deg.has_value())
        j["italicSlantThresholdDeg"] = *cal.italic_slant_threshold_deg;
    if (cal.normal_stroke_width_px.has_value())
        j["normalStrokeWidthPx"] = *cal.normal_stroke_width_px;
    if (cal.bold_stroke_width_px.has_value())
        j["boldStrokeWidthPx"] = *cal.bold_stroke_width_px;
    if (cal.bold_stroke_ratio.has_value())
        j["boldStrokeRatio"] = *cal.bold_stroke_ratio;
    if (cal.sup_max_height_ratio.has_value())
        j["supMaxHeightRatio"] = *cal.sup_max_height_ratio;
    if (cal.sup_baseline_lift_ratio.has_value())
        j["supBaselineLiftRatio"] = *cal.sup_baseline_lift_ratio;
    if (cal.sub_max_height_ratio.has_value())
        j["subMaxHeightRatio"] = *cal.sub_max_height_ratio;
    if (cal.sub_baseline_drop_ratio.has_value())
        j["subBaselineDropRatio"] = *cal.sub_baseline_drop_ratio;
    if (cal.has_sample_counts) {
        j["sampleCounts"] = json{{"normal", cal.count_normal},
                                 {"italic", cal.count_italic},
                                 {"bold", cal.count_bold},
                                 {"sup", cal.count_sup},
                                 {"sub", cal.count_sub}};
    }
    return j;
}

OcrFontStyleCalibration style_calibration_from_json(const json& j) {
    OcrFontStyleCalibration cal;
    if (!j.is_object()) {
        return cal;
    }
    auto read_opt = [&](const char* key) -> std::optional<double> {
        if (j.contains(key) && j[key].is_number()) {
            return j[key].get<double>();
        }
        return std::nullopt;
    };
    cal.normal_slant_deg = read_opt("normalSlantDeg");
    cal.italic_slant_deg = read_opt("italicSlantDeg");
    cal.italic_slant_threshold_deg = read_opt("italicSlantThresholdDeg");
    cal.normal_stroke_width_px = read_opt("normalStrokeWidthPx");
    cal.bold_stroke_width_px = read_opt("boldStrokeWidthPx");
    cal.bold_stroke_ratio = read_opt("boldStrokeRatio");
    cal.sup_max_height_ratio = read_opt("supMaxHeightRatio");
    cal.sup_baseline_lift_ratio = read_opt("supBaselineLiftRatio");
    cal.sub_max_height_ratio = read_opt("subMaxHeightRatio");
    cal.sub_baseline_drop_ratio = read_opt("subBaselineDropRatio");
    if (j.contains("sampleCounts") && j["sampleCounts"].is_object()) {
        const auto& sc = j["sampleCounts"];
        cal.has_sample_counts = true;
        cal.count_normal = std::max(0, sc.value("normal", 0));
        cal.count_italic = std::max(0, sc.value("italic", 0));
        cal.count_bold = std::max(0, sc.value("bold", 0));
        cal.count_sup = std::max(0, sc.value("sup", 0));
        cal.count_sub = std::max(0, sc.value("sub", 0));
    }
    normalize_style_calibration(cal);
    return cal;
}

json to_json(const OcrAreaRecognition& rec) {
    json words = json::array();
    for (const auto& w : rec.uncertain_words) {
        json item{{"start", w.start}, {"end", w.end}, {"conf", w.conf}};
        if (w.box.has_value()) {
            item["box"] = rect_to_json(*w.box);
        }
        words.push_back(std::move(item));
    }
    json styles = json::array();
    for (const auto& sp : rec.styles) {
        styles.push_back(to_json(sp));
    }
    return json{{"text", rec.text},
                {"source", rec.source},
                {"detectedLang", rec.detected_lang},
                {"userEdited", rec.user_edited},
                {"stale", rec.stale},
                {"uncertainWords", std::move(words)},
                {"styles", std::move(styles)}};
}

OcrAreaRecognition recognition_from_json(const json& j) {
    OcrAreaRecognition rec;
    if (!j.is_object()) {
        return rec;
    }
    rec.text = j.value("text", std::string{});
    rec.source = j.value("source", std::string("ocr"));
    if (!valid_rec_source(rec.source)) {
        rec.source = "ocr";
    }
    rec.detected_lang = j.value("detectedLang", std::string{});
    rec.user_edited = j.value("userEdited", false);
    rec.stale = j.value("stale", false);
    if (j.contains("uncertainWords") && j["uncertainWords"].is_array()) {
        for (const auto& item : j["uncertainWords"]) {
            if (!item.is_object()) {
                continue;
            }
            OcrUncertainWord w;
            w.start = std::max(0, item.value("start", 0));
            w.end = std::max(w.start, item.value("end", w.start));
            w.conf = std::clamp(item.value("conf", 0), 0, 100);
            if (item.contains("box") && item["box"].is_object()) {
                w.box = rect_from_json(item["box"]);
            }
            if (w.end > w.start) {
                rec.uncertain_words.push_back(std::move(w));
            }
        }
    }
    if (j.contains("styles") && j["styles"].is_array()) {
        for (const auto& item : j["styles"]) {
            if (!item.is_object()) {
                continue;
            }
            OcrInlineStyleSpan sp;
            sp.start = std::max(0, item.value("start", 0));
            sp.end = std::max(sp.start, item.value("end", sp.start));
            sp.style = item.value("style", std::string{});
            if (sp.end > sp.start && is_valid_inline_style(sp.style)) {
                rec.styles.push_back(std::move(sp));
            }
        }
        normalize_inline_styles(rec.styles, utf16_length(rec.text));
    }
    return rec;
}

json to_json(const OcrPageArea& area) {
    json j{{"id", area.id},
           {"type", area.type},
           {"rect", rect_to_json(area.rect)},
           {"order", area.order},
           {"language", area.language},
           {"sectionTitle", area.section_title},
           {"semanticRole", area.semantic_role.empty() ? "body" : area.semantic_role},
           {"roleUserEdited", area.role_user_edited},
           {"applyPageCleanup", area.apply_page_cleanup},
           {"recognition", nullptr}};
    if (area.recognition.has_value()) {
        j["recognition"] = to_json(*area.recognition);
    }
    return j;
}

OcrPageArea area_from_json(const json& j) {
    OcrPageArea a;
    if (!j.is_object()) {
        return a;
    }
    a.id = j.value("id", std::string{});
    a.type = j.value("type", std::string("text"));
    const bool legacy_notes_type = (a.type == "notes");
    if (legacy_notes_type) {
        a.type = "text";
    } else if (!valid_area_type(a.type)) {
        a.type = "text";
    }
    if (j.contains("rect")) {
        a.rect = rect_from_json(j["rect"]);
    }
    a.order = std::max(0, j.value("order", 0));
    a.language = j.value("language", std::string("auto"));
    if (a.language.empty()) {
        a.language = "auto";
    }
    a.section_title = j.value("sectionTitle", false);
    if (legacy_notes_type) {
        a.semantic_role = "note";
        a.section_title = false;
    } else if (j.contains("semanticRole") && j["semanticRole"].is_string()) {
        const std::string role = j["semanticRole"].get<std::string>();
        a.semantic_role = is_valid_semantic_role(role) ? role : "body";
        a.section_title = is_heading_semantic_role(a.semantic_role);
    } else if (a.section_title) {
        a.semantic_role = "heading1";
    } else {
        a.semantic_role = "body";
    }
    a.role_user_edited = j.value("roleUserEdited", false);
    a.apply_page_cleanup = j.value("applyPageCleanup", false);
    if (j.contains("recognition") && j["recognition"].is_object()) {
        a.recognition = recognition_from_json(j["recognition"]);
    }
    return a;
}

json to_json(const OcrLogicalPage& page) {
    json areas = json::array();
    for (const auto& a : page.areas) {
        areas.push_back(to_json(a));
    }
    return json{
        {"id", page.id},
        {"imageEntry", page.image_entry},
        {"textEntry", page.text_entry},
        {"widthPx", page.width_px},
        {"heightPx", page.height_px},
        {"dpi", page.dpi},
        {"sourceId", page.source_id},
        {"sourcePage", page.source_page},
        {"split", {{"kind", page.split.kind}, {"ratio", page.split.ratio}}},
        {"transform",
         {{"rotationCw", page.transform.rotation_cw},
          {"skewDeg", page.transform.skew_deg},
          {"crop",
           {{"left", page.transform.crop.left},
            {"top", page.transform.crop.top},
            {"right", page.transform.crop.right},
            {"bottom", page.transform.crop.bottom}}}}},
        {"cleanup",
         {{"backgroundNorm", page.cleanup.background_norm},
          {"despeckle", page.cleanup.despeckle},
          {"brightness", page.cleanup.brightness},
          {"contrast", page.cleanup.contrast},
          {"invert", page.cleanup.invert},
          {"adaptiveBinarize", page.cleanup.adaptive_binarize},
          {"binarizeThreshold", page.cleanup.binarize_threshold},
          {"strokeWeight", page.cleanup.stroke_weight}}},
        {"ignored", page.ignored},
        {"hasEmbeddedText", page.has_embedded_text},
        {"areas", std::move(areas)},
    };
}

OcrLogicalPage page_from_json(const json& j) {
    OcrLogicalPage p;
    if (!j.is_object()) {
        return p;
    }
    p.id = j.value("id", std::string{});
    p.image_entry = j.value("imageEntry", std::string{});
    p.text_entry = j.value("textEntry", std::string{});
    p.width_px = std::max(0, j.value("widthPx", 0));
    p.height_px = std::max(0, j.value("heightPx", 0));
    p.dpi = j.value("dpi", 300);
    p.source_id = j.value("sourceId", std::string{});
    p.source_page = std::max(1, j.value("sourcePage", 1));
    if (j.contains("split") && j["split"].is_object()) {
        const auto& s = j["split"];
        p.split.kind = s.value("kind", std::string("none"));
        p.split.ratio = s.value("ratio", 0.5);
    }
    if (j.contains("transform") && j["transform"].is_object()) {
        const auto& tr = j["transform"];
        p.transform.rotation_cw = tr.value("rotationCw", 0);
        p.transform.skew_deg = tr.value("skewDeg", 0.0);
        if (tr.contains("crop") && tr["crop"].is_object()) {
            const auto& c = tr["crop"];
            p.transform.crop.left = c.value("left", 0.0);
            p.transform.crop.top = c.value("top", 0.0);
            p.transform.crop.right = c.value("right", 0.0);
            p.transform.crop.bottom = c.value("bottom", 0.0);
        }
    }
    if (j.contains("cleanup") && j["cleanup"].is_object()) {
        const auto& cl = j["cleanup"];
        p.cleanup.background_norm = cl.value("backgroundNorm", false);
        p.cleanup.despeckle = cl.value("despeckle", false);
        p.cleanup.brightness = cl.value("brightness", 0);
        p.cleanup.contrast = cl.value("contrast", 0);
        p.cleanup.invert = cl.value("invert", false);
        p.cleanup.adaptive_binarize = cl.value("adaptiveBinarize", false);
        p.cleanup.binarize_threshold = cl.value("binarizeThreshold", 0);
        p.cleanup.stroke_weight = cl.value("strokeWeight", 0);
    }
    p.ignored = j.value("ignored", false);
    p.has_embedded_text = j.value("hasEmbeddedText", false);
    if (j.contains("areas") && j["areas"].is_array()) {
        for (const auto& item : j["areas"]) {
            if (item.is_object()) {
                p.areas.push_back(area_from_json(item));
            }
        }
    }
    return p;
}

json to_json(const OcrWordEntry& entry) {
    return json{{"word", entry.word},
                {"language", entry.language.empty() ? "all" : entry.language}};
}

OcrWordEntry word_entry_from_json(const json& j) {
    OcrWordEntry e;
    if (j.is_string()) {
        e.word = strip_newlines(j.get<std::string>());
        e.language = "all";
        return e;
    }
    if (!j.is_object()) {
        return e;
    }
    e.word = strip_newlines(j.value("word", std::string{}));
    e.language = trim_copy(j.value("language", std::string("all")));
    if (e.language.empty()) {
        e.language = "all";
    }
    return e;
}

json to_json(const OcrSubstitutionRule& rule, bool include_language) {
    json j{{"id", rule.id},           {"find", rule.find},
           {"replace", rule.replace}, {"matchCase", rule.match_case},
           {"regex", rule.regex},     {"enabled", rule.enabled}};
    if (include_language) {
        j["language"] = rule.language.empty() ? "all" : rule.language;
    }
    return j;
}

OcrSubstitutionRule substitution_rule_from_json(const json& j) {
    OcrSubstitutionRule r;
    if (!j.is_object()) {
        return r;
    }
    r.id = trim_copy(j.value("id", std::string{}));
    r.find = j.value("find", std::string{});
    r.replace = j.value("replace", std::string{});
    r.match_case = j.value("matchCase", true);
    r.regex = j.value("regex", false);
    r.enabled = j.value("enabled", true);
    r.language = trim_copy(j.value("language", std::string("all")));
    if (r.language.empty()) {
        r.language = "all";
    }
    return r;
}

json to_json(const OcrGlobalAccuracyConfig& cfg) {
    json words = json::array();
    for (const auto& w : cfg.words) {
        words.push_back(to_json(w));
    }
    json rules = json::array();
    for (const auto& r : cfg.rules) {
        rules.push_back(to_json(r, /*include_language=*/true));
    }
    return json{{"version", cfg.version <= 0 ? 1 : cfg.version},
                {"words", std::move(words)},
                {"rules", std::move(rules)}};
}

OcrGlobalAccuracyConfig global_accuracy_from_json(const json& j) {
    OcrGlobalAccuracyConfig cfg;
    if (!j.is_object()) {
        return cfg;
    }
    cfg.version = j.value("version", 1);
    if (j.contains("words") && j["words"].is_array()) {
        for (const auto& item : j["words"]) {
            OcrWordEntry w = word_entry_from_json(item);
            if (!w.word.empty()) {
                cfg.words.push_back(std::move(w));
            }
        }
    }
    if (j.contains("rules") && j["rules"].is_array()) {
        for (const auto& item : j["rules"]) {
            if (item.is_object()) {
                cfg.rules.push_back(substitution_rule_from_json(item));
            }
        }
    }
    normalize_global_accuracy(cfg);
    return cfg;
}

json to_json(const OcrProjectAccuracyConfig& cfg) {
    json rules = json::array();
    for (const auto& r : cfg.rules) {
        rules.push_back(to_json(r, /*include_language=*/false));
    }
    return json{{"includeGlobalWords", cfg.include_global_words},
                {"applyGlobalRules", cfg.apply_global_rules},
                {"suppressedGlobalRuleIds", cfg.suppressed_global_rule_ids},
                {"words", cfg.words},
                {"rules", std::move(rules)}};
}

OcrProjectAccuracyConfig project_accuracy_from_json(const json& j) {
    OcrProjectAccuracyConfig cfg;
    if (!j.is_object()) {
        return cfg;
    }
    cfg.include_global_words = j.value("includeGlobalWords", true);
    cfg.apply_global_rules = j.value("applyGlobalRules", true);
    if (j.contains("suppressedGlobalRuleIds") && j["suppressedGlobalRuleIds"].is_array()) {
        for (const auto& item : j["suppressedGlobalRuleIds"]) {
            if (item.is_string()) {
                std::string id = trim_copy(item.get<std::string>());
                if (!id.empty()) {
                    cfg.suppressed_global_rule_ids.push_back(std::move(id));
                }
            }
        }
    }
    if (j.contains("words") && j["words"].is_array()) {
        for (const auto& item : j["words"]) {
            if (item.is_string()) {
                std::string w = strip_newlines(item.get<std::string>());
                if (!w.empty()) {
                    cfg.words.push_back(std::move(w));
                }
            }
        }
    }
    if (j.contains("rules") && j["rules"].is_array()) {
        for (const auto& item : j["rules"]) {
            if (item.is_object()) {
                cfg.rules.push_back(substitution_rule_from_json(item));
            }
        }
    }
    normalize_project_accuracy(cfg);
    return cfg;
}

void normalize_global_accuracy(OcrGlobalAccuracyConfig& cfg) {
    cfg.version = 1;
    std::vector<OcrWordEntry> clean_words;
    std::set<std::pair<std::string, std::string>> seen_words;
    for (auto& w : cfg.words) {
        w.word = strip_newlines(w.word);
        w.language = fold_ascii_copy(w.language);
        if (w.language.empty()) {
            w.language = "all";
        }
        if (w.word.empty()) {
            continue;
        }
        if (seen_words.emplace(w.word, w.language).second) {
            clean_words.push_back(std::move(w));
        }
    }
    cfg.words = std::move(clean_words);

    std::set<std::string> seen_ids;
    for (auto& r : cfg.rules) {
        r.language = fold_ascii_copy(r.language);
        if (r.language.empty()) {
            r.language = "all";
        }
        if (!is_safe_id_token(r.id) || !seen_ids.insert(r.id).second) {
            do {
                r.id = make_prefixed_id("sr_");
            } while (!seen_ids.insert(r.id).second);
        }
    }
}

void normalize_project_accuracy(OcrProjectAccuracyConfig& cfg) {
    std::vector<std::string> clean_sup;
    std::set<std::string> seen_sup;
    for (auto& id : cfg.suppressed_global_rule_ids) {
        id = trim_copy(id);
        if (!id.empty() && seen_sup.insert(id).second) {
            clean_sup.push_back(std::move(id));
        }
    }
    cfg.suppressed_global_rule_ids = std::move(clean_sup);

    std::vector<std::string> clean_words;
    std::set<std::string> seen_words;
    for (auto& w : cfg.words) {
        w = strip_newlines(w);
        if (!w.empty() && seen_words.insert(w).second) {
            clean_words.push_back(std::move(w));
        }
    }
    cfg.words = std::move(clean_words);

    std::set<std::string> seen_ids;
    for (auto& r : cfg.rules) {
        r.language = "all";
        if (!is_safe_id_token(r.id) || !seen_ids.insert(r.id).second) {
            do {
                r.id = make_prefixed_id("sr_");
            } while (!seen_ids.insert(r.id).second);
        }
    }
}

json to_json(const OcrTrainingSampleLine& line) {
    json styles = json::array();
    for (const auto& sp : line.styles) {
        styles.push_back(to_json(sp));
    }
    return json{{"id", line.id},
                {"pageId", line.page_id},
                {"areaId", line.area_id},
                {"rect", rect_to_json(line.rect)},
                {"imageEntry", line.image_entry},
                {"text", line.text},
                {"rawOcrText", line.raw_ocr_text},
                {"status", line.status},
                {"manualCrop", line.manual_crop},
                {"styles", std::move(styles)}};
}

OcrTrainingSampleLine training_sample_line_from_json(const json& j) {
    OcrTrainingSampleLine line;
    if (!j.is_object()) {
        return line;
    }
    line.id = trim_copy(j.value("id", std::string{}));
    line.page_id = trim_copy(j.value("pageId", std::string{}));
    line.area_id = trim_copy(j.value("areaId", std::string{}));
    if (j.contains("rect")) {
        line.rect = rect_from_json(j["rect"]);
    }
    line.image_entry = j.value("imageEntry", std::string{});
    line.text = strip_newlines(j.value("text", std::string{}));
    line.raw_ocr_text = strip_newlines(j.value("rawOcrText", std::string{}));
    line.status = j.value("status", std::string("pending"));
    if (!valid_sample_status(line.status)) {
        line.status = "pending";
    }
    line.manual_crop = j.value("manualCrop", false);
    if (j.contains("styles") && j["styles"].is_array()) {
        for (const auto& item : j["styles"]) {
            if (!item.is_object()) {
                continue;
            }
            OcrInlineStyleSpan sp;
            sp.start = std::max(0, item.value("start", 0));
            sp.end = std::max(sp.start, item.value("end", sp.start));
            sp.style = item.value("style", std::string{});
            if (sp.end > sp.start && is_valid_inline_style(sp.style)) {
                line.styles.push_back(std::move(sp));
            }
        }
        normalize_inline_styles(line.styles, utf16_length(line.text));
    }
    return line;
}

json to_json(const OcrTrainingIterationRecord& rec) {
    return json{{"iteration", rec.iteration},      {"timestamp", rec.timestamp},
                {"startedFrom", rec.started_from}, {"preset", rec.preset},
                {"stepsRun", rec.steps_run},       {"trainLines", rec.train_lines},
                {"evalLines", rec.eval_lines},     {"baselineCer", rec.baseline_cer},
                {"trainedCer", rec.trained_cer}};
}

OcrTrainingIterationRecord training_iteration_from_json(const json& j) {
    OcrTrainingIterationRecord rec;
    if (!j.is_object()) {
        return rec;
    }
    rec.iteration = std::max(1, j.value("iteration", 1));
    rec.timestamp = j.value("timestamp", std::string{});
    rec.started_from = j.value("startedFrom", std::string("base"));
    if (!valid_started_from(rec.started_from)) {
        rec.started_from = "base";
    }
    rec.preset = j.value("preset", std::string("standard"));
    if (!valid_training_preset(rec.preset)) {
        rec.preset = "standard";
    }
    rec.steps_run = std::max(0, j.value("stepsRun", 0));
    rec.train_lines = std::max(0, j.value("trainLines", 0));
    rec.eval_lines = std::max(0, j.value("evalLines", 0));
    rec.baseline_cer = j.value("baselineCer", -1.0);
    rec.trained_cer = j.value("trainedCer", -1.0);
    return rec;
}

json to_json(const OcrProjectTrainedFont& font) {
    json samples = json::array();
    for (const auto& s : font.samples) {
        samples.push_back(to_json(s));
    }
    json history = json::array();
    for (const auto& h : font.history) {
        history.push_back(to_json(h));
    }
    json j{{"id", font.id},
           {"name", font.name},
           {"baseLanguage", font.base_language},
           {"modelEntry", font.model_entry},
           {"hasModel", font.has_model},
           {"iteration", font.iteration},
           {"baselineCer", font.baseline_cer},
           {"trainedCer", font.trained_cer},
           {"samples", std::move(samples)},
           {"history", std::move(history)}};
    if (font.style_calibration.has_value()) {
        j["styleCalibration"] = to_json(*font.style_calibration);
    }
    return j;
}

OcrProjectTrainedFont trained_font_from_json(const json& j) {
    OcrProjectTrainedFont font;
    if (!j.is_object()) {
        return font;
    }
    font.id = trim_copy(j.value("id", std::string{}));
    font.name = trim_copy(j.value("name", std::string{}));
    font.base_language = trim_copy(j.value("baseLanguage", std::string{}));
    font.model_entry = j.value("modelEntry", std::string{});
    font.has_model = j.value("hasModel", !font.model_entry.empty());
    font.iteration = std::max(0, j.value("iteration", 0));
    font.baseline_cer = j.value("baselineCer", -1.0);
    font.trained_cer = j.value("trainedCer", -1.0);
    if (j.contains("samples") && j["samples"].is_array()) {
        for (const auto& item : j["samples"]) {
            if (item.is_object()) {
                font.samples.push_back(training_sample_line_from_json(item));
            }
        }
    }
    if (j.contains("history") && j["history"].is_array()) {
        for (const auto& item : j["history"]) {
            if (item.is_object()) {
                font.history.push_back(training_iteration_from_json(item));
            }
        }
    }
    if (j.contains("styleCalibration") && j["styleCalibration"].is_object()) {
        font.style_calibration = style_calibration_from_json(j["styleCalibration"]);
    }
    return font;
}

bool validate_project_font_names(const OcrProjectDocument& doc, std::string& error_out) {
    std::set<std::string> folded_names;
    for (const auto& font : doc.trained_fonts) {
        const std::string trimmed = trim_copy(font.name);
        if (trimmed.empty()) {
            error_out = "project trained font name must not be empty";
            return false;
        }
        const std::string key = mfbe::text::fold_case(trimmed);
        if (!folded_names.insert(key).second) {
            error_out = "duplicate project trained font name: " + trimmed;
            return false;
        }
    }
    return true;
}

json to_json(const OcrProjectDocument& doc) {
    json sources = json::array();
    for (const auto& s : doc.sources) {
        sources.push_back(source_to_json(s));
    }
    json pages = json::array();
    for (const auto& p : doc.pages) {
        pages.push_back(to_json(p));
    }
    json cover = nullptr;
    if (doc.cover.has_value()) {
        cover = json{{"kind", doc.cover->kind},
                     {"pageId", doc.cover->page_id},
                     {"areaId", doc.cover->kind == "area" && !doc.cover->area_id.empty()
                                    ? json(doc.cover->area_id)
                                    : json(nullptr)},
                     {"applyPageCleanup", doc.cover->apply_page_cleanup}};
    }
    json trained_fonts = json::array();
    for (const auto& f : doc.trained_fonts) {
        trained_fonts.push_back(to_json(f));
    }
    return json{{"schemaVersion", doc.schema_version},
                {"sourceFileName", doc.source_file_name},
                {"sourcePageCount", doc.source_page_count},
                {"sources", std::move(sources)},
                {"pages", std::move(pages)},
                {"cover", std::move(cover)},
                {"descriptionXml", doc.description_xml},
                {"trainedFonts", std::move(trained_fonts)},
                {"defaultTrainedFontId", doc.default_trained_font_id},
                {"defaultTrainedFontIds", doc.default_trained_font_ids},
                {"defaultLanguage", doc.default_language},
                {"accuracy", to_json(doc.accuracy)}};
}

OcrProjectDocument project_from_json(const json& j) {
    OcrProjectDocument doc;
    if (!j.is_object()) {
        return doc;
    }
    doc.schema_version = j.value("schemaVersion", kProjectSchemaVersion);
    doc.source_file_name = j.value("sourceFileName", std::string{});
    doc.source_page_count = std::max(0, j.value("sourcePageCount", 0));
    if (j.contains("sources") && j["sources"].is_array()) {
        for (const auto& item : j["sources"]) {
            if (item.is_object()) {
                doc.sources.push_back(source_from_json(item));
            }
        }
    }
    if (j.contains("pages") && j["pages"].is_array()) {
        for (const auto& item : j["pages"]) {
            if (item.is_object()) {
                doc.pages.push_back(page_from_json(item));
            }
        }
    }
    if (j.contains("cover") && j["cover"].is_object()) {
        const auto& c = j["cover"];
        OcrCoverTarget cov;
        cov.kind = c.value("kind", std::string("page"));
        cov.page_id = c.value("pageId", std::string{});
        if (c.contains("areaId") && c["areaId"].is_string()) {
            cov.area_id = c["areaId"].get<std::string>();
        }
        cov.apply_page_cleanup = c.value("applyPageCleanup", false);
        doc.cover = std::move(cov);
    }
    doc.description_xml = j.value("descriptionXml", std::string{});
    if (j.contains("trainedFonts") && j["trainedFonts"].is_array()) {
        for (const auto& item : j["trainedFonts"]) {
            if (item.is_object()) {
                doc.trained_fonts.push_back(trained_font_from_json(item));
            }
        }
    }
    doc.default_trained_font_id = trim_copy(j.value("defaultTrainedFontId", std::string{}));
    if (j.contains("defaultTrainedFontIds") && j["defaultTrainedFontIds"].is_array()) {
        for (const auto& item : j["defaultTrainedFontIds"]) {
            if (item.is_string()) {
                const std::string fid = trim_copy(item.get<std::string>());
                if (!fid.empty()) {
                    doc.default_trained_font_ids.push_back(fid);
                }
            }
        }
        // Treat an explicitly supplied `defaultTrainedFontIds` array as authoritative so clearing
        // or updating it does not get resurrected by a stale legacy `defaultTrainedFontId`.
        if (!doc.default_trained_font_id.empty() &&
            std::find(doc.default_trained_font_ids.begin(), doc.default_trained_font_ids.end(),
                      doc.default_trained_font_id) == doc.default_trained_font_ids.end()) {
            doc.default_trained_font_id.clear();
        }
    } else if (!doc.default_trained_font_id.empty()) {
        doc.default_trained_font_ids.push_back(doc.default_trained_font_id);
    }
    doc.default_language = trim_copy(j.value("defaultLanguage", std::string{}));
    if (j.contains("accuracy") && j["accuracy"].is_object()) {
        doc.accuracy = project_accuracy_from_json(j["accuracy"]);
    }
    normalize_project(doc);
    return doc;
}

void normalize_project(OcrProjectDocument& doc) {
    if (doc.schema_version <= 0) {
        doc.schema_version = kProjectSchemaVersion;
    }
    if (doc.source_page_count < 0) {
        doc.source_page_count = 0;
    }

    if (doc.schema_version >= 2) {
        // Schema v2 is page-backed: <pages> is the spine and each page owns an immutable PNG asset
        // (`pages/<uuid>.png`) plus an optional embedded text sidecar (`pages/<uuid>.text.json`).
        doc.sources.clear();
        doc.source_page_count = static_cast<int>(doc.pages.size());

        std::set<std::string> used_page_ids;
        std::set<std::string> used_image_entries;
        std::set<std::string> used_text_entries;
        for (auto& page : doc.pages) {
            if (page.id.empty() || !used_page_ids.insert(page.id).second) {
                std::string candidate;
                do {
                    candidate = generate_page_uuid();
                } while (!used_page_ids.insert(candidate).second);
                page.id = std::move(candidate);
            }
            if (!is_safe_archive_entry(page.image_entry) ||
                page.image_entry.rfind("pages/", 0) != 0 ||
                !used_image_entries.insert(page.image_entry).second) {
                std::string candidate = "pages/" + page.id + ".png";
                while (!used_image_entries.insert(candidate).second) {
                    candidate = "pages/" + generate_page_uuid() + ".png";
                }
                page.image_entry = std::move(candidate);
            }
            if (!page.text_entry.empty()) {
                page.has_embedded_text = true;
            }
            if (page.has_embedded_text) {
                if (!is_safe_archive_entry(page.text_entry) ||
                    page.text_entry.rfind("pages/", 0) != 0 ||
                    !used_text_entries.insert(page.text_entry).second) {
                    std::string candidate = "pages/" + page.id + ".text.json";
                    while (!used_text_entries.insert(candidate).second) {
                        candidate = "pages/" + generate_page_uuid() + ".text.json";
                    }
                    page.text_entry = std::move(candidate);
                }
            } else {
                page.text_entry.clear();
            }
            page.width_px = std::max(0, page.width_px);
            page.height_px = std::max(0, page.height_px);
            page.dpi = page.dpi <= 0 ? 300 : std::clamp(page.dpi, 50, 2400);
            page.split.kind = "none";
            page.split.ratio = 0.5;
            page.transform.rotation_cw = normalize_rotation_cw(page.transform.rotation_cw);
            page.transform.skew_deg = clamp_finite(page.transform.skew_deg, -15.0, 15.0, 0.0);
            page.transform.crop = normalize_crop(page.transform.crop);
            page.cleanup.brightness = std::clamp(page.cleanup.brightness, -50, 50);
            page.cleanup.contrast = std::clamp(page.cleanup.contrast, -50, 50);
            page.cleanup.binarize_threshold = std::clamp(page.cleanup.binarize_threshold, -50, 50);
            page.cleanup.stroke_weight = std::clamp(page.cleanup.stroke_weight, -2, 2);
        }
    } else {
        // Legacy v1 normalization (kept for parsing v1 project.xml cleanly).
        if (doc.sources.empty()) {
            int inferred_pages = doc.source_page_count;
            if (inferred_pages <= 0) {
                for (const auto& p : doc.pages) {
                    inferred_pages = std::max(inferred_pages, p.source_page);
                }
            }
            OcrProjectSource single;
            single.id = "s_1";
            single.entry = "sources/s_1.pdf";
            single.file_name = doc.source_file_name.empty() ? "source.pdf" : doc.source_file_name;
            single.media_type = "application/pdf";
            single.page_count = std::max(1, inferred_pages);
            doc.sources.push_back(std::move(single));
        }

        std::set<std::string> used_source_ids;
        std::set<std::string> used_source_entries;
        std::map<std::string, int> pages_by_source_id;
        int next_source_num = 1;
        int total_source_pages = 0;
        for (auto& src : doc.sources) {
            if (src.id.empty() || !used_source_ids.insert(src.id).second) {
                std::string candidate;
                do {
                    candidate = "s_" + std::to_string(next_source_num++);
                } while (!used_source_ids.insert(candidate).second);
                src.id = std::move(candidate);
            }
            if (src.media_type.empty()) {
                src.media_type = "application/pdf";
            }
            if (src.file_name.empty()) {
                src.file_name = src.id + default_extension_for_media_type(src.media_type);
            }
            if (!is_safe_archive_entry(src.entry) ||
                !used_source_entries.insert(src.entry).second) {
                const std::string ext = default_extension_for_media_type(src.media_type);
                std::string candidate = "sources/" + src.id + ext;
                int suffix = 2;
                while (!used_source_entries.insert(candidate).second) {
                    candidate = "sources/" + src.id + "_" + std::to_string(suffix++) + ext;
                }
                src.entry = std::move(candidate);
            }
            src.page_count = std::max(1, src.page_count);
            pages_by_source_id[src.id] = src.page_count;
            total_source_pages += src.page_count;
        }
        if (doc.source_file_name.empty() && !doc.sources.empty()) {
            doc.source_file_name = doc.sources.front().file_name;
        }
        doc.source_page_count = total_source_pages;
        const std::string default_source_id = doc.sources.front().id;

        std::set<std::string> used_page_ids;
        int next_page_num = 1;
        for (auto& page : doc.pages) {
            if (page.id.empty() || !used_page_ids.insert(page.id).second) {
                std::string candidate;
                do {
                    candidate = "lp_" + std::to_string(next_page_num++);
                } while (!used_page_ids.insert(candidate).second);
                page.id = std::move(candidate);
            }
            if (page.source_id.empty() ||
                pages_by_source_id.find(page.source_id) == pages_by_source_id.end()) {
                page.source_id = default_source_id;
            }
            const int max_source_page = pages_by_source_id[page.source_id];
            page.source_page = std::clamp(page.source_page, 1, std::max(1, max_source_page));
            if (!valid_split_kind(page.split.kind)) {
                page.split.kind = "none";
            }
            if (page.split.kind == "none") {
                page.split.ratio = 0.5;
            } else {
                page.split.ratio = clamp_finite(page.split.ratio, 0.15, 0.85, 0.5);
            }
            page.transform.rotation_cw = normalize_rotation_cw(page.transform.rotation_cw);
            page.transform.skew_deg = clamp_finite(page.transform.skew_deg, -15.0, 15.0, 0.0);
            page.transform.crop = normalize_crop(page.transform.crop);
            page.cleanup.brightness = std::clamp(page.cleanup.brightness, -50, 50);
            page.cleanup.contrast = std::clamp(page.cleanup.contrast, -50, 50);
            page.cleanup.binarize_threshold = std::clamp(page.cleanup.binarize_threshold, -50, 50);
            page.cleanup.stroke_weight = std::clamp(page.cleanup.stroke_weight, -2, 2);
        }
    }

    for (auto& page : doc.pages) {
        // Enforce area type invariants and contiguous 1..K reading order for non-ignored areas.
        std::set<std::string> used_area_ids;
        int next_area_num = 1;
        for (auto& a : page.areas) {
            if (a.id.empty() || !used_area_ids.insert(a.id).second) {
                std::string candidate;
                do {
                    candidate = "a_" + std::to_string(next_area_num++);
                } while (!used_area_ids.insert(candidate).second);
                a.id = std::move(candidate);
            }
            if (a.type == "notes") {
                // Migrate legacy separate "notes" area type into unified text area with "note"
                // role.
                a.type = "text";
                a.semantic_role = "note";
                a.section_title = false;
            } else if (!valid_area_type(a.type)) {
                a.type = "text";
            }
            a.rect = normalize_rect(a.rect);
            if (a.type != "text") {
                a.section_title = false;
                a.semantic_role = "body";
                a.role_user_edited = false;
            } else {
                if (!is_valid_semantic_role(a.semantic_role)) {
                    a.semantic_role = a.section_title ? "heading1" : "body";
                } else if (a.semantic_role == "body" && a.section_title) {
                    // Legacy callers may set `section_title = true` while leaving `semantic_role`
                    // at its default `"body"`; promote to `"heading1"` so compatibility is
                    // preserved.
                    a.semantic_role = "heading1";
                }
                // Keep legacy section_title mirror strictly synced with heading1/2/3 roles.
                a.section_title = is_heading_semantic_role(a.semantic_role);
            }
            if (a.type != "image") {
                a.apply_page_cleanup = false;
            }
            if (a.type == "image" || a.type == "ignored") {
                a.language = "auto";
                a.recognition.reset();
            } else if (a.language.empty()) {
                a.language = "auto";
            }
            if (a.recognition.has_value()) {
                if (!valid_rec_source(a.recognition->source)) {
                    a.recognition->source = "ocr";
                }
                std::sort(a.recognition->uncertain_words.begin(),
                          a.recognition->uncertain_words.end(),
                          [](const OcrUncertainWord& lhs, const OcrUncertainWord& rhs) {
                              return lhs.start < rhs.start;
                          });
                normalize_inline_styles(a.recognition->styles, utf16_length(a.recognition->text));
            }
        }
        // Re-index non-ignored areas contiguously 1..K preserving relative order.
        std::vector<std::size_t> content_indices;
        for (std::size_t i = 0; i < page.areas.size(); ++i) {
            if (page.areas[i].type == "ignored") {
                page.areas[i].order = 0;
            } else {
                content_indices.push_back(i);
            }
        }
        std::stable_sort(content_indices.begin(), content_indices.end(),
                         [&](std::size_t i, std::size_t j) {
                             const int oi = page.areas[i].order > 0 ? page.areas[i].order : 1000000;
                             const int oj = page.areas[j].order > 0 ? page.areas[j].order : 1000000;
                             return oi < oj;
                         });
        int k = 1;
        for (std::size_t idx : content_indices) {
            page.areas[idx].order = k++;
        }
    }

    // Normalize project trained fonts, default font binding, and accuracy profile (schema v3).
    std::set<std::string> used_font_ids;
    std::set<std::string> used_model_entries;
    std::set<std::string> fonts_with_models;
    std::map<std::string, std::string> font_base_by_id;
    for (auto& font : doc.trained_fonts) {
        if (!is_safe_id_token(font.id) || !used_font_ids.insert(font.id).second) {
            do {
                font.id = make_prefixed_id("pf_");
            } while (!used_font_ids.insert(font.id).second);
        }
        font.name = truncate_utf8_chars(trim_copy(font.name), 64);
        font.base_language = trim_copy(font.base_language);
        if (font.base_language.empty()) {
            font.base_language = "eng";
        }
        font_base_by_id[font.id] = font.base_language;
        if (font.has_model) {
            if (!is_safe_archive_entry(font.model_entry) ||
                font.model_entry.rfind("fonts/", 0) != 0 ||
                !used_model_entries.insert(font.model_entry).second) {
                std::string cand = "fonts/" + font.id + ".traineddata";
                int suffix = 2;
                while (!used_model_entries.insert(cand).second) {
                    cand = "fonts/" + font.id + "_" + std::to_string(suffix++) + ".traineddata";
                }
                font.model_entry = std::move(cand);
            }
            fonts_with_models.insert(font.id);
        } else {
            font.model_entry.clear();
        }
        font.iteration = std::max(0, font.iteration);
        if (!std::isfinite(font.baseline_cer) || font.baseline_cer < 0.0) {
            font.baseline_cer = -1.0;
        } else {
            font.baseline_cer = std::clamp(font.baseline_cer, 0.0, 100.0);
        }
        if (!std::isfinite(font.trained_cer) || font.trained_cer < 0.0) {
            font.trained_cer = -1.0;
        } else {
            font.trained_cer = std::clamp(font.trained_cer, 0.0, 100.0);
        }
        std::set<std::string> used_line_ids;
        int next_line_num = 1;
        for (auto& line : font.samples) {
            if (!is_safe_id_token(line.id) || !used_line_ids.insert(line.id).second) {
                std::string cand;
                do {
                    cand = "ln_" + std::to_string(next_line_num++);
                } while (!used_line_ids.insert(cand).second);
                line.id = std::move(cand);
            }
            line.rect = normalize_rect(line.rect);
            if (!is_safe_archive_entry(line.image_entry) ||
                line.image_entry.rfind("fonts/", 0) != 0) {
                line.image_entry = "fonts/" + font.id + "/lines/" + line.id + ".png";
            }
            line.text = strip_newlines(line.text);
            line.raw_ocr_text = strip_newlines(line.raw_ocr_text);
            if (!valid_sample_status(line.status)) {
                line.status = "pending";
            }
            normalize_inline_styles(line.styles, utf16_length(line.text));
        }
        if (font.style_calibration.has_value()) {
            normalize_style_calibration(*font.style_calibration);
        }
        for (auto& h : font.history) {
            h.iteration = std::max(1, h.iteration);
            if (!valid_started_from(h.started_from)) {
                h.started_from = "base";
            }
            if (!valid_training_preset(h.preset)) {
                h.preset = "standard";
            }
            h.steps_run = std::max(0, h.steps_run);
            h.train_lines = std::max(0, h.train_lines);
            h.eval_lines = std::max(0, h.eval_lines);
            h.baseline_cer = std::isfinite(h.baseline_cer) && h.baseline_cer >= 0.0
                                 ? std::clamp(h.baseline_cer, 0.0, 100.0)
                                 : -1.0;
            h.trained_cer = std::isfinite(h.trained_cer) && h.trained_cer >= 0.0
                                ? std::clamp(h.trained_cer, 0.0, 100.0)
                                : -1.0;
        }
    }
    // Normalize per-base-language default trained fonts: keep only existing fonts with trained
    // models and at most one default font per base_language, syncing legacy
    // default_trained_font_id.
    {
        doc.default_trained_font_id = trim_copy(doc.default_trained_font_id);
        std::vector<std::string> merged;
        merged.reserve(doc.default_trained_font_ids.size() + 1);
        for (const auto& raw_id : doc.default_trained_font_ids) {
            const std::string fid = trim_copy(raw_id);
            if (!fid.empty()) {
                merged.push_back(fid);
            }
        }
        // Seed from legacy `default_trained_font_id` only when `default_trained_font_ids` is empty
        // so direct callers/legacy XML keep migrating cleanly without resurrecting removed IDs.
        if (merged.empty() && !doc.default_trained_font_id.empty()) {
            merged.push_back(doc.default_trained_font_id);
        }
        std::vector<std::string> normalized_ids;
        std::set<std::string> seen_ids;
        std::set<std::string> seen_bases;
        for (const auto& fid : merged) {
            if (!fonts_with_models.contains(fid) || !seen_ids.insert(fid).second) {
                continue;
            }
            const auto bit = font_base_by_id.find(fid);
            const std::string base = bit != font_base_by_id.end() ? bit->second : std::string{};
            if (!base.empty() && !seen_bases.insert(base).second) {
                continue;
            }
            normalized_ids.push_back(fid);
        }
        doc.default_trained_font_ids = std::move(normalized_ids);
        if (doc.default_trained_font_ids.empty()) {
            doc.default_trained_font_id.clear();
        } else if (std::find(doc.default_trained_font_ids.begin(),
                             doc.default_trained_font_ids.end(),
                             doc.default_trained_font_id) == doc.default_trained_font_ids.end()) {
            doc.default_trained_font_id = doc.default_trained_font_ids.front();
        }
    }
    auto normalize_lang_spec = [&](std::string_view raw,
                                   const std::string& empty_fallback) -> std::string {
        constexpr std::size_t kMaxTokens = 4;
        std::vector<std::string> out_tokens;
        std::set<std::string> seen;
        std::size_t start = 0;
        while (start <= raw.size() && out_tokens.size() < kMaxTokens) {
            const std::size_t plus = raw.find('+', start);
            const std::string_view part = plus == std::string_view::npos
                                              ? raw.substr(start)
                                              : raw.substr(start, plus - start);
            std::string tok = trim_copy(part);
            if (!tok.empty() && tok != "auto") {
                if (tok.rfind("project:", 0) == 0) {
                    const std::string fid = trim_copy(tok.substr(8));
                    if (fonts_with_models.contains(fid)) {
                        tok = "project:" + fid;
                    } else {
                        const auto bit = font_base_by_id.find(fid);
                        tok = (bit != font_base_by_id.end() && !bit->second.empty())
                                  ? bit->second
                                  : std::string{};
                    }
                }
                if (!tok.empty() && seen.insert(tok).second) {
                    out_tokens.push_back(std::move(tok));
                }
            }
            if (plus == std::string_view::npos) {
                break;
            }
            start = plus + 1;
        }
        if (out_tokens.empty()) {
            return empty_fallback;
        }
        std::string joined;
        for (std::size_t i = 0; i < out_tokens.size(); ++i) {
            if (i > 0) {
                joined.push_back('+');
            }
            joined += out_tokens[i];
        }
        return joined;
    };
    doc.default_language = normalize_lang_spec(doc.default_language, std::string{});
    for (auto& page : doc.pages) {
        for (auto& a : page.areas) {
            if (a.type == "text" || a.type == "notes") {
                a.language = normalize_lang_spec(a.language, std::string("auto"));
            }
        }
    }
    normalize_project_accuracy(doc.accuracy);

    // Enforce Cover target invariants: referenced page/image area must exist.
    if (doc.cover.has_value()) {
        const auto pit =
            std::find_if(doc.pages.begin(), doc.pages.end(),
                         [&](const OcrLogicalPage& p) { return p.id == doc.cover->page_id; });
        if (pit == doc.pages.end()) {
            doc.cover.reset();
        } else if (doc.cover->kind == "area") {
            const auto ait =
                std::find_if(pit->areas.begin(), pit->areas.end(), [&](const OcrPageArea& a) {
                    return a.id == doc.cover->area_id && a.type == "image";
                });
            if (ait == pit->areas.end()) {
                doc.cover.reset();
            } else {
                doc.cover->apply_page_cleanup = ait->apply_page_cleanup;
            }
        } else {
            doc.cover->kind = "page";
            doc.cover->area_id.clear();
        }
    }
}

namespace {

void order_rect_subset_xy(const std::vector<NormalizedRect>& rects,
                          std::vector<std::size_t> indices, std::vector<std::size_t>& out) {
    if (indices.size() <= 1) {
        if (!indices.empty()) {
            out.push_back(indices.front());
        }
        return;
    }

    constexpr double kOverlapTol = 0.002;
    auto by_y_then_x = [&](std::size_t a, std::size_t b) {
        if (rects[a].y != rects[b].y) {
            return rects[a].y < rects[b].y;
        }
        if (rects[a].x != rects[b].x) {
            return rects[a].x < rects[b].x;
        }
        return a < b;
    };
    auto by_x_then_y = [&](std::size_t a, std::size_t b) {
        if (rects[a].x != rects[b].x) {
            return rects[a].x < rects[b].x;
        }
        if (rects[a].y != rects[b].y) {
            return rects[a].y < rects[b].y;
        }
        return a < b;
    };

    // 1. Partition into vertically disjoint horizontal bands so an area strictly above another
    //    always sorts first regardless of horizontal alignment or tight line spacing.
    std::sort(indices.begin(), indices.end(), by_y_then_x);
    std::vector<std::vector<std::size_t>> bands;
    double band_max_bottom = 0.0;
    for (std::size_t idx : indices) {
        const auto& r = rects[idx];
        const double bottom = r.y + r.h;
        if (bands.empty() || r.y >= band_max_bottom - kOverlapTol) {
            bands.push_back({idx});
            band_max_bottom = bottom;
        } else {
            bands.back().push_back(idx);
            band_max_bottom = std::max(band_max_bottom, bottom);
        }
    }

    for (auto& band : bands) {
        if (band.size() == 1) {
            out.push_back(band.front());
            continue;
        }

        // 2. Within a band of vertically overlapping boxes, partition into horizontally disjoint
        //    columns (left-to-right) and recurse within each multi-area column.
        std::sort(band.begin(), band.end(), by_x_then_y);
        std::vector<std::vector<std::size_t>> columns;
        double col_max_right = 0.0;
        for (std::size_t idx : band) {
            const auto& r = rects[idx];
            const double right = r.x + r.w;
            if (columns.empty() || r.x >= col_max_right - kOverlapTol) {
                columns.push_back({idx});
                col_max_right = right;
            } else {
                columns.back().push_back(idx);
                col_max_right = std::max(col_max_right, right);
            }
        }

        if (columns.size() > 1) {
            for (auto& col : columns) {
                order_rect_subset_xy(rects, std::move(col), out);
            }
        } else {
            std::sort(band.begin(), band.end(), by_y_then_x);
            out.insert(out.end(), band.begin(), band.end());
        }
    }
}

}  // namespace

std::vector<std::size_t> order_rects_reading_order(const std::vector<NormalizedRect>& rects) {
    std::vector<std::size_t> indices(rects.size());
    for (std::size_t i = 0; i < rects.size(); ++i) {
        indices[i] = i;
    }
    std::vector<std::size_t> ordered;
    ordered.reserve(rects.size());
    order_rect_subset_xy(rects, std::move(indices), ordered);
    return ordered;
}

}  // namespace mfbe::ocr_project
