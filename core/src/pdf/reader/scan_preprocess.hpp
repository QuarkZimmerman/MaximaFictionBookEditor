// Feature 025 (T011, T050, T061, T067; contracts/pdf-reader-interactive.md §2.1–§2.4, §2.8):
// Non-destructive scan preprocessing pipeline (rotate, split slice, fine skew, margin crop,
// Leptonica cleanup filters), auto-deskew/auto-split detectors, and JPEG/PNG image encoding.
#pragma once

#include "pdf/reader/ocr.hpp"

#include <mfbe/ocr_project.hpp>

#include <filesystem>
#include <string>

class PDFDoc;

namespace mfbe::pdf_reader {

struct RenderRequestParams {
    int source_page = 1;
    int dpi = 150;
    int max_dim = 2400;
    bool grayscale = false;
    ocr_project::OcrPageSplit split{};
    ocr_project::OcrPageTransform transform{};
    ocr_project::OcrScanCleanup cleanup{};
    bool apply_cleanup = true;
};

// Computes a Poppler render DPI clamped so neither dimension of `source_page` exceeds `max_dim`
// (and pixel area stays within safe worker memory bounds).
int clamped_page_dpi(PDFDoc& doc, int source_page, int requested_dpi, int max_dim);

// Applies the normative non-destructive geometric transform pipeline to `raw_pix`:
//   1) Orthogonal rotation (`pixRotateOrth` by `transform.rotation_cw`)
//   2) Split slice (`pixClipRectangle` by `split.kind` / `split.ratio`)
//   3) Fine skew rotation (`pixRotate` by `transform.skew_deg`, white fill)
//   4) Margin crop (`pixClipRectangle` by `transform.crop`)
// Returns a newly owned Pix (never mutates `raw_pix`).
PixPtr apply_geometric_transforms(Pix* raw_pix, const ocr_project::OcrPageSplit& split,
                                  const ocr_project::OcrPageTransform& transform);

// Applies non-destructive scan cleanup filters to an 8-bit grayscale or 32-bit RGB Pix in
// normative order: invert -> backgroundNorm -> despeckle -> brightness/contrast.
PixPtr apply_scan_cleanup(Pix* pix, const ocr_project::OcrScanCleanup& cleanup);

// Renders `source_page` from `doc` through the full geometric + optional cleanup pipeline.
PixPtr render_transformed_page(PDFDoc& doc, const RenderRequestParams& params,
                               int* used_dpi = nullptr);

// Clips a normalized rectangle `[0..1]` out of `transformed_pix`.
PixPtr clip_normalized_rect(Pix* transformed_pix, const ocr_project::NormalizedRect& rect);

// Encodes an 8-bit or 32-bit Pix to JPEG, PNG, or "auto" (PNG for <=256 colors, JPEG otherwise)
// and writes the bytes to `out_file`.
bool encode_pix_to_file(Pix* pix, const std::string& format, int jpeg_quality,
                        const std::filesystem::path& out_file, std::string& content_type_out,
                        int& width_out, int& height_out);

// Detects skew angle in degrees via Leptonica `pixFindSkew`. Sets `skew_deg_out = 0.0` when
// confidence < 2.0 or |angle| < 0.25.
bool detect_skew_angle(Pix* gray_pix, double& skew_deg_out, double& confidence_out);

// Detects the clearest vertical (`vertical = true`) or horizontal (`vertical = false`) gutter
// split position inside `[0.35, 0.65]`, falling back to `0.5`.
bool detect_gutter_split(Pix* gray_pix, bool vertical, double& ratio_out, double& confidence_out);

}  // namespace mfbe::pdf_reader
