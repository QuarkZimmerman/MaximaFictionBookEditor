// Feature 029 (T027, T032; US4, US5): Shared Leptonica geometric OCR typography engine.
#include "pdf/reader/ocr_typography.hpp"

#include <algorithm>
#include <allheaders.h>
#include <array>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <numeric>
#include <string_view>
#include <vector>

namespace mfbe::pdf_reader {
namespace {

constexpr double kPi = 3.14159265358979323846;

// Computes an Otsu threshold on an 8-bit grayscale Pix (clamped to avoid noisy extremes on clean
// or low-contrast crops) and binarizes dark foreground ink to 1, background to 0.
PixPtr binarize_gray(Pix* gray) {
    if (gray == nullptr) {
        return nullptr;
    }
    PixPtr g8(pixGetDepth(gray) == 8 && pixGetColormap(gray) == nullptr ? pixClone(gray)
                                                                        : pixConvertTo8(gray, 0));
    if (!g8) {
        return nullptr;
    }
    const int w = pixGetWidth(g8.get());
    const int h = pixGetHeight(g8.get());
    if (w <= 0 || h <= 0) {
        return nullptr;
    }
    std::array<std::uint64_t, 256> hist{};
    const l_uint32* data = pixGetData(g8.get());
    const int wpl = pixGetWpl(g8.get());
    std::uint64_t total = 0;
    for (int y = 0; y < h; ++y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        for (int x = 0; x < w; ++x) {
            hist[GET_DATA_BYTE(row, x)]++;
            ++total;
        }
    }
    if (total == 0) {
        return nullptr;
    }

    double sum_all = 0.0;
    for (int i = 0; i < 256; ++i) {
        sum_all += static_cast<double>(i) * static_cast<double>(hist[static_cast<std::size_t>(i)]);
    }
    double sum_b = 0.0;
    std::uint64_t w_b = 0;
    double best_var = -1.0;
    int best_t = 165;
    for (int t = 0; t < 255; ++t) {
        w_b += hist[static_cast<std::size_t>(t)];
        if (w_b == 0) {
            continue;
        }
        const std::uint64_t w_f = total - w_b;
        if (w_f == 0) {
            break;
        }
        sum_b += static_cast<double>(t) * static_cast<double>(hist[static_cast<std::size_t>(t)]);
        const double m_b = sum_b / static_cast<double>(w_b);
        const double m_f = (sum_all - sum_b) / static_cast<double>(w_f);
        const double diff = m_b - m_f;
        const double var = static_cast<double>(w_b) * static_cast<double>(w_f) * diff * diff;
        if (var > best_var) {
            best_var = var;
            best_t = t;
        }
    }
    // Leptonica pixConvertTo1 sets bit = 1 for gray < thresh; clamp to a reliable ink band.
    const int thresh = best_var > 0.0 ? std::clamp(best_t + 1, 95, 215) : 165;
    return PixPtr(pixConvertTo1(g8.get(), thresh));
}

double percentile_sorted(const std::vector<double>& sorted, double p) {
    if (sorted.empty()) {
        return 0.0;
    }
    const double idx = std::clamp(p, 0.0, 1.0) * static_cast<double>(sorted.size() - 1);
    const auto lo = static_cast<std::size_t>(std::floor(idx));
    const auto hi = static_cast<std::size_t>(std::ceil(idx));
    if (lo == hi) {
        return sorted[lo];
    }
    const double frac = idx - static_cast<double>(lo);
    return sorted[lo] * (1.0 - frac) + sorted[hi] * frac;
}

double median_of(std::vector<double> vals) {
    if (vals.empty()) {
        return 0.0;
    }
    std::sort(vals.begin(), vals.end());
    return percentile_sorted(vals, 0.5);
}

std::vector<char32_t> utf8_to_codepoints(std::string_view s) {
    std::vector<char32_t> out;
    out.reserve(s.size());
    std::size_t i = 0;
    while (i < s.size()) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        if (c < 0x80u) {
            out.push_back(static_cast<char32_t>(c));
            ++i;
        } else if ((c & 0xE0u) == 0xC0u && i + 1 < s.size()) {
            out.push_back((static_cast<char32_t>(c & 0x1Fu) << 6) |
                          static_cast<char32_t>(static_cast<unsigned char>(s[i + 1]) & 0x3Fu));
            i += 2;
        } else if ((c & 0xF0u) == 0xE0u && i + 2 < s.size()) {
            out.push_back(
                (static_cast<char32_t>(c & 0x0Fu) << 12) |
                (static_cast<char32_t>(static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 6) |
                static_cast<char32_t>(static_cast<unsigned char>(s[i + 2]) & 0x3Fu));
            i += 3;
        } else if ((c & 0xF8u) == 0xF0u && i + 3 < s.size()) {
            out.push_back(
                (static_cast<char32_t>(c & 0x07u) << 18) |
                (static_cast<char32_t>(static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 12) |
                (static_cast<char32_t>(static_cast<unsigned char>(s[i + 2]) & 0x3Fu) << 6) |
                static_cast<char32_t>(static_cast<unsigned char>(s[i + 3]) & 0x3Fu));
            i += 4;
        } else {
            ++i;
        }
    }
    return out;
}

bool is_unicode_letter(char32_t cp) {
    if ((cp >= U'A' && cp <= U'Z') || (cp >= U'a' && cp <= U'z')) {
        return true;
    }
    // Latin-1 / Latin Extended, Greek, Cyrillic, Armenian, Hebrew, Arabic
    if ((cp >= 0x00C0u && cp <= 0x024Fu && cp != 0x00D7u && cp != 0x00F7u) ||
        (cp >= 0x0370u && cp <= 0x052Fu) || (cp >= 0x0590u && cp <= 0x06FFu)) {
        return true;
    }
    return false;
}

bool is_unicode_alnum(char32_t cp) {
    return (cp >= U'0' && cp <= U'9') || is_unicode_letter(cp);
}

int count_letters(std::string_view s) {
    int n = 0;
    for (char32_t cp : utf8_to_codepoints(s)) {
        if (is_unicode_letter(cp)) {
            ++n;
        }
    }
    return n;
}

int count_alnum(std::string_view s) {
    int n = 0;
    for (char32_t cp : utf8_to_codepoints(s)) {
        if (is_unicode_alnum(cp)) {
            ++n;
        }
    }
    return n;
}

bool is_descender_codepoint(char32_t cp) {
    switch (cp) {
        case U'g':
        case U'j':
        case U'p':
        case U'q':
        case U'y':
        case 0x0440u:  // р
        case 0x0443u:  // у
        case 0x0434u:  // д
        case 0x0446u:  // ц
        case 0x0449u:  // щ
        case 0x0444u:  // ф
        case 0x0414u:  // Д
        case 0x0426u:  // Ц
        case 0x0429u:  // Щ
        case 0x0424u:  // Ф
            return true;
        default:
            return false;
    }
}

bool is_excluded_script_punctuation(char32_t cp) {
    switch (cp) {
        case U'.':
        case U',':
        case U'\'':
        case U'"':
        case U'`':
        case U':':
        case U';':
        case U'!':
        case U'?':
        case U'/':
        case U'\\':
        case U'_':
        case U'~':
        case U'^':
        case 0x00ABu:  // «
        case 0x00BBu:  // »
        case 0x00B0u:  // °
        case 0x2013u:  // –
        case 0x2014u:  // —
        case 0x2018u:  // ‘
        case 0x2019u:  // ’
        case 0x201Cu:  // “
        case 0x201Du:  // ”
        case 0x201Eu:  // „
        case 0x2022u:  // •
        case 0x2026u:  // …
            return true;
        default:
            return false;
    }
}

bool is_eligible_script_symbol(std::string_view text, bool& is_descender_out) {
    is_descender_out = false;
    const auto cps = utf8_to_codepoints(text);
    if (cps.empty()) {
        return false;
    }
    bool any_ok = false;
    for (char32_t cp : cps) {
        if (cp == U' ' || cp == U'\t') {
            continue;
        }
        if (is_excluded_script_punctuation(cp)) {
            return false;
        }
        if (is_descender_codepoint(cp)) {
            is_descender_out = true;
        }
        if (is_unicode_alnum(cp) || cp == U'*' || cp == 0x2020u || cp == 0x2021u || cp == U'+' ||
            cp == U'-' || cp == 0x2212u || cp == U'(' || cp == U')' ||
            (cp >= 0x00B2u && cp <= 0x00B3u) || cp == 0x00B9u || (cp >= 0x2070u && cp <= 0x209Fu)) {
            any_ok = true;
        } else {
            return false;
        }
    }
    return any_ok;
}

bool is_unicode_superscript_char(char32_t cp) {
    return cp == 0x00B9u || cp == 0x00B2u || cp == 0x00B3u || (cp >= 0x2070u && cp <= 0x207Fu);
}

bool is_unicode_subscript_char(char32_t cp) {
    return (cp >= 0x2080u && cp <= 0x209Cu);
}

struct SlantMeasure {
    bool valid = false;
    double best_deg = 0.0;
    double sharpness_ratio = 1.0;  // S(best_deg) / S(0)
    double symmetry_ratio = 1.0;   // S(best_deg) / S(-best_deg)
};

// Sweeps horizontal shear angles over foreground pixels of a binarized word box. Right-leaning
// italic stems peak at positive shear angles (+8..+18 deg), while upright stems peak near 0 deg.
SlantMeasure measure_word_slant(Pix* bin, int x1, int y1, int x2, int y2) {
    SlantMeasure out;
    if (bin == nullptr) {
        return out;
    }
    const int bw = pixGetWidth(bin);
    const int bh = pixGetHeight(bin);
    x1 = std::clamp(x1, 0, bw);
    y1 = std::clamp(y1, 0, bh);
    x2 = std::clamp(x2, x1, bw);
    y2 = std::clamp(y2, y1, bh);
    const int w = x2 - x1;
    const int h = y2 - y1;
    if (w < 10 || h < 10) {
        return out;
    }

    const l_uint32* data = pixGetData(bin);
    const int wpl = pixGetWpl(bin);
    // Project left and right stroke boundaries separately: 1px vertical stem edges sharpen into
    // high-SNR peaks at the true slant angle without stroke-width blur or DC baseline dilution.
    std::vector<std::pair<int, int>> left_edges;
    std::vector<std::pair<int, int>> right_edges;
    left_edges.reserve(static_cast<std::size_t>(w * h / 8));
    right_edges.reserve(static_cast<std::size_t>(w * h / 8));
    for (int y = y1; y < y2; ++y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        for (int x = x1; x < x2; ++x) {
            if (GET_DATA_BIT(row, x) == 0) {
                continue;
            }
            if (x == x1 || GET_DATA_BIT(row, x - 1) == 0) {
                left_edges.emplace_back(x - x1, y - y1);
            }
            if (x + 1 == x2 || GET_DATA_BIT(row, x + 1) == 0) {
                right_edges.emplace_back(x - x1, y - y1);
            }
        }
    }
    if (left_edges.size() < 16 || right_edges.size() < 16) {
        return out;
    }

    const double cy = 0.5 * static_cast<double>(h - 1);
    const int max_shift = static_cast<int>(std::ceil(0.5 * h * std::tan(22.0 * kPi / 180.0))) + 4;
    const int proj_len = w + 2 * max_shift + 4;
    std::vector<int> col_l(static_cast<std::size_t>(proj_len), 0);
    std::vector<int> col_r(static_cast<std::size_t>(proj_len), 0);

    auto score_angle = [&](double deg) -> double {
        std::fill(col_l.begin(), col_l.end(), 0);
        std::fill(col_r.begin(), col_r.end(), 0);
        const double t = std::tan(deg * kPi / 180.0);
        for (const auto& [px, py] : left_edges) {
            // In top-down y coordinates, shifting row y by +(y - cy)*tan(deg) straightens
            // right-leaning italic stems (`/` leans right at top, left at bottom).
            const int sx = px + max_shift + static_cast<int>(std::lround((py - cy) * t));
            if (sx >= 0 && sx < proj_len) {
                col_l[static_cast<std::size_t>(sx)]++;
            }
        }
        for (const auto& [px, py] : right_edges) {
            const int sx = px + max_shift + static_cast<int>(std::lround((py - cy) * t));
            if (sx >= 0 && sx < proj_len) {
                col_r[static_cast<std::size_t>(sx)]++;
            }
        }
        double sum_sq = 0.0;
        for (std::size_t i = 0; i < static_cast<std::size_t>(proj_len); ++i) {
            sum_sq += static_cast<double>(col_l[i]) * static_cast<double>(col_l[i]) +
                      static_cast<double>(col_r[i]) * static_cast<double>(col_r[i]);
        }
        return sum_sq;
    };

    static constexpr std::array<double, 12> kAngles = {-6.0, -3.0, 0.0,  3.0,  6.0,  8.0,
                                                       10.0, 12.0, 14.0, 16.0, 18.0, 20.0};
    const double s0 = std::max(1.0, score_angle(0.0));
    double best_score = s0;
    double best_deg = 0.0;
    for (double deg : kAngles) {
        const double s = score_angle(deg);
        if (s > best_score) {
            best_score = s;
            best_deg = deg;
        }
    }
    const double s_neg = std::max(1.0, score_angle(-std::fabs(best_deg)));
    out.valid = true;
    out.best_deg = best_deg;
    out.sharpness_ratio = best_score / s0;
    out.symmetry_ratio = best_score / s_neg;
    return out;
}

// Estimates stroke width (in pixels) of a binarized word box by combining continuous
// area-to-perimeter stroke thickness with Leptonica's 4-connected distance transform (85th pct).
double measure_word_stroke_width(Pix* bin, int x1, int y1, int x2, int y2) {
    if (bin == nullptr) {
        return 0.0;
    }
    const int bw = pixGetWidth(bin);
    const int bh = pixGetHeight(bin);
    x1 = std::clamp(x1, 0, bw);
    y1 = std::clamp(y1, 0, bh);
    x2 = std::clamp(x2, x1, bw);
    y2 = std::clamp(y2, y1, bh);
    const int w = x2 - x1;
    const int h = y2 - y1;
    if (w < 6 || h < 6) {
        return 0.0;
    }

    // Pad with 2px white border so stems touching crop boundaries get true edge distances.
    PixPtr padded(pixCreate(w + 4, h + 4, 1));
    if (!padded) {
        return 0.0;
    }
    const l_uint32* src = pixGetData(bin);
    const int swpl = pixGetWpl(bin);
    l_uint32* dst = pixGetData(padded.get());
    const int dwpl = pixGetWpl(padded.get());
    int fg_count = 0;
    for (int y = 0; y < h; ++y) {
        const l_uint32* srow = src + static_cast<std::size_t>(y1 + y) * swpl;
        l_uint32* drow = dst + static_cast<std::size_t>(y + 2) * dwpl;
        for (int x = 0; x < w; ++x) {
            if (GET_DATA_BIT(srow, x1 + x) != 0) {
                SET_DATA_BIT(drow, x + 2);
                ++fg_count;
            }
        }
    }
    if (fg_count < 16) {
        return 0.0;
    }

    // Continuous area/perimeter estimate: for a stroke of thickness t, fg ≈ t*L and 4-connected
    // fg-bg boundary edges ≈ 2*L -> 2 * fg / edges ≈ t.
    int edges = 0;
    for (int y = 2; y < h + 2; ++y) {
        const l_uint32* row = dst + static_cast<std::size_t>(y) * dwpl;
        const l_uint32* up = dst + static_cast<std::size_t>(y - 1) * dwpl;
        const l_uint32* dn = dst + static_cast<std::size_t>(y + 1) * dwpl;
        for (int x = 2; x < w + 2; ++x) {
            if (GET_DATA_BIT(row, x) == 0) {
                continue;
            }
            if (GET_DATA_BIT(row, x - 1) == 0)
                ++edges;
            if (GET_DATA_BIT(row, x + 1) == 0)
                ++edges;
            if (GET_DATA_BIT(up, x) == 0)
                ++edges;
            if (GET_DATA_BIT(dn, x) == 0)
                ++edges;
        }
    }
    const double area_perim_sw =
        edges > 0 ? (2.0 * static_cast<double>(fg_count) / static_cast<double>(edges)) : 0.0;

    // Leptonica distance transform (85th percentile of interior distances * 2 ≈ full stroke width).
    PixPtr dist(pixDistanceFunction(padded.get(), 4, 8, L_BOUNDARY_BG));
    double dist_sw = area_perim_sw;
    if (dist) {
        std::vector<double> dists;
        dists.reserve(static_cast<std::size_t>(fg_count));
        const l_uint32* ddata = pixGetData(dist.get());
        const int dist_wpl = pixGetWpl(dist.get());
        for (int y = 2; y < h + 2; ++y) {
            const l_uint32* prow = dst + static_cast<std::size_t>(y) * dwpl;
            const l_uint32* drow = ddata + static_cast<std::size_t>(y) * dist_wpl;
            for (int x = 2; x < w + 2; ++x) {
                if (GET_DATA_BIT(prow, x) != 0) {
                    const int v = static_cast<int>(GET_DATA_BYTE(drow, x));
                    if (v > 0) {
                        dists.push_back(static_cast<double>(v));
                    }
                }
            }
        }
        if (!dists.empty()) {
            std::sort(dists.begin(), dists.end());
            // Average of top 25% distance values reduces quantization steps at 180-220 DPI.
            const std::size_t start = static_cast<std::size_t>(dists.size() * 0.75);
            double sum = 0.0;
            for (std::size_t i = start; i < dists.size(); ++i) {
                sum += dists[i];
            }
            const double mean_top = sum / static_cast<double>(dists.size() - start);
            dist_sw = 2.0 * mean_top;
        }
    }
    return 0.65 * area_perim_sw + 0.35 * dist_sw;
}

struct LineTypographyStats {
    double line_h = 0.0;
    double base_y = 0.0;
    double top_y = 0.0;
    bool valid = false;
};

LineTypographyStats compute_line_stats(const TypographyLineBox& line_box,
                                       const std::vector<const TypographyWordBox*>& line_words) {
    LineTypographyStats st;
    std::vector<double> heights;
    std::vector<double> baselines;
    std::vector<double> tops;
    for (const auto* w : line_words) {
        if (!w->symbols.empty()) {
            for (const auto& sym : w->symbols) {
                const int sh = sym.y2 - sym.y1;
                if (sh < 4) {
                    continue;
                }
                const auto cps = utf8_to_codepoints(sym.text);
                bool has_alnum = false;
                bool has_desc = false;
                for (char32_t cp : cps) {
                    if (is_unicode_alnum(cp)) {
                        has_alnum = true;
                    }
                    if (is_descender_codepoint(cp)) {
                        has_desc = true;
                    }
                }
                if (!has_alnum) {
                    continue;
                }
                heights.push_back(static_cast<double>(sh));
                tops.push_back(static_cast<double>(sym.y1));
                if (!has_desc) {
                    baselines.push_back(static_cast<double>(sym.y2));
                }
            }
        } else {
            const int wh = w->y2 - w->y1;
            if (wh >= 6 && count_alnum(w->text) > 0) {
                heights.push_back(static_cast<double>(wh));
                tops.push_back(static_cast<double>(w->y1));
                baselines.push_back(static_cast<double>(w->y2));
            }
        }
    }
    if (heights.size() < 2) {
        if (line_box.y2 > line_box.y1 + 6) {
            st.line_h = static_cast<double>(line_box.y2 - line_box.y1);
            st.base_y = line_box.baseline_y > 0 ? static_cast<double>(line_box.baseline_y)
                                                : (line_box.y1 + 0.80 * st.line_h);
            st.top_y = static_cast<double>(line_box.y1);
            st.valid = true;
        }
        return st;
    }
    std::sort(heights.begin(), heights.end());
    std::sort(tops.begin(), tops.end());
    st.top_y = percentile_sorted(tops, 0.08);
    if (line_box.baseline_y > 0) {
        st.base_y = static_cast<double>(line_box.baseline_y);
    } else if (!baselines.empty()) {
        std::sort(baselines.begin(), baselines.end());
        st.base_y = percentile_sorted(baselines, 0.55);
    } else {
        st.base_y = st.top_y + 0.82 * std::max(8.0, percentile_sorted(heights, 0.90));
    }
    st.line_h = std::max({8.0, percentile_sorted(heights, 0.92), st.base_y - st.top_y});
    st.valid = true;
    return st;
}

std::vector<ocr_project::OcrInlineStyleSpan> normalize_spans(
    std::vector<ocr_project::OcrInlineStyleSpan> spans, int max_len) {
    std::vector<ocr_project::OcrInlineStyleSpan> cleaned;
    cleaned.reserve(spans.size());
    for (auto& s : spans) {
        if (s.style != "italic" && s.style != "bold" && s.style != "sup" && s.style != "sub") {
            continue;
        }
        s.start = std::clamp(s.start, 0, max_len);
        s.end = std::clamp(s.end, 0, max_len);
        if (s.end > s.start) {
            cleaned.push_back(std::move(s));
        }
    }
    auto order_key = [](const std::string& st) {
        if (st == "bold")
            return 0;
        if (st == "italic")
            return 1;
        if (st == "sup")
            return 2;
        return 3;
    };
    std::sort(cleaned.begin(), cleaned.end(), [&](const auto& a, const auto& b) {
        if (a.start != b.start)
            return a.start < b.start;
        if (a.end != b.end)
            return a.end < b.end;
        return order_key(a.style) < order_key(b.style);
    });

    // Merge overlapping/adjacent identical styles.
    std::vector<ocr_project::OcrInlineStyleSpan> merged;
    for (const auto& s : cleaned) {
        bool combined = false;
        for (auto it = merged.rbegin(); it != merged.rend(); ++it) {
            if (it->style == s.style && s.start <= it->end) {
                it->end = std::max(it->end, s.end);
                combined = true;
                break;
            }
        }
        if (!combined) {
            merged.push_back(s);
        }
    }
    std::sort(merged.begin(), merged.end(), [&](const auto& a, const auto& b) {
        if (a.start != b.start)
            return a.start < b.start;
        if (a.end != b.end)
            return a.end < b.end;
        return order_key(a.style) < order_key(b.style);
    });
    return merged;
}

// Shared word-level Bold + Italic detection across a crop or page.
struct WordMetrics {
    bool italic = false;
    bool bold = false;
    SlantMeasure slant;
    double stroke_width = 0.0;
    int letters = 0;
    int alnum = 0;
};

std::vector<WordMetrics> compute_word_bold_italic(Pix* bin,
                                                  const std::vector<TypographyWordBox>& words,
                                                  const TypographyOptions& opts) {
    std::vector<WordMetrics> metrics(words.size());
    if (!opts.detect_inline_styles || bin == nullptr || words.empty()) {
        return metrics;
    }

    const double italic_thresh =
        (opts.calibration && opts.calibration->italic_slant_threshold_deg)
            ? std::clamp(*opts.calibration->italic_slant_threshold_deg, 4.5, 14.0)
            : 7.5;
    const double bold_ratio = (opts.calibration && opts.calibration->bold_stroke_ratio)
                                  ? std::clamp(*opts.calibration->bold_stroke_ratio, 1.15, 1.75)
                                  : 1.30;

    std::vector<double> all_sw;
    all_sw.reserve(words.size());

    for (std::size_t i = 0; i < words.size(); ++i) {
        const auto& w = words[i];
        auto& m = metrics[i];
        m.letters = count_letters(w.text);
        m.alnum = count_alnum(w.text);

        if (m.letters >= 3) {
            m.slant = measure_word_slant(bin, w.x1, w.y1, w.x2, w.y2);
            if (m.slant.valid && m.slant.best_deg >= italic_thresh &&
                m.slant.sharpness_ratio >= 1.10 && m.slant.symmetry_ratio >= 1.04) {
                m.italic = true;
            }
        }
        if (m.alnum >= 2) {
            m.stroke_width = measure_word_stroke_width(bin, w.x1, w.y1, w.x2, w.y2);
            if (m.stroke_width > 0.3) {
                all_sw.push_back(m.stroke_width);
            }
        }
    }

    // Line-local italic run smoothing: fill 1-2 letter bridge words flanked by italic words, and
    // suppress isolated short-word flickers surrounded by longer upright words.
    for (std::size_t i = 1; i + 1 < words.size(); ++i) {
        if (words[i - 1].line_index != words[i].line_index ||
            words[i + 1].line_index != words[i].line_index) {
            continue;
        }
        if (!metrics[i].italic && metrics[i - 1].italic && metrics[i + 1].italic &&
            metrics[i].letters <= 2) {
            metrics[i].italic = true;
        } else if (metrics[i].italic && !metrics[i - 1].italic && !metrics[i + 1].italic &&
                   metrics[i].letters <= 3 && metrics[i - 1].letters >= 4 &&
                   metrics[i + 1].letters >= 4 && metrics[i].slant.sharpness_ratio < 1.25) {
            metrics[i].italic = false;
        }
    }

    // Bold classification against calibrated normal stroke width or page/area lower-half baseline.
    const bool has_cal_sw = opts.calibration.has_value() &&
                            opts.calibration->normal_stroke_width_px.has_value() &&
                            *opts.calibration->normal_stroke_width_px > 0.4;
    double normal_sw = 0.0;
    if (has_cal_sw) {
        normal_sw = *opts.calibration->normal_stroke_width_px;
    } else if (all_sw.size() >= 2) {
        std::sort(all_sw.begin(), all_sw.end());
        normal_sw = percentile_sorted(all_sw, 0.35);
    }

    if (normal_sw > 0.35) {
        const double sw_cut = normal_sw * bold_ratio;
        int bold_words = 0;
        int eligible_words = 0;
        for (std::size_t i = 0; i < words.size(); ++i) {
            if (metrics[i].stroke_width <= 0.3) {
                continue;
            }
            ++eligible_words;
            if (metrics[i].stroke_width >= sw_cut) {
                metrics[i].bold = true;
                ++bold_words;
            }
        }
        // Without font calibration, suppress whole-area false bold if nearly every word in a
        // uniform block triggered (no contrast reference on the area/page).
        if (!has_cal_sw && eligible_words > 0 && bold_words > 0 &&
            static_cast<double>(bold_words) / static_cast<double>(eligible_words) > 0.85) {
            for (auto& m : metrics) {
                m.bold = false;
            }
        }
    }

    return metrics;
}

// Measures line height and line count inside a grayscale crop via horizontal ink projection.
void measure_area_lines(Pix* page_bin, const ocr_project::NormalizedRect& rect, double& med_h_out,
                        int& count_out) {
    med_h_out = 0.0;
    count_out = 0;
    if (page_bin == nullptr) {
        return;
    }
    const int pw = pixGetWidth(page_bin);
    const int ph = pixGetHeight(page_bin);
    const int x0 = std::clamp(static_cast<int>(std::floor(rect.x * pw)), 0, pw);
    const int y0 = std::clamp(static_cast<int>(std::floor(rect.y * ph)), 0, ph);
    const int x1 = std::clamp(static_cast<int>(std::ceil((rect.x + rect.w) * pw)), x0, pw);
    const int y1 = std::clamp(static_cast<int>(std::ceil((rect.y + rect.h) * ph)), y0, ph);
    const int w = x1 - x0;
    const int h = y1 - y0;
    if (w < 8 || h < 8) {
        return;
    }
    const l_uint32* data = pixGetData(page_bin);
    const int wpl = pixGetWpl(page_bin);
    const int min_row_ink = std::max(2, w / 200);
    std::vector<double> band_heights;
    int band_start = -1;
    int gap_rows = 0;
    for (int y = y0; y < y1; ++y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        int ink = 0;
        for (int x = x0; x < x1; ++x) {
            if (GET_DATA_BIT(row, x) != 0) {
                ++ink;
            }
        }
        if (ink >= min_row_ink) {
            if (band_start < 0) {
                band_start = y;
            }
            gap_rows = 0;
        } else if (band_start >= 0) {
            ++gap_rows;
            if (gap_rows >= 2) {
                const int bh = (y - gap_rows + 1) - band_start;
                if (bh >= 6) {
                    band_heights.push_back(static_cast<double>(bh));
                }
                band_start = -1;
                gap_rows = 0;
            }
        }
    }
    if (band_start >= 0) {
        const int bh = y1 - band_start;
        if (bh >= 6) {
            band_heights.push_back(static_cast<double>(bh));
        }
    }
    count_out = static_cast<int>(band_heights.size());
    if (!band_heights.empty()) {
        med_h_out = median_of(band_heights);
    }
}

}  // namespace

BulletMaskResult detect_and_mask_leading_bullets(Pix* gray, int dpi) {
    BulletMaskResult result;
    if (gray == nullptr) {
        return result;
    }
    PixPtr g8(pixGetDepth(gray) == 8 && pixGetColormap(gray) == nullptr ? pixClone(gray)
                                                                        : pixConvertTo8(gray, 0));
    if (!g8) {
        return result;
    }
    result.masked_gray.reset(pixCopy(nullptr, g8.get()));
    if (!result.masked_gray) {
        return result;
    }

    const int img_w = pixGetWidth(g8.get());
    const int img_h = pixGetHeight(g8.get());
    if (img_w < 24 || img_h < 12) {
        return result;
    }
    const int eff_dpi = std::clamp(dpi > 0 ? dpi : 220, 100, 600);

    PixPtr bin = binarize_gray(g8.get());
    if (!bin) {
        return result;
    }

    Pixa* pixa = nullptr;
    Boxa* boxa = pixConnComp(bin.get(), &pixa, 8);
    if (boxa == nullptr || pixa == nullptr) {
        boxaDestroy(&boxa);
        pixaDestroy(&pixa);
        return result;
    }

    struct Comp {
        int x = 0;
        int y = 0;
        int w = 0;
        int h = 0;
        double cy = 0.0;
        int ink = 0;
        bool center_ink = false;
    };

    std::vector<Comp> comps;
    const int n = boxaGetCount(boxa);
    const int max_glyph_h = std::max(72, eff_dpi / 2);
    comps.reserve(static_cast<std::size_t>(std::max(0, n)));
    for (int i = 0; i < n; ++i) {
        l_int32 bx = 0, by = 0, bw = 0, bh = 0;
        if (boxaGetBoxGeometry(boxa, i, &bx, &by, &bw, &bh) != 0) {
            continue;
        }
        if (bw < 2 || bh < 2 || bh > max_glyph_h || bw > img_w * 3 / 4) {
            continue;
        }
        Pix* cpix = pixaGetPix(pixa, i, L_CLONE);
        l_int32 ink = 0;
        bool center_has_ink = false;
        if (cpix != nullptr) {
            pixCountPixels(cpix, &ink, nullptr);
            const int cx = bw / 2;
            const int cy = bh / 2;
            for (int dy = -1; dy <= 1 && !center_has_ink; ++dy) {
                const int py = cy + dy;
                if (py < 0 || py >= bh)
                    continue;
                for (int dx = -1; dx <= 1; ++dx) {
                    const int px = cx + dx;
                    if (px < 0 || px >= bw)
                        continue;
                    l_uint32 val = 0;
                    if (pixGetPixel(cpix, px, py, &val) == 0 && val != 0) {
                        center_has_ink = true;
                        break;
                    }
                }
            }
            pixDestroy(&cpix);
        }
        comps.push_back(Comp{bx, by, bw, bh, by + 0.5 * bh, ink, center_has_ink});
    }
    boxaDestroy(&boxa);
    pixaDestroy(&pixa);

    if (comps.size() < 3) {
        return result;
    }

    // Estimate nominal text glyph height from non-tiny components.
    std::vector<double> heights;
    const int min_char_h = std::max(7, eff_dpi / 32);
    for (const auto& c : comps) {
        if (c.h >= min_char_h && c.h <= max_glyph_h) {
            heights.push_back(static_cast<double>(c.h));
        }
    }
    if (heights.empty()) {
        return result;
    }
    std::sort(heights.begin(), heights.end());
    const double global_med_h = std::max(10.0, percentile_sorted(heights, 0.65));

    // Group components into horizontal rows by vertical center proximity.
    std::vector<std::size_t> order(comps.size());
    std::iota(order.begin(), order.end(), 0);
    std::sort(order.begin(), order.end(),
              [&](std::size_t a, std::size_t b) { return comps[a].cy < comps[b].cy; });

    struct RowGroup {
        double cy_sum = 0.0;
        int y0 = 0;
        int y1 = 0;
        std::vector<std::size_t> indices;
        double mean_cy() const {
            return indices.empty() ? 0.0 : cy_sum / static_cast<double>(indices.size());
        }
    };
    std::vector<RowGroup> rows;
    for (std::size_t idx : order) {
        const auto& c = comps[idx];
        bool placed = false;
        for (auto it = rows.rbegin(); it != rows.rend(); ++it) {
            if (std::fabs(c.cy - it->mean_cy()) <= 0.62 * global_med_h) {
                it->indices.push_back(idx);
                it->cy_sum += c.cy;
                it->y0 = std::min(it->y0, c.y);
                it->y1 = std::max(it->y1, c.y + c.h);
                placed = true;
                break;
            }
            if (c.cy - it->mean_cy() > 1.5 * global_med_h) {
                break;
            }
        }
        if (!placed) {
            RowGroup g;
            g.cy_sum = c.cy;
            g.y0 = c.y;
            g.y1 = c.y + c.h;
            g.indices.push_back(idx);
            rows.push_back(std::move(g));
        }
    }

    // Split each row into column segments on large horizontal gaps (> 4 * global_med_h).
    std::vector<std::vector<std::size_t>> segments;
    for (auto& row : rows) {
        std::sort(row.indices.begin(), row.indices.end(),
                  [&](std::size_t a, std::size_t b) { return comps[a].x < comps[b].x; });
        std::vector<std::size_t> cur;
        int cur_right = -1;
        for (std::size_t idx : row.indices) {
            const auto& c = comps[idx];
            if (!cur.empty() && c.x - cur_right > static_cast<int>(4.2 * global_med_h)) {
                segments.push_back(std::move(cur));
                cur.clear();
            }
            cur.push_back(idx);
            cur_right = std::max(cur_right, c.x + c.w);
        }
        if (!cur.empty()) {
            segments.push_back(std::move(cur));
        }
    }

    const int min_bullet_px = std::max(4, static_cast<int>(std::lround(eff_dpi * 0.020)));

    for (const auto& seg : segments) {
        if (seg.size() < 3) {
            continue;
        }
        const Comp& cand = comps[seg[0]];
        if (cand.w < min_bullet_px || cand.h < min_bullet_px || !cand.center_ink) {
            continue;
        }

        // Aspect ratio must be near-square (rejects hyphens, em-dashes, vertical bars, slashes).
        const double aspect = static_cast<double>(cand.w) / static_cast<double>(cand.h);
        if (aspect < 0.62 || aspect > 1.55) {
            continue;
        }

        // Solidity must reflect a filled round/square dot (rejects hollow `o`, `c`, `«`, quotes).
        const double solidity =
            static_cast<double>(cand.ink) / static_cast<double>(cand.w * cand.h);
        if (solidity < 0.50) {
            continue;
        }

        // Reject if any other component overlaps the candidate's horizontal span vertically
        // (rules out dotted letters `i`, `і`, `й`, `ё`, `!`, `?`, `:`, `;`, double quotes).
        bool has_vertical_neighbor = false;
        const int vy0 = cand.y - static_cast<int>(std::ceil(1.2 * global_med_h));
        const int vy1 = cand.y + cand.h + static_cast<int>(std::ceil(1.2 * global_med_h));
        for (std::size_t k = 0; k < comps.size(); ++k) {
            if (k == seg[0]) {
                continue;
            }
            const auto& other = comps[k];
            if (other.y + other.h < vy0 || other.y > vy1) {
                continue;
            }
            if (other.x <= cand.x + cand.w + 1 && other.x + other.w >= cand.x - 1) {
                has_vertical_neighbor = true;
                break;
            }
        }
        if (has_vertical_neighbor) {
            continue;
        }

        // Measure line body vertical bounds strictly from the text components after the candidate.
        std::vector<double> body_tops;
        std::vector<double> body_bots;
        int span_y0 = img_h;
        int span_y1 = 0;
        int next_x = img_w;
        for (std::size_t j = 1; j < seg.size(); ++j) {
            const auto& other = comps[seg[j]];
            next_x = std::min(next_x, other.x);
            if (other.h >= std::max(6, static_cast<int>(0.40 * global_med_h))) {
                body_tops.push_back(static_cast<double>(other.y));
                body_bots.push_back(static_cast<double>(other.y + other.h));
                span_y0 = std::min(span_y0, other.y);
                span_y1 = std::max(span_y1, other.y + other.h);
            }
        }
        if (body_tops.size() < 2) {
            continue;
        }
        std::sort(body_tops.begin(), body_tops.end());
        std::sort(body_bots.begin(), body_bots.end());
        const double line_top = percentile_sorted(body_tops, 0.10);
        const double line_bot = percentile_sorted(body_bots, 0.90);
        const double line_h = std::max(8.0, line_bot - line_top);

        // Relative bullet height: compact dot/square smaller than full cap-height letters.
        const double h_ratio = static_cast<double>(cand.h) / line_h;
        if (h_ratio < 0.18 || h_ratio > 0.78) {
            continue;
        }

        // Vertical centering inside the line body (rejects baseline periods, commas, top quotes).
        const double cy_rel = (cand.cy - line_top) / line_h;
        if (cy_rel < 0.18 || cy_rel > 0.82) {
            continue;
        }

        // Horizontal isolation gap before first letter of the first word.
        const int gap = next_x - (cand.x + cand.w);
        if (gap < std::max(3, static_cast<int>(std::floor(0.18 * line_h))) ||
            gap > static_cast<int>(std::ceil(2.8 * line_h))) {
            continue;
        }

        result.bullets.push_back(
            DetectedLeadingBullet{cand.x, cand.y, cand.w, cand.h, span_y0, span_y1, next_x});
    }

    // White-mask every detected bullet (with 1px anti-aliased halo padding, never touching next_x).
    if (!result.bullets.empty()) {
        l_uint32* data = pixGetData(result.masked_gray.get());
        const int wpl = pixGetWpl(result.masked_gray.get());
        for (const auto& b : result.bullets) {
            const int x0 = std::clamp(b.x - 1, 0, img_w);
            const int y0 = std::clamp(b.y - 1, 0, img_h);
            const int x1 = std::clamp(std::min(b.x + b.w + 1, b.next_x - 1), x0, img_w);
            const int y1 = std::clamp(b.y + b.h + 1, y0, img_h);
            for (int y = y0; y < y1; ++y) {
                l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
                for (int x = x0; x < x1; ++x) {
                    SET_DATA_BYTE(row, x, 255);
                }
            }
        }
    }

    return result;
}

std::vector<ocr_project::OcrInlineStyleSpan> detect_inline_styles_for_area(
    Pix* crop_gray, const std::vector<TypographyLineBox>& lines,
    const std::vector<TypographyWordBox>& words, const TypographyOptions& opts,
    int text_utf16_len) {
    if (crop_gray == nullptr || words.empty() || text_utf16_len <= 0 ||
        (!opts.detect_inline_styles && !opts.detect_scripts)) {
        return {};
    }

    std::vector<ocr_project::OcrInlineStyleSpan> spans;

    // 1. Geometric Italic & Bold
    if (opts.detect_inline_styles) {
        PixPtr bin = binarize_gray(crop_gray);
        const auto metrics = compute_word_bold_italic(bin.get(), words, opts);
        for (std::size_t i = 0; i < words.size(); ++i) {
            if (words[i].utf16_end <= words[i].utf16_start) {
                continue;
            }
            if (metrics[i].italic) {
                spans.push_back({words[i].utf16_start, words[i].utf16_end, "italic"});
            }
            if (metrics[i].bold) {
                spans.push_back({words[i].utf16_start, words[i].utf16_end, "bold"});
            }
        }
        // Bridge single spaces between adjacent same-styled words on the same line so multi-word
        // italic/bold phrases produce clean contiguous spans.
        auto bridge_style = [&](const char* style_name) {
            for (std::size_t i = 0; i + 1 < words.size(); ++i) {
                if (words[i].line_index != words[i + 1].line_index) {
                    continue;
                }
                const bool a_has = (std::string_view(style_name) == "italic") ? metrics[i].italic
                                                                              : metrics[i].bold;
                const bool b_has = (std::string_view(style_name) == "italic")
                                       ? metrics[i + 1].italic
                                       : metrics[i + 1].bold;
                if (a_has && b_has && words[i + 1].utf16_start - words[i].utf16_end == 1) {
                    spans.push_back({words[i].utf16_end, words[i + 1].utf16_start, style_name});
                }
            }
        };
        bridge_style("italic");
        bridge_style("bold");
    }

    // 2. Geometric Superscript & Subscript
    if (opts.detect_scripts) {
        const double sup_max_h =
            (opts.calibration && opts.calibration->sup_max_height_ratio)
                ? std::clamp(*opts.calibration->sup_max_height_ratio, 0.45, 0.80)
                : 0.72;
        const double sup_lift =
            (opts.calibration && opts.calibration->sup_baseline_lift_ratio)
                ? std::clamp(*opts.calibration->sup_baseline_lift_ratio, 0.12, 0.45)
                : 0.22;
        const double sub_max_h =
            (opts.calibration && opts.calibration->sub_max_height_ratio)
                ? std::clamp(*opts.calibration->sub_max_height_ratio, 0.45, 0.80)
                : 0.74;
        const double sub_drop =
            (opts.calibration && opts.calibration->sub_baseline_drop_ratio)
                ? std::clamp(*opts.calibration->sub_baseline_drop_ratio, 0.08, 0.35)
                : 0.12;

        // Group words per line.
        std::vector<std::vector<const TypographyWordBox*>> by_line(
            std::max<std::size_t>(1, lines.size()));
        for (const auto& w : words) {
            const std::size_t li = static_cast<std::size_t>(
                std::clamp(w.line_index, 0, static_cast<int>(by_line.size()) - 1));
            by_line[li].push_back(&w);
        }

        for (std::size_t li = 0; li < by_line.size(); ++li) {
            const auto& lw = by_line[li];
            if (lw.empty()) {
                continue;
            }
            const TypographyLineBox lbox = li < lines.size() ? lines[li] : TypographyLineBox{};
            const LineTypographyStats st = compute_line_stats(lbox, lw);
            if (!st.valid || st.line_h < 8.0) {
                continue;
            }

            std::vector<ocr_project::OcrInlineStyleSpan> line_scripts;
            int total_line_syms = 0;
            int script_syms = 0;

            for (const auto* w : lw) {
                if (w->symbols.empty()) {
                    continue;
                }
                std::string cur_kind;
                int run_start = -1;
                int run_end = -1;
                int run_count = 0;

                auto flush_run = [&]() {
                    if (!cur_kind.empty() && run_end > run_start && run_count <= 6) {
                        line_scripts.push_back({run_start, run_end, cur_kind});
                        script_syms += run_count;
                    }
                    cur_kind.clear();
                    run_start = -1;
                    run_end = -1;
                    run_count = 0;
                };

                for (const auto& sym : w->symbols) {
                    ++total_line_syms;
                    bool is_desc = false;
                    if (!is_eligible_script_symbol(sym.text, is_desc) ||
                        sym.utf16_end <= sym.utf16_start) {
                        flush_run();
                        continue;
                    }
                    const auto cps = utf8_to_codepoints(sym.text);
                    std::string kind;
                    if (cps.size() == 1 && is_unicode_superscript_char(cps[0])) {
                        kind = "sup";
                    } else if (cps.size() == 1 && is_unicode_subscript_char(cps[0])) {
                        kind = "sub";
                    } else {
                        const double sh = static_cast<double>(sym.y2 - sym.y1);
                        const double h_ratio = sh / st.line_h;
                        const double lift = (st.base_y - static_cast<double>(sym.y2)) / st.line_h;
                        const double drop = (static_cast<double>(sym.y2) - st.base_y) / st.line_h;
                        const double top_above_base =
                            (st.base_y - static_cast<double>(sym.y1)) / st.line_h;

                        if (h_ratio >= 0.20 && h_ratio <= sup_max_h && lift >= sup_lift &&
                            top_above_base >= 0.48) {
                            kind = "sup";
                        } else if (h_ratio >= 0.20 && h_ratio <= sub_max_h && drop >= sub_drop &&
                                   top_above_base <= 0.58) {
                            // Extra protection so Cyrillic/Latin descender glyphs (р, у, д, ц, щ,
                            // g, p, q, y) sitting at normal x-height are never tagged as subscript.
                            if (!is_desc || (h_ratio <= 0.60 && top_above_base <= 0.42)) {
                                kind = "sub";
                            }
                        }
                    }

                    if (!kind.empty()) {
                        if (kind == cur_kind && sym.utf16_start == run_end) {
                            run_end = sym.utf16_end;
                            ++run_count;
                        } else {
                            flush_run();
                            cur_kind = kind;
                            run_start = sym.utf16_start;
                            run_end = sym.utf16_end;
                            run_count = 1;
                        }
                    } else {
                        flush_run();
                    }
                }
                flush_run();
            }

            // Never tag more than half of a line as superscript/subscript (protects small-font
            // lines).
            if (total_line_syms >= 3 && script_syms * 2 <= total_line_syms) {
                for (auto& s : line_scripts) {
                    spans.push_back(std::move(s));
                }
            }
        }
    }

    return normalize_spans(std::move(spans), text_utf16_len);
}

std::vector<WordStyleFlags> detect_word_styles_for_page(Pix* page_gray,
                                                        const std::vector<TypographyLineBox>& lines,
                                                        const std::vector<TypographyWordBox>& words,
                                                        const TypographyOptions& opts) {
    std::vector<WordStyleFlags> flags(words.size());
    if (page_gray == nullptr || words.empty()) {
        return flags;
    }

    if (opts.detect_inline_styles) {
        PixPtr bin = binarize_gray(page_gray);
        const auto metrics = compute_word_bold_italic(bin.get(), words, opts);
        for (std::size_t i = 0; i < words.size(); ++i) {
            flags[i].bold = metrics[i].bold;
            flags[i].italic = metrics[i].italic;
        }
    }

    if (opts.detect_scripts) {
        const double sup_max_h = 0.72;
        const double sup_lift = 0.22;
        const double sub_max_h = 0.72;
        const double sub_drop = 0.12;

        std::vector<std::vector<std::size_t>> by_line(std::max<std::size_t>(1, lines.size()));
        for (std::size_t i = 0; i < words.size(); ++i) {
            const std::size_t li = static_cast<std::size_t>(
                std::clamp(words[i].line_index, 0, static_cast<int>(by_line.size()) - 1));
            by_line[li].push_back(i);
        }

        for (std::size_t li = 0; li < by_line.size(); ++li) {
            const auto& idxs = by_line[li];
            if (idxs.size() < 2) {
                continue;
            }
            std::vector<const TypographyWordBox*> lw;
            lw.reserve(idxs.size());
            for (std::size_t wi : idxs) {
                lw.push_back(&words[wi]);
            }
            const TypographyLineBox lbox = li < lines.size() ? lines[li] : TypographyLineBox{};
            const LineTypographyStats st = compute_line_stats(lbox, lw);
            if (!st.valid || st.line_h < 8.0) {
                continue;
            }
            for (std::size_t wi : idxs) {
                const auto& w = words[wi];
                if (w.text.size() > 8) {
                    continue;
                }
                bool is_desc = false;
                if (!is_eligible_script_symbol(w.text, is_desc)) {
                    continue;
                }
                const double wh = static_cast<double>(w.y2 - w.y1);
                const double h_ratio = wh / st.line_h;
                const double lift = (st.base_y - static_cast<double>(w.y2)) / st.line_h;
                const double drop = (static_cast<double>(w.y2) - st.base_y) / st.line_h;
                const double top_above_base = (st.base_y - static_cast<double>(w.y1)) / st.line_h;
                if (h_ratio >= 0.20 && h_ratio <= sup_max_h && lift >= sup_lift &&
                    top_above_base >= 0.48) {
                    flags[wi].sup = true;
                } else if (h_ratio >= 0.20 && h_ratio <= sub_max_h && drop >= sub_drop &&
                           top_above_base <= 0.56 &&
                           (!is_desc || (h_ratio <= 0.60 && top_above_base <= 0.42))) {
                    flags[wi].sub = true;
                }
            }
        }
    }

    return flags;
}

void classify_layout_semantic_roles(Pix* page_gray, std::vector<LayoutAreaMetrics>& areas,
                                    bool detect_titles) {
    for (auto& a : areas) {
        a.semantic_role = "body";
    }
    if (!detect_titles || page_gray == nullptr || areas.empty()) {
        return;
    }

    PixPtr page_bin = binarize_gray(page_gray);
    if (!page_bin) {
        return;
    }

    std::vector<double> body_heights;
    std::vector<double> all_heights;
    double body_min_x = 1.0;
    double body_max_x = 0.0;

    for (auto& a : areas) {
        if (a.type != "text") {
            continue;
        }
        measure_area_lines(page_bin.get(), a.rect, a.median_line_height_px, a.line_count);
        if (a.median_line_height_px >= 6.0) {
            all_heights.push_back(a.median_line_height_px);
            if (a.line_count >= 2) {
                body_heights.push_back(a.median_line_height_px);
                body_min_x = std::min(body_min_x, a.rect.x);
                body_max_x = std::max(body_max_x, a.rect.x + a.rect.w);
            }
        }
    }

    const std::vector<double>& ref_heights = !body_heights.empty() ? body_heights : all_heights;
    if (ref_heights.size() < 2 && body_heights.empty()) {
        return;
    }
    std::vector<double> sorted_ref = ref_heights;
    std::sort(sorted_ref.begin(), sorted_ref.end());
    // 40th percentile favors body line height even when a page has multiple heading areas.
    const double median_body_h = percentile_sorted(sorted_ref, 0.40);
    if (median_body_h < 6.0) {
        return;
    }

    const bool have_body_span = body_max_x > body_min_x + 0.20;
    const double page_cx = have_body_span ? 0.5 * (body_min_x + body_max_x) : 0.5;
    const double body_width = have_body_span ? (body_max_x - body_min_x) : 0.85;

    for (auto& a : areas) {
        if (a.type != "text" || a.median_line_height_px < 6.0) {
            continue;
        }
        if (a.line_count < 1 || a.line_count > 3 || a.rect.h > 0.18) {
            continue;
        }
        const double ratio = a.median_line_height_px / median_body_h;
        const double area_cx = a.rect.x + 0.5 * a.rect.w;
        const bool centered = std::fabs(area_cx - page_cx) <= 0.10 && a.rect.w <= body_width * 0.90;

        if (ratio >= 1.45 && a.line_count <= 2) {
            a.semantic_role = "heading1";
        } else if (ratio >= 1.22 && a.line_count <= 2) {
            a.semantic_role = "heading2";
        } else if (ratio >= 1.10 && centered && a.line_count <= 2) {
            a.semantic_role = "subtitle";
        }
    }
}

std::optional<ocr_project::OcrFontStyleCalibration> compute_font_style_calibration(
    const std::vector<std::pair<Pix*, TrainingLineStyleInput>>& lines) {
    std::vector<double> normal_slants;
    std::vector<double> italic_slants;
    std::vector<double> normal_sws;
    std::vector<double> bold_sws;
    std::vector<double> sup_h_ratios;
    std::vector<double> sup_lifts;
    std::vector<double> sub_h_ratios;
    std::vector<double> sub_drops;

    ocr_project::OcrFontStyleCalibration cal;

    for (const auto& [pix, input] : lines) {
        if (pix == nullptr || input.text.empty()) {
            continue;
        }
        const auto cps = utf8_to_codepoints(input.text);
        const int u16_len = static_cast<int>(cps.size());  // BMP training chars ~1:1 with UTF-16
        if (u16_len <= 0) {
            continue;
        }

        PixPtr bin = binarize_gray(pix);
        if (!bin) {
            continue;
        }
        const int w = pixGetWidth(bin.get());
        const int h = pixGetHeight(bin.get());
        if (w < 12 || h < 10) {
            continue;
        }

        // Find ink bounds of the line crop so UTF-16 offsets map tightly onto printed ink x-range.
        const l_uint32* data = pixGetData(bin.get());
        const int wpl = pixGetWpl(bin.get());
        int ink_x0 = w;
        int ink_x1 = 0;
        int ink_y0 = h;
        int ink_y1 = 0;
        std::vector<int> col_ink(static_cast<std::size_t>(w), 0);
        for (int y = 0; y < h; ++y) {
            const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
            for (int x = 0; x < w; ++x) {
                if (GET_DATA_BIT(row, x) != 0) {
                    col_ink[static_cast<std::size_t>(x)]++;
                    ink_x0 = std::min(ink_x0, x);
                    ink_x1 = std::max(ink_x1, x + 1);
                    ink_y0 = std::min(ink_y0, y);
                    ink_y1 = std::max(ink_y1, y + 1);
                }
            }
        }
        if (ink_x1 <= ink_x0 + 8 || ink_y1 <= ink_y0 + 6) {
            continue;
        }

        // Map UTF-16 character index -> pixel x within [ink_x0, ink_x1].
        auto u16_to_x = [&](int pos) {
            const double frac =
                std::clamp(static_cast<double>(pos) / static_cast<double>(u16_len), 0.0, 1.0);
            return ink_x0 + static_cast<int>(std::lround(frac * (ink_x1 - ink_x0)));
        };

        // Determine per-character style mask.
        std::vector<std::uint8_t> char_mask(static_cast<std::size_t>(u16_len), 0);
        constexpr std::uint8_t kItalic = 1;
        constexpr std::uint8_t kBold = 2;
        constexpr std::uint8_t kSup = 4;
        constexpr std::uint8_t kSub = 8;
        for (const auto& s : input.styles) {
            std::uint8_t bit = 0;
            if (s.style == "italic")
                bit = kItalic;
            else if (s.style == "bold")
                bit = kBold;
            else if (s.style == "sup")
                bit = kSup;
            else if (s.style == "sub")
                bit = kSub;
            if (bit == 0)
                continue;
            const int a = std::clamp(s.start, 0, u16_len);
            const int b = std::clamp(s.end, a, u16_len);
            for (int i = a; i < b; ++i) {
                char_mask[static_cast<std::size_t>(i)] |= bit;
            }
        }

        // Compute host line vertical bounds strictly from unstyled (normal) character x-intervals.
        int host_y0 = h;
        int host_y1 = 0;
        std::vector<int> normal_bots;
        for (int i = 0; i < u16_len; ++i) {
            if (char_mask[static_cast<std::size_t>(i)] != 0) {
                continue;
            }
            const int cx0 = u16_to_x(i);
            const int cx1 = std::max(cx0 + 1, u16_to_x(i + 1));
            for (int y = ink_y0; y < ink_y1; ++y) {
                const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
                for (int x = cx0; x < cx1 && x < w; ++x) {
                    if (GET_DATA_BIT(row, x) != 0) {
                        host_y0 = std::min(host_y0, y);
                        host_y1 = std::max(host_y1, y + 1);
                    }
                }
            }
        }
        const double host_line_h = (host_y1 > host_y0 + 6) ? static_cast<double>(host_y1 - host_y0)
                                                           : static_cast<double>(ink_y1 - ink_y0);
        const double host_base_y =
            (host_y1 > host_y0 + 6) ? static_cast<double>(host_y1) : static_cast<double>(ink_y1);

        // Measure contiguous runs of identical style masks along this line.
        int run_start = 0;
        while (run_start < u16_len) {
            const std::uint8_t mask = char_mask[static_cast<std::size_t>(run_start)];
            int run_end = run_start + 1;
            while (run_end < u16_len && char_mask[static_cast<std::size_t>(run_end)] == mask) {
                ++run_end;
            }
            const int rx0 = u16_to_x(run_start);
            const int rx1 = std::max(rx0 + 1, u16_to_x(run_end));

            // Tight vertical ink box for this span.
            int sy0 = h;
            int sy1 = 0;
            for (int y = ink_y0; y < ink_y1; ++y) {
                const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
                for (int x = rx0; x < rx1 && x < w; ++x) {
                    if (GET_DATA_BIT(row, x) != 0) {
                        sy0 = std::min(sy0, y);
                        sy1 = std::max(sy1, y + 1);
                    }
                }
            }
            if (sy1 > sy0 + 3) {
                const int span_chars = run_end - run_start;
                if (mask == 0 && span_chars >= 2) {
                    const auto sl = measure_word_slant(bin.get(), rx0, sy0, rx1, sy1);
                    if (sl.valid) {
                        normal_slants.push_back(sl.best_deg);
                    }
                    const double sw = measure_word_stroke_width(bin.get(), rx0, sy0, rx1, sy1);
                    if (sw > 0.3) {
                        normal_sws.push_back(sw);
                    }
                    cal.count_normal++;
                }
                if ((mask & kItalic) != 0 && span_chars >= 2) {
                    const auto sl = measure_word_slant(bin.get(), rx0, sy0, rx1, sy1);
                    if (sl.valid) {
                        italic_slants.push_back(sl.best_deg);
                        cal.count_italic++;
                    }
                }
                if ((mask & kBold) != 0 && span_chars >= 2) {
                    const double sw = measure_word_stroke_width(bin.get(), rx0, sy0, rx1, sy1);
                    if (sw > 0.3) {
                        bold_sws.push_back(sw);
                        cal.count_bold++;
                    }
                }
                if ((mask & kSup) != 0 && host_line_h >= 6.0) {
                    sup_h_ratios.push_back(static_cast<double>(sy1 - sy0) / host_line_h);
                    sup_lifts.push_back((host_base_y - static_cast<double>(sy1)) / host_line_h);
                    cal.count_sup++;
                }
                if ((mask & kSub) != 0 && host_line_h >= 6.0) {
                    sub_h_ratios.push_back(static_cast<double>(sy1 - sy0) / host_line_h);
                    sub_drops.push_back((static_cast<double>(sy1) - host_base_y) / host_line_h);
                    cal.count_sub++;
                }
            }
            run_start = run_end;
        }
    }

    const int styled_total = cal.count_italic + cal.count_bold + cal.count_sup + cal.count_sub;
    if (styled_total == 0) {
        return std::nullopt;
    }
    cal.has_sample_counts = true;

    if (!normal_slants.empty()) {
        cal.normal_slant_deg = median_of(normal_slants);
    }
    if (!italic_slants.empty()) {
        cal.italic_slant_deg = median_of(italic_slants);
        const double n_sl = cal.normal_slant_deg.value_or(0.0);
        cal.italic_slant_threshold_deg =
            std::clamp(0.5 * (n_sl + *cal.italic_slant_deg), 4.5, 14.0);
    }
    if (!normal_sws.empty()) {
        cal.normal_stroke_width_px = median_of(normal_sws);
    }
    if (!bold_sws.empty()) {
        cal.bold_stroke_width_px = median_of(bold_sws);
        if (cal.normal_stroke_width_px && *cal.normal_stroke_width_px > 0.3) {
            const double raw_ratio = *cal.bold_stroke_width_px / *cal.normal_stroke_width_px;
            cal.bold_stroke_ratio = std::clamp(0.5 * (1.0 + raw_ratio), 1.15, 1.75);
        }
    }
    if (!sup_h_ratios.empty()) {
        cal.sup_max_height_ratio = std::clamp(median_of(sup_h_ratios) + 0.12, 0.45, 0.80);
        cal.sup_baseline_lift_ratio = std::clamp(median_of(sup_lifts) * 0.70, 0.12, 0.45);
    }
    if (!sub_h_ratios.empty()) {
        cal.sub_max_height_ratio = std::clamp(median_of(sub_h_ratios) + 0.12, 0.45, 0.80);
        cal.sub_baseline_drop_ratio = std::clamp(median_of(sub_drops) * 0.70, 0.08, 0.35);
    }

    return cal;
}

}  // namespace mfbe::pdf_reader
