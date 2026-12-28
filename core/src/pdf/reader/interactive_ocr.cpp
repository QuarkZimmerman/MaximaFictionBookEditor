// Feature 025 (T037, T061, T067; contracts/pdf-reader-interactive.md):
// Interactive OCR engine: bounded TessBaseAPI LRU cache, single-area OCR with Ignored masking &
// UTF-16 uncertain-word offsets, layout analysis, OSD auto-rotate, and embedded text extraction.
#include "pdf/reader/interactive_ocr.hpp"

#include "pdf/reader/ocr_lang.hpp"
#include "pdf/reader/ocr_typography.hpp"
#include "pdf/reader/reader.hpp"
#include "pdf/reader/scan_preprocess.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/images.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/utf8_paths.hpp>

#include <PDFDoc.h>
#include <TextOutputDev.h>
#include <algorithm>
#include <allheaders.h>
#include <cctype>
#include <cmath>
#include <filesystem>
#include <functional>
#include <map>
#include <set>
#include <sstream>
#include <string_view>
#include <tesseract/baseapi.h>
#include <tesseract/publictypes.h>
#include <unordered_set>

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
                                                      tesseract::PageSegMode psm,
                                                      const std::string& user_words_file = {}) {
    auto api = std::make_unique<tesseract::TessBaseAPI>();
#ifdef _WIN32
    api->SetVariable("debug_file", "NUL");
#else
    api->SetVariable("debug_file", "/dev/null");
#endif
    const std::string dir = platform::utf8_from_path(tessdata_dir);
    int rc = 0;
    if (!user_words_file.empty()) {
        // Dict::LoadLSTM reads user_words_file only when supplied at TessBaseAPI::Init time.
        std::vector<std::string> vars_vec = {"user_words_file"};
        std::vector<std::string> vars_values = {user_words_file};
        rc = api->Init(dir.c_str(), lang_spec.c_str(), oem, nullptr, 0, &vars_vec, &vars_values,
                       false);
    } else {
        rc = api->Init(dir.c_str(), lang_spec.c_str(), oem);
    }
    if (rc != 0) {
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
    std::vector<ocr_project::OcrInlineStyleSpan> styles;
};

AreaPassOutput run_area_tesseract(tesseract::TessBaseAPI& api, Pix* crop_gray, int dpi,
                                  const ocr_project::NormalizedRect& area_rect,
                                  const TypographyOptions& typo_opts) {
    AreaPassOutput out;
    if (crop_gray == nullptr) {
        return out;
    }
    const int cw = pixGetWidth(crop_gray);
    const int ch = pixGetHeight(crop_gray);
    if (cw <= 0 || ch <= 0) {
        return out;
    }

    // Geometrically detect and white-mask leading solid list bullets before Tesseract LSTM runs
    // so first words recognize cleanly, then prepend `• ` at the matched line start (+2 UTF-16).
    BulletMaskResult bullet_res = detect_and_mask_leading_bullets(crop_gray, dpi);
    Pix* ocr_pix = bullet_res.masked_gray ? bullet_res.masked_gray.get() : crop_gray;
    std::vector<bool> bullet_used(bullet_res.bullets.size(), false);

    api.SetImage(ocr_pix);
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
    std::vector<TypographyLineBox> typo_lines;
    std::vector<TypographyWordBox> typo_words;

    do {
        if (ri->IsAtBeginningOf(tesseract::RIL_PARA)) {
            if (!first_para && !out.text.empty()) {
                out.text.push_back('\n');
                utf16_cursor += 1;
            }
            first_para = false;
            at_para_start = true;
            at_line_start = true;
        }
        if (ri->IsAtBeginningOf(tesseract::RIL_TEXTLINE)) {
            at_line_start = true;
            int lx1 = 0, ly1 = 0, lx2 = 0, ly2 = 0;
            ri->BoundingBox(tesseract::RIL_TEXTLINE, &lx1, &ly1, &lx2, &ly2);
            typo_lines.push_back(TypographyLineBox{lx1, ly1, lx2, ly2, 0});
        }

        std::unique_ptr<char[]> raw(ri->GetUTF8Text(tesseract::RIL_WORD));
        if (!raw) {
            continue;
        }
        std::string word = trim_ws(raw.get());
        if (word.empty()) {
            continue;
        }

        int bx1 = 0, by1 = 0, bx2 = 0, by2 = 0;
        const bool have_box =
            ri->BoundingBox(tesseract::RIL_WORD, &bx1, &by1, &bx2, &by2) && bx2 > bx1 && by2 > by1;

        // Check whether this first word of a textline follows a detected leading bullet.
        bool matched_bullet = false;
        if (at_line_start && have_box && !bullet_res.bullets.empty()) {
            const int cur_li = std::max(0, static_cast<int>(typo_lines.size()) - 1);
            const int ly1 =
                !typo_lines.empty() ? typo_lines[static_cast<std::size_t>(cur_li)].y1 : by1;
            const int ly2 =
                !typo_lines.empty() ? typo_lines[static_cast<std::size_t>(cur_li)].y2 : by2;
            const int lh = std::max(8, ly2 - ly1);
            for (std::size_t bi = 0; bi < bullet_res.bullets.size(); ++bi) {
                if (bullet_used[bi]) {
                    continue;
                }
                const auto& b = bullet_res.bullets[bi];
                const double bcy = b.y + 0.5 * b.h;
                if (bcy >= ly1 - 0.35 * lh && bcy <= ly2 + 0.35 * lh && b.x + b.w <= bx1 + 4 &&
                    bx1 - (b.x + b.w) <= std::max(48, 3 * lh)) {
                    bullet_used[bi] = true;
                    matched_bullet = true;
                    break;
                }
            }
        }

        const float conf = ri->Confidence(tesseract::RIL_WORD);
        conf_sum += static_cast<double>(conf);
        ++out.word_count;
        if (is_plain_word(word)) {
            ++plain_count;
        }

        bool rejoined_hyphen = false;
        if (matched_bullet) {
            // Every bulleted item starts on its own paragraph even if Tesseract grouped items.
            if (!out.text.empty() && out.text.back() != '\n') {
                out.text.push_back('\n');
                utf16_cursor += 1;
            }
            out.text += "\xE2\x80\xA2 ";
            utf16_cursor += 2;  // U+2022 (1 UTF-16 unit) + space (1 UTF-16 unit)
            at_para_start = false;
        } else if (!at_para_start) {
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
                if (!typo_words.empty() && typo_words.back().utf16_end > utf16_cursor) {
                    typo_words.back().utf16_end = utf16_cursor;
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

        if (have_box && (typo_opts.detect_inline_styles || typo_opts.detect_scripts)) {
            TypographyWordBox tw;
            tw.utf16_start = word_start_u16;
            tw.utf16_end = word_end_u16;
            tw.text = word;
            tw.x1 = bx1;
            tw.y1 = by1;
            tw.x2 = bx2;
            tw.y2 = by2;
            tw.line_index = std::max(0, static_cast<int>(typo_lines.size()) - 1);

            if (typo_opts.detect_scripts) {
                tesseract::ResultIterator sym_it(*ri);
                std::size_t byte_pos = 0;
                int sym_u16 = word_start_u16;
                do {
                    std::unique_ptr<char[]> sraw(sym_it.GetUTF8Text(tesseract::RIL_SYMBOL));
                    if (sraw && sraw[0] != '\0') {
                        const std::string st(sraw.get());
                        const std::size_t found = word.find(st, byte_pos);
                        if (found != std::string::npos) {
                            sym_u16 += utf16_length(
                                std::string_view(word).substr(byte_pos, found - byte_pos));
                            const int slen = utf16_length(st);
                            int sx1 = 0, sy1 = 0, sx2 = 0, sy2 = 0;
                            if (sym_it.BoundingBox(tesseract::RIL_SYMBOL, &sx1, &sy1, &sx2, &sy2) &&
                                sx2 > sx1 && sy2 > sy1) {
                                tw.symbols.push_back(TypographySymbolBox{
                                    sym_u16, std::min(word_end_u16, sym_u16 + slen), st, sx1, sy1,
                                    sx2, sy2});
                            }
                            sym_u16 += slen;
                            byte_pos = found + st.size();
                        }
                    }
                    if (sym_it.IsAtFinalElement(tesseract::RIL_WORD, tesseract::RIL_SYMBOL)) {
                        break;
                    }
                } while (sym_it.Next(tesseract::RIL_SYMBOL));
            }
            typo_words.push_back(std::move(tw));
        }

        const int conf_int = std::clamp(static_cast<int>(std::lround(conf)), 0, 100);
        if (conf_int < kUncertainConfThreshold && word_end_u16 > word_start_u16) {
            ocr_project::OcrUncertainWord uw;
            uw.start = word_start_u16;
            uw.end = word_end_u16;
            uw.conf = conf_int;
            if (have_box) {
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

    if ((typo_opts.detect_inline_styles || typo_opts.detect_scripts) && !typo_words.empty()) {
        out.styles =
            detect_inline_styles_for_area(ocr_pix, typo_lines, typo_words, typo_opts, utf16_cursor);
    }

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
    staged_project_fonts_.clear();
    osd_api_.reset();
    runtime_.reset();
}

void InteractiveOcrEngine::reconfigure(OcrOptions options) {
    clear_caches();
    // Clear previously staged `.traineddata` copies so mid-session imports/overrides (e.g.
    // replacing a bundled fast pack with tessdata_best or reinstalling a custom font) are
    // re-staged fresh instead of being skipped by stage_file()'s exists() check. Preserve
    // `words_*.txt` staged by core handlers. Collect paths before removing to avoid mutating the
    // directory while iterating.
    const auto tess_dir = out_folder_ / "tessdata";
    std::error_code ec;
    if (std::filesystem::is_directory(tess_dir, ec)) {
        std::vector<std::filesystem::path> stale;
        for (const auto& entry : std::filesystem::directory_iterator(tess_dir, ec)) {
            std::error_code item_ec;
            if ((entry.is_regular_file(item_ec) || entry.is_symlink(item_ec)) &&
                entry.path().extension() == ".traineddata") {
                stale.push_back(entry.path());
            }
        }
        for (const auto& p : stale) {
            std::error_code rm_ec;
            std::filesystem::remove(p, rm_ec);
        }
    }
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

std::string InteractiveOcrEngine::stage_project_font(const std::string& project_font_path) {
    if (project_font_path.empty() || !ensure_initialized() || !runtime_) {
        return {};
    }
    const std::filesystem::path src = platform::path_from_utf8(project_font_path);
    std::error_code ec;
    if (!std::filesystem::is_regular_file(src, ec)) {
        return {};
    }
    std::string bytes;
    try {
        bytes = atomic_file::read_file(src);
    } catch (...) {
        return {};
    }
    // Hash actual file bytes (FNV-1a 64-bit) so same-size LSTM weight updates or coarse mtime
    // ticks after Iteration 2 / restoreFontModel never reuse a stale staged pack or LRU API.
    std::uint64_t stamp = 14695981039346656037ull;
    for (const unsigned char ch : bytes) {
        stamp ^= static_cast<std::uint64_t>(ch);
        stamp *= 1099511628211ull;
    }
    stamp ^= static_cast<std::uint64_t>(bytes.size()) * 1315423911ull;

    const auto hash_val = std::hash<std::string>{}(project_font_path);
    std::ostringstream prefix_oss;
    prefix_oss << "mfbe_pf_" << std::hex << hash_val << "_";
    const std::string staged_prefix = prefix_oss.str();
    std::ostringstream oss;
    oss << staged_prefix << std::hex << stamp;
    const std::string staged_code = oss.str();

    const auto it = staged_project_fonts_.find(project_font_path);
    if (it != staged_project_fonts_.end() && it->second.second == stamp) {
        const std::filesystem::path existing =
            runtime_->tessdata_dir() / platform::path_from_utf8(it->second.first + ".traineddata");
        if (std::filesystem::is_regular_file(existing, ec)) {
            return it->second.first;
        }
    }

    const std::string staged_filename = staged_code + ".traineddata";
    const std::filesystem::path dst =
        runtime_->tessdata_dir() / platform::path_from_utf8(staged_filename);
    try {
        atomic_file::write_atomic(dst, bytes);
    } catch (...) {
        return {};
    }
    // Sweep any stale revision of the same font path on disk (including orphans left behind if a
    // prior worker process crashed and respawned) before evicting in-process LRU entries.
    {
        std::error_code sweep_ec;
        std::vector<std::filesystem::path> stale_files;
        for (const auto& entry :
             std::filesystem::directory_iterator(runtime_->tessdata_dir(), sweep_ec)) {
            const std::string fn = platform::utf8_from_path(entry.path().filename());
            if (fn != staged_filename && fn.rfind(staged_prefix, 0) == 0 &&
                fn.ends_with(".traineddata")) {
                stale_files.push_back(entry.path());
            }
        }
        for (const auto& stale_path : stale_files) {
            std::filesystem::remove(stale_path, sweep_ec);
        }
    }
    // Evict any prior revision of the same project font path from both single-pack and
    // multi-language LRU keys (e.g. `old_code+eng|...` or `rus+old_code|...`).
    if (it != staged_project_fonts_.end() && it->second.first != staged_code) {
        const std::string old_code = it->second.first;
        api_lru_.remove_if([&](const auto& entry) {
            const std::size_t bar = entry.first.find('|');
            const std::string_view lang_part = bar == std::string::npos
                                                   ? std::string_view(entry.first)
                                                   : std::string_view(entry.first).substr(0, bar);
            std::size_t pos = 0;
            while (pos <= lang_part.size()) {
                const std::size_t plus = lang_part.find('+', pos);
                const std::string_view tok = plus == std::string_view::npos
                                                 ? lang_part.substr(pos)
                                                 : lang_part.substr(pos, plus - pos);
                if (tok == old_code) {
                    return true;
                }
                if (plus == std::string_view::npos) {
                    break;
                }
                pos = plus + 1;
            }
            return false;
        });
    }
    staged_project_fonts_[project_font_path] = {staged_code, stamp};
    return staged_code;
}

tesseract::TessBaseAPI* InteractiveOcrEngine::get_or_create_api(
    const std::string& lang_spec, const std::string& user_words_file) {
    if (!ensure_initialized() || !runtime_) {
        return nullptr;
    }
    const std::string cache_key = lang_spec + "|" + user_words_file;
    for (auto it = api_lru_.begin(); it != api_lru_.end(); ++it) {
        if (it->first == cache_key) {
            if (it != api_lru_.begin()) {
                api_lru_.splice(api_lru_.begin(), api_lru_, it);
            }
            return it->second.get();
        }
    }
    auto api = init_tess_api(runtime_->tessdata_dir(), lang_spec, tesseract::OEM_LSTM_ONLY,
                             tesseract::PSM_AUTO, user_words_file);
    if (!api) {
        // Fallback to OEM_DEFAULT in case a legacy-only pack is selected.
        api = init_tess_api(runtime_->tessdata_dir(), lang_spec, tesseract::OEM_DEFAULT,
                            tesseract::PSM_AUTO, user_words_file);
    }
    if (!api) {
        return nullptr;
    }
    api_lru_.emplace_front(cache_key, std::move(api));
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
    Pix* rgb_or_gray_pix, bool mark_headers_footers_ignored, bool detect_titles) {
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

    // Order areas top-to-bottom by disjoint horizontal bands and left-to-right within columns so
    // tightly spaced right-aligned lines strictly above a paragraph never sort after it.
    if (areas.size() > 1) {
        std::vector<ocr_project::NormalizedRect> rects;
        rects.reserve(areas.size());
        for (const auto& a : areas) {
            rects.push_back(a.rect);
        }
        const std::vector<std::size_t> perm = ocr_project::order_rects_reading_order(rects);
        std::vector<InteractiveLayoutArea> sorted;
        sorted.reserve(areas.size());
        for (std::size_t idx : perm) {
            sorted.push_back(std::move(areas[idx]));
        }
        areas = std::move(sorted);
    }

    if (detect_titles && !areas.empty()) {
        std::vector<LayoutAreaMetrics> metrics;
        metrics.reserve(areas.size());
        for (const auto& a : areas) {
            metrics.push_back(LayoutAreaMetrics{a.type, a.rect, "body", 0.0, 0});
        }
        classify_layout_semantic_roles(gray.get(), metrics, true);
        for (std::size_t i = 0; i < areas.size(); ++i) {
            areas[i].semantic_role = std::move(metrics[i].semantic_role);
        }
    }
    return areas;
}

InteractiveRecognizeResult InteractiveOcrEngine::recognize_area(
    Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& rect,
    const std::vector<ocr_project::NormalizedRect>& ignored_masks,
    const std::string& requested_language) {
    InteractiveRecognizeOptions opts;
    opts.requested_language = requested_language;
    return recognize_area(transformed_gray_pix, dpi, rect, ignored_masks, opts);
}

InteractiveRecognizeResult InteractiveOcrEngine::recognize_area(
    Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& rect,
    const std::vector<ocr_project::NormalizedRect>& ignored_masks,
    const InteractiveRecognizeOptions& opts) {
    InteractiveRecognizeResult res;
    if (transformed_gray_pix == nullptr) {
        res.error_code = "renderFailed";
        res.error_message = "Page image could not be rendered";
        return res;
    }
    if (!ensure_initialized() || !runtime_) {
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

    const auto& staged = runtime_->active_packs();
    const std::vector<std::string>& enabled_list =
        opts.enabled_languages.empty() ? options_.languages : opts.enabled_languages;

    auto is_in_list = [](const std::vector<std::string>& list, const std::string& code) {
        return std::find(list.begin(), list.end(), code) != list.end();
    };

    auto split_lang_tokens = [](std::string_view spec) {
        std::vector<std::string> out;
        std::size_t start = 0;
        while (start <= spec.size() && out.size() < 4) {
            const std::size_t plus = spec.find('+', start);
            const std::string_view part = plus == std::string_view::npos
                                              ? spec.substr(start)
                                              : spec.substr(start, plus - start);
            std::size_t a = 0;
            std::size_t b = part.size();
            while (a < b && std::isspace(static_cast<unsigned char>(part[a])) != 0) {
                ++a;
            }
            while (b > a && std::isspace(static_cast<unsigned char>(part[b - 1])) != 0) {
                --b;
            }
            if (b > a) {
                std::string tok(part.substr(a, b - a));
                if (tok != "auto" && std::find(out.begin(), out.end(), tok) == out.end()) {
                    out.push_back(std::move(tok));
                }
            }
            if (plus == std::string_view::npos) {
                break;
            }
            start = plus + 1;
        }
        return out;
    };

    const bool is_auto = (opts.requested_language.empty() || opts.requested_language == "auto") &&
                         opts.project_font_path.empty() && opts.project_fonts.empty();
    if (!is_auto) {
        std::vector<std::string> tokens = split_lang_tokens(opts.requested_language);
        if (tokens.empty() && !opts.project_font_path.empty()) {
            tokens.push_back("project:__single__");
        }
        if (tokens.empty()) {
            res.error_code = "ocrInitFailed";
            res.error_message = "No OCR language specified";
            return res;
        }

        auto find_project_font = [&](const std::string& fid) -> const InteractiveProjectFontSpec* {
            for (const auto& pf : opts.project_fonts) {
                if (pf.id == fid && !pf.path.empty()) {
                    return &pf;
                }
            }
            return nullptr;
        };

        std::vector<std::string> tess_tokens;
        std::vector<std::string> base_tokens;
        tess_tokens.reserve(tokens.size());
        base_tokens.reserve(tokens.size());
        auto push_unique_base = [&](const std::string& base) {
            if (!base.empty() &&
                std::find(base_tokens.begin(), base_tokens.end(), base) == base_tokens.end()) {
                base_tokens.push_back(base);
            }
        };

        for (const std::string& tok : tokens) {
            if (tok.rfind("project:", 0) == 0) {
                const std::string fid = tok.substr(8);
                std::string font_path;
                std::string font_base;
                if (const auto* pf = find_project_font(fid)) {
                    font_path = pf->path;
                    font_base = pf->base_lang;
                } else if (!opts.project_font_path.empty()) {
                    font_path = opts.project_font_path;
                    font_base = opts.project_font_base_lang;
                }
                const std::string staged_code = stage_project_font(font_path);
                if (staged_code.empty()) {
                    res.error_code = "ocrInitFailed";
                    res.error_message = "Failed to stage project trained font: " + font_path;
                    return res;
                }
                tess_tokens.push_back(staged_code);
                push_unique_base(font_base.empty() ? "eng" : font_base);
                continue;
            }
            // Explicit standard/user pack: emit structured languageIssue instead of crashing or
            // silently falling back.
            if (!is_in_list(staged, tok)) {
                res.ok = true;
                res.language_issue = InteractiveLanguageIssue{
                    "missing", "explicit", tok, ocr::language_info_for_code(tok).script, {tok},
                };
                return res;
            }
            if (!enabled_list.empty() && !is_in_list(enabled_list, tok)) {
                res.ok = true;
                res.language_issue = InteractiveLanguageIssue{
                    "disabled", "explicit", tok, ocr::language_info_for_code(tok).script, {tok},
                };
                return res;
            }
            tess_tokens.push_back(tok);
            push_unique_base(tok);
        }

        auto join_plus = [](const std::vector<std::string>& items) {
            std::string joined;
            for (std::size_t i = 0; i < items.size(); ++i) {
                if (i > 0) {
                    joined.push_back('+');
                }
                joined += items[i];
            }
            return joined;
        };

        const std::string tess_lang_spec = join_plus(tess_tokens);
        const std::string used_base_spec = join_plus(base_tokens);
        auto* api = get_or_create_api(tess_lang_spec, opts.user_words_file);
        if (api == nullptr) {
            res.error_code = "ocrInitFailed";
            res.error_message = "Failed to initialize Tesseract for " + join_plus(tokens);
            return res;
        }
        std::optional<ocr_project::OcrFontStyleCalibration> active_cal = opts.style_calibration;
        if (!active_cal.has_value()) {
            for (const std::string& tok : tokens) {
                if (tok.rfind("project:", 0) == 0) {
                    if (const auto* pf = find_project_font(tok.substr(8));
                        pf != nullptr && pf->style_calibration.has_value()) {
                        active_cal = pf->style_calibration;
                        break;
                    }
                }
            }
        }
        TypographyOptions typo_opts;
        typo_opts.detect_inline_styles = opts.detect_inline_styles;
        typo_opts.detect_scripts = opts.detect_scripts;
        typo_opts.calibration = active_cal;

        AreaPassOutput pass = run_area_tesseract(*api, crop.get(), dpi, rect, typo_opts);
        const std::string primary_base = base_tokens.empty() ? "eng" : base_tokens.front();
        res.ok = true;
        res.text = std::move(pass.text);
        res.detected_lang = ocr::language_info_for_code(primary_base).fb2_lang;
        res.used_pack = join_plus(tokens);
        res.used_base_lang = used_base_spec;
        res.mean_conf = pass.mean_conf;
        res.uncertain_words = std::move(pass.uncertain_words);
        res.styles = std::move(pass.styles);
        return res;
    }

    // Auto mode: intersect enabled languages with installed packs, substituting any per-base
    // project default trained font in place of its base language so other enabled languages remain
    // active for script detection and scoring.
    struct AutoCandidate {
        std::string base_lang;
        std::string report_pack;
        std::string font_path;
        std::optional<ocr_project::OcrFontStyleCalibration> style_calibration;
    };
    std::unordered_map<std::string, InteractiveProjectFontSpec> auto_default_by_base;
    for (const auto& pf : opts.auto_default_fonts) {
        std::error_code ec;
        if (!pf.id.empty() && !pf.path.empty() && !pf.base_lang.empty() &&
            std::filesystem::is_regular_file(platform::path_from_utf8(pf.path), ec)) {
            auto_default_by_base.emplace(pf.base_lang, pf);
        }
    }

    std::vector<std::string> base_candidates;
    for (const std::string& lang : enabled_list) {
        if (is_in_list(staged, lang)) {
            base_candidates.push_back(lang);
        }
    }
    if (base_candidates.empty()) {
        base_candidates = staged;
    }

    std::vector<AutoCandidate> candidates;
    std::unordered_set<std::string> placed_bases;
    for (const std::string& lang : base_candidates) {
        if (!placed_bases.insert(lang).second) {
            continue;
        }
        if (const auto it = auto_default_by_base.find(lang); it != auto_default_by_base.end()) {
            candidates.push_back(AutoCandidate{lang, "project:" + it->second.id, it->second.path,
                                               it->second.style_calibration});
        } else {
            candidates.push_back(AutoCandidate{lang, lang, {}, std::nullopt});
        }
    }
    // Embedded default project fonts (verified present on disk above) remain usable even on
    // machines where their base pack is currently disabled or uninstalled.
    for (const auto& pf : opts.auto_default_fonts) {
        const auto it = auto_default_by_base.find(pf.base_lang);
        if (it != auto_default_by_base.end() && it->second.id == pf.id &&
            placed_bases.insert(pf.base_lang).second) {
            candidates.push_back(
                AutoCandidate{pf.base_lang, "project:" + pf.id, pf.path, pf.style_calibration});
        }
    }
    if (candidates.empty()) {
        res.error_code = "ocrNoLanguages";
        res.error_message = "No OCR language packs are installed";
        return res;
    }

    // Run OSD script detection before single-candidate shortcut so Auto mode catches pages whose
    // script has no enabled language pack (FR-015, FR-016).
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

    if (!osd_script.empty() && osd_script != "other") {
        std::vector<AutoCandidate> script_matches;
        for (const auto& c : candidates) {
            if (ocr::language_info_for_code(c.base_lang).script == osd_script) {
                script_matches.push_back(c);
            }
        }
        if (!script_matches.empty()) {
            candidates = std::move(script_matches);
        } else if (!opts.ignore_detected_script_mismatch) {
            std::vector<std::string> disabled_matches;
            for (const auto& p : staged) {
                if (!placed_bases.contains(p) &&
                    ocr::language_info_for_code(p).script == osd_script) {
                    disabled_matches.push_back(p);
                }
            }
            if (!disabled_matches.empty()) {
                res.ok = true;
                res.language_issue = InteractiveLanguageIssue{
                    "disabled", "auto", disabled_matches.front(), osd_script, disabled_matches};
                return res;
            }
            const auto suggested = ocr::suggested_packs_for_script(osd_script);
            if (!suggested.empty()) {
                res.ok = true;
                res.language_issue = InteractiveLanguageIssue{"missing", "auto", suggested.front(),
                                                              osd_script, suggested};
                return res;
            }
        }
    }

    struct ResolvedAutoCandidate {
        std::string tess_code;
        std::string report_pack;
    };
    auto resolve_candidate_tess = [&](const AutoCandidate& c) -> ResolvedAutoCandidate {
        if (!c.font_path.empty()) {
            const std::string staged_code = stage_project_font(c.font_path);
            if (!staged_code.empty()) {
                return ResolvedAutoCandidate{staged_code, c.report_pack};
            }
            // Fall back to base pack only when both installed and enabled (FR-016), reporting the
            // actual base pack instead of a stale `"project:<id>"` token.
            if (is_in_list(staged, c.base_lang) &&
                (enabled_list.empty() || is_in_list(enabled_list, c.base_lang))) {
                return ResolvedAutoCandidate{c.base_lang, c.base_lang};
            }
            return ResolvedAutoCandidate{};
        }
        return ResolvedAutoCandidate{c.base_lang, c.report_pack};
    };

    if (candidates.size() == 1) {
        const AutoCandidate& only = candidates.front();
        const auto resolved_cand = resolve_candidate_tess(only);
        auto* api = resolved_cand.tess_code.empty()
                        ? nullptr
                        : get_or_create_api(resolved_cand.tess_code, opts.user_words_file);
        if (api == nullptr) {
            res.error_code = "ocrInitFailed";
            res.error_message = "Failed to initialize Tesseract for " + only.report_pack;
            return res;
        }
        TypographyOptions typo_opts;
        typo_opts.detect_inline_styles = opts.detect_inline_styles;
        typo_opts.detect_scripts = opts.detect_scripts;
        typo_opts.calibration =
            only.style_calibration.has_value() ? only.style_calibration : opts.style_calibration;
        AreaPassOutput pass = run_area_tesseract(*api, crop.get(), dpi, rect, typo_opts);
        res.ok = true;
        res.text = std::move(pass.text);
        res.detected_lang = ocr::language_info_for_code(only.base_lang).fb2_lang;
        res.used_pack = resolved_cand.report_pack;
        res.used_base_lang = only.base_lang;
        res.mean_conf = pass.mean_conf;
        res.uncertain_words = std::move(pass.uncertain_words);
        res.styles = std::move(pass.styles);
        return res;
    }

    // Auto mode across multiple enabled packs: probe candidate packs and pick the highest scorer.
    AreaPassOutput best_pass;
    AutoCandidate best_cand = candidates.front();
    std::string best_report_pack = best_cand.report_pack;
    OcrCandidateScore best_score;
    bool have_best = false;

    for (const AutoCandidate& cand : candidates) {
        const auto resolved_cand = resolve_candidate_tess(cand);
        if (resolved_cand.tess_code.empty()) {
            continue;
        }
        auto* api = get_or_create_api(resolved_cand.tess_code, opts.user_words_file);
        if (api == nullptr) {
            continue;
        }
        TypographyOptions typo_opts;
        typo_opts.detect_inline_styles = opts.detect_inline_styles;
        typo_opts.detect_scripts = opts.detect_scripts;
        typo_opts.calibration =
            cand.style_calibration.has_value() ? cand.style_calibration : opts.style_calibration;
        AreaPassOutput pass = run_area_tesseract(*api, crop.get(), dpi, rect, typo_opts);
        const auto ev = evaluate_ocr_candidate(pass.text, cand.base_lang, pass.mean_conf,
                                               pass.plain_ratio, pass.word_count);
        if (!have_best || ev.total_score > best_score.total_score) {
            have_best = true;
            best_score = ev;
            best_cand = cand;
            best_report_pack = resolved_cand.report_pack;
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
    res.detected_lang = ocr::language_info_for_code(best_cand.base_lang).fb2_lang;
    res.used_pack = best_report_pack;
    res.used_base_lang = best_cand.base_lang;
    res.mean_conf = best_pass.mean_conf;
    res.uncertain_words = std::move(best_pass.uncertain_words);
    res.styles = std::move(best_pass.styles);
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
        double font_size = 11.0;
        double baseline = 0.0;
        bool italic = false;
        bool bold = false;
        bool sup = false;
        bool sub = false;
    };
    auto font_name_has = [](std::string_view name, std::string_view needle) {
        std::string low(name);
        std::transform(low.begin(), low.end(), low.begin(),
                       [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        return low.find(needle) != std::string::npos;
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
        const TextFontInfo* fi = word->getFontInfo(0);
        const std::string fname =
            (fi != nullptr && fi->getFontName() != nullptr) ? fi->getFontName()->toStr() : "";
        const bool w_italic = (fi != nullptr && fi->isItalic()) || font_name_has(fname, "italic") ||
                              font_name_has(fname, "oblique");
        const bool w_bold = (fi != nullptr && fi->isBold()) || font_name_has(fname, "bold") ||
                            font_name_has(fname, "black") || font_name_has(fname, "heavy") ||
                            font_name_has(fname, "semibold");
        const double fsize =
            word->getFontSize() > 0.5 ? word->getFontSize() : std::max(6.0, y1 - y0);
        const double base_y = word->getBaseline();

        const double cx = ((x0 + x1) * 0.5) / pw;
        const double cy = ((y0 + y1) * 0.5) / ph;
        double lx = 0.0, ly = 0.0;
        if (!map_physical_point_to_logical(cx, cy, split, transform, lx, ly)) {
            continue;
        }
        const double lh = std::max(0.005, (y1 - y0) / ph);
        MappedWord mw{t, lx, ly, lh, fsize, base_y, w_italic, w_bold, false, false};
        all_words.push_back(mw);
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
            kept.push_back(std::move(mw));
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
        std::vector<MappedWord> words;
    };
    std::vector<Line> lines;
    for (const auto& w : kept) {
        if (lines.empty() || std::fabs(w.ly - lines.back().y) > med_h * 0.65) {
            lines.push_back(Line{w.ly, {w}});
        } else {
            lines.back().words.push_back(w);
        }
    }

    // Detect Poppler superscript / subscript per line against the line's median font size & base.
    for (auto& ln : lines) {
        if (ln.words.size() < 2) {
            continue;
        }
        std::vector<double> sizes;
        std::vector<double> bases;
        for (const auto& w : ln.words) {
            sizes.push_back(w.font_size);
            bases.push_back(w.baseline);
        }
        std::sort(sizes.begin(), sizes.end());
        std::sort(bases.begin(), bases.end());
        const double line_size = sizes[sizes.size() / 2];
        const double line_base = bases[bases.size() / 2];
        for (auto& w : ln.words) {
            if (w.font_size < line_size * 0.85) {
                const double shift = line_base - w.baseline;
                if (shift > w.font_size * 0.25) {
                    w.sup = true;
                } else if (shift < -w.font_size * 0.15) {
                    w.sub = true;
                }
            }
        }
    }

    std::string assembled;
    int u16 = 0;
    std::vector<ocr_project::OcrInlineStyleSpan> styles;
    bool prev_italic = false;
    bool prev_bold = false;

    for (std::size_t i = 0; i < lines.size(); ++i) {
        if (i > 0) {
            const double gap = lines[i].y - lines[i - 1].y;
            if (gap > med_h * 1.75) {
                assembled.push_back('\n');
                ++u16;
                prev_italic = false;
                prev_bold = false;
            } else {
                std::size_t strip_bytes = 0;
                const std::string& first_w = lines[i].words.front().text;
                if (ends_with_soft_or_ascii_hyphen(assembled, strip_bytes) &&
                    starts_with_letter_not_upper_ascii(first_w)) {
                    assembled.erase(assembled.size() - strip_bytes);
                    u16 = std::max(0, u16 - 1);
                    for (auto& sp : styles) {
                        if (sp.end > u16)
                            sp.end = u16;
                    }
                } else {
                    const int sp_start = u16;
                    assembled.push_back(' ');
                    ++u16;
                    if (prev_italic && lines[i].words.front().italic) {
                        styles.push_back({sp_start, sp_start + 1, "italic"});
                    }
                    if (prev_bold && lines[i].words.front().bold) {
                        styles.push_back({sp_start, sp_start + 1, "bold"});
                    }
                }
            }
        }
        for (std::size_t j = 0; j < lines[i].words.size(); ++j) {
            const auto& w = lines[i].words[j];
            if (j > 0) {
                const int sp_start = u16;
                assembled.push_back(' ');
                ++u16;
                if (prev_italic && w.italic) {
                    styles.push_back({sp_start, sp_start + 1, "italic"});
                }
                if (prev_bold && w.bold) {
                    styles.push_back({sp_start, sp_start + 1, "bold"});
                }
            }
            const int ws = u16;
            assembled += w.text;
            u16 += utf16_length(w.text);
            const int we = u16;
            if (we > ws) {
                if (w.italic)
                    styles.push_back({ws, we, "italic"});
                if (w.bold)
                    styles.push_back({ws, we, "bold"});
                if (w.sup)
                    styles.push_back({ws, we, "sup"});
                else if (w.sub)
                    styles.push_back({ws, we, "sub"});
            }
            prev_italic = w.italic;
            prev_bold = w.bold;
        }
    }
    ocr_project::normalize_inline_styles(styles, u16);
    out.text = std::move(assembled);
    out.styles = std::move(styles);

    out.detected_lang = guess_text_language(out.text);
    return out;
}

std::string InteractiveOcrEngine::guess_text_language(const std::string& text) const {
    const std::string script = dominant_text_script(text);
    if (script.empty()) {
        return {};
    }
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
    if (script_packs.empty()) {
        return {};
    }
    const std::string best = detect_same_script_pack(text, script_packs);
    return best.empty() ? std::string{} : ocr::language_info_for_code(best).fb2_lang;
}

namespace {

bool write_gray8_pix_png(Pix* gray_pix, int dpi, const std::filesystem::path& dst, int& width_out,
                         int& height_out, std::string& error_out) {
    if (gray_pix == nullptr) {
        error_out = "null line image";
        return false;
    }
    PixPtr gray8(pixGetDepth(gray_pix) == 8 && pixGetColormap(gray_pix) == nullptr
                     ? pixClone(gray_pix)
                     : pixConvertTo8(gray_pix, 0));
    if (!gray8) {
        error_out = "failed converting line image to 8-bit grayscale";
        return false;
    }
    const int w = pixGetWidth(gray8.get());
    const int h = pixGetHeight(gray8.get());
    if (w <= 0 || h <= 0) {
        error_out = "empty line image";
        return false;
    }
    images::Bitmap bmp;
    bmp.width = w;
    bmp.height = h;
    bmp.has_alpha = false;
    bmp.rgba.resize(static_cast<std::size_t>(w) * static_cast<std::size_t>(h) * 4);
    const l_uint32* data = pixGetData(gray8.get());
    const int wpl = pixGetWpl(gray8.get());
    for (int y = 0; y < h; ++y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        for (int x = 0; x < w; ++x) {
            const auto v = static_cast<std::uint8_t>(GET_DATA_BYTE(row, x));
            std::uint8_t* px =
                &bmp.rgba[(static_cast<std::size_t>(y) * static_cast<std::size_t>(w) + x) * 4];
            px[0] = v;
            px[1] = v;
            px[2] = v;
            px[3] = 255;
        }
    }
    try {
        const std::string png = images::encode_ocr_page_png(bmp, std::clamp(dpi, 72, 600));
        std::error_code ec;
        if (!dst.parent_path().empty()) {
            std::filesystem::create_directories(dst.parent_path(), ec);
        }
        atomic_file::write_atomic(dst, png);
        width_out = w;
        height_out = h;
        return true;
    } catch (const std::exception& e) {
        error_out = e.what();
        return false;
    }
}

std::string sanitize_single_line_text(std::string_view raw) {
    std::string out;
    out.reserve(raw.size());
    bool prev_space = true;
    for (char ch : raw) {
        if (ch == '\r' || ch == '\n' || ch == '\t' || ch == ' ') {
            if (!prev_space) {
                out.push_back(' ');
                prev_space = true;
            }
        } else {
            out.push_back(ch);
            prev_space = false;
        }
    }
    while (!out.empty() && out.back() == ' ') {
        out.pop_back();
    }
    return out;
}

}  // namespace

std::string InteractiveOcrEngine::prefill_raw_single_line(
    Pix* line_gray_pix, int dpi, const std::string& prefill_language,
    const std::string& prefill_project_font_path) {
    if (line_gray_pix == nullptr) {
        return {};
    }
    if (prefill_project_font_path.empty() &&
        (prefill_language.empty() || prefill_language == "none")) {
        return {};
    }
    if (!ensure_initialized()) {
        return {};
    }
    std::string lang_spec;
    if (!prefill_project_font_path.empty()) {
        lang_spec = stage_project_font(prefill_project_font_path);
    } else if (prefill_language == "auto") {
        const auto& available = runtime_->active_packs();
        for (const auto& lang : options_.languages) {
            if (std::find(available.begin(), available.end(), lang) != available.end()) {
                lang_spec = lang;
                break;
            }
        }
        if (lang_spec.empty() && !available.empty()) {
            lang_spec = available.front();
        }
    } else {
        const auto& available = runtime_->active_packs();
        std::vector<std::string> matched;
        const std::string_view pref_sv(prefill_language);
        std::size_t pos = 0;
        while (pos <= pref_sv.size() && matched.size() < 4) {
            const std::size_t plus = pref_sv.find('+', pos);
            const std::string_view part = plus == std::string_view::npos
                                              ? pref_sv.substr(pos)
                                              : pref_sv.substr(pos, plus - pos);
            std::size_t a = 0;
            std::size_t b = part.size();
            while (a < b && std::isspace(static_cast<unsigned char>(part[a])) != 0) {
                ++a;
            }
            while (b > a && std::isspace(static_cast<unsigned char>(part[b - 1])) != 0) {
                --b;
            }
            if (b > a) {
                const std::string tok(part.substr(a, b - a));
                if (tok != "auto" &&
                    std::find(available.begin(), available.end(), tok) != available.end() &&
                    std::find(matched.begin(), matched.end(), tok) == matched.end()) {
                    matched.push_back(tok);
                }
            }
            if (plus == std::string_view::npos) {
                break;
            }
            pos = plus + 1;
        }
        for (std::size_t i = 0; i < matched.size(); ++i) {
            if (i > 0) {
                lang_spec.push_back('+');
            }
            lang_spec += matched[i];
        }
    }
    if (lang_spec.empty()) {
        return {};
    }
    // Always run raw recognition without user_words_file or post-OCR substitutions so training
    // prefills reflect true model output on the cropped line.
    tesseract::TessBaseAPI* api = get_or_create_api(lang_spec, /*user_words_file=*/{});
    if (api == nullptr) {
        return {};
    }
    const auto prev_psm = api->GetPageSegMode();
    api->SetPageSegMode(tesseract::PSM_SINGLE_LINE);
    api->SetImage(line_gray_pix);
    api->SetSourceResolution(std::clamp(dpi, 72, 600));
    std::unique_ptr<char[]> raw(api->GetUTF8Text());
    api->Clear();
    api->SetPageSegMode(prev_psm);
    if (!raw) {
        return {};
    }
    return sanitize_single_line_text(raw.get());
}

std::vector<InteractiveExtractedLine> InteractiveOcrEngine::extract_training_lines(
    Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& area_rect,
    const std::vector<ocr_project::NormalizedRect>& ignored_masks,
    const std::filesystem::path& scratch_root, const std::string& out_dir_rel,
    const std::string& line_id_prefix, const std::string& prefill_language,
    const std::string& prefill_project_font_path) {
    std::vector<InteractiveExtractedLine> out;
    if (transformed_gray_pix == nullptr) {
        return out;
    }
    PixPtr crop = clip_normalized_rect(transformed_gray_pix, area_rect);
    if (!crop) {
        return out;
    }
    if (pixGetDepth(crop.get()) != 8 || pixGetColormap(crop.get()) != nullptr) {
        crop.reset(pixConvertTo8(crop.get(), 0));
        if (!crop) {
            return out;
        }
    }
    mask_ignored_regions_white(crop.get(), area_rect, ignored_masks);

    const int cw = pixGetWidth(crop.get());
    const int ch = pixGetHeight(crop.get());
    if (cw < 4 || ch < 4) {
        return out;
    }

    struct RawBox {
        int x = 0;
        int y = 0;
        int w = 0;
        int h = 0;
    };
    std::vector<RawBox> boxes;

    tesseract::TessBaseAPI layout_api;
    layout_api.InitForAnalysePage();
    layout_api.SetPageSegMode(tesseract::PSM_AUTO_ONLY);
    layout_api.SetImage(crop.get());
    layout_api.SetSourceResolution(std::clamp(dpi, 72, 600));
    Boxa* line_boxes = layout_api.GetTextlines(/*raw_image=*/true, /*raw_padding=*/6,
                                               /*pixa=*/nullptr, /*blockids=*/nullptr,
                                               /*paraids=*/nullptr);
    if (line_boxes != nullptr) {
        const int n = boxaGetCount(line_boxes);
        boxes.reserve(static_cast<std::size_t>(std::max(0, n)));
        for (int i = 0; i < n; ++i) {
            l_int32 bx = 0, by = 0, bw = 0, bh = 0;
            if (boxaGetBoxGeometry(line_boxes, i, &bx, &by, &bw, &bh) != 0) {
                continue;
            }
            const int x0 = std::clamp(static_cast<int>(bx), 0, cw - 1);
            const int y0 = std::clamp(static_cast<int>(by), 0, ch - 1);
            const int x1 = std::clamp(static_cast<int>(bx + bw), x0, cw);
            const int y1 = std::clamp(static_cast<int>(by + bh), y0, ch);
            const int w = x1 - x0;
            const int h = y1 - y0;
            if (w < 8 || h < 8) {
                continue;
            }
            boxes.push_back(RawBox{x0, y0, w, h});
        }
        boxaDestroy(&line_boxes);
    }
    layout_api.End();

    // If layout segmentation finds no line boxes (e.g. a very short or exotic single-line crop)
    // yet dark ink is visible, emit the whole crop as a single editable training line so users
    // can still transcribe unreadable scripts manually.
    if (boxes.empty() && region_has_visible_content(crop.get(), 0, 0, cw, ch)) {
        boxes.push_back(RawBox{0, 0, cw, ch});
    }

    std::stable_sort(boxes.begin(), boxes.end(), [](const RawBox& a, const RawBox& b) {
        const int tol = std::max(4, std::min(a.h, b.h) / 2);
        if (std::abs(a.y - b.y) > tol) {
            return a.y < b.y;
        }
        return a.x < b.x;
    });

    std::string rel_dir = out_dir_rel;
    while (!rel_dir.empty() && rel_dir.back() == '/') {
        rel_dir.pop_back();
    }

    int seq = 0;
    for (const auto& b : boxes) {
        BOX* clip_box = boxCreate(b.x, b.y, b.w, b.h);
        PixPtr line_pix(pixClipRectangle(crop.get(), clip_box, nullptr));
        boxDestroy(&clip_box);
        if (!line_pix) {
            continue;
        }
        ++seq;
        const std::string line_id = line_id_prefix + std::to_string(seq);
        const std::string rel_file =
            rel_dir.empty() ? (line_id + ".png") : (rel_dir + "/" + line_id + ".png");
        const std::filesystem::path dst = scratch_root / platform::path_from_utf8(rel_file);
        int out_w = 0;
        int out_h = 0;
        std::string write_err;
        if (!write_gray8_pix_png(line_pix.get(), dpi, dst, out_w, out_h, write_err)) {
            continue;
        }

        InteractiveExtractedLine line;
        line.id = line_id;
        line.image_file = rel_file;
        line.rect.x = std::clamp(
            area_rect.x + (static_cast<double>(b.x) / static_cast<double>(cw)) * area_rect.w, 0.0,
            0.995);
        line.rect.y = std::clamp(
            area_rect.y + (static_cast<double>(b.y) / static_cast<double>(ch)) * area_rect.h, 0.0,
            0.995);
        line.rect.w = std::clamp((static_cast<double>(b.w) / static_cast<double>(cw)) * area_rect.w,
                                 0.005, 1.0 - line.rect.x);
        line.rect.h = std::clamp((static_cast<double>(b.h) / static_cast<double>(ch)) * area_rect.h,
                                 0.005, 1.0 - line.rect.y);
        line.width_px = out_w;
        line.height_px = out_h;
        line.raw_ocr_text = prefill_raw_single_line(line_pix.get(), dpi, prefill_language,
                                                    prefill_project_font_path);
        out.push_back(std::move(line));
    }
    return out;
}

bool InteractiveOcrEngine::crop_training_line(
    Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& line_rect,
    const std::vector<ocr_project::NormalizedRect>& ignored_masks,
    const std::filesystem::path& scratch_root, const std::string& out_file_rel,
    const std::string& line_id, const std::string& prefill_language,
    const std::string& prefill_project_font_path, InteractiveExtractedLine& out_line,
    std::string& error_out) {
    if (transformed_gray_pix == nullptr) {
        error_out = "null page image";
        return false;
    }
    PixPtr crop = clip_normalized_rect(transformed_gray_pix, line_rect);
    if (!crop) {
        error_out = "failed clipping manual training line rectangle";
        return false;
    }
    if (pixGetDepth(crop.get()) != 8 || pixGetColormap(crop.get()) != nullptr) {
        crop.reset(pixConvertTo8(crop.get(), 0));
        if (!crop) {
            error_out = "failed converting manual line crop to grayscale";
            return false;
        }
    }
    mask_ignored_regions_white(crop.get(), line_rect, ignored_masks);

    const std::filesystem::path dst = scratch_root / platform::path_from_utf8(out_file_rel);
    int out_w = 0;
    int out_h = 0;
    if (!write_gray8_pix_png(crop.get(), dpi, dst, out_w, out_h, error_out)) {
        return false;
    }
    out_line.id = line_id;
    out_line.image_file = out_file_rel;
    out_line.rect = line_rect;
    out_line.width_px = out_w;
    out_line.height_px = out_h;
    out_line.raw_ocr_text =
        prefill_raw_single_line(crop.get(), dpi, prefill_language, prefill_project_font_path);
    return true;
}

}  // namespace mfbe::pdf_reader
