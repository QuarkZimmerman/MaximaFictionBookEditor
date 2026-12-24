// Feature 025 (T012; contracts/pdf-reader-interactive.md §2–§3):
// Core-side persistent `mfbe-pdf-reader --interactive` subprocess controller.
#include "ocr_project/ocr_project_worker.hpp"

#include <mfbe/log.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <chrono>

namespace mfbe::ocr_project {
namespace {

using nlohmann::json;

constexpr std::chrono::hours kIdleSilenceTimeout(24);

std::string reader_end_name(pdf_import::ReaderEnd end) {
    switch (end) {
        case pdf_import::ReaderEnd::running:
            return "running";
        case pdf_import::ReaderEnd::exited:
            return "exited";
        case pdf_import::ReaderEnd::crashed:
            return "crashed";
        case pdf_import::ReaderEnd::timed_out:
            return "timedOut";
        case pdf_import::ReaderEnd::over_memory:
            return "overMemory";
        case pdf_import::ReaderEnd::killed:
            return "killed";
    }
    return "unknown";
}

InteractivePdfMetadata parse_pdf_metadata(const json& ev) {
    InteractivePdfMetadata meta;
    if (ev.contains("metadata") && ev["metadata"].is_object()) {
        const auto& m = ev["metadata"];
        meta.title = m.value("title", std::string{});
        meta.author = m.value("author", std::string{});
        meta.subject = m.value("subject", std::string{});
        meta.keywords = m.value("keywords", std::string{});
        meta.lang = m.value("lang", std::string{});
    }
    return meta;
}

}  // namespace

PdfInspectResult inspect_pdf_pages(const std::filesystem::path& pdf_path,
                                   const std::optional<std::string>& password) {
    PdfInspectResult out;
    const auto reader_bin = pdf_import::find_reader();
    if (reader_bin.empty()) {
        out.error = "mfbe-pdf-reader executable not found";
        return out;
    }

    pdf_import::ReaderOptions opts;
    opts.reader = reader_bin;
    opts.pdf = pdf_path;
    opts.max_memory_mb = 512;
    opts.silence_timeout = std::chrono::seconds(30);
    opts.extra_args = {"--inspect-pdf"};
    if (password.has_value() && !password->empty()) {
        opts.extra_args.push_back("--password-stdin");
    }

    std::string start_err;
    auto proc = pdf_import::ReaderProcess::start(opts, start_err);
    if (!proc) {
        out.error = start_err.empty() ? "failed to start PDF inspector" : start_err;
        return out;
    }
    if (password.has_value() && !password->empty()) {
        proc->send_line(*password);
    }

    std::string line;
    while (proc->next_event(line, std::chrono::seconds(30))) {
        const json ev = json::parse(line, nullptr, false);
        if (!ev.is_object()) {
            continue;
        }
        const std::string event = ev.value("event", std::string{});
        if (event == "needs-password") {
            out.needs_password = true;
            break;
        }
        if (event == "wrong-password") {
            out.needs_password = true;
            out.wrong_password = true;
            break;
        }
        if (event == "owner-password") {
            out.needs_password = true;
            out.owner_password = true;
            break;
        }
        if (event == "failed") {
            out.error = ev.value("reason", std::string("damaged"));
            break;
        }
        if (event == "inspected") {
            out.ok = true;
            out.pages = ev.value("pages", 0);
            out.metadata = parse_pdf_metadata(ev);
            break;
        }
    }
    proc->kill();
    if (!out.ok && !out.needs_password && out.error.empty()) {
        out.error = "PDF inspection ended (" + reader_end_name(proc->end()) + ")";
    }
    return out;
}

PdfImportPagesResult import_pdf_to_ocr_pages(
    const std::filesystem::path& pdf_path, const std::filesystem::path& scratch_dir,
    const std::filesystem::path& fonts_dir, int requested_dpi,
    const std::optional<std::string>& password,
    const std::function<void(int done, int total)>& on_progress,
    const std::function<bool()>& is_cancelled) {
    PdfImportPagesResult out;
    const auto reader_bin = pdf_import::find_reader();
    if (reader_bin.empty()) {
        out.error = "mfbe-pdf-reader executable not found";
        return out;
    }

    std::error_code ec;
    std::filesystem::create_directories(scratch_dir / "pages", ec);

    pdf_import::ReaderOptions opts;
    opts.reader = reader_bin;
    opts.pdf = pdf_path;
    opts.folder = scratch_dir;
    opts.fonts = fonts_dir;
    opts.max_memory_mb = 1536;
    opts.silence_timeout = std::chrono::seconds(90);
    opts.extra_args = {
        "--import-ocr-pages", "--dpi",
        std::to_string(requested_dpi == 0 ? 0 : std::clamp(requested_dpi, 100, 600))};

    std::string start_err;
    auto proc = pdf_import::ReaderProcess::start(opts, start_err);
    if (!proc) {
        out.error = start_err.empty() ? "failed to start PDF page importer" : start_err;
        return out;
    }

    bool sent_user_pw = false;
    bool sent_owner_pw = false;
    int total_pages = 0;
    std::string line;

    for (;;) {
        if (is_cancelled && is_cancelled()) {
            out.cancelled = true;
            proc->kill();
            return out;
        }
        if (!proc->next_event(line, std::chrono::seconds(90))) {
            if (is_cancelled && is_cancelled()) {
                out.cancelled = true;
                proc->kill();
                return out;
            }
            out.error = "PDF import exited unexpectedly (" + reader_end_name(proc->end()) + ")";
            proc->kill();
            return out;
        }
        const json ev = json::parse(line, nullptr, false);
        if (!ev.is_object()) {
            continue;
        }
        const std::string event = ev.value("event", std::string{});
        if (event == "needs-password") {
            if (password.has_value() && !password->empty() && !sent_user_pw) {
                sent_user_pw = true;
                proc->send_line(*password);
                continue;
            }
            out.needs_password = true;
            proc->send_line("");
            proc->kill();
            return out;
        }
        if (event == "wrong-password") {
            out.needs_password = true;
            out.wrong_password = true;
            proc->send_line("");
            proc->kill();
            return out;
        }
        if (event == "owner-password") {
            if (password.has_value() && !password->empty() && !sent_owner_pw) {
                sent_owner_pw = true;
                proc->send_line(*password);
                continue;
            }
            out.needs_password = true;
            out.owner_password = true;
            proc->send_line("");
            proc->kill();
            return out;
        }
        if (event == "failed") {
            const std::string reason = ev.value("reason", std::string("damaged"));
            if (reason == "copyForbidden" && sent_owner_pw) {
                out.needs_password = true;
                out.owner_password = true;
                out.wrong_password = true;
            } else {
                out.error = ev.value("detail", reason);
            }
            proc->kill();
            return out;
        }
        if (event == "opened") {
            total_pages = ev.value("pages", 0);
            out.metadata = parse_pdf_metadata(ev);
            if (total_pages > 0) {
                out.pages.reserve(static_cast<std::size_t>(total_pages));
                if (on_progress) {
                    on_progress(0, total_pages);
                }
            }
            continue;
        }
        if (event == "page") {
            OcrLogicalPage lp;
            lp.id = ev.value("id", std::string{});
            lp.image_entry = ev.value("imageEntry", std::string{});
            lp.text_entry = ev.value("textEntry", std::string{});
            lp.width_px = std::max(0, ev.value("width", 0));
            lp.height_px = std::max(0, ev.value("height", 0));
            lp.dpi = std::clamp(ev.value("dpi", 300), 50, 2400);
            lp.has_embedded_text = ev.value("hasEmbeddedText", false);
            lp.source_page = ev.value("n", static_cast<int>(out.pages.size()) + 1);
            out.pages.push_back(std::move(lp));
            const int n = ev.value("n", static_cast<int>(out.pages.size()));
            const int tot = ev.value("total", total_pages);
            if (on_progress && tot > 0) {
                on_progress(n, tot);
            }
            continue;
        }
        if (event == "done") {
            out.ok = !out.pages.empty();
            if (!out.ok) {
                out.error = "PDF produced no pages";
            }
            proc->kill();
            return out;
        }
    }
}

OcrInteractiveWorker::OcrInteractiveWorker(std::filesystem::path pdf_path,
                                           std::filesystem::path scratch_dir,
                                           std::filesystem::path fonts_dir,
                                           pdf_import::ReaderOcrOptions ocr_options,
                                           int jpeg_quality)
    : pdf_path_(std::move(pdf_path)),
      scratch_dir_(std::move(scratch_dir)),
      fonts_dir_(std::move(fonts_dir)),
      ocr_options_(std::move(ocr_options)),
      jpeg_quality_(std::clamp(jpeg_quality, 1, 100)) {
    ocr_options_.enabled = true;
}

OcrInteractiveWorker::~OcrInteractiveWorker() {
    stop();
}

bool OcrInteractiveWorker::is_started() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return proc_ != nullptr;
}

WorkerStartResult OcrInteractiveWorker::start(const std::optional<std::string>& password) {
    std::lock_guard<std::mutex> lock(mutex_);
    stopped_ = false;
    return start_locked(password);
}

WorkerStartResult OcrInteractiveWorker::start_locked(const std::optional<std::string>& password) {
    WorkerStartResult out;
    if (proc_) {
        proc_->kill();
        proc_.reset();
    }

    const auto reader_bin = pdf_import::find_reader();
    if (reader_bin.empty()) {
        out.error = "mfbe-pdf-reader executable not found";
        return out;
    }

    pdf_import::ReaderOptions opts;
    opts.reader = reader_bin;
    opts.pdf = pdf_path_;
    opts.folder = scratch_dir_;
    opts.max_memory_mb = 1024;
    opts.quality = jpeg_quality_;
    opts.fonts = fonts_dir_;
    opts.silence_timeout = std::chrono::seconds(45);
    opts.ocr = ocr_options_;
    opts.ocr.enabled = true;
    opts.extra_args = {pdf_path_.empty() ? "--interactive-pages" : "--interactive"};
    opts.persistent_worker = true;

    std::string start_err;
    proc_ = pdf_import::ReaderProcess::start(opts, start_err);
    if (!proc_) {
        out.error = start_err.empty() ? "failed to start interactive PDF reader" : start_err;
        return out;
    }

    bool sent_user_pw = false;
    bool sent_owner_pw = false;
    std::string line;
    for (;;) {
        if (!proc_->next_event(line, std::chrono::seconds(45))) {
            out.error =
                "PDF reader exited before becoming ready (" + reader_end_name(proc_->end()) + ")";
            proc_->kill();
            proc_.reset();
            return out;
        }
        const json ev = json::parse(line, nullptr, false);
        if (!ev.is_object()) {
            continue;
        }
        const std::string event = ev.value("event", std::string{});
        if (event == "needs-password") {
            if (password.has_value() && !password->empty() && !sent_user_pw) {
                sent_user_pw = true;
                proc_->send_line(*password);
                continue;
            }
            out.needs_password = true;
            proc_->send_line("");
            proc_->kill();
            proc_.reset();
            return out;
        }
        if (event == "wrong-password") {
            out.needs_password = true;
            out.wrong_password = true;
            proc_->send_line("");
            proc_->kill();
            proc_.reset();
            return out;
        }
        if (event == "owner-password") {
            if (accepted_owner_password_.has_value() && !accepted_owner_password_->empty() &&
                !sent_owner_pw) {
                sent_owner_pw = true;
                proc_->send_line(*accepted_owner_password_);
                continue;
            }
            if (password.has_value() && !password->empty() && !sent_owner_pw) {
                sent_owner_pw = true;
                proc_->send_line(*password);
                continue;
            }
            out.needs_password = true;
            out.owner_password = true;
            proc_->send_line("");
            proc_->kill();
            proc_.reset();
            return out;
        }
        if (event == "failed") {
            const std::string reason = ev.value("reason", std::string("damaged"));
            if (reason == "copyForbidden" && sent_owner_pw) {
                out.needs_password = true;
                out.owner_password = true;
                out.wrong_password = true;
            } else {
                out.error = reason;
            }
            proc_->kill();
            proc_.reset();
            return out;
        }
        if (event == "ready") {
            if (sent_user_pw && password.has_value()) {
                accepted_password_ = *password;
            }
            if (sent_owner_pw && password.has_value()) {
                accepted_owner_password_ = *password;
            }
            out.opened = true;
            out.pages = ev.value("pages", 0);
            if (ev.contains("pageInfo") && ev["pageInfo"].is_array()) {
                for (const auto& pi : ev["pageInfo"]) {
                    if (!pi.is_object()) {
                        continue;
                    }
                    InteractivePageInfo info;
                    info.page = pi.value("page", 1);
                    info.width_pts = pi.value("widthPts", 595.0);
                    info.height_pts = pi.value("heightPts", 842.0);
                    info.has_embedded_text = pi.value("hasEmbeddedText", false);
                    out.page_info.push_back(info);
                }
            }
            if (ev.contains("metadata") && ev["metadata"].is_object()) {
                const auto& m = ev["metadata"];
                out.metadata.title = m.value("title", std::string{});
                out.metadata.author = m.value("author", std::string{});
                out.metadata.subject = m.value("subject", std::string{});
                out.metadata.keywords = m.value("keywords", std::string{});
                out.metadata.lang = m.value("lang", std::string{});
            }
            proc_->set_silence_timeout(kIdleSilenceTimeout);
            return out;
        }
    }
}

bool OcrInteractiveWorker::respawn_locked(const std::string& reason_override) {
    if (stopped_) {
        return false;
    }
    const std::string reason = !reason_override.empty()
                                   ? reason_override
                                   : (proc_ ? reader_end_name(proc_->end()) : "notRunning");
    log::warning("core", "ocr.workerRestarted",
                 "Interactive PDF OCR worker ended unexpectedly; respawning",
                 log::extras({{"reason", reason}}));
    const WorkerStartResult res = start_locked(accepted_password_);
    return res.opened;
}

json OcrInteractiveWorker::send_and_wait_locked(json payload, std::chrono::milliseconds timeout,
                                                bool& transport_failed) {
    transport_failed = false;
    if (!proc_) {
        transport_failed = true;
        return json{
            {"ok", false}, {"error", "workerNotRunning"}, {"message", "Worker not started"}};
    }
    const std::uint64_t id = next_id_++;
    payload["id"] = id;
    proc_->set_silence_timeout(timeout);
    const std::string wire = payload.dump(-1, ' ', false, json::error_handler_t::replace);
    if (!proc_->send_line(wire)) {
        transport_failed = true;
        return json{
            {"ok", false}, {"error", "workerWriteFailed"}, {"message", "Worker pipe closed"}};
    }

    const auto deadline = std::chrono::steady_clock::now() + timeout;
    std::string line;
    while (std::chrono::steady_clock::now() < deadline) {
        const auto remaining = std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now());
        if (remaining.count() <= 0) {
            break;
        }
        if (!proc_->next_event(line, remaining)) {
            transport_failed = true;
            return json{{"ok", false},
                        {"error", "workerDied"},
                        {"message", "Worker ended (" + reader_end_name(proc_->end()) + ")"}};
        }
        const json reply = json::parse(line, nullptr, false);
        if (!reply.is_object()) {
            continue;
        }
        if (reply.contains("id") && reply["id"].is_number_unsigned() &&
            reply["id"].get<std::uint64_t>() == id) {
            proc_->set_silence_timeout(kIdleSilenceTimeout);
            return reply;
        }
        if (reply.contains("id") && reply["id"].is_number_integer() &&
            reply["id"].get<std::int64_t>() == static_cast<std::int64_t>(id)) {
            proc_->set_silence_timeout(kIdleSilenceTimeout);
            return reply;
        }
    }
    transport_failed = true;
    return json{{"ok", false}, {"error", "workerTimeout"}, {"message", "Worker timed out"}};
}

json OcrInteractiveWorker::request(json payload, std::chrono::milliseconds timeout,
                                   bool allow_retry) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (stopped_) {
        return json{{"ok", false}, {"error", "workerStopped"}, {"message", "Worker stopped"}};
    }
    if (!proc_ && !respawn_locked()) {
        return json{{"ok", false},
                    {"error", "workerRestartFailed"},
                    {"message", "Failed to start interactive OCR worker"}};
    }

    bool transport_failed = false;
    json reply = send_and_wait_locked(payload, timeout, transport_failed);
    if (!transport_failed) {
        return reply;
    }
    // Capture failure reason before killing/resetting proc_ so respawn logs reflect the real cause.
    const std::string fail_reason = proc_ ? reader_end_name(proc_->end()) : "notRunning";
    if (proc_) {
        proc_->kill();
        proc_.reset();
    }
    if (!respawn_locked(fail_reason) || !allow_retry) {
        return reply;
    }
    transport_failed = false;
    return send_and_wait_locked(std::move(payload), timeout, transport_failed);
}

void OcrInteractiveWorker::set_ocr_config(const pdf_import::ReaderOcrOptions& ocr_options) {
    std::lock_guard<std::mutex> lock(mutex_);
    ocr_options_ = ocr_options;
    ocr_options_.enabled = true;
    auto purge_staged_traineddata = [&] {
        const auto tess_dir = scratch_dir_ / "tessdata";
        std::error_code ec;
        if (!std::filesystem::is_directory(tess_dir, ec)) {
            return;
        }
        std::vector<std::filesystem::path> stale;
        for (const auto& entry : std::filesystem::directory_iterator(tess_dir, ec)) {
            std::error_code item_ec;
            if ((entry.is_regular_file(item_ec) || entry.is_symlink(item_ec)) &&
                entry.path().extension() == ".traineddata") {
                stale.push_back(entry.path());
            }
        }
        for (const auto& p : stale) {
            std::error_code rm_ec;
            std::filesystem::remove(p, rm_ec);
        }
    };
    if (!proc_ || stopped_) {
        purge_staged_traineddata();
        return;
    }
    json dirs = json::array();
    for (const auto& d : ocr_options_.dirs) {
        if (!d.empty()) {
            dirs.push_back(platform::utf8_from_path(d));
        }
    }
    json req{{"op", "set-ocr-config"},
             {"autoDetect", ocr_options_.auto_detect},
             {"languages", ocr_options_.languages},
             {"ocrDirs", std::move(dirs)}};
    bool failed = false;
    (void)send_and_wait_locked(std::move(req), std::chrono::seconds(15), failed);
    if (failed && proc_) {
        proc_->kill();
        proc_.reset();
    }
    purge_staged_traineddata();
}

void OcrInteractiveWorker::kill_worker() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (proc_) {
        proc_->kill();
        proc_.reset();
    }
}

void OcrInteractiveWorker::stop() {
    std::lock_guard<std::mutex> lock(mutex_);
    stopped_ = true;
    if (!proc_) {
        return;
    }
    bool failed = false;
    (void)send_and_wait_locked(json{{"op", "quit"}}, std::chrono::milliseconds(500), failed);
    proc_->kill();
    proc_.reset();
}

}  // namespace mfbe::ocr_project
