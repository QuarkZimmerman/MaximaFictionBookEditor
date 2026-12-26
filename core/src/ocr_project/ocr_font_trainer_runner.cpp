// Feature 027 (T025): Core-side subprocess runner for `mfbe-pdf-reader --train-font`.
#include "ocr_project/ocr_font_trainer_runner.hpp"

#include "pdf/import/reader_process.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <mutex>
#include <set>
#include <system_error>

namespace mfbe::ocr_project {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

std::string trim_copy(std::string_view s) {
    std::size_t a = 0;
    std::size_t b = s.size();
    while (a < b && (s[a] == ' ' || s[a] == '\t' || s[a] == '\r' || s[a] == '\n')) {
        ++a;
    }
    while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\r' || s[b - 1] == '\n')) {
        --b;
    }
    return std::string(s.substr(a, b - a));
}

struct PresetConfig {
    int max_steps = 350;
    double learning_rate = 0.0005;
};

PresetConfig preset_config(const std::string& preset, bool small_dataset) {
    // Small per-area datasets (< 10 lines) use fewer steps and a lower learning rate so fine-tuning
    // adapts to the area's glyphs quickly without memorizing only those few lines.
    if (small_dataset) {
        if (preset == "quick") {
            return {60, 0.0003};
        }
        if (preset == "thorough") {
            return {180, 0.00025};
        }
        return {100, 0.0003};
    }
    if (preset == "quick") {
        return {150, 0.0005};
    }
    if (preset == "thorough") {
        return {600, 0.0003};
    }
    return {350, 0.0005};
}

json samples_to_manifest_json(const std::vector<OcrTrainingSampleLine>& lines,
                              const fs::path& scratch_dir) {
    json arr = json::array();
    for (const auto& s : lines) {
        const fs::path img = scratch_dir / platform::path_from_utf8(s.image_entry);
        json item{{"id", s.id},
                  {"imagePath", platform::utf8_from_path(img)},
                  {"text", trim_copy(s.text)}};
        if (!s.styles.empty()) {
            json st_arr = json::array();
            for (const auto& sp : s.styles) {
                st_arr.push_back(to_json(sp));
            }
            item["styles"] = std::move(st_arr);
        }
        arr.push_back(std::move(item));
    }
    return arr;
}

const ocr::LanguagePack* find_pack(const ocr::CatalogReport& report, const std::string& code) {
    for (const auto& p : report.packs) {
        if (p.code == code) {
            return &p;
        }
    }
    return nullptr;
}

}  // namespace

FontTrainingSampleSplit split_confirmed_training_samples(const OcrProjectTrainedFont& font,
                                                         const fs::path& scratch_dir) {
    FontTrainingSampleSplit split;
    std::vector<OcrTrainingSampleLine> confirmed;
    confirmed.reserve(font.samples.size());
    std::error_code ec;
    for (const auto& s : font.samples) {
        if (s.status != "confirmed") {
            continue;
        }
        if (trim_copy(s.text).empty() || s.image_entry.empty()) {
            continue;
        }
        const fs::path img = scratch_dir / platform::path_from_utf8(s.image_entry);
        if (!fs::is_regular_file(img, ec)) {
            continue;
        }
        confirmed.push_back(s);
    }

    const int n = static_cast<int>(confirmed.size());
    if (n == 0) {
        return split;
    }
    if (n < 3) {
        split.train_lines = std::move(confirmed);
        return split;
    }

    // For small per-area sets (3..7 lines), hold out 1 line so the majority remain for training.
    int eval_count = (n <= 7) ? 1 : static_cast<int>(std::lround(static_cast<double>(n) * 0.2));
    eval_count = std::clamp(eval_count, (n <= 7) ? 1 : 2, std::min(20, n - 1));
    std::set<int> eval_indices;
    for (int k = 0; k < eval_count; ++k) {
        const int idx = std::clamp((k * n + n / 2) / eval_count, 0, n - 1);
        eval_indices.insert(idx);
    }
    for (int i = 0; i < n && static_cast<int>(eval_indices.size()) < eval_count; ++i) {
        eval_indices.insert(i);
    }

    for (int i = 0; i < n; ++i) {
        if (eval_indices.count(i) > 0) {
            split.eval_lines.push_back(confirmed[static_cast<std::size_t>(i)]);
        } else {
            split.train_lines.push_back(confirmed[static_cast<std::size_t>(i)]);
        }
    }
    return split;
}

FontTrainingValidationResult validate_font_training(
    const OcrProjectTrainedFont& font, const fs::path& scratch_dir, const std::string& start_from,
    const ocr::CatalogReport& catalog_report, const std::vector<std::string>& enabled_languages) {
    FontTrainingValidationResult res;
    res.base_language = font.base_language;

    const auto split = split_confirmed_training_samples(font, scratch_dir);
    res.train_count = static_cast<int>(split.train_lines.size());
    res.eval_count = static_cast<int>(split.eval_lines.size());
    res.confirmed_count = res.train_count + res.eval_count;

    const bool use_previous =
        (start_from == "previous") && font.has_model && !font.model_entry.empty();
    if (use_previous) {
        const fs::path prev_path = scratch_dir / platform::path_from_utf8(font.model_entry);
        std::error_code ec;
        if (!fs::is_regular_file(prev_path, ec)) {
            res.base_status = "missing";
            res.error = "Previously trained font model file is missing from session scratch";
            return res;
        }
        const auto cap = ocr::inspect_traineddata_capability(prev_path);
        if (!cap.trainable) {
            res.base_status = "notTrainable";
            res.error = "Previously trained font model is not full-precision trainable";
            return res;
        }
        res.start_model_path = prev_path;
        res.base_status = "trainable";
    } else {
        const ocr::LanguagePack* pack = find_pack(catalog_report, font.base_language);
        if (pack == nullptr) {
            res.base_status = "missing";
            return res;
        }
        if (!pack->trainable) {
            res.base_status = "notTrainable";
            return res;
        }
        const bool is_enabled = std::find(enabled_languages.begin(), enabled_languages.end(),
                                          font.base_language) != enabled_languages.end();
        if (!is_enabled) {
            res.base_status = "disabled";
            return res;
        }
        res.start_model_path = pack->path;
        res.base_status = "trainable";
    }

    const fs::path reader_exe = pdf_import::find_reader();
    if (reader_exe.empty()) {
        res.error = "mfbe-pdf-reader executable not found";
        return res;
    }

    const fs::path val_dir = scratch_dir / "train_validate";
    std::error_code ec;
    fs::create_directories(val_dir, ec);
    const fs::path manifest_path = val_dir / ("validate_" + font.id + ".json");
    const json manifest = {
        {"mode", "validate"},
        {"baseTraineddata", platform::utf8_from_path(res.start_model_path)},
        {"continueTraineddata", ""},
        {"outputTraineddata", ""},
        {"languageCode", font.base_language},
        {"trainSamples", samples_to_manifest_json(split.train_lines, scratch_dir)},
        {"evalSamples", samples_to_manifest_json(split.eval_lines, scratch_dir)},
    };
    try {
        atomic_file::write_atomic(manifest_path, manifest.dump());
    } catch (const std::exception& e) {
        res.error = std::string("Failed writing validation manifest: ") + e.what();
        return res;
    }

    pdf_import::ReaderOptions opts;
    opts.reader = reader_exe;
    opts.folder = val_dir;
    opts.max_memory_mb = 1024;
    opts.silence_timeout = std::chrono::seconds(30);
    opts.extra_args = {"--train-font", "--manifest", platform::utf8_from_path(manifest_path)};

    std::string start_err;
    auto proc = pdf_import::ReaderProcess::start(opts, start_err);
    if (!proc) {
        fs::remove(manifest_path, ec);
        res.error = start_err;
        return res;
    }

    bool saw_validated = false;
    std::string line;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
    while (std::chrono::steady_clock::now() < deadline) {
        if (!proc->next_event(line, std::chrono::milliseconds(100))) {
            if (proc->end() != pdf_import::ReaderEnd::running) {
                break;
            }
            continue;
        }
        const auto ev = json::parse(line, nullptr, false);
        if (!ev.is_object()) {
            continue;
        }
        const std::string kind = ev.value("event", std::string{});
        if (kind == "validated") {
            saw_validated = true;
            const bool trainable = ev.value("trainable", false);
            if (!trainable) {
                res.base_status = "notTrainable";
            }
            if (ev.contains("unsupportedChars") && ev["unsupportedChars"].is_array()) {
                for (const auto& ch : ev["unsupportedChars"]) {
                    if (ch.is_string()) {
                        res.unsupported_chars.push_back(ch.get<std::string>());
                    }
                }
            }
            if (ev.contains("unsupportedLines") && ev["unsupportedLines"].is_array()) {
                for (const auto& item : ev["unsupportedLines"]) {
                    if (!item.is_object()) {
                        continue;
                    }
                    FontTrainingUnsupportedLine entry;
                    entry.id = item.value("id", std::string{});
                    if (item.contains("chars") && item["chars"].is_array()) {
                        for (const auto& ch : item["chars"]) {
                            if (ch.is_string()) {
                                entry.chars.push_back(ch.get<std::string>());
                            }
                        }
                    }
                    if (!entry.id.empty() && !entry.chars.empty()) {
                        res.unsupported_lines.push_back(std::move(entry));
                    }
                }
            }
            res.skipped_confirmed_count =
                ev.value("skippedConfirmedCount", static_cast<int>(res.unsupported_lines.size()));
            res.usable_confirmed_count =
                ev.value("usableConfirmedCount",
                         std::max(0, res.confirmed_count - res.skipped_confirmed_count));
            res.ok = ev.value("ok", false) && trainable;
            if (!res.ok) {
                res.error = ev.value("message", std::string{});
            }
            break;
        }
        if (kind == "error") {
            res.error = ev.value("message", std::string("Validation failed"));
            break;
        }
    }
    proc->kill();
    fs::remove(manifest_path, ec);
    if (!saw_validated && res.error.empty()) {
        res.error = "Trainer validation exited without reporting status";
    }
    return res;
}

FontTrainingRunResult run_font_training_job(
    OcrProjectSession& session, const FontTrainingRunRequest& req,
    const std::function<void(const nlohmann::json& progress_payload)>& on_progress,
    const std::function<bool()>& is_cancelled) {
    FontTrainingRunResult res;
    res.candidate_id = req.candidate_id;

    const auto split = split_confirmed_training_samples(req.font, req.scratch_dir);
    const int confirmed = static_cast<int>(split.train_lines.size() + split.eval_lines.size());
    const int min_lines =
        req.allow_small_dataset ? kMinAreaConfirmedTrainingLines : kMinConfirmedTrainingLines;
    if (confirmed < min_lines || split.train_lines.empty()) {
        res.error_code = "trainingInvalid";
        res.error_message =
            "At least " + std::to_string(min_lines) + " confirmed training line(s) are required";
        return res;
    }
    res.train_lines = static_cast<int>(split.train_lines.size());
    res.eval_lines = static_cast<int>(split.eval_lines.size());

    const fs::path reader_exe = pdf_import::find_reader();
    if (reader_exe.empty()) {
        res.error_code = "trainingFailed";
        res.error_message = "mfbe-pdf-reader executable not found";
        return res;
    }

    const bool use_small_budget = req.allow_small_dataset && confirmed < kMinConfirmedTrainingLines;
    const PresetConfig cfg = preset_config(req.preset, use_small_budget);
    const int max_steps =
        req.max_steps_override > 0 ? std::clamp(req.max_steps_override, 1, 5000) : cfg.max_steps;

    const fs::path run_dir = req.scratch_dir / "train_runs" / req.candidate_id;
    const fs::path candidates_dir = req.scratch_dir / "candidates";
    std::error_code ec;
    fs::create_directories(run_dir, ec);
    fs::create_directories(candidates_dir, ec);
    const fs::path manifest_path = run_dir / "manifest.json";
    const fs::path output_path = candidates_dir / (req.candidate_id + ".traineddata");
    res.output_traineddata = output_path;

    const bool use_continue = (req.start_from == "previous");
    const json manifest = {
        {"mode", "train"},
        {"baseTraineddata", use_continue ? "" : platform::utf8_from_path(req.start_model_path)},
        {"continueTraineddata", use_continue ? platform::utf8_from_path(req.start_model_path) : ""},
        {"outputTraineddata", platform::utf8_from_path(output_path)},
        {"languageCode", req.font.base_language},
        {"preset", req.preset},
        {"maxSteps", max_steps},
        {"learningRate", cfg.learning_rate},
        {"trainSamples", samples_to_manifest_json(split.train_lines, req.scratch_dir)},
        {"evalSamples", samples_to_manifest_json(split.eval_lines, req.scratch_dir)},
    };
    try {
        atomic_file::write_atomic(manifest_path, manifest.dump());
    } catch (const std::exception& e) {
        res.error_code = "trainingFailed";
        res.error_message = std::string("Failed writing training manifest: ") + e.what();
        return res;
    }

    pdf_import::ReaderOptions opts;
    opts.reader = reader_exe;
    opts.folder = run_dir;
    opts.max_memory_mb = 2048;
    // Training steps on slow CPUs can take several seconds per step; keep a generous watchdog.
    opts.silence_timeout = std::chrono::seconds(180);
    opts.extra_args = {"--train-font", "--manifest", platform::utf8_from_path(manifest_path)};

    std::string start_err;
    auto proc = pdf_import::ReaderProcess::start(opts, start_err);
    if (!proc) {
        fs::remove_all(run_dir, ec);
        res.error_code = "trainingFailed";
        res.error_message = start_err;
        return res;
    }

    struct SharedControl {
        std::mutex mu;
        pdf_import::ReaderProcess* proc = nullptr;
        std::atomic<bool> stop_best_sent{false};
        std::atomic<bool> cancel_sent{false};
        std::chrono::steady_clock::time_point cancel_time{};
    };
    auto ctrl = std::make_shared<SharedControl>();
    ctrl->proc = proc.get();

    const auto send_cancel = [ctrl]() {
        if (ctrl->cancel_sent.exchange(true)) {
            return;
        }
        std::lock_guard<std::mutex> lock(ctrl->mu);
        ctrl->cancel_time = std::chrono::steady_clock::now();
        if (ctrl->proc != nullptr) {
            ctrl->proc->send_line("{\"action\":\"cancel\"}");
        }
    };
    const auto send_stop_best = [ctrl]() {
        if (ctrl->stop_best_sent.exchange(true)) {
            return;
        }
        std::lock_guard<std::mutex> lock(ctrl->mu);
        if (ctrl->proc != nullptr) {
            ctrl->proc->send_line("{\"action\":\"stop-best\"}");
        }
    };

    if (!session.try_begin_training(
            OcrProjectSession::TrainingControlHooks{req.job_id, send_stop_best, send_cancel})) {
        proc->kill();
        fs::remove_all(run_dir, ec);
        res.error_code = "trainingInvalid";
        res.error_message = "Another font training job is already active in this session";
        return res;
    }

    struct CleanupGuard {
        OcrProjectSession& session;
        std::string job_id;
        std::shared_ptr<SharedControl> ctrl;
        fs::path run_dir;
        ~CleanupGuard() {
            {
                std::lock_guard<std::mutex> lock(ctrl->mu);
                ctrl->proc = nullptr;
            }
            session.finish_training(job_id);
            std::error_code rm_ec;
            fs::remove_all(run_dir, rm_ec);
        }
    } guard{session, req.job_id, ctrl, run_dir};

    if (on_progress) {
        on_progress(json{{"phase", "baseline"},
                         {"done", 0},
                         {"total", max_steps},
                         {"percent", 0},
                         {"elapsedMs", 0},
                         {"etaMs", 0},
                         {"trainCer", 0.0},
                         {"evalCer", 0.0},
                         {"bestEvalCer", 0.0},
                         {"hasBest", false}});
    }

    std::string line;
    bool finished = false;
    while (!finished) {
        if (is_cancelled && is_cancelled()) {
            send_cancel();
        }
        if (ctrl->cancel_sent.load()) {
            std::chrono::steady_clock::time_point ct;
            {
                std::lock_guard<std::mutex> lock(ctrl->mu);
                ct = ctrl->cancel_time;
            }
            if (std::chrono::steady_clock::now() - ct >= std::chrono::milliseconds(3000)) {
                proc->kill();
                res.cancelled = true;
                break;
            }
        }

        if (!proc->next_event(line, std::chrono::milliseconds(100))) {
            if (proc->end() != pdf_import::ReaderEnd::running) {
                break;
            }
            continue;
        }
        const auto ev = json::parse(line, nullptr, false);
        if (!ev.is_object()) {
            continue;
        }
        const std::string kind = ev.value("event", std::string{});
        if (kind == "baseline") {
            res.baseline_cer = ev.value("baselineCer", 0.0);
            if (on_progress) {
                on_progress(json{{"phase", "training"},
                                 {"done", 0},
                                 {"total", max_steps},
                                 {"percent", 0},
                                 {"elapsedMs", 0},
                                 {"etaMs", 0},
                                 {"trainCer", res.baseline_cer},
                                 {"evalCer", res.baseline_cer},
                                 {"bestEvalCer", res.baseline_cer},
                                 {"hasBest", false}});
            }
        } else if (kind == "progress") {
            if (on_progress) {
                on_progress(json{{"phase", ctrl->stop_best_sent.load() ? "finalizing" : "training"},
                                 {"done", ev.value("step", 0)},
                                 {"total", ev.value("totalSteps", max_steps)},
                                 {"percent", ev.value("percent", 0)},
                                 {"elapsedMs", ev.value("elapsedMs", 0LL)},
                                 {"etaMs", ev.value("etaMs", 0LL)},
                                 {"trainCer", ev.value("trainCer", 0.0)},
                                 {"evalCer", ev.value("evalCer", 0.0)},
                                 {"bestEvalCer", ev.value("bestEvalCer", 0.0)},
                                 {"hasBest", ev.value("hasBest", false)}});
            }
        } else if (kind == "done") {
            res.ok = true;
            res.stopped_early = ev.value("stoppedEarly", false);
            res.steps_run = ev.value("stepsRun", 0);
            res.baseline_cer = ev.value("baselineCer", res.baseline_cer);
            res.trained_cer = ev.value("trainedCer", 0.0);
            res.degraded = ev.value("degraded", false);
            if (ev.contains("evalSamples") && ev["evalSamples"].is_array()) {
                for (const auto& item : ev["evalSamples"]) {
                    if (!item.is_object()) {
                        continue;
                    }
                    FontTrainingEvalSample sample;
                    sample.id = item.value("id", std::string{});
                    sample.truth = item.value("truth", std::string{});
                    sample.before = item.value("before", std::string{});
                    sample.after = item.value("after", std::string{});
                    res.eval_samples.push_back(std::move(sample));
                }
            }
            if (ev.contains("styleCalibration") && ev["styleCalibration"].is_object()) {
                res.style_calibration = style_calibration_from_json(ev["styleCalibration"]);
            }
            finished = true;
        } else if (kind == "cancelled") {
            res.cancelled = true;
            if (ev.contains("styleCalibration") && ev["styleCalibration"].is_object()) {
                res.style_calibration = style_calibration_from_json(ev["styleCalibration"]);
            }
            finished = true;
        } else if (kind == "error") {
            res.error_code = ev.value("code", std::string("trainingFailed"));
            res.error_message = ev.value("message", std::string("Font training failed"));
            if (ev.contains("styleCalibration") && ev["styleCalibration"].is_object()) {
                res.style_calibration = style_calibration_from_json(ev["styleCalibration"]);
            }
            finished = true;
        }
    }

    if (res.cancelled || ctrl->cancel_sent.load()) {
        res.ok = false;
        res.cancelled = true;
        proc->kill();
        fs::remove(output_path, ec);
        return res;
    }

    if (!res.ok) {
        proc->kill();
        fs::remove(output_path, ec);
        if (res.error_code.empty()) {
            res.error_code = "trainingFailed";
            res.error_message = "Font trainer exited unexpectedly without producing a model";
        }
        return res;
    }

    if (!fs::is_regular_file(output_path, ec)) {
        res.ok = false;
        res.error_code = "trainingFailed";
        res.error_message = "Trained model output file was not produced";
        return res;
    }

    return res;
}

}  // namespace mfbe::ocr_project
