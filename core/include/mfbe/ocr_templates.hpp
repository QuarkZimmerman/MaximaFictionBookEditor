// Feature 025 (FR-015, data-model.md §2.1): Cross-project OCR area Templates Library stored in
// <Config>/ocr-templates.json under StoreLock + atomic_file::write_atomic.
#pragma once

#include <mfbe/ocr_project.hpp>

#include <nlohmann/json.hpp>

#include <filesystem>
#include <string>
#include <vector>

namespace mfbe::ocr_project {

// Geometry-only area template entry (Feature 027, FR-024): templates capture recurring area
// rectangles and types only, never language, section-title, or per-image cleanup metadata.
struct OcrTemplateArea {
    std::string type =
        "text";  // "text" | "image" | "ignored" (legacy "notes" migrates to text+note)
    NormalizedRect rect{};
    std::string semantic_role;  // optional "note" when type == "text"
};

struct OcrAreaTemplate {
    std::string id;
    std::string name;
    std::vector<OcrTemplateArea> areas;
    std::string updated_at;  // ISO-8601 UTC timestamp
};

nlohmann::json to_json(const OcrAreaTemplate& tpl);
OcrAreaTemplate template_from_json(const nlohmann::json& j);

class OcrTemplatesStore {
public:
    explicit OcrTemplatesStore(std::filesystem::path config_dir);

    std::vector<OcrAreaTemplate> list() const;
    bool save(OcrAreaTemplate& tpl, std::vector<OcrAreaTemplate>& all_out, std::string& error_out);
    bool rename(const std::string& id, const std::string& new_name,
                std::vector<OcrAreaTemplate>& all_out, std::string& error_out);
    bool remove(const std::string& id, std::vector<OcrAreaTemplate>& all_out,
                std::string& error_out);

    const std::filesystem::path& file_path() const { return file_path_; }

private:
    std::filesystem::path file_path_;
};

}  // namespace mfbe::ocr_project
