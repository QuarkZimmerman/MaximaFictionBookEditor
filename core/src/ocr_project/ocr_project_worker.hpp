// Feature 025 (T012; contracts/pdf-reader-interactive.md §2–§3):
// Core-side persistent `mfbe-pdf-reader --interactive` subprocess controller with serialized
// NDJSON request/response marshalling, OS resource limits, and automatic crash-recovery respawn.
#pragma once

#include "pdf/import/reader_process.hpp"

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

namespace mfbe::ocr_project {

struct InteractivePageInfo {
    int page = 1;
    double width_pts = 595.0;
    double height_pts = 842.0;
    bool has_embedded_text = false;
};

struct InteractivePdfMetadata {
    std::string title;
    std::string author;
    std::string subject;
    std::string keywords;
    std::string lang;
};

struct WorkerStartResult {
    bool opened = false;
    bool needs_password = false;
    bool wrong_password = false;
    bool owner_password = false;
    int pages = 0;
    std::vector<InteractivePageInfo> page_info;
    InteractivePdfMetadata metadata;
    std::string error;
};

class OcrInteractiveWorker {
public:
    OcrInteractiveWorker(std::filesystem::path pdf_path, std::filesystem::path scratch_dir,
                         std::filesystem::path fonts_dir, pdf_import::ReaderOcrOptions ocr_options,
                         int jpeg_quality = 88);
    ~OcrInteractiveWorker();

    OcrInteractiveWorker(const OcrInteractiveWorker&) = delete;
    OcrInteractiveWorker& operator=(const OcrInteractiveWorker&) = delete;

    // Starts the worker and completes the initial PDF open/password handshake.
    WorkerStartResult start(const std::optional<std::string>& password = std::nullopt);

    // Sends one NDJSON request and waits for its matching response, automatically respawning the
    // worker once on crash / timeout / over-memory if `allow_retry` is true.
    nlohmann::json request(nlohmann::json payload,
                           std::chrono::milliseconds timeout = std::chrono::seconds(90),
                           bool allow_retry = true);

    // Updates OCR configuration (settings.changed) and pushes `set-ocr-config` to the live worker.
    void set_ocr_config(const pdf_import::ReaderOcrOptions& ocr_options);

    // Force-kills the live worker (e.g. to interrupt a heavy page during cancellation); the next
    // `request()` automatically respawns it using the stored in-memory password.
    void kill_worker();

    // Cleanly shuts down the worker with `quit`.
    void stop();

    bool is_started() const;

private:
    WorkerStartResult start_locked(const std::optional<std::string>& password);
    bool respawn_locked();
    nlohmann::json send_and_wait_locked(nlohmann::json payload, std::chrono::milliseconds timeout,
                                        bool& transport_failed);

    mutable std::mutex mutex_;
    std::filesystem::path pdf_path_;
    std::filesystem::path scratch_dir_;
    std::filesystem::path fonts_dir_;
    pdf_import::ReaderOcrOptions ocr_options_;
    int jpeg_quality_ = 88;
    // Retained strictly in memory (never written to disk or logs) for crash-recovery respawns.
    std::optional<std::string> accepted_password_;
    std::optional<std::string> accepted_owner_password_;
    std::unique_ptr<pdf_import::ReaderProcess> proc_;
    std::uint64_t next_id_ = 1;
    bool stopped_ = false;
};

}  // namespace mfbe::ocr_project
