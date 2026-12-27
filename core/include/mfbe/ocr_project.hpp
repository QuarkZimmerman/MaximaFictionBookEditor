// Feature 025 (Interactive Manual OCR Editor Mode): core domain types, .fb2ocr XML/ZIP archive
// interfaces, persistent interactive worker, session registry, and FB2 assembler declarations.
#pragma once

#include <mfbe/document.hpp>
#include <mfbe/ocr_accuracy.hpp>

#include <nlohmann/json.hpp>

#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace mfbe::ocr_project {

inline constexpr int kProjectSchemaVersion = 4;

// Generates an order-independent lowercase RFC 4122 UUID v4 for page IDs and image assets.
std::string generate_page_uuid();

struct NormalizedRect {
    double x = 0.0;
    double y = 0.0;
    double w = 0.0;
    double h = 0.0;
};

struct OcrCropMargins {
    double left = 0.0;
    double top = 0.0;
    double right = 0.0;
    double bottom = 0.0;
};

struct OcrPageSplit {
    // "none" | "verticalLeft" | "verticalRight" | "horizontalTop" | "horizontalBottom"
    std::string kind = "none";
    double ratio = 0.5;
};

struct OcrPageTransform {
    int rotation_cw = 0;    // 0 | 90 | 180 | 270
    double skew_deg = 0.0;  // -15.0 .. +15.0
    OcrCropMargins crop{};
};

struct OcrScanCleanup {
    bool background_norm = false;
    bool despeckle = false;
    int brightness = 0;  // -50 .. +50
    int contrast = 0;    // -50 .. +50
    bool invert = false;
    bool adaptive_binarize = false;
    int binarize_threshold = 0;  // -50 .. +50 (maps to Sauvola factor 0.55 .. 0.10)
    int stroke_weight = 0;       // -2 .. +2 (-2/-1 thin ink, +1/+2 thicken ink)
};

struct OcrUncertainWord {
    int start = 0;  // UTF-16 code unit offset in OcrAreaRecognition::text
    int end = 0;
    int conf = 0;  // 0 .. 100 (< 75 considered uncertain)
    std::optional<NormalizedRect> box;
};

struct OcrInlineStyleSpan {
    int start = 0;      // inclusive UTF-16 code unit offset
    int end = 0;        // exclusive UTF-16 code unit offset (> start)
    std::string style;  // "italic" | "bold" | "sup" | "sub"
};

struct OcrAreaRecognition {
    std::string text;
    std::string source = "ocr";  // "ocr" | "embedded" | "manual"
    std::string detected_lang;   // FB2 ISO language code (e.g. "en", "ru")
    bool user_edited = false;
    bool stale = false;
    std::vector<OcrUncertainWord> uncertain_words;
    std::vector<OcrInlineStyleSpan> styles;
};

struct OcrPageArea {
    std::string id;
    std::string type =
        "text";  // "text" | "image" | "ignored" (legacy "notes" migrates to text+note)
    NormalizedRect rect{};
    int order = 0;                  // 1..K for non-ignored areas; 0 for ignored
    std::string language = "auto";  // "auto" or Tesseract pack code
    bool section_title = false;     // legacy compat mirror of heading1/2/3 semantic roles
    std::string semantic_role =
        "body";  // "body"|"heading1"|"heading2"|"heading3"|"subtitle"|"cite"|"epigraph"|"poem"|"note"
    bool role_user_edited = false;    // prevents Auto-Analyze from overwriting user role edits
    bool apply_page_cleanup = false;  // image areas only
    std::optional<OcrAreaRecognition> recognition;
};

struct OcrProjectSource {
    std::string id;                              // stable id within project, e.g. "s_1", "s_2"
    std::string entry;                           // ZIP path inside archive, e.g. "sources/s_1.pdf"
    std::string file_name;                       // original user-facing filename
    std::string media_type = "application/pdf";  // MIME type (application/pdf, image/tiff, ...)
    int page_count = 1;                          // physical pages/frames inside this source (>= 1)
};

struct OcrEmbeddedWord {
    double x = 0.0;  // normalized [0..1] in upright raw PNG page space
    double y = 0.0;
    double w = 0.0;
    double h = 0.0;
    int block = 0;
    int para = 0;
    int line = 0;
    std::string text;
    bool space_after = true;
    bool italic = false;
    bool bold = false;
    bool sup = false;
    bool sub = false;
};

struct OcrPageEmbeddedText {
    std::vector<OcrEmbeddedWord> words;
};

struct OcrLogicalPage {
    std::string id;           // order-independent UUID v4
    std::string image_entry;  // ZIP path, e.g. "pages/<uuid>.png"
    std::string text_entry;   // optional ZIP path, e.g. "pages/<uuid>.text.json"
    int width_px = 0;         // pixel width of the page PNG
    int height_px = 0;        // pixel height of the page PNG
    int dpi = 300;            // nominal resolution in DPI
    std::string source_id;    // legacy optional metadata
    int source_page = 1;      // legacy optional metadata
    OcrPageSplit split{};     // always "none" in schema v2 (splits create independent pages)
    OcrPageTransform transform{};
    OcrScanCleanup cleanup{};
    bool ignored = false;
    bool has_embedded_text = false;
    std::vector<OcrPageArea> areas;
};

struct OcrCoverTarget {
    std::string kind = "page";  // "page" | "area"
    std::string page_id;
    std::string area_id;  // non-empty iff kind == "area"
    bool apply_page_cleanup = false;
};

struct OcrTrainingSampleLine {
    std::string id;                  // unique line ID within font ("ln_...")
    std::string page_id;             // optional source page UUID
    std::string area_id;             // optional source area ID
    NormalizedRect rect{};           // normalized crop box in page space [0..1]
    std::string image_entry;         // archive path "fonts/<font-id>/lines/<line-id>.png" (STORE)
    std::string text;                // UTF-8 single-line ground truth
    std::string raw_ocr_text;        // initial raw OCR guess (no substitutions)
    std::string status = "pending";  // "pending" | "confirmed" | "excluded"
    bool manual_crop = false;
    std::vector<OcrInlineStyleSpan> styles;
};

struct OcrFontStyleCalibration {
    std::optional<double> normal_slant_deg;
    std::optional<double> italic_slant_deg;
    std::optional<double> italic_slant_threshold_deg;  // clamped [4.5, 14.0]
    std::optional<double> normal_stroke_width_px;
    std::optional<double> bold_stroke_width_px;
    std::optional<double> bold_stroke_ratio;        // clamped [1.15, 1.75]
    std::optional<double> sup_max_height_ratio;     // clamped [0.45, 0.80]
    std::optional<double> sup_baseline_lift_ratio;  // clamped [0.12, 0.45]
    std::optional<double> sub_max_height_ratio;     // clamped [0.45, 0.80]
    std::optional<double> sub_baseline_drop_ratio;  // clamped [0.08, 0.35]
    bool has_sample_counts = false;
    int count_normal = 0;
    int count_italic = 0;
    int count_bold = 0;
    int count_sup = 0;
    int count_sub = 0;
};

struct OcrTrainingIterationRecord {
    int iteration = 1;
    std::string timestamp;              // ISO-8601 UTC
    std::string started_from = "base";  // "base" | "previous"
    std::string preset = "standard";    // "quick" | "standard" | "thorough"
    int steps_run = 0;
    int train_lines = 0;
    int eval_lines = 0;
    double baseline_cer = -1.0;
    double trained_cer = -1.0;
};

struct OcrProjectTrainedFont {
    std::string id;             // immutable project-unique ID ("pf_<hex>")
    std::string name;           // display name (trimmed, 1..64 chars, case-insensitively unique)
    std::string base_language;  // Tesseract base pack code (e.g. "rus", "eng")
    std::string model_entry;    // empty until accepted; then "fonts/<id>.traineddata" (DEFLATE)
    bool has_model = false;
    int iteration = 0;
    double baseline_cer = -1.0;
    double trained_cer = -1.0;
    std::vector<OcrTrainingSampleLine> samples;
    std::vector<OcrTrainingIterationRecord> history;
    std::optional<OcrFontStyleCalibration> style_calibration;
};

struct OcrProjectDocument {
    int schema_version = kProjectSchemaVersion;
    std::string source_file_name;  // project/primary source display name (e.g. PDF name or folder)
    int source_page_count = 0;     // total physical pages across all sources
    std::vector<OcrProjectSource> sources;
    std::vector<OcrLogicalPage> pages;
    std::optional<OcrCoverTarget> cover;
    std::string description_xml;
    std::vector<OcrProjectTrainedFont> trained_fonts;
    std::string default_trained_font_id;
    // Per-base-language default trained fonts (at most one per base_language) substituted into
    // `Auto` recognition without dropping other enabled languages.
    std::vector<std::string> default_trained_font_ids;
    std::string default_language;
    OcrProjectAccuracyConfig accuracy{};
};

// JSON conversion helpers matching contracts/rpc-api.md & data-model.md.
nlohmann::json to_json(const OcrProjectDocument& doc);
OcrProjectDocument project_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrAreaRecognition& rec);
OcrAreaRecognition recognition_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrPageArea& area);
OcrPageArea area_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrLogicalPage& page);
OcrLogicalPage page_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrTrainingSampleLine& line);
OcrTrainingSampleLine training_sample_line_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrTrainingIterationRecord& rec);
OcrTrainingIterationRecord training_iteration_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrProjectTrainedFont& font);
OcrProjectTrainedFont trained_font_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrInlineStyleSpan& span);
nlohmann::json to_json(const OcrFontStyleCalibration& cal);
OcrFontStyleCalibration style_calibration_from_json(const nlohmann::json& j);

bool is_valid_semantic_role(std::string_view role);
bool is_heading_semantic_role(std::string_view role);
bool is_valid_inline_style(std::string_view style);
int utf16_length(std::string_view utf8);
void normalize_inline_styles(std::vector<OcrInlineStyleSpan>& styles, int text_utf16_len);
void normalize_style_calibration(OcrFontStyleCalibration& cal);

// Validates that every project trained font has a non-empty, case-insensitively unique name.
bool validate_project_font_names(const OcrProjectDocument& doc, std::string& error_out);

// Per-page embedded text sidecar (`pages/<uuid>.text.json`) persistence, physical split remapping,
// and region extraction honoring non-destructive rotation/skew/crop and ignored masks.
nlohmann::json to_json(const OcrPageEmbeddedText& embedded);
OcrPageEmbeddedText embedded_text_from_json(const nlohmann::json& j);
bool save_page_embedded_text(const std::filesystem::path& path, const OcrPageEmbeddedText& embedded,
                             std::string& error_out);
bool load_page_embedded_text(const std::filesystem::path& path, OcrPageEmbeddedText& out,
                             std::string& error_out);

struct SplitEmbeddedTextResult {
    OcrPageEmbeddedText first;
    OcrPageEmbeddedText second;
};
SplitEmbeddedTextResult split_embedded_text(const OcrPageEmbeddedText& src,
                                            const OcrPageTransform& transform,
                                            std::string_view axis, double ratio);

struct ExtractedEmbeddedArea {
    std::string text;
    std::vector<OcrInlineStyleSpan> styles;
};

ExtractedEmbeddedArea extract_embedded_text_and_styles_for_rect(
    const OcrPageEmbeddedText& src, const OcrPageTransform& transform, const NormalizedRect& rect,
    const std::vector<NormalizedRect>& ignored_masks);

std::string extract_embedded_text_for_rect(const OcrPageEmbeddedText& src,
                                           const OcrPageTransform& transform,
                                           const NormalizedRect& rect,
                                           const std::vector<NormalizedRect>& ignored_masks);

nlohmann::json to_json(const OcrInlineStyleSpan& span);
nlohmann::json to_json(const OcrFontStyleCalibration& cal);
OcrFontStyleCalibration style_calibration_from_json(const nlohmann::json& j);
void normalize_inline_styles(std::vector<OcrInlineStyleSpan>& styles, int text_utf16_len);

// Sanitizes / clamps numeric ranges and invariants on a project document in place.
void normalize_project(OcrProjectDocument& doc);

// XML serialization / hardened libxml2 (XML_PARSE_NONET) parsing for project.xml.
struct XmlParseResult {
    bool ok = false;
    bool unsupported_version = false;
    int loaded_schema_version = 0;
    OcrProjectDocument project;
    std::string error;
};

std::string serialize_project_xml(const OcrProjectDocument& doc);
XmlParseResult parse_project_xml(std::string_view xml_bytes);

// .fb2ocr ZIP archive sniffing, hostile-archive inspection, extraction, and atomic streaming save.
struct ArchiveOpenResult {
    bool ok = false;
    bool unsupported_version = false;
    int loaded_schema_version = 0;
    OcrProjectDocument project;
    // Maps each page.id -> extracted PNG path (`<extract_dir>/pages/<uuid>.png`).
    std::map<std::string, std::filesystem::path> extracted_pages;
    // Maps page.id -> extracted embedded text JSON (`<extract_dir>/pages/<uuid>.text.json`).
    std::map<std::string, std::filesystem::path> extracted_texts;
    // Maps font.id -> extracted .traineddata path (`<extract_dir>/fonts/<font-id>.traineddata`).
    std::map<std::string, std::filesystem::path> extracted_fonts;
    // Maps "<font-id>/<line-id>" -> extracted line PNG
    // (`<extract_dir>/fonts/<font-id>/lines/<line-id>.png`).
    std::map<std::string, std::filesystem::path> extracted_training_lines;
    std::string error;
};

// True if `path` is a valid .fb2ocr archive (has project.xml + at least one `pages/*.png` entry or
// legacy embedded source entry, and no .fb2/.fbd entries).
bool is_ocr_project_archive(const std::filesystem::path& path);

// Validates ZIP/XML limits, parses project.xml, and extracts every page PNG (verifying PNG magic
// and CRC/size bounds) and optional `.text.json` sidecar into `extract_dir`.
ArchiveOpenResult open_ocr_project_archive(const std::filesystem::path& archive_path,
                                           const std::filesystem::path& extract_dir);

using SaveProgressFn = std::function<void(std::uint64_t done_bytes, std::uint64_t total_bytes)>;
using SaveCancelFn = std::function<bool()>;

// Atomically writes a self-contained schema v2 .fb2ocr archive (deflated project.xml + STORE page
// PNGs + deflated `.text.json` sidecars for pages currently in `project.pages`). For each PNG,
// prefers zero-copy 64 KiB raw pass-through from `previous_archive_path` when an identical STORE
// entry already exists (safe because page image_entry UUIDs are immutable once created); otherwise
// streams from `assets_root / entry`.
bool save_ocr_project_archive(const std::filesystem::path& target_path,
                              const OcrProjectDocument& project,
                              const std::filesystem::path& assets_root,
                              const std::optional<std::filesystem::path>& previous_archive_path,
                              std::string& error_out, std::uint64_t& bytes_written_out,
                              const SaveProgressFn& on_progress = {},
                              const SaveCancelFn& is_cancelled = {});

// FB2 2.1 assembly options & results for Generate FB2 (OcrFb2Assembler).
struct OcrFb2ImageAsset {
    std::string id;            // binary id (e.g. "cover.jpg", "ocr_img_1.png")
    std::string content_type;  // "image/jpeg" or "image/png"
    std::filesystem::path file_path;
};

struct OcrFb2AssemblyInput {
    OcrProjectDocument project;
    // Map of "pageId/areaId" -> cropped image asset for every included Image area.
    std::map<std::string, OcrFb2ImageAsset> area_images;
    // Optional cropped cover asset (for either full-page cover or cover Image area).
    std::optional<OcrFb2ImageAsset> cover_image;
    bool rejoin_hyphens = true;
    bool merge_paragraphs = true;
    bool link_superscript_notes = true;
    std::string fallback_lang = "en";
    int areas_recognized_on_fly = 0;
    int areas_reused = 0;
};

struct OcrFb2AssemblySummary {
    int pages_processed = 0;
    int areas_recognized_on_fly = 0;
    int areas_reused = 0;
    int notes_count = 0;
    int notes_linked = 0;
    int images_cropped = 0;
    bool cover_included = false;
    std::vector<std::string> warnings;
};

struct OcrFb2AssemblyResult {
    bool ok = false;
    std::string fb2_xml;
    std::vector<OcrFb2ImageAsset> binaries;
    OcrFb2AssemblySummary summary;
    std::string error;
};

OcrFb2AssemblyResult assemble_fb2_from_ocr_project(const OcrFb2AssemblyInput& input);

// Orders normalized page rectangles into natural reading order using horizontal band partitioning
// and left-to-right column grouping (XY-cut). Guarantees any rectangle strictly above another
// always precedes it, even when vertically tight or right-aligned.
std::vector<std::size_t> order_rects_reading_order(const std::vector<NormalizedRect>& rects);

}  // namespace mfbe::ocr_project
