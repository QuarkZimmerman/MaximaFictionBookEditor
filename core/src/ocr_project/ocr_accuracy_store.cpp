// Feature 027 (T039; contracts/project-format.md §3):
// Locked atomic persistence for Global OCR Accuracy helpers (`<dirs.config>/ocr-accuracy.json`).
#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_accuracy.hpp>
#include <mfbe/store_lock.hpp>

#include <system_error>

namespace mfbe::ocr_project {
namespace {

using nlohmann::json;

}  // namespace

OcrAccuracyStore::OcrAccuracyStore(std::filesystem::path config_dir)
    : file_path_(std::move(config_dir) / "ocr-accuracy.json") {}

OcrGlobalAccuracyConfig OcrAccuracyStore::load() const {
    store_lock::StoreLock lock(file_path_);
    std::error_code ec;
    if (!std::filesystem::is_regular_file(file_path_, ec)) {
        return OcrGlobalAccuracyConfig{};
    }
    try {
        const std::string raw = atomic_file::read_file(file_path_);
        const json root = json::parse(raw, nullptr, false);
        if (!root.is_object()) {
            return OcrGlobalAccuracyConfig{};
        }
        return global_accuracy_from_json(root);
    } catch (...) {
        return OcrGlobalAccuracyConfig{};
    }
}

bool OcrAccuracyStore::save(OcrGlobalAccuracyConfig& cfg,
                            std::vector<OcrRuleValidationError>& errors_out,
                            std::string& io_error_out) {
    errors_out.clear();
    io_error_out.clear();
    normalize_global_accuracy(cfg);
    errors_out = validate_substitution_rules(cfg.rules);
    if (!errors_out.empty()) {
        return false;
    }

    store_lock::StoreLock lock(file_path_);
    try {
        std::error_code ec;
        if (!file_path_.parent_path().empty()) {
            std::filesystem::create_directories(file_path_.parent_path(), ec);
        }
        atomic_file::write_atomic(file_path_, to_json(cfg).dump(2) + "\n");
        return true;
    } catch (const std::exception& e) {
        io_error_out = e.what();
        return false;
    }
}

}  // namespace mfbe::ocr_project
