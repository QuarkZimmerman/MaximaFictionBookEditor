// Feature 027 (T025; contracts/rpc-api.md §4.3–§4.5, contracts/pdf-reader-interactive.md §3):
// Core-side controller for `mfbe-pdf-reader --train-font`: deterministic train/eval holdout split,
// unicharset pre-flight validation, live progress streaming, `stop-best`, and `< 5 s` cancellation.
#pragma once

#include "ocr_project/ocr_project_session.hpp"

#include <mfbe/ocr.hpp>
#include <mfbe/ocr_project.hpp>

#include <nlohmann/json.hpp>

#include <filesystem>
#include <functional>
#include <string>
#include <vector>

namespace mfbe::ocr_project {

inline constexpr int kMinConfirmedTrainingLines = 10;
inline constexpr int kMinAreaConfirmedTrainingLines = 1;

struct FontTrainingSampleSplit {
    std::vector<OcrTrainingSampleLine> train_lines;
    std::vector<OcrTrainingSampleLine> eval_lines;
};

// Deterministic 80/20 (clamped eval count 2..20) train/eval split across confirmed lines whose
// PNG snapshots exist inside `scratch_dir`.
FontTrainingSampleSplit split_confirmed_training_samples(const OcrProjectTrainedFont& font,
                                                         const std::filesystem::path& scratch_dir);

struct FontTrainingUnsupportedLine {
    std::string id;
    std::vector<std::string> chars;
};

struct FontTrainingValidationResult {
    bool ok = false;
    std::string base_status;  // "trainable" | "notTrainable" | "missing" | "disabled"
    std::string base_language;
    std::filesystem::path start_model_path;
    int confirmed_count = 0;
    int usable_confirmed_count = 0;
    int skipped_confirmed_count = 0;
    int train_count = 0;
    int eval_count = 0;
    std::vector<std::string> unsupported_chars;
    std::vector<FontTrainingUnsupportedLine> unsupported_lines;
    std::string error;
};

// Validates starting model availability/trainability and scans confirmed lines against its
// unicharset via `mfbe-pdf-reader --train-font` (`mode="validate"`).
FontTrainingValidationResult validate_font_training(
    const OcrProjectTrainedFont& font, const std::filesystem::path& scratch_dir,
    const std::string& start_from, const ocr::CatalogReport& catalog_report,
    const std::vector<std::string>& enabled_languages);

struct FontTrainingEvalSample {
    std::string id;
    std::string truth;
    std::string before;
    std::string after;
};

struct FontTrainingRunResult {
    bool ok = false;
    bool cancelled = false;
    bool stopped_early = false;
    std::string candidate_id;
    std::filesystem::path output_traineddata;
    int steps_run = 0;
    int train_lines = 0;
    int eval_lines = 0;
    double baseline_cer = 0.0;
    double trained_cer = 0.0;
    bool degraded = false;
    std::vector<FontTrainingEvalSample> eval_samples;
    std::optional<OcrFontStyleCalibration> style_calibration;
    std::string error_code;
    std::string error_message;
};

struct FontTrainingRunRequest {
    std::string job_id;
    std::string candidate_id;
    std::string start_from = "base";   // "base" | "previous"
    std::string preset = "standard";   // "quick" | "standard" | "thorough"
    bool allow_small_dataset = false;  // true in per-area refinement mode (>= 1 line)
    int max_steps_override = 0;        // 0 = use preset default
    std::filesystem::path start_model_path;
    OcrProjectTrainedFont font;
    std::filesystem::path scratch_dir;
};

// Runs `mfbe-pdf-reader --train-font` for `req`, registering stop-best/cancel hooks on `session`
// so `ocrProject.stopTrainFont`, `job.cancel`, session close, or disconnect terminate cleanly.
FontTrainingRunResult run_font_training_job(
    OcrProjectSession& session, const FontTrainingRunRequest& req,
    const std::function<void(const nlohmann::json& progress_payload)>& on_progress,
    const std::function<bool()>& is_cancelled);

}  // namespace mfbe::ocr_project
