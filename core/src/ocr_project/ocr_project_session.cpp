// Feature 025 (T013; contracts/rpc-api.md §3, §6):
// Per-session Manual OCR state, bounded <= 128 MiB disk LRU render cache, and OcrProjectRegistry.
#include "ocr_project/ocr_project_session.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cctype>
#include <cmath>
#include <system_error>

namespace mfbe::ocr_project {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

std::string sanitize_cache_token(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        if (std::isalnum(static_cast<unsigned char>(c)) != 0 || c == '_' || c == '-') {
            out.push_back(c);
        } else {
            out.push_back('_');
        }
    }
    return out.empty() ? "x" : out;
}

json transform_to_req_json(const OcrPageTransform& tr) {
    return json{{"rotationCw", tr.rotation_cw},
                {"skewDeg", tr.skew_deg},
                {"crop",
                 {{"left", tr.crop.left},
                  {"top", tr.crop.top},
                  {"right", tr.crop.right},
                  {"bottom", tr.crop.bottom}}}};
}

json cleanup_to_req_json(const OcrScanCleanup& cl) {
    return json{{"backgroundNorm", cl.background_norm},
                {"despeckle", cl.despeckle},
                {"brightness", cl.brightness},
                {"contrast", cl.contrast},
                {"invert", cl.invert},
                {"adaptiveBinarize", cl.adaptive_binarize},
                {"binarizeThreshold", cl.binarize_threshold},
                {"strokeWeight", cl.stroke_weight}};
}

}  // namespace

OcrProjectSession::OcrProjectSession(std::string session_id, std::string doc_id,
                                     fs::path scratch_dir, std::optional<fs::path> project_path,
                                     OcrProjectDocument project,
                                     std::unique_ptr<OcrInteractiveWorker> worker,
                                     std::string owner_client_id)
    : session_id_(std::move(session_id)),
      doc_id_(std::move(doc_id)),
      owner_client_id_(std::move(owner_client_id)),
      scratch_dir_(std::move(scratch_dir)),
      cache_dir_(scratch_dir_ / "cache"),
      project_path_(std::move(project_path)),
      project_(std::move(project)),
      worker_(std::move(worker)) {
    std::error_code ec;
    fs::create_directories(cache_dir_, ec);
}

OcrProjectSession::~OcrProjectSession() {
    cleanup();
}

std::optional<fs::path> OcrProjectSession::project_path() const {
    std::lock_guard<std::mutex> lock(state_mutex_);
    return project_path_;
}

void OcrProjectSession::set_project_path(fs::path path) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    project_path_ = std::move(path);
}

OcrProjectDocument OcrProjectSession::project_snapshot() const {
    std::lock_guard<std::mutex> lock(state_mutex_);
    return project_;
}

void OcrProjectSession::update_project(const OcrProjectDocument& next_project) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    // Preserve page image/text asset bindings by page UUID when callers sync partial page JSON.
    struct PageAssetInfo {
        std::string image_entry;
        std::string text_entry;
        int width_px = 0;
        int height_px = 0;
        int dpi = 300;
        bool has_embedded_text = false;
    };
    std::map<std::string, PageAssetInfo> assets_by_id;
    for (const auto& p : project_.pages) {
        assets_by_id[p.id] = PageAssetInfo{p.image_entry, p.text_entry, p.width_px,
                                           p.height_px,   p.dpi,        p.has_embedded_text};
    }
    OcrProjectDocument merged = next_project;
    merged.schema_version = kProjectSchemaVersion;
    for (auto& p : merged.pages) {
        if (const auto it = assets_by_id.find(p.id); it != assets_by_id.end()) {
            if (p.image_entry.empty()) {
                p.image_entry = it->second.image_entry;
            }
            if (p.text_entry.empty() && it->second.has_embedded_text &&
                p.image_entry == it->second.image_entry) {
                p.text_entry = it->second.text_entry;
                p.has_embedded_text = true;
            }
            if (p.width_px <= 0) {
                p.width_px = it->second.width_px;
            }
            if (p.height_px <= 0) {
                p.height_px = it->second.height_px;
            }
            if (p.dpi <= 0) {
                p.dpi = it->second.dpi;
            }
        }
    }
    // Preserve page image/text and font model/line/calibration bindings when callers sync partial
    // JSON.
    std::map<std::string, std::string> font_models_by_id;
    std::map<std::string, std::pair<int, OcrFontStyleCalibration>> font_calibration_by_id;
    std::map<std::string, std::map<std::string, std::string>> font_line_entries;
    for (const auto& f : project_.trained_fonts) {
        if (f.has_model && !f.model_entry.empty()) {
            font_models_by_id[f.id] = f.model_entry;
        }
        if (f.style_calibration.has_value()) {
            font_calibration_by_id[f.id] = {f.iteration, *f.style_calibration};
        }
        auto& lmap = font_line_entries[f.id];
        for (const auto& s : f.samples) {
            if (!s.image_entry.empty()) {
                lmap[s.id] = s.image_entry;
            }
        }
    }
    for (auto& f : merged.trained_fonts) {
        if (f.has_model && f.model_entry.empty()) {
            if (const auto fit = font_models_by_id.find(f.id); fit != font_models_by_id.end()) {
                f.model_entry = fit->second;
            }
        }
        if (!f.style_calibration.has_value()) {
            if (const auto cit = font_calibration_by_id.find(f.id);
                cit != font_calibration_by_id.end() && cit->second.first == f.iteration) {
                f.style_calibration = cit->second.second;
            }
        }
        if (const auto lmit = font_line_entries.find(f.id); lmit != font_line_entries.end()) {
            for (auto& s : f.samples) {
                if (s.image_entry.empty()) {
                    if (const auto sit = lmit->second.find(s.id); sit != lmit->second.end()) {
                        s.image_entry = sit->second;
                    }
                }
            }
        }
    }
    normalize_project(merged);
    project_ = std::move(merged);
}

std::optional<OcrLogicalPage> OcrProjectSession::find_page(const std::string& page_id) const {
    std::lock_guard<std::mutex> lock(state_mutex_);
    for (const auto& p : project_.pages) {
        if (p.id == page_id) {
            return p;
        }
    }
    return std::nullopt;
}

void OcrProjectSession::set_area_recognition(const std::string& page_id, const std::string& area_id,
                                             const OcrAreaRecognition& rec) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    for (auto& p : project_.pages) {
        if (p.id != page_id) {
            continue;
        }
        for (auto& a : p.areas) {
            if (a.id == area_id) {
                a.recognition = rec;
                return;
            }
        }
    }
}

void OcrProjectSession::evict_cache_locked() {
    while (cache_bytes_ > kMaxDiskCacheBytes && !cache_lru_.empty()) {
        const CacheEntry oldest = cache_lru_.back();
        cache_lru_.pop_back();
        cache_index_.erase(oldest.key);
        if (cache_bytes_ >= oldest.size_bytes) {
            cache_bytes_ -= oldest.size_bytes;
        } else {
            cache_bytes_ = 0;
        }
        std::error_code ec;
        fs::remove(oldest.path, ec);
    }
}

OcrProjectSession::PreparedRender OcrProjectSession::prepare_or_fast_render(
    const std::string& page_id, const std::string& kind, int dpi, bool apply_cleanup, int rev,
    const std::string& area_id) {
    PreparedRender prep;
    std::optional<OcrLogicalPage> page;
    prep.effective_cleanup = apply_cleanup;
    std::string effective_page_id = page_id;

    {
        std::lock_guard<std::mutex> lock(state_mutex_);
        if (kind == "cover") {
            if (!project_.cover.has_value()) {
                prep.resolved = true;
                prep.immediate.error = "no cover set";
                return prep;
            }
            effective_page_id = project_.cover->page_id;
            prep.effective_cleanup = project_.cover->apply_page_cleanup;
            for (const auto& p : project_.pages) {
                if (p.id == effective_page_id) {
                    page = p;
                    if (project_.cover->kind == "area") {
                        for (const auto& a : p.areas) {
                            if (a.id == project_.cover->area_id) {
                                prep.crop_rect = a.rect;
                                prep.effective_cleanup = a.apply_page_cleanup;
                                break;
                            }
                        }
                    }
                    break;
                }
            }
        } else {
            for (const auto& p : project_.pages) {
                if (p.id == page_id) {
                    page = p;
                    if (kind == "area-png") {
                        bool found_area = false;
                        for (const auto& a : p.areas) {
                            if (a.id == area_id) {
                                prep.crop_rect = a.rect;
                                prep.effective_cleanup =
                                    a.type == "image" ? a.apply_page_cleanup : apply_cleanup;
                                found_area = true;
                                break;
                            }
                        }
                        if (!found_area) {
                            prep.resolved = true;
                            prep.immediate.error = "unknown areaId";
                            return prep;
                        }
                    }
                    break;
                }
            }
        }
    }

    if (!page.has_value()) {
        prep.resolved = true;
        prep.immediate.error = "unknown pageId";
        return prep;
    }

    // Fast path: untransformed full-page views (`page` / `page-png`) serve the stored lossless PNG
    // directly from scratch without queueing behind sidebar thumbnails on the single worker.
    const bool identity_transform =
        page->transform.rotation_cw == 0 && std::abs(page->transform.skew_deg) < 0.01 &&
        page->transform.crop.left < 1e-4 && page->transform.crop.top < 1e-4 &&
        page->transform.crop.right < 1e-4 && page->transform.crop.bottom < 1e-4;
    const bool cleanup_active =
        prep.effective_cleanup &&
        (page->cleanup.background_norm || page->cleanup.despeckle || page->cleanup.invert ||
         page->cleanup.brightness != 0 || page->cleanup.contrast != 0 ||
         page->cleanup.adaptive_binarize || page->cleanup.stroke_weight != 0);
    if ((kind == "page" || kind == "page-png") && !prep.crop_rect.has_value() &&
        identity_transform && !cleanup_active && !page->image_entry.empty()) {
        const fs::path raw_png = scratch_dir_ / platform::path_from_utf8(page->image_entry);
        std::error_code ec;
        if (fs::is_regular_file(raw_png, ec)) {
            try {
                prep.immediate.bytes = atomic_file::read_file(raw_png);
                prep.immediate.content_type = "image/png";
                prep.immediate.ok = true;
                prep.resolved = true;
                return prep;
            } catch (...) {
                // Fall through to worker render if direct read fails.
            }
        }
    }

    prep.lossless_png = (kind == "page-png" || kind == "area-png");
    prep.max_dim = 2400;
    prep.quality = 88;
    if (kind == "thumb") {
        prep.max_dim = 160;
        prep.quality = 78;
    } else if (kind == "cover") {
        prep.max_dim = 640;
        prep.quality = 85;
    } else if (prep.lossless_png) {
        prep.max_dim = 0;  // native full resolution lossless PNG for clipboard / export
    } else {
        const int req_dpi = std::clamp(dpi > 0 ? dpi : 150, 72, 220);
        prep.max_dim = req_dpi <= 110 ? 1400 : 2400;
        prep.quality = 88;
    }

    prep.ext = prep.lossless_png ? ".png" : ".jpg";
    prep.format = prep.lossless_png ? "png" : "jpg";
    prep.key = sanitize_cache_token(kind) + "_" + sanitize_cache_token(effective_page_id) + "_" +
               sanitize_cache_token(page->image_entry) + "_r" + std::to_string(rev) + "_m" +
               std::to_string(prep.max_dim) + "_c" + (prep.effective_cleanup ? "1" : "0");
    if (prep.crop_rect.has_value()) {
        prep.key += "_x" + std::to_string(static_cast<int>(prep.crop_rect->x * 1000)) + "_" +
                    std::to_string(static_cast<int>(prep.crop_rect->y * 1000)) + "_" +
                    std::to_string(static_cast<int>(prep.crop_rect->w * 1000)) + "_" +
                    std::to_string(static_cast<int>(prep.crop_rect->h * 1000));
    }

    {
        std::lock_guard<std::mutex> lock(cache_mutex_);
        if (const auto it = cache_index_.find(prep.key); it != cache_index_.end()) {
            std::error_code ec;
            if (fs::is_regular_file(it->second->path, ec)) {
                try {
                    prep.immediate.bytes = atomic_file::read_file(it->second->path);
                    prep.immediate.content_type = it->second->content_type;
                    prep.immediate.ok = true;
                    cache_lru_.splice(cache_lru_.begin(), cache_lru_, it->second);
                    prep.resolved = true;
                    return prep;
                } catch (...) {
                    // Fall through to re-render if cache file vanished.
                }
            }
            cache_bytes_ =
                cache_bytes_ >= it->second->size_bytes ? cache_bytes_ - it->second->size_bytes : 0;
            cache_lru_.erase(it->second);
            cache_index_.erase(it);
        }
    }

    prep.page = std::move(*page);
    return prep;
}

std::optional<RenderedImageResponse> OcrProjectSession::try_render_fast(
    const std::string& page_id, const std::string& kind, int dpi, bool apply_cleanup, int rev,
    const std::string& area_id) {
    PreparedRender prep = prepare_or_fast_render(page_id, kind, dpi, apply_cleanup, rev, area_id);
    if (prep.resolved) {
        return std::move(prep.immediate);
    }
    return std::nullopt;
}

RenderedImageResponse OcrProjectSession::render_cached(const std::string& page_id,
                                                       const std::string& kind, int dpi,
                                                       bool apply_cleanup, int rev,
                                                       const std::string& area_id) {
    PreparedRender prep = prepare_or_fast_render(page_id, kind, dpi, apply_cleanup, rev, area_id);
    if (prep.resolved) {
        return std::move(prep.immediate);
    }

    RenderedImageResponse resp;
    const std::string rel_file = "cache/" + prep.key + prep.ext;
    json req{{"op", "render"},
             {"imageEntry", prep.page.image_entry},
             {"dpi", prep.page.dpi},
             {"maxDim", prep.max_dim},
             {"format", prep.format},
             {"quality", prep.quality},
             {"outFile", rel_file},
             {"transform", transform_to_req_json(prep.page.transform)},
             {"cleanup", cleanup_to_req_json(prep.page.cleanup)},
             {"applyCleanup", prep.effective_cleanup}};
    if (prep.crop_rect.has_value()) {
        req["rect"] = {{"x", prep.crop_rect->x},
                       {"y", prep.crop_rect->y},
                       {"w", prep.crop_rect->w},
                       {"h", prep.crop_rect->h}};
    }

    const json reply = worker_->request(std::move(req), std::chrono::seconds(45), true);
    if (!reply.value("ok", false)) {
        resp.error = reply.value("message", std::string("render failed"));
        return resp;
    }

    const fs::path file_path = scratch_dir_ / "cache" / (prep.key + prep.ext);
    try {
        resp.bytes = atomic_file::read_file(file_path);
    } catch (const std::exception& e) {
        resp.error = e.what();
        return resp;
    }
    resp.content_type = reply.value(
        "contentType", prep.lossless_png ? std::string("image/png") : std::string("image/jpeg"));
    resp.ok = true;

    {
        std::lock_guard<std::mutex> lock(cache_mutex_);
        if (const auto existing = cache_index_.find(prep.key); existing != cache_index_.end()) {
            cache_bytes_ = cache_bytes_ >= existing->second->size_bytes
                               ? cache_bytes_ - existing->second->size_bytes
                               : 0;
            cache_lru_.erase(existing->second);
            cache_index_.erase(existing);
        }
        CacheEntry entry{prep.key, file_path, resp.content_type,
                         static_cast<std::uint64_t>(resp.bytes.size())};
        cache_lru_.push_front(std::move(entry));
        cache_index_[prep.key] = cache_lru_.begin();
        cache_bytes_ += static_cast<std::uint64_t>(resp.bytes.size());
        evict_cache_locked();
    }

    return resp;
}

void OcrProjectSession::enqueue_render_async(std::string page_id, std::string kind, int dpi,
                                             bool apply_cleanup, int rev, std::string area_id,
                                             std::shared_ptr<std::atomic<bool>> aborted,
                                             std::function<void(RenderedImageResponse)> on_done) {
    bool rejected = false;
    {
        std::lock_guard<std::mutex> lock(render_mutex_);
        if (render_stop_ || cleaned_.load(std::memory_order_acquire)) {
            rejected = true;
        } else {
            PendingRender task{
                std::move(page_id), std::move(kind),   dpi, apply_cleanup, rev, std::move(area_id),
                std::move(aborted), std::move(on_done)};
            if (task.kind == "thumb") {
                low_priority_renders_.push_back(std::move(task));
            } else {
                high_priority_renders_.push_back(std::move(task));
            }
            if (!render_thread_.joinable()) {
                render_thread_ = std::thread([this] { render_thread_main(); });
            }
            render_cv_.notify_one();
        }
    }
    if (rejected && on_done && (!aborted || !aborted->load(std::memory_order_acquire))) {
        RenderedImageResponse resp;
        resp.error = "session closed";
        on_done(std::move(resp));
    }
}

void OcrProjectSession::render_thread_main() {
    for (;;) {
        PendingRender task;
        {
            std::unique_lock<std::mutex> lock(render_mutex_);
            render_cv_.wait(lock, [this] {
                return render_stop_ || !high_priority_renders_.empty() ||
                       !low_priority_renders_.empty();
            });
            if (render_stop_) {
                return;
            }
            if (!high_priority_renders_.empty()) {
                task = std::move(high_priority_renders_.front());
                high_priority_renders_.pop_front();
            } else {
                task = std::move(low_priority_renders_.front());
                low_priority_renders_.pop_front();
            }
        }
        if (task.aborted && task.aborted->load(std::memory_order_acquire)) {
            continue;
        }
        RenderedImageResponse resp = render_cached(task.page_id, task.kind, task.dpi,
                                                   task.apply_cleanup, task.rev, task.area_id);
        if (task.on_done && (!task.aborted || !task.aborted->load(std::memory_order_acquire))) {
            task.on_done(std::move(resp));
        }
    }
}

bool OcrProjectSession::try_begin_training(TrainingControlHooks hooks) {
    if (cleaned_.load(std::memory_order_acquire)) {
        return false;
    }
    std::lock_guard<std::mutex> lock(training_mutex_);
    if (active_training_.has_value()) {
        return false;
    }
    active_training_ = std::move(hooks);
    return true;
}

bool OcrProjectSession::request_stop_training_best(const std::string& job_id) {
    std::function<void()> fn;
    {
        std::lock_guard<std::mutex> lock(training_mutex_);
        if (!active_training_.has_value()) {
            return false;
        }
        if (!job_id.empty() && active_training_->job_id != job_id) {
            return false;
        }
        fn = active_training_->stop_best;
    }
    if (fn) {
        fn();
        return true;
    }
    return false;
}

void OcrProjectSession::finish_training(const std::string& job_id) {
    std::lock_guard<std::mutex> lock(training_mutex_);
    if (active_training_.has_value() && (job_id.empty() || active_training_->job_id == job_id)) {
        active_training_.reset();
    }
}

void OcrProjectSession::cancel_active_training() {
    std::function<void()> fn;
    {
        std::lock_guard<std::mutex> lock(training_mutex_);
        if (active_training_.has_value()) {
            fn = active_training_->cancel;
            active_training_.reset();
        }
    }
    if (fn) {
        fn();
    }
}

void OcrProjectSession::put_training_candidate(TrainingCandidate candidate) {
    std::lock_guard<std::mutex> lock(training_mutex_);
    const std::string cid = candidate.candidate_id;
    candidates_[cid] = std::move(candidate);
}

std::optional<OcrProjectSession::TrainingCandidate> OcrProjectSession::take_training_candidate(
    const std::string& candidate_id) {
    std::lock_guard<std::mutex> lock(training_mutex_);
    const auto it = candidates_.find(candidate_id);
    if (it == candidates_.end()) {
        return std::nullopt;
    }
    TrainingCandidate out = std::move(it->second);
    candidates_.erase(it);
    return out;
}

std::string OcrProjectSession::record_font_undo_backup(const std::string& font_id,
                                                       const fs::path& backup_path) {
    std::lock_guard<std::mutex> lock(training_mutex_);
    const std::string token = "rev_" + std::to_string(next_undo_rev_++);
    font_undo_backups_[font_id + ":" + token] = backup_path;
    return token;
}

std::optional<fs::path> OcrProjectSession::find_font_undo_backup(
    const std::string& font_id, const std::string& revision_token) const {
    std::lock_guard<std::mutex> lock(training_mutex_);
    const auto it = font_undo_backups_.find(font_id + ":" + revision_token);
    if (it == font_undo_backups_.end()) {
        return std::nullopt;
    }
    return it->second;
}

void OcrProjectSession::cleanup() {
    if (cleaned_.exchange(true, std::memory_order_acq_rel)) {
        return;
    }
    cancel_active_training();
    std::vector<PendingRender> dropped;
    {
        std::lock_guard<std::mutex> lock(render_mutex_);
        render_stop_ = true;
        while (!high_priority_renders_.empty()) {
            dropped.push_back(std::move(high_priority_renders_.front()));
            high_priority_renders_.pop_front();
        }
        while (!low_priority_renders_.empty()) {
            dropped.push_back(std::move(low_priority_renders_.front()));
            low_priority_renders_.pop_front();
        }
    }
    render_cv_.notify_all();
    if (render_thread_.joinable()) {
        render_thread_.join();
    }
    for (auto& task : dropped) {
        if (task.on_done && (!task.aborted || !task.aborted->load(std::memory_order_acquire))) {
            RenderedImageResponse resp;
            resp.error = "session closed";
            task.on_done(std::move(resp));
        }
    }
    if (worker_) {
        worker_->stop();
    }
    if (!scratch_dir_.empty()) {
        std::error_code ec;
        fs::remove_all(scratch_dir_, ec);
    }
}

OcrProjectRegistry::~OcrProjectRegistry() {
    (void)close_all();
}

std::string OcrProjectRegistry::next_session_id() {
    std::lock_guard<std::mutex> lock(mutex_);
    return "ocr_" + std::to_string(next_id_++);
}

void OcrProjectRegistry::add(std::shared_ptr<OcrProjectSession> session) {
    if (!session) {
        return;
    }
    std::lock_guard<std::mutex> lock(mutex_);
    sessions_[session->session_id()] = std::move(session);
}

std::shared_ptr<OcrProjectSession> OcrProjectRegistry::find(const std::string& session_id) const {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto it = sessions_.find(session_id);
    return it == sessions_.end() ? nullptr : it->second;
}

std::string OcrProjectRegistry::close(const std::string& session_id) {
    std::shared_ptr<OcrProjectSession> session;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        const auto it = sessions_.find(session_id);
        if (it == sessions_.end()) {
            return {};
        }
        session = std::move(it->second);
        sessions_.erase(it);
    }
    const std::string doc_id = session->doc_id();
    session->cleanup();
    return doc_id;
}

std::vector<std::string> OcrProjectRegistry::close_by_owner(const std::string& client_id) {
    if (client_id.empty()) {
        return {};
    }
    std::vector<std::shared_ptr<OcrProjectSession>> owned;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto it = sessions_.begin(); it != sessions_.end();) {
            if (it->second && it->second->owner_client_id() == client_id) {
                owned.push_back(std::move(it->second));
                it = sessions_.erase(it);
            } else {
                ++it;
            }
        }
    }
    std::vector<std::string> doc_ids;
    for (auto& s : owned) {
        doc_ids.push_back(s->doc_id());
        s->cleanup();
    }
    return doc_ids;
}

std::vector<std::string> OcrProjectRegistry::close_all() {
    std::vector<std::shared_ptr<OcrProjectSession>> list;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (auto& [_, s] : sessions_) {
            list.push_back(std::move(s));
        }
        sessions_.clear();
    }
    std::vector<std::string> doc_ids;
    for (auto& s : list) {
        doc_ids.push_back(s->doc_id());
        s->cleanup();
    }
    return doc_ids;
}

void OcrProjectRegistry::notify_ocr_settings_changed(const pdf_import::ReaderOcrOptions& opts) {
    std::vector<std::shared_ptr<OcrProjectSession>> active;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& [_, s] : sessions_) {
            active.push_back(s);
        }
    }
    for (auto& s : active) {
        s->worker().set_ocr_config(opts);
    }
}

void OcrProjectRegistry::cleanup_stale_scratch(const fs::path& state_dir) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (stale_cleaned_) {
        return;
    }
    stale_cleaned_ = true;
    const fs::path root = state_dir / "ocr-editor";
    std::error_code ec;
    if (!fs::is_directory(root, ec)) {
        return;
    }
    for (const auto& entry : fs::directory_iterator(root, ec)) {
        const std::string name = platform::utf8_from_path(entry.path().filename());
        if (!sessions_.contains(name)) {
            std::error_code rm_ec;
            fs::remove_all(entry.path(), rm_ec);
        }
    }
}

}  // namespace mfbe::ocr_project
