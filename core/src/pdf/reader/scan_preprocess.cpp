// Feature 025 (T011, T050, T061, T067; contracts/pdf-reader-interactive.md):
// Non-destructive scan preprocessing pipeline, Leptonica cleanup filters, skew/gutter detection,
// and JPEG/PNG output encoding for mfbe-pdf-reader --interactive.
#include "pdf/reader/scan_preprocess.hpp"

#include <mfbe/images.hpp>

#include <PDFDoc.h>
#include <algorithm>
#include <allheaders.h>
#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <vector>

namespace mfbe::pdf_reader {
namespace {

namespace fs = std::filesystem;

constexpr long long kInteractiveMaxPixels = 16'000'000;

void copy_resolution(Pix* dst, Pix* src) {
    if (dst != nullptr && src != nullptr) {
        pixSetXRes(dst, pixGetXRes(src));
        pixSetYRes(dst, pixGetYRes(src));
    }
}

// Applies linear brightness (-50..+50) and contrast (-50..+50) through a 256-entry LUT on either
// 8-bit grayscale or 32-bit RGB Pix without changing color depth.
PixPtr apply_brightness_contrast_lut(Pix* src, int brightness, int contrast) {
    if (src == nullptr) {
        return nullptr;
    }
    const int b = std::clamp(brightness, -50, 50);
    const int c = std::clamp(contrast, -50, 50);
    if (b == 0 && c == 0) {
        return PixPtr(pixClone(src));
    }

    // Contrast factor: -50 -> 0.5x, 0 -> 1.0x, +50 -> 2.0x; brightness shifts by [-75..+75].
    const double factor =
        (c >= 0) ? (1.0 + static_cast<double>(c) / 50.0) : (1.0 + static_cast<double>(c) / 100.0);
    const double offset = static_cast<double>(b) * 1.5;
    std::array<std::uint8_t, 256> lut{};
    for (int i = 0; i < 256; ++i) {
        const double v = (static_cast<double>(i) - 128.0) * factor + 128.0 + offset;
        lut[static_cast<std::size_t>(i)] =
            static_cast<std::uint8_t>(std::clamp(static_cast<int>(std::lround(v)), 0, 255));
    }

    const int w = pixGetWidth(src);
    const int h = pixGetHeight(src);
    const int d = pixGetDepth(src);
    PixPtr dst(pixCreate(w, h, d));
    if (!dst) {
        return nullptr;
    }
    copy_resolution(dst.get(), src);
    const l_uint32* sdata = pixGetData(src);
    l_uint32* ddata = pixGetData(dst.get());
    const int swpl = pixGetWpl(src);
    const int dwpl = pixGetWpl(dst.get());

    if (d == 8) {
        for (int y = 0; y < h; ++y) {
            const l_uint32* srow = sdata + static_cast<std::size_t>(y) * swpl;
            l_uint32* drow = ddata + static_cast<std::size_t>(y) * dwpl;
            for (int x = 0; x < w; ++x) {
                const l_uint32 val = GET_DATA_BYTE(srow, x);
                SET_DATA_BYTE(drow, x, lut[val & 0xFFu]);
            }
        }
        return dst;
    }
    if (d == 32) {
        for (int y = 0; y < h; ++y) {
            const l_uint32* srow = sdata + static_cast<std::size_t>(y) * swpl;
            l_uint32* drow = ddata + static_cast<std::size_t>(y) * dwpl;
            for (int x = 0; x < w; ++x) {
                l_int32 r = 0, g = 0, bl = 0;
                extractRGBValues(srow[x], &r, &g, &bl);
                l_uint32 px = 0;
                composeRGBPixel(lut[static_cast<std::size_t>(r & 0xFF)],
                                lut[static_cast<std::size_t>(g & 0xFF)],
                                lut[static_cast<std::size_t>(bl & 0xFF)], &px);
                drow[x] = px;
            }
        }
        return dst;
    }
    return PixPtr(pixClone(src));
}

bool pix_to_bitmap(Pix* pix, images::Bitmap& bitmap) {
    if (pix == nullptr) {
        return false;
    }
    PixPtr rgb;
    if (pixGetDepth(pix) == 32) {
        rgb.reset(pixClone(pix));
    } else {
        rgb.reset(pixConvertTo32(pix));
    }
    if (!rgb) {
        return false;
    }
    const int w = pixGetWidth(rgb.get());
    const int h = pixGetHeight(rgb.get());
    if (w <= 0 || h <= 0) {
        return false;
    }
    bitmap.width = w;
    bitmap.height = h;
    bitmap.has_alpha = false;
    bitmap.rgba.resize(static_cast<std::size_t>(w) * h * 4);
    const l_uint32* data = pixGetData(rgb.get());
    const int wpl = pixGetWpl(rgb.get());
    for (int y = 0; y < h; ++y) {
        const l_uint32* row = data + static_cast<std::size_t>(y) * wpl;
        for (int x = 0; x < w; ++x) {
            l_int32 r = 0, g = 0, b = 0;
            extractRGBValues(row[x], &r, &g, &b);
            std::uint8_t* px = &bitmap.rgba[(static_cast<std::size_t>(y) * w + x) * 4];
            px[0] = static_cast<std::uint8_t>(r);
            px[1] = static_cast<std::uint8_t>(g);
            px[2] = static_cast<std::uint8_t>(b);
            px[3] = 255;
        }
    }
    return true;
}

}  // namespace

int clamped_page_dpi(PDFDoc& doc, int source_page, int requested_dpi, int max_dim) {
    const int dpi_clamped = std::clamp(requested_dpi, 18, 600);
    if (source_page < 1 || source_page > doc.getNumPages()) {
        return dpi_clamped;
    }
    const double w_in = doc.getPageCropWidth(source_page) / 72.0;
    const double h_in = doc.getPageCropHeight(source_page) / 72.0;
    if (w_in <= 0.05 || h_in <= 0.05) {
        return dpi_clamped;
    }
    const int eff_max_dim = std::clamp(max_dim > 0 ? max_dim : 2400, 64, 4800);
    const double max_in = std::max(w_in, h_in);
    const int dim_cap = static_cast<int>(std::floor(static_cast<double>(eff_max_dim) / max_in));
    const int px_cap = static_cast<int>(
        std::floor(std::sqrt(static_cast<double>(kInteractiveMaxPixels) / (w_in * h_in))));
    const int upper = std::max(18, std::min({600, dim_cap, px_cap}));
    return std::clamp(dpi_clamped, 18, upper);
}

PixPtr apply_geometric_transforms(Pix* raw_pix, const ocr_project::OcrPageSplit& split,
                                  const ocr_project::OcrPageTransform& transform) {
    if (raw_pix == nullptr) {
        return nullptr;
    }
    PixPtr current(pixClone(raw_pix));

    // Step 1: Orthogonal rotation (0 / 90 / 180 / 270 CW).
    const int quads = ((transform.rotation_cw / 90) % 4 + 4) % 4;
    if (quads != 0) {
        PixPtr rotated(pixRotateOrth(current.get(), quads));
        if (!rotated) {
            return nullptr;
        }
        copy_resolution(rotated.get(), current.get());
        current = std::move(rotated);
    }

    // Step 2: Split slice (`verticalLeft`, `verticalRight`, `horizontalTop`, `horizontalBottom`).
    if (split.kind != "none") {
        const int w = pixGetWidth(current.get());
        const int h = pixGetHeight(current.get());
        const double ratio = std::clamp(split.ratio, 0.15, 0.85);
        int cx = 0, cy = 0, cw = w, ch = h;
        if (split.kind == "verticalLeft") {
            cw = std::clamp(static_cast<int>(std::lround(w * ratio)), 1, w);
        } else if (split.kind == "verticalRight") {
            cx = std::clamp(static_cast<int>(std::lround(w * ratio)), 0, std::max(0, w - 1));
            cw = std::max(1, w - cx);
        } else if (split.kind == "horizontalTop") {
            ch = std::clamp(static_cast<int>(std::lround(h * ratio)), 1, h);
        } else if (split.kind == "horizontalBottom") {
            cy = std::clamp(static_cast<int>(std::lround(h * ratio)), 0, std::max(0, h - 1));
            ch = std::max(1, h - cy);
        }
        BOX* box = boxCreate(cx, cy, cw, ch);
        PixPtr sliced(pixClipRectangle(current.get(), box, nullptr));
        boxDestroy(&box);
        if (!sliced) {
            return nullptr;
        }
        copy_resolution(sliced.get(), current.get());
        current = std::move(sliced);
    }

    // Step 3: Fine skew rotation (-15..+15 deg, white fill).
    const double skew = std::clamp(transform.skew_deg, -15.0, 15.0);
    if (std::fabs(skew) >= 0.05) {
        constexpr double kDegToRad = 3.14159265358979323846 / 180.0;
        PixPtr deskewed(pixRotate(current.get(), static_cast<l_float32>(skew * kDegToRad),
                                  L_ROTATE_AREA_MAP, L_BRING_IN_WHITE, 0, 0));
        if (deskewed) {
            copy_resolution(deskewed.get(), current.get());
            current = std::move(deskewed);
        }
    }

    // Step 4: Margin crop.
    const double cl = std::clamp(transform.crop.left, 0.0, 0.8);
    const double ct = std::clamp(transform.crop.top, 0.0, 0.8);
    const double cr = std::clamp(transform.crop.right, 0.0, 0.8);
    const double cb = std::clamp(transform.crop.bottom, 0.0, 0.8);
    if ((cl > 1e-4 || ct > 1e-4 || cr > 1e-4 || cb > 1e-4) && (cl + cr < 0.9) && (ct + cb < 0.9)) {
        const int w = pixGetWidth(current.get());
        const int h = pixGetHeight(current.get());
        const int x0 = std::clamp(static_cast<int>(std::lround(w * cl)), 0, std::max(0, w - 1));
        const int y0 = std::clamp(static_cast<int>(std::lround(h * ct)), 0, std::max(0, h - 1));
        const int x1 = std::clamp(static_cast<int>(std::lround(w * (1.0 - cr))), x0 + 1, w);
        const int y1 = std::clamp(static_cast<int>(std::lround(h * (1.0 - cb))), y0 + 1, h);
        BOX* box = boxCreate(x0, y0, std::max(1, x1 - x0), std::max(1, y1 - y0));
        PixPtr cropped(pixClipRectangle(current.get(), box, nullptr));
        boxDestroy(&box);
        if (cropped) {
            copy_resolution(cropped.get(), current.get());
            current = std::move(cropped);
        }
    }

    return current;
}

PixPtr apply_scan_cleanup(Pix* pix, const ocr_project::OcrScanCleanup& cleanup) {
    if (pix == nullptr) {
        return nullptr;
    }
    PixPtr current(pixClone(pix));
    const int stroke_weight = std::clamp(cleanup.stroke_weight, -2, 2);
    if (!cleanup.invert && !cleanup.background_norm && !cleanup.despeckle &&
        cleanup.brightness == 0 && cleanup.contrast == 0 && !cleanup.adaptive_binarize &&
        stroke_weight == 0) {
        return current;
    }

    if (cleanup.invert) {
        PixPtr inv(pixInvert(nullptr, current.get()));
        if (inv) {
            copy_resolution(inv.get(), current.get());
            current = std::move(inv);
        }
    }

    if (cleanup.background_norm) {
        // pixBackgroundNormSimple requires at least 20x20 pixels for its tile grid.
        if (pixGetWidth(current.get()) >= 32 && pixGetHeight(current.get()) >= 32) {
            PixPtr normed(pixBackgroundNormSimple(current.get(), nullptr, nullptr));
            if (normed) {
                copy_resolution(normed.get(), current.get());
                current = std::move(normed);
            }
        }
    }

    if (cleanup.despeckle) {
        if (pixGetWidth(current.get()) >= 8 && pixGetHeight(current.get()) >= 8) {
            PixPtr med(pixMedianFilter(current.get(), 3, 3));
            if (med) {
                copy_resolution(med.get(), current.get());
                current = std::move(med);
            }
        }
    }

    if (cleanup.brightness != 0 || cleanup.contrast != 0) {
        PixPtr adjusted =
            apply_brightness_contrast_lut(current.get(), cleanup.brightness, cleanup.contrast);
        if (adjusted) {
            current = std::move(adjusted);
        }
    }

    if (cleanup.adaptive_binarize) {
        PixPtr gray;
        if (pixGetDepth(current.get()) == 8 && pixGetColormap(current.get()) == nullptr) {
            gray.reset(pixClone(current.get()));
        } else {
            gray.reset(pixConvertTo8(current.get(), 0));
            if (gray) {
                copy_resolution(gray.get(), current.get());
            }
        }
        if (gray) {
            const int w = pixGetWidth(gray.get());
            const int h = pixGetHeight(gray.get());
            if (w >= 8 && h >= 8) {
                const int whsize = std::clamp(std::min(w, h) / 6, 2, 15);
                const int nx = std::clamp(w / std::max(1, 2 * whsize + 4), 1, 4);
                const int ny = std::clamp(h / std::max(1, 2 * whsize + 4), 1, 4);
                const int thresh = std::clamp(cleanup.binarize_threshold, -50, 50);
                const float factor = static_cast<float>(
                    std::clamp(0.325 - static_cast<double>(thresh) * 0.0045, 0.10, 0.55));
                Pix* bin_raw = nullptr;
                if (pixSauvolaBinarizeTiled(gray.get(), whsize, factor, nx, ny, nullptr,
                                            &bin_raw) == 0 &&
                    bin_raw != nullptr) {
                    PixPtr bin(bin_raw);
                    copy_resolution(bin.get(), current.get());
                    if (stroke_weight != 0) {
                        const int sz = (std::abs(stroke_weight) == 1) ? 2 : 3;
                        PixPtr morph(stroke_weight > 0 ? pixDilateBrick(nullptr, bin.get(), sz, sz)
                                                       : pixErodeBrick(nullptr, bin.get(), sz, sz));
                        if (morph) {
                            copy_resolution(morph.get(), bin.get());
                            bin = std::move(morph);
                        }
                    }
                    PixPtr gray_out(pixConvert1To8(nullptr, bin.get(), 255, 0));
                    if (gray_out) {
                        copy_resolution(gray_out.get(), current.get());
                        current = std::move(gray_out);
                    }
                }
            }
        }
    } else if (stroke_weight != 0) {
        PixPtr gray;
        if (pixGetDepth(current.get()) == 8 && pixGetColormap(current.get()) == nullptr) {
            gray.reset(pixClone(current.get()));
        } else {
            gray.reset(pixConvertTo8(current.get(), 0));
            if (gray) {
                copy_resolution(gray.get(), current.get());
            }
        }
        if (gray && pixGetWidth(gray.get()) >= 4 && pixGetHeight(gray.get()) >= 4) {
            const int sz = (std::abs(stroke_weight) == 1) ? 2 : 3;
            // On 8-bit grayscale (0=black ink, 255=white paper), morphological erosion expands
            // dark strokes while dilation thins them.
            PixPtr morph(stroke_weight > 0 ? pixErodeGray(gray.get(), sz, sz)
                                           : pixDilateGray(gray.get(), sz, sz));
            if (morph) {
                copy_resolution(morph.get(), current.get());
                current = std::move(morph);
            }
        }
    }

    return current;
}

PixPtr render_transformed_page(PDFDoc& doc, const RenderRequestParams& params, int* used_dpi) {
    const int dpi = clamped_page_dpi(doc, params.source_page, params.dpi, params.max_dim);
    if (used_dpi != nullptr) {
        *used_dpi = dpi;
    }
    PixPtr raw = params.grayscale ? OcrRuntime::render_page_gray(doc, params.source_page, dpi)
                                  : OcrRuntime::render_page_rgb(doc, params.source_page, dpi);
    if (!raw) {
        return nullptr;
    }
    PixPtr transformed = apply_geometric_transforms(raw.get(), params.split, params.transform);
    if (!transformed) {
        return nullptr;
    }
    if (params.apply_cleanup) {
        PixPtr cleaned = apply_scan_cleanup(transformed.get(), params.cleanup);
        if (cleaned) {
            transformed = std::move(cleaned);
        }
    }
    return transformed;
}

PixPtr clip_normalized_rect(Pix* transformed_pix, const ocr_project::NormalizedRect& rect) {
    if (transformed_pix == nullptr) {
        return nullptr;
    }
    const int w = pixGetWidth(transformed_pix);
    const int h = pixGetHeight(transformed_pix);
    if (w <= 0 || h <= 0) {
        return nullptr;
    }
    const int x0 = std::clamp(static_cast<int>(std::floor(rect.x * w)), 0, std::max(0, w - 1));
    const int y0 = std::clamp(static_cast<int>(std::floor(rect.y * h)), 0, std::max(0, h - 1));
    const int x1 = std::clamp(static_cast<int>(std::ceil((rect.x + rect.w) * w)), x0 + 1, w);
    const int y1 = std::clamp(static_cast<int>(std::ceil((rect.y + rect.h) * h)), y0 + 1, h);
    BOX* box = boxCreate(x0, y0, std::max(1, x1 - x0), std::max(1, y1 - y0));
    PixPtr cropped(pixClipRectangle(transformed_pix, box, nullptr));
    boxDestroy(&box);
    if (cropped) {
        copy_resolution(cropped.get(), transformed_pix);
    }
    return cropped;
}

bool encode_pix_to_file(Pix* pix, const std::string& format, int jpeg_quality,
                        const fs::path& out_file, std::string& content_type_out, int& width_out,
                        int& height_out) {
    images::Bitmap bitmap;
    if (!pix_to_bitmap(pix, bitmap)) {
        return false;
    }
    width_out = bitmap.width;
    height_out = bitmap.height;

    bool use_png = (format == "png");
    if (format == "auto") {
        use_png = images::few_colours(bitmap);
    }

    std::string encoded;
    if (use_png) {
        encoded = images::encode_png(bitmap);
        content_type_out = "image/png";
    } else {
        encoded = images::encode_jpeg(bitmap, std::clamp(jpeg_quality, 1, 100));
        content_type_out = "image/jpeg";
    }
    if (encoded.empty()) {
        return false;
    }
    std::error_code ec;
    if (!out_file.parent_path().empty()) {
        fs::create_directories(out_file.parent_path(), ec);
    }
    std::ofstream out(out_file, std::ios::binary | std::ios::trunc);
    out.write(encoded.data(), static_cast<std::streamsize>(encoded.size()));
    return static_cast<bool>(out);
}

bool detect_skew_angle(Pix* gray_pix, double& skew_deg_out, double& confidence_out) {
    skew_deg_out = 0.0;
    confidence_out = 0.0;
    if (gray_pix == nullptr) {
        return false;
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
    PixPtr bin(pixConvertTo1(gray.get(), 160));
    if (!bin) {
        return false;
    }
    l_float32 angle = 0.0f;
    l_float32 conf = 0.0f;
    if (pixFindSkew(bin.get(), &angle, &conf) != 0) {
        return true;  // clean zero result when no lines exist
    }
    confidence_out = static_cast<double>(conf);
    if (conf >= 2.0f && std::fabs(angle) >= 0.25f) {
        skew_deg_out = std::clamp(static_cast<double>(angle), -15.0, 15.0);
    }
    return true;
}

bool detect_gutter_split(Pix* gray_pix, bool vertical, double& ratio_out, double& confidence_out) {
    ratio_out = 0.5;
    confidence_out = 0.0;
    if (gray_pix == nullptr) {
        return false;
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
    const int w = pixGetWidth(gray.get());
    const int h = pixGetHeight(gray.get());
    if (w < 32 || h < 32) {
        return true;
    }

    // Measure text-line edge/ink activity along each column (vertical split) or row (horizontal
    // split). Real book gutters have either a bright white margin strip or a smooth dark spine
    // shadow, both characterized by very low local horizontal/vertical stroke transitions compared
    // to printed text blocks.
    const int axis_len = vertical ? w : h;
    const int cross_len = vertical ? h : w;
    const int cross_lo = static_cast<int>(cross_len * 0.1);
    const int cross_hi = std::max(cross_lo + 1, static_cast<int>(cross_len * 0.9));

    const l_uint32* data = pixGetData(gray.get());
    const int wpl = pixGetWpl(gray.get());

    std::vector<double> activity(static_cast<std::size_t>(axis_len), 0.0);
    for (int i = 1; i < axis_len - 1; ++i) {
        double transitions = 0.0;
        double ink = 0.0;
        int prev_val = 255;
        for (int j = cross_lo; j < cross_hi; ++j) {
            const int x = vertical ? i : j;
            const int y = vertical ? j : i;
            const int v =
                static_cast<int>(GET_DATA_BYTE(data + static_cast<std::size_t>(y) * wpl, x));
            if (j > cross_lo) {
                const int diff = std::abs(v - prev_val);
                if (diff > 28) {
                    transitions += 1.0;
                }
            }
            if (v < 160) {
                ink += 1.0;
            }
            prev_val = v;
        }
        const double span = static_cast<double>(cross_hi - cross_lo);
        activity[static_cast<std::size_t>(i)] = (transitions * 3.0 + ink * 0.25) / span;
    }

    // Smooth with a small window (~1.5% of axis length) so individual speckles don't distort
    // valley.
    const int win = std::max(2, axis_len / 80);
    const int lo =
        std::clamp(static_cast<int>(std::floor(axis_len * 0.35)), win, axis_len - win - 1);
    const int hi = std::clamp(static_cast<int>(std::ceil(axis_len * 0.65)), lo + 1, axis_len - win);

    double best_score = 1e9;
    int best_idx = axis_len / 2;
    double avg_outside = 0.0;
    int outside_count = 0;
    for (int i = std::max(1, axis_len / 10); i < axis_len - axis_len / 10; ++i) {
        if (i < lo || i > hi) {
            avg_outside += activity[static_cast<std::size_t>(i)];
            ++outside_count;
        }
    }
    avg_outside = outside_count > 0 ? avg_outside / outside_count : 0.0;

    for (int i = lo; i <= hi; ++i) {
        double sum = 0.0;
        for (int k = -win; k <= win; ++k) {
            sum += activity[static_cast<std::size_t>(i + k)];
        }
        const double mean = sum / static_cast<double>(2 * win + 1);
        // Gentle preference for center when valley is completely flat.
        const double dist_center = std::fabs(static_cast<double>(i) / axis_len - 0.5);
        const double score = mean + dist_center * 0.02;
        if (score < best_score) {
            best_score = score;
            best_idx = i;
        }
    }

    if (avg_outside > 0.01) {
        const double valley = std::max(0.0, best_score);
        confidence_out = std::clamp(1.0 - (valley / (avg_outside + 1e-6)), 0.0, 1.0);
        if (confidence_out >= 0.15) {
            ratio_out = std::clamp(static_cast<double>(best_idx) / static_cast<double>(axis_len),
                                   0.35, 0.65);
        }
    }
    return true;
}

}  // namespace mfbe::pdf_reader
