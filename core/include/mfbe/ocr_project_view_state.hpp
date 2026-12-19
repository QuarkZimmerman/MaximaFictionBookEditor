// Per-project Manual OCR view state remembered outside `.fb2ocr` archives
// (`<Config>/ocr-project-views.json`), so reopening a saved `.fb2ocr` project restores the last
// active page, zoom/fit mode, and verification pane dock without dirtying the project file.
#pragma once

#include <nlohmann/json.hpp>

#include <cstddef>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace mfbe::ocr_project {

inline constexpr std::size_t kMaxRememberedOcrProjectViews = 100;

struct OcrProjectViewState {
    std::string page_id;
    int page_index = 0;
    std::string zoom_mode = "fitPage";       // "fitPage" | "fitWidth" | "custom"
    int zoom_percent = 100;                  // 10..400
    std::string verification_dock = "side";  // "side" | "bottom" | "hidden"

    bool operator==(const OcrProjectViewState&) const = default;
};

struct OcrProjectViewStateEntry {
    std::string path;
    std::string at;
    OcrProjectViewState state;
    nlohmann::json extra = nlohmann::json::object();

    bool operator==(const OcrProjectViewStateEntry&) const = default;
};

std::optional<OcrProjectViewState> ocr_project_view_state_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrProjectViewState& state);

class OcrProjectViewStateStore {
public:
    explicit OcrProjectViewStateStore(std::filesystem::path file);

    void load();
    bool save() const;

    std::optional<OcrProjectViewState> get(const std::string& path) const;
    void set(const std::string& path, const OcrProjectViewState& state);
    void clear();

    const std::filesystem::path& file_path() const { return file_; }

private:
    std::filesystem::path file_;
    mutable std::vector<OcrProjectViewStateEntry> items_;
    mutable bool cleared_ = false;
};

}  // namespace mfbe::ocr_project
