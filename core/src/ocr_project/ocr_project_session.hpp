// Feature 025 (T013; contracts/rpc-api.md §3, §6):
// Per-session Manual OCR state, bounded <= 128 MiB disk LRU render cache, synthetic docId sync,
// and thread-safe OcrProjectRegistry with live OCR settings propagation and clean teardown.
#pragma once

#include "ocr_project/ocr_project_worker.hpp"

#include <mfbe/ocr_project.hpp>

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <functional>
#include <list>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace mfbe::ocr_project {

struct RenderedImageResponse {
    bool ok = false;
    std::string content_type;
    std::string bytes;
    std::string error;
};

class OcrProjectSession {
public:
    static constexpr std::uint64_t kMaxDiskCacheBytes = 128ull * 1024 * 1024;  // 128 MiB cap

    OcrProjectSession(std::string session_id, std::string doc_id, std::filesystem::path scratch_dir,
                      std::optional<std::filesystem::path> project_path, OcrProjectDocument project,
                      std::unique_ptr<OcrInteractiveWorker> worker,
                      std::string owner_client_id = {});
    ~OcrProjectSession();

    OcrProjectSession(const OcrProjectSession&) = delete;
    OcrProjectSession& operator=(const OcrProjectSession&) = delete;

    const std::string& session_id() const { return session_id_; }
    const std::string& doc_id() const { return doc_id_; }
    const std::string& owner_client_id() const { return owner_client_id_; }
    const std::filesystem::path& scratch_dir() const { return scratch_dir_; }

    std::optional<std::filesystem::path> project_path() const;
    void set_project_path(std::filesystem::path path);

    OcrProjectDocument project_snapshot() const;
    void update_project(const OcrProjectDocument& next_project);

    // Finds a snapshot of one logical page by ID (nullopt if missing).
    std::optional<OcrLogicalPage> find_page(const std::string& page_id) const;

    // Updates a single area's recognition record inside the session state (preserving other edits).
    void set_area_recognition(const std::string& page_id, const std::string& area_id,
                              const OcrAreaRecognition& rec);

    // Fast non-blocking path for GET /ocr-project/:sessionId/render: returns validation errors,
    // untransformed full-page scratch PNGs, or disk LRU cache hits without touching the worker.
    // Returns std::nullopt when the request must run on the background render queue.
    std::optional<RenderedImageResponse> try_render_fast(const std::string& page_id,
                                                         const std::string& kind, int dpi,
                                                         bool apply_cleanup, int rev,
                                                         const std::string& area_id = {});

    // Renders or returns cached JPEG/PNG bytes for GET /ocr-project/:sessionId/render.
    // Supports kind = "page" | "thumb" | "cover" | "page-png" | "area-png" (with optional area_id).
    RenderedImageResponse render_cached(const std::string& page_id, const std::string& kind,
                                        int dpi, bool apply_cleanup, int rev,
                                        const std::string& area_id = {});

    // Dispatches a cache-miss render onto the session's background priority thread so sidebar
    // thumbnails never block the loopback event loop or preempt active page renders.
    void enqueue_render_async(std::string page_id, std::string kind, int dpi, bool apply_cleanup,
                              int rev, std::string area_id,
                              std::shared_ptr<std::atomic<bool>> aborted,
                              std::function<void(RenderedImageResponse)> on_done);

    OcrInteractiveWorker& worker() { return *worker_; }

    // Feature 027 (T009, T025): registers an active font-training job's stop/cancel hooks so
    // session close, mode switch, or client disconnect terminates the trainer subprocess cleanly.
    struct TrainingControlHooks {
        std::string job_id;
        std::function<void()> stop_best;
        std::function<void()> cancel;
    };
    bool try_begin_training(TrainingControlHooks hooks);
    bool request_stop_training_best(const std::string& job_id);
    void finish_training(const std::string& job_id);
    void cancel_active_training();

    // Feature 027: candidate training outputs pending user Keep/Discard review and scratch undo
    // backups of previous active font models (kept while the session remains open).
    struct TrainingCandidate {
        std::string candidate_id;
        std::string font_id;
        std::filesystem::path model_path;
        OcrTrainingIterationRecord record;
        std::optional<OcrFontStyleCalibration> style_calibration;
    };
    void put_training_candidate(TrainingCandidate candidate);
    std::optional<TrainingCandidate> take_training_candidate(const std::string& candidate_id);
    std::string record_font_undo_backup(const std::string& font_id,
                                        const std::filesystem::path& backup_path);
    std::optional<std::filesystem::path> find_font_undo_backup(
        const std::string& font_id, const std::string& revision_token) const;

    // Shuts down worker, cancels active training, and deletes session scratch folder.
    void cleanup();

private:
    struct CacheEntry {
        std::string key;
        std::filesystem::path path;
        std::string content_type;
        std::uint64_t size_bytes = 0;
    };

    struct PreparedRender {
        bool resolved = false;
        RenderedImageResponse immediate;
        OcrLogicalPage page;
        std::optional<NormalizedRect> crop_rect;
        bool effective_cleanup = true;
        int max_dim = 2400;
        int quality = 88;
        bool lossless_png = false;
        std::string ext;
        std::string format;
        std::string key;
    };

    struct PendingRender {
        std::string page_id;
        std::string kind;
        int dpi = 150;
        bool apply_cleanup = true;
        int rev = 0;
        std::string area_id;
        std::shared_ptr<std::atomic<bool>> aborted;
        std::function<void(RenderedImageResponse)> on_done;
    };

    PreparedRender prepare_or_fast_render(const std::string& page_id, const std::string& kind,
                                          int dpi, bool apply_cleanup, int rev,
                                          const std::string& area_id);
    void render_thread_main();
    void evict_cache_locked();

    std::string session_id_;
    std::string doc_id_;
    std::string owner_client_id_;
    std::filesystem::path scratch_dir_;
    std::filesystem::path cache_dir_;

    mutable std::mutex state_mutex_;
    std::optional<std::filesystem::path> project_path_;
    OcrProjectDocument project_;

    std::mutex cache_mutex_;
    std::list<CacheEntry> cache_lru_;  // front = most recently used
    std::unordered_map<std::string, std::list<CacheEntry>::iterator> cache_index_;
    std::uint64_t cache_bytes_ = 0;

    std::mutex render_mutex_;
    std::condition_variable render_cv_;
    std::deque<PendingRender> high_priority_renders_;
    std::deque<PendingRender> low_priority_renders_;
    bool render_stop_ = false;
    std::thread render_thread_;

    std::unique_ptr<OcrInteractiveWorker> worker_;
    mutable std::mutex training_mutex_;
    std::optional<TrainingControlHooks> active_training_;
    std::map<std::string, TrainingCandidate> candidates_;
    std::map<std::string, std::filesystem::path> font_undo_backups_;
    std::uint64_t next_undo_rev_ = 1;
    std::atomic<bool> cleaned_{false};
};

class OcrProjectRegistry {
public:
    OcrProjectRegistry() = default;
    ~OcrProjectRegistry();

    std::string next_session_id();
    void add(std::shared_ptr<OcrProjectSession> session);
    std::shared_ptr<OcrProjectSession> find(const std::string& session_id) const;
    // Closes and removes one session, returning its synthetic docId (or empty if not found).
    std::string close(const std::string& session_id);
    // Closes sessions owned by a disconnected RPC client so interactive workers never leak when a
    // tab reloads, closes, or crashes; returns their synthetic docIds.
    std::vector<std::string> close_by_owner(const std::string& client_id);
    // Closes every active session and tears down workers/scratch directories on server exit.
    std::vector<std::string> close_all();

    // Pushes updated OCR settings (`set-ocr-config`) to every live interactive worker.
    void notify_ocr_settings_changed(const pdf_import::ReaderOcrOptions& opts);

    // Removes leftover `state_dir/ocr-editor/*` folders from prior crashed runs (called once).
    void cleanup_stale_scratch(const std::filesystem::path& state_dir);

private:
    mutable std::mutex mutex_;
    std::map<std::string, std::shared_ptr<OcrProjectSession>> sessions_;
    std::uint64_t next_id_ = 1;
    bool stale_cleaned_ = false;
};

}  // namespace mfbe::ocr_project
