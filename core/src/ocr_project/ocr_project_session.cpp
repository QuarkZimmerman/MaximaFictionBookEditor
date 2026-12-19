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
                {"invert", cl.invert}};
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

RenderedImageResponse OcrProjectSession::render_cached(const std::string& page_id,
                                                       const std::string& kind, int dpi,
                                                       bool apply_cleanup, int rev,
                                                       const std::string& area_id) {
    RenderedImageResponse resp;
    std::optional<OcrLogicalPage> page;
    std::optional<NormalizedRect> crop_rect;
    bool effective_cleanup = apply_cleanup;
    std::string effective_page_id = page_id;

    {
        std::lock_guard<std::mutex> lock(state_mutex_);
        if (kind == "cover") {
            if (!project_.cover.has_value()) {
                resp.error = "no cover set";
                return resp;
            }
            effective_page_id = project_.cover->page_id;
            effective_cleanup = project_.cover->apply_page_cleanup;
            for (const auto& p : project_.pages) {
                if (p.id == effective_page_id) {
                    page = p;
                    if (project_.cover->kind == "area") {
                        for (const auto& a : p.areas) {
                            if (a.id == project_.cover->area_id) {
                                crop_rect = a.rect;
                                effective_cleanup = a.apply_page_cleanup;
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
                                crop_rect = a.rect;
                                effective_cleanup =
                                    a.type == "image" ? a.apply_page_cleanup : apply_cleanup;
                                found_area = true;
                                break;
                            }
                        }
                        if (!found_area) {
                            resp.error = "unknown areaId";
                            return resp;
                        }
                    }
                    break;
                }
            }
        }
    }

    if (!page.has_value()) {
        resp.error = "unknown pageId";
        return resp;
    }

    // Fast path: untransformed full-page views (`page` / `page-png`) serve the stored lossless PNG
    // directly from scratch without queueing behind sidebar thumbnails on the single worker.
    const bool identity_transform =
        page->transform.rotation_cw == 0 && std::abs(page->transform.skew_deg) < 0.01 &&
        page->transform.crop.left < 1e-4 && page->transform.crop.top < 1e-4 &&
        page->transform.crop.right < 1e-4 && page->transform.crop.bottom < 1e-4;
    const bool cleanup_active =
        effective_cleanup &&
        (page->cleanup.background_norm || page->cleanup.despeckle || page->cleanup.invert ||
         page->cleanup.brightness != 0 || page->cleanup.contrast != 0);
    if ((kind == "page" || kind == "page-png") && !crop_rect.has_value() && identity_transform &&
        !cleanup_active && !page->image_entry.empty()) {
        const fs::path raw_png = scratch_dir_ / platform::path_from_utf8(page->image_entry);
        std::error_code ec;
        if (fs::is_regular_file(raw_png, ec)) {
            try {
                resp.bytes = atomic_file::read_file(raw_png);
                resp.content_type = "image/png";
                resp.ok = true;
                return resp;
            } catch (...) {
                // Fall through to worker render if direct read fails.
            }
        }
    }

    const bool lossless_png = (kind == "page-png" || kind == "area-png");
    int max_dim = 2400;
    int quality = 88;
    if (kind == "thumb") {
        max_dim = 160;
        quality = 78;
    } else if (kind == "cover") {
        max_dim = 640;
        quality = 85;
    } else if (lossless_png) {
        max_dim = 0;  // native full resolution lossless PNG for clipboard / export
    } else {
        const int req_dpi = std::clamp(dpi > 0 ? dpi : 150, 72, 220);
        max_dim = req_dpi <= 110 ? 1400 : 2400;
        quality = 88;
    }

    const std::string ext = lossless_png ? ".png" : ".jpg";
    const std::string format = lossless_png ? "png" : "jpg";
    std::string key = sanitize_cache_token(kind) + "_" + sanitize_cache_token(effective_page_id) +
                      "_" + sanitize_cache_token(page->image_entry) + "_r" + std::to_string(rev) +
                      "_m" + std::to_string(max_dim) + "_c" + (effective_cleanup ? "1" : "0");
    if (crop_rect.has_value()) {
        key += "_x" + std::to_string(static_cast<int>(crop_rect->x * 1000)) + "_" +
               std::to_string(static_cast<int>(crop_rect->y * 1000)) + "_" +
               std::to_string(static_cast<int>(crop_rect->w * 1000)) + "_" +
               std::to_string(static_cast<int>(crop_rect->h * 1000));
    }

    {
        std::lock_guard<std::mutex> lock(cache_mutex_);
        if (const auto it = cache_index_.find(key); it != cache_index_.end()) {
            std::error_code ec;
            if (fs::is_regular_file(it->second->path, ec)) {
                try {
                    resp.bytes = atomic_file::read_file(it->second->path);
                    resp.content_type = it->second->content_type;
                    resp.ok = true;
                    cache_lru_.splice(cache_lru_.begin(), cache_lru_, it->second);
                    return resp;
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

    const std::string rel_file = "cache/" + key + ext;
    json req{{"op", "render"},
             {"imageEntry", page->image_entry},
             {"dpi", page->dpi},
             {"maxDim", max_dim},
             {"format", format},
             {"quality", quality},
             {"outFile", rel_file},
             {"transform", transform_to_req_json(page->transform)},
             {"cleanup", cleanup_to_req_json(page->cleanup)},
             {"applyCleanup", effective_cleanup}};
    if (crop_rect.has_value()) {
        req["rect"] = {
            {"x", crop_rect->x}, {"y", crop_rect->y}, {"w", crop_rect->w}, {"h", crop_rect->h}};
    }

    const json reply = worker_->request(std::move(req), std::chrono::seconds(45), true);
    if (!reply.value("ok", false)) {
        resp.error = reply.value("message", std::string("render failed"));
        return resp;
    }

    const fs::path file_path = scratch_dir_ / "cache" / (key + ext);
    try {
        resp.bytes = atomic_file::read_file(file_path);
    } catch (const std::exception& e) {
        resp.error = e.what();
        return resp;
    }
    resp.content_type = reply.value(
        "contentType", lossless_png ? std::string("image/png") : std::string("image/jpeg"));
    resp.ok = true;

    {
        std::lock_guard<std::mutex> lock(cache_mutex_);
        if (const auto existing = cache_index_.find(key); existing != cache_index_.end()) {
            cache_bytes_ = cache_bytes_ >= existing->second->size_bytes
                               ? cache_bytes_ - existing->second->size_bytes
                               : 0;
            cache_lru_.erase(existing->second);
            cache_index_.erase(existing);
        }
        CacheEntry entry{key, file_path, resp.content_type,
                         static_cast<std::uint64_t>(resp.bytes.size())};
        cache_lru_.push_front(std::move(entry));
        cache_index_[key] = cache_lru_.begin();
        cache_bytes_ += static_cast<std::uint64_t>(resp.bytes.size());
        evict_cache_locked();
    }

    return resp;
}

void OcrProjectSession::cleanup() {
    if (cleaned_) {
        return;
    }
    cleaned_ = true;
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
