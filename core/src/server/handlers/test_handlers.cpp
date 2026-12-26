// test.* handlers (T025) - compiled only with MFBE_TEST_HOOKS, registered only with
// --test-hooks: test.enqueueDialog, test.corpusSample, test.metrics, test.injectFault,
// test.enqueueClipboardImage; feature 002: test.dialogRequests, test.beeps,
// test.enqueueRelease; feature 003: test.requests, test.restartRequests, test.requestClose;
// feature 004: test.setKeyboardLayouts, test.keyboardLayoutRequests; feature 005:
// test.aiRequests, test.resetAiRequests, test.setAiResolve, test.setAiTimeouts; feature 007:
// test.openedUrls; feature 011: test.slowJobs; feature 014: test.printRequests,
// test.completePrint and the upload PUT /test/print/{jobId} (register_test_http).
#ifdef MFBE_TEST_HOOKS

#include "server/loopback_server.hpp"
#include "server/services.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/copy_launch.hpp>
#include <mfbe/corpus_sample.hpp>
#include <mfbe/fb2_reader.hpp>
#include <mfbe/log.hpp>
#include <mfbe/platform.hpp>

#include <map>
#include <mutex>
#include <stdexcept>
#include <thread>

namespace mfbe::server {
namespace {

using nlohmann::json;

constexpr const char* kDefaultCorpusRoot = "/book_disk/books";

// Candidate lists are expensive to compute (hundreds of thousands of folders); cache them per
// (root, includeFbd) for the lifetime of the process.
struct CorpusCache {
    std::mutex mutex;
    std::map<std::string, std::vector<std::string>> candidates;
};

CorpusCache& corpus_cache() {
    static CorpusCache cache;
    return cache;
}

std::optional<atomic_file::FaultPoint> fault_point_from_string(const std::string& name) {
    using atomic_file::FaultPoint;
    if (name == "none") {
        return FaultPoint::none;
    }
    if (name == "before_write" || name == "beforeWrite") {
        return FaultPoint::before_write;
    }
    if (name == "during_write" || name == "duringWrite") {
        return FaultPoint::during_write;
    }
    if (name == "before_fsync" || name == "beforeFsync") {
        return FaultPoint::before_fsync;
    }
    if (name == "before_rename" || name == "beforeRename") {
        return FaultPoint::before_rename;
    }
    return std::nullopt;
}

}  // namespace

void register_test_handlers(rpc::RpcRouter& router, Services& services) {
    // Feature 010 (US1): the next connection - the page after a reload - gets its answers after
    // `ms`, so the journeys can look at the start-up phase.
    router.add_method("test.holdStartup", [&services](const json& params, rpc::RpcContext&) {
        const int ms = rpc::params::integer(params, "ms");
        if (ms < 0 || ms > 60000) {
            throw rpc::invalid_params("ms must be between 0 and 60000", json{{"field", "ms"}});
        }
        services.hold_next_connection_ms = ms;
        return json::object();
    });
    // Feature 011: every job's progress steps are slowed by this many milliseconds (0 = off).
    router.add_method("test.slowJobs", [](const json& params, rpc::RpcContext&) {
        rpc::set_job_step_delay_ms(
            static_cast<int>(rpc::params::integer(params, "millisecondsPerStep")));
        return json::object();
    });

    // Feature 019 (contracts/rpc-api.md §4.1): overrides app.info.cpuCores for deterministic
    // testing of 1-core, 2-core, and multi-core batch converter behavior.
    router.add_method("test.setCpuCores", [&services](const json& params, rpc::RpcContext&) {
        const json* field = rpc::params::opt_field(params, "cores");
        if (field == nullptr || field->is_null()) {
            services.cpu_cores_override.store(0);
        } else {
            if (!field->is_number_integer()) {
                throw rpc::invalid_params("cores must be an integer or null",
                                          json{{"field", "cores"}});
            }
            const int value = field->get<int>();
            if (value < 1 || value > 256) {
                throw rpc::invalid_params("cores must be between 1 and 256",
                                          json{{"field", "cores"}});
            }
            services.cpu_cores_override.store(value);
        }
        const int override_cores = services.cpu_cores_override.load();
        const int effective =
            override_cores > 0 ? override_cores
                               : std::max(1, static_cast<int>(std::thread::hardware_concurrency()));
        return json{{"cpuCores", effective}};
    });

    router.add_method("test.enqueueDialog", [&services](const json& params, rpc::RpcContext&) {
        const std::string method = rpc::params::string(params, "method");
        if (method.rfind("dialog.", 0) != 0) {
            throw rpc::invalid_params("method must be a dialog.* method",
                                      json{{"field", "method"}});
        }
        const json* result = rpc::params::opt_field(params, "result");
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        const std::size_t queued =
            services.queued_dialogs->enqueue(method, result != nullptr ? *result : json::object());
        return json{{"queued", queued}};
    });

    // Every file dialog request since start, answered or not (journeys assert the offered types,
    // the selected type and the folder).
    router.add_method("test.dialogRequests", [&services](const json&, rpc::RpcContext&) {
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        return json(services.queued_dialogs->dialog_requests());
    });

    // Feature 014 (contracts/print-service.md): the PDF export's pending print requests, which the
    // journeys' fixture prints with the test browser and uploads (PUT /test/print/{jobId}).
    router.add_method("test.printRequests", [&services](const json&, rpc::RpcContext&) {
        return services.queued_print ? services.queued_print->requests() : json::array();
    });
    // Reports a print request as failed: { jobId, message }.
    router.add_method("test.completePrint", [&services](const json& params, rpc::RpcContext&) {
        const std::string job = rpc::params::string(params, "jobId");
        const std::string message =
            rpc::params::opt_string(params, "message").value_or("the test browser could not print");
        const bool known = services.queued_print && services.queued_print->fail(job, message);
        return json{{"known", known}};
    });

    router.add_method("test.beeps", [&services](const json&, rpc::RpcContext&) {
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        return json{{"count", services.queued_dialogs->beeps()}};
    });

    // test.enqueueRelease({result: {tag, version?, url?}} | {error: {reason}}) -> {queued}:
    // pre-answers the next app.latestRelease (the checks never contact the release service).
    router.add_method("test.enqueueRelease", [&services](const json& params, rpc::RpcContext&) {
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        ReleaseResult result;
        try {
            result = release_result_from_json(rpc::params::object(params));
        } catch (const std::invalid_argument& e) {
            throw rpc::invalid_params(e.what());
        }
        return json{{"queued", services.queued_dialogs->enqueue_release(std::move(result))}};
    });

    // test.requests() -> [{method, at}]: the shell-delegated network requests
    // (app.latestRelease) made since start, answered or not, so journeys assert that "never"
    // and a not-yet-due schedule make none.
    router.add_method("test.requests", [&services](const json&, rpc::RpcContext&) {
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        return json(services.queued_dialogs->network_requests());
    });

    // test.openedUrls() -> [url]: the addresses app.openUrl handed to the test provider since
    // start, in order - recorded, nothing is opened (feature 007: About's links, the AI
    // assistant's terms links), so journeys click a link without starting a browser.
    router.add_method("test.openedUrls", [&services](const json&, rpc::RpcContext&) {
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        return json(services.queued_dialogs->opened_urls());
    });

    // test.restartRequests() -> [{reopen?, argv}]: the app.restart calls the test provider
    // recorded (headless mode answers them with error 1070 after recording).
    router.add_method("test.restartRequests", [&services](const json&, rpc::RpcContext&) {
        if (!services.queued_dialogs) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "queued dialog provider not active"}});
        }
        return json(services.queued_dialogs->restart_requests());
    });

    // test.requestClose() -> {}: emits app.closeRequested to every client exactly as the
    // shell's close handshake does, so the window-close path runs headless.
    // Feature 008: test.copies() -> {records, newCopies, activations, acks}: the copy records of
    // the data folder and the shell requests made without a shell; test.simulateOpenRequest
    // ({paths, target?, kind?}) -> {requestId}: emits app.openRequest as a relayed start would.
    router.add_method("test.copies", [&services](const json&, rpc::RpcContext&) {
        json records = json::array();
        if (copies::CopyRegistry* registry = services.copies()) {
            auto all = registry->records(false);
            auto own = registry->record();
            own.live = true;
            all.insert(all.begin(), own);
            for (const auto& r : all) {
                json j{{"schema", 1},
                       {"slot", r.slot},
                       {"pid", r.pid},
                       {"host", r.host},
                       {"startedAt", r.started_at},
                       {"lastActiveAt", r.last_active_at},
                       {"heartbeatAt", r.heartbeat_at},
                       {"state", r.state},
                       {"untouched", r.untouched},
                       {"live", r.live},
                       {"book", nullptr},
                       {"window", nullptr}};
                if (r.book)
                    j["book"] = json{{"path", r.book->path}, {"fileId", r.book->file_id}};
                if (r.window) {
                    j["window"] = json{{"x", r.window->x},
                                       {"y", r.window->y},
                                       {"w", r.window->w},
                                       {"h", r.window->h},
                                       {"maximized", r.window->maximized}};
                }
                records.push_back(std::move(j));
            }
        }
        json activations = json::array();
        for (const auto& [slot, path] : services.activation_requests) {
            activations.push_back(json{{"slot", slot}, {"path", path}});
        }
        return json{{"records", records},
                    {"newCopies", services.new_copy_requests},
                    {"activations", activations},
                    {"acks", services.open_request_acks}};
    });
    router.add_method("test.simulateOpenRequest", [](const json& params, rpc::RpcContext& ctx) {
        const std::vector<std::string> paths = rpc::params::string_array_or(params, "paths");
        const std::string id = copies::new_request_id();
        ctx.notifier.notify("app.openRequest",
                            json{{"requestId", id},
                                 {"paths", paths},
                                 {"origin", "outside"},
                                 {"target", rpc::params::string_or(params, "target", "ask")},
                                 {"kind", rpc::params::string_or(params, "kind", "open")}});
        return json{{"requestId", id}};
    });

    router.add_method("test.requestClose", [](const json&, rpc::RpcContext& ctx) {
        ctx.notifier.notify("app.closeRequested", json::object());
        return json::object();
    });

    // The recording stand-in answers the test methods only while it is the provider in effect:
    // a shell that attached its own provider (the CEF shell under --test-hooks) makes them 1050.
    const auto recording_layouts =
        [&services]() -> std::shared_ptr<RecordingKeyboardLayoutProvider> {
        if (!services.recording_layouts ||
            services.keyboard_layouts() != services.recording_layouts) {
            throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                json{{"reason", "recording keyboard layout provider not active"}});
        }
        return services.recording_layouts;
    };

    // test.setKeyboardLayouts({supported, reason?, layouts: [{id, name}], current?}) -> {}:
    // reseeds the recording keyboard layout stand-in (feature 004 US11); 1050 when a shell with
    // a real provider is attached instead.
    router.add_method("test.setKeyboardLayouts",
                      [recording_layouts](const json& params, rpc::RpcContext&) {
                          auto provider = recording_layouts();
                          KeyboardLayoutList list;
                          try {
                              list = keyboard_layout_list_from_json(rpc::params::object(params));
                          } catch (const std::invalid_argument& e) {
                              throw rpc::invalid_params(e.what());
                          }
                          provider->seed(std::move(list));
                          return json::object();
                      });

    // test.keyboardLayoutRequests() -> [{id, at, activated}]: every system.activateKeyboardLayout
    // the stand-in received since start, so journeys assert "exactly one request per document
    // opened, none with the option off" (SC-011).
    router.add_method("test.keyboardLayoutRequests",
                      [recording_layouts](const json&, rpc::RpcContext&) {
                          return json(recording_layouts()->requests());
                      });

    // Feature 005 (rpc-api.md §5): the AI request record and the HTTP client's overrides.
    // test.aiRequests() -> AiRequestRecord[]: every ai.complete / ai.models / ai.test call
    // since start or the last reset - a 1200 refusal as `refused`, a job.cancel as
    // `cancelled`; never a body, a header, a key, the model or the answer.
    router.add_method("test.aiRequests", [&services](const json&, rpc::RpcContext&) {
        json out = json::array();
        for (const auto& record : services.ai.records()) {
            out.push_back(record.to_json());
        }
        return out;
    });
    router.add_method("test.resetAiRequests", [&services](const json&, rpc::RpcContext&) {
        services.ai.reset_records();
        return json::object();
    });
    // test.setAiResolve({entries}) -> {}: CURLOPT_RESOLVE entries "host:port:address" applied
    // to every later request; [] clears them (a hosted name for the loopback stand-in).
    router.add_method("test.setAiResolve", [&services](const json& params, rpc::RpcContext&) {
        const json* entries = rpc::params::opt_field(params, "entries");
        if (entries == nullptr || !entries->is_array()) {
            throw rpc::invalid_params("entries must be an array of \"host:port:address\"",
                                      json{{"field", "entries"}});
        }
        std::vector<std::string> resolved;
        for (const auto& entry : *entries) {
            if (!entry.is_string()) {
                throw rpc::invalid_params("entries must be an array of \"host:port:address\"",
                                          json{{"field", "entries"}});
            }
            const std::string text = entry.get<std::string>();
            const auto first = text.find(':');
            const auto second = first == std::string::npos ? first : text.find(':', first + 1);
            if (first == std::string::npos || first == 0 || second == std::string::npos ||
                second + 1 >= text.size() || second == first + 1) {
                throw rpc::invalid_params("entries must be an array of \"host:port:address\"",
                                          json{{"field", "entries"}});
            }
            resolved.push_back(text);
        }
        services.ai.set_resolve_entries(std::move(resolved));
        return json::object();
    });
    // test.setAiTimeouts({connectMs, totalMs}) -> {}: replaces the connect and the total
    // time-out for every later exchange until the core exits (every core start begins with
    // the Definitions' 20 s / 120 s; nothing else can change them).
    router.add_method("test.setAiTimeouts", [&services](const json& params, rpc::RpcContext&) {
        const int connect_ms = rpc::params::integer(params, "connectMs");
        const int total_ms = rpc::params::integer(params, "totalMs");
        if (connect_ms <= 0) {
            throw rpc::invalid_params("connectMs must be a positive integer",
                                      json{{"field", "connectMs"}});
        }
        if (total_ms <= 0) {
            throw rpc::invalid_params("totalMs must be a positive integer",
                                      json{{"field", "totalMs"}});
        }
        services.ai.set_timeouts(connect_ms, total_ms);
        return json::object();
    });

    router.add_async_method(
        "test.corpusSample", [](const json& params, rpc::RpcContext&, rpc::Responder respond) {
            const int count = rpc::params::integer_or(params, "count", 50);
            const int seed = rpc::params::integer_or(params, "seed", 1);
            const bool include_fbd = rpc::params::boolean_or(params, "includeFbd", false);
            const int max_scan = rpc::params::integer_or(params, "maxScan", 0);
            const std::string root = rpc::params::string_or(params, "root", kDefaultCorpusRoot);
            if (count < 0 || seed < 0 || max_scan < 0) {
                throw rpc::invalid_params("count, seed and maxScan must be non-negative");
            }
            const std::filesystem::path root_dir = platform::path_from_utf8(root);
            std::error_code ec;
            if (!std::filesystem::is_directory(root_dir, ec)) {
                throw rpc::RpcError(rpc::codes::kDocIoError, "",
                                    json{{"path", root}, {"reason", "corpus root not found"}});
            }
            // Scanning can take minutes on the full library: run it off the loop thread.
            std::thread([=] {
                const std::string key =
                    root + "|" + (include_fbd ? "fbd" : "fb2") + "|" + std::to_string(max_scan);
                std::vector<std::string> candidates;
                {
                    std::lock_guard<std::mutex> lock(corpus_cache().mutex);
                    auto it = corpus_cache().candidates.find(key);
                    if (it != corpus_cache().candidates.end()) {
                        candidates = it->second;
                    }
                }
                if (candidates.empty()) {
                    candidates = corpus::scan_candidates(root_dir, include_fbd,
                                                         static_cast<std::size_t>(max_scan));
                    std::lock_guard<std::mutex> lock(corpus_cache().mutex);
                    corpus_cache().candidates[key] = candidates;
                }
                const std::size_t scanned = candidates.size();
                auto paths = corpus::sample(std::move(candidates), static_cast<std::uint64_t>(seed),
                                            static_cast<std::size_t>(count));
                respond.ok(
                    json{{"paths", paths}, {"scanned", scanned}, {"seed", seed}, {"count", count}});
            }).detach();
        });

    router.add_method("test.metrics", [&services](const json&, rpc::RpcContext&) {
        return json{
            {"memoryBytes", platform::resident_memory_bytes()},
            {"uptimeMs", services.uptime_ms()},
            {"openDocuments", services.documents.size()},
            {"runningJobs", services.jobs.running_count()},
            {"pendingDialogs", services.queued_dialogs ? services.queued_dialogs->pending() : 0},
            {"openDurations", json::array()}};
    });

    router.add_method("test.injectFault", [](const json& params, rpc::RpcContext&) {
        const std::string point = rpc::params::string_or(params, "point", "none");
        const auto fault = fault_point_from_string(point);
        if (!fault) {
            throw rpc::invalid_params("unknown fault point: " + point, json{{"field", "point"}});
        }
        atomic_file::set_fault_injection(*fault);
        log::debug("test", "fault injection armed: " + point);
        return json::object();
    });

    // test.enqueueClipboardImage({path, contentType?}) -> {queued}: the next
    // binary.addFromClipboard call receives the bytes of this file (binary payloads never
    // travel inside JSON-RPC, hence a path).
    router.add_method(
        "test.enqueueClipboardImage", [&services](const json& params, rpc::RpcContext&) {
            const std::string path = rpc::params::string(params, "path");
            if (!services.queued_clipboard) {
                throw rpc::RpcError(rpc::codes::kDialogUnavailable, "",
                                    json{{"reason", "queued clipboard provider not active"}});
            }
            std::string bytes;
            try {
                bytes = fb2::read_file_bytes(platform::path_from_utf8(path));
            } catch (const fb2::IoFailure& e) {
                throw rpc::RpcError(rpc::codes::kDocIoError, "",
                                    json{{"path", e.path}, {"reason", e.reason}});
            }
            ClipboardImage image;
            image.bytes = std::move(bytes);
            image.contentType = rpc::params::string_or(params, "contentType", "");
            return json{{"queued", services.queued_clipboard->enqueue(std::move(image))}};
        });

    // Feature 029 (contracts/rpc-api-029.md §6): configures mock AppImage path, writability, arch,
    // and loopback HTTP allowance for headless Playwright E2E testing of Linux AppImage
    // self-update.
    router.add_method("test.setAppImageConfig", [&services](const json& params, rpc::RpcContext&) {
        if (!params.is_object() || !params.contains("active") || !params["active"].is_boolean()) {
            throw rpc::invalid_params("active must be a boolean", json{{"field", "active"}});
        }
        AppImageOverrideConfig cfg;
        cfg.enabled = true;
        cfg.active = params["active"].get<bool>();
        cfg.path = rpc::params::string_or(params, "path", "");
        if (const json* w = rpc::params::opt_field(params, "writable");
            w != nullptr && !w->is_null()) {
            if (!w->is_boolean()) {
                throw rpc::invalid_params("writable must be a boolean",
                                          json{{"field", "writable"}});
            }
            cfg.writable = w->get<bool>();
        }
        cfg.arch = rpc::params::string_or(params, "arch", "");
        cfg.allow_loopback_http = rpc::params::boolean_or(params, "allowLoopbackHttp", false);
        {
            std::lock_guard<std::mutex> lock(services.appimage_mutex);
            services.appimage_override = std::move(cfg);
        }
        return json::object();
    });
}

void register_test_http(LoopbackServer& server, Services& services) {
    // Feature 014 (contracts/print-service.md): the journeys' fixture uploads the PDF the test
    // browser printed for a pending request; the request's file receives it and the export goes on.
    server.app().put("/test/print/:jobId", [&server, &services](auto* res, auto* req) {
        if (!server.check_auth(res, req)) {
            return;
        }
        const std::string job = LoopbackServer::url_decode(req->getParameter(0));
        auto buffer = std::make_shared<std::string>();
        auto aborted = std::make_shared<bool>(false);
        res->onAborted([aborted] { *aborted = true; });
        res->onData([res, buffer, aborted, &services, job](std::string_view chunk, bool last) {
            if (*aborted) {
                return;
            }
            buffer->append(chunk);
            if (!last) {
                return;
            }
            const bool known =
                services.queued_print && services.queued_print->complete(job, *buffer);
            res->writeStatus(known ? "201 Created" : "404 Not Found");
            res->writeHeader("Cache-Control", "no-store");
            res->end();
        });
    });
}

}  // namespace mfbe::server

#endif  // MFBE_TEST_HOOKS
