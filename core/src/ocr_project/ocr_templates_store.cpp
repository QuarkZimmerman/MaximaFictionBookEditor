// Feature 025 (T057; contracts/project-format.md §2, data-model.md §2.1):
// Cross-project OCR area Templates Library stored in <Config>/ocr-templates.json under
// StoreLock + atomic_file::write_atomic.
#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_templates.hpp>
#include <mfbe/store_lock.hpp>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdio>
#include <ctime>
#include <random>
#include <sstream>

namespace mfbe::ocr_project {
namespace {

using nlohmann::json;

std::string trim_copy(std::string_view s) {
    std::size_t a = 0;
    std::size_t b = s.size();
    while (a < b && std::isspace(static_cast<unsigned char>(s[a])) != 0) {
        ++a;
    }
    while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1])) != 0) {
        --b;
    }
    return std::string(s.substr(a, b - a));
}

// ASCII + UTF-8 simple case-fold helper for duplicate template name checks.
std::string fold_name(std::string_view s) {
    std::string out = trim_copy(s);
    std::transform(out.begin(), out.end(), out.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return out;
}

std::string iso_utc_now() {
    const std::time_t now = std::time(nullptr);
    std::tm tm{};
#ifdef _WIN32
    gmtime_s(&tm, &now);
#else
    gmtime_r(&now, &tm);
#endif
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02dZ", tm.tm_year + 1900,
                  tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec);
    return buf;
}

std::string generate_template_id() {
    std::random_device rd;
    std::ostringstream oss;
    oss << "tpl_" << std::hex << rd() << rd();
    return oss.str();
}

double clamp_d(double v, double lo, double hi) {
    if (!std::isfinite(v)) {
        return lo;
    }
    return std::clamp(v, lo, hi);
}

void normalize_template(OcrAreaTemplate& tpl) {
    tpl.name = trim_copy(tpl.name);
    for (auto& a : tpl.areas) {
        if (a.type != "text" && a.type != "notes" && a.type != "image" && a.type != "ignored") {
            a.type = "text";
        }
        a.rect.x = clamp_d(a.rect.x, 0.0, 0.995);
        a.rect.y = clamp_d(a.rect.y, 0.0, 0.995);
        a.rect.w = clamp_d(a.rect.w, 0.005, 1.0 - a.rect.x);
        a.rect.h = clamp_d(a.rect.h, 0.005, 1.0 - a.rect.y);
        if (a.type != "text") {
            a.section_title = false;
        }
        if (a.type != "image") {
            a.apply_page_cleanup = false;
        }
        if (a.type == "image" || a.type == "ignored" || a.language.empty()) {
            a.language = "auto";
        }
    }
}

std::vector<OcrAreaTemplate> load_unlocked(const std::filesystem::path& file_path) {
    std::vector<OcrAreaTemplate> out;
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file_path, ec)) {
        return out;
    }
    try {
        const std::string raw = atomic_file::read_file(file_path);
        const json root = json::parse(raw, nullptr, false);
        if (!root.is_object() || !root.contains("templates") || !root["templates"].is_array()) {
            return out;
        }
        for (const auto& item : root["templates"]) {
            if (!item.is_object()) {
                continue;
            }
            OcrAreaTemplate tpl = template_from_json(item);
            if (!tpl.id.empty() && !tpl.name.empty() && !tpl.areas.empty()) {
                out.push_back(std::move(tpl));
            }
        }
    } catch (...) {
        return {};
    }
    return out;
}

bool persist_unlocked(const std::filesystem::path& file_path,
                      const std::vector<OcrAreaTemplate>& templates, std::string& error_out) {
    json arr = json::array();
    for (const auto& t : templates) {
        arr.push_back(to_json(t));
    }
    const json root{{"version", 1}, {"templates", std::move(arr)}};
    try {
        atomic_file::write_atomic(file_path, root.dump(2) + "\n");
        return true;
    } catch (const std::exception& e) {
        error_out = e.what();
        return false;
    }
}

}  // namespace

json to_json(const OcrAreaTemplate& tpl) {
    json areas = json::array();
    for (const auto& a : tpl.areas) {
        areas.push_back(
            json{{"type", a.type},
                 {"rect", {{"x", a.rect.x}, {"y", a.rect.y}, {"w", a.rect.w}, {"h", a.rect.h}}},
                 {"language", a.language},
                 {"sectionTitle", a.section_title},
                 {"applyPageCleanup", a.apply_page_cleanup}});
    }
    return json{{"id", tpl.id},
                {"name", tpl.name},
                {"updatedAt", tpl.updated_at},
                {"areas", std::move(areas)}};
}

OcrAreaTemplate template_from_json(const json& j) {
    OcrAreaTemplate tpl;
    if (!j.is_object()) {
        return tpl;
    }
    tpl.id = j.value("id", std::string{});
    tpl.name = j.value("name", std::string{});
    tpl.updated_at = j.value("updatedAt", std::string{});
    if (j.contains("areas") && j["areas"].is_array()) {
        for (const auto& item : j["areas"]) {
            if (!item.is_object()) {
                continue;
            }
            OcrTemplateArea a;
            a.type = item.value("type", std::string("text"));
            if (item.contains("rect") && item["rect"].is_object()) {
                const auto& r = item["rect"];
                a.rect.x = r.value("x", 0.0);
                a.rect.y = r.value("y", 0.0);
                a.rect.w = r.value("w", 0.0);
                a.rect.h = r.value("h", 0.0);
            }
            a.language = item.value("language", std::string("auto"));
            a.section_title = item.value("sectionTitle", false);
            a.apply_page_cleanup = item.value("applyPageCleanup", false);
            tpl.areas.push_back(std::move(a));
        }
    }
    normalize_template(tpl);
    return tpl;
}

OcrTemplatesStore::OcrTemplatesStore(std::filesystem::path config_dir)
    : file_path_(std::move(config_dir) / "ocr-templates.json") {}

std::vector<OcrAreaTemplate> OcrTemplatesStore::list() const {
    store_lock::StoreLock lock(file_path_);
    return load_unlocked(file_path_);
}

bool OcrTemplatesStore::save(OcrAreaTemplate& tpl, std::vector<OcrAreaTemplate>& all_out,
                             std::string& error_out) {
    normalize_template(tpl);
    if (tpl.name.empty() || tpl.name.size() > 120) {
        error_out = "template name must be between 1 and 120 characters";
        return false;
    }
    if (tpl.areas.empty()) {
        error_out = "template must contain at least one area";
        return false;
    }

    store_lock::StoreLock lock(file_path_);
    auto items = load_unlocked(file_path_);
    const std::string folded = fold_name(tpl.name);

    if (tpl.id.empty()) {
        tpl.id = generate_template_id();
    }
    tpl.updated_at = iso_utc_now();

    for (const auto& existing : items) {
        if (existing.id != tpl.id && fold_name(existing.name) == folded) {
            error_out = "a template with that name already exists";
            return false;
        }
    }

    auto it = std::find_if(items.begin(), items.end(),
                           [&](const OcrAreaTemplate& x) { return x.id == tpl.id; });
    if (it != items.end()) {
        *it = tpl;
    } else {
        items.push_back(tpl);
    }

    if (!persist_unlocked(file_path_, items, error_out)) {
        return false;
    }
    all_out = std::move(items);
    return true;
}

bool OcrTemplatesStore::rename(const std::string& id, const std::string& new_name,
                               std::vector<OcrAreaTemplate>& all_out, std::string& error_out) {
    const std::string trimmed = trim_copy(new_name);
    if (trimmed.empty() || trimmed.size() > 120) {
        error_out = "template name must be between 1 and 120 characters";
        return false;
    }

    store_lock::StoreLock lock(file_path_);
    auto items = load_unlocked(file_path_);
    auto target = std::find_if(items.begin(), items.end(),
                               [&](const OcrAreaTemplate& x) { return x.id == id; });
    if (target == items.end()) {
        error_out = "template not found";
        return false;
    }
    const std::string folded = fold_name(trimmed);
    for (const auto& existing : items) {
        if (existing.id != id && fold_name(existing.name) == folded) {
            error_out = "a template with that name already exists";
            return false;
        }
    }
    target->name = trimmed;
    target->updated_at = iso_utc_now();

    if (!persist_unlocked(file_path_, items, error_out)) {
        return false;
    }
    all_out = std::move(items);
    return true;
}

bool OcrTemplatesStore::remove(const std::string& id, std::vector<OcrAreaTemplate>& all_out,
                               std::string& error_out) {
    store_lock::StoreLock lock(file_path_);
    auto items = load_unlocked(file_path_);
    const auto old_size = items.size();
    items.erase(std::remove_if(items.begin(), items.end(),
                               [&](const OcrAreaTemplate& x) { return x.id == id; }),
                items.end());
    if (items.size() == old_size) {
        error_out = "template not found";
        return false;
    }
    if (!persist_unlocked(file_path_, items, error_out)) {
        return false;
    }
    all_out = std::move(items);
    return true;
}

}  // namespace mfbe::ocr_project
