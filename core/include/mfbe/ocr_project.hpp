// Feature 025 (Interactive Manual OCR Editor Mode): core domain types, .fb2ocr XML/ZIP archive
// interfaces, persistent interactive worker, session registry, and FB2 assembler declarations.
#pragma once

#include <mfbe/document.hpp>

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

inline constexpr int kProjectSchemaVersion = 1;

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
};

struct OcrUncertainWord {
    int start = 0;  // UTF-16 code unit offset in OcrAreaRecognition::text
    int end = 0;
    int conf = 0;  // 0 .. 100 (< 75 considered uncertain)
    std::optional<NormalizedRect> box;
};

struct OcrAreaRecognition {
    std::string text;
    std::string source = "ocr";  // "ocr" | "embedded" | "manual"
    std::string detected_lang;   // FB2 ISO language code (e.g. "en", "ru")
    bool user_edited = false;
    bool stale = false;
    std::vector<OcrUncertainWord> uncertain_words;
};

struct OcrPageArea {
    std::string id;
    std::string type = "text";  // "text" | "notes" | "image" | "ignored"
    NormalizedRect rect{};
    int order = 0;                    // 1..K for non-ignored areas; 0 for ignored
    std::string language = "auto";    // "auto" or Tesseract pack code
    bool section_title = false;       // text areas only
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

struct OcrLogicalPage {
    std::string id;
    std::string source_id;  // OcrProjectSource::id (defaults to first source)
    int source_page = 1;    // 1-based physical page/frame within the referenced source
    OcrPageSplit split{};
    OcrPageTransform transform{};
    OcrScanCleanup cleanup{};
    bool ignored = false;
    bool has_embedded_text = false;  // runtime-computed from PDF, not serialized
    std::vector<OcrPageArea> areas;
};

struct OcrCoverTarget {
    std::string kind = "page";  // "page" | "area"
    std::string page_id;
    std::string area_id;  // non-empty iff kind == "area"
    bool apply_page_cleanup = false;
};

struct OcrProjectDocument {
    int schema_version = kProjectSchemaVersion;
    std::string source_file_name;  // project/primary source display name (e.g. PDF name or folder)
    int source_page_count = 0;     // total physical pages across all sources
    std::vector<OcrProjectSource> sources;
    std::vector<OcrLogicalPage> pages;
    std::optional<OcrCoverTarget> cover;
    std::string description_xml;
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

// Sanitizes / clamps numeric ranges and invariants on a project document in place.
void normalize_project(OcrProjectDocument& doc);

// XML serialization / hardened libxml2 (XML_PARSE_NONET) parsing for project.xml.
struct XmlParseResult {
    bool ok = false;
    bool unsupported_version = false;
    OcrProjectDocument project;
    std::string error;
};

std::string serialize_project_xml(const OcrProjectDocument& doc);
XmlParseResult parse_project_xml(std::string_view xml_bytes);

// .fb2ocr ZIP archive sniffing, hostile-archive inspection, extraction, and atomic streaming save.
struct ArchiveOpenResult {
    bool ok = false;
    bool unsupported_version = false;
    OcrProjectDocument project;
    // Maps each declared OcrProjectSource::id to its extracted file path inside `extract_dir`.
    std::map<std::string, std::filesystem::path> extracted_sources;
    std::string error;
};

// True if `path` is a valid .fb2ocr archive (has project.xml + at least one embedded source under
// `sources/` or legacy `source.pdf`, and no .fb2/.fbd entries).
bool is_ocr_project_archive(const std::filesystem::path& path);

// Validates ZIP/XML limits, parses project.xml, and extracts every declared source file into
// `extract_dir` (validating file magic headers per media type and enforcing CRC/size/ratio bounds).
ArchiveOpenResult open_ocr_project_archive(const std::filesystem::path& archive_path,
                                           const std::filesystem::path& extract_dir);

using SaveProgressFn = std::function<void(std::uint64_t done_bytes, std::uint64_t total_bytes)>;
using SaveCancelFn = std::function<bool()>;

// Atomically writes a self-contained .fb2ocr archive (deflated project.xml + stored source files
// declared in `project.sources`). For each source, prefers zero-copy 64 KiB raw pass-through from
// `previous_archive_path` when an unmodified stored entry exists; otherwise streams from
// `source_disk_paths` (keyed by OcrProjectSource::id).
bool save_ocr_project_archive(const std::filesystem::path& target_path,
                              const OcrProjectDocument& project,
                              const std::map<std::string, std::filesystem::path>& source_disk_paths,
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

}  // namespace mfbe::ocr_project
