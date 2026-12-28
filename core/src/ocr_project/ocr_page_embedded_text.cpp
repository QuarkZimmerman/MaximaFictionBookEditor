// Feature 025: UUID generation and per-page embedded text sidecar (`pages/<uuid>.text.json`)
// persistence, geometric transformation, physical split remapping, and region text extraction.
#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_project.hpp>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <map>
#include <mutex>
#include <random>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

namespace mfbe::ocr_project {
namespace {

using nlohmann::json;

std::pair<double, double> map_point_raw_to_transformed(double px, double py,
                                                       const OcrPageTransform& transform) {
    // Must mirror scan_preprocess::apply_geometric_transforms order: rotation -> skew -> crop.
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

    const double cw = 1.0 - transform.crop.left - transform.crop.right;
    const double ch = 1.0 - transform.crop.top - transform.crop.bottom;
    if (cw > 0.05 && ch > 0.05) {
        x = (x - transform.crop.left) / cw;
        y = (y - transform.crop.top) / ch;
    }
    return {x, y};
}

bool transform_word_box(const OcrEmbeddedWord& w, const OcrPageTransform& transform,
                        NormalizedRect& out_rect, double& cx, double& cy) {
    const std::array<std::pair<double, double>, 4> corners = {{
        {w.x, w.y},
        {w.x + w.w, w.y},
        {w.x, w.y + w.h},
        {w.x + w.w, w.y + w.h},
    }};
    double min_x = 1e9;
    double min_y = 1e9;
    double max_x = -1e9;
    double max_y = -1e9;
    for (const auto& [px, py] : corners) {
        const auto [tx, ty] = map_point_raw_to_transformed(px, py, transform);
        min_x = std::min(min_x, tx);
        min_y = std::min(min_y, ty);
        max_x = std::max(max_x, tx);
        max_y = std::max(max_y, ty);
    }
    cx = 0.5 * (min_x + max_x);
    cy = 0.5 * (min_y + max_y);
    if (cx < 0.0 || cx > 1.0 || cy < 0.0 || cy > 1.0) {
        return false;
    }
    const double rx0 = std::clamp(min_x, 0.0, 1.0);
    const double ry0 = std::clamp(min_y, 0.0, 1.0);
    const double rx1 = std::clamp(max_x, rx0, 1.0);
    const double ry1 = std::clamp(max_y, ry0, 1.0);
    out_rect = NormalizedRect{rx0, ry0, std::max(0.001, rx1 - rx0), std::max(0.001, ry1 - ry0)};
    return true;
}

bool point_in_rect(double x, double y, const NormalizedRect& r) {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

}  // namespace

std::string generate_page_uuid() {
    static std::mutex mu;
    static std::mt19937_64 rng([] {
        std::random_device rd;
        std::seed_seq seq{rd(), rd(), rd(), rd(), rd(), rd(), rd(), rd()};
        return std::mt19937_64(seq);
    }());
    std::uint64_t hi = 0;
    std::uint64_t lo = 0;
    {
        std::lock_guard<std::mutex> lock(mu);
        hi = rng();
        lo = rng();
    }
    // Set RFC 4122 version 4 and variant 10xx bits.
    hi = (hi & 0xFFFFFFFFFFFF0FFFull) | 0x0000000000004000ull;
    lo = (lo & 0x3FFFFFFFFFFFFFFFull) | 0x8000000000000000ull;

    char buf[37];
    std::snprintf(buf, sizeof(buf), "%08x-%04x-%04x-%04x-%012llx",
                  static_cast<unsigned>((hi >> 32) & 0xFFFFFFFFu),
                  static_cast<unsigned>((hi >> 16) & 0xFFFFu), static_cast<unsigned>(hi & 0xFFFFu),
                  static_cast<unsigned>((lo >> 48) & 0xFFFFu),
                  static_cast<unsigned long long>(lo & 0xFFFFFFFFFFFFull));
    return std::string(buf);
}

json to_json(const OcrPageEmbeddedText& embedded) {
    json words = json::array();
    for (const auto& w : embedded.words) {
        json item{
            {"x", w.x},    {"y", w.y},    {"w", w.w},    {"h", w.h},           {"b", w.block},
            {"p", w.para}, {"l", w.line}, {"t", w.text}, {"s", w.space_after},
        };
        if (w.italic)
            item["italic"] = true;
        if (w.bold)
            item["bold"] = true;
        if (w.sup)
            item["sup"] = true;
        if (w.sub)
            item["sub"] = true;
        words.push_back(std::move(item));
    }
    return json{{"version", 1}, {"words", std::move(words)}};
}

OcrPageEmbeddedText embedded_text_from_json(const json& j) {
    OcrPageEmbeddedText out;
    if (!j.is_object() || !j.contains("words") || !j["words"].is_array()) {
        return out;
    }
    out.words.reserve(j["words"].size());
    for (const auto& item : j["words"]) {
        if (!item.is_object()) {
            continue;
        }
        OcrEmbeddedWord w;
        w.x = std::clamp(item.value("x", 0.0), 0.0, 1.0);
        w.y = std::clamp(item.value("y", 0.0), 0.0, 1.0);
        w.w = std::clamp(item.value("w", 0.0), 0.0, 1.0 - w.x);
        w.h = std::clamp(item.value("h", 0.0), 0.0, 1.0 - w.y);
        w.block = item.value("b", 0);
        w.para = item.value("p", 0);
        w.line = item.value("l", 0);
        w.text = item.value("t", std::string{});
        w.space_after = item.value("s", true);
        w.italic = item.value("italic", false);
        w.bold = item.value("bold", false);
        w.sup = item.value("sup", false);
        w.sub = item.value("sub", false);
        if (w.sup && w.sub) {
            w.sub = false;
        }
        if (!w.text.empty()) {
            out.words.push_back(std::move(w));
        }
    }
    return out;
}

bool save_page_embedded_text(const std::filesystem::path& path, const OcrPageEmbeddedText& embedded,
                             std::string& error_out) {
    try {
        std::error_code ec;
        if (!path.parent_path().empty()) {
            std::filesystem::create_directories(path.parent_path(), ec);
        }
        const std::string payload = to_json(embedded).dump();
        atomic_file::write_atomic(path, payload);
        return true;
    } catch (const std::exception& e) {
        error_out = e.what();
        return false;
    }
}

bool load_page_embedded_text(const std::filesystem::path& path, OcrPageEmbeddedText& out,
                             std::string& error_out) {
    try {
        const std::string bytes = atomic_file::read_file(path);
        const json parsed = json::parse(bytes);
        out = embedded_text_from_json(parsed);
        return true;
    } catch (const std::exception& e) {
        error_out = e.what();
        return false;
    }
}

SplitEmbeddedTextResult split_embedded_text(const OcrPageEmbeddedText& src,
                                            const OcrPageTransform& transform,
                                            std::string_view axis, double ratio) {
    SplitEmbeddedTextResult res;
    const double r = std::clamp(ratio, 0.15, 0.85);
    const bool horizontal = (axis == "horizontal");

    for (const auto& word : src.words) {
        NormalizedRect box{};
        double cx = 0.0;
        double cy = 0.0;
        if (!transform_word_box(word, transform, box, cx, cy)) {
            continue;
        }
        OcrEmbeddedWord mapped = word;
        if (!horizontal) {
            if (cx < r) {
                const double x0 = std::clamp(box.x / r, 0.0, 1.0);
                const double x1 = std::clamp((box.x + box.w) / r, x0, 1.0);
                mapped.x = x0;
                mapped.y = box.y;
                mapped.w = std::max(0.001, x1 - x0);
                mapped.h = box.h;
                res.first.words.push_back(std::move(mapped));
            } else {
                const double denom = 1.0 - r;
                const double x0 = std::clamp((box.x - r) / denom, 0.0, 1.0);
                const double x1 = std::clamp((box.x + box.w - r) / denom, x0, 1.0);
                mapped.x = x0;
                mapped.y = box.y;
                mapped.w = std::max(0.001, x1 - x0);
                mapped.h = box.h;
                res.second.words.push_back(std::move(mapped));
            }
        } else {
            if (cy < r) {
                const double y0 = std::clamp(box.y / r, 0.0, 1.0);
                const double y1 = std::clamp((box.y + box.h) / r, y0, 1.0);
                mapped.x = box.x;
                mapped.y = y0;
                mapped.w = box.w;
                mapped.h = std::max(0.001, y1 - y0);
                res.first.words.push_back(std::move(mapped));
            } else {
                const double denom = 1.0 - r;
                const double y0 = std::clamp((box.y - r) / denom, 0.0, 1.0);
                const double y1 = std::clamp((box.y + box.h - r) / denom, y0, 1.0);
                mapped.x = box.x;
                mapped.y = y0;
                mapped.w = box.w;
                mapped.h = std::max(0.001, y1 - y0);
                res.second.words.push_back(std::move(mapped));
            }
        }
    }
    return res;
}

ExtractedEmbeddedArea extract_embedded_text_and_styles_for_rect(
    const OcrPageEmbeddedText& src, const OcrPageTransform& transform, const NormalizedRect& rect,
    const std::vector<NormalizedRect>& ignored_masks) {
    ExtractedEmbeddedArea result;
    struct Hit {
        int block = 0;
        int para = 0;
        int line = 0;
        double y = 0.0;
        double x = 0.0;
        std::size_t orig_idx = 0;
        std::string text;
        bool space_after = true;
        bool italic = false;
        bool bold = false;
        bool sup = false;
        bool sub = false;
    };
    auto utf16_len = [](std::string_view s) {
        int n = 0;
        std::size_t i = 0;
        while (i < s.size()) {
            const unsigned char c = static_cast<unsigned char>(s[i]);
            if (c < 0x80u) {
                ++n;
                ++i;
            } else if ((c & 0xE0u) == 0xC0u) {
                ++n;
                i += 2;
            } else if ((c & 0xF0u) == 0xE0u) {
                ++n;
                i += 3;
            } else if ((c & 0xF8u) == 0xF0u) {
                n += 2;
                i += 4;
            } else {
                ++n;
                ++i;
            }
        }
        return n;
    };

    std::vector<Hit> hits;
    for (std::size_t idx = 0; idx < src.words.size(); ++idx) {
        const auto& w = src.words[idx];
        NormalizedRect box{};
        double cx = 0.0;
        double cy = 0.0;
        if (!transform_word_box(w, transform, box, cx, cy)) {
            continue;
        }
        if (!point_in_rect(cx, cy, rect)) {
            continue;
        }
        bool masked = false;
        for (const auto& mask : ignored_masks) {
            if (point_in_rect(cx, cy, mask)) {
                masked = true;
                break;
            }
        }
        if (masked) {
            continue;
        }
        hits.push_back(Hit{w.block, w.para, w.line, cy, cx, idx, w.text, w.space_after, w.italic,
                           w.bold, w.sup, w.sub});
    }
    if (hits.empty()) {
        return result;
    }

    const int rot = ((transform.rotation_cw % 360) + 360) % 360;
    if (rot == 0) {
        std::stable_sort(hits.begin(), hits.end(), [](const Hit& a, const Hit& b) {
            return std::tie(a.block, a.para, a.line, a.orig_idx) <
                   std::tie(b.block, b.para, b.line, b.orig_idx);
        });
    } else {
        std::stable_sort(hits.begin(), hits.end(), [](const Hit& a, const Hit& b) {
            const int ay = static_cast<int>(std::floor(a.y * 80.0));
            const int by = static_cast<int>(std::floor(b.y * 80.0));
            if (ay != by) {
                return ay < by;
            }
            return a.x < b.x;
        });
    }

    std::string& out = result.text;
    int u16 = 0;
    int prev_block = hits[0].block;
    int prev_para = hits[0].para;
    int prev_line = hits[0].line;
    bool need_space = false;
    bool prev_italic = false;
    bool prev_bold = false;

    for (std::size_t i = 0; i < hits.size(); ++i) {
        const auto& h = hits[i];
        bool added_space = false;
        int space_start = u16;
        if (i > 0) {
            if (h.block != prev_block || h.para != prev_para) {
                if (!out.empty() && out.back() != '\n') {
                    out.push_back('\n');
                    ++u16;
                }
                need_space = false;
                prev_italic = false;
                prev_bold = false;
            } else if (h.line != prev_line) {
                const bool has_ascii_hyphen =
                    out.size() >= 2 && out.back() == '-' &&
                    (static_cast<unsigned char>(out[out.size() - 2]) >= 0x80u ||
                     std::isalpha(static_cast<unsigned char>(out[out.size() - 2])) != 0);
                const bool has_soft_hyphen =
                    out.size() >= 3 && static_cast<unsigned char>(out[out.size() - 2]) == 0xC2u &&
                    static_cast<unsigned char>(out[out.size() - 1]) == 0xADu;
                const bool next_lower_or_utf8 =
                    !h.text.empty() && (static_cast<unsigned char>(h.text[0]) >= 0x80u ||
                                        std::islower(static_cast<unsigned char>(h.text[0])) != 0);
                if ((has_ascii_hyphen || has_soft_hyphen) && next_lower_or_utf8) {
                    const std::size_t strip = has_soft_hyphen ? 2u : 1u;
                    out.erase(out.size() - strip);
                    u16 = std::max(0, u16 - 1);
                    for (auto& sp : result.styles) {
                        if (sp.end > u16)
                            sp.end = u16;
                    }
                } else if (!out.empty() && out.back() != '\n' && out.back() != ' ') {
                    space_start = u16;
                    out.push_back(' ');
                    ++u16;
                    added_space = true;
                }
                need_space = false;
            } else if (need_space && !out.empty() && out.back() != ' ' && out.back() != '\n') {
                space_start = u16;
                out.push_back(' ');
                ++u16;
                added_space = true;
            }
        }
        if (added_space) {
            if (prev_italic && h.italic) {
                result.styles.push_back({space_start, space_start + 1, "italic"});
            }
            if (prev_bold && h.bold) {
                result.styles.push_back({space_start, space_start + 1, "bold"});
            }
        }
        const int word_start = u16;
        out += h.text;
        u16 += utf16_len(h.text);
        const int word_end = u16;
        if (word_end > word_start) {
            if (h.italic)
                result.styles.push_back({word_start, word_end, "italic"});
            if (h.bold)
                result.styles.push_back({word_start, word_end, "bold"});
            if (h.sup)
                result.styles.push_back({word_start, word_end, "sup"});
            else if (h.sub)
                result.styles.push_back({word_start, word_end, "sub"});
        }
        need_space = h.space_after;
        prev_block = h.block;
        prev_para = h.para;
        prev_line = h.line;
        prev_italic = h.italic;
        prev_bold = h.bold;
    }

    while (!out.empty() && (out.back() == ' ' || out.back() == '\n' || out.back() == '\r')) {
        out.pop_back();
        --u16;
    }
    normalize_inline_styles(result.styles, std::max(0, u16));
    return result;
}

std::string extract_embedded_text_for_rect(const OcrPageEmbeddedText& src,
                                           const OcrPageTransform& transform,
                                           const NormalizedRect& rect,
                                           const std::vector<NormalizedRect>& ignored_masks) {
    return extract_embedded_text_and_styles_for_rect(src, transform, rect, ignored_masks).text;
}

}  // namespace mfbe::ocr_project
