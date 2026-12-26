// app.* handlers (T024): app.info, app.quit, app.openLogFolder, app.openFolder,
// app.setUiLanguage; feature 002: app.latestRelease, app.beep; feature 003: app.restart;
// feature 005: app.openUrl; job.cancel({jobId}) -> {} of rpc-api.md §1 (the job then reports
// job.failed 1090).
#include "server/services.hpp"

#include <mfbe/ai_address.hpp>
#include <mfbe/copy_registry.hpp>
#include <mfbe/log.hpp>
#include <mfbe/platform.hpp>
#include <mfbe/utf8_paths.hpp>
#include <mfbe/version.hpp>

#include <algorithm>
#include <filesystem>
#include <optional>
#include <system_error>
#include <thread>

namespace mfbe::server {

using nlohmann::json;

// Opens a folder through the shell (dialog provider) or the OS opener; without a shell the
// call is unavailable in headless mode (1050).
json open_folder_with_shell(Services& services, const std::filesystem::path& path) {
    const std::string text = platform::utf8_from_path(path);
    std::error_code ec;
    if (!std::filesystem::is_directory(path, ec)) {
        throw rpc::RpcError(rpc::codes::kDocIoError, "",
                            json{{"path", text}, {"reason", "not a directory"}});
    }
    auto provider = services.dialog_provider();
    if (!provider) {
        throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                            json{{"reason", "no shell attached to open folders"}});
    }
    if (!provider->open_path(text) && !process::open_folder(path)) {
        throw rpc::RpcError(rpc::codes::kDocIoError, "",
                            json{{"path", text}, {"reason", "cannot start the file manager"}});
    }
    return json::object();
}

namespace {

json open_folder(Services& services, const std::filesystem::path& path) {
    return open_folder_with_shell(services, path);
}

}  // namespace

void register_app_handlers(rpc::RpcRouter& router, Services& services) {
    // A running job observes the flag at its next check and fails with 1090; a job already
    // finished, or unknown, is left alone (a cancel racing the completion is no error).
    router.add_method("job.cancel", [](const json& params, rpc::RpcContext& ctx) {
        ctx.jobs.cancel(rpc::params::string(params, "jobId"));
        return json::object();
    });

    router.add_method("app.info", [&services](const json&, rpc::RpcContext&) {
        json info;
        info["version"] = version::kVersion;
        info["build"] = version::kBuildId;
        info["gitHash"] = version::kGitHash;
        info["buildDate"] = version::kBuildDate;
        info["productName"] = version::kProductName;
        info["apiVersion"] = version::kApiVersion;
        info["apiMinor"] = version::kApiMinor;
        info["platform"] = platform::platform_name();
        info["pid"] = platform::current_pid();
        info["port"] = services.port;
        info["uiLanguage"] = services.settings.get_string("view.uiLanguage", "system");
        info["systemLanguage"] = platform::system_language();
        info["dataDir"] = platform::utf8_from_path(services.dirs.data);
        info["configDir"] = platform::utf8_from_path(services.dirs.config);
        info["logDir"] = platform::utf8_from_path(services.dirs.logs);
        info["resourcesDir"] = platform::utf8_from_path(services.resources_dir);
        info["scriptsDir"] = platform::utf8_from_path(services.scripts_dir);
        if (services.dirs.portable) {
            info["portableDir"] = platform::utf8_from_path(*services.dirs.portable);
        }
        info["resourceLayers"] = services.layers.report();
        info["testHooks"] = services.test_hooks;
        info["uptimeMs"] = services.uptime_ms();
        const int override_cores = services.cpu_cores_override.load();
        info["cpuCores"] = override_cores > 0
                               ? override_cores
                               : std::max(1, static_cast<int>(std::thread::hardware_concurrency()));
        AppImageOverrideConfig appimage_override;
        {
            std::lock_guard<std::mutex> lock(services.appimage_mutex);
            appimage_override = services.appimage_override;
        }
        info["appImage"] =
            probe_appimage_status(appimage_override.enabled ? &appimage_override : nullptr)
                .to_json();
        return info;
    });

    // Feature 029 (contracts/rpc-api-029.md §3): explicit user-confirmed Linux AppImage self-update
    // job. Streams SHA256SUMS + .AppImage via libcurl (HTTPS-only outside test loopback override),
    // verifies SHA-256, and atomically replaces the resolved $APPIMAGE file.
    router.add_method("app.updateAppImage", [&services](const json& params, rpc::RpcContext& ctx) {
        AppImageUpdateParams update_params;
        update_params.asset_url = rpc::params::string(params, "assetUrl");
        update_params.asset_name = rpc::params::string(params, "assetName");
        update_params.sha256_sums_url = rpc::params::string(params, "sha256SumsUrl");
        update_params.version = rpc::params::string(params, "version");

        AppImageOverrideConfig override_cfg;
        {
            std::lock_guard<std::mutex> lock(services.appimage_mutex);
            override_cfg = services.appimage_override;
        }
        const std::filesystem::path resources_dir = services.resources_dir;
        const bool allow_loopback =
            services.test_hooks && override_cfg.enabled && override_cfg.allow_loopback_http;

        const std::string job_id =
            ctx.jobs.start([&services, update_params = std::move(update_params), override_cfg,
                            resources_dir, allow_loopback](rpc::JobControl& control) -> json {
                const AppImageStatus status =
                    probe_appimage_status(override_cfg.enabled ? &override_cfg : nullptr);
                auto outcome = run_appimage_update(
                    update_params, status, resources_dir, allow_loopback,
                    [&services, &control](const std::string& phase, std::int64_t done,
                                          std::int64_t total) {
                        const int percent = total > 0 ? static_cast<int>(std::clamp<std::int64_t>(
                                                            (done * 100) / total, 0, 100))
                                                      : 0;
                        services.notifier.notify("job.progress", json{{"jobId", control.id()},
                                                                      {"phase", phase},
                                                                      {"done", done},
                                                                      {"total", total},
                                                                      {"percent", percent}});
                    },
                    [&control]() { return control.cancelled(); });
                if (auto* err = std::get_if<AppImageUpdateError>(&outcome)) {
                    if (err->code == rpc::codes::kCancelled) {
                        control.check_cancelled();
                        throw rpc::RpcError(rpc::codes::kCancelled, err->detail,
                                            json{{"reason", err->reason}});
                    }
                    throw rpc::RpcError(err->code, err->detail,
                                        json{{"reason", err->reason}, {"detail", err->detail}});
                }
                const auto& res = std::get<AppImageUpdateResult>(outcome);
                return json{
                    {"updated", res.updated},
                    {"version", res.version},
                    {"sha256", res.sha256},
                    {"bytesWritten", res.bytes_written},
                };
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("app.quit", [&services](const json& params, rpc::RpcContext&) {
        (void)rpc::params::boolean_or(params, "force", false);
        log::info("server", "app.quit requested");
        if (services.request_quit) {
            services.request_quit();
        }
        return json::object();
    });

    // "Restart now?" (feature 003 US3, rpc-api.md §3.1): the shell starts the same program again
    // with its own options, `reopen` as FILE and the window placement, then the normal quit
    // follows. Without a shell (browser/dev mode) the call is unavailable (1070) and the UI
    // reloads its page; a shell that could not start the new instance answers 1071 {reason} and
    // the editor stays open. With test hooks every call is recorded (test.restartRequests).
    // Feature 008 (rpc-api.md §1): the open requests between copies.
    router.add_method("app.openRequestAck", [&services](const json& params, rpc::RpcContext&) {
        const std::string id = rpc::params::string(params, "requestId");
        services.open_request_acks.push_back(id);
        if (services.options.on_open_request_ack)
            services.options.on_open_request_ack(id);
        return json::object();
    });
    router.add_method("app.openInNewCopy", [&services](const json& params, rpc::RpcContext&) {
        if (!params.is_object() || !params.contains("paths") || !params["paths"].is_array()) {
            throw rpc::RpcError(rpc::codes::kInvalidParams, "paths must be an array of strings");
        }
        std::vector<std::string> paths;
        for (const auto& p : params["paths"]) {
            if (!p.is_string()) {
                throw rpc::RpcError(rpc::codes::kInvalidParams,
                                    "paths must be an array of strings");
            }
            paths.push_back(p.get<std::string>());
        }
        services.new_copy_requests.push_back(paths);
        std::string reason = "unavailable";
        const bool started =
            services.options.open_in_new_copy && services.options.open_in_new_copy(paths, &reason);
        json result{{"started", started}};
        if (!started)
            result["reason"] = reason;
        return result;
    });
    router.add_method("app.bookHolder", [&services](const json& params, rpc::RpcContext&) {
        const std::string path = rpc::params::string(params, "path");
        copies::CopyRegistry* registry = services.copies();
        if (registry == nullptr)
            return json{{"slot", nullptr}};
        const auto holder =
            registry->find_book(copies::file_identity(platform::path_from_utf8(path)),
                                rpc::params::string_or(params, "entry", ""));
        return holder ? json{{"slot", holder->slot}} : json{{"slot", nullptr}};
    });
    router.add_method("app.activateCopy", [&services](const json& params, rpc::RpcContext&) {
        const std::string path = rpc::params::string(params, "path");
        if (!params.contains("slot") || !params["slot"].is_number_integer()) {
            throw rpc::RpcError(rpc::codes::kInvalidParams, "slot must be an integer");
        }
        const int slot = params["slot"].get<int>();
        services.activation_requests.emplace_back(slot, path);
        const bool started =
            services.options.activate_copy && services.options.activate_copy(slot, path);
        return json{{"started", started}};
    });
    router.add_method("app.copyState", [&services](const json& params, rpc::RpcContext&) {
        const std::string state = rpc::params::string(params, "state");
        if (state != "ready" && state != "busy") {
            throw rpc::RpcError(rpc::codes::kInvalidParams, "state must be ready or busy");
        }
        const bool untouched = params.value("untouched", false);
        if (copies::CopyRegistry* registry = services.copies()) {
            registry->set_state(state);
            registry->set_untouched(untouched);
            if (params.contains("path")) {
                if (params["path"].is_string() && !params["path"].get<std::string>().empty()) {
                    const std::string path = params["path"].get<std::string>();
                    registry->set_book(
                        copies::BookRef{path, copies::file_identity(platform::path_from_utf8(path)),
                                        rpc::params::string_or(params, "entry", "")});
                } else {
                    registry->set_book(std::nullopt);
                }
            }
        }
        return json::object();
    });

    router.add_method("app.restart", [&services](const json& params, rpc::RpcContext&) {
        const std::optional<std::string> reopen = rpc::params::opt_string(params, "reopen");
        log::info("server", reopen ? "app.restart requested with a document to reopen"
                                   : "app.restart requested");
        RestartOutcome outcome;
        if (services.request_restart) {
            outcome = services.request_restart(reopen);
        }
#ifdef MFBE_TEST_HOOKS
        if (services.queued_dialogs) {
            services.queued_dialogs->record_restart(reopen, outcome.argv);
        }
#endif
        if (!services.request_restart) {
            throw rpc::RpcError(rpc::codes::kRestartUnavailable, "",
                                json{{"reason", "no shell attached to restart the editor"}});
        }
        if (!outcome.started) {
            throw rpc::RpcError(rpc::codes::kRestartFailed, "", json{{"reason", outcome.reason}});
        }
        // The new instance waits for this process to end (--wait-for-exit): quit as app.quit does.
        if (services.request_quit) {
            services.request_quit();
        }
        return json::object();
    });

    router.add_method("app.openLogFolder", [&services](const json&, rpc::RpcContext&) {
        return open_folder(services, services.dirs.logs);
    });

    router.add_method("app.openFolder", [&services](const json& params, rpc::RpcContext&) {
        return open_folder(services, platform::path_from_utf8(rpc::params::string(params, "path")));
    });

    // app.openUrl({url}) -> {} (feature 005, rpc-api.md §3.1): the one mechanism behind every
    // terms / privacy link of the AI assistant and, since feature 007, About's links - the
    // system browser through the OS opener, http and https only; any other scheme or a
    // malformed URL is invalidParams {field: 'url'}, an opener that cannot be started 1050
    // (tolerated by the callers). The dialog provider is asked first, as for folders: the test
    // provider records the address and opens nothing (test.openedUrls). Logs nothing.
    router.add_method("app.openUrl", [&services](const json& params, rpc::RpcContext&) {
        const std::string url = rpc::params::string(params, "url");
        if (!ai::is_http_url(url)) {
            throw rpc::invalid_params("url must be an absolute http or https URL",
                                      json{{"field", "url"}});
        }
        const auto provider = services.dialog_provider();
        if (!(provider && provider->open_url(url)) && !process::open_url(url)) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "cannot start the browser"}});
        }
        return json::object();
    });

    // Help > Check for new version (feature 002, decision D15): the shell asks the release
    // service for the latest release; the core relays its answer. Never sent on its own.
    router.add_async_method("app.latestRelease", [&services](const json&, rpc::RpcContext&,
                                                             rpc::Responder respond) {
        auto provider = services.dialog_provider();
        if (!provider) {
            respond.fail(rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                       json{{"reason", "no shell to ask for the latest release"}}));
            return;
        }
        try {
            provider->latest_release([respond](ReleaseResult result) {
                if (result.release) {
                    respond.ok(to_json(result));
                } else {
                    respond.fail(rpc::RpcError(rpc::codes::kReleaseUnavailable, "",
                                               json{{"reason", result.error}}));
                }
            });
        } catch (const DialogUnavailable& e) {
            respond.fail(
                rpc::RpcError(rpc::codes::kDialogUnavailable, "", json{{"reason", e.what()}}));
        }
    });

    // The system sound of a search that continued from the other end of the document (as the
    // original's MessageBeep); without a shell there is nothing to play.
    router.add_method("app.beep", [&services](const json&, rpc::RpcContext&) {
        if (auto provider = services.dialog_provider()) {
            provider->beep();
        }
        return json::object();
    });

    // Help > About easter-egg audio: plays resources/audio/about.mp3 through the OS built-in
    // player at default volume, silently doing nothing when unavailable or under test hooks
    // (unless a test explicitly installs an AboutAudioPlayer hook).
    router.add_method("app.startAboutAudio", [&services](const json&, rpc::RpcContext&) {
        const auto audio_path = services.resources_dir / "audio" / "about.mp3";
        const bool started =
            (!services.test_hooks || platform::AboutAudioPlayer::has_test_hook()) &&
            services.about_audio.start(audio_path);
        return json{{"started", started}};
    });

    router.add_method("app.stopAboutAudio", [&services](const json&, rpc::RpcContext&) {
        services.about_audio.stop();
        return json::object();
    });

    router.add_method("app.setUiLanguage", [&services](const json& params, rpc::RpcContext& ctx) {
        const std::string lang = rpc::params::string(params, "lang");
        if (lang != "en" && lang != "ru" && lang != "uk" && lang != "system") {
            throw rpc::RpcError(rpc::codes::kSettingsInvalid, "",
                                json{{"field", "view.uiLanguage"}});
        }
        auto result = services.settings.apply_patch(json{{"view", {{"uiLanguage", lang}}}});
        if (result.restartRequired) {
            ctx.notifier.notify("settings.changed", json{{"settings", result.settings}});
        }
        return json{{"restartRequired", result.restartRequired}};
    });
}

}  // namespace mfbe::server
