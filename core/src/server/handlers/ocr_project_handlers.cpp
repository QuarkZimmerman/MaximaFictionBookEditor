// Feature 025 (contracts/rpc-api.md §3–§6) & Feature 026 (contracts/rpc-api.md §1):
// Manual OCR Editor Mode JSON-RPC handlers and authenticated loopback HTTP render route.
#include "ocr_project/ocr_font_trainer_runner.hpp"
#include "ocr_project/ocr_import_source_scanner.hpp"
#include "ocr_project/ocr_project_session.hpp"
#include "server/loopback_server.hpp"
#include "server/services.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/base64.hpp>
#include <mfbe/document_details.hpp>
#include <mfbe/fb2_reader.hpp>
#include <mfbe/fb2_writer.hpp>
#include <mfbe/json_codec.hpp>
#include <mfbe/log.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/ocr_accuracy.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/ocr_templates.hpp>
#include <mfbe/rpc.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <future>
#include <map>
#include <memory>
#include <optional>
#include <string>
#include <system_error>
#include <unordered_set>
#include <vector>

namespace mfbe::server {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

rpc::RpcError unknown_session(const std::string& session_id) {
    return rpc::RpcError(rpc::codes::kOcrProjectUnknownSession, "unknown OCR project session",
                         json{{"sessionId", session_id}});
}

rpc::RpcError project_invalid(const std::string& detail, const std::string& path = {}) {
    json data{{"detail", detail}};
    if (!path.empty()) {
        data["path"] = path;
    }
    return rpc::RpcError(rpc::codes::kOcrProjectInvalid, detail, std::move(data));
}

rpc::RpcError worker_failed(const std::string& detail) {
    return rpc::RpcError(rpc::codes::kOcrProjectWorkerFailed, detail, json{{"detail", detail}});
}

rpc::RpcError save_failed(const std::string& detail, const std::string& path = {}) {
    json data{{"detail", detail}};
    if (!path.empty()) {
        data["path"] = path;
    }
    return rpc::RpcError(rpc::codes::kOcrProjectSaveFailed, detail, std::move(data));
}

std::string lower_ascii(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

std::string absolute_utf8(const fs::path& p) {
    std::error_code ec;
    const fs::path abs = fs::absolute(p, ec);
    return platform::utf8_from_path(ec ? p : abs.lexically_normal());
}

std::string trim_copy(std::string_view s) {
    std::size_t a = 0;
    std::size_t b = s.size();
    while (a < b && std::isspace(static_cast<unsigned char>(s[a])) != 0) {
        ++a;
    }
    while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1])) != 0) {
        --b;
    }
    return std::string(s.substr(a, b - a));
}

template <typename Fn>
auto on_loop_thread(Services& services, Fn fn, rpc::JobControl* control = nullptr)
    -> decltype(fn()) {
    using Result = decltype(fn());
    if (!services.post) {
        return fn();
    }
    auto promise = std::make_shared<std::promise<Result>>();
    auto future = promise->get_future();
    const bool posted = services.post([promise, fn = std::move(fn)]() mutable {
        try {
            promise->set_value(fn());
        } catch (...) {
            promise->set_exception(std::current_exception());
        }
    });
    if (!posted) {
        throw rpc::RpcError(rpc::codes::kCancelled, "server is shutting down");
    }
    while (future.wait_for(std::chrono::milliseconds(50)) != std::future_status::ready) {
        if (control != nullptr && control->cancelled()) {
            throw rpc::RpcError(rpc::codes::kCancelled,
                                "cancelled while waiting for the server thread");
        }
    }
    return future.get();
}

std::shared_ptr<ocr_project::OcrProjectSession> require_session(Services& services,
                                                                const json& params) {
    const std::string sid = rpc::params::string(params, "sessionId");
    auto session = services.ocr_projects.find(sid);
    if (!session) {
        throw unknown_session(sid);
    }
    return session;
}

json transform_req_json(const ocr_project::OcrPageTransform& tr) {
    return json{{"rotationCw", tr.rotation_cw},
                {"skewDeg", tr.skew_deg},
                {"crop",
                 {{"left", tr.crop.left},
                  {"top", tr.crop.top},
                  {"right", tr.crop.right},
                  {"bottom", tr.crop.bottom}}}};
}

json cleanup_req_json(const ocr_project::OcrScanCleanup& cl) {
    return json{{"backgroundNorm", cl.background_norm},
                {"despeckle", cl.despeckle},
                {"brightness", cl.brightness},
                {"contrast", cl.contrast},
                {"invert", cl.invert},
                {"adaptiveBinarize", cl.adaptive_binarize},
                {"binarizeThreshold", cl.binarize_threshold},
                {"strokeWeight", cl.stroke_weight}};
}

json ignored_masks_for_page(const ocr_project::OcrLogicalPage& page) {
    json masks = json::array();
    for (const auto& a : page.areas) {
        if (a.type == "ignored") {
            masks.push_back(
                json{{"x", a.rect.x}, {"y", a.rect.y}, {"w", a.rect.w}, {"h", a.rect.h}});
        }
    }
    return masks;
}

bool is_safe_asset_id(std::string_view s) {
    if (s.empty() || s.size() > 128) {
        return false;
    }
    for (char c : s) {
        if (!(std::isalnum(static_cast<unsigned char>(c)) != 0 || c == '_' || c == '-')) {
            return false;
        }
    }
    return true;
}

struct ResolvedAreaProjectFont {
    std::string id;
    std::string path;
    std::string base_lang;
    std::optional<ocr_project::OcrFontStyleCalibration> style_calibration;
};

struct ResolvedAreaLanguageSpec {
    std::string effective_lang;
    std::string base_langs;
    std::vector<ResolvedAreaProjectFont> project_fonts;
    // Per-base-language default trained fonts substituted into Auto mode candidates when
    // `effective_lang == "auto"` so other enabled OCR languages remain active.
    std::vector<ResolvedAreaProjectFont> auto_default_fonts;
};

ResolvedAreaLanguageSpec resolve_area_language_spec(const ocr_project::OcrProjectDocument& project,
                                                    const fs::path& scratch_dir,
                                                    const std::string& requested_lang) {
    ResolvedAreaLanguageSpec out;
    auto strip_custom_suffix = [](std::string code) {
        if (const auto sep = code.find_first_of("_.-"); sep != std::string::npos && sep > 0) {
            code.resize(sep);
        }
        return code;
    };
    auto push_unique = [](std::vector<std::string>& vec, const std::string& v) {
        if (!v.empty() && std::find(vec.begin(), vec.end(), v) == vec.end()) {
            vec.push_back(v);
        }
    };
    auto join_plus = [](const std::vector<std::string>& items) {
        std::string joined;
        for (std::size_t i = 0; i < items.size(); ++i) {
            if (i > 0) {
                joined.push_back('+');
            }
            joined += items[i];
        }
        return joined;
    };

    std::string raw = requested_lang;
    if (raw.empty() || raw == "auto") {
        if (!project.default_language.empty() && project.default_language != "auto") {
            raw = project.default_language;
        } else {
            out.effective_lang = "auto";
            std::vector<std::string> default_ids = project.default_trained_font_ids;
            if (default_ids.empty() && !project.default_trained_font_id.empty()) {
                default_ids.push_back(project.default_trained_font_id);
            }
            // Leave `out.base_langs` empty in Auto mode so global word lists remain active for
            // all enabled languages rather than being narrowed to only the trained default fonts.
            std::unordered_set<std::string> seen_bases;
            for (const std::string& fid : default_ids) {
                for (const auto& f : project.trained_fonts) {
                    if (f.id != fid || !f.has_model || f.model_entry.empty()) {
                        continue;
                    }
                    const fs::path p = scratch_dir / platform::path_from_utf8(f.model_entry);
                    std::error_code ec;
                    if (!fs::is_regular_file(p, ec)) {
                        continue;
                    }
                    if (!f.base_language.empty() && !seen_bases.insert(f.base_language).second) {
                        continue;
                    }
                    out.auto_default_fonts.push_back(ResolvedAreaProjectFont{
                        f.id, platform::utf8_from_path(p), f.base_language, f.style_calibration});
                    break;
                }
            }
            return out;
        }
    }

    std::vector<std::string> eff_tokens;
    std::vector<std::string> base_tokens;

    const std::string_view raw_sv(raw);
    std::size_t start = 0;
    while (start <= raw_sv.size() && eff_tokens.size() < 4) {
        const std::size_t plus = raw_sv.find('+', start);
        const std::string_view part = plus == std::string_view::npos
                                          ? raw_sv.substr(start)
                                          : raw_sv.substr(start, plus - start);
        std::size_t a = 0;
        std::size_t b = part.size();
        while (a < b && std::isspace(static_cast<unsigned char>(part[a])) != 0) {
            ++a;
        }
        while (b > a && std::isspace(static_cast<unsigned char>(part[b - 1])) != 0) {
            --b;
        }
        if (b > a) {
            const std::string tok(part.substr(a, b - a));
            if (tok != "auto") {
                if (tok.rfind("project:", 0) == 0) {
                    std::string_view fid_sv(tok.data() + 8, tok.size() - 8);
                    while (!fid_sv.empty() &&
                           std::isspace(static_cast<unsigned char>(fid_sv.front())) != 0) {
                        fid_sv.remove_prefix(1);
                    }
                    while (!fid_sv.empty() &&
                           std::isspace(static_cast<unsigned char>(fid_sv.back())) != 0) {
                        fid_sv.remove_suffix(1);
                    }
                    const std::string fid(fid_sv);
                    bool found_model = false;
                    std::string fallback_base;
                    for (const auto& f : project.trained_fonts) {
                        if (f.id == fid) {
                            fallback_base = f.base_language;
                            if (f.has_model && !f.model_entry.empty()) {
                                const fs::path p =
                                    scratch_dir / platform::path_from_utf8(f.model_entry);
                                std::error_code ec;
                                if (fs::is_regular_file(p, ec)) {
                                    found_model = true;
                                    const std::string proj_tok = "project:" + fid;
                                    if (std::find(eff_tokens.begin(), eff_tokens.end(), proj_tok) ==
                                        eff_tokens.end()) {
                                        eff_tokens.push_back(proj_tok);
                                        out.project_fonts.push_back(ResolvedAreaProjectFont{
                                            fid, platform::utf8_from_path(p), f.base_language,
                                            f.style_calibration});
                                    }
                                    push_unique(base_tokens, f.base_language);
                                    push_unique(base_tokens, strip_custom_suffix(f.base_language));
                                }
                            }
                            break;
                        }
                    }
                    if (!found_model && !fallback_base.empty()) {
                        push_unique(eff_tokens, fallback_base);
                        push_unique(base_tokens, fallback_base);
                        push_unique(base_tokens, strip_custom_suffix(fallback_base));
                    }
                } else {
                    push_unique(eff_tokens, tok);
                    push_unique(base_tokens, tok);
                    push_unique(base_tokens, strip_custom_suffix(tok));
                }
            }
        }
        if (plus == std::string_view::npos) {
            break;
        }
        start = plus + 1;
    }

    out.effective_lang = eff_tokens.empty() ? std::string("auto") : join_plus(eff_tokens);
    out.base_langs = join_plus(base_tokens);
    return out;
}

void attach_resolved_project_fonts(json& req, const ResolvedAreaLanguageSpec& resolved) {
    if (!resolved.auto_default_fonts.empty()) {
        json auto_arr = json::array();
        for (const auto& pf : resolved.auto_default_fonts) {
            json item{{"id", pf.id}, {"path", pf.path}, {"baseLang", pf.base_lang}};
            if (pf.style_calibration.has_value()) {
                item["styleCalibration"] = ocr_project::to_json(*pf.style_calibration);
            }
            auto_arr.push_back(std::move(item));
        }
        req["autoDefaultFonts"] = std::move(auto_arr);
    }
    if (resolved.project_fonts.empty()) {
        return;
    }
    json arr = json::array();
    for (const auto& pf : resolved.project_fonts) {
        json item{{"id", pf.id}, {"path", pf.path}, {"baseLang", pf.base_lang}};
        if (pf.style_calibration.has_value()) {
            item["styleCalibration"] = ocr_project::to_json(*pf.style_calibration);
        }
        arr.push_back(std::move(item));
    }
    req["projectFonts"] = std::move(arr);
    if (resolved.project_fonts.size() == 1 &&
        resolved.effective_lang.find('+') == std::string::npos) {
        req["projectFontPath"] = resolved.project_fonts.front().path;
        req["projectFontBaseLang"] = resolved.project_fonts.front().base_lang;
        if (resolved.project_fonts.front().style_calibration.has_value()) {
            req["styleCalibration"] =
                ocr_project::to_json(*resolved.project_fonts.front().style_calibration);
        }
    }
}

bool area_spec_matches_skip_set(const std::string& raw_area_lang, const std::string& effective_lang,
                                const std::set<std::string>& skip_langs) {
    if (skip_langs.empty()) {
        return false;
    }
    if (skip_langs.contains(raw_area_lang) || skip_langs.contains(effective_lang)) {
        return true;
    }
    std::size_t start = 0;
    while (start <= effective_lang.size()) {
        const std::size_t plus = effective_lang.find('+', start);
        const std::string tok = plus == std::string::npos
                                    ? effective_lang.substr(start)
                                    : effective_lang.substr(start, plus - start);
        if (!tok.empty() && skip_langs.contains(tok)) {
            return true;
        }
        if (plus == std::string::npos) {
            break;
        }
        start = plus + 1;
    }
    return false;
}

bool is_safe_training_image_entry(std::string_view entry) {
    if (entry.empty()) {
        return true;
    }
    if (entry.size() > 256 || entry.rfind("fonts/", 0) != 0) {
        return false;
    }
    if (entry.find('\\') != std::string_view::npos || entry.find("..") != std::string_view::npos) {
        return false;
    }
    for (unsigned char c : entry) {
        if (c < 0x20 || c == 0x7f) {
            return false;
        }
    }
    return true;
}

std::optional<std::vector<ocr_project::OcrTrainingSampleLine>> parse_override_training_samples(
    const json& params) {
    if (!params.contains("samples") || params["samples"].is_null()) {
        return std::nullopt;
    }
    if (!params["samples"].is_array()) {
        throw rpc::invalid_params("samples must be an array");
    }
    std::vector<ocr_project::OcrTrainingSampleLine> out;
    out.reserve(params["samples"].size());
    for (const auto& item : params["samples"]) {
        if (!item.is_object()) {
            throw rpc::invalid_params("each training sample must be an object");
        }
        auto line = ocr_project::training_sample_line_from_json(item);
        line.id = trim_copy(line.id);
        if (line.id.empty()) {
            throw rpc::invalid_params("training sample line id must be non-empty");
        }
        if (line.status != "pending" && line.status != "confirmed" && line.status != "excluded") {
            line.status = "pending";
        }
        if (!is_safe_training_image_entry(line.image_entry)) {
            throw rpc::invalid_params("invalid training sample imageEntry: " + line.image_entry);
        }
        out.push_back(std::move(line));
    }
    return out;
}

std::string iso_utc_now() {
    const auto now = std::chrono::system_clock::now();
    const std::time_t tt = std::chrono::system_clock::to_time_t(now);
    std::tm utc_tm{};
#ifdef _WIN32
    gmtime_s(&utc_tm, &tt);
#else
    gmtime_r(&tt, &utc_tm);
#endif
    char buf[32];
    std::strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &utc_tm);
    return std::string(buf);
}

fs::path resolve_writable_ocr_folder_for_install(Services& services) {
    services.refresh_layers();
    const std::string custom = services.settings.get_string("ocr.folder");
    const fs::path bundled_ocr = services.resources_dir / "ocr";
    fs::path target_dir = !custom.empty()
                              ? platform::path_from_utf8(custom)
                              : services.layers.user_folder(resources::Kind::ocr, /*create=*/true);
    std::error_code ec;
    fs::create_directories(target_dir, ec);
    if (!bundled_ocr.empty() && fs::exists(bundled_ocr, ec) && fs::exists(target_dir, ec) &&
        fs::equivalent(target_dir, bundled_ocr, ec)) {
        target_dir = services.layers.user_folder(resources::Kind::ocr, /*create=*/true);
        fs::create_directories(target_dir, ec);
    }
    return target_dir;
}

// Writes the effective UTF-8 OCR word list (one word per line) into an ASCII-safe file inside
// `<scratch_dir>/tessdata/words_<hash>.txt` so Tesseract can load it via `user_words_file` on
// every platform and `InteractiveOcrEngine`'s LRU cache keys deterministically by its path.
std::string stage_effective_user_words_file(const fs::path& scratch_dir,
                                            const std::vector<std::string>& words) {
    if (words.empty()) {
        return {};
    }
    std::string payload;
    for (const auto& w : words) {
        if (!w.empty()) {
            payload += w;
            payload.push_back('\n');
        }
    }
    if (payload.empty()) {
        return {};
    }
    std::uint64_t h = 14695981039346656037ull;
    for (unsigned char c : payload) {
        h ^= c;
        h *= 1099511628211ull;
    }
    char name[64];
    std::snprintf(name, sizeof(name), "words_%016llx.txt", static_cast<unsigned long long>(h));
    const fs::path dst = scratch_dir / "tessdata" / name;
    std::error_code ec;
    if (!fs::is_regular_file(dst, ec)) {
        fs::create_directories(dst.parent_path(), ec);
        try {
            atomic_file::write_atomic(dst, payload);
        } catch (...) {
            return {};
        }
    }
    return platform::utf8_from_path(dst);
}

void apply_effective_substitutions_to_recognition(
    ocr_project::OcrAreaRecognition& rec, const ocr_project::OcrGlobalAccuracyConfig& global_cfg,
    const ocr_project::OcrProjectAccuracyConfig& project_cfg, const std::string& used_pack,
    const std::string& used_base_lang) {
    const auto effective =
        ocr_project::resolve_effective_accuracy(global_cfg, project_cfg, used_pack, used_base_lang);
    if (effective.rules.empty()) {
        return;
    }
    const auto applied = ocr_project::apply_substitution_rules(rec.text, effective.rules);
    if (applied.applied_count > 0 && applied.text != rec.text) {
        // Remap inline style spans across the minimal common-prefix/common-suffix edit range.
        if (!rec.styles.empty()) {
            auto to_u16 = [](std::string_view s) {
                std::vector<char16_t> out;
                out.reserve(s.size());
                std::size_t i = 0;
                while (i < s.size()) {
                    const unsigned char c = static_cast<unsigned char>(s[i]);
                    char32_t cp = 0;
                    if (c < 0x80u) {
                        cp = c;
                        ++i;
                    } else if ((c & 0xE0u) == 0xC0u && i + 1 < s.size()) {
                        cp = ((c & 0x1Fu) << 6) | (static_cast<unsigned char>(s[i + 1]) & 0x3Fu);
                        i += 2;
                    } else if ((c & 0xF0u) == 0xE0u && i + 2 < s.size()) {
                        cp = ((c & 0x0Fu) << 12) |
                             ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 6) |
                             (static_cast<unsigned char>(s[i + 2]) & 0x3Fu);
                        i += 3;
                    } else if ((c & 0xF8u) == 0xF0u && i + 3 < s.size()) {
                        cp = ((c & 0x07u) << 18) |
                             ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 12) |
                             ((static_cast<unsigned char>(s[i + 2]) & 0x3Fu) << 6) |
                             (static_cast<unsigned char>(s[i + 3]) & 0x3Fu);
                        i += 4;
                    } else {
                        ++i;
                        continue;
                    }
                    if (cp <= 0xFFFFu) {
                        out.push_back(static_cast<char16_t>(cp));
                    } else {
                        cp -= 0x10000u;
                        out.push_back(static_cast<char16_t>(0xD800u + (cp >> 10)));
                        out.push_back(static_cast<char16_t>(0xDC00u + (cp & 0x3FFu)));
                    }
                }
                return out;
            };
            const auto old_u16 = to_u16(rec.text);
            const auto new_u16 = to_u16(applied.text);
            const auto is_high_surrogate = [](char16_t c) { return c >= 0xD800u && c <= 0xDBFFu; };
            const auto is_low_surrogate = [](char16_t c) { return c >= 0xDC00u && c <= 0xDFFFu; };
            int prefix = 0;
            const int min_len = static_cast<int>(std::min(old_u16.size(), new_u16.size()));
            while (prefix < min_len && old_u16[static_cast<std::size_t>(prefix)] ==
                                           new_u16[static_cast<std::size_t>(prefix)]) {
                ++prefix;
            }
            if (prefix > 0 && is_high_surrogate(old_u16[static_cast<std::size_t>(prefix - 1)])) {
                --prefix;
            }
            int old_end = static_cast<int>(old_u16.size());
            int new_end = static_cast<int>(new_u16.size());
            while (old_end > prefix && new_end > prefix &&
                   old_u16[static_cast<std::size_t>(old_end - 1)] ==
                       new_u16[static_cast<std::size_t>(new_end - 1)]) {
                --old_end;
                --new_end;
            }
            if (old_end < static_cast<int>(old_u16.size()) &&
                new_end < static_cast<int>(new_u16.size()) &&
                is_low_surrogate(old_u16[static_cast<std::size_t>(old_end)])) {
                ++old_end;
                ++new_end;
            }
            const int delta = new_end - old_end;
            const int new_len = static_cast<int>(new_u16.size());
            auto snap_start = [&](int p) {
                p = std::clamp(p, 0, new_len);
                if (p > 0 && p < new_len &&
                    is_low_surrogate(new_u16[static_cast<std::size_t>(p)]) &&
                    is_high_surrogate(new_u16[static_cast<std::size_t>(p - 1)])) {
                    return p - 1;
                }
                return p;
            };
            auto snap_end = [&](int p) {
                p = std::clamp(p, 0, new_len);
                if (p > 0 && p < new_len &&
                    is_low_surrogate(new_u16[static_cast<std::size_t>(p)]) &&
                    is_high_surrogate(new_u16[static_cast<std::size_t>(p - 1)])) {
                    return p + 1;
                }
                return p;
            };
            auto map_pos = [&](int p, bool is_end) {
                int mapped = p;
                if (p <= prefix) mapped = p;
                else if (p >= old_end) mapped = p + delta;
                else mapped = is_end ? new_end : prefix;
                return is_end ? snap_end(mapped) : snap_start(mapped);
            };
            for (auto& sp : rec.styles) {
                sp.start = map_pos(sp.start, false);
                sp.end = map_pos(sp.end, true);
            }
            ocr_project::normalize_inline_styles(rec.styles, new_len);
        }
        rec.text = applied.text;
        // Post-OCR substitutions can shift UTF-16 offsets across arbitrary text spans; clear
        // stale uncertain-word spans so highlights never point at wrong characters.
        rec.uncertain_words.clear();
    }
}

std::string resolve_area_user_words_path(const ocr_project::OcrGlobalAccuracyConfig& global_cfg,
                                         const ocr_project::OcrProjectDocument& project,
                                         const fs::path& scratch_dir,
                                         const ResolvedAreaLanguageSpec& resolved) {
    std::string active_hint;
    if (!resolved.effective_lang.empty() && resolved.effective_lang != "auto") {
        active_hint = resolved.effective_lang;
    }
    const auto effective = ocr_project::resolve_effective_accuracy(
        global_cfg, project.accuracy, active_hint, resolved.base_langs);
    return stage_effective_user_words_file(scratch_dir, effective.words);
}

// Serializes the `<description>...</description>` fragment of a core DocumentSession.
std::string extract_description_xml(const model::Document& doc) {
    model::Document shell;
    shell.description = doc.description;
    // Never embed <coverpage> references inside the OCR project's synthetic description XML;
    // cover is stored explicitly in OcrProjectDocument::cover and populated on Generate FB2.
    shell.description.titleInfo.coverpage.clear();
    const auto written = fb2::write_document(shell, nullptr);
    const auto start = written.text.find("<description>");
    const auto end = written.text.find("</description>");
    if (start == std::string::npos || end == std::string::npos || end <= start) {
        return {};
    }
    return written.text.substr(start, end - start + 14);
}

// Parses a PDF Author string ("First Middle Last" or "Last, First") into a model::Person.
model::Person parse_author_name(const std::string& raw) {
    model::Person p;
    const std::string s = trim_copy(raw);
    if (s.empty()) {
        return p;
    }
    const auto comma = s.find(',');
    if (comma != std::string::npos) {
        p.lastName = trim_copy(s.substr(0, comma));
        const std::string rest = trim_copy(s.substr(comma + 1));
        if (!rest.empty()) {
            p.firstName = rest;
        }
        return p;
    }
    std::vector<std::string> parts;
    std::size_t pos = 0;
    while (pos < s.size()) {
        while (pos < s.size() && std::isspace(static_cast<unsigned char>(s[pos])) != 0) {
            ++pos;
        }
        const std::size_t start = pos;
        while (pos < s.size() && std::isspace(static_cast<unsigned char>(s[pos])) == 0) {
            ++pos;
        }
        if (pos > start) {
            parts.push_back(s.substr(start, pos - start));
        }
    }
    if (parts.size() == 1) {
        p.firstName = "";
        p.lastName = parts[0];
    } else if (parts.size() == 2) {
        p.firstName = parts[0];
        p.lastName = parts[1];
    } else if (parts.size() >= 3) {
        p.firstName = parts[0];
        p.middleName = parts[1];
        p.lastName = parts[2];
    }
    return p;
}

// Creates a synthetic core DocumentSession backing DescriptionView and AI Description tools in
// `'ocr'` mode (must be invoked on the loop thread).
std::pair<std::string, model::Document> create_synthetic_ocr_document_on_loop(
    Services& services, const std::string& description_xml,
    const std::optional<ocr_project::InteractivePdfMetadata>& pdf_meta,
    const std::string& source_file_name, const std::optional<fs::path>& fbd_path) {
    session::DocumentSession& ds = services.documents.create();
    ds.fileKind = model::FileKind::fbd;
    ds.sourceEncoding = "utf-8";
    ds.schemaHint = model::SchemaHint::v21;

    model::Document doc;
    doc.docId = ds.docId;
    doc.fileKind = model::FileKind::fbd;
    doc.sourceEncoding = "utf-8";
    doc.schemaHint = model::SchemaHint::v21;

    bool loaded = false;
    if (!description_xml.empty()) {
        const std::string wrapped =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
            "<FictionBook xmlns=\"http://www.gribuser.ru/xml/fictionbook/2.0\" "
            "xmlns:l=\"http://www.w3.org/1999/xlink\">\n" +
            description_xml + "\n<body><section><p/></section></body>\n</FictionBook>\n";
        try {
            BinaryStore tmp_bin;
            fb2::ReadOptions ropts;
            ropts.compute_schema_hint = false;
            ropts.force_encoding = "utf-8";
            auto rr = fb2::read_bytes(wrapped, tmp_bin, ds.ids, ropts, "ocr-description.fbd");
            doc.description = std::move(rr.document.description);
            loaded = true;
        } catch (...) {
            loaded = false;
        }
    } else if (fbd_path.has_value()) {
        std::error_code ec;
        if (fs::is_regular_file(*fbd_path, ec)) {
            try {
                BinaryStore tmp_bin;
                fb2::ReadOptions ropts;
                ropts.compute_schema_hint = false;
                auto rr = fb2::read_file(*fbd_path, tmp_bin, ds.ids, ropts);
                doc.description = std::move(rr.document.description);
                loaded = true;
            } catch (...) {
                loaded = false;
            }
        }
    }

    if (!loaded) {
        model::Person doc_author;
        doc_author.firstName = "";
        doc_author.lastName = "";
        doc.description.documentInfo.authors.push_back(std::move(doc_author));
        const std::string ui_lang = services.settings.get_string("view.uiLanguage", "system");
        model::fill_in_document_details(doc, model::details_context_now(true, ui_lang));
        if (pdf_meta.has_value()) {
            if (!trim_copy(pdf_meta->title).empty()) {
                doc.description.titleInfo.bookTitle = trim_copy(pdf_meta->title);
            }
            if (!trim_copy(pdf_meta->author).empty()) {
                doc.description.titleInfo.authors.push_back(parse_author_name(pdf_meta->author));
            }
            if (!trim_copy(pdf_meta->keywords).empty()) {
                doc.description.titleInfo.keywords = trim_copy(pdf_meta->keywords);
            }
            if (!trim_copy(pdf_meta->lang).empty()) {
                doc.description.titleInfo.lang = lower_ascii(trim_copy(pdf_meta->lang));
            }
        }
        if (trim_copy(doc.description.titleInfo.bookTitle).empty() && !source_file_name.empty()) {
            std::string stem = source_file_name;
            if (const auto dot = stem.rfind('.'); dot != std::string::npos && dot > 0) {
                stem.resize(dot);
            }
            doc.description.titleInfo.bookTitle = stem;
        }
    }

    // Cover is owned by OcrProjectDocument::cover in OCR mode; keep synthetic binaries empty.
    doc.description.titleInfo.coverpage.clear();
    if (doc.description.srcTitleInfo.has_value()) {
        doc.description.srcTitleInfo->coverpage.clear();
    }
    model::Node body;
    body.type = "body";
    body.set_node_id(ds.ids.next());
    model::Node sec;
    sec.type = "section";
    sec.set_node_id(ds.ids.next());
    model::Node p;
    p.type = "p";
    p.set_node_id(ds.ids.next());
    sec.content.push_back(std::move(p));
    body.content.push_back(std::move(sec));
    doc.bodies.push_back(std::move(body));
    doc.binaries.clear();

    ds.snapshot = doc;
    return {ds.docId, std::move(doc)};
}

// Reads the latest edited `<description>...</description>` from the synthetic docId on loop thread.
std::string pull_live_description_xml(Services& services, const std::string& doc_id,
                                      rpc::JobControl* control) {
    return on_loop_thread(
        services,
        [&services, doc_id]() -> std::string {
            const session::DocumentSession* ds = services.documents.find(doc_id);
            if (ds == nullptr || !ds->snapshot.has_value()) {
                return {};
            }
            return extract_description_xml(*ds->snapshot);
        },
        control);
}

void end_plain(uWS::HttpResponse<false>* res, const char* status, const std::string& body) {
    res->writeStatus(status);
    res->writeHeader("Content-Type", "text/plain; charset=utf-8");
    res->writeHeader("Cache-Control", "no-store");
    res->end(body);
}

int parse_query_int(std::string_view sv, int fallback) {
    if (sv.empty()) {
        return fallback;
    }
    int sign = 1;
    std::size_t i = 0;
    if (sv[0] == '-') {
        sign = -1;
        i = 1;
    }
    int val = 0;
    bool any = false;
    for (; i < sv.size(); ++i) {
        if (sv[i] < '0' || sv[i] > '9') {
            return fallback;
        }
        any = true;
        val = val * 10 + (sv[i] - '0');
        if (val > 10000000) {
            return fallback;
        }
    }
    return any ? sign * val : fallback;
}

ocr_project::OcrAreaRecognition recognition_from_worker_reply(const json& reply,
                                                              const std::string& source) {
    ocr_project::OcrAreaRecognition rec;
    rec.text = reply.value("text", std::string{});
    rec.source = source;
    rec.detected_lang = reply.value("detectedLang", std::string{});
    rec.user_edited = false;
    rec.stale = false;
    if (reply.contains("uncertainWords") && reply["uncertainWords"].is_array()) {
        for (const auto& item : reply["uncertainWords"]) {
            if (!item.is_object()) {
                continue;
            }
            ocr_project::OcrUncertainWord uw;
            uw.start = std::max(0, item.value("start", 0));
            uw.end = std::max(uw.start, item.value("end", uw.start));
            uw.conf = std::clamp(item.value("conf", 0), 0, 100);
            if (item.contains("box") && item["box"].is_object()) {
                const auto& b = item["box"];
                uw.box = ocr_project::NormalizedRect{b.value("x", 0.0), b.value("y", 0.0),
                                                     b.value("w", 0.0), b.value("h", 0.0)};
            }
            if (uw.end > uw.start) {
                rec.uncertain_words.push_back(std::move(uw));
            }
        }
    }
    if (reply.contains("styles") && reply["styles"].is_array()) {
        for (const auto& item : reply["styles"]) {
            if (!item.is_object()) {
                continue;
            }
            ocr_project::OcrInlineStyleSpan sp;
            sp.start = std::max(0, item.value("start", 0));
            sp.end = std::max(sp.start, item.value("end", sp.start));
            sp.style = item.value("style", std::string{});
            if (sp.end > sp.start &&
                (sp.style == "italic" || sp.style == "bold" || sp.style == "sup" ||
                 sp.style == "sub")) {
                rec.styles.push_back(std::move(sp));
            }
        }
    }
    return rec;
}

int resolve_ocr_import_dpi(Services& services) {
    const std::string mode = services.settings.get_string("ocr.importDpiMode", "current");
    if (mode == "fixed") {
        const json& all = services.settings.get();
        int dpi = 300;
        if (all.contains("ocr") && all["ocr"].is_object() && all["ocr"].contains("importDpi") &&
            all["ocr"]["importDpi"].is_number_integer()) {
            dpi = all["ocr"]["importDpi"].get<int>();
        }
        return std::clamp(dpi, 100, 600);
    }
    return 0;  // Current (native source DPI / 300 fallback for vector PDF)
}

bool file_looks_like_pdf(const fs::path& path) {
    const std::string ext = lower_ascii(platform::utf8_from_path(path.extension()));
    if (ext == ".pdf") {
        return true;
    }
    std::ifstream in(path, std::ios::binary);
    if (!in) {
        return false;
    }
    char buf[16]{};
    in.read(buf, sizeof(buf));
    const std::string_view sv(buf,
                              static_cast<std::size_t>(std::max<std::streamsize>(0, in.gcount())));
    return sv.find("%PDF-") != std::string_view::npos;
}

ocr_project::OcrLogicalPage page_from_worker_page_json(const json& item) {
    ocr_project::OcrLogicalPage lp;
    lp.id = item.value("id", std::string{});
    lp.image_entry = item.value("imageEntry", std::string{});
    lp.text_entry = item.value("textEntry", std::string{});
    lp.width_px = std::max(0, item.value("width", 0));
    lp.height_px = std::max(0, item.value("height", 0));
    lp.dpi = std::clamp(item.value("dpi", 300), 50, 2400);
    lp.has_embedded_text = item.value("hasEmbeddedText", false);
    return lp;
}

}  // namespace

pdf_import::ReaderOcrOptions build_ocr_reader_options(Services& services) {
    services.refresh_layers();
    pdf_import::ReaderOcrOptions opts;
    opts.enabled = true;
    opts.auto_detect = services.settings.get_bool("ocr.autoDetect", true);
    opts.detect_inline_styles = services.settings.get_bool("ocr.autoDetectInlineStyles", true);
    opts.detect_scripts = services.settings.get_bool("ocr.autoDetectScripts", true);
    opts.dirs = ocr::active_ocr_dirs(services.layers);
    const json& all_settings = services.settings.get();
    if (all_settings.contains("ocr") && all_settings["ocr"].is_object() &&
        all_settings["ocr"].contains("enabledLanguages") &&
        all_settings["ocr"]["enabledLanguages"].is_array()) {
        for (const auto& item : all_settings["ocr"]["enabledLanguages"]) {
            if (item.is_string() && !item.get<std::string>().empty()) {
                opts.languages.push_back(item.get<std::string>());
            }
        }
    }
    opts.threads = 1;
    return opts;
}

void send_rendered_response(uWS::HttpResponse<false>* res,
                            const ocr_project::RenderedImageResponse& rendered) {
    if (!rendered.ok) {
        const bool not_found = rendered.error == "unknown pageId" ||
                               rendered.error == "unknown areaId" ||
                               rendered.error == "no cover set";
        end_plain(res, not_found ? "404 Not Found" : "500 Internal Server Error", rendered.error);
        return;
    }
    res->writeStatus("200 OK");
    res->writeHeader("Content-Type", rendered.content_type);
    res->writeHeader("Cache-Control", "private, max-age=60");
    res->writeHeader("X-Content-Type-Options", "nosniff");
    res->end(rendered.bytes);
}

void register_ocr_project_http(LoopbackServer& server, Services& services) {
    server.app().get("/ocr-project/:sessionId/render", [&server, &services](auto* res, auto* req) {
        if (!server.check_auth(res, req)) {
            return;
        }
        const std::string session_id = LoopbackServer::url_decode(req->getParameter(0));
        auto session = services.ocr_projects.find(session_id);
        if (!session) {
            end_plain(res, "404 Not Found", "unknown OCR project session");
            return;
        }

        const std::string page_id = LoopbackServer::url_decode(req->getQuery("pageId"));
        const std::string area_id = LoopbackServer::url_decode(req->getQuery("areaId"));
        std::string kind = LoopbackServer::url_decode(req->getQuery("kind"));
        if (kind.empty()) {
            kind = "page";
        }
        const int dpi = parse_query_int(req->getQuery("dpi"), 150);
        const std::string cleanup_q(req->getQuery("cleanup"));
        const bool apply_cleanup = (cleanup_q != "0" && cleanup_q != "false");
        const int rev = parse_query_int(req->getQuery("rev"), 0);

        if (auto fast = session->try_render_fast(page_id, kind, dpi, apply_cleanup, rev, area_id);
            fast.has_value()) {
            send_rendered_response(res, *fast);
            return;
        }

        // Slow worker renders run off the loopback event loop so sidebar thumbnails never block
        // active page fetches or WebSocket RPCs.
        auto aborted = std::make_shared<std::atomic<bool>>(false);
        res->onAborted([aborted] { aborted->store(true, std::memory_order_release); });
        session->enqueue_render_async(
            page_id, kind, dpi, apply_cleanup, rev, area_id, aborted,
            [&services, res, aborted](ocr_project::RenderedImageResponse rendered) {
                if (aborted->load(std::memory_order_acquire) || !services.post) {
                    return;
                }
                services.post([res, aborted, rendered = std::move(rendered)]() {
                    if (aborted->load(std::memory_order_acquire)) {
                        return;
                    }
                    send_rendered_response(res, rendered);
                });
            });
    });

    // Feature 027 (contracts/rpc-api.md §5): serves 8-bit grayscale training line PNG snapshots
    // strictly over authenticated loopback HTTP (never over JSON-RPC WebSocket).
    server.app().get(
        "/ocr-project/:sessionId/training-line/:fontId/:lineId",
        [&server, &services](auto* res, auto* req) {
            if (!server.check_auth(res, req)) {
                return;
            }
            const std::string session_id = LoopbackServer::url_decode(req->getParameter(0));
            const std::string font_id = LoopbackServer::url_decode(req->getParameter(1));
            const std::string line_id = LoopbackServer::url_decode(req->getParameter(2));
            if (!is_safe_asset_id(font_id) || !is_safe_asset_id(line_id)) {
                end_plain(res, "400 Bad Request", "invalid training line identifier");
                return;
            }
            auto session = services.ocr_projects.find(session_id);
            if (!session) {
                end_plain(res, "404 Not Found", "unknown OCR project session");
                return;
            }
            const fs::path line_png = session->scratch_dir() / "fonts" /
                                      platform::path_from_utf8(font_id) / "lines" /
                                      platform::path_from_utf8(line_id + ".png");
            std::error_code ec;
            if (!fs::is_regular_file(line_png, ec)) {
                end_plain(res, "404 Not Found", "training line image not found");
                return;
            }
            std::string bytes;
            try {
                bytes = atomic_file::read_file(line_png);
            } catch (const std::exception& e) {
                end_plain(res, "500 Internal Server Error", e.what());
                return;
            }
            res->writeStatus("200 OK");
            res->writeHeader("Content-Type", "image/png");
            res->writeHeader("Cache-Control", "no-store");
            res->writeHeader("X-Content-Type-Options", "nosniff");
            res->end(bytes);
        });
}

void register_ocr_project_handlers(rpc::RpcRouter& router, Services& services) {
    // -------------------------------------------------------------------------
    // ocrProject.createFromPdf (async job)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.createFromPdf", [&services](const json& params,
                                                              rpc::RpcContext& ctx) {
        const auto path_opt = rpc::params::opt_string(params, "path");
        const auto entry_opt = rpc::params::opt_string(params, "entry");
        const auto password_opt = rpc::params::opt_string(params, "password");
        const auto handoff_token = rpc::params::opt_string(params, "fromPdfImportToken");
        const auto fbd_opt = rpc::params::opt_string(params, "fbdPath");

        const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);
        const int import_dpi = resolve_ocr_import_dpi(services);
        const int jpeg_quality = services.conversion_policy().jpeg_quality;
        const fs::path fonts_dir = services.resources_dir / "fonts";
        const std::string owner_client = ctx.client_id;

        const std::string job_id = ctx.jobs.start([&services, path_opt, entry_opt, password_opt,
                                                   handoff_token, fbd_opt, ocr_opts, import_dpi,
                                                   jpeg_quality, fonts_dir,
                                                   owner_client](rpc::JobControl& control) -> json {
            services.ocr_projects.cleanup_stale_scratch(services.dirs.state);
            const std::string session_id = services.ocr_projects.next_session_id();
            const fs::path scratch_dir = services.dirs.state / "ocr-editor" / session_id;
            std::error_code ec;
            fs::create_directories(scratch_dir / "pages", ec);
            auto remove_scratch = [&] {
                std::error_code rm_ec;
                fs::remove_all(scratch_dir, rm_ec);
            };

            fs::path pdf_to_import;
            fs::path temp_extracted_pdf;
            std::string source_file_name = "document.pdf";
            std::optional<std::string> effective_password = password_opt;

            try {
                if (handoff_token && !handoff_token->empty()) {
                    std::shared_ptr<pdf_import::Session> import_sess;
                    {
                        std::lock_guard<std::mutex> lock(services.pdf_import.mutex);
                        if (const auto it = services.pdf_import.sessions.find(*handoff_token);
                            it != services.pdf_import.sessions.end()) {
                            import_sess = it->second;
                        }
                    }
                    if (!import_sess) {
                        remove_scratch();
                        throw project_invalid("PDF import hand-off session is no longer active");
                    }
                    std::lock_guard<std::mutex> slock(import_sess->mutex());
                    const fs::path src_pdf = import_sess->pdf_path();
                    if (!effective_password.has_value() &&
                        import_sess->accepted_password().has_value()) {
                        effective_password = import_sess->accepted_password();
                    }
                    if (path_opt && !path_opt->empty()) {
                        source_file_name = platform::utf8_from_path(
                            platform::path_from_utf8(*path_opt).filename());
                    } else if (entry_opt && !entry_opt->empty()) {
                        source_file_name = platform::utf8_from_path(
                            platform::path_from_utf8(*entry_opt).filename());
                    } else {
                        source_file_name = platform::utf8_from_path(src_pdf.filename());
                    }
                    temp_extracted_pdf = scratch_dir / "import_tmp.pdf";
                    fs::copy_file(src_pdf, temp_extracted_pdf, fs::copy_options::overwrite_existing,
                                  ec);
                    if (ec) {
                        remove_scratch();
                        throw project_invalid("failed copying source PDF into OCR workspace");
                    }
                    pdf_to_import = temp_extracted_pdf;
                } else {
                    if (!path_opt || path_opt->empty()) {
                        remove_scratch();
                        throw rpc::invalid_params("path or fromPdfImportToken is required");
                    }
                    const fs::path src_path = platform::path_from_utf8(*path_opt);
                    if (!fs::is_regular_file(src_path, ec)) {
                        remove_scratch();
                        throw project_invalid("PDF file not found", *path_opt);
                    }
                    if (entry_opt && !entry_opt->empty() &&
                        archive::detect_kind(src_path) == archive::Kind::zip) {
                        source_file_name = platform::utf8_from_path(
                            platform::path_from_utf8(*entry_opt).filename());
                        temp_extracted_pdf = scratch_dir / "import_tmp.pdf";
                        const std::string bytes = archive::read_entry(src_path, *entry_opt);
                        std::ofstream out(temp_extracted_pdf, std::ios::binary | std::ios::trunc);
                        out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
                        if (!out) {
                            remove_scratch();
                            throw project_invalid("failed extracting PDF from ZIP archive",
                                                  *path_opt);
                        }
                        pdf_to_import = temp_extracted_pdf;
                    } else {
                        source_file_name = platform::utf8_from_path(src_path.filename());
                        pdf_to_import = src_path;
                    }
                }
            } catch (const rpc::RpcError&) {
                remove_scratch();
                throw;
            } catch (const std::exception& e) {
                remove_scratch();
                throw project_invalid(e.what());
            }

            control.check_cancelled();
            const auto imported = ocr_project::import_pdf_to_ocr_pages(
                pdf_to_import, scratch_dir, fonts_dir, import_dpi, effective_password,
                [&control](int done, int total) { control.progress("importPages", done, total); },
                [&control]() { return control.cancelled(); });
            if (!temp_extracted_pdf.empty()) {
                std::error_code rm_ec;
                fs::remove(temp_extracted_pdf, rm_ec);
            }
            if (imported.cancelled || control.cancelled()) {
                remove_scratch();
                control.check_cancelled();
                throw rpc::RpcError(rpc::codes::kCancelled, "PDF import cancelled");
            }
            if (imported.needs_password) {
                remove_scratch();
                return json{{"opened", false},
                            {"needsPassword", true},
                            {"wrongPassword", imported.wrong_password},
                            {"ownerPassword", imported.owner_password}};
            }
            if (!imported.ok || imported.pages.empty()) {
                remove_scratch();
                throw worker_failed(imported.error.empty() ? "failed to import PDF pages"
                                                           : imported.error);
            }

            auto worker = std::make_unique<ocr_project::OcrInteractiveWorker>(
                fs::path{}, scratch_dir, fonts_dir, ocr_opts, jpeg_quality);
            const auto started = worker->start();
            if (!started.opened) {
                remove_scratch();
                throw worker_failed(started.error.empty() ? "failed to start OCR page worker"
                                                          : started.error);
            }

            ocr_project::OcrProjectDocument project;
            project.schema_version = ocr_project::kProjectSchemaVersion;
            project.source_file_name = source_file_name;
            project.pages = imported.pages;
            project.source_page_count = static_cast<int>(project.pages.size());

            std::optional<fs::path> fbd_p;
            if (fbd_opt && !fbd_opt->empty()) {
                fbd_p = platform::path_from_utf8(*fbd_opt);
            }
            auto [doc_id, synthetic_doc] = on_loop_thread(
                services,
                [&]() {
                    return create_synthetic_ocr_document_on_loop(services, "", imported.metadata,
                                                                 source_file_name, fbd_p);
                },
                &control);
            project.description_xml = extract_description_xml(synthetic_doc);
            ocr_project::normalize_project(project);

            auto session = std::make_shared<ocr_project::OcrProjectSession>(
                session_id, doc_id, scratch_dir, std::nullopt, project, std::move(worker),
                owner_client);
            services.ocr_projects.add(session);

            return json{{"opened", true},
                        {"sessionId", session_id},
                        {"docId", doc_id},
                        {"document", model::to_json(synthetic_doc)},
                        {"project", ocr_project::to_json(project)}};
        });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.open (async job)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.open", [&services](const json& params, rpc::RpcContext& ctx) {
        const std::string path_utf8 = rpc::params::string(params, "path");

        const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);
        const int jpeg_quality = services.conversion_policy().jpeg_quality;
        const fs::path fonts_dir = services.resources_dir / "fonts";
        const std::string owner_client = ctx.client_id;

        const std::string job_id = ctx.jobs.start([&services, path_utf8, ocr_opts, jpeg_quality,
                                                   fonts_dir,
                                                   owner_client](rpc::JobControl& control) -> json {
            services.ocr_projects.cleanup_stale_scratch(services.dirs.state);
            const fs::path archive_path = platform::path_from_utf8(path_utf8);
            const std::string session_id = services.ocr_projects.next_session_id();
            const fs::path scratch_dir = services.dirs.state / "ocr-editor" / session_id;
            std::error_code ec;
            fs::create_directories(scratch_dir, ec);
            auto remove_scratch = [&] {
                std::error_code rm_ec;
                fs::remove_all(scratch_dir, rm_ec);
            };

            const auto opened = ocr_project::open_ocr_project_archive(archive_path, scratch_dir);
            if (!opened.ok) {
                remove_scratch();
                if (opened.unsupported_version) {
                    throw rpc::RpcError(
                        rpc::codes::kOcrProjectUnsupportedVersion, opened.error,
                        json{{"path", path_utf8},
                             {"version", opened.loaded_schema_version},
                             {"maxSupportedVersion", ocr_project::kProjectSchemaVersion}});
                }
                throw project_invalid(opened.error, path_utf8);
            }

            const int loaded_schema_version = opened.loaded_schema_version;
            const bool upgraded_from_older =
                loaded_schema_version > 0 &&
                loaded_schema_version < ocr_project::kProjectSchemaVersion;

            control.check_cancelled();
            auto worker = std::make_unique<ocr_project::OcrInteractiveWorker>(
                fs::path{}, scratch_dir, fonts_dir, ocr_opts, jpeg_quality);
            const auto started = worker->start();
            if (!started.opened) {
                remove_scratch();
                throw worker_failed(started.error.empty() ? "failed to start OCR page worker"
                                                          : started.error);
            }

            ocr_project::OcrProjectDocument project = opened.project;
            project.schema_version = ocr_project::kProjectSchemaVersion;
            ocr_project::normalize_project(project);

            const std::string abs_path = absolute_utf8(archive_path);
            std::optional<ocr_project::OcrProjectViewState> remembered_view;
            auto [doc_id, synthetic_doc] = on_loop_thread(
                services,
                [&]() {
                    services.recent.touch(abs_path);
                    if (services.settings.get_bool("other.restorePosition", true)) {
                        remembered_view = services.ocr_project_views.get(abs_path);
                    }
                    return create_synthetic_ocr_document_on_loop(
                        services, project.description_xml, std::nullopt, project.source_file_name,
                        std::nullopt);
                },
                &control);
            project.description_xml = extract_description_xml(synthetic_doc);

            auto session = std::make_shared<ocr_project::OcrProjectSession>(
                session_id, doc_id, scratch_dir, archive_path, project, std::move(worker),
                owner_client);
            services.ocr_projects.add(session);

            return json{
                {"opened", true},
                {"sessionId", session_id},
                {"docId", doc_id},
                {"projectPath", abs_path},
                {"loadedSchemaVersion", loaded_schema_version},
                {"upgradedFromOlderFormat", upgraded_from_older},
                {"document", model::to_json(synthetic_doc)},
                {"project", ocr_project::to_json(project)},
                {"viewState", remembered_view.has_value() ? ocr_project::to_json(*remembered_view)
                                                          : json(nullptr)}};
        });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.syncState (sync)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.syncState", [&services](const json& params, rpc::RpcContext&) {
        auto session = require_session(services, params);
        const json& proj_json = rpc::params::object_field(params, "project");
        const ocr_project::OcrProjectDocument next_proj = ocr_project::project_from_json(proj_json);
        std::string font_err;
        if (!ocr_project::validate_project_font_names(next_proj, font_err)) {
            throw rpc::RpcError(rpc::codes::kOcrFontNameConflict, font_err);
        }
        session->update_project(next_proj);
        if (params.contains("document") && params["document"].is_object()) {
            try {
                model::Document synced = model::document_from_json(params["document"]);
                if (auto* ds = services.documents.find(session->doc_id()); ds != nullptr) {
                    synced.docId = ds->docId;
                    ds->snapshot = std::move(synced);
                }
            } catch (const model::CodecError& e) {
                throw rpc::invalid_params("document: " + e.detail,
                                          json{{"field", "document" + e.path}});
            }
        }
        return json{{"ok", true}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.save (async job with progress & cancel)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.save", [&services](const json& params, rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string target_utf8 = rpc::params::string(params, "path");
        std::optional<ocr_project::OcrProjectDocument> override_project;
        if (params.contains("project") && params["project"].is_object()) {
            override_project = ocr_project::project_from_json(params["project"]);
            std::string font_err;
            if (!ocr_project::validate_project_font_names(*override_project, font_err)) {
                throw rpc::RpcError(rpc::codes::kOcrFontNameConflict, font_err);
            }
        }
        if (params.contains("document") && params["document"].is_object()) {
            try {
                model::Document synced = model::document_from_json(params["document"]);
                if (auto* ds = services.documents.find(session->doc_id()); ds != nullptr) {
                    synced.docId = ds->docId;
                    ds->snapshot = std::move(synced);
                }
            } catch (const model::CodecError& e) {
                throw rpc::invalid_params("document: " + e.detail,
                                          json{{"field", "document" + e.path}});
            }
        }

        std::optional<ocr_project::OcrProjectViewState> save_view_state;
        if (params.contains("viewState") && params["viewState"].is_object()) {
            save_view_state = ocr_project::ocr_project_view_state_from_json(params["viewState"]);
        }

        const std::string job_id = ctx.jobs.start([&services, session, target_utf8,
                                                   override_project, save_view_state](
                                                      rpc::JobControl& control) -> json {
            if (override_project.has_value()) {
                session->update_project(*override_project);
            }
            ocr_project::OcrProjectDocument project = session->project_snapshot();
            if (project.pages.empty()) {
                throw save_failed("Cannot save an empty OCR project with no pages", target_utf8);
            }
            const std::string live_desc =
                pull_live_description_xml(services, session->doc_id(), &control);
            if (!live_desc.empty()) {
                project.description_xml = live_desc;
            }
            const fs::path target_path = platform::path_from_utf8(target_utf8);
            std::string err;
            std::uint64_t bytes = 0;
            const bool ok = ocr_project::save_ocr_project_archive(
                target_path, project, session->scratch_dir(), session->project_path(), err, bytes,
                [&control](std::uint64_t done, std::uint64_t total) {
                    if (total > 0) {
                        control.progress("save", static_cast<std::int64_t>(done),
                                         static_cast<std::int64_t>(total));
                    }
                },
                [&control]() { return control.cancelled(); });
            if (!ok) {
                if (err == "cancelled" || control.cancelled()) {
                    control.check_cancelled();
                    throw rpc::RpcError(rpc::codes::kCancelled, "save cancelled");
                }
                throw save_failed(err, target_utf8);
            }
            session->set_project_path(target_path);
            const std::string abs_path = absolute_utf8(target_path);
            on_loop_thread(
                services,
                [&services, abs_path, save_view_state]() -> int {
                    services.recent.touch(abs_path);
                    if (save_view_state.has_value() &&
                        services.settings.get_bool("other.restorePosition", true)) {
                        services.ocr_project_views.set(abs_path, *save_view_state);
                    }
                    return 0;
                },
                &control);
            return json{{"path", abs_path}, {"bytes", bytes}};
        });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.saveViewState (sync; records last page/zoom outside .fb2ocr)
    // -------------------------------------------------------------------------
    router.add_method(
        "ocrProject.saveViewState", [&services](const json& params, rpc::RpcContext&) {
            auto session = require_session(services, params);
            const auto proj_path = session->project_path();
            if (!proj_path.has_value() || proj_path->empty() ||
                !services.settings.get_bool("other.restorePosition", true)) {
                return json{{"ok", true}, {"saved", false}};
            }
            const auto vs = params.contains("viewState")
                                ? ocr_project::ocr_project_view_state_from_json(params["viewState"])
                                : std::nullopt;
            if (!vs.has_value()) {
                return json{{"ok", true}, {"saved", false}};
            }
            services.ocr_project_views.set(absolute_utf8(*proj_path), *vs);
            return json{{"ok", true}, {"saved", true}};
        });

    // -------------------------------------------------------------------------
    // ocrProject.close (sync)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.close", [&services](const json& params, rpc::RpcContext&) {
        const std::string sid = rpc::params::string(params, "sessionId");
        if (auto session = services.ocr_projects.find(sid);
            session && services.settings.get_bool("other.restorePosition", true) &&
            params.contains("viewState") && params["viewState"].is_object()) {
            if (const auto proj_path = session->project_path();
                proj_path.has_value() && !proj_path->empty()) {
                if (const auto vs =
                        ocr_project::ocr_project_view_state_from_json(params["viewState"]);
                    vs.has_value()) {
                    services.ocr_project_views.set(absolute_utf8(*proj_path), *vs);
                }
            }
        }
        const std::string doc_id = services.ocr_projects.close(sid);
        if (!doc_id.empty()) {
            services.documents.close(doc_id);
        }
        return json{{"ok", true}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.autoRotate / autoDeskew / autoSplit (async jobs)
    // -------------------------------------------------------------------------
    router.add_method(
        "ocrProject.autoRotate", [&services](const json& params, rpc::RpcContext& ctx) {
            auto session = require_session(services, params);
            const auto page_ids = rpc::params::string_array_or(params, "pageIds");
            const std::string job_id =
                ctx.jobs.start([session, page_ids](rpc::JobControl& control) -> json {
                    json results = json::array();
                    const int total = static_cast<int>(page_ids.size());
                    int done = 0;
                    for (const std::string& pid : page_ids) {
                        control.check_cancelled();
                        const auto page = session->find_page(pid);
                        if (!page.has_value()) {
                            ++done;
                            continue;
                        }
                        const json reply = session->worker().request(
                            json{{"op", "auto-rotate"},
                                 {"imageEntry", page->image_entry},
                                 {"dpi", page->dpi},
                                 {"transform", transform_req_json(page->transform)},
                                 {"cleanup", cleanup_req_json(page->cleanup)}},
                            std::chrono::seconds(60));
                        if (reply.value("ok", false)) {
                            results.push_back(
                                json{{"pageId", pid}, {"deltaCw", reply.value("deltaCw", 0)}});
                        }
                        control.progress("autoRotate", ++done, total);
                    }
                    return json{{"results", std::move(results)}};
                });
            return json{{"jobId", job_id}};
        });

    router.add_method(
        "ocrProject.autoDeskew", [&services](const json& params, rpc::RpcContext& ctx) {
            auto session = require_session(services, params);
            const auto page_ids = rpc::params::string_array_or(params, "pageIds");
            const std::string job_id =
                ctx.jobs.start([session, page_ids](rpc::JobControl& control) -> json {
                    json results = json::array();
                    const int total = static_cast<int>(page_ids.size());
                    int done = 0;
                    for (const std::string& pid : page_ids) {
                        control.check_cancelled();
                        const auto page = session->find_page(pid);
                        if (!page.has_value()) {
                            ++done;
                            continue;
                        }
                        const json reply = session->worker().request(
                            json{{"op", "auto-deskew"},
                                 {"imageEntry", page->image_entry},
                                 {"dpi", page->dpi},
                                 {"transform", transform_req_json(page->transform)},
                                 {"cleanup", cleanup_req_json(page->cleanup)}},
                            std::chrono::seconds(60));
                        if (reply.value("ok", false)) {
                            results.push_back(
                                json{{"pageId", pid}, {"skewDeg", reply.value("skewDeg", 0.0)}});
                        }
                        control.progress("autoDeskew", ++done, total);
                    }
                    return json{{"results", std::move(results)}};
                });
            return json{{"jobId", job_id}};
        });

    router.add_method("ocrProject.autoSplit", [&services](const json& params,
                                                          rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const auto page_ids = rpc::params::string_array_or(params, "pageIds");
        const std::string orientation = rpc::params::string_or(params, "orientation", "vertical");
        const std::string job_id = ctx.jobs.start([session, page_ids,
                                                   orientation](rpc::JobControl& control) -> json {
            json results = json::array();
            const int total = static_cast<int>(page_ids.size());
            int done = 0;
            for (const std::string& pid : page_ids) {
                control.check_cancelled();
                const auto page = session->find_page(pid);
                if (!page.has_value()) {
                    ++done;
                    continue;
                }
                const json reply = session->worker().request(
                    json{{"op", "auto-split"},
                         {"imageEntry", page->image_entry},
                         {"dpi", page->dpi},
                         {"orientation", orientation},
                         {"transform", transform_req_json(page->transform)}},
                    std::chrono::seconds(60));
                if (reply.value("ok", false)) {
                    results.push_back(json{{"pageId", pid}, {"ratio", reply.value("ratio", 0.5)}});
                }
                control.progress("autoSplit", ++done, total);
            }
            return json{{"results", std::move(results)}};
        });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.analyzeLayout (async job)
    // -------------------------------------------------------------------------
    router.add_method(
        "ocrProject.analyzeLayout", [&services](const json& params, rpc::RpcContext& ctx) {
            auto session = require_session(services, params);
            const auto page_ids = rpc::params::string_array_or(params, "pageIds");
            const bool mark_hf = rpc::params::boolean_or(params, "markHeadersFootersIgnored", true);
            const bool detect_titles = rpc::params::boolean_or(
                params, "detectTitles", services.settings.get_bool("ocr.autoDetectTitles", true));
            const std::string job_id =
                ctx.jobs.start([session, page_ids, mark_hf,
                                detect_titles](rpc::JobControl& control) -> json {
                    json pages_out = json::array();
                    const int total = static_cast<int>(page_ids.size());
                    int done = 0;
                    for (const std::string& pid : page_ids) {
                        control.check_cancelled();
                        const auto page = session->find_page(pid);
                        if (!page.has_value() || page->ignored) {
                            ++done;
                            continue;
                        }
                        const json reply = session->worker().request(
                            json{{"op", "analyze-layout"},
                                 {"imageEntry", page->image_entry},
                                 {"dpi", page->dpi},
                                 {"transform", transform_req_json(page->transform)},
                                 {"cleanup", cleanup_req_json(page->cleanup)},
                                 {"markHeadersFootersIgnored", mark_hf},
                                 {"detectTitles", detect_titles}},
                            std::chrono::seconds(90));
                        if (reply.value("ok", false) && reply.contains("areas") &&
                            reply["areas"].is_array()) {
                            auto rect_iou = [](const ocr_project::NormalizedRect& a,
                                               const ocr_project::NormalizedRect& b) -> double {
                                const double x1 = std::max(a.x, b.x);
                                const double y1 = std::max(a.y, b.y);
                                const double x2 = std::min(a.x + a.w, b.x + b.w);
                                const double y2 = std::min(a.y + a.h, b.y + b.h);
                                const double iw = std::max(0.0, x2 - x1);
                                const double ih = std::max(0.0, y2 - y1);
                                const double inter = iw * ih;
                                if (inter <= 0.0) return 0.0;
                                const double uni = (a.w * a.h) + (b.w * b.h) - inter;
                                return uni > 0.0 ? inter / uni : 0.0;
                            };
                            json areas = json::array();
                            std::vector<std::string> used_prev_edited;
                            int order = 1;
                            int idx = 1;
                            for (const auto& raw_a : reply["areas"]) {
                                if (!raw_a.is_object() || !raw_a.contains("rect")) {
                                    continue;
                                }
                                const std::string type = raw_a.value("type", std::string("text"));
                                ocr_project::OcrPageArea a;
                                a.id = "a_" + pid + "_" + std::to_string(idx++);
                                a.type = (type == "image" || type == "ignored") ? type : "text";
                                const auto& r = raw_a["rect"];
                                a.rect = ocr_project::NormalizedRect{
                                    r.value("x", 0.0), r.value("y", 0.0), r.value("w", 0.0),
                                    r.value("h", 0.0)};
                                a.order = (a.type == "ignored") ? 0 : order++;
                                a.language = "auto";
                                if (a.type == "text" && detect_titles) {
                                    const std::string role =
                                        raw_a.value("semanticRole", std::string("body"));
                                    if (role == "heading1" || role == "heading2" ||
                                        role == "heading3" || role == "subtitle") {
                                        a.semantic_role = role;
                                    } else {
                                        a.semantic_role = "body";
                                    }
                                } else {
                                    a.semantic_role = "body";
                                }
                                a.role_user_edited = false;
                                // Never overwrite a user-edited semantic role on a matching region (FR-019).
                                if (a.type == "text") {
                                    double best_iou = 0.5;
                                    const ocr_project::OcrPageArea* preserved = nullptr;
                                    for (const auto& prev : page->areas) {
                                        if (prev.type != "text" || !prev.role_user_edited ||
                                            std::find(used_prev_edited.begin(),
                                                      used_prev_edited.end(),
                                                      prev.id) != used_prev_edited.end()) {
                                            continue;
                                        }
                                        const double iou = rect_iou(a.rect, prev.rect);
                                        if (iou >= best_iou) {
                                            best_iou = iou;
                                            preserved = &prev;
                                        }
                                    }
                                    if (preserved != nullptr) {
                                        used_prev_edited.push_back(preserved->id);
                                        a.semantic_role = preserved->semantic_role;
                                        a.role_user_edited = true;
                                    }
                                }
                                a.section_title = (a.semantic_role == "heading1" ||
                                                   a.semantic_role == "heading2" ||
                                                   a.semantic_role == "heading3");
                                a.apply_page_cleanup = false;
                                areas.push_back(ocr_project::to_json(a));
                            }
                            pages_out.push_back(json{{"pageId", pid}, {"areas", std::move(areas)}});
                        }
                        control.progress("analyzeLayout", ++done, total);
                    }
                    return json{{"pages", std::move(pages_out)}};
                });
            return json{{"jobId", job_id}};
        });

    // -------------------------------------------------------------------------
    // ocrProject.recognizeArea (async job)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.recognizeArea", [&services](const json& params,
                                                              rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string page_id = rpc::params::string(params, "pageId");
        const std::string area_id = rpc::params::string(params, "areaId");
        const bool ignore_script_mismatch =
            rpc::params::boolean_or(params, "ignoreDetectedScriptMismatch", false);
        const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);

        const std::string job_id = ctx.jobs.start(
            [&services, session, page_id, area_id, ignore_script_mismatch,
             enabled_langs = ocr_opts.languages,
             detect_inline_styles = ocr_opts.detect_inline_styles,
             detect_scripts = ocr_opts.detect_scripts](rpc::JobControl& control) -> json {
                control.check_cancelled();
                const auto snap = session->project_snapshot();
                const auto page = session->find_page(page_id);
                if (!page.has_value()) {
                    throw project_invalid("unknown pageId: " + page_id);
                }
                const ocr_project::OcrPageArea* target = nullptr;
                for (const auto& a : page->areas) {
                    if (a.id == area_id) {
                        target = &a;
                        break;
                    }
                }
                if (target == nullptr) {
                    throw project_invalid("unknown areaId: " + area_id);
                }
                if (target->type != "text" && target->type != "notes") {
                    throw project_invalid("only text and notes areas can be recognized");
                }

                // Resolve project default / multi-language / trained font bindings for this area.
                const ResolvedAreaLanguageSpec resolved =
                    resolve_area_language_spec(snap, session->scratch_dir(), target->language);
                const auto global_acc = services.ocr_accuracy.load();
                const std::string user_words_file = resolve_area_user_words_path(
                    global_acc, snap, session->scratch_dir(), resolved);

                json req{{"op", "recognize-area"},
                         {"imageEntry", page->image_entry},
                         {"dpi", page->dpi},
                         {"transform", transform_req_json(page->transform)},
                         {"cleanup", cleanup_req_json(page->cleanup)},
                         {"rect",
                          {{"x", target->rect.x},
                           {"y", target->rect.y},
                           {"w", target->rect.w},
                           {"h", target->rect.h}}},
                         {"ignoredMasks", ignored_masks_for_page(*page)},
                         {"language", resolved.effective_lang},
                         {"ignoreDetectedScriptMismatch", ignore_script_mismatch},
                         {"enabledLanguages", enabled_langs},
                         {"detectInlineStyles", detect_inline_styles},
                         {"detectScripts", detect_scripts}};
                attach_resolved_project_fonts(req, resolved);
                if (!user_words_file.empty()) {
                    req["userWordsFile"] = user_words_file;
                }
                const json reply = session->worker().request(req, std::chrono::seconds(120));
                control.check_cancelled();
                if (!reply.value("ok", false)) {
                    throw worker_failed(reply.value("message", std::string("OCR failed")));
                }
                if (reply.contains("languageIssue") && reply["languageIssue"].is_object()) {
                    json issue = reply["languageIssue"];
                    issue["affectedAreas"] = 1;
                    return json{{"pageId", page_id},
                                {"areaId", area_id},
                                {"languageIssue", std::move(issue)}};
                }
                auto rec = recognition_from_worker_reply(reply, "ocr");
                const std::string used_pack = reply.value("usedPack", resolved.effective_lang);
                const std::string used_base = reply.value("usedBaseLang", resolved.base_langs);
                apply_effective_substitutions_to_recognition(rec, global_acc, snap.accuracy,
                                                             used_pack, used_base);
                session->set_area_recognition(page_id, area_id, rec);
                return json{{"pageId", page_id},
                            {"areaId", area_id},
                            {"recognition", ocr_project::to_json(rec)}};
            });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.recognizeScope (async job emitting completed recognition per area)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.recognizeScope", [&services](const json& params,
                                                               rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        struct TargetPair {
            std::string page_id;
            std::string area_id;
        };
        std::vector<TargetPair> targets;
        if (params.contains("targets") && params["targets"].is_array()) {
            for (const auto& item : params["targets"]) {
                if (item.is_object()) {
                    const std::string pid = item.value("pageId", std::string{});
                    const std::string aid = item.value("areaId", std::string{});
                    if (!pid.empty() && !aid.empty()) {
                        targets.push_back(TargetPair{pid, aid});
                    }
                }
            }
        }
        const bool ignore_script_mismatch =
            rpc::params::boolean_or(params, "ignoreDetectedScriptMismatch", false);
        std::set<std::string> skip_langs;
        if (params.contains("skipLanguageCodes") && params["skipLanguageCodes"].is_array()) {
            for (const auto& item : params["skipLanguageCodes"]) {
                if (item.is_string()) {
                    skip_langs.insert(item.get<std::string>());
                }
            }
        }

        services.refresh_layers();
        const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);
        const std::string custom_folder = services.settings.get_string("ocr.folder");
        const ocr::CatalogReport catalog = ocr::build_catalog(services.layers, custom_folder);
        std::set<std::string> installed_codes;
        for (const auto& p : catalog.packs) {
            installed_codes.insert(p.code);
        }
        std::set<std::string> enabled_set(ocr_opts.languages.begin(), ocr_opts.languages.end());

        const std::string job_id = ctx.jobs.start(
            [&services, session, targets = std::move(targets), ignore_script_mismatch,
             skip_langs = std::move(skip_langs), installed_codes = std::move(installed_codes),
             enabled_set = std::move(enabled_set), enabled_langs = ocr_opts.languages,
             detect_inline_styles = ocr_opts.detect_inline_styles,
             detect_scripts = ocr_opts.detect_scripts](rpc::JobControl& control) -> json {
                const auto snap = session->project_snapshot();
                const std::string full_cover_pid =
                    (snap.cover.has_value() && snap.cover->kind == "page") ? snap.cover->page_id
                                                                           : "";

                // Pre-check explicit single/multi-language areas and project defaultLanguage across
                // targets so missing/disabled component packs trigger ONCE per pack per batch run
                // with the exact affected-area count (FR-015/016, RC-4).
                std::map<std::string, int> explicit_counts;
                std::vector<std::string> explicit_order;
                for (const auto& t : targets) {
                    const auto page = session->find_page(t.page_id);
                    if (!page.has_value() || page->ignored ||
                        (!full_cover_pid.empty() && page->id == full_cover_pid)) {
                        continue;
                    }
                    for (const auto& a : page->areas) {
                        if (a.id != t.area_id || (a.type != "text" && a.type != "notes")) {
                            continue;
                        }
                        const auto resolved =
                            resolve_area_language_spec(snap, session->scratch_dir(), a.language);
                        if (resolved.effective_lang.empty() || resolved.effective_lang == "auto" ||
                            area_spec_matches_skip_set(a.language, resolved.effective_lang,
                                                       skip_langs)) {
                            continue;
                        }
                        std::set<std::string> seen_in_area;
                        const std::string_view eff_sv(resolved.effective_lang);
                        std::size_t pos = 0;
                        while (pos <= eff_sv.size()) {
                            const std::size_t plus = eff_sv.find('+', pos);
                            const std::string_view part = plus == std::string_view::npos
                                                              ? eff_sv.substr(pos)
                                                              : eff_sv.substr(pos, plus - pos);
                            if (!part.empty() && part != "auto" && part.rfind("project:", 0) != 0) {
                                const std::string tok(part);
                                if (seen_in_area.insert(tok).second &&
                                    (!installed_codes.contains(tok) ||
                                     (!enabled_set.empty() && !enabled_set.contains(tok)))) {
                                    if (explicit_counts[tok]++ == 0) {
                                        explicit_order.push_back(tok);
                                    }
                                }
                            }
                            if (plus == std::string_view::npos) {
                                break;
                            }
                            pos = plus + 1;
                        }
                    }
                }
                if (!explicit_order.empty()) {
                    const std::string& code = explicit_order.front();
                    const bool installed = installed_codes.contains(code);
                    return json{{"recognized", 0},
                                {"failed", 0},
                                {"cancelled", false},
                                {"languageIssue",
                                 {{"kind", installed ? "disabled" : "missing"},
                                  {"source", "explicit"},
                                  {"code", code},
                                  {"detectedScript", ocr::language_info_for_code(code).script},
                                  {"candidateCodes", json::array({code})},
                                  {"affectedAreas", explicit_counts[code]}}}};
                }

                const int total = static_cast<int>(targets.size());
                int done = 0;
                int recognized = 0;
                int failed = 0;
                bool was_cancelled = false;
                const auto global_acc = services.ocr_accuracy.load();

                for (const auto& t : targets) {
                    if (control.cancelled()) {
                        was_cancelled = true;
                        break;
                    }
                    const auto page = session->find_page(t.page_id);
                    if (!page.has_value() || page->ignored ||
                        (!full_cover_pid.empty() && page->id == full_cover_pid)) {
                        ++done;
                        continue;
                    }
                    const ocr_project::OcrPageArea* area = nullptr;
                    for (const auto& a : page->areas) {
                        if (a.id == t.area_id) {
                            area = &a;
                            break;
                        }
                    }
                    if (area == nullptr || (area->type != "text" && area->type != "notes")) {
                        ++done;
                        continue;
                    }

                    const ResolvedAreaLanguageSpec resolved =
                        resolve_area_language_spec(snap, session->scratch_dir(), area->language);
                    if (area_spec_matches_skip_set(area->language, resolved.effective_lang,
                                                   skip_langs)) {
                        ++done;
                        continue;
                    }
                    const std::string user_words_file = resolve_area_user_words_path(
                        global_acc, snap, session->scratch_dir(), resolved);

                    json req{{"op", "recognize-area"},
                             {"imageEntry", page->image_entry},
                             {"dpi", page->dpi},
                             {"transform", transform_req_json(page->transform)},
                             {"cleanup", cleanup_req_json(page->cleanup)},
                             {"rect",
                              {{"x", area->rect.x},
                               {"y", area->rect.y},
                               {"w", area->rect.w},
                               {"h", area->rect.h}}},
                             {"ignoredMasks", ignored_masks_for_page(*page)},
                             {"language", resolved.effective_lang},
                             {"ignoreDetectedScriptMismatch", ignore_script_mismatch},
                             {"enabledLanguages", enabled_langs},
                             {"detectInlineStyles", detect_inline_styles},
                             {"detectScripts", detect_scripts}};
                    attach_resolved_project_fonts(req, resolved);
                    if (!user_words_file.empty()) {
                        req["userWordsFile"] = user_words_file;
                    }
                    const json reply = session->worker().request(req, std::chrono::seconds(120));
                    if (reply.value("ok", false) && reply.contains("languageIssue") &&
                        reply["languageIssue"].is_object()) {
                        json issue = reply["languageIssue"];
                        issue["affectedAreas"] = std::max(1, total - done);
                        return json{{"recognized", recognized},
                                    {"failed", failed},
                                    {"cancelled", false},
                                    {"languageIssue", std::move(issue)}};
                    }
                    ++done;
                    if (reply.value("ok", false)) {
                        auto rec = recognition_from_worker_reply(reply, "ocr");
                        const std::string used_pack =
                            reply.value("usedPack", resolved.effective_lang);
                        const std::string used_base =
                            reply.value("usedBaseLang", resolved.base_langs);
                        apply_effective_substitutions_to_recognition(rec, global_acc, snap.accuracy,
                                                                     used_pack, used_base);
                        session->set_area_recognition(t.page_id, t.area_id, rec);
                        ++recognized;
                        services.notifier.notify(
                            "job.progress", json{{"jobId", control.id()},
                                                 {"phase", "recognize"},
                                                 {"done", done},
                                                 {"total", total},
                                                 {"completed",
                                                  {{"pageId", t.page_id},
                                                   {"areaId", t.area_id},
                                                   {"recognition", ocr_project::to_json(rec)}}}});
                    } else {
                        ++failed;
                        control.progress("recognize", done, total);
                    }
                    if (control.cancelled()) {
                        was_cancelled = true;
                        break;
                    }
                }
                return json{
                    {"recognized", recognized}, {"failed", failed}, {"cancelled", was_cancelled}};
            });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // ocrProject.extractEmbeddedText (async job)
    // -------------------------------------------------------------------------
    router.add_method(
        "ocrProject.extractEmbeddedText", [&services](const json& params, rpc::RpcContext& ctx) {
            auto session = require_session(services, params);
            const std::string page_id = rpc::params::string(params, "pageId");
            const std::string area_id = rpc::params::string(params, "areaId");
            const bool preview_only = rpc::params::boolean_or(params, "previewOnly", false);

            const std::string job_id = ctx.jobs.start(
                [session, page_id, area_id, preview_only](rpc::JobControl& control) -> json {
                    control.check_cancelled();
                    const auto page = session->find_page(page_id);
                    if (!page.has_value()) {
                        throw project_invalid("unknown pageId: " + page_id);
                    }
                    const ocr_project::OcrPageArea* target = nullptr;
                    for (const auto& a : page->areas) {
                        if (a.id == area_id) {
                            target = &a;
                            break;
                        }
                    }
                    if (target == nullptr) {
                        throw project_invalid("unknown areaId: " + area_id);
                    }
                    const json reply = session->worker().request(
                        json{{"op", "extract-embedded-text"},
                             {"textEntry", page->text_entry},
                             {"transform", transform_req_json(page->transform)},
                             {"rect",
                              {{"x", target->rect.x},
                               {"y", target->rect.y},
                               {"w", target->rect.w},
                               {"h", target->rect.h}}},
                             {"ignoredMasks", ignored_masks_for_page(*page)}},
                        std::chrono::seconds(45));
                    if (!reply.value("ok", false)) {
                        throw worker_failed(
                            reply.value("message", std::string("embedded text extraction failed")));
                    }
                    const bool available = reply.value("available", false);
                    if (!available) {
                        return json{{"available", false}, {"recognition", nullptr}};
                    }
                    const auto rec = recognition_from_worker_reply(reply, "embedded");
                    if (!preview_only) {
                        session->set_area_recognition(page_id, area_id, rec);
                    }
                    return json{{"available", true}, {"recognition", ocr_project::to_json(rec)}};
                });
            return json{{"jobId", job_id}};
        });

    // -------------------------------------------------------------------------
    // ocrProject.generateFb2 (async job with progress & cancel)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.generateFb2", [&services](const json& params,
                                                            rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const bool rejoin_hyphens = rpc::params::boolean_or(
            params, "rejoinHyphens", services.settings.get_bool("ocrEditor.rejoinHyphens", true));
        const bool merge_paragraphs =
            rpc::params::boolean_or(params, "mergeParagraphs",
                                    services.settings.get_bool("ocrEditor.mergeParagraphs", true));
        const bool link_superscript_notes = rpc::params::boolean_or(
            params, "linkSuperscriptNotes",
            services.settings.get_bool("ocrEditor.linkSuperscriptNotes", true));
        const int jpeg_quality = services.conversion_policy().jpeg_quality;

        const std::string job_id = ctx.jobs.start([&services, session, rejoin_hyphens,
                                                   merge_paragraphs, link_superscript_notes,
                                                   jpeg_quality](rpc::JobControl& control) -> json {
            ocr_project::OcrProjectDocument project = session->project_snapshot();
            const std::string live_desc =
                pull_live_description_xml(services, session->doc_id(), &control);
            if (!live_desc.empty()) {
                project.description_xml = live_desc;
            }
            ocr_project::normalize_project(project);

            const std::string full_cover_pid =
                (project.cover.has_value() && project.cover->kind == "page")
                    ? project.cover->page_id
                    : "";
            const std::string cover_area_pid =
                (project.cover.has_value() && project.cover->kind == "area")
                    ? project.cover->page_id
                    : "";
            const std::string cover_area_id =
                (project.cover.has_value() && project.cover->kind == "area")
                    ? project.cover->area_id
                    : "";

            // Count remaining work steps for smooth progress bar.
            int total_steps = 1;  // assembly step
            for (const auto& p : project.pages) {
                if (p.ignored || (!full_cover_pid.empty() && p.id == full_cover_pid)) {
                    continue;
                }
                for (const auto& a : p.areas) {
                    if ((a.type == "text" || a.type == "notes") && !a.recognition.has_value()) {
                        ++total_steps;
                    } else if (a.type == "image" &&
                               !(p.id == cover_area_pid && a.id == cover_area_id)) {
                        ++total_steps;
                    }
                }
            }
            if (project.cover.has_value()) {
                ++total_steps;
            }

            int step = 0;
            int areas_on_fly = 0;
            int areas_reused = 0;
            ocr_project::OcrFb2AssemblyInput assembly_in;
            assembly_in.rejoin_hyphens = rejoin_hyphens;
            assembly_in.merge_paragraphs = merge_paragraphs;
            assembly_in.link_superscript_notes = link_superscript_notes;

            // 1. Recognize ONLY unrecognized Text/Notes areas (never re-OCR recognized/edited),
            // sharing the exact project trained font / Project Default, user_words_file, and
            // effective PCRE2 post-OCR substitution path as recognizeArea.
            const pdf_import::ReaderOcrOptions gen_ocr_opts = build_ocr_reader_options(services);
            const auto gen_global_acc = services.ocr_accuracy.load();
            for (auto& page : project.pages) {
                if (page.ignored || (!full_cover_pid.empty() && page.id == full_cover_pid)) {
                    continue;
                }
                for (auto& area : page.areas) {
                    if (area.type != "text" && area.type != "notes") {
                        continue;
                    }
                    if (area.recognition.has_value()) {
                        ++areas_reused;
                        continue;
                    }
                    control.check_cancelled();
                    const ResolvedAreaLanguageSpec resolved =
                        resolve_area_language_spec(project, session->scratch_dir(), area.language);
                    const std::string user_words_file = resolve_area_user_words_path(
                        gen_global_acc, project, session->scratch_dir(), resolved);
                    json req{{"op", "recognize-area"},
                             {"imageEntry", page.image_entry},
                             {"dpi", page.dpi},
                             {"transform", transform_req_json(page.transform)},
                             {"cleanup", cleanup_req_json(page.cleanup)},
                             {"rect",
                              {{"x", area.rect.x},
                               {"y", area.rect.y},
                               {"w", area.rect.w},
                               {"h", area.rect.h}}},
                             {"ignoredMasks", ignored_masks_for_page(page)},
                             {"language", resolved.effective_lang},
                             {"ignoreDetectedScriptMismatch", true},
                             {"enabledLanguages", gen_ocr_opts.languages},
                             {"detectInlineStyles", gen_ocr_opts.detect_inline_styles},
                             {"detectScripts", gen_ocr_opts.detect_scripts}};
                    attach_resolved_project_fonts(req, resolved);
                    if (!user_words_file.empty()) {
                        req["userWordsFile"] = user_words_file;
                    }
                    const json reply =
                        session->worker().request(std::move(req), std::chrono::seconds(120));
                    ++step;
                    control.progress("generateRecognize", step, total_steps);
                    if (reply.value("ok", false) && reply.value("recognized", true) &&
                        !reply.contains("languageIssue")) {
                        auto rec = recognition_from_worker_reply(reply, "ocr");
                        const std::string used_pack =
                            reply.value("usedPack", resolved.effective_lang);
                        const std::string used_base =
                            reply.value("usedBaseLang", resolved.base_langs);
                        apply_effective_substitutions_to_recognition(
                            rec, gen_global_acc, project.accuracy, used_pack, used_base);
                        area.recognition = rec;
                        session->set_area_recognition(page.id, area.id, rec);
                        ++areas_on_fly;
                    }
                }
            }

            // 2. Crop Image areas (honoring per-image applyPageCleanup; clean RGB by default).
            int img_index = 1;
            for (const auto& page : project.pages) {
                if (page.ignored || (!full_cover_pid.empty() && page.id == full_cover_pid)) {
                    continue;
                }
                for (const auto& area : page.areas) {
                    if (area.type != "image") {
                        continue;
                    }
                    if (page.id == cover_area_pid && area.id == cover_area_id) {
                        continue;
                    }
                    control.check_cancelled();
                    const std::string base_name = "ocr_img_" + std::to_string(img_index++);
                    const std::string rel = "export/" + base_name + ".bin";
                    const json reply = session->worker().request(
                        json{{"op", "crop-image"},
                             {"imageEntry", page.image_entry},
                             {"dpi", page.dpi},
                             {"transform", transform_req_json(page.transform)},
                             {"cleanup", cleanup_req_json(page.cleanup)},
                             {"applyCleanup", area.apply_page_cleanup},
                             {"rect",
                              {{"x", area.rect.x},
                               {"y", area.rect.y},
                               {"w", area.rect.w},
                               {"h", area.rect.h}}},
                             {"quality", jpeg_quality},
                             {"format", "auto"},
                             {"outFile", rel}},
                        std::chrono::seconds(60));
                    ++step;
                    control.progress("generateImages", step, total_steps);
                    if (reply.value("ok", false)) {
                        const std::string ct =
                            reply.value("contentType", std::string("image/jpeg"));
                        const std::string ext = (ct == "image/png") ? ".png" : ".jpg";
                        ocr_project::OcrFb2ImageAsset asset;
                        asset.id = base_name + ext;
                        asset.content_type = ct;
                        asset.file_path = session->scratch_dir() / "export" / (base_name + ".bin");
                        assembly_in.area_images[page.id + "/" + area.id] = std::move(asset);
                    }
                }
            }

            // 3. Crop Cover (full page or cover Image area).
            if (project.cover.has_value()) {
                control.check_cancelled();
                const auto cov_page = session->find_page(project.cover->page_id);
                if (cov_page.has_value()) {
                    json req{{"op", "crop-image"},
                             {"imageEntry", cov_page->image_entry},
                             {"dpi", cov_page->dpi},
                             {"transform", transform_req_json(cov_page->transform)},
                             {"cleanup", cleanup_req_json(cov_page->cleanup)},
                             {"applyCleanup", project.cover->apply_page_cleanup},
                             {"quality", jpeg_quality},
                             {"format", "auto"},
                             {"outFile", "export/cover.bin"}};
                    if (project.cover->kind == "area") {
                        for (const auto& a : cov_page->areas) {
                            if (a.id == project.cover->area_id) {
                                req["rect"] = {{"x", a.rect.x},
                                               {"y", a.rect.y},
                                               {"w", a.rect.w},
                                               {"h", a.rect.h}};
                                req["applyCleanup"] = a.apply_page_cleanup;
                                break;
                            }
                        }
                    }
                    const json reply =
                        session->worker().request(std::move(req), std::chrono::seconds(60));
                    ++step;
                    control.progress("generateImages", step, total_steps);
                    if (reply.value("ok", false)) {
                        const std::string ct =
                            reply.value("contentType", std::string("image/jpeg"));
                        const std::string ext = (ct == "image/png") ? ".png" : ".jpg";
                        ocr_project::OcrFb2ImageAsset asset;
                        asset.id = "cover" + ext;
                        asset.content_type = ct;
                        asset.file_path = session->scratch_dir() / "export" / "cover.bin";
                        assembly_in.cover_image = std::move(asset);
                    }
                }
            }

            // 4. Assemble schema-valid UTF-8 FB2 2.1 document.
            control.check_cancelled();
            assembly_in.project = std::move(project);
            assembly_in.areas_recognized_on_fly = areas_on_fly;
            assembly_in.areas_reused = areas_reused;
            const auto assembled = ocr_project::assemble_fb2_from_ocr_project(assembly_in);
            if (!assembled.ok) {
                throw worker_failed(assembled.error.empty() ? "FB2 assembly failed"
                                                            : assembled.error);
            }

            // 5. Load binary assets & create a fresh unsaved core FB2 session on loop thread.
            struct LoadedBin {
                std::string id;
                std::string content_type;
                std::string bytes;
            };
            std::vector<LoadedBin> loaded_bins;
            loaded_bins.reserve(assembled.binaries.size());
            for (const auto& b : assembled.binaries) {
                try {
                    loaded_bins.push_back(
                        LoadedBin{b.id, b.content_type, atomic_file::read_file(b.file_path)});
                } catch (...) {
                    // Non-fatal: skip unreadable temp crop.
                }
            }

            auto [new_doc_id, new_doc] = on_loop_thread(
                services,
                [&]() -> std::pair<std::string, model::Document> {
                    session::DocumentSession& ds = services.documents.create();
                    ds.fileKind = model::FileKind::fb2;
                    ds.sourceEncoding = "utf-8";
                    for (auto& lb : loaded_bins) {
                        ds.binaries->put(lb.id, lb.content_type, std::move(lb.bytes));
                    }
                    fb2::ReadOptions ropts;
                    ropts.compute_schema_hint = true;
                    ropts.force_encoding = "utf-8";
                    auto rr = fb2::read_bytes(assembled.fb2_xml, *ds.binaries, ds.ids, ropts,
                                              "ocr-generated.fb2");
                    rr.document.docId = ds.docId;
                    rr.document.path.reset();
                    rr.document.fileKind = model::FileKind::fb2;
                    sync_binaries(rr.document, *ds.binaries);
                    ds.schemaHint = rr.document.schemaHint;
                    ds.snapshot = rr.document;
                    return {ds.docId, std::move(rr.document)};
                },
                &control);

            control.progress("generateAssemble", total_steps, total_steps);
            return json{
                {"docId", new_doc_id},
                {"document", model::to_json(new_doc)},
                {"summary",
                 {{"pagesProcessed", assembled.summary.pages_processed},
                  {"areasRecognizedOnFly", assembled.summary.areas_recognized_on_fly},
                  {"areasReused", assembled.summary.areas_reused},
                  {"notesCount", assembled.summary.notes_count},
                  {"notesLinked", assembled.summary.notes_linked},
                  {"imagesCropped", assembled.summary.images_cropped},
                  {"coverIncluded", assembled.summary.cover_included},
                  {"warnings", assembled.summary.warnings}}},
            };
        });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // Page Spine Management & Clipboard/Export (`ocrProject.{inspectPdf,insertFiles,
    // insertImageBytes,replacePageImage,splitPages,exportPagePng}`)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.inspectPdf", [&services](const json& params,
                                                           rpc::RpcContext& ctx) {
        (void)services;
        const std::string path_utf8 = rpc::params::string(params, "path");
        const auto password_opt = rpc::params::opt_string(params, "password");
        const std::string job_id =
            ctx.jobs.start([path_utf8, password_opt](rpc::JobControl& control) -> json {
                control.check_cancelled();
                const fs::path pdf_path = platform::path_from_utf8(path_utf8);
                std::error_code ec;
                if (!fs::is_regular_file(pdf_path, ec)) {
                    throw project_invalid("PDF file not found", path_utf8);
                }
                const auto res = ocr_project::inspect_pdf_pages(pdf_path, password_opt);
                if (res.needs_password) {
                    return json{{"ok", false},
                                {"needsPassword", true},
                                {"wrongPassword", res.wrong_password},
                                {"ownerPassword", res.owner_password}};
                }
                if (!res.ok) {
                    throw worker_failed(res.error.empty() ? "failed to inspect PDF" : res.error);
                }
                return json{{"ok", true},
                            {"pages", res.pages},
                            {"metadata",
                             {{"title", res.metadata.title},
                              {"author", res.metadata.author},
                              {"lang", res.metadata.lang}}}};
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.insertFiles", [&services](const json& params,
                                                            rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const auto paths = rpc::params::string_array_or(params, "paths");
        if (paths.empty()) {
            throw rpc::invalid_params("paths must be a non-empty array");
        }
        const int insert_index = params.value("insertIndex", 0);
        const auto password_opt = rpc::params::opt_string(params, "password");
        const int import_dpi = resolve_ocr_import_dpi(services);
        const int default_image_dpi = import_dpi > 0 ? import_dpi : 300;
        const fs::path fonts_dir = services.resources_dir / "fonts";

        const std::string job_id = ctx.jobs.start([session, paths, insert_index, password_opt,
                                                   import_dpi, default_image_dpi,
                                                   fonts_dir](rpc::JobControl& control) -> json {
            std::vector<ocr_project::OcrLogicalPage> added;
            const int total_files = static_cast<int>(paths.size());
            int file_idx = 0;

            for (const std::string& p_utf8 : paths) {
                control.check_cancelled();
                ++file_idx;
                const fs::path src = platform::path_from_utf8(p_utf8);
                std::error_code ec;
                if (!fs::is_regular_file(src, ec)) {
                    throw project_invalid("File not found: " + p_utf8, p_utf8);
                }
                if (file_looks_like_pdf(src)) {
                    const auto imported = ocr_project::import_pdf_to_ocr_pages(
                        src, session->scratch_dir(), fonts_dir, import_dpi, password_opt,
                        [&control](int done, int total) {
                            control.progress("insertPages", done, total);
                        },
                        [&control]() { return control.cancelled(); });
                    if (imported.cancelled || control.cancelled()) {
                        control.check_cancelled();
                        throw rpc::RpcError(rpc::codes::kCancelled, "insert cancelled");
                    }
                    if (imported.needs_password) {
                        return json{{"inserted", false},
                                    {"needsPassword", true},
                                    {"wrongPassword", imported.wrong_password},
                                    {"ownerPassword", imported.owner_password},
                                    {"failedPath", p_utf8}};
                    }
                    if (!imported.ok) {
                        throw worker_failed(imported.error.empty() ? "failed to import PDF"
                                                                   : imported.error);
                    }
                    for (const auto& lp : imported.pages) {
                        added.push_back(lp);
                    }
                } else {
                    const json reply =
                        session->worker().request(json{{"op", "import-image"},
                                                       {"sourcePath", p_utf8},
                                                       {"defaultDpi", default_image_dpi}},
                                                  std::chrono::seconds(90));
                    if (!reply.value("ok", false)) {
                        throw project_invalid(
                            reply.value("message", std::string("failed to import image")), p_utf8);
                    }
                    if (reply.contains("pages") && reply["pages"].is_array()) {
                        for (const auto& item : reply["pages"]) {
                            added.push_back(page_from_worker_page_json(item));
                        }
                    }
                    control.progress("insertPages", file_idx, total_files);
                }
            }

            if (added.empty()) {
                throw project_invalid("No pages were imported from the selected files");
            }

            ocr_project::OcrProjectDocument project = session->project_snapshot();
            const std::size_t idx = static_cast<std::size_t>(
                std::clamp(insert_index, 0, static_cast<int>(project.pages.size())));
            project.pages.insert(project.pages.begin() + static_cast<std::ptrdiff_t>(idx),
                                 added.begin(), added.end());
            ocr_project::normalize_project(project);
            session->update_project(project);

            json inserted_json = json::array();
            for (const auto& p : added) {
                inserted_json.push_back(ocr_project::to_json(p));
            }
            return json{{"inserted", true},
                        {"insertedPages", std::move(inserted_json)},
                        {"project", ocr_project::to_json(project)}};
        });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.insertImageBytes", [&services](const json& params,
                                                                 rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string b64 = rpc::params::string(params, "base64Png");
        const int insert_index = params.value("insertIndex", 0);
        const int import_dpi = resolve_ocr_import_dpi(services);
        const int default_image_dpi = import_dpi > 0 ? import_dpi : 300;

        const std::string job_id = ctx.jobs.start([session, b64, insert_index, default_image_dpi](
                                                      rpc::JobControl& control) -> json {
            control.check_cancelled();
            constexpr std::size_t kMaxB64Len = 96ull * 1024 * 1024;
            if (b64.empty() || b64.size() > kMaxB64Len) {
                throw project_invalid("Clipboard image payload is empty or too large");
            }
            const auto decoded = base64::decode(b64);
            if (!decoded.has_value() || decoded->empty()) {
                throw project_invalid("Invalid base64 image payload");
            }
            const std::string tmp_rel = "cache/clip_" + ocr_project::generate_page_uuid() + ".bin";
            const fs::path tmp_path = session->scratch_dir() / platform::path_from_utf8(tmp_rel);
            atomic_file::write_atomic(tmp_path, *decoded);

            const json reply = session->worker().request(json{{"op", "import-image"},
                                                              {"tempFile", tmp_rel},
                                                              {"defaultDpi", default_image_dpi}},
                                                         std::chrono::seconds(60));
            {
                std::error_code rm_ec;
                fs::remove(tmp_path, rm_ec);
            }
            if (!reply.value("ok", false) || !reply.contains("pages") ||
                !reply["pages"].is_array() || reply["pages"].empty()) {
                throw project_invalid(
                    reply.value("message", std::string("failed to import clipboard image")));
            }

            std::vector<ocr_project::OcrLogicalPage> added;
            for (const auto& item : reply["pages"]) {
                added.push_back(page_from_worker_page_json(item));
            }
            ocr_project::OcrProjectDocument project = session->project_snapshot();
            const std::size_t idx = static_cast<std::size_t>(
                std::clamp(insert_index, 0, static_cast<int>(project.pages.size())));
            project.pages.insert(project.pages.begin() + static_cast<std::ptrdiff_t>(idx),
                                 added.begin(), added.end());
            ocr_project::normalize_project(project);
            session->update_project(project);

            json inserted_json = json::array();
            for (const auto& p : added) {
                inserted_json.push_back(ocr_project::to_json(p));
            }
            return json{{"inserted", true},
                        {"insertedPages", std::move(inserted_json)},
                        {"project", ocr_project::to_json(project)}};
        });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.replacePageImage", [&services](const json& params,
                                                                 rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string page_id = rpc::params::string(params, "pageId");
        const std::string path_utf8 = rpc::params::string(params, "path");
        const bool clear_areas = rpc::params::boolean_or(params, "clearAreas", false);
        const int import_dpi = resolve_ocr_import_dpi(services);
        const int default_image_dpi = import_dpi > 0 ? import_dpi : 300;

        const std::string job_id =
            ctx.jobs.start([session, page_id, path_utf8, clear_areas,
                            default_image_dpi](rpc::JobControl& control) -> json {
                control.check_cancelled();
                const auto existing = session->find_page(page_id);
                if (!existing.has_value()) {
                    throw project_invalid("unknown pageId: " + page_id);
                }
                const json reply =
                    session->worker().request(json{{"op", "import-image"},
                                                   {"sourcePath", path_utf8},
                                                   {"defaultDpi", default_image_dpi}},
                                              std::chrono::seconds(90));
                if (!reply.value("ok", false) || !reply.contains("pages") ||
                    !reply["pages"].is_array() || reply["pages"].empty()) {
                    throw project_invalid(
                        reply.value("message", std::string("failed to import replacement image")),
                        path_utf8);
                }
                const auto replacement = page_from_worker_page_json(reply["pages"][0]);

                ocr_project::OcrProjectDocument project = session->project_snapshot();
                ocr_project::OcrLogicalPage updated_copy;
                bool found = false;
                for (auto& page : project.pages) {
                    if (page.id != page_id) {
                        continue;
                    }
                    // Keep page.id stable while binding the new immutable PNG UUID so Undo can
                    // restore the previous page image entry untouched in scratch.
                    page.image_entry = replacement.image_entry;
                    page.text_entry.clear();
                    page.has_embedded_text = false;
                    page.width_px = replacement.width_px;
                    page.height_px = replacement.height_px;
                    page.dpi = replacement.dpi;
                    page.transform = ocr_project::OcrPageTransform{};
                    if (clear_areas) {
                        page.areas.clear();
                        if (project.cover.has_value() && project.cover->kind == "area" &&
                            project.cover->page_id == page_id) {
                            project.cover.reset();
                        }
                    } else {
                        for (auto& area : page.areas) {
                            if (area.recognition.has_value()) {
                                area.recognition->stale = true;
                            }
                        }
                    }
                    updated_copy = page;
                    found = true;
                    break;
                }
                if (!found) {
                    throw project_invalid("unknown pageId: " + page_id);
                }
                ocr_project::normalize_project(project);
                session->update_project(project);
                return json{{"page", ocr_project::to_json(updated_copy)},
                            {"project", ocr_project::to_json(project)}};
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.splitPages", [&services](const json& params,
                                                           rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        struct SplitSpec {
            std::string page_id;
            std::string axis;
            double ratio = 0.5;
        };
        std::vector<SplitSpec> specs;
        if (params.contains("splits") && params["splits"].is_array()) {
            for (const auto& item : params["splits"]) {
                if (!item.is_object()) {
                    continue;
                }
                const std::string pid = item.value("pageId", std::string{});
                const std::string axis = item.value("axis", std::string("vertical"));
                const double ratio = std::clamp(item.value("ratio", 0.5), 0.15, 0.85);
                if (!pid.empty()) {
                    specs.push_back(
                        SplitSpec{pid, axis == "horizontal" ? "horizontal" : "vertical", ratio});
                }
            }
        }
        if (specs.empty()) {
            throw rpc::invalid_params("splits must be a non-empty array");
        }

        const std::string job_id = ctx.jobs.start([session, specs = std::move(specs)](
                                                      rpc::JobControl& control) -> json {
            ocr_project::OcrProjectDocument project = session->project_snapshot();
            json skipped_with_areas = json::array();
            json replaced_pages = json::array();
            int split_count = 0;
            const int total = static_cast<int>(specs.size());
            int done = 0;

            for (const auto& spec : specs) {
                control.check_cancelled();
                auto it = std::find_if(
                    project.pages.begin(), project.pages.end(),
                    [&](const ocr_project::OcrLogicalPage& p) { return p.id == spec.page_id; });
                if (it == project.pages.end()) {
                    control.progress("splitPages", ++done, total);
                    continue;
                }
                // Disallow splitting over existing areas to prevent ambiguous area slicing.
                if (!it->areas.empty()) {
                    skipped_with_areas.push_back(spec.page_id);
                    control.progress("splitPages", ++done, total);
                    continue;
                }
                const json reply =
                    session->worker().request(json{{"op", "split-page"},
                                                   {"imageEntry", it->image_entry},
                                                   {"textEntry", it->text_entry},
                                                   {"dpi", it->dpi},
                                                   {"transform", transform_req_json(it->transform)},
                                                   {"axis", spec.axis},
                                                   {"ratio", spec.ratio}},
                                              std::chrono::seconds(90));
                if (!reply.value("ok", false) || !reply.contains("pages") ||
                    !reply["pages"].is_array() || reply["pages"].size() != 2) {
                    throw worker_failed(
                        reply.value("message", std::string("failed to split page")));
                }
                ocr_project::OcrLogicalPage first = page_from_worker_page_json(reply["pages"][0]);
                ocr_project::OcrLogicalPage second = page_from_worker_page_json(reply["pages"][1]);
                first.cleanup = it->cleanup;
                first.ignored = it->ignored;
                second.cleanup = it->cleanup;
                second.ignored = it->ignored;

                const std::string orig_id = it->id;
                const std::string id_a = first.id;
                const std::string id_b = second.id;
                if (project.cover.has_value() && project.cover->page_id == orig_id) {
                    if (project.cover->kind == "page") {
                        project.cover->page_id = id_a;
                    } else {
                        project.cover.reset();
                    }
                }

                const auto pos = it - project.pages.begin();
                project.pages.erase(it);
                project.pages.insert(project.pages.begin() + pos,
                                     {std::move(first), std::move(second)});
                ++split_count;
                replaced_pages.push_back(
                    json{{"originalPageId", orig_id}, {"newPageIds", json::array({id_a, id_b})}});
                control.progress("splitPages", ++done, total);
            }

            ocr_project::normalize_project(project);
            session->update_project(project);
            return json{{"splitCount", split_count},
                        {"skippedWithAreas", std::move(skipped_with_areas)},
                        {"replacedPages", std::move(replaced_pages)},
                        {"project", ocr_project::to_json(project)}};
        });
        return json{{"jobId", job_id}};
    });

    router.add_method(
        "ocrProject.exportPagePng", [&services](const json& params, rpc::RpcContext& ctx) {
            auto session = require_session(services, params);
            const std::string page_id = rpc::params::string(params, "pageId");
            const std::string target_utf8 = rpc::params::string(params, "targetPath");
            const bool apply_transforms = rpc::params::boolean_or(params, "applyTransforms", true);
            const bool apply_cleanup = rpc::params::boolean_or(params, "applyCleanup", false);

            const std::string job_id =
                ctx.jobs.start([session, page_id, target_utf8, apply_transforms,
                                apply_cleanup](rpc::JobControl& control) -> json {
                    control.check_cancelled();
                    const auto page = session->find_page(page_id);
                    if (!page.has_value()) {
                        throw project_invalid("unknown pageId: " + page_id);
                    }
                    const json reply = session->worker().request(
                        json{{"op", "export-page-png"},
                             {"imageEntry", page->image_entry},
                             {"dpi", page->dpi},
                             {"targetPath", target_utf8},
                             {"applyTransforms", apply_transforms},
                             {"applyCleanup", apply_cleanup},
                             {"transform", transform_req_json(page->transform)},
                             {"cleanup", cleanup_req_json(page->cleanup)}},
                        std::chrono::seconds(60));
                    if (!reply.value("ok", false)) {
                        throw save_failed(reply.value("message", std::string("PNG export failed")),
                                          target_utf8);
                    }
                    return json{{"path", absolute_utf8(platform::path_from_utf8(target_utf8))},
                                {"width", reply.value("width", 0)},
                                {"height", reply.value("height", 0)}};
                });
            return json{{"jobId", job_id}};
        });

    // -------------------------------------------------------------------------
    // Feature 026: Empty OCR Project, Folder/ZIP Source Scan, Batch Insert &
    // Companion FBD / PDF Metadata Description Application
    // (`ocrProject.{createEmpty,inspectImportSource,insertBatch,applyDescriptionSource}`)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.createEmpty", [&services](const json&, rpc::RpcContext& ctx) {
        const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);
        const int jpeg_quality = services.conversion_policy().jpeg_quality;
        const fs::path fonts_dir = services.resources_dir / "fonts";
        const std::string owner_client = ctx.client_id;

        const std::string job_id = ctx.jobs.start([&services, ocr_opts, jpeg_quality, fonts_dir,
                                                   owner_client](rpc::JobControl& control) -> json {
            control.check_cancelled();
            services.ocr_projects.cleanup_stale_scratch(services.dirs.state);
            const std::string session_id = services.ocr_projects.next_session_id();
            const fs::path scratch_dir = services.dirs.state / "ocr-editor" / session_id;
            std::error_code ec;
            fs::create_directories(scratch_dir / "pages", ec);
            auto remove_scratch = [&] {
                std::error_code rm_ec;
                fs::remove_all(scratch_dir, rm_ec);
            };

            auto worker = std::make_unique<ocr_project::OcrInteractiveWorker>(
                fs::path{}, scratch_dir, fonts_dir, ocr_opts, jpeg_quality);
            const auto started = worker->start();
            if (!started.opened) {
                remove_scratch();
                throw worker_failed(started.error.empty() ? "failed to start OCR page worker"
                                                          : started.error);
            }
            if (control.cancelled()) {
                worker->stop();
                remove_scratch();
                control.check_cancelled();
            }

            ocr_project::OcrProjectDocument project;
            project.schema_version = ocr_project::kProjectSchemaVersion;
            project.source_file_name.clear();
            project.source_page_count = 0;

            auto [doc_id, synthetic_doc] = on_loop_thread(
                services,
                [&]() {
                    return create_synthetic_ocr_document_on_loop(services, "", std::nullopt, "",
                                                                 std::nullopt);
                },
                &control);
            project.description_xml = extract_description_xml(synthetic_doc);
            ocr_project::normalize_project(project);

            auto session = std::make_shared<ocr_project::OcrProjectSession>(
                session_id, doc_id, scratch_dir, std::nullopt, project, std::move(worker),
                owner_client);
            services.ocr_projects.add(session);

            return json{{"sessionId", session_id},
                        {"docId", doc_id},
                        {"document", model::to_json(synthetic_doc)},
                        {"project", ocr_project::to_json(project)}};
        });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.inspectImportSource", [](const json& params,
                                                           rpc::RpcContext& ctx) {
        const std::string kind = rpc::params::string(params, "kind");
        const auto path_opt = rpc::params::opt_string(params, "path");
        const bool include_subfolders = rpc::params::boolean_or(params, "includeSubfolders", false);
        const auto paths = rpc::params::string_array_or(params, "paths");
        std::map<std::string, std::string> pdf_passwords;
        if (params.contains("pdfPasswords") && params["pdfPasswords"].is_object()) {
            for (const auto& [k, v] : params["pdfPasswords"].items()) {
                if (v.is_string()) {
                    pdf_passwords[k] = v.get<std::string>();
                }
            }
        }

        const std::string job_id = ctx.jobs.start([kind, path_opt, include_subfolders, paths,
                                                   pdf_passwords](
                                                      rpc::JobControl& control) -> json {
            control.check_cancelled();
            auto is_cancelled = [&control]() { return control.cancelled(); };
            ocr_project::OcrImportScanResult scanned;
            try {
                if (kind == "folder") {
                    if (!path_opt || path_opt->empty()) {
                        throw rpc::invalid_params("path is required for folder scan");
                    }
                    scanned = ocr_project::scan_ocr_import_folder(
                        platform::path_from_utf8(*path_opt), include_subfolders, is_cancelled);
                } else if (kind == "zip") {
                    if (!path_opt || path_opt->empty()) {
                        throw rpc::invalid_params("path is required for zip scan");
                    }
                    scanned = ocr_project::scan_ocr_import_zip(platform::path_from_utf8(*path_opt),
                                                               is_cancelled);
                } else if (kind == "files") {
                    if (paths.empty()) {
                        throw rpc::invalid_params("paths must be non-empty for files scan");
                    }
                    std::vector<fs::path> file_paths;
                    file_paths.reserve(paths.size());
                    for (const auto& p : paths) {
                        file_paths.push_back(platform::path_from_utf8(p));
                    }
                    scanned =
                        ocr_project::scan_ocr_import_files(file_paths, pdf_passwords, is_cancelled);
                } else {
                    throw rpc::invalid_params("unsupported import source kind: " + kind);
                }
            } catch (const ocr_project::OcrImportScanError& err) {
                if (err.reason == "cancelled") {
                    throw rpc::RpcError(rpc::codes::kCancelled, err.what());
                }
                json data{{"detail", err.what()}, {"reason", err.reason}};
                if (path_opt && !path_opt->empty()) {
                    data["path"] = *path_opt;
                }
                throw rpc::RpcError(rpc::codes::kOcrProjectInvalid, err.what(), std::move(data));
            }

            json items_json = json::array();
            for (const auto& item : scanned.items) {
                json obj{
                    {"id", item.id},
                    {"kind", item.kind},
                    {"sourceKind", item.source_kind},
                    {"path", item.path},
                    {"entry", item.source_kind == "zipEntry" ? json(item.entry) : json(nullptr)},
                    {"name", item.name},
                    {"relativePath", item.relative_path},
                    {"extension", item.extension},
                    {"mtimeMs", item.mtime_ms.has_value() ? json(*item.mtime_ms) : json(nullptr)},
                    {"sizeBytes", item.size_bytes},
                    {"pageCount",
                     item.page_count.has_value() ? json(*item.page_count) : json(nullptr)},
                    {"pdfMetadata", item.pdf_metadata.has_value()
                                        ? json{{"title", item.pdf_metadata->title},
                                               {"author", item.pdf_metadata->author},
                                               {"subject", item.pdf_metadata->subject},
                                               {"keywords", item.pdf_metadata->keywords},
                                               {"lang", item.pdf_metadata->lang}}
                                        : json(nullptr)},
                    {"needsPassword", item.needs_password},
                    {"wrongPassword", item.wrong_password},
                    {"ownerPassword", item.owner_password},
                };
                items_json.push_back(std::move(obj));
            }

            json fbd_json = nullptr;
            if (scanned.companion_fbd.has_value()) {
                fbd_json = json{
                    {"kind", scanned.companion_fbd->kind},
                    {"path", scanned.companion_fbd->path},
                    {"entry", scanned.companion_fbd->kind == "zipEntry"
                                  ? json(scanned.companion_fbd->entry)
                                  : json(nullptr)},
                    {"name", scanned.companion_fbd->name},
                };
            }

            return json{
                {"sourceKind", scanned.source_kind},
                {"sourcePath", scanned.source_path},
                {"sourceLabel", scanned.source_label},
                {"suggestedProjectName", scanned.suggested_project_name},
                {"items", std::move(items_json)},
                {"skippedCount", scanned.skipped_count},
                {"gifRejectedName", scanned.gif_rejected_name.has_value()
                                        ? json(*scanned.gif_rejected_name)
                                        : json(nullptr)},
                {"companionFbd", std::move(fbd_json)},
            };
        });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.insertBatch", [&services](const json& params,
                                                            rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        if (!params.contains("items") || !params["items"].is_array() || params["items"].empty()) {
            throw rpc::invalid_params("items must be a non-empty array");
        }
        struct BatchItem {
            std::string kind;
            std::string path;
            std::optional<std::string> entry;
            std::string display_name;
            std::optional<std::string> password;
        };
        std::vector<BatchItem> items;
        items.reserve(params["items"].size());
        for (const auto& raw : params["items"]) {
            if (!raw.is_object()) {
                throw rpc::invalid_params("each item must be an object");
            }
            BatchItem it;
            it.kind = raw.value("kind", std::string{});
            it.path = raw.value("path", std::string{});
            if (it.kind != "file" && it.kind != "zipEntry") {
                throw rpc::invalid_params("item.kind must be 'file' or 'zipEntry'");
            }
            if (it.path.empty()) {
                throw rpc::invalid_params("item.path is required");
            }
            if (raw.contains("entry") && raw["entry"].is_string()) {
                it.entry = raw["entry"].get<std::string>();
            }
            if (it.kind == "zipEntry" && (!it.entry.has_value() || it.entry->empty())) {
                throw rpc::invalid_params("item.entry is required for zipEntry items");
            }
            it.display_name = raw.value(
                "displayName",
                it.entry.has_value()
                    ? *it.entry
                    : platform::utf8_from_path(platform::path_from_utf8(it.path).filename()));
            if (raw.contains("password") && raw["password"].is_string() &&
                !raw["password"].get<std::string>().empty()) {
                it.password = raw["password"].get<std::string>();
            }
            items.push_back(std::move(it));
        }

        const int insert_index = params.value("insertIndex", 0);
        const auto suggested_source_name = rpc::params::opt_string(params, "suggestedSourceName");
        const int import_dpi = resolve_ocr_import_dpi(services);
        const int default_image_dpi = import_dpi > 0 ? import_dpi : 300;
        const fs::path fonts_dir = services.resources_dir / "fonts";

        const std::string job_id = ctx.jobs.start([session, items = std::move(items), insert_index,
                                                   suggested_source_name, import_dpi,
                                                   default_image_dpi,
                                                   fonts_dir](rpc::JobControl& control) -> json {
            constexpr std::uint64_t kMaxSingleZipEntryBytes = 256ull * 1024 * 1024;  // 256 MiB
            constexpr std::uint64_t kMaxBatchZipExtractBytes = 2ull * 1024 * 1024 * 1024;  // 2 GiB
            constexpr std::uint64_t kMaxZipCompressionRatio = 100;

            std::vector<ocr_project::OcrLogicalPage> added;
            std::vector<fs::path> created_scratch_files;
            json skipped_errors = json::array();
            std::map<std::string, archive::Listing> zip_cache;
            std::uint64_t total_zip_bytes = 0;

            auto rollback_created = [&]() {
                for (const auto& f : created_scratch_files) {
                    std::error_code rm_ec;
                    fs::remove(f, rm_ec);
                }
                created_scratch_files.clear();
            };

            auto track_page_files = [&](const ocr_project::OcrLogicalPage& lp) {
                if (!lp.image_entry.empty()) {
                    created_scratch_files.push_back(session->scratch_dir() /
                                                    platform::path_from_utf8(lp.image_entry));
                }
                if (!lp.text_entry.empty()) {
                    created_scratch_files.push_back(session->scratch_dir() /
                                                    platform::path_from_utf8(lp.text_entry));
                }
            };

            const int total_items = static_cast<int>(items.size());
            int done_items = 0;
            control.progress("insertPages", 0, total_items);

            for (const auto& item : items) {
                if (control.cancelled()) {
                    rollback_created();
                    control.check_cancelled();
                }

                if (item.kind == "zipEntry") {
                    if (ocr_project::is_unsafe_import_zip_entry_path(*item.entry)) {
                        skipped_errors.push_back(
                            json{{"name", item.display_name},
                                 {"reason", "Unsafe archive entry path rejected"}});
                        ++done_items;
                        control.progress("insertPages", done_items, total_items);
                        continue;
                    }

                    const fs::path zip_path = platform::path_from_utf8(item.path);
                    auto cache_it = zip_cache.find(item.path);
                    if (cache_it == zip_cache.end()) {
                        try {
                            cache_it = zip_cache.emplace(item.path, archive::list(zip_path)).first;
                        } catch (const std::exception& e) {
                            skipped_errors.push_back(
                                json{{"name", item.display_name}, {"reason", e.what()}});
                            ++done_items;
                            control.progress("insertPages", done_items, total_items);
                            continue;
                        }
                    }

                    const auto& entries = cache_it->second.entries;
                    const auto found = std::find_if(
                        entries.begin(), entries.end(),
                        [&](const archive::Entry& e) { return e.name == *item.entry; });
                    if (found == entries.end() || found->directory || found->symlink) {
                        skipped_errors.push_back(
                            json{{"name", item.display_name},
                                 {"reason", "Archive entry is missing or not a regular file"}});
                        ++done_items;
                        control.progress("insertPages", done_items, total_items);
                        continue;
                    }

                    const std::uint64_t remaining_budget =
                        total_zip_bytes >= kMaxBatchZipExtractBytes
                            ? 0
                            : (kMaxBatchZipExtractBytes - total_zip_bytes);
                    const std::uint64_t entry_cap =
                        std::min<std::uint64_t>(kMaxSingleZipEntryBytes, remaining_budget);

                    const std::string tmp_rel =
                        "cache/zip_import_" + ocr_project::generate_page_uuid() + ".bin";
                    const fs::path tmp_path =
                        session->scratch_dir() / platform::path_from_utf8(tmp_rel);

                    std::uint64_t extracted_bytes = 0;
                    try {
                        extracted_bytes = archive::extract_entry_to_file(
                            zip_path, *found, tmp_path, entry_cap, kMaxZipCompressionRatio);
                    } catch (const std::exception& e) {
                        std::error_code rm_ec;
                        fs::remove(tmp_path, rm_ec);
                        skipped_errors.push_back(
                            json{{"name", item.display_name}, {"reason", e.what()}});
                        ++done_items;
                        control.progress("insertPages", done_items, total_items);
                        continue;
                    }
                    total_zip_bytes += extracted_bytes;

                    const json reply =
                        session->worker().request(json{{"op", "import-image"},
                                                       {"tempFile", tmp_rel},
                                                       {"defaultDpi", default_image_dpi}},
                                                  std::chrono::seconds(90));
                    {
                        std::error_code rm_ec;
                        fs::remove(tmp_path, rm_ec);
                    }
                    if (!reply.value("ok", false) || !reply.contains("pages") ||
                        !reply["pages"].is_array() || reply["pages"].empty()) {
                        skipped_errors.push_back(
                            json{{"name", item.display_name},
                                 {"reason",
                                  reply.value("message", std::string("failed to decode image"))}});
                        ++done_items;
                        control.progress("insertPages", done_items, total_items);
                        continue;
                    }
                    for (const auto& page_j : reply["pages"]) {
                        auto lp = page_from_worker_page_json(page_j);
                        track_page_files(lp);
                        added.push_back(std::move(lp));
                    }
                    ++done_items;
                    control.progress("insertPages", done_items, total_items);
                    continue;
                }

                // kind == "file"
                const fs::path src = platform::path_from_utf8(item.path);
                std::error_code ec;
                if (!fs::is_regular_file(src, ec)) {
                    skipped_errors.push_back(
                        json{{"name", item.display_name}, {"reason", "File not found"}});
                    ++done_items;
                    control.progress("insertPages", done_items, total_items);
                    continue;
                }

                if (file_looks_like_pdf(src)) {
                    const auto imported = ocr_project::import_pdf_to_ocr_pages(
                        src, session->scratch_dir(), fonts_dir, import_dpi, item.password,
                        [&control, done_items, total_items](int p_done, int p_total) {
                            if (total_items == 1 && p_total > 0) {
                                control.progress("insertPages", p_done, p_total);
                            } else {
                                control.progress("insertPages", done_items, total_items);
                            }
                        },
                        [&control]() { return control.cancelled(); });
                    for (const auto& lp : imported.pages) {
                        track_page_files(lp);
                    }
                    if (imported.cancelled || control.cancelled()) {
                        rollback_created();
                        control.check_cancelled();
                        throw rpc::RpcError(rpc::codes::kCancelled, "insert cancelled");
                    }
                    if (!imported.ok) {
                        // Remove any pages written before PDF failure.
                        for (const auto& lp : imported.pages) {
                            std::error_code rm_ec;
                            if (!lp.image_entry.empty()) {
                                fs::remove(session->scratch_dir() /
                                               platform::path_from_utf8(lp.image_entry),
                                           rm_ec);
                            }
                            if (!lp.text_entry.empty()) {
                                fs::remove(session->scratch_dir() /
                                               platform::path_from_utf8(lp.text_entry),
                                           rm_ec);
                            }
                        }
                        const std::string reason =
                            imported.needs_password
                                ? std::string("PDF requires a valid password")
                                : (imported.error.empty() ? std::string("failed to import PDF")
                                                          : imported.error);
                        skipped_errors.push_back(
                            json{{"name", item.display_name}, {"reason", reason}});
                        ++done_items;
                        control.progress("insertPages", done_items, total_items);
                        continue;
                    }
                    for (const auto& lp : imported.pages) {
                        added.push_back(lp);
                    }
                    ++done_items;
                    control.progress("insertPages", done_items, total_items);
                    continue;
                }

                const json reply =
                    session->worker().request(json{{"op", "import-image"},
                                                   {"sourcePath", item.path},
                                                   {"defaultDpi", default_image_dpi}},
                                              std::chrono::seconds(90));
                if (!reply.value("ok", false) || !reply.contains("pages") ||
                    !reply["pages"].is_array() || reply["pages"].empty()) {
                    skipped_errors.push_back(json{
                        {"name", item.display_name},
                        {"reason", reply.value("message", std::string("failed to decode image"))}});
                    ++done_items;
                    control.progress("insertPages", done_items, total_items);
                    continue;
                }
                for (const auto& page_j : reply["pages"]) {
                    auto lp = page_from_worker_page_json(page_j);
                    track_page_files(lp);
                    added.push_back(std::move(lp));
                }
                ++done_items;
                control.progress("insertPages", done_items, total_items);
            }

            if (control.cancelled()) {
                rollback_created();
                control.check_cancelled();
            }

            if (added.empty()) {
                return json{{"inserted", false},
                            {"insertedPages", json::array()},
                            {"project", nullptr},
                            {"skippedErrors", std::move(skipped_errors)}};
            }

            ocr_project::OcrProjectDocument project = session->project_snapshot();
            const bool was_empty = project.pages.empty();
            const std::size_t idx = static_cast<std::size_t>(
                std::clamp(insert_index, 0, static_cast<int>(project.pages.size())));
            project.pages.insert(project.pages.begin() + static_cast<std::ptrdiff_t>(idx),
                                 added.begin(), added.end());
            if (was_empty && project.source_file_name.empty() &&
                suggested_source_name.has_value() && !suggested_source_name->empty()) {
                project.source_file_name = *suggested_source_name;
            }
            ocr_project::normalize_project(project);
            session->update_project(project);

            json inserted_json = json::array();
            for (const auto& p : added) {
                inserted_json.push_back(ocr_project::to_json(p));
            }
            return json{{"inserted", true},
                        {"insertedPages", std::move(inserted_json)},
                        {"project", ocr_project::to_json(project)},
                        {"skippedErrors", std::move(skipped_errors)}};
        });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.applyDescriptionSource", [&services](const json& params,
                                                                       rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string mode = rpc::params::string(params, "mode");
        if (mode != "fbd" && mode != "pdfMetadata") {
            throw rpc::invalid_params("mode must be 'fbd' or 'pdfMetadata'");
        }

        std::string fbd_kind;
        std::string fbd_path;
        std::optional<std::string> fbd_entry;
        ocr_project::InteractivePdfMetadata pdf_meta;

        if (mode == "fbd") {
            const json& fbd = rpc::params::object_field(params, "fbd");
            fbd_kind = rpc::params::string(fbd, "kind");
            fbd_path = rpc::params::string(fbd, "path");
            if (fbd_kind != "file" && fbd_kind != "zipEntry") {
                throw rpc::invalid_params("fbd.kind must be 'file' or 'zipEntry'");
            }
            if (fbd_kind == "zipEntry") {
                fbd_entry = rpc::params::string(fbd, "entry");
            }
        } else {
            const json& meta = rpc::params::object_field(params, "pdfMetadata");
            pdf_meta.title = meta.value("title", std::string{});
            pdf_meta.author = meta.value("author", std::string{});
            pdf_meta.subject = meta.value("subject", std::string{});
            pdf_meta.keywords = meta.value("keywords", std::string{});
            pdf_meta.lang = meta.value("lang", std::string{});
        }

        const std::string job_id = ctx.jobs.start([&services, session, mode, fbd_kind, fbd_path,
                                                   fbd_entry,
                                                   pdf_meta](rpc::JobControl& control) -> json {
            control.check_cancelled();
            constexpr std::uint64_t kMaxFbdBytes = 64ull * 1024 * 1024;  // 64 MiB

            model::Description next_description;
            if (mode == "fbd") {
                fs::path read_path;
                fs::path temp_fbd;
                auto cleanup_temp = [&]() {
                    if (!temp_fbd.empty()) {
                        std::error_code rm_ec;
                        fs::remove(temp_fbd, rm_ec);
                    }
                };
                try {
                    if (fbd_kind == "zipEntry") {
                        if (ocr_project::is_unsafe_import_zip_entry_path(*fbd_entry)) {
                            return json{{"ok", false}, {"error", "Unsafe FBD archive entry path"}};
                        }
                        const fs::path zip_p = platform::path_from_utf8(fbd_path);
                        const archive::Listing listing = archive::list(zip_p);
                        const auto found = std::find_if(
                            listing.entries.begin(), listing.entries.end(),
                            [&](const archive::Entry& e) { return e.name == *fbd_entry; });
                        if (found == listing.entries.end() || found->directory || found->symlink) {
                            return json{{"ok", false}, {"error", "Companion FBD entry not found"}};
                        }
                        temp_fbd = session->scratch_dir() / "cache" /
                                   ("fbd_" + ocr_project::generate_page_uuid() + ".fbd");
                        archive::extract_entry_to_file(zip_p, *found, temp_fbd, kMaxFbdBytes, 100);
                        read_path = temp_fbd;
                    } else {
                        read_path = platform::path_from_utf8(fbd_path);
                    }

                    BinaryStore tmp_bin;
                    model::NodeIdAllocator tmp_ids;
                    fb2::ReadOptions ropts;
                    ropts.compute_schema_hint = false;
                    auto rr = fb2::read_file(read_path, tmp_bin, tmp_ids, ropts);
                    next_description = std::move(rr.document.description);
                    cleanup_temp();
                } catch (const std::exception& e) {
                    cleanup_temp();
                    return json{{"ok", false}, {"error", e.what()}};
                }
            } else {
                model::Document shell;
                model::Person doc_author;
                shell.description.documentInfo.authors.push_back(std::move(doc_author));
                const std::string ui_lang =
                    services.settings.get_string("view.uiLanguage", "system");
                model::fill_in_document_details(shell, model::details_context_now(true, ui_lang));
                if (!trim_copy(pdf_meta.title).empty()) {
                    shell.description.titleInfo.bookTitle = trim_copy(pdf_meta.title);
                }
                if (!trim_copy(pdf_meta.author).empty()) {
                    shell.description.titleInfo.authors.push_back(
                        parse_author_name(pdf_meta.author));
                }
                if (!trim_copy(pdf_meta.keywords).empty()) {
                    shell.description.titleInfo.keywords = trim_copy(pdf_meta.keywords);
                }
                if (!trim_copy(pdf_meta.lang).empty()) {
                    shell.description.titleInfo.lang = lower_ascii(trim_copy(pdf_meta.lang));
                }
                next_description = std::move(shell.description);
            }

            // Cover belongs exclusively to OcrProjectDocument::cover in Manual OCR mode.
            next_description.titleInfo.coverpage.clear();
            if (next_description.srcTitleInfo.has_value()) {
                next_description.srcTitleInfo->coverpage.clear();
            }

            auto updated_doc = on_loop_thread(
                services,
                [&services, doc_id = session->doc_id(),
                 desc = std::move(next_description)]() mutable -> std::optional<model::Document> {
                    auto* ds = services.documents.find(doc_id);
                    if (ds == nullptr || !ds->snapshot.has_value()) {
                        return std::nullopt;
                    }
                    ds->snapshot->description = std::move(desc);
                    ds->snapshot->binaries.clear();
                    return *ds->snapshot;
                },
                &control);

            if (!updated_doc.has_value()) {
                return json{{"ok", false}, {"error", "OCR description session is not active"}};
            }

            ocr_project::OcrProjectDocument project = session->project_snapshot();
            project.description_xml = extract_description_xml(*updated_doc);
            session->update_project(project);

            return json{{"ok", true},
                        {"document", model::to_json(*updated_doc)},
                        {"project", ocr_project::to_json(project)}};
        });
        return json{{"jobId", job_id}};
    });

    // -------------------------------------------------------------------------
    // Feature 027: Custom Font Training, Multi-Iteration Lifecycle, Undo,
    // Export & Install (`ocrProject.{extractTrainingLines,cropTrainingLine,
    // forkTrainingLines,validateTraining,trainFont,stopTrainFont,
    // applyTrainedFont,discardTrainedFont,restoreFontModel,
    // exportTrainedFont,installTrainedFont}`)
    // -------------------------------------------------------------------------
    router.add_method("ocrProject.extractTrainingLines", [&services](const json& params,
                                                                     rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string font_id = rpc::params::string(params, "fontId");
        if (!is_safe_asset_id(font_id)) {
            throw rpc::invalid_params("invalid fontId");
        }
        const bool prefill_raw = rpc::params::boolean_or(params, "prefillRawOcr", true);
        const bool allow_draft = rpc::params::boolean_or(params, "allowDraft", false);
        const std::string fallback_prefill_lang =
            rpc::params::string_or(params, "prefillLanguage", "");
        struct TargetSpec {
            std::string page_id;
            std::string area_id;
        };
        std::vector<TargetSpec> targets;
        if (params.contains("targets") && params["targets"].is_array()) {
            for (const auto& item : params["targets"]) {
                if (item.is_object()) {
                    const std::string pid = item.value("pageId", std::string{});
                    const std::string aid = item.value("areaId", std::string{});
                    if (!pid.empty() && !aid.empty()) {
                        targets.push_back(TargetSpec{pid, aid});
                    }
                }
            }
        }
        if (targets.empty()) {
            throw rpc::invalid_params("targets must be a non-empty array");
        }

        const std::string job_id =
            ctx.jobs.start([session, font_id, prefill_raw, allow_draft, fallback_prefill_lang,
                            targets = std::move(targets)](rpc::JobControl& control) -> json {
                const auto snap = session->project_snapshot();
                const ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
                for (const auto& f : snap.trained_fonts) {
                    if (f.id == font_id) {
                        font_ptr = &f;
                        break;
                    }
                }
                if (font_ptr == nullptr && !allow_draft) {
                    throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                        "Project trained font not found: " + font_id,
                                        json{{"fontId", font_id}});
                }

                std::string prefill_lang;
                std::string prefill_font_path;
                if (prefill_raw) {
                    if (font_ptr != nullptr && font_ptr->has_model &&
                        !font_ptr->model_entry.empty()) {
                        const fs::path p = session->scratch_dir() /
                                           platform::path_from_utf8(font_ptr->model_entry);
                        std::error_code ec;
                        if (fs::is_regular_file(p, ec)) {
                            prefill_font_path = platform::utf8_from_path(p);
                        }
                    }
                    if (prefill_font_path.empty()) {
                        if (!fallback_prefill_lang.empty()) {
                            prefill_lang = fallback_prefill_lang;
                        } else if (font_ptr != nullptr) {
                            prefill_lang = font_ptr->base_language;
                        }
                    }
                }

                const std::string out_dir_rel = "fonts/" + font_id + "/lines";
                json out_lines = json::array();
                int target_seq = 0;
                for (const auto& t : targets) {
                    control.check_cancelled();
                    ++target_seq;
                    const auto page = session->find_page(t.page_id);
                    if (!page.has_value()) {
                        continue;
                    }
                    const ocr_project::OcrPageArea* area = nullptr;
                    for (const auto& a : page->areas) {
                        if (a.id == t.area_id) {
                            area = &a;
                            break;
                        }
                    }
                    if (area == nullptr || (area->type != "text" && area->type != "notes")) {
                        continue;
                    }
                    const std::string prefix = "ln_" +
                                               ocr_project::generate_page_uuid().substr(0, 8) +
                                               "_" + std::to_string(target_seq) + "_";
                    const json reply = session->worker().request(
                        json{{"op", "extract-training-lines"},
                             {"imageEntry", page->image_entry},
                             {"dpi", page->dpi},
                             {"transform", transform_req_json(page->transform)},
                             {"cleanup", cleanup_req_json(page->cleanup)},
                             {"rect",
                              {{"x", area->rect.x},
                               {"y", area->rect.y},
                               {"w", area->rect.w},
                               {"h", area->rect.h}}},
                             {"ignoredMasks", ignored_masks_for_page(*page)},
                             {"outDir", out_dir_rel},
                             {"lineIdPrefix", prefix},
                             {"prefillLanguage", prefill_lang},
                             {"prefillProjectFontPath", prefill_font_path}},
                        std::chrono::seconds(90));
                    if (!reply.value("ok", false)) {
                        throw worker_failed(
                            reply.value("message", std::string("line extraction failed")));
                    }
                    if (reply.contains("lines") && reply["lines"].is_array()) {
                        for (const auto& item : reply["lines"]) {
                            ocr_project::OcrTrainingSampleLine sample;
                            sample.id = item.value("id", std::string{});
                            sample.page_id = t.page_id;
                            sample.area_id = t.area_id;
                            sample.image_entry = item.value("imageFile", std::string{});
                            if (item.contains("rect") && item["rect"].is_object()) {
                                const auto& jr = item["rect"];
                                sample.rect.x = jr.value("x", 0.0);
                                sample.rect.y = jr.value("y", 0.0);
                                sample.rect.w = jr.value("w", 0.0);
                                sample.rect.h = jr.value("h", 0.0);
                            }
                            sample.raw_ocr_text = item.value("rawOcrText", std::string{});
                            sample.text = sample.raw_ocr_text;
                            sample.status = "pending";
                            sample.manual_crop = false;
                            out_lines.push_back(ocr_project::to_json(sample));
                        }
                    }
                    control.progress("extractLines", target_seq, static_cast<int>(targets.size()));
                }
                return json{{"lines", std::move(out_lines)}};
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.cropTrainingLine", [&services](const json& params,
                                                                 rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string font_id = rpc::params::string(params, "fontId");
        const std::string raw_line_id = rpc::params::string_or(params, "lineId", "");
        const std::string line_id = raw_line_id.empty()
                                        ? ("ln_" + ocr_project::generate_page_uuid().substr(0, 12))
                                        : raw_line_id;
        if (!is_safe_asset_id(font_id) || !is_safe_asset_id(line_id)) {
            throw rpc::invalid_params("invalid fontId or lineId");
        }
        const std::string page_id = rpc::params::string(params, "pageId");
        const json& jrect = rpc::params::object_field(params, "rect");
        ocr_project::NormalizedRect rect;
        rect.x = std::clamp(jrect.value("x", 0.0), 0.0, 0.995);
        rect.y = std::clamp(jrect.value("y", 0.0), 0.0, 0.995);
        rect.w = std::clamp(jrect.value("w", 0.0), 0.005, 1.0 - rect.x);
        rect.h = std::clamp(jrect.value("h", 0.0), 0.005, 1.0 - rect.y);
        const bool prefill_raw = rpc::params::boolean_or(params, "prefillRawOcr", false);
        const bool allow_draft = rpc::params::boolean_or(params, "allowDraft", false);
        const std::string fallback_prefill_lang =
            rpc::params::string_or(params, "prefillLanguage", "");

        const std::string job_id = ctx.jobs.start([session, font_id, line_id, page_id, rect,
                                                   prefill_raw, allow_draft, fallback_prefill_lang](
                                                      rpc::JobControl& control) -> json {
            control.check_cancelled();
            const auto snap = session->project_snapshot();
            const ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
            for (const auto& f : snap.trained_fonts) {
                if (f.id == font_id) {
                    font_ptr = &f;
                    break;
                }
            }
            if (font_ptr == nullptr && !allow_draft) {
                throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                    "Project trained font not found: " + font_id,
                                    json{{"fontId", font_id}});
            }
            const auto page = session->find_page(page_id);
            if (!page.has_value()) {
                throw project_invalid("unknown pageId: " + page_id);
            }
            std::string prefill_lang;
            std::string prefill_font_path;
            if (prefill_raw) {
                if (font_ptr != nullptr && font_ptr->has_model && !font_ptr->model_entry.empty()) {
                    const fs::path p =
                        session->scratch_dir() / platform::path_from_utf8(font_ptr->model_entry);
                    std::error_code ec;
                    if (fs::is_regular_file(p, ec)) {
                        prefill_font_path = platform::utf8_from_path(p);
                    }
                }
                if (prefill_font_path.empty()) {
                    if (!fallback_prefill_lang.empty()) {
                        prefill_lang = fallback_prefill_lang;
                    } else if (font_ptr != nullptr) {
                        prefill_lang = font_ptr->base_language;
                    }
                }
            }
            const std::string out_file_rel = "fonts/" + font_id + "/lines/" + line_id + ".png";
            const json reply = session->worker().request(
                json{{"op", "crop-training-line"},
                     {"imageEntry", page->image_entry},
                     {"dpi", page->dpi},
                     {"transform", transform_req_json(page->transform)},
                     {"cleanup", cleanup_req_json(page->cleanup)},
                     {"rect", {{"x", rect.x}, {"y", rect.y}, {"w", rect.w}, {"h", rect.h}}},
                     {"ignoredMasks", ignored_masks_for_page(*page)},
                     {"outFile", out_file_rel},
                     {"lineId", line_id},
                     {"prefillLanguage", prefill_lang},
                     {"prefillProjectFontPath", prefill_font_path}},
                std::chrono::seconds(60));
            if (!reply.value("ok", false)) {
                throw worker_failed(reply.value("message", std::string("manual line crop failed")));
            }
            ocr_project::OcrTrainingSampleLine sample;
            sample.id = line_id;
            sample.page_id = page_id;
            sample.image_entry = reply.value("imageFile", out_file_rel);
            sample.rect = rect;
            sample.raw_ocr_text = reply.value("rawOcrText", std::string{});
            sample.text = sample.raw_ocr_text;
            sample.status = "pending";
            sample.manual_crop = true;
            return json{{"line", ocr_project::to_json(sample)}};
        });
        return json{{"jobId", job_id}};
    });

    router.add_method(
        "ocrProject.forkTrainingLines", [&services](const json& params, rpc::RpcContext&) {
            auto session = require_session(services, params);
            const std::string src_font_id = rpc::params::string(params, "sourceFontId");
            const std::string dst_font_id = rpc::params::string(params, "targetFontId");
            if (!is_safe_asset_id(src_font_id) || !is_safe_asset_id(dst_font_id)) {
                throw rpc::invalid_params("invalid sourceFontId or targetFontId");
            }
            const auto snap = session->project_snapshot();
            const ocr_project::OcrProjectTrainedFont* src_font = nullptr;
            for (const auto& f : snap.trained_fonts) {
                if (f.id == src_font_id) {
                    src_font = &f;
                    break;
                }
            }
            if (src_font == nullptr) {
                throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                    "Source project trained font not found: " + src_font_id,
                                    json{{"fontId", src_font_id}});
            }

            const fs::path dst_lines_dir =
                session->scratch_dir() / "fonts" / platform::path_from_utf8(dst_font_id) / "lines";
            std::error_code ec;
            fs::create_directories(dst_lines_dir, ec);

            json cloned = json::array();
            int idx = 0;
            for (const auto& sample : src_font->samples) {
                ++idx;
                ocr_project::OcrTrainingSampleLine copy = sample;
                copy.id = "ln_" + ocr_project::generate_page_uuid().substr(0, 8) + "_" +
                          std::to_string(idx);
                copy.image_entry = "fonts/" + dst_font_id + "/lines/" + copy.id + ".png";
                if (!sample.image_entry.empty()) {
                    const fs::path src_png =
                        session->scratch_dir() / platform::path_from_utf8(sample.image_entry);
                    const fs::path dst_png =
                        session->scratch_dir() / platform::path_from_utf8(copy.image_entry);
                    if (fs::is_regular_file(src_png, ec)) {
                        fs::copy_file(src_png, dst_png, fs::copy_options::overwrite_existing, ec);
                    }
                }
                cloned.push_back(ocr_project::to_json(copy));
            }
            return json{{"lines", std::move(cloned)}};
        });

    router.add_method(
        "ocrProject.validateTraining", [&services](const json& params, rpc::RpcContext& ctx) {
            auto session = require_session(services, params);
            const std::string font_id = rpc::params::string(params, "fontId");
            if (!is_safe_asset_id(font_id)) {
                throw rpc::invalid_params("invalid fontId");
            }
            const std::string start_from = rpc::params::string_or(params, "startFrom", "base");
            const bool allow_draft = rpc::params::boolean_or(params, "allowDraft", false);
            const std::string base_language_override =
                trim_copy(rpc::params::string_or(params, "baseLanguage", ""));
            auto override_samples = parse_override_training_samples(params);
            services.refresh_layers();
            const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);
            const std::string custom_folder = services.settings.get_string("ocr.folder");
            const ocr::CatalogReport catalog = ocr::build_catalog(services.layers, custom_folder);

            const std::string job_id =
                ctx.jobs.start([session, font_id, start_from, allow_draft, base_language_override,
                                override_samples = std::move(override_samples), catalog,
                                enabled = ocr_opts.languages](rpc::JobControl& control) -> json {
                    control.check_cancelled();
                    const auto snap = session->project_snapshot();
                    const ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
                    for (const auto& f : snap.trained_fonts) {
                        if (f.id == font_id) {
                            font_ptr = &f;
                            break;
                        }
                    }
                    ocr_project::OcrProjectTrainedFont working_font;
                    if (font_ptr != nullptr) {
                        working_font = *font_ptr;
                        if (!base_language_override.empty() && !working_font.has_model) {
                            working_font.base_language = base_language_override;
                        }
                    } else if (allow_draft) {
                        if (base_language_override.empty()) {
                            throw rpc::invalid_params(
                                "baseLanguage is required when allowDraft is true");
                        }
                        working_font.id = font_id;
                        working_font.base_language = base_language_override;
                        working_font.has_model = false;
                    } else {
                        throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                            "Project trained font not found: " + font_id,
                                            json{{"fontId", font_id}});
                    }
                    if (override_samples.has_value()) {
                        working_font.samples = *override_samples;
                    }
                    const auto val = ocr_project::validate_font_training(
                        working_font, session->scratch_dir(), start_from, catalog, enabled);
                    json unsupported_lines = json::array();
                    for (const auto& ul : val.unsupported_lines) {
                        unsupported_lines.push_back(json{{"id", ul.id}, {"chars", ul.chars}});
                    }
                    return json{{"ok", val.ok},
                                {"baseStatus", val.base_status},
                                {"baseLanguage", val.base_language},
                                {"confirmedCount", val.confirmed_count},
                                {"usableConfirmedCount", val.usable_confirmed_count},
                                {"skippedConfirmedCount", val.skipped_confirmed_count},
                                {"trainCount", val.train_count},
                                {"evalCount", val.eval_count},
                                {"unsupportedChars", val.unsupported_chars},
                                {"unsupportedLines", std::move(unsupported_lines)}};
                });
            return json{{"jobId", job_id}};
        });

    router.add_method("ocrProject.trainFont", [&services](const json& params,
                                                          rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string font_id = rpc::params::string(params, "fontId");
        const std::string start_from = rpc::params::string_or(params, "startFrom", "base");
        const std::string preset = rpc::params::string_or(params, "preset", "standard");
        const bool allow_small_dataset =
            rpc::params::boolean_or(params, "allowSmallDataset", false);
        auto override_samples = parse_override_training_samples(params);
        int max_steps_override = 0;
#ifdef MFBE_TEST_HOOKS
        if (services.test_hooks && params.contains("maxSteps") && params["maxSteps"].is_number()) {
            max_steps_override = std::clamp(params["maxSteps"].get<int>(), 1, 5000);
        }
#endif
        services.refresh_layers();
        const pdf_import::ReaderOcrOptions ocr_opts = build_ocr_reader_options(services);
        const std::string custom_folder = services.settings.get_string("ocr.folder");
        const ocr::CatalogReport catalog = ocr::build_catalog(services.layers, custom_folder);

        const std::string job_id = ctx.jobs.start([&services, session, font_id, start_from, preset,
                                                   allow_small_dataset,
                                                   override_samples = std::move(override_samples),
                                                   max_steps_override, catalog,
                                                   enabled = ocr_opts.languages](
                                                      rpc::JobControl& control) -> json {
            control.check_cancelled();
            const auto snap = session->project_snapshot();
            const ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
            for (const auto& f : snap.trained_fonts) {
                if (f.id == font_id) {
                    font_ptr = &f;
                    break;
                }
            }
            if (font_ptr == nullptr) {
                throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                    "Project trained font not found: " + font_id,
                                    json{{"fontId", font_id}});
            }

            ocr_project::OcrProjectTrainedFont working_font = *font_ptr;
            if (override_samples.has_value()) {
                working_font.samples = *override_samples;
            }

            const auto val = ocr_project::validate_font_training(
                working_font, session->scratch_dir(), start_from, catalog, enabled);
            if (val.base_status == "notTrainable") {
                throw rpc::RpcError(rpc::codes::kOcrPackNotTrainable,
                                    "Base language pack is compact fast-only and cannot be trained",
                                    json{{"code", val.base_language}});
            }
            if (val.base_status != "trainable" || val.start_model_path.empty()) {
                throw rpc::RpcError(
                    rpc::codes::kOcrTrainingInvalid,
                    val.error.empty() ? "Base language pack is not available" : val.error,
                    json{{"baseStatus", val.base_status}, {"baseLanguage", val.base_language}});
            }
            const int min_lines = allow_small_dataset ? ocr_project::kMinAreaConfirmedTrainingLines
                                                      : ocr_project::kMinConfirmedTrainingLines;
            if (val.confirmed_count < min_lines) {
                throw rpc::RpcError(
                    rpc::codes::kOcrTrainingInvalid,
                    "At least " + std::to_string(min_lines) +
                        " confirmed training line(s) are required",
                    json{{"confirmedCount", val.confirmed_count}, {"minimum", min_lines}});
            }
            if (val.usable_confirmed_count == 0) {
                throw rpc::RpcError(
                    rpc::codes::kOcrTrainingInvalid,
                    "None of the confirmed training lines can be trained on this base pack "
                    "because every line contains characters missing from its character set",
                    json{{"code", "noUsableSamples"},
                         {"confirmedCount", val.confirmed_count},
                         {"usableConfirmedCount", 0},
                         {"skippedConfirmedCount", val.skipped_confirmed_count},
                         {"minimum", min_lines}});
            }
            if (val.usable_confirmed_count < min_lines) {
                throw rpc::RpcError(
                    rpc::codes::kOcrTrainingInvalid,
                    "At least " + std::to_string(min_lines) +
                        " usable confirmed training line(s) are required after skipping lines "
                        "with unsupported characters",
                    json{{"code", "trainingInvalid"},
                         {"confirmedCount", val.confirmed_count},
                         {"usableConfirmedCount", val.usable_confirmed_count},
                         {"skippedConfirmedCount", val.skipped_confirmed_count},
                         {"minimum", min_lines}});
            }

            ocr_project::FontTrainingRunRequest req;
            req.job_id = control.id();
            req.candidate_id = "cand_" + ocr_project::generate_page_uuid().substr(0, 12);
            req.start_from =
                (start_from == "previous" && working_font.has_model) ? "previous" : "base";
            req.preset = preset;
            req.allow_small_dataset = allow_small_dataset;
            req.max_steps_override = max_steps_override;
            req.start_model_path = val.start_model_path;
            req.font = std::move(working_font);
            // Drop confirmed lines with unsupported base-pack characters before splitting
            // train/eval so a usable line cannot be stranded alone in eval while train empties.
            if (!val.unsupported_lines.empty()) {
                std::unordered_set<std::string> unsupported_ids;
                unsupported_ids.reserve(val.unsupported_lines.size());
                for (const auto& entry : val.unsupported_lines) {
                    unsupported_ids.insert(entry.id);
                }
                req.font.samples.erase(
                    std::remove_if(req.font.samples.begin(), req.font.samples.end(),
                                   [&unsupported_ids](const ocr_project::OcrTrainingSampleLine& s) {
                                       return unsupported_ids.count(s.id) > 0;
                                   }),
                    req.font.samples.end());
            }
            req.scratch_dir = session->scratch_dir();

            const auto run_res = ocr_project::run_font_training_job(
                *session, req,
                [&services, job_id_str = control.id()](const json& progress_payload) {
                    json payload = progress_payload;
                    payload["jobId"] = job_id_str;
                    services.notifier.notify("job.progress", std::move(payload));
                },
                [&control]() { return control.cancelled(); });

            if (run_res.cancelled) {
                throw rpc::RpcError(rpc::codes::kCancelled, "Font training cancelled");
            }
            if (!run_res.ok) {
                const int err_code = run_res.error_code == "notTrainable"
                                         ? rpc::codes::kOcrPackNotTrainable
                                         : (run_res.error_code == "trainingInvalid"
                                                ? rpc::codes::kOcrTrainingInvalid
                                                : rpc::codes::kOcrTrainingFailed);
                throw rpc::RpcError(err_code, run_res.error_message,
                                    json{{"code", run_res.error_code}});
            }

            ocr_project::OcrTrainingIterationRecord rec;
            rec.iteration = font_ptr->iteration + 1;
            rec.timestamp = iso_utc_now();
            rec.started_from = req.start_from;
            rec.preset = req.preset;
            rec.steps_run = run_res.steps_run;
            rec.train_lines = run_res.train_lines;
            rec.eval_lines = run_res.eval_lines;
            rec.baseline_cer = run_res.baseline_cer;
            rec.trained_cer = run_res.trained_cer;

            session->put_training_candidate(ocr_project::OcrProjectSession::TrainingCandidate{
                run_res.candidate_id, font_id, run_res.output_traineddata, rec,
                run_res.style_calibration});

            json eval_json = json::array();
            for (const auto& es : run_res.eval_samples) {
                eval_json.push_back(json{{"id", es.id},
                                         {"truth", es.truth},
                                         {"before", es.before},
                                         {"after", es.after}});
            }
            json out_res{
                {"candidateId", run_res.candidate_id},   {"fontId", font_id},
                {"stoppedEarly", run_res.stopped_early}, {"stepsRun", run_res.steps_run},
                {"trainLines", run_res.train_lines},     {"evalLines", run_res.eval_lines},
                {"baselineCer", run_res.baseline_cer},   {"trainedCer", run_res.trained_cer},
                {"degraded", run_res.degraded},          {"evalSamples", std::move(eval_json)}};
            if (run_res.style_calibration.has_value()) {
                out_res["styleCalibration"] = ocr_project::to_json(*run_res.style_calibration);
            }
            return out_res;
        });
        return json{{"jobId", job_id}};
    });

    router.add_method("ocrProject.stopTrainFont",
                      [&services](const json& params, rpc::RpcContext&) {
                          auto session = require_session(services, params);
                          const std::string job_id = rpc::params::string(params, "jobId");
                          const bool accepted = session->request_stop_training_best(job_id);
                          return json{{"accepted", accepted}};
                      });

    router.add_method("ocrProject.applyTrainedFont", [&services](const json& params,
                                                                 rpc::RpcContext&) {
        auto session = require_session(services, params);
        const std::string font_id = rpc::params::string(params, "fontId");
        const std::string candidate_id = rpc::params::string(params, "candidateId");
        const bool set_as_default = rpc::params::boolean_or(params, "setAsDefault", false);
        if (!is_safe_asset_id(font_id)) {
            throw rpc::invalid_params("invalid fontId");
        }

        auto cand = session->take_training_candidate(candidate_id);
        if (!cand.has_value() || cand->font_id != font_id) {
            throw rpc::RpcError(rpc::codes::kOcrTrainingInvalid,
                                "Training candidate not found or already applied",
                                json{{"candidateId", candidate_id}, {"fontId", font_id}});
        }
        std::error_code ec;
        if (!fs::is_regular_file(cand->model_path, ec)) {
            throw rpc::RpcError(rpc::codes::kOcrTrainingInvalid,
                                "Candidate model file is missing from session scratch",
                                json{{"candidateId", candidate_id}});
        }

        ocr_project::OcrProjectDocument project = session->project_snapshot();
        ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
        for (auto& f : project.trained_fonts) {
            if (f.id == font_id) {
                font_ptr = &f;
                break;
            }
        }
        if (font_ptr == nullptr) {
            fs::remove(cand->model_path, ec);
            throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                "Project trained font not found: " + font_id,
                                json{{"fontId", font_id}});
        }

        const std::string model_entry = "fonts/" + font_id + ".traineddata";
        const fs::path active_model =
            session->scratch_dir() / platform::path_from_utf8(model_entry);
        const fs::path undo_dir = session->scratch_dir() / "undo";
        fs::create_directories(active_model.parent_path(), ec);
        fs::create_directories(undo_dir, ec);

        std::string prev_rev_token = "__none__";
        if (fs::is_regular_file(active_model, ec)) {
            const fs::path prev_backup =
                undo_dir / (font_id + "_prev_" + ocr_project::generate_page_uuid().substr(0, 8) +
                            ".traineddata");
            fs::copy_file(active_model, prev_backup, fs::copy_options::overwrite_existing, ec);
            if (!ec) {
                prev_rev_token = session->record_font_undo_backup(font_id, prev_backup);
            }
        }

        const fs::path cur_backup =
            undo_dir /
            (font_id + "_cur_" + ocr_project::generate_page_uuid().substr(0, 8) + ".traineddata");
        fs::copy_file(cand->model_path, cur_backup, fs::copy_options::overwrite_existing, ec);
        const std::string cur_rev_token =
            ec ? std::string{} : session->record_font_undo_backup(font_id, cur_backup);

        fs::copy_file(cand->model_path, active_model, fs::copy_options::overwrite_existing, ec);
        if (ec) {
            throw rpc::RpcError(
                rpc::codes::kOcrTrainingFailed,
                "Failed installing trained font into project scratch: " + ec.message());
        }
        fs::remove(cand->model_path, ec);

        font_ptr->model_entry = model_entry;
        font_ptr->has_model = true;
        font_ptr->iteration = cand->record.iteration;
        font_ptr->baseline_cer = cand->record.baseline_cer;
        font_ptr->trained_cer = cand->record.trained_cer;
        if (cand->style_calibration.has_value()) {
            font_ptr->style_calibration = cand->style_calibration;
        }
        font_ptr->history.push_back(cand->record);
        if (set_as_default) {
            // Update per-base-language default trained fonts so setting a Russian default font
            // keeps any English/other-language default font and leaves Auto's other enabled
            // languages intact (only replacing the matching base language).
            std::vector<std::string> next_defaults;
            bool replaced_default = false;
            for (const std::string& existing_id : project.default_trained_font_ids) {
                if (existing_id == font_id) {
                    if (!replaced_default) {
                        next_defaults.push_back(font_id);
                        replaced_default = true;
                    }
                    continue;
                }
                bool same_base = false;
                if (!font_ptr->base_language.empty()) {
                    for (const auto& f : project.trained_fonts) {
                        if (f.id == existing_id && f.base_language == font_ptr->base_language) {
                            same_base = true;
                            break;
                        }
                    }
                }
                if (same_base) {
                    if (!replaced_default) {
                        next_defaults.push_back(font_id);
                        replaced_default = true;
                    }
                } else {
                    next_defaults.push_back(existing_id);
                }
            }
            if (!replaced_default) {
                next_defaults.push_back(font_id);
            }
            project.default_trained_font_ids = std::move(next_defaults);
            project.default_trained_font_id = font_id;

            const std::string target_tok = "project:" + font_id;
            if (!project.default_language.empty() && project.default_language != "auto") {
                // Upgrade matching base-language or same-base trained-font token inside an
                // explicit project defaultLanguage so secondary packs are always preserved.
                std::vector<std::string> next_tokens;
                bool placed = false;
                const std::string_view def_sv(project.default_language);
                std::size_t pos = 0;
                while (pos <= def_sv.size() && next_tokens.size() < 4) {
                    const std::size_t plus = def_sv.find('+', pos);
                    const std::string_view part = plus == std::string_view::npos
                                                      ? def_sv.substr(pos)
                                                      : def_sv.substr(pos, plus - pos);
                    if (!part.empty() && part != "auto") {
                        std::string tok(part);
                        bool same_base = (tok == target_tok) || (!font_ptr->base_language.empty() &&
                                                                 tok == font_ptr->base_language);
                        if (!same_base && tok.rfind("project:", 0) == 0 &&
                            !font_ptr->base_language.empty()) {
                            const std::string other_id = tok.substr(8);
                            for (const auto& f : project.trained_fonts) {
                                if (f.id == other_id &&
                                    f.base_language == font_ptr->base_language) {
                                    same_base = true;
                                    break;
                                }
                            }
                        }
                        if (same_base) {
                            if (!placed) {
                                next_tokens.push_back(target_tok);
                                placed = true;
                            }
                        } else if (std::find(next_tokens.begin(), next_tokens.end(), tok) ==
                                   next_tokens.end()) {
                            next_tokens.push_back(std::move(tok));
                        }
                    }
                    if (plus == std::string_view::npos) {
                        break;
                    }
                    pos = plus + 1;
                }
                if (!placed) {
                    if (next_tokens.size() < 4) {
                        next_tokens.push_back(target_tok);
                    } else {
                        next_tokens.back() = target_tok;
                    }
                }
                std::string joined;
                for (std::size_t i = 0; i < next_tokens.size(); ++i) {
                    if (i > 0) {
                        joined.push_back('+');
                    }
                    joined += next_tokens[i];
                }
                project.default_language = std::move(joined);
            }
        }
        ocr_project::normalize_project(project);
        session->update_project(project);

        return json{{"project", ocr_project::to_json(project)},
                    {"previousRevisionToken", prev_rev_token},
                    {"currentRevisionToken", cur_rev_token}};
    });

    router.add_method(
        "ocrProject.discardTrainedFont", [&services](const json& params, rpc::RpcContext&) {
            auto session = require_session(services, params);
            const std::string candidate_id = rpc::params::string(params, "candidateId");
            if (auto cand = session->take_training_candidate(candidate_id); cand.has_value()) {
                std::error_code ec;
                fs::remove(cand->model_path, ec);
            }
            return json{{"ok", true}};
        });

    router.add_method(
        "ocrProject.restoreFontModel", [&services](const json& params, rpc::RpcContext&) {
            auto session = require_session(services, params);
            const std::string font_id = rpc::params::string(params, "fontId");
            const std::string rev_token = rpc::params::string(params, "revisionToken");
            if (!is_safe_asset_id(font_id)) {
                throw rpc::invalid_params("invalid fontId");
            }
            const fs::path active_model = session->scratch_dir() / "fonts" /
                                          platform::path_from_utf8(font_id + ".traineddata");
            std::error_code ec;
            if (rev_token == "__none__" || rev_token.empty()) {
                fs::remove(active_model, ec);
                return json{{"ok", true}};
            }
            const auto backup = session->find_font_undo_backup(font_id, rev_token);
            if (!backup.has_value() || !fs::is_regular_file(*backup, ec)) {
                throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                    "Font revision backup not found for in-session Undo",
                                    json{{"fontId", font_id}, {"revisionToken", rev_token}});
            }
            fs::create_directories(active_model.parent_path(), ec);
            fs::copy_file(*backup, active_model, fs::copy_options::overwrite_existing, ec);
            if (ec) {
                throw rpc::RpcError(rpc::codes::kOcrTrainingFailed,
                                    "Failed restoring previous font model: " + ec.message());
            }
            return json{{"ok", true}};
        });

    router.add_method(
        "ocrProject.exportTrainedFont", [&services](const json& params, rpc::RpcContext&) {
            auto session = require_session(services, params);
            const std::string font_id = rpc::params::string(params, "fontId");
            const std::string target_utf8 = rpc::params::string(params, "targetPath");
            if (!is_safe_asset_id(font_id) || target_utf8.empty()) {
                throw rpc::invalid_params("fontId and targetPath are required");
            }
            const auto snap = session->project_snapshot();
            const ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
            for (const auto& f : snap.trained_fonts) {
                if (f.id == font_id) {
                    font_ptr = &f;
                    break;
                }
            }
            if (font_ptr == nullptr || !font_ptr->has_model || font_ptr->model_entry.empty()) {
                throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                    "Trained model not found for font: " + font_id,
                                    json{{"fontId", font_id}});
            }
            const fs::path src =
                session->scratch_dir() / platform::path_from_utf8(font_ptr->model_entry);
            std::error_code ec;
            if (!fs::is_regular_file(src, ec)) {
                throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                    "Trained model file is missing from session scratch",
                                    json{{"fontId", font_id}});
            }
            const fs::path dst = platform::path_from_utf8(target_utf8);
            std::string bytes;
            try {
                bytes = atomic_file::read_file(src);
                if (!dst.parent_path().empty()) {
                    fs::create_directories(dst.parent_path(), ec);
                }
                atomic_file::write_atomic(dst, bytes);
            } catch (const std::exception& e) {
                throw save_failed(e.what(), target_utf8);
            }
            return json{{"path", absolute_utf8(dst)}, {"sizeBytes", bytes.size()}};
        });

    router.add_method("ocrProject.installTrainedFont", [&services](const json& params,
                                                                   rpc::RpcContext& ctx) {
        auto session = require_session(services, params);
        const std::string font_id = rpc::params::string(params, "fontId");
        const std::string pack_code = trim_copy(rpc::params::string(params, "packCode"));
        const bool overwrite = rpc::params::boolean_or(params, "overwrite", false);
        if (!is_safe_asset_id(font_id)) {
            throw rpc::invalid_params("invalid fontId");
        }
        if (!ocr::is_valid_pack_code(pack_code)) {
            throw rpc::RpcError(rpc::codes::kOcrPackInvalid,
                                "Pack code must be 2–32 characters using letters, digits, '_', "
                                "'-', or '.' (and not 'osd')",
                                json{{"packCode", pack_code}});
        }
        const auto snap = session->project_snapshot();
        const ocr_project::OcrProjectTrainedFont* font_ptr = nullptr;
        for (const auto& f : snap.trained_fonts) {
            if (f.id == font_id) {
                font_ptr = &f;
                break;
            }
        }
        if (font_ptr == nullptr || !font_ptr->has_model || font_ptr->model_entry.empty()) {
            throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                "Trained model not found for font: " + font_id,
                                json{{"fontId", font_id}});
        }
        const fs::path src =
            session->scratch_dir() / platform::path_from_utf8(font_ptr->model_entry);
        std::error_code ec;
        if (!fs::is_regular_file(src, ec)) {
            throw rpc::RpcError(rpc::codes::kOcrFontNotFound,
                                "Trained model file is missing from session scratch",
                                json{{"fontId", font_id}});
        }

        const fs::path target_dir = resolve_writable_ocr_folder_for_install(services);
        const fs::path target_file =
            target_dir / platform::path_from_utf8(pack_code + ".traineddata");
        if (!overwrite && fs::exists(target_file, ec)) {
            throw rpc::RpcError(
                rpc::codes::kOcrPackExists,
                "A language pack with that code already exists in the OCR folder",
                json{{"code", pack_code}, {"existingPath", platform::utf8_from_path(target_file)}});
        }

        try {
            const std::string bytes = atomic_file::read_file(src);
            atomic_file::write_atomic(target_file, bytes);
        } catch (const std::exception& e) {
            throw save_failed(e.what(), platform::utf8_from_path(target_file));
        }

        // Auto-enable the installed custom pack in Settings > OCR and refresh live OCR workers.
        const json current = services.settings.get();
        std::vector<std::string> enabled;
        if (current.contains("ocr") && current["ocr"].is_object() &&
            current["ocr"].contains("enabledLanguages") &&
            current["ocr"]["enabledLanguages"].is_array()) {
            for (const auto& item : current["ocr"]["enabledLanguages"]) {
                if (item.is_string()) {
                    enabled.push_back(item.get<std::string>());
                }
            }
        }
        const std::string code_lower = lower_ascii(pack_code);
        bool present = false;
        for (const auto& lang : enabled) {
            if (lower_ascii(lang) == code_lower) {
                present = true;
                break;
            }
        }
        if (!present) {
            enabled.push_back(pack_code);
            const auto patch_res =
                services.settings.apply_patch(json{{"ocr", {{"enabledLanguages", enabled}}}});
            services.ocr_projects.notify_ocr_settings_changed(build_ocr_reader_options(services));
            ctx.notifier.notify("settings.changed", json{{"settings", patch_res.settings}});
        } else {
            services.ocr_projects.notify_ocr_settings_changed(build_ocr_reader_options(services));
        }

        services.refresh_layers();
        const std::string custom = services.settings.get_string("ocr.folder");
        const auto report = ocr::build_catalog(services.layers, custom);
        return json{{"code", pack_code},
                    {"installedPath", absolute_utf8(target_file)},
                    {"report", ocr::to_json(report)}};
    });

    router.add_method(
        "ocrProject.applySubstitutionRules", [&services](const json& params, rpc::RpcContext&) {
            auto session = require_session(services, params);
            std::set<std::string> filter_pages;
            if (params.contains("pageIds") && params["pageIds"].is_array()) {
                for (const auto& item : params["pageIds"]) {
                    if (item.is_string() && !item.get<std::string>().empty()) {
                        filter_pages.insert(item.get<std::string>());
                    }
                }
            }
            std::set<std::string> filter_areas;
            if (params.contains("areaIds") && params["areaIds"].is_array()) {
                for (const auto& item : params["areaIds"]) {
                    if (item.is_string() && !item.get<std::string>().empty()) {
                        filter_areas.insert(item.get<std::string>());
                    }
                }
            }

            const auto global_acc = services.ocr_accuracy.load();
            ocr_project::OcrProjectDocument project = session->project_snapshot();

            int updated_areas = 0;
            int updated_pages = 0;
            for (auto& page : project.pages) {
                if (!filter_pages.empty() && filter_pages.count(page.id) == 0) {
                    continue;
                }
                bool page_changed = false;
                for (auto& area : page.areas) {
                    if (area.type != "text" && area.type != "notes") {
                        continue;
                    }
                    if (!filter_areas.empty() && filter_areas.count(area.id) == 0) {
                        continue;
                    }
                    // Preserve user-edited recognized text untouched (FR-023).
                    if (!area.recognition.has_value() || area.recognition->user_edited) {
                        continue;
                    }
                    const ResolvedAreaLanguageSpec resolved =
                        resolve_area_language_spec(project, session->scratch_dir(), area.language);
                    std::string active_lang = resolved.effective_lang;
                    std::string base_lang = resolved.base_langs;
                    if (active_lang.empty() || active_lang == "auto") {
                        // Map stored FB2 ISO detected_lang (e.g. "ru" -> "rus") when area is Auto.
                        // Use non-wildcard sentinel `"und"` when detected_lang is empty so
                        // `language_matches_scope` does not treat `("", "")` as wildcard and leak
                        // language-scoped global rules onto numeric/symbol-only Auto areas.
                        base_lang.clear();
                        active_lang = trim_copy(area.recognition->detected_lang);
                        if (active_lang.empty()) {
                            active_lang = "und";
                        } else {
                            for (const auto& kp : ocr::known_language_packs()) {
                                if (kp.fb2_lang == active_lang) {
                                    active_lang = kp.code;
                                    base_lang = kp.code;
                                    break;
                                }
                            }
                        }
                        if (!base_lang.empty()) {
                            for (const auto& pf : resolved.auto_default_fonts) {
                                if (!pf.base_lang.empty() && pf.base_lang == base_lang) {
                                    active_lang = "project:" + pf.id;
                                    break;
                                }
                            }
                        }
                    }
                    const std::string before = area.recognition->text;
                    apply_effective_substitutions_to_recognition(
                        *area.recognition, global_acc, project.accuracy, active_lang, base_lang);
                    if (area.recognition->text != before) {
                        ++updated_areas;
                        page_changed = true;
                    }
                }
                if (page_changed) {
                    ++updated_pages;
                }
            }
            if (updated_areas > 0) {
                session->update_project(project);
            }
            return json{{"updatedAreas", updated_areas},
                        {"updatedPages", updated_pages},
                        {"project", ocr_project::to_json(project)}};
        });

    // -------------------------------------------------------------------------
    // Cross-Project Templates Library (`ocrTemplates.*`)
    // -------------------------------------------------------------------------
    router.add_method("ocrTemplates.list", [&services](const json&, rpc::RpcContext&) {
        const auto items = services.ocr_templates.list();
        json arr = json::array();
        for (const auto& t : items) {
            arr.push_back(ocr_project::to_json(t));
        }
        return json{{"templates", std::move(arr)}};
    });

    router.add_method("ocrTemplates.save", [&services](const json& params, rpc::RpcContext&) {
        const json& tpl_json = rpc::params::object_field(params, "template");
        ocr_project::OcrAreaTemplate tpl = ocr_project::template_from_json(tpl_json);
        std::vector<ocr_project::OcrAreaTemplate> all;
        std::string err;
        if (!services.ocr_templates.save(tpl, all, err)) {
            throw rpc::RpcError(rpc::codes::kOcrTemplateError, err, json{{"detail", err}});
        }
        json arr = json::array();
        for (const auto& t : all) {
            arr.push_back(ocr_project::to_json(t));
        }
        return json{{"template", ocr_project::to_json(tpl)}, {"templates", std::move(arr)}};
    });

    router.add_method("ocrTemplates.rename", [&services](const json& params, rpc::RpcContext&) {
        const std::string id = rpc::params::string(params, "id");
        const std::string name = rpc::params::string(params, "name");
        std::vector<ocr_project::OcrAreaTemplate> all;
        std::string err;
        if (!services.ocr_templates.rename(id, name, all, err)) {
            throw rpc::RpcError(rpc::codes::kOcrTemplateError, err, json{{"detail", err}});
        }
        json arr = json::array();
        for (const auto& t : all) {
            arr.push_back(ocr_project::to_json(t));
        }
        return json{{"templates", std::move(arr)}};
    });

    router.add_method("ocrTemplates.delete", [&services](const json& params, rpc::RpcContext&) {
        const std::string id = rpc::params::string(params, "id");
        std::vector<ocr_project::OcrAreaTemplate> all;
        std::string err;
        if (!services.ocr_templates.remove(id, all, err)) {
            throw rpc::RpcError(rpc::codes::kOcrTemplateError, err, json{{"detail", err}});
        }
        json arr = json::array();
        for (const auto& t : all) {
            arr.push_back(ocr_project::to_json(t));
        }
        return json{{"templates", std::move(arr)}};
    });
}

}  // namespace mfbe::server
