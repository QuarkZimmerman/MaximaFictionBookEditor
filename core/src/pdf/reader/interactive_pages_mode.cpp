// Feature 025 (schema v2 page-backed Manual OCR):
// - `--inspect-pdf`: fast page count + metadata inspection without rasterization
// - `--import-ocr-pages`: PDF -> lossless PNGs (`pages/<uuid>.png`) + embedded text sidecars
// - `--interactive-pages`: persistent NDJSON worker operating directly on page PNGs & sidecars.
#include "pdf/reader/interactive_pages_mode.hpp"

#include "pdf/reader/interactive_ocr.hpp"
#include "pdf/reader/scan_preprocess.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/image_probe.hpp>
#include <mfbe/images.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/utf8_paths.hpp>

#include <Catalog.h>
#include <PDFDoc.h>
#include <TextOutputDev.h>
#include <XRef.h>
#include <allheaders.h>

#ifndef _WIN32
#include <unistd.h>
#endif
#ifdef __GLIBC__
#include <malloc.h>
#endif

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <iostream>
#include <string>
#include <vector>

namespace mfbe::pdf_reader {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

constexpr std::uint64_t kMaxImportImageBytes = 256ull * 1024 * 1024;  // 256 MiB per input image
constexpr int kMaxImportTiffPages = 2000;

void trim_heap_pages() {
#ifdef __GLIBC__
    malloc_trim(0);
#endif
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

ocr_project::OcrPageTransform parse_transform(const json& req) {
    ocr_project::OcrPageTransform tr;
    if (req.contains("transform") && req["transform"].is_object()) {
        const auto& jtr = req["transform"];
        tr.rotation_cw = jtr.value("rotationCw", 0);
        tr.skew_deg = std::clamp(jtr.value("skewDeg", 0.0), -15.0, 15.0);
        if (jtr.contains("crop") && jtr["crop"].is_object()) {
            const auto& jc = jtr["crop"];
            tr.crop.left = std::clamp(jc.value("left", 0.0), 0.0, 0.8);
            tr.crop.top = std::clamp(jc.value("top", 0.0), 0.0, 0.8);
            tr.crop.right = std::clamp(jc.value("right", 0.0), 0.0, 0.8);
            tr.crop.bottom = std::clamp(jc.value("bottom", 0.0), 0.0, 0.8);
        }
    }
    return tr;
}

ocr_project::OcrScanCleanup parse_cleanup(const json& req) {
    ocr_project::OcrScanCleanup cl;
    if (req.contains("cleanup") && req["cleanup"].is_object()) {
        const auto& jcl = req["cleanup"];
        cl.background_norm = jcl.value("backgroundNorm", false);
        cl.despeckle = jcl.value("despeckle", false);
        cl.brightness = std::clamp(jcl.value("brightness", 0), -50, 50);
        cl.contrast = std::clamp(jcl.value("contrast", 0), -50, 50);
        cl.invert = jcl.value("invert", false);
        cl.adaptive_binarize = jcl.value("adaptiveBinarize", false);
        cl.binarize_threshold = std::clamp(jcl.value("binarizeThreshold", 0), -50, 50);
        cl.stroke_weight = std::clamp(jcl.value("strokeWeight", 0), -2, 2);
    }
    return cl;
}

ocr_project::NormalizedRect parse_rect(const json& j) {
    ocr_project::NormalizedRect r;
    if (j.is_object()) {
        r.x = std::clamp(j.value("x", 0.0), 0.0, 0.995);
        r.y = std::clamp(j.value("y", 0.0), 0.0, 0.995);
        r.w = std::clamp(j.value("w", 0.0), 0.005, 1.0 - r.x);
        r.h = std::clamp(j.value("h", 0.0), 0.005, 1.0 - r.y);
    }
    return r;
}

std::vector<ocr_project::NormalizedRect> parse_masks(const json& req) {
    std::vector<ocr_project::NormalizedRect> out;
    if (req.contains("ignoredMasks") && req["ignoredMasks"].is_array()) {
        for (const auto& item : req["ignoredMasks"]) {
            if (item.is_object()) {
                out.push_back(parse_rect(item));
            }
        }
    }
    return out;
}

fs::path resolve_scratch_rel(const fs::path& scratch_dir, const std::string& rel_file) {
    if (rel_file.empty()) {
        return {};
    }
    const fs::path rel = platform::path_from_utf8(rel_file);
    if (rel.is_absolute()) {
        return {};
    }
    for (const auto& part : rel) {
        if (part == "..") {
            return {};
        }
    }
    return scratch_dir / rel;
}

json extract_pdf_metadata(PDFDoc& doc) {
    auto info_entry = [&](const char* key) -> std::string {
        if (auto value = doc.getDocInfoStringEntry(key)) {
            std::string t = text_string(value->toStr());
            while (!t.empty() && t.back() == '\0') {
                t.pop_back();
            }
            return t;
        }
        return {};
    };
    std::string lang;
    if (XRef* xref = doc.getXRef()) {
        Object cat = xref->getCatalog();
        if (cat.isDict()) {
            Object lang_obj = cat.dictLookup("Lang");
            if (lang_obj.isString()) {
                lang = text_string(lang_obj.getString());
                while (!lang.empty() && lang.back() == '\0') {
                    lang.pop_back();
                }
            }
        }
    }
    return json{{"title", info_entry("Title")},
                {"author", info_entry("Author")},
                {"subject", info_entry("Subject")},
                {"keywords", info_entry("Keywords")},
                {"lang", lang}};
}

void emit_error(const json& id, const std::string& code, const std::string& message) {
    emit(dumped(json{{"id", id}, {"ok", false}, {"error", code}, {"message", message}}));
}

PixPtr bitmap_to_pix(const images::Bitmap& bmp, int dpi) {
    if (bmp.width <= 0 || bmp.height <= 0 || bmp.rgba.size() < bmp.pixel_count() * 4) {
        return nullptr;
    }
    const int w = bmp.width;
    const int h = bmp.height;
    const std::size_t pixels = bmp.pixel_count();

    bool is_gray = true;
    for (std::size_t i = 0; i < pixels; ++i) {
        const std::uint8_t* p = &bmp.rgba[i * 4];
        std::uint8_t r = p[0], g = p[1], b = p[2];
        const std::uint8_t a = p[3];
        if (a < 255) {
            r = static_cast<std::uint8_t>((r * a + 255 * (255 - a) + 127) / 255);
            g = static_cast<std::uint8_t>((g * a + 255 * (255 - a) + 127) / 255);
            b = static_cast<std::uint8_t>((b * a + 255 * (255 - a) + 127) / 255);
        }
        if (r != g || g != b) {
            is_gray = false;
            break;
        }
    }

    const int eff_dpi = (dpi >= 50 && dpi <= 2400) ? dpi : 300;
    if (is_gray) {
        PixPtr pix(pixCreate(w, h, 8));
        if (!pix) {
            return nullptr;
        }
        pixSetXRes(pix.get(), eff_dpi);
        pixSetYRes(pix.get(), eff_dpi);
        l_uint32* dst = pixGetData(pix.get());
        const int wpl = pixGetWpl(pix.get());
        for (int y = 0; y < h; ++y) {
            l_uint32* row = dst + static_cast<std::size_t>(y) * wpl;
            for (int x = 0; x < w; ++x) {
                const std::uint8_t* p =
                    &bmp.rgba[(static_cast<std::size_t>(y) * static_cast<std::size_t>(w) + x) * 4];
                const std::uint8_t a = p[3];
                const std::uint8_t g =
                    a == 255 ? p[0]
                             : static_cast<std::uint8_t>((p[0] * a + 255 * (255 - a) + 127) / 255);
                SET_DATA_BYTE(row, x, g);
            }
        }
        return pix;
    }

    PixPtr pix(pixCreate(w, h, 32));
    if (!pix) {
        return nullptr;
    }
    pixSetSpp(pix.get(), 3);
    pixSetXRes(pix.get(), eff_dpi);
    pixSetYRes(pix.get(), eff_dpi);
    l_uint32* dst = pixGetData(pix.get());
    const int wpl = pixGetWpl(pix.get());
    for (int y = 0; y < h; ++y) {
        l_uint32* row = dst + static_cast<std::size_t>(y) * wpl;
        for (int x = 0; x < w; ++x) {
            const std::uint8_t* p =
                &bmp.rgba[(static_cast<std::size_t>(y) * static_cast<std::size_t>(w) + x) * 4];
            std::uint8_t r = p[0], g = p[1], b = p[2];
            const std::uint8_t a = p[3];
            if (a < 255) {
                r = static_cast<std::uint8_t>((r * a + 255 * (255 - a) + 127) / 255);
                g = static_cast<std::uint8_t>((g * a + 255 * (255 - a) + 127) / 255);
                b = static_cast<std::uint8_t>((b * a + 255 * (255 - a) + 127) / 255);
            }
            l_uint32 px = 0;
            composeRGBPixel(r, g, b, &px);
            row[x] = px;
        }
    }
    return pix;
}

bool pix_to_opaque_bitmap(Pix* pix, images::Bitmap& bitmap) {
    if (pix == nullptr) {
        return false;
    }
    const int w = pixGetWidth(pix);
    const int h = pixGetHeight(pix);
    const int d = pixGetDepth(pix);
    if (w <= 0 || h <= 0) {
        return false;
    }
    bitmap.width = w;
    bitmap.height = h;
    bitmap.has_alpha = false;
    bitmap.rgba.resize(static_cast<std::size_t>(w) * static_cast<std::size_t>(h) * 4);

    if (d == 8 && pixGetColormap(pix) == nullptr) {
        const l_uint32* data = pixGetData(pix);
        const int wpl = pixGetWpl(pix);
        for (int y = 0; y < h; ++y) {
            const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
            for (int x = 0; x < w; ++x) {
                const auto v = static_cast<std::uint8_t>(GET_DATA_BYTE(row, x));
                std::uint8_t* px =
                    &bitmap
                         .rgba[(static_cast<std::size_t>(y) * static_cast<std::size_t>(w) + x) * 4];
                px[0] = v;
                px[1] = v;
                px[2] = v;
                px[3] = 255;
            }
        }
        return true;
    }

    PixPtr rgb(d == 32 ? pixClone(pix) : pixConvertTo32(pix));
    if (!rgb) {
        return false;
    }
    const l_uint32* data = pixGetData(rgb.get());
    const int wpl = pixGetWpl(rgb.get());
    for (int y = 0; y < h; ++y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        for (int x = 0; x < w; ++x) {
            l_int32 r = 0, g = 0, b = 0;
            extractRGBValues(row[x], &r, &g, &b);
            std::uint8_t* px =
                &bitmap.rgba[(static_cast<std::size_t>(y) * static_cast<std::size_t>(w) + x) * 4];
            px[0] = static_cast<std::uint8_t>(r);
            px[1] = static_cast<std::uint8_t>(g);
            px[2] = static_cast<std::uint8_t>(b);
            px[3] = 255;
        }
    }
    return true;
}

bool write_pix_lossless_png(Pix* pix, int dpi, const fs::path& dst, int& width_out, int& height_out,
                            std::string& error_out) {
    images::Bitmap bmp;
    if (!pix_to_opaque_bitmap(pix, bmp)) {
        error_out = "failed to convert Pix to bitmap";
        return false;
    }
    width_out = bmp.width;
    height_out = bmp.height;
    try {
        const std::string png_bytes = images::encode_ocr_page_png(bmp, dpi);
        std::error_code ec;
        if (!dst.parent_path().empty()) {
            fs::create_directories(dst.parent_path(), ec);
        }
        atomic_file::write_atomic(dst, png_bytes);
        return true;
    } catch (const std::exception& e) {
        error_out = e.what();
        return false;
    }
}

PixPtr load_page_pix(const fs::path& png_path, int& dpi_out, std::string& error_out) {
    dpi_out = 300;
    std::string bytes;
    try {
        bytes = atomic_file::read_file(png_path);
    } catch (const std::exception& e) {
        error_out = e.what();
        return nullptr;
    }
    try {
        auto pages = images::decode_all_pages(bytes, 1);
        if (pages.empty()) {
            error_out = "decoded image has no pages";
            return nullptr;
        }
        dpi_out = pages[0].dpi > 0 ? pages[0].dpi : 300;
        PixPtr pix = bitmap_to_pix(pages[0].bitmap, dpi_out);
        if (!pix) {
            error_out = "failed converting decoded image to Pix";
        }
        return pix;
    } catch (const std::exception& e) {
        error_out = e.what();
        return nullptr;
    }
}

PixPtr ensure_gray_pix(Pix* pix) {
    if (pix == nullptr) {
        return nullptr;
    }
    if (pixGetDepth(pix) == 8 && pixGetColormap(pix) == nullptr) {
        return PixPtr(pixClone(pix));
    }
    PixPtr gray(pixConvertTo8(pix, 0));
    if (gray) {
        pixSetXRes(gray.get(), pixGetXRes(pix));
        pixSetYRes(gray.get(), pixGetYRes(pix));
    }
    return gray;
}

PixPtr scale_pix_if_larger(Pix* pix, int max_dim, int* effective_dpi = nullptr) {
    if (pix == nullptr) {
        return nullptr;
    }
    const int w = pixGetWidth(pix);
    const int h = pixGetHeight(pix);
    const int cur_max = std::max(w, h);
    if (max_dim <= 0 || cur_max <= max_dim) {
        return PixPtr(pixClone(pix));
    }
    const double scale = static_cast<double>(max_dim) / static_cast<double>(cur_max);
    PixPtr scaled(pixScale(pix, static_cast<l_float32>(scale), static_cast<l_float32>(scale)));
    if (!scaled) {
        return nullptr;
    }
    const int orig_dpi = pixGetXRes(pix) > 0 ? pixGetXRes(pix) : 300;
    const int new_dpi = std::max(18, static_cast<int>(std::lround(orig_dpi * scale)));
    pixSetXRes(scaled.get(), new_dpi);
    pixSetYRes(scaled.get(), new_dpi);
    if (effective_dpi != nullptr) {
        *effective_dpi = new_dpi;
    }
    return scaled;
}

PixPtr load_and_prepare_page(const fs::path& png_path,
                             const ocr_project::OcrPageTransform& transform,
                             const ocr_project::OcrScanCleanup& cleanup, bool apply_cleanup,
                             bool grayscale, int max_dim, int requested_dpi, int& effective_dpi_out,
                             std::string& error_out) {
    int file_dpi = 300;
    PixPtr raw = load_page_pix(png_path, file_dpi, error_out);
    if (!raw) {
        return nullptr;
    }
    int base_dpi = requested_dpi > 0 ? requested_dpi : file_dpi;
    if (base_dpi <= 0) {
        base_dpi = 300;
    }
    pixSetXRes(raw.get(), base_dpi);
    pixSetYRes(raw.get(), base_dpi);
    effective_dpi_out = base_dpi;

    if (grayscale) {
        raw = ensure_gray_pix(raw.get());
        if (!raw) {
            error_out = "failed converting page to grayscale";
            return nullptr;
        }
    }

    ocr_project::OcrPageSplit no_split;
    PixPtr transformed = apply_geometric_transforms(raw.get(), no_split, transform);
    if (!transformed) {
        error_out = "failed applying page transforms";
        return nullptr;
    }
    if (max_dim > 0) {
        transformed = scale_pix_if_larger(transformed.get(), max_dim, &effective_dpi_out);
        if (!transformed) {
            error_out = "failed scaling page";
            return nullptr;
        }
    }
    if (apply_cleanup) {
        PixPtr cleaned = apply_scan_cleanup(transformed.get(), cleanup);
        if (cleaned) {
            transformed = std::move(cleaned);
        }
    }
    return transformed;
}

int choose_import_dpi(PDFDoc& doc, int page_num, int requested_dpi) {
    constexpr int kImportDefaultDpi = 300;
    constexpr int kImportMinDpi = 72;
    constexpr int kImportMaxDpi = 600;
    constexpr int kImportMaxDimPx = 10000;
    constexpr long long kImportMaxPixels = 48'000'000;

    int chosen = (requested_dpi >= 100 && requested_dpi <= 600) ? requested_dpi : kImportDefaultDpi;
    if (requested_dpi == 0) {
        // "Current" mode: inspect dominant embedded image DPI when present; default 300 for vector.
        const double pw = doc.getPageCropWidth(page_num);
        const double ph = doc.getPageCropHeight(page_num);
        const double area = pw * ph;
        if (area > 1.0) {
            const json pics = record_pictures(doc, page_num);
            if (pics.is_array()) {
                for (const auto& pic : pics) {
                    if (!pic.is_object() || !pic.contains("box") || !pic["box"].is_array() ||
                        pic["box"].size() != 4) {
                        continue;
                    }
                    const double bw = pic["box"][2].get<double>();
                    const double bh = pic["box"][3].get<double>();
                    if (bw * bh > area * 0.5 && bw > 1.0 && bh > 1.0) {
                        const int img_w = pic.value("w", 0);
                        const int img_h = pic.value("h", 0);
                        if (img_w > 0 && img_h > 0) {
                            const double dpi_x = static_cast<double>(img_w) * 72.0 / bw;
                            const double dpi_y = static_cast<double>(img_h) * 72.0 / bh;
                            const int native_dpi =
                                static_cast<int>(std::lround(std::max(dpi_x, dpi_y)));
                            chosen = std::clamp(native_dpi, kImportMinDpi, kImportMaxDpi);
                            break;
                        }
                    }
                }
            }
        }
    }

    const double w_in = doc.getPageCropWidth(page_num) / 72.0;
    const double h_in = doc.getPageCropHeight(page_num) / 72.0;
    if (w_in > 0.1 && h_in > 0.1) {
        const double max_in = std::max(w_in, h_in);
        const int dim_cap = static_cast<int>(std::floor(kImportMaxDimPx / max_in));
        const int px_cap = static_cast<int>(
            std::floor(std::sqrt(static_cast<double>(kImportMaxPixels) / (w_in * h_in))));
        const int cap = std::max(18, std::min({kImportMaxDpi, dim_cap, px_cap}));
        chosen = std::clamp(chosen, 18, cap);
    }
    return chosen;
}

bool extract_pdf_page_embedded_text(PDFDoc& doc, int page_num,
                                    ocr_project::OcrPageEmbeddedText& out) {
    out.words.clear();
    const double pw = doc.getPageCropWidth(page_num);
    const double ph = doc.getPageCropHeight(page_num);
    if (pw <= 1.0 || ph <= 1.0) {
        return false;
    }

    TextOutputDev device(nullptr, false, 0, false, false);
    doc.displayPage(&device, page_num, 72, 72, 0, true, false, false);
    std::unique_ptr<TextPage> text_page = device.takeText();
    if (!text_page) {
        return false;
    }

    struct RawWord {
        double x = 0.0;
        double y = 0.0;
        double w = 0.0;
        double h = 0.0;
        double cy = 0.0;
        double cx = 0.0;
        double font_size = 11.0;
        double baseline = 0.0;
        std::string text;
        bool space_after = true;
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
    std::vector<RawWord> raw_words;
    json words_json = json::array();

    TextWordList list(text_page.get(), false);
    for (const TextWord* word : list.getWords()) {
        if (word == nullptr || word->getLength() == 0) {
            continue;
        }
        const std::string t = trim_ws(*word->getText());
        if (t.empty()) {
            continue;
        }
        words_json.push_back({{"t", t}});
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
        const double nx0 = std::clamp(x0 / pw, 0.0, 1.0);
        const double ny0 = std::clamp(y0 / ph, 0.0, 1.0);
        const double nx1 = std::clamp(x1 / pw, nx0, 1.0);
        const double ny1 = std::clamp(y1 / ph, ny0, 1.0);
        raw_words.push_back(RawWord{
            nx0,
            ny0,
            std::max(0.001, nx1 - nx0),
            std::max(0.001, ny1 - ny0),
            0.5 * (ny0 + ny1),
            0.5 * (nx0 + nx1),
            fsize,
            base_y,
            t,
            word->hasSpaceAfter() != 0,
            w_italic,
            w_bold,
            false,
            false,
        });
    }

    if (raw_words.empty()) {
        return false;
    }
    const Readability r = readability(words_json);
    const bool readable =
        r.tokens > 0 && (r.tokens < kGarbledPageTokens || r.plain >= kGarbledShare * r.tokens);
    if (!readable) {
        return false;
    }

    // Group words into visual lines and paragraphs using median glyph height so embedded text
    // extraction reproduces crisp unwrapped paragraphs even after physical page splitting.
    std::vector<double> heights;
    heights.reserve(raw_words.size());
    for (const auto& w : raw_words) {
        heights.push_back(w.h);
    }
    std::nth_element(heights.begin(), heights.begin() + heights.size() / 2, heights.end());
    const double med_h = std::max(0.006, heights[heights.size() / 2]);

    std::stable_sort(raw_words.begin(), raw_words.end(), [&](const RawWord& a, const RawWord& b) {
        if (std::fabs(a.cy - b.cy) > med_h * 0.55) {
            return a.cy < b.cy;
        }
        return a.cx < b.cx;
    });

    int cur_para = 0;
    int cur_line = 0;
    double cur_line_y = raw_words[0].cy;
    out.words.reserve(raw_words.size());

    // Assign visual line numbers first so per-line superscript/subscript detection can compare
    // against each line's median font size and baseline.
    std::vector<int> word_lines(raw_words.size(), 0);
    std::vector<int> word_paras(raw_words.size(), 0);
    for (std::size_t i = 0; i < raw_words.size(); ++i) {
        const auto& rw = raw_words[i];
        if (i > 0) {
            const double dy = rw.cy - cur_line_y;
            if (std::fabs(dy) > med_h * 0.65) {
                ++cur_line;
                if (dy > med_h * 1.75) {
                    ++cur_para;
                }
                cur_line_y = rw.cy;
            }
        }
        word_lines[i] = cur_line;
        word_paras[i] = cur_para;
    }

    // Detect Poppler superscript / subscript within each visual line.
    std::size_t line_start = 0;
    while (line_start < raw_words.size()) {
        std::size_t line_end = line_start + 1;
        while (line_end < raw_words.size() && word_lines[line_end] == word_lines[line_start]) {
            ++line_end;
        }
        if (line_end - line_start >= 2) {
            std::vector<double> sizes;
            std::vector<double> bases;
            for (std::size_t k = line_start; k < line_end; ++k) {
                sizes.push_back(raw_words[k].font_size);
                bases.push_back(raw_words[k].baseline);
            }
            std::sort(sizes.begin(), sizes.end());
            std::sort(bases.begin(), bases.end());
            const double line_size = sizes[sizes.size() / 2];
            const double line_base = bases[bases.size() / 2];
            for (std::size_t k = line_start; k < line_end; ++k) {
                auto& rw = raw_words[k];
                if (rw.font_size < line_size * 0.85) {
                    const double shift = line_base - rw.baseline;
                    if (shift > rw.font_size * 0.25) {
                        rw.sup = true;
                    } else if (shift < -rw.font_size * 0.15) {
                        rw.sub = true;
                    }
                }
            }
        }
        line_start = line_end;
    }

    for (std::size_t i = 0; i < raw_words.size(); ++i) {
        const auto& rw = raw_words[i];
        ocr_project::OcrEmbeddedWord ew;
        ew.x = rw.x;
        ew.y = rw.y;
        ew.w = rw.w;
        ew.h = rw.h;
        ew.block = 0;
        ew.para = word_paras[i];
        ew.line = word_lines[i];
        ew.text = rw.text;
        ew.space_after = rw.space_after;
        ew.italic = rw.italic;
        ew.bold = rw.bold;
        ew.sup = rw.sup;
        ew.sub = rw.sub;
        out.words.push_back(std::move(ew));
    }
    return !out.words.empty();
}

}  // namespace

int run_inspect_pdf_mode(PDFDoc& doc) {
    const int page_count = doc.getNumPages();
    if (page_count <= 0) {
        emit(R"({"event":"failed","reason":"damaged"})");
        return 1;
    }
    emit(dumped(json{
        {"event", "inspected"},
        {"pages", page_count},
        {"metadata", extract_pdf_metadata(doc)},
    }));
    return 0;
}

int run_import_ocr_pages_mode(PDFDoc& doc, const Options& options, int requested_dpi) {
    const int page_count = doc.getNumPages();
    if (page_count <= 0) {
        emit(R"({"event":"failed","reason":"damaged"})");
        return 1;
    }

    std::error_code ec;
    const fs::path pages_dir = options.out / "pages";
    fs::create_directories(pages_dir, ec);

    emit(dumped(json{
        {"event", "opened"},
        {"pages", page_count},
        {"metadata", extract_pdf_metadata(doc)},
    }));

    for (int n = 1; n <= page_count; ++n) {
#ifndef _WIN32
        if (getppid() == 1) {
            return 1;
        }
#endif
        const int page_dpi = choose_import_dpi(doc, n, requested_dpi);
        PixPtr rgb = OcrRuntime::render_page_rgb(doc, n, page_dpi);
        if (!rgb) {
            emit(R"({"event":"failed","reason":"renderFailed"})");
            return 1;
        }
        const std::string uuid = ocr_project::generate_page_uuid();
        const std::string image_entry = "pages/" + uuid + ".png";
        const fs::path png_path = options.out / platform::path_from_utf8(image_entry);

        int width = 0;
        int height = 0;
        std::string err;
        if (!write_pix_lossless_png(rgb.get(), page_dpi, png_path, width, height, err)) {
            emit(dumped(json{{"event", "failed"}, {"reason", "encodeFailed"}, {"detail", err}}));
            return 1;
        }
        rgb.reset();

        std::string text_entry;
        bool has_embedded_text = false;
        ocr_project::OcrPageEmbeddedText embedded;
        if (extract_pdf_page_embedded_text(doc, n, embedded)) {
            text_entry = "pages/" + uuid + ".text.json";
            const fs::path txt_path = options.out / platform::path_from_utf8(text_entry);
            std::string txt_err;
            if (ocr_project::save_page_embedded_text(txt_path, embedded, txt_err)) {
                has_embedded_text = true;
            } else {
                text_entry.clear();
            }
        }

        emit(dumped(json{
            {"event", "page"},
            {"n", n},
            {"total", page_count},
            {"id", uuid},
            {"imageEntry", image_entry},
            {"textEntry", text_entry},
            {"width", width},
            {"height", height},
            {"dpi", page_dpi},
            {"hasEmbeddedText", has_embedded_text},
        }));
        trim_heap_pages();
    }

    emit(dumped(json{{"event", "done"}, {"pages", page_count}}));
    return 0;
}

int run_interactive_pages_mode(const Options& options, const OcrOptions& ocr_opts) {
    std::error_code ec;
    fs::create_directories(options.out / "pages", ec);

    emit(dumped(json{{"event", "ready"}}));

    InteractiveOcrEngine engine(ocr_opts, options.out);
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) {
            continue;
        }
        const json req = json::parse(line, nullptr, false);
        if (!req.is_object()) {
            emit_error(0, "invalidRequest", "Malformed JSON request");
            continue;
        }
        const json id = req.contains("id") ? req["id"] : json(0);
        const std::string op = req.value("op", std::string{});

        if (op == "quit") {
            emit(dumped(json{{"id", id}, {"ok", true}}));
            return 0;
        }

        if (op == "set-ocr-config") {
            OcrOptions next = ocr_opts;
            next.enabled = true;
            next.auto_detect = req.value("autoDetect", true);
            next.languages.clear();
            if (req.contains("languages") && req["languages"].is_array()) {
                for (const auto& l : req["languages"]) {
                    if (l.is_string()) {
                        next.languages.push_back(l.get<std::string>());
                    }
                }
            }
            if (req.contains("ocrDirs") && req["ocrDirs"].is_array()) {
                next.ocr_dirs.clear();
                for (const auto& d : req["ocrDirs"]) {
                    if (d.is_string() && !d.get<std::string>().empty()) {
                        next.ocr_dirs.push_back(platform::path_from_utf8(d.get<std::string>()));
                    }
                }
            }
            engine.reconfigure(std::move(next));
            emit(dumped(json{{"id", id}, {"ok", true}}));
            continue;
        }

        if (op == "import-image") {
            fs::path src_path;
            const std::string temp_file = req.value("tempFile", std::string{});
            const std::string source_path_str = req.value("sourcePath", std::string{});
            if (!temp_file.empty()) {
                src_path = resolve_scratch_rel(options.out, temp_file);
                if (src_path.empty()) {
                    emit_error(id, "invalidPath", "tempFile must be relative inside scratch dir");
                    continue;
                }
            } else if (!source_path_str.empty()) {
                src_path = platform::path_from_utf8(source_path_str);
            } else {
                emit_error(id, "invalidParams", "sourcePath or tempFile is required");
                continue;
            }

            std::error_code sz_ec;
            if (!fs::is_regular_file(src_path, sz_ec)) {
                emit_error(id, "ioError", "Image file does not exist");
                continue;
            }
            const auto sz = fs::file_size(src_path, sz_ec);
            if (sz_ec || sz == 0 || static_cast<std::uint64_t>(sz) > kMaxImportImageBytes) {
                emit_error(id, "ioError", "Image file is empty or exceeds 256 MiB limit");
                continue;
            }

            std::string raw_bytes;
            try {
                raw_bytes = atomic_file::read_file(src_path);
            } catch (const std::exception& e) {
                emit_error(id, "ioError", e.what());
                continue;
            }

            const images::Probe probed = images::probe(raw_bytes);
            if (probed.contentType == "image/gif") {
                emit_error(id, "unsupportedFormat",
                           "GIF images are not supported in Manual OCR projects");
                continue;
            }
            if (probed.contentType != "image/png" && probed.contentType != "image/jpeg" &&
                probed.contentType != "image/tiff" && probed.contentType != "image/webp" &&
                probed.contentType != "image/bmp") {
                emit_error(id, "unsupportedFormat",
                           "Unsupported image format (use PNG, JPEG, TIFF, WebP, or BMP)");
                continue;
            }

            std::vector<images::DecodedPageBitmap> decoded;
            try {
                decoded = images::decode_all_pages(raw_bytes, kMaxImportTiffPages);
            } catch (const std::exception& e) {
                emit_error(id, "decodeFailed", e.what());
                continue;
            }
            if (decoded.empty()) {
                emit_error(id, "decodeFailed", "Image contained no decodable pages");
                continue;
            }

            const int default_dpi = std::clamp(req.value("defaultDpi", 300), 50, 2400);
            json out_pages = json::array();
            bool failed = false;
            std::string fail_msg;
            for (const auto& frame : decoded) {
                const int page_dpi = frame.dpi > 0 ? frame.dpi : default_dpi;
                const std::string uuid = ocr_project::generate_page_uuid();
                const std::string image_entry = "pages/" + uuid + ".png";
                const fs::path dst = options.out / platform::path_from_utf8(image_entry);
                try {
                    const std::string png_bytes =
                        images::encode_ocr_page_png(frame.bitmap, page_dpi);
                    atomic_file::write_atomic(dst, png_bytes);
                } catch (const std::exception& e) {
                    failed = true;
                    fail_msg = e.what();
                    break;
                }
                out_pages.push_back(json{
                    {"id", uuid},
                    {"imageEntry", image_entry},
                    {"textEntry", ""},
                    {"width", frame.bitmap.width},
                    {"height", frame.bitmap.height},
                    {"dpi", page_dpi},
                    {"hasEmbeddedText", false},
                });
            }
            if (failed) {
                emit_error(id, "encodeFailed", fail_msg);
                continue;
            }
            emit(dumped(json{{"id", id}, {"ok", true}, {"pages", std::move(out_pages)}}));
            trim_heap_pages();
            continue;
        }

        if (op == "extract-embedded-text") {
            if (!req.contains("rect") || !req["rect"].is_object()) {
                emit_error(id, "invalidParams", "rect is required for extract-embedded-text");
                continue;
            }
            const std::string text_entry = req.value("textEntry", std::string{});
            if (text_entry.empty()) {
                emit(dumped(json{{"id", id},
                                 {"ok", true},
                                 {"available", false},
                                 {"text", ""},
                                 {"detectedLang", ""}}));
                continue;
            }
            const fs::path txt_path = resolve_scratch_rel(options.out, text_entry);
            std::error_code f_ec;
            if (txt_path.empty() || !fs::is_regular_file(txt_path, f_ec)) {
                emit(dumped(json{{"id", id},
                                 {"ok", true},
                                 {"available", false},
                                 {"text", ""},
                                 {"detectedLang", ""}}));
                continue;
            }
            ocr_project::OcrPageEmbeddedText embedded;
            std::string load_err;
            if (!ocr_project::load_page_embedded_text(txt_path, embedded, load_err) ||
                embedded.words.empty()) {
                emit(dumped(json{{"id", id},
                                 {"ok", true},
                                 {"available", false},
                                 {"text", ""},
                                 {"detectedLang", ""}}));
                continue;
            }
            const auto transform = parse_transform(req);
            const auto rect = parse_rect(req["rect"]);
            const auto masks = parse_masks(req);
            const auto extracted = ocr_project::extract_embedded_text_and_styles_for_rect(
                embedded, transform, rect, masks);
            const std::string detected_lang =
                extracted.text.empty() ? std::string{} : engine.guess_text_language(extracted.text);
            json emb_styles = json::array();
            for (const auto& sp : extracted.styles) {
                emb_styles.push_back(ocr_project::to_json(sp));
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"available", true},
                             {"text", extracted.text},
                             {"detectedLang", detected_lang},
                             {"styles", std::move(emb_styles)}}));
            continue;
        }

        std::string image_entry = req.value("imageEntry", std::string{});
        if (image_entry.empty()) {
            image_entry = req.value("pageImage", std::string{});
        }
        const fs::path page_png = resolve_scratch_rel(options.out, image_entry);
        std::error_code p_ec;
        if (page_png.empty() || !fs::is_regular_file(page_png, p_ec)) {
            emit_error(id, "invalidPage", "Page PNG asset is missing: " + image_entry);
            continue;
        }

        if (op == "render") {
            const std::string rel_file = req.value("outFile", std::string{});
            const fs::path dst = resolve_scratch_rel(options.out, rel_file);
            if (dst.empty()) {
                emit_error(id, "invalidPath", "outFile must be a relative path inside scratch dir");
                continue;
            }
            const int max_dim = req.value("maxDim", 2400);
            const int page_dpi = req.value("dpi", 0);
            const auto transform = parse_transform(req);
            const auto cleanup = parse_cleanup(req);
            const bool apply_cleanup = req.value("applyCleanup", true);

            int eff_dpi = 300;
            std::string err;
            PixPtr pix =
                load_and_prepare_page(page_png, transform, cleanup, apply_cleanup,
                                      /*grayscale=*/false, max_dim, page_dpi, eff_dpi, err);
            if (!pix) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            if (req.contains("rect") && req["rect"].is_object()) {
                PixPtr cropped = clip_normalized_rect(pix.get(), parse_rect(req["rect"]));
                if (cropped) {
                    pix = std::move(cropped);
                }
            }
            const std::string fmt = req.value("format", std::string("jpg"));
            const int q = std::clamp(req.value("quality", options.quality), 1, 100);
            std::string ct;
            int out_w = 0, out_h = 0;
            if (fmt == "png") {
                if (!write_pix_lossless_png(pix.get(), eff_dpi, dst, out_w, out_h, err)) {
                    emit_error(id, "encodeFailed", err);
                    continue;
                }
                ct = "image/png";
            } else {
                if (!encode_pix_to_file(pix.get(), fmt, q, dst, ct, out_w, out_h)) {
                    emit_error(id, "encodeFailed", "Failed to encode rendered page");
                    continue;
                }
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"file", rel_file},
                             {"contentType", ct},
                             {"width", out_w},
                             {"height", out_h}}));
            trim_heap_pages();
            continue;
        }

        if (op == "export-page-png") {
            const std::string target_str = req.value("targetPath", std::string{});
            if (target_str.empty()) {
                emit_error(id, "invalidParams", "targetPath is required");
                continue;
            }
            const fs::path target_path = platform::path_from_utf8(target_str);
            const bool apply_transforms = req.value("applyTransforms", true);
            const bool apply_cleanup = req.value("applyCleanup", false);
            const auto transform =
                apply_transforms ? parse_transform(req) : ocr_project::OcrPageTransform{};
            const auto cleanup = parse_cleanup(req);
            const int page_dpi = req.value("dpi", 0);

            int eff_dpi = 300;
            std::string err;
            PixPtr pix =
                load_and_prepare_page(page_png, transform, cleanup, apply_cleanup,
                                      /*grayscale=*/false, /*max_dim=*/0, page_dpi, eff_dpi, err);
            if (!pix) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            int out_w = 0, out_h = 0;
            if (!write_pix_lossless_png(pix.get(), eff_dpi, target_path, out_w, out_h, err)) {
                emit_error(id, "encodeFailed", err);
                continue;
            }
            emit(dumped(json{{"id", id}, {"ok", true}, {"width", out_w}, {"height", out_h}}));
            trim_heap_pages();
            continue;
        }

        if (op == "crop-image") {
            const std::string rel_file = req.value("outFile", std::string{});
            const fs::path dst = resolve_scratch_rel(options.out, rel_file);
            if (dst.empty()) {
                emit_error(id, "invalidPath", "outFile must be a relative path inside scratch dir");
                continue;
            }
            const int max_dim = req.value("maxDim", 3200);
            const int page_dpi = req.value("dpi", 0);
            const auto transform = parse_transform(req);
            const auto cleanup = parse_cleanup(req);
            const bool apply_cleanup = req.value("applyCleanup", false);

            int eff_dpi = 300;
            std::string err;
            PixPtr pix =
                load_and_prepare_page(page_png, transform, cleanup, apply_cleanup,
                                      /*grayscale=*/false, max_dim, page_dpi, eff_dpi, err);
            if (!pix) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            if (req.contains("rect") && req["rect"].is_object()) {
                PixPtr cropped = clip_normalized_rect(pix.get(), parse_rect(req["rect"]));
                if (!cropped) {
                    emit_error(id, "cropFailed", "Failed to crop image area");
                    continue;
                }
                pix = std::move(cropped);
            }
            const int q = std::clamp(req.value("quality", 90), 1, 100);
            const std::string fmt = req.value("format", std::string("auto"));
            std::string ct;
            int out_w = 0, out_h = 0;
            if (fmt == "png") {
                if (!write_pix_lossless_png(pix.get(), eff_dpi, dst, out_w, out_h, err)) {
                    emit_error(id, "encodeFailed", err);
                    continue;
                }
                ct = "image/png";
            } else {
                if (!encode_pix_to_file(pix.get(), fmt, q, dst, ct, out_w, out_h)) {
                    emit_error(id, "encodeFailed", "Failed to encode cropped image");
                    continue;
                }
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"file", rel_file},
                             {"contentType", ct},
                             {"width", out_w},
                             {"height", out_h}}));
            trim_heap_pages();
            continue;
        }

        if (op == "split-page") {
            const std::string axis = req.value("axis", std::string("vertical"));
            const double ratio = std::clamp(req.value("ratio", 0.5), 0.15, 0.85);
            const auto transform = parse_transform(req);
            const int page_dpi = req.value("dpi", 0);

            int eff_dpi = 300;
            std::string err;
            // Bake rotation, skew, and crop into the two resulting upright standalone page PNGs,
            // while keeping non-destructive visual cleanup filters unbaked so they remain editable.
            PixPtr baked = load_and_prepare_page(page_png, transform, ocr_project::OcrScanCleanup{},
                                                 /*apply_cleanup=*/false, /*grayscale=*/false,
                                                 /*max_dim=*/0, page_dpi, eff_dpi, err);
            if (!baked) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            const int w = pixGetWidth(baked.get());
            const int h = pixGetHeight(baked.get());
            if (w < 8 || h < 8) {
                emit_error(id, "splitFailed", "Page image is too small to split");
                continue;
            }

            const bool horizontal = (axis == "horizontal");
            BOX* box_a = nullptr;
            BOX* box_b = nullptr;
            if (!horizontal) {
                const int cut_x = std::clamp(static_cast<int>(std::lround(w * ratio)), 2, w - 2);
                box_a = boxCreate(0, 0, cut_x, h);
                box_b = boxCreate(cut_x, 0, w - cut_x, h);
            } else {
                const int cut_y = std::clamp(static_cast<int>(std::lround(h * ratio)), 2, h - 2);
                box_a = boxCreate(0, 0, w, cut_y);
                box_b = boxCreate(0, cut_y, w, h - cut_y);
            }
            PixPtr pix_a(pixClipRectangle(baked.get(), box_a, nullptr));
            PixPtr pix_b(pixClipRectangle(baked.get(), box_b, nullptr));
            boxDestroy(&box_a);
            boxDestroy(&box_b);
            if (!pix_a || !pix_b) {
                emit_error(id, "splitFailed", "Failed clipping split halves");
                continue;
            }

            const std::string id_a = ocr_project::generate_page_uuid();
            const std::string id_b = ocr_project::generate_page_uuid();
            const std::string img_a = "pages/" + id_a + ".png";
            const std::string img_b = "pages/" + id_b + ".png";
            int wa = 0, ha = 0, wb = 0, hb = 0;
            if (!write_pix_lossless_png(pix_a.get(), eff_dpi,
                                        options.out / platform::path_from_utf8(img_a), wa, ha,
                                        err) ||
                !write_pix_lossless_png(pix_b.get(), eff_dpi,
                                        options.out / platform::path_from_utf8(img_b), wb, hb,
                                        err)) {
                emit_error(id, "encodeFailed", err);
                continue;
            }

            std::string txt_entry_a;
            std::string txt_entry_b;
            bool has_txt_a = false;
            bool has_txt_b = false;
            const std::string src_text_entry = req.value("textEntry", std::string{});
            if (!src_text_entry.empty()) {
                const fs::path src_txt_path = resolve_scratch_rel(options.out, src_text_entry);
                std::error_code t_ec;
                ocr_project::OcrPageEmbeddedText src_emb;
                std::string t_err;
                if (!src_txt_path.empty() && fs::is_regular_file(src_txt_path, t_ec) &&
                    ocr_project::load_page_embedded_text(src_txt_path, src_emb, t_err) &&
                    !src_emb.words.empty()) {
                    const auto split_txt =
                        ocr_project::split_embedded_text(src_emb, transform, axis, ratio);
                    if (!split_txt.first.words.empty()) {
                        txt_entry_a = "pages/" + id_a + ".text.json";
                        if (ocr_project::save_page_embedded_text(
                                options.out / platform::path_from_utf8(txt_entry_a),
                                split_txt.first, t_err)) {
                            has_txt_a = true;
                        } else {
                            txt_entry_a.clear();
                        }
                    }
                    if (!split_txt.second.words.empty()) {
                        txt_entry_b = "pages/" + id_b + ".text.json";
                        if (ocr_project::save_page_embedded_text(
                                options.out / platform::path_from_utf8(txt_entry_b),
                                split_txt.second, t_err)) {
                            has_txt_b = true;
                        } else {
                            txt_entry_b.clear();
                        }
                    }
                }
            }

            emit(dumped(json{
                {"id", id},
                {"ok", true},
                {"pages", json::array({
                              {{"id", id_a},
                               {"imageEntry", img_a},
                               {"textEntry", txt_entry_a},
                               {"width", wa},
                               {"height", ha},
                               {"dpi", eff_dpi},
                               {"hasEmbeddedText", has_txt_a}},
                              {{"id", id_b},
                               {"imageEntry", img_b},
                               {"textEntry", txt_entry_b},
                               {"width", wb},
                               {"height", hb},
                               {"dpi", eff_dpi},
                               {"hasEmbeddedText", has_txt_b}},
                          })},
            }));
            trim_heap_pages();
            continue;
        }

        if (op == "auto-rotate") {
            int eff_dpi = 300;
            std::string err;
            PixPtr gray =
                load_and_prepare_page(page_png, parse_transform(req), parse_cleanup(req),
                                      /*apply_cleanup=*/true, /*grayscale=*/true,
                                      /*max_dim=*/2200, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            int delta_cw = 0;
            double conf = 0.0;
            engine.detect_orientation(gray.get(), delta_cw, conf);
            emit(dumped(
                json{{"id", id}, {"ok", true}, {"deltaCw", delta_cw}, {"confidence", conf}}));
            trim_heap_pages();
            continue;
        }

        if (op == "auto-deskew") {
            auto transform = parse_transform(req);
            transform.skew_deg = 0.0;
            int eff_dpi = 300;
            std::string err;
            PixPtr gray =
                load_and_prepare_page(page_png, transform, parse_cleanup(req),
                                      /*apply_cleanup=*/true, /*grayscale=*/true,
                                      /*max_dim=*/2200, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            double skew_deg = 0.0;
            double conf = 0.0;
            detect_skew_angle(gray.get(), skew_deg, conf);
            emit(dumped(
                json{{"id", id}, {"ok", true}, {"skewDeg", skew_deg}, {"confidence", conf}}));
            trim_heap_pages();
            continue;
        }

        if (op == "auto-split") {
            const std::string orientation = req.value("orientation", std::string("vertical"));
            auto transform = parse_transform(req);
            if (req.contains("rotationCw")) {
                transform.rotation_cw = req.value("rotationCw", 0);
            }
            int eff_dpi = 300;
            std::string err;
            PixPtr gray = load_and_prepare_page(
                page_png, transform, ocr_project::OcrScanCleanup{}, /*apply_cleanup=*/false,
                /*grayscale=*/true, /*max_dim=*/1600, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            double ratio = 0.5;
            double conf = 0.0;
            detect_gutter_split(gray.get(), orientation != "horizontal", ratio, conf);
            emit(dumped(json{{"id", id}, {"ok", true}, {"ratio", ratio}, {"confidence", conf}}));
            trim_heap_pages();
            continue;
        }

        if (op == "analyze-layout") {
            int eff_dpi = 300;
            std::string err;
            PixPtr gray =
                load_and_prepare_page(page_png, parse_transform(req), parse_cleanup(req),
                                      /*apply_cleanup=*/true, /*grayscale=*/true,
                                      /*max_dim=*/2400, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            const bool mark_hf = req.value("markHeadersFootersIgnored", true);
            const bool detect_titles = req.value("detectTitles", true);
            const auto detected = engine.analyze_layout(gray.get(), mark_hf, detect_titles);
            json arr = json::array();
            for (const auto& a : detected) {
                arr.push_back(
                    json{{"type", a.type},
                         {"semanticRole", a.semantic_role},
                         {"rect",
                          {{"x", a.rect.x}, {"y", a.rect.y}, {"w", a.rect.w}, {"h", a.rect.h}}}});
            }
            emit(dumped(json{{"id", id}, {"ok", true}, {"areas", std::move(arr)}}));
            trim_heap_pages();
            continue;
        }

        if (op == "recognize-area") {
            if (!req.contains("rect") || !req["rect"].is_object()) {
                emit_error(id, "invalidParams", "rect is required for recognize-area");
                continue;
            }
            int eff_dpi = 300;
            std::string err;
            PixPtr gray =
                load_and_prepare_page(page_png, parse_transform(req), parse_cleanup(req),
                                      /*apply_cleanup=*/true, /*grayscale=*/true,
                                      /*max_dim=*/3600, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            const auto rect = parse_rect(req["rect"]);
            const auto masks = parse_masks(req);
            InteractiveRecognizeOptions rec_opts;
            rec_opts.requested_language = req.value("language", std::string("auto"));
            rec_opts.project_font_path = req.value("projectFontPath", std::string{});
            rec_opts.project_font_base_lang = req.value("projectFontBaseLang", std::string{});
            if (req.contains("projectFonts") && req["projectFonts"].is_array()) {
                for (const auto& item : req["projectFonts"]) {
                    if (!item.is_object()) {
                        continue;
                    }
                    InteractiveProjectFontSpec spec;
                    spec.id = item.value("id", std::string{});
                    spec.path = item.value("path", std::string{});
                    spec.base_lang = item.value("baseLang", std::string{});
                    if (item.contains("styleCalibration") && item["styleCalibration"].is_object()) {
                        spec.style_calibration =
                            ocr_project::style_calibration_from_json(item["styleCalibration"]);
                    }
                    if (!spec.id.empty() && !spec.path.empty()) {
                        rec_opts.project_fonts.push_back(std::move(spec));
                    }
                }
            }
            if (req.contains("autoDefaultFonts") && req["autoDefaultFonts"].is_array()) {
                for (const auto& item : req["autoDefaultFonts"]) {
                    if (!item.is_object()) {
                        continue;
                    }
                    InteractiveProjectFontSpec spec;
                    spec.id = item.value("id", std::string{});
                    spec.path = item.value("path", std::string{});
                    spec.base_lang = item.value("baseLang", std::string{});
                    if (item.contains("styleCalibration") && item["styleCalibration"].is_object()) {
                        spec.style_calibration =
                            ocr_project::style_calibration_from_json(item["styleCalibration"]);
                    }
                    if (!spec.id.empty() && !spec.path.empty()) {
                        rec_opts.auto_default_fonts.push_back(std::move(spec));
                    }
                }
            }
            rec_opts.detect_inline_styles = req.value("detectInlineStyles", true);
            rec_opts.detect_scripts = req.value("detectScripts", true);
            if (req.contains("styleCalibration") && req["styleCalibration"].is_object()) {
                rec_opts.style_calibration =
                    ocr_project::style_calibration_from_json(req["styleCalibration"]);
            }
            rec_opts.user_words_file = req.value("userWordsFile", std::string{});
            rec_opts.ignore_detected_script_mismatch =
                req.value("ignoreDetectedScriptMismatch", false);
            if (req.contains("enabledLanguages") && req["enabledLanguages"].is_array()) {
                for (const auto& item : req["enabledLanguages"]) {
                    if (item.is_string()) {
                        rec_opts.enabled_languages.push_back(item.get<std::string>());
                    }
                }
            }
            const auto ocr_res = engine.recognize_area(gray.get(), eff_dpi, rect, masks, rec_opts);
            if (!ocr_res.ok) {
                emit_error(id, ocr_res.error_code, ocr_res.error_message);
                continue;
            }
            if (ocr_res.language_issue.has_value()) {
                const auto& li = *ocr_res.language_issue;
                emit(dumped(json{{"id", id},
                                 {"ok", true},
                                 {"recognized", false},
                                 {"languageIssue",
                                  {{"kind", li.kind},
                                   {"source", li.source},
                                   {"code", li.code},
                                   {"detectedScript", li.detected_script},
                                   {"candidateCodes", li.candidate_codes}}}}));
                trim_heap_pages();
                continue;
            }
            json uw_json = json::array();
            for (const auto& w : ocr_res.uncertain_words) {
                json item{{"start", w.start}, {"end", w.end}, {"conf", w.conf}};
                if (w.box.has_value()) {
                    item["box"] = {
                        {"x", w.box->x}, {"y", w.box->y}, {"w", w.box->w}, {"h", w.box->h}};
                }
                uw_json.push_back(std::move(item));
            }
            json styles_json = json::array();
            for (const auto& sp : ocr_res.styles) {
                styles_json.push_back(ocr_project::to_json(sp));
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"recognized", true},
                             {"text", ocr_res.text},
                             {"detectedLang", ocr_res.detected_lang},
                             {"usedPack", ocr_res.used_pack},
                             {"usedBaseLang", ocr_res.used_base_lang},
                             {"meanConf", ocr_res.mean_conf},
                             {"uncertainWords", std::move(uw_json)},
                             {"styles", std::move(styles_json)}}));
            trim_heap_pages();
            continue;
        }

        if (op == "extract-training-lines") {
            if (!req.contains("rect") || !req["rect"].is_object()) {
                emit_error(id, "invalidParams", "rect is required for extract-training-lines");
                continue;
            }
            const std::string out_dir_rel = req.value("outDir", std::string{});
            const fs::path out_dir_abs = resolve_scratch_rel(options.out, out_dir_rel);
            if (out_dir_abs.empty()) {
                emit_error(id, "invalidPath", "outDir must be a relative path inside scratch dir");
                continue;
            }
            int eff_dpi = 300;
            std::string err;
            PixPtr gray =
                load_and_prepare_page(page_png, parse_transform(req), parse_cleanup(req),
                                      /*apply_cleanup=*/true, /*grayscale=*/true,
                                      /*max_dim=*/3600, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            const auto rect = parse_rect(req["rect"]);
            const auto masks = parse_masks(req);
            const std::string line_prefix = req.value("lineIdPrefix", std::string("ln_"));
            const std::string prefill_lang = req.value("prefillLanguage", std::string{});
            const std::string prefill_font = req.value("prefillProjectFontPath", std::string{});
            const auto lines =
                engine.extract_training_lines(gray.get(), eff_dpi, rect, masks, options.out,
                                              out_dir_rel, line_prefix, prefill_lang, prefill_font);
            json arr = json::array();
            for (const auto& ln : lines) {
                arr.push_back(
                    json{{"id", ln.id},
                         {"imageFile", ln.image_file},
                         {"rect",
                          {{"x", ln.rect.x}, {"y", ln.rect.y}, {"w", ln.rect.w}, {"h", ln.rect.h}}},
                         {"widthPx", ln.width_px},
                         {"heightPx", ln.height_px},
                         {"rawOcrText", ln.raw_ocr_text}});
            }
            emit(dumped(json{{"id", id}, {"ok", true}, {"lines", std::move(arr)}}));
            trim_heap_pages();
            continue;
        }

        if (op == "crop-training-line") {
            if (!req.contains("rect") || !req["rect"].is_object()) {
                emit_error(id, "invalidParams", "rect is required for crop-training-line");
                continue;
            }
            const std::string out_file_rel = req.value("outFile", std::string{});
            const fs::path dst = resolve_scratch_rel(options.out, out_file_rel);
            if (dst.empty()) {
                emit_error(id, "invalidPath", "outFile must be a relative path inside scratch dir");
                continue;
            }
            int eff_dpi = 300;
            std::string err;
            PixPtr gray =
                load_and_prepare_page(page_png, parse_transform(req), parse_cleanup(req),
                                      /*apply_cleanup=*/true, /*grayscale=*/true,
                                      /*max_dim=*/3600, req.value("dpi", 0), eff_dpi, err);
            if (!gray) {
                emit_error(id, "renderFailed", err);
                continue;
            }
            const auto rect = parse_rect(req["rect"]);
            const auto masks = parse_masks(req);
            const std::string line_id = req.value("lineId", std::string{});
            const std::string prefill_lang = req.value("prefillLanguage", std::string{});
            const std::string prefill_font = req.value("prefillProjectFontPath", std::string{});
            InteractiveExtractedLine extracted;
            if (!engine.crop_training_line(gray.get(), eff_dpi, rect, masks, options.out,
                                           out_file_rel, line_id, prefill_lang, prefill_font,
                                           extracted, err)) {
                emit_error(id, "cropFailed", err);
                continue;
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"imageFile", extracted.image_file},
                             {"widthPx", extracted.width_px},
                             {"heightPx", extracted.height_px},
                             {"rawOcrText", extracted.raw_ocr_text}}));
            trim_heap_pages();
            continue;
        }

        emit_error(id, "unknownOp", "Unknown interactive-pages operation: " + op);
    }

    return 0;
}

}  // namespace mfbe::pdf_reader
