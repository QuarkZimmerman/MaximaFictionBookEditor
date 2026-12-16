// Feature 025 (T037, T061, T067; contracts/pdf-reader-interactive.md):
// Interactive OCR engine: bounded TessBaseAPI LRU cache, single-area OCR with Ignored masking &
// UTF-16 uncertain-word offsets, layout analysis, OSD auto-rotate, and embedded text extraction.
#include "pdf/reader/interactive_ocr.hpp"

#include "pdf/reader/ocr_lang.hpp"
#include "pdf/reader/reader.hpp"
#include "pdf/reader/scan_preprocess.hpp"

#include <mfbe/ocr.hpp>
#include <mfbe/utf8_paths.hpp>

#include <PDFDoc.h>
#include <TextOutputDev.h>
#include <algorithm>
#include <allheaders.h>
#include <cctype>
#include <cmath>
#include <map>
#include <set>
#include <string_view>
#include <tesseract/baseapi.h>
#include <tesseract/publictypes.h>

namespace mfbe::pdf_reader {
namespace {

constexpr int kUncertainConfThreshold = 75;

// Counts UTF-16 code units in a UTF-8 string so offsets match JavaScript String indexing.
int utf16_length(std::string_view utf8) {
    int units = 0;
    std::size_t i = 0;
    while (i < utf8.size()) {
        const unsigned char c = static_cast<unsigned char>(utf8[i]);
        if (c < 0x80u) {
            ++units;
            ++i;
        } else if ((c & 0xE0u) == 0xC0u) {
            ++units;
            i += 2;
        } else if ((c & 0xF0u) == 0xE0u) {
            ++units;
            i += 3;
        } else if ((c & 0xF8u) == 0xF0u) {
            units += 2;  // surrogate pair
            i += 4;
        } else {
            ++units;
            ++i;
        }
    }
    return units;
}

std::string trim_ws(std::string_view s) {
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

bool ends_with_soft_or_ascii_hyphen(const std::string& s, std::size_t& strip_bytes) {
    strip_bytes = 0;
    if (s.size() >= 2 && s.back() == '-') {
        const unsigned char prev = static_cast<unsigned char>(s[s.size() - 2]);
        if (prev >= 0x80u || std::isalpha(prev) != 0) {
            strip_bytes = 1;
            return true;
        }
    }
    // UTF-8 soft hyphen U+00AD (0xC2 0xAD)
    if (s.size() >= 3 && static_cast<unsigned char>(s[s.size() - 2]) == 0xC2u &&
        static_cast<unsigned char>(s[s.size() - 1]) == 0xADu) {
        strip_bytes = 2;
        return true;
    }
    return false;
}

bool starts_with_letter_not_upper_ascii(const std::string& s) {
    if (s.empty()) {
        return false;
    }
    const unsigned char c = static_cast<unsigned char>(s[0]);
    if (c < 0x80u) {
        return std::islower(c) != 0;
    }
    // Non-ASCII UTF-8 letters (Cyrillic, Latin-Extended, etc.): rejoin unless uppercase Cyrillic
    // (U+0410..U+042F -> 0xD0 0x90..0xAF) which signals a proper noun or new sentence.
    if (s.size() >= 2 && c == 0xD0u) {
        const unsigned char c2 = static_cast<unsigned char>(s[1]);
        if (c2 >= 0x90u && c2 <= 0xAFu) {
            return false;
        }
    }
    return true;
}

std::unique_ptr<tesseract::TessBaseAPI> init_tess_api(const std::filesystem::path& tessdata_dir,
                                                      const std::string& lang_spec,
                                                      tesseract::OcrEngineMode oem,
                                                      tesseract::PageSegMode psm) {
    auto api = std::make_unique<tesseract::TessBaseAPI>();
#ifdef _WIN32
    api->SetVariable("debug_file", "NUL");
#else
    api->SetVariable("debug_file", "/dev/null");
#endif
    const std::string dir = platform::utf8_from_path(tessdata_dir);
    if (api->Init(dir.c_str(), lang_spec.c_str(), oem) != 0) {
        return nullptr;
    }
    api->SetPageSegMode(psm);
    return api;
}

// Masks overlapping normalized `ignored_masks` inside `crop_pix` (corresponding to `area_rect`)
// with solid white (255).
void mask_ignored_regions_white(Pix* crop_pix, const ocr_project::NormalizedRect& area_rect,
                                const std::vector<ocr_project::NormalizedRect>& ignored_masks) {
    if (crop_pix == nullptr || ignored_masks.empty() || area_rect.w <= 1e-6 ||
        area_rect.h <= 1e-6) {
        return;
    }
    const int cw = pixGetWidth(crop_pix);
    const int ch = pixGetHeight(crop_pix);
    const int d = pixGetDepth(crop_pix);
    if (cw <= 0 || ch <= 0 || d != 8) {
        return;
    }
    l_uint32* data = pixGetData(crop_pix);
    const int wpl = pixGetWpl(crop_pix);
    const double ax1 = area_rect.x + area_rect.w;
    const double ay1 = area_rect.y + area_rect.h;
    for (const auto& mask : ignored_masks) {
        const double ix0 = std::max(area_rect.x, mask.x);
        const double iy0 = std::max(area_rect.y, mask.y);
        const double ix1 = std::min(ax1, mask.x + mask.w);
        const double iy1 = std::min(ay1, mask.y + mask.h);
        if (ix1 <= ix0 || iy1 <= iy0) {
            continue;
        }
        const int px0 = std::clamp(
            static_cast<int>(std::floor(((ix0 - area_rect.x) / area_rect.w) * cw)), 0, cw);
        const int py0 = std::clamp(
            static_cast<int>(std::floor(((iy0 - area_rect.y) / area_rect.h) * ch)), 0, ch);
        const int px1 = std::clamp(
            static_cast<int>(std::ceil(((ix1 - area_rect.x) / area_rect.w) * cw)), px0, cw);
        const int py1 = std::clamp(
            static_cast<int>(std::ceil(((iy1 - area_rect.y) / area_rect.h) * ch)), py0, ch);
        for (int y = py0; y < py1; ++y) {
            l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
            for (int x = px0; x < px1; ++x) {
                SET_DATA_BYTE(row, x, 255);
            }
        }
    }
}

struct AreaPassOutput {
    std::string text;
    double mean_conf = 0.0;
    double plain_ratio = 0.0;
    int word_count = 0;
    std::vector<ocr_project::OcrUncertainWord> uncertain_words;
};

AreaPassOutput run_area_tesseract(tesseract::TessBaseAPI& api, Pix* crop_gray, int dpi,
                                  const ocr_project::NormalizedRect& area_rect) {
    AreaPassOutput out;
    if (crop_gray == nullptr) {
        return out;
    }
    const int cw = pixGetWidth(crop_gray);
    const int ch = pixGetHeight(crop_gray);
    if (cw <= 0 || ch <= 0) {
        return out;
    }
    api.SetImage(crop_gray);
    api.SetSourceResolution(std::clamp(dpi, 72, 600));
    if (api.Recognize(nullptr) != 0) {
        api.Clear();
        return out;
    }

    std::unique_ptr<tesseract::ResultIterator> ri(api.GetIterator());
    if (!ri) {
        api.Clear();
        return out;
    }

    double conf_sum = 0.0;
    int plain_count = 0;
    int utf16_cursor = 0;
    bool first_para = true;
    bool at_para_start = true;
    bool at_line_start = true;

    do {
        if (ri->IsAtBeginningOf(tesseract::RIL_PARA)) {
            if (!first_para && !out.text.empty()) {
                out.text.push_back('\n');
                utf16_cursor += 1;
            }
            first_para = false;
            at_para_start = true;
            at_line_start = true;
        } else if (ri->IsAtBeginningOf(tesseract::RIL_TEXTLINE)) {
            at_line_start = true;
        }

        std::unique_ptr<char[]> raw(ri->GetUTF8Text(tesseract::RIL_WORD));
        if (!raw) {
            continue;
        }
        std::string word = trim_ws(raw.get());
        if (word.empty()) {
            continue;
        }

        const float conf = ri->Confidence(tesseract::RIL_WORD);
        conf_sum += static_cast<double>(conf);
        ++out.word_count;
        if (is_plain_word(word)) {
            ++plain_count;
        }

        bool rejoined_hyphen = false;
        if (!at_para_start) {
            std::size_t strip_bytes = 0;
            if (at_line_start && ends_with_soft_or_ascii_hyphen(out.text, strip_bytes) &&
                starts_with_letter_not_upper_ascii(word)) {
                // Rejoin in-paragraph hyphenated line wrap cleanly.
                const std::string removed = out.text.substr(out.text.size() - strip_bytes);
                const int removed_u16 = utf16_length(removed);
                out.text.erase(out.text.size() - strip_bytes);
                utf16_cursor -= removed_u16;
                if (!out.uncertain_words.empty() && out.uncertain_words.back().end > utf16_cursor) {
                    out.uncertain_words.back().end = utf16_cursor;
                    if (out.uncertain_words.back().end <= out.uncertain_words.back().start) {
                        out.uncertain_words.pop_back();
                    }
                }
                rejoined_hyphen = true;
            } else {
                out.text.push_back(' ');
                utf16_cursor += 1;
            }
        }

        const int word_start_u16 = utf16_cursor;
        out.text += word;
        const int word_len_u16 = utf16_length(word);
        utf16_cursor += word_len_u16;
        const int word_end_u16 = utf16_cursor;

        const int conf_int = std::clamp(static_cast<int>(std::lround(conf)), 0, 100);
        if (conf_int < kUncertainConfThreshold && word_end_u16 > word_start_u16) {
            ocr_project::OcrUncertainWord uw;
            uw.start = word_start_u16;
            uw.end = word_end_u16;
            uw.conf = conf_int;
            int bx1 = 0, by1 = 0, bx2 = 0, by2 = 0;
            if (ri->BoundingBox(tesseract::RIL_WORD, &bx1, &by1, &bx2, &by2) && bx2 > bx1 &&
                by2 > by1) {
                ocr_project::NormalizedRect nb;
                nb.x = std::clamp(area_rect.x + (static_cast<double>(bx1) / cw) * area_rect.w, 0.0,
                                  1.0);
                nb.y = std::clamp(area_rect.y + (static_cast<double>(by1) / ch) * area_rect.h, 0.0,
                                  1.0);
                nb.w = std::clamp((static_cast<double>(bx2 - bx1) / cw) * area_rect.w, 0.001,
                                  1.0 - nb.x);
                nb.h = std::clamp((static_cast<double>(by2 - by1) / ch) * area_rect.h, 0.001,
                                  1.0 - nb.y);
                uw.box = nb;
            }
            if (rejoined_hyphen && !out.uncertain_words.empty() &&
                out.uncertain_words.back().end == word_start_u16) {
                out.uncertain_words.back().end = word_end_u16;
                out.uncertain_words.back().conf =
                    std::min(out.uncertain_words.back().conf, conf_int);
            } else {
                out.uncertain_words.push_back(std::move(uw));
            }
        }

        at_para_start = false;
        at_line_start = false;
    } while (ri->Next(tesseract::RIL_WORD));

    api.Clear();
    if (out.word_count > 0) {
        out.mean_conf = conf_sum / static_cast<double>(out.word_count);
        out.plain_ratio = static_cast<double>(plain_count) / static_cast<double>(out.word_count);
    }
    return out;
}

bool region_has_visible_content(Pix* gray, int x0, int y0, int x1, int y1) {
    if (gray == nullptr || x1 <= x0 || y1 <= y0) {
        return false;
    }
    const int w = pixGetWidth(gray);
    const int h = pixGetHeight(gray);
    x0 = std::clamp(x0, 0, w - 1);
    y0 = std::clamp(y0, 0, h - 1);
    x1 = std::clamp(x1, x0 + 1, w);
    y1 = std::clamp(y1, y0 + 1, h);
    const l_uint32* data = pixGetData(gray);
    const int wpl = pixGetWpl(gray);
    const int step_x = std::max(1, (x1 - x0) / 80);
    const int step_y = std::max(1, (y1 - y0) / 80);
    int samples = 0;
    int dark = 0;
    for (int y = y0; y < y1; y += step_y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        for (int x = x0; x < x1; x += step_x) {
            const int v = static_cast<int>(GET_DATA_BYTE(row, x));
            ++samples;
            if (v < 235) {
                ++dark;
            }
        }
    }
    return samples > 0 && (static_cast<double>(dark) / samples) >= 0.008;
}

// Maps a normalized physical page point (px, py) in [0..1] through rotation -> split -> skew ->
// crop into logical page coordinates; returns false if clipped out by split or crop.
bool map_physical_point_to_logical(double px, double py, const ocr_project::OcrPageSplit& split,
                                   const ocr_project::OcrPageTransform& transform, double& lx,
                                   double& ly) {
    // 1. Orthogonal rotation CW
    const int rot = ((transform.rotation_cw % 360) + 360) % 360;
    double x = px;
    double y = py;
    if (rot == 90) {
        x = 1.0 - py;
        y = px;
    } else if (rot == 180) {
        x = 1.0 - px;
        y = 1.0 - py;
    } else if (rot == 270) {
        x = py;
        y = 1.0 - px;
    }

    // 2. Split slice
    const double ratio = std::clamp(split.ratio, 0.15, 0.85);
    if (split.kind == "verticalLeft") {
        if (x > ratio) {
            return false;
        }
        x = x / ratio;
    } else if (split.kind == "verticalRight") {
        if (x < ratio) {
            return false;
        }
        x = (x - ratio) / (1.0 - ratio);
    } else if (split.kind == "horizontalTop") {
        if (y > ratio) {
            return false;
        }
        y = y / ratio;
    } else if (split.kind == "horizontalBottom") {
        if (y < ratio) {
            return false;
        }
        y = (y - ratio) / (1.0 - ratio);
    }

    // 3. Fine skew rotation around (0.5, 0.5)
    if (std::fabs(transform.skew_deg) >= 0.05) {
        constexpr double kDegToRad = 3.14159265358979323846 / 180.0;
        const double rad = transform.skew_deg * kDegToRad;
        const double cs = std::cos(rad);
        const double sn = std::sin(rad);
        const double dx = x - 0.5;
        const double dy = y - 0.5;
        x = 0.5 + dx * cs - dy * sn;
        y = 0.5 + dx * sn + dy * cs;
    }

    // 4. Margin crop
    const double cw = 1.0 - transform.crop.left - transform.crop.right;
    const double ch = 1.0 - transform.crop.top - transform.crop.bottom;
    if (cw <= 0.05 || ch <= 0.05) {
        return false;
    }
    x = (x - transform.crop.left) / cw;
    y = (y - transform.crop.top) / ch;
    if (x < 0.0 || x > 1.0 || y < 0.0 || y > 1.0) {
        return false;
    }
    lx = x;
    ly = y;
    return true;
}

bool point_in_rect(double x, double y, const ocr_project::NormalizedRect& r) {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

}  // namespace

InteractiveOcrEngine::InteractiveOcrEngine(OcrOptions options, std::filesystem::path out_folder)
    : options_(std::move(options)), out_folder_(std::move(out_folder)) {
    options_.enabled = true;
}

InteractiveOcrEngine::~InteractiveOcrEngine() {
    clear_caches();
}

void InteractiveOcrEngine::clear_caches() {
    api_lru_.clear();
    osd_api_.reset();
    runtime_.reset();
}

void InteractiveOcrEngine::reconfigure(OcrOptions options) {
    clear_caches();
    options_ = std::move(options);
    options_.enabled = true;
}

bool InteractiveOcrEngine::ensure_initialized() {
    if (runtime_ && runtime_->initialized()) {
        return true;
    }
    // Always stage ALL installed packs across ocr_dirs when interactive mode runs so the user can
    // pick any installed language pack per-area (FR-012) even if disabled in auto-detect list.
    OcrOptions staged = options_;
    staged.enabled = true;
    std::set<std::string> seen(staged.languages.begin(), staged.languages.end());
    for (const auto& dir : staged.ocr_dirs) {
        std::error_code ec;
        if (!std::filesystem::is_directory(dir, ec)) {
            continue;
        }
        for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
            if (!entry.is_regular_file(ec)) {
                continue;
            }
            const auto& p = entry.path();
            if (p.extension() != ".traineddata") {
                continue;
            }
            const std::string stem = platform::utf8_from_path(p.stem());
            if (!ocr::is_valid_pack_code(stem)) {
                continue;
            }
            if (ocr::validate_traineddata_file(p).empty() && seen.insert(stem).second) {
                staged.languages.push_back(stem);
            }
        }
    }
    runtime_ = std::make_unique<OcrRuntime>(staged, out_folder_);
    return runtime_->initialize();
}

tesseract::TessBaseAPI* InteractiveOcrEngine::get_or_create_api(const std::string& lang_spec) {
    if (!ensure_initialized() || !runtime_) {
        return nullptr;
    }
    for (auto it = api_lru_.begin(); it != api_lru_.end(); ++it) {
        if (it->first == lang_spec) {
            if (it != api_lru_.begin()) {
                api_lru_.splice(api_lru_.begin(), api_lru_, it);
            }
            return it->second.get();
        }
    }
    auto api = init_tess_api(runtime_->tessdata_dir(), lang_spec, tesseract::OEM_LSTM_ONLY,
                             tesseract::PSM_AUTO);
    if (!api) {
        // Fallback to OEM_DEFAULT in case a legacy-only pack is selected.
        api = init_tess_api(runtime_->tessdata_dir(), lang_spec, tesseract::OEM_DEFAULT,
                            tesseract::PSM_AUTO);
    }
    if (!api) {
        return nullptr;
    }
    api_lru_.emplace_front(lang_spec, std::move(api));
    while (api_lru_.size() > kMaxCachedApis) {
        api_lru_.pop_back();
    }
    return api_lru_.front().second.get();
}

tesseract::TessBaseAPI* InteractiveOcrEngine::get_or_create_osd_api() {
    if (!ensure_initialized() || !runtime_ || !runtime_->osd_available()) {
        return nullptr;
    }
    if (!osd_api_) {
        osd_api_ = init_tess_api(runtime_->tessdata_dir(), "osd", tesseract::OEM_DEFAULT,
                                 tesseract::PSM_OSD_ONLY);
    }
    return osd_api_.get();
}

bool InteractiveOcrEngine::detect_orientation(Pix* gray_pix, int& delta_cw_out,
                                              double& confidence_out) {
    delta_cw_out = 0;
    confidence_out = 0.0;
    if (gray_pix == nullptr) {
        return false;
    }
    auto* osd = get_or_create_osd_api();
    if (osd == nullptr) {
        return true;  // gracefully report 0 when osd.traineddata is not installed
    }
    PixPtr gray;
    if (pixGetDepth(gray_pix) == 8) {
        gray.reset(pixClone(gray_pix));
    } else {
        gray.reset(pixConvertTo8(gray_pix, 0));
    }
    if (!gray) {
        return false;
    }
    osd->SetImage(gray.get());
    int orient_deg = 0;
    float orient_conf = 0.0f;
    const char* script_name = nullptr;
    float script_conf = 0.0f;
    if (osd->DetectOrientationScript(&orient_deg, &orient_conf, &script_name, &script_conf)) {
        confidence_out = static_cast<double>(orient_conf);
        if (orient_conf >= 2.0f) {
            const int norm_deg = ((orient_deg % 360) + 360) % 360;
            delta_cw_out = (360 - norm_deg) % 360;
        }
    }
    osd->Clear();
    return true;
}

std::vector<InteractiveLayoutArea> InteractiveOcrEngine::analyze_layout(
    Pix* rgb_or_gray_pix, bool mark_headers_footers_ignored) {
    std::vector<InteractiveLayoutArea> areas;
    if (rgb_or_gray_pix == nullptr) {
        return areas;
    }
    PixPtr gray;
    if (pixGetDepth(rgb_or_gray_pix) == 8) {
        gray.reset(pixClone(rgb_or_gray_pix));
    } else {
        gray.reset(pixConvertTo8(rgb_or_gray_pix, 0));
    }
    if (!gray) {
        return areas;
    }
    const int pw = pixGetWidth(gray.get());
    const int ph = pixGetHeight(gray.get());
    if (pw < 16 || ph < 16) {
        return areas;
    }

    // InitForAnalysePage() needs zero language packs (pure Leptonica/Tesseract layout engine).
    tesseract::TessBaseAPI layout_api;
#ifdef _WIN32
    layout_api.SetVariable("debug_file", "NUL");
#else
    layout_api.SetVariable("debug_file", "/dev/null");
#endif
    layout_api.InitForAnalysePage();
    layout_api.SetPageSegMode(tesseract::PSM_AUTO_ONLY);
    layout_api.SetImage(gray.get());
    std::unique_ptr<tesseract::PageIterator> it(layout_api.AnalyseLayout());
    if (!it) {
        layout_api.Clear();
        return areas;
    }

    do {
        int x1 = 0, y1 = 0, x2 = 0, y2 = 0;
        if (!it->BoundingBox(tesseract::RIL_BLOCK, &x1, &y1, &x2, &y2)) {
            continue;
        }
        if (x2 <= x1 || y2 <= y1) {
            continue;
        }
        const tesseract::PolyBlockType btype = it->BlockType();
        if (btype == tesseract::PT_HORZ_LINE || btype == tesseract::PT_VERT_LINE ||
            btype == tesseract::PT_NOISE || btype == tesseract::PT_UNKNOWN) {
            continue;
        }
        if (!region_has_visible_content(gray.get(), x1, y1, x2, y2)) {
            continue;
        }

        ocr_project::NormalizedRect r;
        r.x = std::clamp(static_cast<double>(x1) / pw, 0.0, 0.995);
        r.y = std::clamp(static_cast<double>(y1) / ph, 0.0, 0.995);
        r.w = std::clamp(static_cast<double>(x2 - x1) / pw, 0.005, 1.0 - r.x);
        r.h = std::clamp(static_cast<double>(y2 - y1) / ph, 0.005, 1.0 - r.y);

        // Skip tiny speckles (< 0.12% of page area).
        if (r.w * r.h < 0.0012 && r.w < 0.04) {
            continue;
        }

        const bool is_image =
            (btype == tesseract::PT_FLOWING_IMAGE || btype == tesseract::PT_HEADING_IMAGE ||
             btype == tesseract::PT_PULLOUT_IMAGE);
        std::string kind = is_image ? "image" : "text";

        // Optional running header / page-number footer detection (FR-013a).
        if (mark_headers_footers_ignored && kind == "text" && r.h <= 0.065) {
            const bool is_header = (r.y + r.h) <= 0.09;
            const bool is_footer = r.y >= 0.91;
            if (is_header || is_footer) {
                kind = "ignored";
            }
        }

        areas.push_back(InteractiveLayoutArea{std::move(kind), r});
    } while (it->Next(tesseract::RIL_BLOCK));

    layout_api.Clear();

    // Sort top-to-bottom, left-to-right for natural initial reading order.
    std::stable_sort(areas.begin(), areas.end(),
                     [](const InteractiveLayoutArea& a, const InteractiveLayoutArea& b) {
                         if (std::fabs(a.rect.y - b.rect.y) > 0.025) {
                             return a.rect.y < b.rect.y;
                         }
                         return a.rect.x < b.rect.x;
                     });
    return areas;
}

InteractiveRecognizeResult InteractiveOcrEngine::recognize_area(
    Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& rect,
    const std::vector<ocr_project::NormalizedRect>& ignored_masks,
    const std::string& requested_language) {
    InteractiveRecognizeResult res;
    if (transformed_gray_pix == nullptr) {
        res.error_code = "renderFailed";
        res.error_message = "Page image could not be rendered";
        return res;
    }
    if (!ensure_initialized() || !runtime_ || runtime_->active_packs().empty()) {
        res.error_code = "ocrNoLanguages";
        res.error_message = "No OCR language packs are installed";
        return res;
    }

    PixPtr gray;
    if (pixGetDepth(transformed_gray_pix) == 8) {
        gray.reset(pixClone(transformed_gray_pix));
    } else {
        gray.reset(pixConvertTo8(transformed_gray_pix, 0));
    }
    PixPtr crop = clip_normalized_rect(gray.get(), rect);
    if (!crop) {
        res.error_code = "cropFailed";
        res.error_message = "Could not crop area rectangle";
        return res;
    }
    mask_ignored_regions_white(crop.get(), rect, ignored_masks);

    // Build candidate pack list: explicit language -> strictly that pack; "auto" -> enabled
    // languages from Settings (or all installed packs if settings list is empty).
    std::vector<std::string> candidates;
    const bool is_auto = requested_language.empty() || requested_language == "auto";
    if (!is_auto) {
        const auto& staged = runtime_->active_packs();
        if (std::find(staged.begin(), staged.end(), requested_language) == staged.end()) {
            res.error_code = "ocrLanguageMissing";
            res.error_message =
                "Requested OCR language pack is not installed: " + requested_language;
            return res;
        }
        candidates.push_back(requested_language);
    } else {
        const auto& staged = runtime_->active_packs();
        for (const std::string& lang : options_.languages) {
            if (std::find(staged.begin(), staged.end(), lang) != staged.end()) {
                candidates.push_back(lang);
            }
        }
        if (candidates.empty()) {
            candidates = staged;
        }
    }

    if (candidates.empty()) {
        res.error_code = "ocrNoLanguages";
        res.error_message = "No OCR language packs available";
        return res;
    }

    // If single candidate or explicit language, run directly once.
    if (!is_auto || candidates.size() == 1) {
        auto* api = get_or_create_api(candidates.front());
        if (api == nullptr) {
            res.error_code = "ocrInitFailed";
            res.error_message = "Failed to initialize Tesseract for " + candidates.front();
            return res;
        }
        AreaPassOutput pass = run_area_tesseract(*api, crop.get(), dpi, rect);
        res.ok = true;
        res.text = std::move(pass.text);
        res.detected_lang = ocr::language_info_for_code(candidates.front()).fb2_lang;
        res.mean_conf = pass.mean_conf;
        res.uncertain_words = std::move(pass.uncertain_words);
        return res;
    }

    // Auto mode across multiple enabled packs: probe candidate packs and pick the highest scorer.
    AreaPassOutput best_pass;
    std::string best_pack = candidates.front();
    OcrCandidateScore best_score;
    bool have_best = false;

    // Optional OSD script hint to prioritize matching script packs first.
    std::string osd_script;
    if (auto* osd = get_or_create_osd_api()) {
        osd->SetImage(crop.get());
        int od = 0;
        float oc = 0.0f, sc = 0.0f;
        const char* sn = nullptr;
        if (osd->DetectOrientationScript(&od, &oc, &sn, &sc) && sn != nullptr && sc >= 2.0f) {
            osd_script = ocr::normalize_osd_script(sn);
        }
        osd->Clear();
    }
    if (!osd_script.empty()) {
        std::vector<std::string> script_matches;
        for (const auto& c : candidates) {
            if (ocr::language_info_for_code(c).script == osd_script) {
                script_matches.push_back(c);
            }
        }
        if (!script_matches.empty()) {
            candidates = std::move(script_matches);
        }
    }

    for (const std::string& cand : candidates) {
        auto* api = get_or_create_api(cand);
        if (api == nullptr) {
            continue;
        }
        AreaPassOutput pass = run_area_tesseract(*api, crop.get(), dpi, rect);
        const auto ev = evaluate_ocr_candidate(pass.text, cand, pass.mean_conf, pass.plain_ratio,
                                               pass.word_count);
        if (!have_best || ev.total_score > best_score.total_score) {
            have_best = true;
            best_score = ev;
            best_pack = cand;
            best_pass = std::move(pass);
        }
        // Fast exit when a pack yields very crisp high-confidence matching text.
        if (best_pass.word_count >= 5 && best_pass.mean_conf >= 88.0 &&
            best_pass.plain_ratio >= 0.85 && best_score.text_score >= 0.55) {
            break;
        }
    }

    if (!have_best) {
        res.error_code = "ocrInitFailed";
        res.error_message = "Failed to initialize any OCR language pack";
        return res;
    }

    res.ok = true;
    res.text = std::move(best_pass.text);
    res.detected_lang = ocr::language_info_for_code(best_pack).fb2_lang;
    res.mean_conf = best_pass.mean_conf;
    res.uncertain_words = std::move(best_pass.uncertain_words);
    return res;
}

InteractiveEmbeddedResult InteractiveOcrEngine::extract_embedded_text(
    PDFDoc& doc, int source_page, const ocr_project::OcrPageSplit& split,
    const ocr_project::OcrPageTransform& transform, const ocr_project::NormalizedRect& rect,
    const std::vector<ocr_project::NormalizedRect>& ignored_masks) {
    InteractiveEmbeddedResult out;
    if (source_page < 1 || source_page > doc.getNumPages()) {
        return out;
    }
    const double pw = doc.getPageCropWidth(source_page);
    const double ph = doc.getPageCropHeight(source_page);
    if (pw <= 1.0 || ph <= 1.0) {
        return out;
    }

    TextOutputDev device(nullptr, false, 0, false, false);
    doc.displayPage(&device, source_page, 72, 72, 0, true, false, false);
    std::unique_ptr<TextPage> text_page = device.takeText();
    if (!text_page) {
        out.ok = true;
        out.available = false;
        return out;
    }

    struct MappedWord {
        std::string text;
        double lx = 0.0;
        double ly = 0.0;
        double lh = 0.015;
    };
    std::vector<MappedWord> all_words;
    std::vector<MappedWord> kept;
    nlohmann::json page_words_json = nlohmann::json::array();

    TextWordList list(text_page.get(), false);
    for (const TextWord* word : list.getWords()) {
        if (word == nullptr || word->getLength() == 0) {
            continue;
        }
        const std::string t = trim_ws(*word->getText());
        if (t.empty()) {
            continue;
        }
        page_words_json.push_back({{"t", t}});

        double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        word->getBBox(&x0, &y0, &x1, &y1);
        const double cx = ((x0 + x1) * 0.5) / pw;
        const double cy = ((y0 + y1) * 0.5) / ph;
        double lx = 0.0, ly = 0.0;
        if (!map_physical_point_to_logical(cx, cy, split, transform, lx, ly)) {
            continue;
        }
        const double lh = std::max(0.005, (y1 - y0) / ph);
        all_words.push_back(MappedWord{t, lx, ly, lh});
        if (!point_in_rect(lx, ly, rect)) {
            continue;
        }
        bool masked = false;
        for (const auto& m : ignored_masks) {
            if (point_in_rect(lx, ly, m)) {
                masked = true;
                break;
            }
        }
        if (!masked) {
            kept.push_back(MappedWord{t, lx, ly, lh});
        }
    }

    const Readability r = readability(page_words_json);
    const bool page_readable =
        r.tokens > 0 && (r.tokens < kGarbledPageTokens || r.plain >= kGarbledShare * r.tokens);
    out.ok = true;
    out.available = page_readable;
    if (!page_readable || kept.empty()) {
        return out;
    }

    // Group words into visual lines (median height tolerance), then join lines into paragraphs.
    std::vector<double> heights;
    heights.reserve(kept.size());
    for (const auto& w : kept) {
        heights.push_back(w.lh);
    }
    std::nth_element(heights.begin(), heights.begin() + heights.size() / 2, heights.end());
    const double med_h = std::max(0.006, heights[heights.size() / 2]);

    std::stable_sort(kept.begin(), kept.end(), [&](const MappedWord& a, const MappedWord& b) {
        if (std::fabs(a.ly - b.ly) > med_h * 0.55) {
            return a.ly < b.ly;
        }
        return a.lx < b.lx;
    });

    struct Line {
        double y = 0.0;
        std::vector<std::string> words;
    };
    std::vector<Line> lines;
    for (const auto& w : kept) {
        if (lines.empty() || std::fabs(w.ly - lines.back().y) > med_h * 0.65) {
            lines.push_back(Line{w.ly, {w.text}});
        } else {
            lines.back().words.push_back(w.text);
        }
    }

    std::string assembled;
    for (std::size_t i = 0; i < lines.size(); ++i) {
        std::string line_text;
        for (std::size_t j = 0; j < lines[i].words.size(); ++j) {
            if (j > 0) {
                line_text.push_back(' ');
            }
            line_text += lines[i].words[j];
        }
        if (i == 0) {
            assembled += line_text;
            continue;
        }
        const double gap = lines[i].y - lines[i - 1].y;
        if (gap > med_h * 1.75) {
            assembled.push_back('\n');
            assembled += line_text;
        } else {
            std::size_t strip_bytes = 0;
            if (ends_with_soft_or_ascii_hyphen(assembled, strip_bytes) &&
                starts_with_letter_not_upper_ascii(line_text)) {
                assembled.erase(assembled.size() - strip_bytes);
                assembled += line_text;
            } else {
                assembled.push_back(' ');
                assembled += line_text;
            }
        }
    }
    out.text = std::move(assembled);

    // Best-effort language tag from embedded text script & installed language profiles.
    const std::string script = dominant_text_script(out.text);
    if (!script.empty()) {
        std::vector<std::string> script_packs;
        for (const auto& lang : options_.languages) {
            if (ocr::language_info_for_code(lang).script == script) {
                script_packs.push_back(lang);
            }
        }
        if (script_packs.empty()) {
            if (script == "latin") {
                script_packs = {"eng", "deu", "fra", "spa", "ita", "por", "pol"};
            } else if (script == "cyrillic") {
                script_packs = {"rus", "ukr", "bel", "bul"};
            }
        }
        if (!script_packs.empty()) {
            const std::string best = detect_same_script_pack(out.text, script_packs);
            if (!best.empty()) {
                out.detected_lang = ocr::language_info_for_code(best).fb2_lang;
            }
        }
    }

    return out;
}

}  // namespace mfbe::pdf_reader
