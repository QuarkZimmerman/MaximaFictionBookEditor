// Feature 027 (FR-022, FR-023; data-model.md §4):
// Global (<Config>/ocr-accuracy.json) and Per-Project (.fb2ocr v3) OCR Word Lists, PCRE2-backed
// Post-OCR Substitution Rules, deterministic Global+Project merger, and locked atomic store.
#pragma once

#include <nlohmann/json.hpp>

#include <filesystem>
#include <string>
#include <string_view>
#include <vector>

namespace mfbe::ocr_project {

struct OcrWordEntry {
    std::string word;
    std::string language = "all";  // "all" or Tesseract base/pack code
};

struct OcrSubstitutionRule {
    std::string id;                // stable unique id ("sr_<hex>")
    std::string find;              // required non-empty pattern
    std::string replace;           // replacement text ($0..$9 supported when regex == true)
    bool match_case = true;
    bool regex = false;            // plain text by default
    bool enabled = true;
    std::string language = "all";  // Global rules only ("all" or base/pack code)
};

struct OcrGlobalAccuracyConfig {
    int version = 1;
    std::vector<OcrWordEntry> words;
    std::vector<OcrSubstitutionRule> rules;
};

struct OcrProjectAccuracyConfig {
    bool include_global_words = true;
    bool apply_global_rules = true;
    std::vector<std::string> suppressed_global_rule_ids;
    std::vector<std::string> words;
    std::vector<OcrSubstitutionRule> rules;
};

struct OcrRuleValidationError {
    std::string rule_id;
    int index = -1;
    std::string message;
};

struct OcrSubstitutionResult {
    std::string text;
    int applied_count = 0;
    std::vector<OcrRuleValidationError> rule_errors;
};

struct OcrEffectiveAccuracy {
    std::vector<std::string> words;
    std::vector<OcrSubstitutionRule> rules;
};

// JSON codecs matching contracts/rpc-api.md §3 and contracts/project-format.md §3.
nlohmann::json to_json(const OcrWordEntry& entry);
OcrWordEntry word_entry_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrSubstitutionRule& rule, bool include_language = true);
OcrSubstitutionRule substitution_rule_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrGlobalAccuracyConfig& cfg);
OcrGlobalAccuracyConfig global_accuracy_from_json(const nlohmann::json& j);
nlohmann::json to_json(const OcrProjectAccuracyConfig& cfg);
OcrProjectAccuracyConfig project_accuracy_from_json(const nlohmann::json& j);

// Normalizes whitespace/defaults/IDs on global or project accuracy configs.
void normalize_global_accuracy(OcrGlobalAccuracyConfig& cfg);
void normalize_project_accuracy(OcrProjectAccuracyConfig& cfg);

// Validates a single rule or rule list (empty find pattern, PCRE2 compilation under UTF|UCP).
bool validate_substitution_rule(const OcrSubstitutionRule& rule, std::string& error_out);
std::vector<OcrRuleValidationError> validate_substitution_rules(
    const std::vector<OcrSubstitutionRule>& rules);

// Deterministic merger (data-model.md §4): Project rules run first; Project overrides Global on
// identical (find, matchCase, regex); Global words/rules filter by language ("all", exact, or base).
OcrEffectiveAccuracy resolve_effective_accuracy(const OcrGlobalAccuracyConfig& global_cfg,
                                                const OcrProjectAccuracyConfig& project_cfg,
                                                std::string_view active_language,
                                                std::string_view base_language = {});

// Executes ordered substitution rules with PCRE2 match/depth/heap limits and UTF-8 zero-length
// advance so malformed or catastrophic regexes never hang recognition.
OcrSubstitutionResult apply_substitution_rules(std::string_view input,
                                               const std::vector<OcrSubstitutionRule>& rules,
                                               std::string_view filter_language = {},
                                               std::string_view filter_base_language = {});

// Locked atomic persistence for <dirs.config>/ocr-accuracy.json.
class OcrAccuracyStore {
public:
    explicit OcrAccuracyStore(std::filesystem::path config_dir);

    OcrGlobalAccuracyConfig load() const;
    bool save(OcrGlobalAccuracyConfig& cfg, std::vector<OcrRuleValidationError>& errors_out,
              std::string& io_error_out);

    const std::filesystem::path& file_path() const { return file_path_; }

private:
    std::filesystem::path file_path_;
};

}  // namespace mfbe::ocr_project
