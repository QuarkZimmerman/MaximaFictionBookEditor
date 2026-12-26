// Feature 025 (T037, T061, T067; contracts/pdf-reader-interactive.md §2.2, §2.5–§2.7):
// Persistent Tesseract LRU engine + single-area OCR, layout analysis, orientation detection,
// and embedded PDF text extraction for mfbe-pdf-reader --interactive.
#pragma once

#include "pdf/reader/ocr.hpp"

#include <mfbe/ocr_project.hpp>

#include <filesystem>
#include <list>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

class PDFDoc;

namespace tesseract {
class TessBaseAPI;
}

namespace mfbe::pdf_reader {

struct InteractiveLanguageIssue {
    std::string kind;    // "missing" | "disabled"
    std::string source;  // "explicit" | "auto"
    std::string code;
    std::string detected_script;
    std::vector<std::string> candidate_codes;
};

struct InteractiveProjectFontSpec {
    std::string id;
    std::string path;
    std::string base_lang;
    std::optional<ocr_project::OcrFontStyleCalibration> style_calibration;
};

struct InteractiveRecognizeOptions {
    std::string requested_language = "auto";
    std::string project_font_path;
    std::string project_font_base_lang;
    std::vector<InteractiveProjectFontSpec> project_fonts;
    // Per-base-language project default trained fonts substituted into Auto mode candidates so
    // enabling a Russian trained default font never drops English or other enabled languages.
    std::vector<InteractiveProjectFontSpec> auto_default_fonts;
    std::string user_words_file;
    bool ignore_detected_script_mismatch = false;
    std::vector<std::string> enabled_languages;
    bool detect_inline_styles = true;
    bool detect_scripts = true;
    std::optional<ocr_project::OcrFontStyleCalibration> style_calibration;
};

struct InteractiveRecognizeResult {
    bool ok = false;
    std::string text;
    std::string detected_lang;
    std::string used_pack;
    std::string used_base_lang;
    double mean_conf = 0.0;
    std::vector<ocr_project::OcrUncertainWord> uncertain_words;
    std::vector<ocr_project::OcrInlineStyleSpan> styles;
    std::optional<InteractiveLanguageIssue> language_issue;
    std::string error_code;
    std::string error_message;
};

struct InteractiveEmbeddedResult {
    bool ok = false;
    bool available = false;
    std::string text;
    std::string detected_lang;
    std::vector<ocr_project::OcrInlineStyleSpan> styles;
};

struct InteractiveLayoutArea {
    std::string type;  // "text" | "image" | "ignored"
    ocr_project::NormalizedRect rect{};
    std::string semantic_role = "body";
};

struct InteractiveExtractedLine {
    std::string id;
    std::string image_file;
    ocr_project::NormalizedRect rect{};
    int width_px = 0;
    int height_px = 0;
    std::string raw_ocr_text;
};

class InteractiveOcrEngine {
public:
    InteractiveOcrEngine(OcrOptions options, std::filesystem::path out_folder);
    ~InteractiveOcrEngine();
    InteractiveOcrEngine(const InteractiveOcrEngine&) = delete;
    InteractiveOcrEngine& operator=(const InteractiveOcrEngine&) = delete;

    // Replaces OCR configuration (settings.changed mid-session), re-staging tessdata and clearing
    // the bounded TessBaseAPI LRU cache.
    void reconfigure(OcrOptions options);

    // Ensures tessdata is staged lazily on first OCR/OSD call.
    bool ensure_initialized();

    // Detects upright clockwise rotation delta (0/90/180/270) via Tesseract OSD.
    bool detect_orientation(Pix* gray_pix, int& delta_cw_out, double& confidence_out);

    // Offline page layout segmentation (`InitForAnalysePage` + `AnalyseLayout`), plus optional
    // conservative Title/Subtitle role classification (Feature 029).
    std::vector<InteractiveLayoutArea> analyze_layout(Pix* rgb_or_gray_pix,
                                                      bool mark_headers_footers_ignored,
                                                      bool detect_titles = true);

    // Runs visual OCR on a normalized `rect` of an already-transformed (and cleaned) 8-bit gray
    // page Pix, masking overlapping `ignored_masks` with solid white before recognition.
    InteractiveRecognizeResult recognize_area(
        Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& rect,
        const std::vector<ocr_project::NormalizedRect>& ignored_masks,
        const std::string& requested_language);

    InteractiveRecognizeResult recognize_area(
        Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& rect,
        const std::vector<ocr_project::NormalizedRect>& ignored_masks,
        const InteractiveRecognizeOptions& opts);

    // Pulls embedded PDF text words falling inside `rect` (and outside `ignored_masks`) after
    // mapping Poppler word boxes through `split` and `transform`.
    InteractiveEmbeddedResult extract_embedded_text(
        PDFDoc& doc, int source_page, const ocr_project::OcrPageSplit& split,
        const ocr_project::OcrPageTransform& transform, const ocr_project::NormalizedRect& rect,
        const std::vector<ocr_project::NormalizedRect>& ignored_masks);

    // Best-effort FB2 ISO language code detection from already-extracted UTF-8 text.
    std::string guess_text_language(const std::string& text) const;

    // Extracts individual text-line 8-bit grayscale PNG crops inside `area_rect` using layout-only
    // segmentation (`InitForAnalysePage` + `PSM_AUTO_ONLY` + `GetTextlines`), working even when
    // recognition fails completely. Optional raw `PSM_SINGLE_LINE` prefill never uses word lists
    // or post-OCR substitutions.
    std::vector<InteractiveExtractedLine> extract_training_lines(
        Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& area_rect,
        const std::vector<ocr_project::NormalizedRect>& ignored_masks,
        const std::filesystem::path& scratch_root, const std::string& out_dir_rel,
        const std::string& line_id_prefix, const std::string& prefill_language,
        const std::string& prefill_project_font_path);

    // Creates or updates one manual line crop PNG snapshot from a normalized rectangle.
    bool crop_training_line(Pix* transformed_gray_pix, int dpi,
                            const ocr_project::NormalizedRect& line_rect,
                            const std::vector<ocr_project::NormalizedRect>& ignored_masks,
                            const std::filesystem::path& scratch_root,
                            const std::string& out_file_rel, const std::string& line_id,
                            const std::string& prefill_language,
                            const std::string& prefill_project_font_path,
                            InteractiveExtractedLine& out_line, std::string& error_out);

private:
    std::string prefill_raw_single_line(Pix* line_gray_pix, int dpi,
                                        const std::string& prefill_language,
                                        const std::string& prefill_project_font_path);
    static constexpr std::size_t kMaxCachedApis = 4;

    tesseract::TessBaseAPI* get_or_create_api(const std::string& lang_spec,
                                              const std::string& user_words_file = {});
    std::string stage_project_font(const std::string& project_font_path);
    tesseract::TessBaseAPI* get_or_create_osd_api();
    void clear_caches();

    OcrOptions options_;
    std::filesystem::path out_folder_;
    std::unique_ptr<OcrRuntime> runtime_;
    std::list<std::pair<std::string, std::unique_ptr<tesseract::TessBaseAPI>>> api_lru_;
    std::unordered_map<std::string, std::pair<std::string, std::uint64_t>> staged_project_fonts_;
    std::unique_ptr<tesseract::TessBaseAPI> osd_api_;
};

}  // namespace mfbe::pdf_reader
