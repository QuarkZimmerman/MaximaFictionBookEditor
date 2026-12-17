// Feature 025 (T013; contracts/rpc-api.md §3, §6):
// Per-session Manual OCR state, bounded <= 128 MiB disk LRU render cache, synthetic docId sync,
// and thread-safe OcrProjectRegistry with live OCR settings propagation and clean teardown.
#pragma once

#include "ocr_project/ocr_project_worker.hpp"

#include <mfbe/ocr_project.hpp>

#include <cstdint>
#include <filesystem>
#include <list>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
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
                      std::map<std::string, std::filesystem::path> source_disk_paths,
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
    const std::map<std::string, std::filesystem::path>& source_disk_paths() const {
        return source_disk_paths_;
    }

    std::optional<std::filesystem::path> project_path() const;
    void set_project_path(std::filesystem::path path);

    OcrProjectDocument project_snapshot() const;
    void update_project(const OcrProjectDocument& next_project);

    // Finds a snapshot of one logical page by ID (nullopt if missing).
    std::optional<OcrLogicalPage> find_page(const std::string& page_id) const;

    // Updates a single area's recognition record inside the session state (preserving other edits).
    void set_area_recognition(const std::string& page_id, const std::string& area_id,
                              const OcrAreaRecognition& rec);

    // Renders or returns cached JPEG/PNG bytes for GET /ocr-project/:sessionId/render.
    RenderedImageResponse render_cached(const std::string& page_id, const std::string& kind,
                                        int dpi, bool apply_cleanup, int rev);

    OcrInteractiveWorker& worker() { return *worker_; }

    // Shuts down worker and deletes session scratch folder. Safe to call more than once.
    void cleanup();

private:
    struct CacheEntry {
        std::string key;
        std::filesystem::path path;
        std::string content_type;
        std::uint64_t size_bytes = 0;
    };

    void evict_cache_locked();

    std::string session_id_;
    std::string doc_id_;
    std::string owner_client_id_;
    std::filesystem::path scratch_dir_;
    std::filesystem::path cache_dir_;
    std::map<std::string, std::filesystem::path> source_disk_paths_;

    mutable std::mutex state_mutex_;
    std::optional<std::filesystem::path> project_path_;
    OcrProjectDocument project_;

    std::mutex cache_mutex_;
    std::list<CacheEntry> cache_lru_;  // front = most recently used
    std::unordered_map<std::string, std::list<CacheEntry>::iterator> cache_index_;
    std::uint64_t cache_bytes_ = 0;

    std::unique_ptr<OcrInteractiveWorker> worker_;
    bool cleaned_ = false;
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
