// Feature 029 (T027, T032; US4, US5): Shared Leptonica geometric OCR typography engine
// (leading bullet detection/masking, horizontal-shear italic, distance-transform bold,
// line-relative superscript/subscript, conservative title/subtitle layout roles, and per-font
// training calibration). Linked strictly into `mfbe-pdf-reader`, never `mfbe_core`.
#pragma once

#include "pdf/reader/ocr.hpp"

#include <mfbe/ocr_project.hpp>

#include <optional>
#include <string>
#include <utility>
#include <vector>

struct Pix;

namespace mfbe::pdf_reader {

struct DetectedLeadingBullet {
    int x = 0;
    int y = 0;
    int w = 0;
    int h = 0;
    int line_y0 = 0;
    int line_y1 = 0;
    int next_x = 0;
};

struct BulletMaskResult {
    PixPtr masked_gray;
    std::vector<DetectedLeadingBullet> bullets;
};

struct TypographyOptions {
    bool detect_inline_styles = true;  // Bold & Italic
    bool detect_scripts = true;        // Superscript & Subscript
    std::optional<ocr_project::OcrFontStyleCalibration> calibration;
};

struct TypographySymbolBox {
    int utf16_start = 0;
    int utf16_end = 0;
    std::string text;
    int x1 = 0;
    int y1 = 0;
    int x2 = 0;
    int y2 = 0;
};

struct TypographyWordBox {
    int utf16_start = 0;
    int utf16_end = 0;
    std::string text;
    int x1 = 0;
    int y1 = 0;
    int x2 = 0;
    int y2 = 0;
    int line_index = 0;
    std::vector<TypographySymbolBox> symbols;
};

struct TypographyLineBox {
    int x1 = 0;
    int y1 = 0;
    int x2 = 0;
    int y2 = 0;
    int baseline_y = 0;  // 0 if unknown; estimated from non-descender symbols when <= 0
};

struct WordStyleFlags {
    bool bold = false;
    bool italic = false;
    bool sup = false;
    bool sub = false;
};

struct LayoutAreaMetrics {
    std::string type;  // "text" | "image" | "ignored"
    ocr_project::NormalizedRect rect{};
    std::string semantic_role = "body";
    double median_line_height_px = 0.0;
    int line_count = 0;
};

struct TrainingLineStyleInput {
    std::string text;
    std::vector<ocr_project::OcrInlineStyleSpan> styles;
};

// Geometrically detects solid round/square leading list bullets on 8-bit grayscale scan crops or
// pages, masks them to white (255) on a cloned Pix so Tesseract LSTM recognizes the first word
// cleanly, and returns their pixel bounding boxes for line-level `• ` prepending.
BulletMaskResult detect_and_mask_leading_bullets(Pix* gray, int dpi);

// Computes normalized inline style spans (`italic`, `bold`, `sup`, `sub` in UTF-16 offsets) for a
// Manual OCR area from its grayscale crop and Tesseract line/word/symbol geometry.
std::vector<ocr_project::OcrInlineStyleSpan> detect_inline_styles_for_area(
    Pix* crop_gray, const std::vector<TypographyLineBox>& lines,
    const std::vector<TypographyWordBox>& words, const TypographyOptions& opts, int text_utf16_len);

// Computes per-word geometric `bold`, `italic`, `sup`, and `sub` flags for automatic PDF OCR pages.
std::vector<WordStyleFlags> detect_word_styles_for_page(Pix* page_gray,
                                                        const std::vector<TypographyLineBox>& lines,
                                                        const std::vector<TypographyWordBox>& words,
                                                        const TypographyOptions& opts);

// Conservatively classifies text areas as `heading1`, `heading2`, `subtitle`, or `body` from
// page-relative line heights and centering when `detect_titles` is true.
void classify_layout_semantic_roles(Pix* page_gray, std::vector<LayoutAreaMetrics>& areas,
                                    bool detect_titles);

// Measures per-font slant, stroke-width, and script ratios from confirmed training line crops that
// carry inline style annotations (`styles[]`) relative to unstyled host-line baselines.
std::optional<ocr_project::OcrFontStyleCalibration> compute_font_style_calibration(
    const std::vector<std::pair<Pix*, TrainingLineStyleInput>>& lines);

}  // namespace mfbe::pdf_reader
