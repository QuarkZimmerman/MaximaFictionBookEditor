// Feature 027 (T024; contracts/pdf-reader-interactive.md §3):
// Zero-ICU LSTM fine-tuning subprocess built directly on `tesseract::LSTMTrainer` and
// `tesseract::ImageData::Build`. Supports `mode="validate"` and `mode="train"`, streams NDJSON
// events to stdout, and polls stdin for `{"action":"stop-best"}` and `{"action":"cancel"}`.
#include "pdf/reader/font_trainer.hpp"

#include "pdf/reader/ocr_typography.hpp"
#include "pdf/reader/reader.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/utf8_paths.hpp>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <allheaders.h>
#include <atomic>
#include <ccstruct/imagedata.h>
#include <ccutil/serialis.h>
#include <ccutil/tessdatamanager.h>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <iostream>
#include <lstm/networkio.h>
#include <memory>
#include <numeric>
#include <random>
#include <set>
#include <string>
#include <string_view>
#include <thread>
#include <training/lstmtrainer.h>
#include <vector>

namespace mfbe::pdf_reader {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

struct TrainerControlFlags {
    std::atomic<bool> stop_best{false};
    std::atomic<bool> cancel{false};
};

// Decodes a UTF-8 string into Unicode scalar values for character-level edit distance and
// per-character unicharset validation.
std::vector<char32_t> utf8_to_codepoints(std::string_view s) {
    std::vector<char32_t> out;
    out.reserve(s.size());
    std::size_t i = 0;
    while (i < s.size()) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        if (c < 0x80u) {
            out.push_back(static_cast<char32_t>(c));
            ++i;
        } else if ((c & 0xE0u) == 0xC0u && i + 1 < s.size()) {
            const char32_t cp =
                ((static_cast<char32_t>(c & 0x1Fu) << 6) |
                 static_cast<char32_t>(static_cast<unsigned char>(s[i + 1]) & 0x3Fu));
            out.push_back(cp);
            i += 2;
        } else if ((c & 0xF0u) == 0xE0u && i + 2 < s.size()) {
            const char32_t cp =
                ((static_cast<char32_t>(c & 0x0Fu) << 12) |
                 (static_cast<char32_t>(static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 6) |
                 static_cast<char32_t>(static_cast<unsigned char>(s[i + 2]) & 0x3Fu));
            out.push_back(cp);
            i += 3;
        } else if ((c & 0xF8u) == 0xF0u && i + 3 < s.size()) {
            const char32_t cp =
                ((static_cast<char32_t>(c & 0x07u) << 18) |
                 (static_cast<char32_t>(static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 12) |
                 (static_cast<char32_t>(static_cast<unsigned char>(s[i + 2]) & 0x3Fu) << 6) |
                 static_cast<char32_t>(static_cast<unsigned char>(s[i + 3]) & 0x3Fu));
            out.push_back(cp);
            i += 4;
        } else {
            out.push_back(0xFFFDu);
            ++i;
        }
    }
    return out;
}

std::string codepoint_to_utf8(char32_t cp) {
    std::string out;
    if (cp < 0x80u) {
        out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800u) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp < 0x10000u) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
    return out;
}

std::size_t levenshtein_codepoints(const std::vector<char32_t>& a, const std::vector<char32_t>& b) {
    const std::size_t m = a.size();
    const std::size_t n = b.size();
    if (m == 0) {
        return n;
    }
    if (n == 0) {
        return m;
    }
    std::vector<std::size_t> prev(n + 1);
    std::vector<std::size_t> curr(n + 1);
    std::iota(prev.begin(), prev.end(), 0);
    for (std::size_t i = 1; i <= m; ++i) {
        curr[0] = i;
        for (std::size_t j = 1; j <= n; ++j) {
            const std::size_t cost = (a[i - 1] == b[j - 1]) ? 0 : 1;
            curr[j] = std::min({prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost});
        }
        std::swap(prev, curr);
    }
    return prev[n];
}

double round_tenths(double value) {
    if (!std::isfinite(value)) {
        return 0.0;
    }
    return std::round(std::clamp(value, 0.0, 100.0) * 10.0) / 10.0;
}

std::string trim_line(std::string_view s) {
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

// Exposes protected `mgr_` and `network_` hooks on `LSTMTrainer` so we can load and save
// `.traineddata` through Unicode-safe memory buffers (`atomic_file`) and bracket evaluation passes
// cleanly with `TS_TEMP_DISABLE` / `TS_RE_ENABLE`.
class OcrFontLstmTrainer : public tesseract::LSTMTrainer {
public:
    OcrFontLstmTrainer() : tesseract::LSTMTrainer() {}

    bool load_from_traineddata(const fs::path& model_path, std::string& error_code,
                               std::string& error_message) {
        std::string bytes;
        try {
            bytes = atomic_file::read_file(model_path);
        } catch (const std::exception& e) {
            error_code = "invalidModel";
            error_message = std::string("Failed reading starting traineddata: ") + e.what();
            return false;
        }
        if (bytes.empty()) {
            error_code = "invalidModel";
            error_message = "Starting traineddata file is empty";
            return false;
        }
        if (!mgr_.LoadMemBuffer("start.traineddata", bytes.data(),
                                static_cast<int>(bytes.size()))) {
            error_code = "invalidModel";
            error_message = "Starting file is not a valid Tesseract traineddata archive";
            return false;
        }
        if (!mgr_.IsLSTMAvailable()) {
            error_code = "notTrainable";
            error_message = "Language pack does not contain a trainable LSTM neural network";
            return false;
        }
        InitCharSet();
        tesseract::TFile fp;
        if (!mgr_.GetComponent(tesseract::TESSDATA_LSTM, &fp)) {
            error_code = "notTrainable";
            error_message = "Failed extracting LSTM component from traineddata";
            return false;
        }
        if (!DeSerialize(&mgr_, &fp) || network_ == nullptr) {
            error_code = "invalidModel";
            error_message = "Failed deserializing LSTM network from traineddata";
            return false;
        }
        if (IsIntMode()) {
            error_code = "notTrainable";
            error_message =
                "Compact fast (integer) language packs cannot be fine-tuned; install "
                "the full tessdata_best pack instead";
            return false;
        }
        network_->SetEnableTraining(tesseract::TS_ENABLED);
        InitIterations();
        set_perfect_delay(0);
        return true;
    }

    std::vector<std::string> scan_line_unsupported_chars(const std::string& text) const {
        std::vector<std::string> unsupported;
        if (text.empty()) {
            return unsupported;
        }
        std::vector<int> labels;
        if (EncodeString(text, &labels)) {
            return unsupported;
        }
        std::set<char32_t> seen;
        for (const char32_t cp : utf8_to_codepoints(text)) {
            if (cp == U' ' || cp == U'\t' || cp == U'\r' || cp == U'\n') {
                continue;
            }
            if (seen.count(cp) > 0) {
                continue;
            }
            const std::string ch = codepoint_to_utf8(cp);
            labels.clear();
            if (!EncodeString(ch, &labels)) {
                seen.insert(cp);
                unsupported.push_back(ch);
            }
        }
        return unsupported;
    }

    std::vector<std::string> scan_unsupported_chars(const std::vector<std::string>& texts) const {
        std::vector<std::string> unsupported;
        std::set<std::string> seen;
        for (const auto& text : texts) {
            for (const auto& ch : scan_line_unsupported_chars(text)) {
                if (seen.insert(ch).second) {
                    unsupported.push_back(ch);
                }
            }
        }
        return unsupported;
    }

    std::string recognize_eval_line(const tesseract::ImageData& image) {
        if (network_ == nullptr) {
            return {};
        }
        network_->SetEnableTraining(tesseract::TS_TEMP_DISABLE);
        float scale = 1.0f;
        tesseract::NetworkIO inputs;
        tesseract::NetworkIO outputs;
        std::string decoded;
        if (RecognizeLine(image, 0.0f, /*debug=*/false, /*re_invert=*/false,
                          /*upside_down=*/false, &scale, &inputs, &outputs)) {
            std::vector<int> labels;
            std::vector<int> xcoords;
            LabelsFromOutputs(outputs, &labels, &xcoords);
            decoded = trim_line(DecodeLabels(labels));
        }
        network_->SetEnableTraining(tesseract::TS_RE_ENABLE);
        return decoded;
    }

    bool save_traineddata_atomic(const fs::path& output_path, std::string& error_message) {
        if (network_ == nullptr) {
            error_message = "No loaded LSTM network to save";
            return false;
        }
        std::vector<char> recognizer_data;
        SaveRecognitionDump(&recognizer_data);
        if (recognizer_data.empty()) {
            error_message = "Serialized LSTM recognition model is empty";
            return false;
        }
        mgr_.OverwriteEntry(tesseract::TESSDATA_LSTM, recognizer_data.data(),
                            static_cast<int>(recognizer_data.size()));
        std::vector<char> archive_bytes;
        mgr_.Serialize(&archive_bytes);
        if (archive_bytes.empty()) {
            error_message = "Serialized traineddata archive is empty";
            return false;
        }
        try {
            std::error_code ec;
            if (!output_path.parent_path().empty()) {
                fs::create_directories(output_path.parent_path(), ec);
            }
            atomic_file::write_atomic(output_path,
                                      std::string_view(archive_bytes.data(), archive_bytes.size()));
            return true;
        } catch (const std::exception& e) {
            error_message = e.what();
            return false;
        }
    }
};

struct LoadedSample {
    std::string id;
    std::string truth;
    std::unique_ptr<tesseract::ImageData> image;
};

struct EvalResult {
    double cer = 0.0;
    std::vector<std::string> predictions;
};

EvalResult evaluate_samples(OcrFontLstmTrainer& trainer, const std::vector<LoadedSample>& samples) {
    EvalResult res;
    res.predictions.reserve(samples.size());
    std::size_t total_edits = 0;
    std::size_t total_chars = 0;
    for (const auto& s : samples) {
        const std::string pred = trainer.recognize_eval_line(*s.image);
        const auto truth_cp = utf8_to_codepoints(s.truth);
        const auto pred_cp = utf8_to_codepoints(pred);
        total_edits += levenshtein_codepoints(truth_cp, pred_cp);
        total_chars += std::max<std::size_t>(1, truth_cp.size());
        res.predictions.push_back(pred);
    }
    res.cer = total_chars > 0 ? round_tenths((100.0 * static_cast<double>(total_edits)) /
                                             static_cast<double>(total_chars))
                              : 0.0;
    return res;
}

void emit_trainer_error(const std::string& code, const std::string& message) {
    emit(dumped(json{{"event", "error"}, {"code", code}, {"message", message}}));
}

bool load_sample_array(const json& arr, const std::string& lang_code,
                       const OcrFontLstmTrainer& trainer, std::vector<LoadedSample>& out) {
    if (!arr.is_array()) {
        return true;
    }
    std::vector<int> labels;
    for (const auto& item : arr) {
        if (!item.is_object()) {
            continue;
        }
        const std::string id = item.value("id", std::string{});
        const std::string image_path_str = item.value("imagePath", std::string{});
        const std::string truth = trim_line(item.value("text", std::string{}));
        if (image_path_str.empty() || truth.empty()) {
            continue;
        }
        labels.clear();
        if (!trainer.EncodeString(truth, &labels)) {
            continue;
        }
        std::string png_bytes;
        try {
            png_bytes = atomic_file::read_file(platform::path_from_utf8(image_path_str));
        } catch (...) {
            continue;
        }
        if (png_bytes.empty()) {
            continue;
        }
        std::unique_ptr<tesseract::ImageData> img(tesseract::ImageData::Build(
            id.c_str(), 0, lang_code.c_str(), png_bytes.data(), static_cast<int>(png_bytes.size()),
            truth.c_str(), nullptr));
        if (!img) {
            continue;
        }
        out.push_back(LoadedSample{id, truth, std::move(img)});
    }
    return true;
}

}  // namespace

int run_font_trainer(const fs::path& manifest_path, const fs::path& out_dir) {
    std::string raw_manifest;
    try {
        raw_manifest = atomic_file::read_file(manifest_path);
    } catch (const std::exception& e) {
        emit_trainer_error("invalidModel",
                           std::string("Failed reading training manifest: ") + e.what());
        return 1;
    }
    const json manifest = json::parse(raw_manifest, nullptr, false);
    if (!manifest.is_object()) {
        emit_trainer_error("invalidModel", "Training manifest is not valid JSON");
        return 1;
    }

    const std::string mode = manifest.value("mode", std::string("train"));
    const std::string base_path_str = manifest.value("baseTraineddata", std::string{});
    const std::string continue_path_str = manifest.value("continueTraineddata", std::string{});
    const std::string output_path_str = manifest.value("outputTraineddata", std::string{});
    const std::string lang_code = manifest.value("languageCode", std::string("eng"));
    const int max_steps = std::clamp(manifest.value("maxSteps", 350), 1, 5000);
    const float learning_rate =
        std::clamp(static_cast<float>(manifest.value("learningRate", 0.0005)), 1e-6f, 0.1f);

    const fs::path start_model_path =
        platform::path_from_utf8(continue_path_str.empty() ? base_path_str : continue_path_str);
    if (start_model_path.empty()) {
        emit_trainer_error("invalidModel", "No starting traineddata path specified");
        return 1;
    }

    OcrFontLstmTrainer trainer;
    std::string load_err_code;
    std::string load_err_msg;
    if (!trainer.load_from_traineddata(start_model_path, load_err_code, load_err_msg)) {
        if (mode == "validate") {
            emit(dumped(json{{"event", "validated"},
                             {"ok", false},
                             {"trainable", false},
                             {"code", load_err_code},
                             {"message", load_err_msg},
                             {"unsupportedChars", json::array()}}));
            return 0;
        }
        emit_trainer_error(load_err_code, load_err_msg);
        return 1;
    }

    if (mode == "validate") {
        std::vector<std::string> all_texts;
        json unsupported_lines = json::array();
        int usable_count = 0;
        int skipped_count = 0;
        for (const char* key : {"trainSamples", "evalSamples"}) {
            if (manifest.contains(key) && manifest[key].is_array()) {
                for (const auto& item : manifest[key]) {
                    if (!item.is_object()) {
                        continue;
                    }
                    const std::string id = item.value("id", std::string{});
                    const std::string text = trim_line(item.value("text", std::string{}));
                    all_texts.push_back(text);
                    const auto line_bad = trainer.scan_line_unsupported_chars(text);
                    if (!line_bad.empty()) {
                        ++skipped_count;
                        unsupported_lines.push_back(json{{"id", id}, {"chars", line_bad}});
                    } else if (!text.empty()) {
                        ++usable_count;
                    }
                }
            }
        }
        const auto unsupported = trainer.scan_unsupported_chars(all_texts);
        emit(dumped(json{{"event", "validated"},
                         {"ok", true},
                         {"trainable", true},
                         {"unsupportedChars", unsupported},
                         {"unsupportedLines", unsupported_lines},
                         {"usableConfirmedCount", usable_count},
                         {"skippedConfirmedCount", skipped_count}}));
        return 0;
    }

    if (output_path_str.empty()) {
        emit_trainer_error("trainingFailed", "outputTraineddata path is required for training");
        return 1;
    }
    const fs::path output_path = platform::path_from_utf8(output_path_str);
    std::error_code dir_ec;
    if (!out_dir.empty()) {
        fs::create_directories(out_dir, dir_ec);
    }

    std::vector<LoadedSample> train_samples;
    std::vector<LoadedSample> eval_samples;
    load_sample_array(manifest.value("trainSamples", json::array()), lang_code, trainer,
                      train_samples);
    load_sample_array(manifest.value("evalSamples", json::array()), lang_code, trainer,
                      eval_samples);
    // If every training split line was dropped (e.g., unreadable crop) while eval lines loaded,
    // promote loaded eval lines so training still runs on all usable samples.
    if (train_samples.empty() && !eval_samples.empty()) {
        train_samples = std::move(eval_samples);
        eval_samples.clear();
    }
    if (train_samples.empty()) {
        emit_trainer_error(
            "noUsableSamples",
            "None of the confirmed training lines can be trained on this base pack because every "
            "line contains unsupported characters or its cropped image could not be loaded");
        return 1;
    }

    const std::vector<LoadedSample>& active_eval =
        eval_samples.empty() ? train_samples : eval_samples;

    // Poll stdin on a dedicated detached thread so `stop-best` and `cancel` commands are observed
    // immediately between training steps on Linux, macOS, and Windows alike.
    auto flags = std::make_shared<TrainerControlFlags>();
    std::thread([flags]() {
        std::string line;
        while (std::getline(std::cin, line)) {
            const auto cmd = json::parse(line, nullptr, false);
            if (!cmd.is_object()) {
                continue;
            }
            const std::string action = cmd.value("action", std::string{});
            if (action == "cancel") {
                flags->cancel.store(true, std::memory_order_relaxed);
                break;
            }
            if (action == "stop-best") {
                flags->stop_best.store(true, std::memory_order_relaxed);
            }
        }
    }).detach();

    const auto check_cancelled = [&]() -> bool {
        if (!flags->cancel.load(std::memory_order_relaxed)) {
            return false;
        }
        std::error_code rm_ec;
        fs::remove(output_path, rm_ec);
        emit(dumped(json{{"event", "cancelled"}}));
        return true;
    };

    if (check_cancelled()) {
        return 0;
    }

    // 1. Baseline evaluation before step 1.
    const EvalResult baseline = evaluate_samples(trainer, active_eval);
    json baseline_samples = json::array();
    for (std::size_t i = 0; i < active_eval.size(); ++i) {
        baseline_samples.push_back(json{{"id", active_eval[i].id},
                                        {"truth", active_eval[i].truth},
                                        {"before", baseline.predictions[i]}});
    }
    emit(dumped(json{{"event", "baseline"},
                     {"baselineCer", baseline.cer},
                     {"evalSamples", std::move(baseline_samples)}}));

    if (check_cancelled()) {
        return 0;
    }

    trainer.SetLearningRate(learning_rate);

    std::vector<char> best_dump;
    double best_eval_cer = baseline.cer;
    double last_eval_cer = baseline.cer;
    bool has_best = false;
    bool stopped_early = false;
    int steps_run = 0;

    // Build deterministic shuffled sample schedule so every training line gets balanced coverage.
    std::vector<std::size_t> order(train_samples.size());
    std::iota(order.begin(), order.end(), 0);
    std::mt19937 rng(0x5F3759DFu);
    std::size_t cursor = order.size();

    const int eval_interval = std::max(5, std::min(25, max_steps / 8));
    const auto started_at = std::chrono::steady_clock::now();
    auto last_progress_emit = started_at;

    for (int step = 1; step <= max_steps; ++step) {
        if (check_cancelled()) {
            return 0;
        }
        if (flags->stop_best.load(std::memory_order_relaxed)) {
            stopped_early = true;
            break;
        }

        if (cursor >= order.size()) {
            std::shuffle(order.begin(), order.end(), rng);
            cursor = 0;
        }
        const LoadedSample& sample = train_samples[order[cursor++]];
        trainer.TrainOnLine(sample.image.get(), /*batch=*/false);
        steps_run = step;

        const bool is_eval_step = (step == max_steps) || (step % eval_interval == 0) ||
                                  flags->stop_best.load(std::memory_order_relaxed);
        if (is_eval_step) {
            const EvalResult ev = evaluate_samples(trainer, active_eval);
            last_eval_cer = ev.cer;
            if (!has_best || ev.cer <= best_eval_cer) {
                std::vector<char> dump;
                if (trainer.SaveTrainingDump(tesseract::LIGHT, trainer, &dump) && !dump.empty()) {
                    best_dump = std::move(dump);
                    best_eval_cer = ev.cer;
                    has_best = true;
                }
            }
        }

        const auto now = std::chrono::steady_clock::now();
        const auto elapsed_ms =
            std::chrono::duration_cast<std::chrono::milliseconds>(now - started_at).count();
        const auto since_emit_ms =
            std::chrono::duration_cast<std::chrono::milliseconds>(now - last_progress_emit).count();
        if (step == 1 || step == max_steps || (step % 5 == 0) || is_eval_step ||
            since_emit_ms >= 900) {
            const int percent = std::clamp(
                static_cast<int>(std::lround((100.0 * static_cast<double>(step)) / max_steps)), 0,
                100);
            const std::int64_t eta_ms = (step > 0 && step < max_steps)
                                            ? static_cast<std::int64_t>(std::llround(
                                                  (static_cast<double>(elapsed_ms) / step) *
                                                  static_cast<double>(max_steps - step)))
                                            : 0;
            emit(dumped(json{{"event", "progress"},
                             {"step", step},
                             {"totalSteps", max_steps},
                             {"percent", percent},
                             {"elapsedMs", elapsed_ms},
                             {"etaMs", eta_ms},
                             {"trainCer", round_tenths(trainer.CharError())},
                             {"evalCer", last_eval_cer},
                             {"bestEvalCer", best_eval_cer},
                             {"hasBest", has_best}}));
            last_progress_emit = now;
        }

        if (flags->stop_best.load(std::memory_order_relaxed)) {
            stopped_early = true;
            break;
        }
    }

    if (check_cancelled()) {
        return 0;
    }

    if (has_best && !best_dump.empty()) {
        trainer.ReadTrainingDump(best_dump, trainer);
    }

    const EvalResult final_eval = evaluate_samples(trainer, active_eval);
    std::string save_err;
    if (!trainer.save_traineddata_atomic(output_path, save_err)) {
        emit_trainer_error("trainingFailed",
                           std::string("Failed writing trained model: ") + save_err);
        return 1;
    }

    json final_samples = json::array();
    for (std::size_t i = 0; i < active_eval.size(); ++i) {
        final_samples.push_back(json{{"id", active_eval[i].id},
                                     {"truth", active_eval[i].truth},
                                     {"before", baseline.predictions[i]},
                                     {"after", final_eval.predictions[i]}});
    }
    const bool degraded = final_eval.cer > (baseline.cer + 0.05);

    // Compute per-font geometric style calibration from any confirmed samples carrying inline
    // style spans (`styles[]`), plus unstyled normal baseline lines.
    std::optional<ocr_project::OcrFontStyleCalibration> style_cal;
    {
        std::vector<PixPtr> owned_pix;
        std::vector<std::pair<Pix*, TrainingLineStyleInput>> cal_inputs;
        bool any_styled = false;
        for (const char* key : {"trainSamples", "evalSamples"}) {
            if (!manifest.contains(key) || !manifest[key].is_array()) {
                continue;
            }
            for (const auto& item : manifest[key]) {
                if (!item.is_object()) {
                    continue;
                }
                const std::string img_str = item.value("imagePath", std::string{});
                const std::string truth = trim_line(item.value("text", std::string{}));
                if (img_str.empty() || truth.empty()) {
                    continue;
                }
                std::vector<ocr_project::OcrInlineStyleSpan> line_styles;
                if (item.contains("styles") && item["styles"].is_array()) {
                    for (const auto& sp : item["styles"]) {
                        if (!sp.is_object())
                            continue;
                        ocr_project::OcrInlineStyleSpan s;
                        s.start = sp.value("start", 0);
                        s.end = sp.value("end", 0);
                        s.style = sp.value("style", std::string{});
                        if (s.end > s.start && (s.style == "italic" || s.style == "bold" ||
                                                s.style == "sup" || s.style == "sub")) {
                            line_styles.push_back(std::move(s));
                        }
                    }
                }
                if (!line_styles.empty()) {
                    any_styled = true;
                } else if (cal_inputs.size() >= 24) {
                    continue;
                }
                std::string png_bytes;
                try {
                    png_bytes = atomic_file::read_file(platform::path_from_utf8(img_str));
                } catch (...) {
                    continue;
                }
                if (png_bytes.empty()) {
                    continue;
                }
                PixPtr pix(pixReadMem(reinterpret_cast<const l_uint8*>(png_bytes.data()),
                                      png_bytes.size()));
                if (!pix) {
                    continue;
                }
                Pix* raw = pix.get();
                owned_pix.push_back(std::move(pix));
                cal_inputs.emplace_back(raw, TrainingLineStyleInput{truth, std::move(line_styles)});
            }
        }
        if (any_styled && !cal_inputs.empty()) {
            style_cal = compute_font_style_calibration(cal_inputs);
        }
    }

    json done_ev{{"event", "done"},
                 {"stoppedEarly", stopped_early},
                 {"stepsRun", steps_run},
                 {"baselineCer", baseline.cer},
                 {"trainedCer", final_eval.cer},
                 {"degraded", degraded},
                 {"outputTraineddata", platform::utf8_from_path(output_path)},
                 {"evalSamples", std::move(final_samples)}};
    if (style_cal.has_value()) {
        done_ev["styleCalibration"] = ocr_project::to_json(*style_cal);
    }
    emit(dumped(done_ev));
    return 0;
}

#ifdef MFBE_TEST_HOOKS
int make_test_trainable_model(const fs::path& base_traineddata,
                              const fs::path& output_traineddata) {
    std::string bytes;
    try {
        bytes = atomic_file::read_file(base_traineddata);
    } catch (const std::exception& e) {
        emit_trainer_error("invalidModel",
                           std::string("Failed reading base traineddata: ") + e.what());
        return 1;
    }

    class TestTinyModelBuilder : public OcrFontLstmTrainer {
    public:
        bool build_from_base(const std::string& raw, const fs::path& out_path,
                             std::string& err_out) {
            if (!mgr_.LoadMemBuffer("base.traineddata", raw.data(), static_cast<int>(raw.size()))) {
                err_out = "base file is not a valid traineddata archive";
                return false;
            }
            InitCharSet();
            const int outputs = recoder_.code_range();
            if (outputs <= 1) {
                err_out = "base traineddata has no valid recoder";
                return false;
            }
            const std::string spec =
                "[1,36,0,1 Ct3,3,8 Mp3,3 Lfys8 Lfx8 O1c" + std::to_string(outputs) + "]";
            if (!InitNetwork(spec.c_str(), -1, 0, 0.1f, 0.001f, 0.5f, 0.999f)) {
                err_out = "InitNetwork failed for spec: " + spec;
                return false;
            }
            return save_traineddata_atomic(out_path, err_out);
        }
    };

    TestTinyModelBuilder builder;
    std::string err;
    if (!builder.build_from_base(bytes, output_traineddata, err)) {
        emit_trainer_error("trainingFailed", err);
        return 1;
    }
    emit(dumped(json{{"event", "created"},
                     {"outputTraineddata", platform::utf8_from_path(output_traineddata)}}));
    return 0;
}
#endif

}  // namespace mfbe::pdf_reader
