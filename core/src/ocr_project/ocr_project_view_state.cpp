#include <mfbe/atomic_file.hpp>
#include <mfbe/log.hpp>
#include <mfbe/ocr_project_view_state.hpp>
#include <mfbe/recent_files.hpp>  // now_iso8601_utc
#include <mfbe/store_lock.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cstdint>
#include <system_error>

namespace mfbe::ocr_project {

using json = nlohmann::json;

namespace {

bool is_valid_zoom_mode(const std::string& mode) {
    return mode == "fitPage" || mode == "fitWidth" || mode == "custom";
}

bool is_valid_dock(const std::string& dock) {
    return dock == "side" || dock == "bottom" || dock == "hidden";
}

OcrProjectViewState sanitize_state(OcrProjectViewState s) {
    if (s.page_index < 0) {
        s.page_index = 0;
    }
    if (!is_valid_zoom_mode(s.zoom_mode)) {
        s.zoom_mode = "fitPage";
    }
    s.zoom_percent = std::clamp(s.zoom_percent, 10, 400);
    if (!is_valid_dock(s.verification_dock)) {
        s.verification_dock = "side";
    }
    return s;
}

}  // namespace

std::optional<OcrProjectViewState> ocr_project_view_state_from_json(const json& j) {
    if (!j.is_object()) {
        return std::nullopt;
    }
    OcrProjectViewState s;
    if (j.contains("pageId") && j["pageId"].is_string()) {
        s.page_id = j["pageId"].get<std::string>();
    }
    if (j.contains("pageIndex") && j["pageIndex"].is_number_integer()) {
        const auto idx = j["pageIndex"].get<std::int64_t>();
        if (idx >= 0 && idx <= 1000000) {
            s.page_index = static_cast<int>(idx);
        }
    }
    if (j.contains("zoomMode") && j["zoomMode"].is_string()) {
        s.zoom_mode = j["zoomMode"].get<std::string>();
    }
    if (j.contains("zoomPercent") && j["zoomPercent"].is_number_integer()) {
        s.zoom_percent = static_cast<int>(j["zoomPercent"].get<std::int64_t>());
    }
    if (j.contains("verificationDock") && j["verificationDock"].is_string()) {
        s.verification_dock = j["verificationDock"].get<std::string>();
    }
    return sanitize_state(std::move(s));
}

json to_json(const OcrProjectViewState& state) {
    return json{{"pageId", state.page_id},
                {"pageIndex", state.page_index},
                {"zoomMode", state.zoom_mode},
                {"zoomPercent", state.zoom_percent},
                {"verificationDock", state.verification_dock}};
}

OcrProjectViewStateStore::OcrProjectViewStateStore(std::filesystem::path file)
    : file_(std::move(file)) {}

void OcrProjectViewStateStore::load() {
    items_.clear();
    std::error_code ec;
    if (!std::filesystem::exists(file_, ec)) {
        return;
    }
    json parsed;
    try {
        parsed = json::parse(atomic_file::read_file(file_));
    } catch (const std::exception& e) {
        log::error("core", "ocrViews.unreadable", "ocr-project-views.json could not be read",
                   log::extras({{"path", platform::utf8_from_path(file_)}, {"reason", e.what()}}));
        return;
    }
    if (!parsed.is_object() || parsed.value("schemaVersion", 0) != 1 || !parsed.contains("items") ||
        !parsed["items"].is_array()) {
        log::warning("core", "ocrViews.invalid",
                     "ocr-project-views.json has an unexpected shape or schema version",
                     log::extras({{"path", platform::utf8_from_path(file_)}}));
        return;
    }
    for (const auto& item : parsed["items"]) {
        if (!item.is_object()) {
            continue;
        }
        const auto path = item.find("path");
        const auto view_state = item.contains("viewState")
                                    ? ocr_project_view_state_from_json(item["viewState"])
                                    : std::nullopt;
        if (path == item.end() || !path->is_string() || path->get<std::string>().empty() ||
            !view_state) {
            continue;
        }
        OcrProjectViewStateEntry entry;
        entry.path = path->get<std::string>();
        if (item.contains("at") && item["at"].is_string()) {
            entry.at = item["at"].get<std::string>();
        }
        entry.state = *view_state;
        for (const auto& [key, value] : item.items()) {
            if (key != "path" && key != "at" && key != "viewState") {
                entry.extra[key] = value;
            }
        }
        const bool duplicate =
            std::any_of(items_.begin(), items_.end(), [&](const OcrProjectViewStateEntry& e) {
                return platform::same_file_path(e.path, entry.path);
            });
        if (!duplicate) {
            items_.push_back(std::move(entry));
        }
        if (items_.size() >= kMaxRememberedOcrProjectViews) {
            break;
        }
    }
}

bool OcrProjectViewStateStore::save() const {
    std::error_code lock_ec;
    std::filesystem::create_directories(file_.parent_path(), lock_ec);
    store_lock::StoreLock lock(file_);
    // Merge with disk state so multiple editor copies keep each other's remembered OCR project
    // view states, newest timestamp winning per file path.
    if (!cleared_ && std::filesystem::exists(file_, lock_ec)) {
        OcrProjectViewStateStore disk(file_);
        disk.load();
        std::vector<OcrProjectViewStateEntry> merged = items_;
        for (const auto& item : disk.items_) {
            auto it = std::find_if(merged.begin(), merged.end(),
                                   [&](const OcrProjectViewStateEntry& mine) {
                                       return platform::same_file_path(mine.path, item.path);
                                   });
            if (it == merged.end()) {
                merged.push_back(item);
            } else if (item.at > it->at) {
                *it = item;
            }
        }
        std::stable_sort(merged.begin(), merged.end(),
                         [](const OcrProjectViewStateEntry& a, const OcrProjectViewStateEntry& b) {
                             return a.at > b.at;
                         });
        if (merged.size() > kMaxRememberedOcrProjectViews) {
            merged.resize(kMaxRememberedOcrProjectViews);
        }
        items_ = std::move(merged);
    }
    cleared_ = false;

    json items = json::array();
    for (const auto& item : items_) {
        json j = item.extra.is_object() ? item.extra : json::object();
        j["path"] = item.path;
        if (!item.at.empty()) {
            j["at"] = item.at;
        }
        j["viewState"] = to_json(item.state);
        items.push_back(std::move(j));
    }
    json doc;
    doc["schemaVersion"] = 1;
    doc["items"] = std::move(items);
    try {
        std::error_code ec;
        std::filesystem::create_directories(file_.parent_path(), ec);
        atomic_file::write_atomic(file_, doc.dump(2) + "\n");
        return true;
    } catch (const atomic_file::WriteError& e) {
        log::error("core", "ocrViews.writeFailed", "ocr-project-views.json could not be written",
                   log::extras({{"path", e.path}, {"reason", e.reason}}));
        return false;
    }
}

std::optional<OcrProjectViewState> OcrProjectViewStateStore::get(const std::string& path) const {
    const auto it =
        std::find_if(items_.begin(), items_.end(), [&](const OcrProjectViewStateEntry& item) {
            return platform::same_file_path(item.path, path);
        });
    if (it == items_.end()) {
        return std::nullopt;
    }
    return it->state;
}

void OcrProjectViewStateStore::set(const std::string& path, const OcrProjectViewState& state) {
    if (path.empty()) {
        return;
    }
    OcrProjectViewStateEntry entry;
    entry.path = path;
    entry.at = settings::now_iso8601_utc();
    entry.state = sanitize_state(state);
    const auto it =
        std::find_if(items_.begin(), items_.end(), [&](const OcrProjectViewStateEntry& item) {
            return platform::same_file_path(item.path, path);
        });
    if (it != items_.end()) {
        entry.extra = std::move(it->extra);
        items_.erase(it);
    }
    items_.insert(items_.begin(), std::move(entry));
    if (items_.size() > kMaxRememberedOcrProjectViews) {
        items_.resize(kMaxRememberedOcrProjectViews);
    }
    save();
}

void OcrProjectViewStateStore::clear() {
    items_.clear();
    cleared_ = true;
    save();
}

}  // namespace mfbe::ocr_project
