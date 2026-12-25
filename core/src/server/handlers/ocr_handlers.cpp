// Feature 020 / 027 (contracts/rpc-api.md §2): ocr.report and ocr.importPack handlers.
#include "server/services.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/ocr_accuracy.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cctype>
#include <filesystem>
#include <string>
#include <vector>

namespace mfbe::server {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

constexpr std::uint64_t kMaxImportPackBytes = 256ull * 1024 * 1024;  // 256 MiB safety bound

std::string lower_ascii(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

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

// Strips browser duplicate download suffixes such as "rus (1)" or "rus (2)" so users who download
// a pack twice can import it without manually renaming the file.
std::string derive_pack_code_from_stem(std::string_view raw_stem) {
    std::string stem = trim_copy(raw_stem);
    if (stem.size() >= 4 && stem.back() == ')') {
        const std::size_t open = stem.rfind('(');
        if (open != std::string::npos && open > 0) {
            bool all_digits = open + 1 < stem.size() - 1;
            for (std::size_t i = open + 1; i + 1 < stem.size(); ++i) {
                if (!std::isdigit(static_cast<unsigned char>(stem[i]))) {
                    all_digits = false;
                    break;
                }
            }
            if (all_digits) {
                stem = trim_copy(std::string_view(stem).substr(0, open));
            }
        }
    }
    return stem;
}

fs::path resolve_writable_ocr_folder(Services& services) {
    services.refresh_layers();
    const std::string custom = services.settings.get_string("ocr.folder");
    const fs::path bundled_ocr = services.resources_dir / "ocr";
    fs::path target_dir;
    if (!custom.empty()) {
        target_dir = platform::path_from_utf8(custom);
    } else {
        target_dir = services.layers.user_folder(resources::Kind::ocr, /*create=*/true);
    }
    std::error_code ec;
    fs::create_directories(target_dir, ec);
    if (!bundled_ocr.empty() && fs::exists(bundled_ocr, ec) && fs::exists(target_dir, ec) &&
        fs::equivalent(target_dir, bundled_ocr, ec)) {
        // Never write into the bundled application directory; fall back to user/portable OCR dir.
        target_dir = services.layers.user_folder(resources::Kind::ocr, /*create=*/true);
        fs::create_directories(target_dir, ec);
    }
    return target_dir;
}

void enable_language_and_broadcast(Services& services, rpc::RpcContext& ctx,
                                   const std::string& code) {
    const json current = services.settings.get();
    std::vector<std::string> enabled;
    if (current.contains("ocr") && current["ocr"].is_object() &&
        current["ocr"].contains("enabledLanguages") &&
        current["ocr"]["enabledLanguages"].is_array()) {
        for (const auto& item : current["ocr"]["enabledLanguages"]) {
            if (item.is_string()) {
                enabled.push_back(item.get<std::string>());
            }
        }
    }
    const std::string code_lower = lower_ascii(code);
    bool present = false;
    for (const auto& lang : enabled) {
        if (lower_ascii(lang) == code_lower) {
            present = true;
            break;
        }
    }
    if (!present) {
        enabled.push_back(code);
        const auto res =
            services.settings.apply_patch(json{{"ocr", {{"enabledLanguages", enabled}}}});
        services.ocr_projects.notify_ocr_settings_changed(build_ocr_reader_options(services));
        ctx.notifier.notify("settings.changed", json{{"settings", res.settings}});
    } else {
        services.ocr_projects.notify_ocr_settings_changed(build_ocr_reader_options(services));
    }
}

}  // namespace

void register_ocr_handlers(rpc::RpcRouter& router, Services& services) {
    router.add_method("ocr.report", [&services](const json&, rpc::RpcContext&) {
        services.refresh_layers();
        // Refresh active Manual OCR workers so manually dropped or replaced packs in the OCR
        // folder take effect immediately after Re-check / Refresh without restarting the session.
        services.ocr_projects.notify_ocr_settings_changed(build_ocr_reader_options(services));
        const std::string custom = services.settings.get_string("ocr.folder");
        return ocr::to_json(ocr::build_catalog(services.layers, custom));
    });

    router.add_method("ocr.importPack", [&services](const json& params, rpc::RpcContext& ctx) {
        const std::string source_utf8 = rpc::params::string(params, "sourcePath");
        const std::string explicit_code = rpc::params::string_or(params, "targetCode", "");
        const bool require_trainable = rpc::params::boolean_or(params, "requireTrainable", false);
        const bool overwrite = rpc::params::boolean_or(params, "overwrite", false);

        const fs::path source_path = platform::path_from_utf8(source_utf8);
        std::error_code ec;
        if (!fs::is_regular_file(source_path, ec)) {
            throw rpc::RpcError(rpc::codes::kOcrPackInvalid,
                                "Selected .traineddata file does not exist or is unreadable",
                                json{{"path", source_utf8}, {"reason", "unreadable"}});
        }
        const auto sz = fs::file_size(source_path, ec);
        if (ec || sz > kMaxImportPackBytes) {
            throw rpc::RpcError(rpc::codes::kOcrPackInvalid,
                                "Selected .traineddata file exceeds allowed size",
                                json{{"path", source_utf8}, {"reason", "tooLarge"}});
        }

        const std::string valid_err = ocr::validate_traineddata_file(source_path);
        if (!valid_err.empty()) {
            throw rpc::RpcError(
                rpc::codes::kOcrPackInvalid,
                "Selected file is not a valid Tesseract .traineddata pack (" + valid_err + ")",
                json{{"path", source_utf8}, {"reason", valid_err}});
        }

        const ocr::TraineddataCapability cap = ocr::inspect_traineddata_capability(source_path);
        if (require_trainable && !cap.trainable) {
            throw rpc::RpcError(
                rpc::codes::kOcrPackNotTrainable,
                "Selected .traineddata pack is not trainable (tessdata_best float model required)",
                json{{"path", source_utf8}, {"modelPrecision", cap.model_precision}});
        }

        std::string code =
            explicit_code.empty()
                ? derive_pack_code_from_stem(platform::utf8_from_path(source_path.stem()))
                : trim_copy(explicit_code);
        if (!ocr::is_valid_pack_code(code)) {
            throw rpc::RpcError(rpc::codes::kOcrPackInvalid,
                                "Invalid OCR language pack code: " + code,
                                json{{"code", code}, {"reason", "invalidCode"}});
        }

        const fs::path dest_dir = resolve_writable_ocr_folder(services);
        const fs::path dest_path = dest_dir / platform::path_from_utf8(code + ".traineddata");
        const bool same_file =
            fs::exists(dest_path, ec) && fs::equivalent(source_path, dest_path, ec);
        if (!same_file && fs::exists(dest_path, ec) && !overwrite) {
            throw rpc::RpcError(
                rpc::codes::kOcrPackExists,
                "Language pack already exists in the OCR folder: " + code + ".traineddata",
                json{{"code", code}, {"existingPath", platform::utf8_from_path(dest_path)}});
        }

        if (!same_file) {
            try {
                const std::string bytes = atomic_file::read_file(source_path);
                atomic_file::write_atomic(dest_path, bytes);
            } catch (const std::exception& e) {
                throw rpc::RpcError(rpc::codes::kDocIoError,
                                    std::string("Failed installing language pack: ") + e.what(),
                                    json{{"path", platform::utf8_from_path(dest_path)}});
            }
        }

        services.refresh_layers();
        enable_language_and_broadcast(services, ctx, code);
        const std::string custom = services.settings.get_string("ocr.folder");
        const ocr::CatalogReport report = ocr::build_catalog(services.layers, custom);

        return json{{"code", code},
                    {"installedPath", platform::utf8_from_path(dest_path)},
                    {"modelPrecision", cap.model_precision},
                    {"trainable", cap.trainable},
                    {"enabled", true},
                    {"report", ocr::to_json(report)}};
    });

    // Feature 027 (contracts/rpc-api.md §3): Global OCR Word List & Substitution Rules + live test.
    router.add_method("ocrAccuracy.getGlobal", [&services](const json&, rpc::RpcContext&) {
        return ocr_project::to_json(services.ocr_accuracy.load());
    });

    router.add_method("ocrAccuracy.saveGlobal", [&services](const json& params, rpc::RpcContext&) {
        ocr_project::OcrGlobalAccuracyConfig cfg = ocr_project::global_accuracy_from_json(params);
        std::vector<ocr_project::OcrRuleValidationError> errors;
        std::string io_err;
        if (!services.ocr_accuracy.save(cfg, errors, io_err)) {
            if (!errors.empty()) {
                const auto& first = errors.front();
                throw rpc::RpcError(rpc::codes::kOcrRuleInvalid, first.message,
                                    json{{"ruleId", first.rule_id},
                                         {"index", first.index},
                                         {"detail", first.message}});
            }
            throw rpc::RpcError(
                rpc::codes::kDocIoError,
                io_err.empty() ? "Failed saving global OCR accuracy settings" : io_err);
        }
        return ocr_project::to_json(cfg);
    });

    router.add_method("ocrAccuracy.testRules", [](const json& params, rpc::RpcContext&) {
        const std::string sample_text = rpc::params::string_or(params, "sampleText", "");
        const std::string language = rpc::params::string_or(params, "language", "");
        std::vector<ocr_project::OcrSubstitutionRule> rules;
        if (params.contains("rules") && params["rules"].is_array()) {
            for (const auto& item : params["rules"]) {
                if (item.is_object()) {
                    rules.push_back(ocr_project::substitution_rule_from_json(item));
                }
            }
        }
        std::string base_lang = language;
        if (const auto sep = base_lang.find_first_of("_.-"); sep != std::string::npos && sep > 0) {
            base_lang.resize(sep);
        }
        const auto res =
            ocr_project::apply_substitution_rules(sample_text, rules, language, base_lang);
        json errs = json::array();
        for (const auto& e : res.rule_errors) {
            errs.push_back(json{{"ruleId", e.rule_id}, {"index", e.index}, {"message", e.message}});
        }
        return json{{"outputText", res.text},
                    {"appliedCount", res.applied_count},
                    {"ruleErrors", std::move(errs)}};
    });
}

}  // namespace mfbe::server
