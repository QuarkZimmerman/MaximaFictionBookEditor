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

struct InteractiveRecognizeResult {
    bool ok = false;
    std::string text;
    std::string detected_lang;
    double mean_conf = 0.0;
    std::vector<ocr_project::OcrUncertainWord> uncertain_words;
    std::string error_code;
    std::string error_message;
};

struct InteractiveEmbeddedResult {
    bool ok = false;
    bool available = false;
    std::string text;
    std::string detected_lang;
};

struct InteractiveLayoutArea {
    std::string type;  // "text" | "image" | "ignored"
    ocr_project::NormalizedRect rect{};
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

    // Offline page layout segmentation (`InitForAnalysePage` + `AnalyseLayout`). Never emits
    // sectionTitle = true.
    std::vector<InteractiveLayoutArea> analyze_layout(Pix* rgb_or_gray_pix,
                                                      bool mark_headers_footers_ignored);

    // Runs visual OCR on a normalized `rect` of an already-transformed (and cleaned) 8-bit gray
    // page Pix, masking overlapping `ignored_masks` with solid white before recognition.
    InteractiveRecognizeResult recognize_area(
        Pix* transformed_gray_pix, int dpi, const ocr_project::NormalizedRect& rect,
        const std::vector<ocr_project::NormalizedRect>& ignored_masks,
        const std::string& requested_language);

    // Pulls embedded PDF text words falling inside `rect` (and outside `ignored_masks`) after
    // mapping Poppler word boxes through `split` and `transform`.
    InteractiveEmbeddedResult extract_embedded_text(
        PDFDoc& doc, int source_page, const ocr_project::OcrPageSplit& split,
        const ocr_project::OcrPageTransform& transform, const ocr_project::NormalizedRect& rect,
        const std::vector<ocr_project::NormalizedRect>& ignored_masks);

    // Best-effort FB2 ISO language code detection from already-extracted UTF-8 text.
    std::string guess_text_language(const std::string& text) const;

private:
    static constexpr std::size_t kMaxCachedApis = 4;

    tesseract::TessBaseAPI* get_or_create_api(const std::string& lang_spec);
    tesseract::TessBaseAPI* get_or_create_osd_api();
    void clear_caches();

    OcrOptions options_;
    std::filesystem::path out_folder_;
    std::unique_ptr<OcrRuntime> runtime_;
    std::list<std::pair<std::string, std::unique_ptr<tesseract::TessBaseAPI>>> api_lru_;
    std::unique_ptr<tesseract::TessBaseAPI> osd_api_;
};

}  // namespace mfbe::pdf_reader
