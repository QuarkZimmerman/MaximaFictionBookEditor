// Feature 025 (T012; contracts/pdf-reader-interactive.md §2–§3):
// Core-side persistent `mfbe-pdf-reader --interactive` subprocess controller with serialized
// NDJSON request/response marshalling, OS resource limits, and automatic crash-recovery respawn.
#pragma once

#include "pdf/import/reader_process.hpp"

#include <mfbe/ocr_project.hpp>

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <functional>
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

struct PdfInspectResult {
    bool ok = false;
    bool needs_password = false;
    bool wrong_password = false;
    bool owner_password = false;
    int pages = 0;
    InteractivePdfMetadata metadata;
    std::string error;
};

struct PdfImportPagesResult {
    bool ok = false;
    bool needs_password = false;
    bool wrong_password = false;
    bool owner_password = false;
    bool cancelled = false;
    InteractivePdfMetadata metadata;
    std::vector<OcrLogicalPage> pages;
    std::string error;
};

// Fast non-rasterizing inspection of a PDF's page count and metadata (`--inspect-pdf`).
PdfInspectResult inspect_pdf_pages(const std::filesystem::path& pdf_path,
                                   const std::optional<std::string>& password = std::nullopt);

// Rasterizes every page of `pdf_path` into lossless `<scratch_dir>/pages/<uuid>.png` + optional
// `<scratch_dir>/pages/<uuid>.text.json` sidecars via `mfbe-pdf-reader --import-ocr-pages`.
// `requested_dpi == 0` uses Current (native scan image DPI / 300 DPI for vector pages); `100..600`
// forces a fixed render DPI.
PdfImportPagesResult import_pdf_to_ocr_pages(
    const std::filesystem::path& pdf_path, const std::filesystem::path& scratch_dir,
    const std::filesystem::path& fonts_dir, int requested_dpi,
    const std::optional<std::string>& password = std::nullopt,
    const std::function<void(int done, int total)>& on_progress = {},
    const std::function<bool()>& is_cancelled = {});

class OcrInteractiveWorker {
public:
    // When `pdf_path` is empty, spawns `--interactive-pages` operating directly on
    // `<scratch_dir>/pages/*.png`. When `pdf_path` is non-empty, spawns legacy `--interactive --pdf
    // <pdf_path>`.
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
    bool respawn_locked(const std::string& reason_override = {});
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
