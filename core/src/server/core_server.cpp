// CoreServer: wires directories, stores, router, handlers and the loopback transport (T022).
#include "server/loopback_server.hpp"
#include "server/services.hpp"

#include <mfbe/core_server.hpp>
#include <mfbe/http_client.hpp>
#include <mfbe/log.hpp>
#include <mfbe/validator.hpp>
#include <mfbe/version.hpp>

#include <algorithm>
#include <atomic>
#include <csignal>
#include <future>
#include <random>
#include <sstream>
#include <stdexcept>
#include <system_error>
#include <thread>

namespace mfbe {
namespace {

namespace fs = std::filesystem;

std::string random_token_hex() {
    std::random_device rd;
    std::ostringstream out;
    out << std::hex;
    for (int i = 0; i < 4; ++i) {  // 4 x 32 bits = 128 bits
        unsigned int v = rd();
        char buf[16];
        std::snprintf(buf, sizeof(buf), "%08x", v);
        out << buf;
    }
    return out.str();
}

bool is_dir(const fs::path& p) {
    std::error_code ec;
    return !p.empty() && fs::is_directory(p, ec);
}

// The option strings and the build-tree fallbacks are UTF-8 text (the shell converts its own
// folders with utf8_from_path).
fs::path resolve_resources_dir(const std::string& override_dir) {
    if (!override_dir.empty()) {
        return fs::absolute(platform::path_from_utf8(override_dir));
    }
    const fs::path exe_dir = platform::executable_dir();
    const fs::path source_dir = platform::path_from_utf8(MFBE_RESOURCES_SOURCE_DIR);
    for (const fs::path& candidate :
         {exe_dir / ".." / "share" / "mfbe" / "resources", exe_dir / "resources", source_dir}) {
        if (is_dir(candidate)) {
            std::error_code ec;
            auto canonical = fs::weakly_canonical(candidate, ec);
            return ec ? candidate : canonical;
        }
    }
    return source_dir;
}

fs::path resolve_scripts_dir(const std::string& override_dir) {
    if (!override_dir.empty()) {
        return fs::absolute(platform::path_from_utf8(override_dir));
    }
    const fs::path exe_dir = platform::executable_dir();
    const fs::path source_dir = platform::path_from_utf8(MFBE_SCRIPTS_SOURCE_DIR);
    for (const fs::path& candidate :
         {exe_dir / ".." / "share" / "mfbe" / "scripts", exe_dir / "scripts", source_dir}) {
        if (is_dir(candidate)) {
            std::error_code ec;
            auto canonical = fs::weakly_canonical(candidate, ec);
            return ec ? candidate : canonical;
        }
    }
    return source_dir;
}

// The keys of a dotted settings path ("session.windowGeometry"); empty for an empty path or an
// empty key.
std::vector<std::string> split_setting_path(const std::string& dotted_path) {
    std::vector<std::string> keys;
    std::string::size_type start = 0;
    while (start <= dotted_path.size()) {
        const auto dot = dotted_path.find('.', start);
        const std::string key =
            dotted_path.substr(start, dot == std::string::npos ? std::string::npos : dot - start);
        if (key.empty()) {
            return {};
        }
        keys.push_back(key);
        if (dot == std::string::npos) {
            break;
        }
        start = dot + 1;
    }
    return keys;
}

// The value at `dotted_path` in `root`; nullptr when the path names nothing.
const nlohmann::json* find_setting(const nlohmann::json& root, const std::string& dotted_path) {
    const nlohmann::json* node = &root;
    const std::vector<std::string> keys = split_setting_path(dotted_path);
    if (keys.empty()) {
        return nullptr;
    }
    for (const std::string& key : keys) {
        if (!node->is_object()) {
            return nullptr;
        }
        const auto it = node->find(key);
        if (it == node->end()) {
            return nullptr;
        }
        node = &*it;
    }
    return node;
}

// The settings.set patch that sets `dotted_path` to `value` ({"a": {"b": value}}); null for an
// empty path.
nlohmann::json setting_patch(const std::string& dotted_path, nlohmann::json value) {
    const std::vector<std::string> keys = split_setting_path(dotted_path);
    if (keys.empty()) {
        return nullptr;
    }
    nlohmann::json patch = std::move(value);
    for (auto it = keys.rbegin(); it != keys.rend(); ++it) {
        nlohmann::json level = nlohmann::json::object();
        level[*it] = std::move(patch);
        patch = std::move(level);
    }
    return patch;
}

}  // namespace

/* ----------------------------------------------------------------------------------------- */
/* Services                                                                                   */
/* ----------------------------------------------------------------------------------------- */

namespace server {

Services::Services(CoreServerOptions opts, platform::Dirs dirs_, fs::path resources,
                   fs::path scripts, rpc::Notifier& notifier_)
    : options(std::move(opts)),
      dirs(std::move(dirs_)),
      resources_dir(std::move(resources)),
      scripts_dir(std::move(scripts)),
      settings(dirs.config / "settings.json"),
      recent(dirs.config / "recent.json"),
      positions(dirs.config / "positions.json"),
      exclusions(dirs.config / "exclusions.txt"),
      hotkeys(dirs.config / "hotkeys.json"),
      layers(resources::Roots{}),
      ocr_templates(dirs.config),
      ocr_accuracy(dirs.config),
      ocr_project_views(dirs.config / "ocr-project-views.json"),
      notifier(notifier_),
      jobs(notifier_),
      ai(resources_dir, ai::UserLayer::of(dirs)),
      maxima_lookup(dirs.data, resources_dir) {
    settings.load();
    maxima_lookup.sync_on_startup(settings);
    recent.load();
    positions.load();
    ocr_project_views.load();
    exclusions.load();
    hotkeys.load();
    refresh_layers();
    std::filesystem::path custom =
        platform::path_from_utf8(settings.get_string("view.customDictionaryPath"));
    if (custom.empty()) {
        custom = dirs.data / "custom.dic";
    }
    spell = std::make_unique<spell::SpellService>(layers, custom);
}

Services::~Services() {
    about_audio.stop();
    // The validator hook must not outlive the catalogue owner.
    genres::install_genre_validator(nullptr);
}

void Services::refresh_layers() {
    resources::Roots roots;
    roots.user_data = dirs.data;
    roots.portable = dirs.portable;
    roots.bundled_resources = resources_dir;
    roots.bundled_scripts = scripts_dir;
    roots.settings_genres = platform::path_from_utf8(settings.get_string("other.genresFolder"));
    roots.settings_scripts = platform::path_from_utf8(settings.get_string("other.scriptsFolder"));
    roots.settings_dictionaries =
        platform::path_from_utf8(settings.get_string("other.dictionariesFolder"));
    roots.settings_ocr = platform::path_from_utf8(settings.get_string("ocr.folder"));
    layers.set_roots(std::move(roots));
    // Feature 015 (review of rc.7, R1): the shipped readme in each default user folder.
    layers.place_readmes();
}

void Services::refresh_genres() {
    auto catalog = std::make_shared<const genres::GenreCatalog>(
        genres::load_catalog(validation::schema_genres(), resources_dir / "genres", layers));
    {
        std::lock_guard<std::mutex> lock(genres_mutex_);
        genres_ = catalog;
    }
    genres::install_genre_validator(catalog);
}

std::shared_ptr<const genres::GenreCatalog> Services::genre_catalog() const {
    std::lock_guard<std::mutex> lock(genres_mutex_);
    return genres_;
}

void Services::refresh_scripts() {
    // Leftovers of an interrupted scripts.write (feature 005) go first; they are never a
    // scripts root.
    scripts::remove_write_leftovers(dirs.data);
    auto catalog = std::make_shared<const scripts::Catalog>(scripts::load_catalog(layers));
    std::lock_guard<std::mutex> lock(scripts_mutex_);
    scripts_ = catalog;
}

std::shared_ptr<const scripts::Catalog> Services::script_catalog() const {
    std::lock_guard<std::mutex> lock(scripts_mutex_);
    return scripts_;
}

const resources::LanguageTable& Services::languages() {
    if (!languages_) {
        languages_ = resources::load_languages(resources_dir / "languages.json");
    }
    return *languages_;
}

const std::vector<resources::SymbolEntry>& Services::symbols() {
    if (!symbols_) {
        symbols_ = resources::load_symbols(resources_dir / "symbols.ini");
    }
    return *symbols_;
}

images::ConversionPolicy Services::conversion_policy() const {
    images::ConversionPolicy policy;
    policy.preferred =
        images::format_from_string(settings.get_string("other.pasteImageFormat", "jpeg"))
            .value_or(images::Format::jpeg);
    policy.jpeg_quality = std::clamp(settings.get_int("other.jpegQuality", 90), 1, 100);
    return policy;
}

std::shared_ptr<ClipboardProvider> Services::clipboard_provider() const {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    return clipboard_;
}

void Services::set_clipboard_provider(std::shared_ptr<ClipboardProvider> provider) {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    clipboard_ = std::move(provider);
}

std::shared_ptr<KeyboardLayoutProvider> Services::keyboard_layouts() const {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    return keyboard_layouts_;
}

void Services::set_keyboard_layout_provider(std::shared_ptr<KeyboardLayoutProvider> provider) {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    keyboard_layouts_ = std::move(provider);
}

std::shared_ptr<PrintService> Services::print_service() const {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    return print_;
}

void Services::set_print_service(std::shared_ptr<PrintService> service) {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    print_ = std::move(service);
}

std::int64_t Services::uptime_ms() const {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() -
                                                                 started_at)
        .count();
}

std::shared_ptr<DialogProvider> Services::dialog_provider() const {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    return dialogs_;
}

void Services::set_dialog_provider(std::shared_ptr<DialogProvider> provider) {
    std::lock_guard<std::mutex> lock(dialog_mutex_);
    dialogs_ = std::move(provider);
}

}  // namespace server

/* ----------------------------------------------------------------------------------------- */
/* CoreServer                                                                                 */
/* ----------------------------------------------------------------------------------------- */

struct CoreServer::Impl : rpc::Notifier {
    std::unique_ptr<server::Services> services;
    rpc::RpcRouter router;
    // The schema folder is process-wide (validation::set_schema_dir); the server sets its own at
    // start and gives the previous one back when it stops, so that a server run on a temporary
    // resources folder leaves no deleted path behind for whatever runs next in the process.
    std::filesystem::path previous_schema_dir;
    bool schema_dir_set = false;

    std::thread thread;
    std::thread::id loop_thread_id;
    std::mutex loop_mutex;
    server::LoopbackServer* transport = nullptr;  // valid while loop_alive
    bool loop_alive = false;
    std::atomic<bool> stop_requested{false};
    std::atomic<bool> thread_started{false};
    std::promise<void> finished_promise;
    std::shared_future<void> finished = finished_promise.get_future().share();

    // Thread-safe: runs fn on the loop thread.
    bool post(std::function<void()> fn) {
        std::lock_guard<std::mutex> lock(loop_mutex);
        if (!loop_alive || transport == nullptr) {
            return false;
        }
        transport->loop()->defer(std::move(fn));
        return true;
    }

    // Runs `fn` where the stores (settings...) may be touched and waits for it: on the loop
    // thread while the loop runs (handlers own the stores there), directly when called from the
    // loop thread itself or once the loop has ended. Returns false when it could not run (the
    // loop neither ran the task nor ended within the time limit).
    bool run_with_services(const std::function<void()>& fn) {
        if (std::this_thread::get_id() == loop_thread_id) {
            fn();
            return true;
        }
        // Whoever claims the task first runs it: the loop thread, or - when the loop never got
        // to it - the caller, so a late loop task never touches the caller's finished locals.
        struct Pending {
            std::function<void()> fn;
            std::promise<void> done;
            std::atomic<bool> claimed{false};
        };
        auto pending = std::make_shared<Pending>();
        pending->fn = fn;
        auto ran = pending->done.get_future();
        if (!post([pending] {
                if (!pending->claimed.exchange(true)) {
                    pending->fn();
                    pending->done.set_value();
                }
            })) {
            fn();  // the loop is gone: nobody else touches the stores any more
            return true;
        }
        if (ran.wait_for(std::chrono::seconds(5)) == std::future_status::ready) {
            return true;
        }
        if (pending->claimed.exchange(true)) {
            ran.wait();  // the loop started it meanwhile: let it finish
            return true;
        }
        // Ours now. The loop stopped with the task still queued (a quit raced the post): run
        // it here; a loop that is still alive but stuck gets no second chance.
        if (finished.wait_for(std::chrono::seconds(0)) == std::future_status::ready) {
            fn();
            return true;
        }
        return false;
    }

    void notify(const std::string& method, const nlohmann::json& params) override {
        std::string text =
            rpc::RpcRouter::wire_text(rpc::RpcRouter::make_notification(method, params));
        post([this, text = std::move(text)] {
            if (transport != nullptr) {
                transport->broadcast(text);
            }
        });
    }

    void request_stop() {
        if (stop_requested.exchange(true)) {
            return;
        }
        post([this] {
            if (transport != nullptr) {
                transport->stop();
            }
        });
    }

    void register_handlers() {
        server::register_app_handlers(router, *services);
        server::register_log_handlers(router, *services);
        server::register_settings_handlers(router, *services);
        server::register_dialog_handlers(router, *services);
        server::register_doc_handlers(router, *services);
        server::register_package_handlers(router, *services);
        server::register_export_handlers(router, *services);
        server::register_styles_handlers(router, *services);
        server::register_binary_handlers(router, *services);
        server::register_epub_handlers(router, *services);
        server::register_pdf_handlers(router, *services);
        server::register_pdf_import_handlers(router, *services);
        server::register_txt_handlers(router, *services);
        server::register_mobi_handlers(router, *services);
        server::register_docx_handlers(router, *services);
        server::register_batch_handlers(router, *services);
        server::register_resources_handlers(router, *services);
        server::register_ocr_handlers(router, *services);
        server::register_ocr_project_handlers(router, *services);
        server::register_spell_handlers(router, *services);
        server::register_words_handlers(router, *services);
        server::register_scripts_handlers(router, *services);
        server::register_files_handlers(router, *services);
        server::register_system_handlers(router, *services);
        server::register_schema_handlers(router, *services);
        server::register_ai_handlers(router, *services);
        server::register_maxima_lookup_handlers(router, *services);
#ifdef MFBE_TEST_HOOKS
        if (services->test_hooks) {
            server::register_test_handlers(router, *services);
        }
#endif
    }
};

CoreServer::CoreServer() : impl_(std::make_unique<Impl>()) {}

CoreServer::~CoreServer() {
    stop();
    wait();
    if (impl_->thread.joinable()) {
        impl_->thread.join();
    }
    if (impl_->services) {
        impl_->services->watcher.reset();
        impl_->services->maxima_lookup.shutdown();
        impl_->services->jobs.shutdown();
        impl_->services->ocr_projects.close_all();
        impl_->services->batch.cleanup_all();
    }
    // libcurl was initialised lazily by the first ai.* call, if ever (feature 005, FR-094):
    // the matching cleanup runs only when it ran, after every job thread has been joined.
    net::global_cleanup_if_ran();
    if (impl_->schema_dir_set) {
        validation::set_schema_dir(impl_->previous_schema_dir);
    }
}

std::unique_ptr<CoreServer> CoreServer::start(const CoreServerOptions& options) {
#ifndef _WIN32
    // A peer that closes its connection while the server writes to it - a page that navigates
    // away, a test browser that closes - and a parent that closes the core's output pipes must
    // not kill the core: with SIGPIPE caught the write fails with EPIPE and the server goes on
    // (feature 010: the core of an e2e worker died of SIGPIPE mid-run). A no-op handler, as in
    // the tests, avoids the old-style cast hidden in SIG_IGN; it holds for every thread.
    std::signal(SIGPIPE, +[](int) {});
#endif
    std::unique_ptr<CoreServer> server(new CoreServer());
    Impl& impl = *server->impl_;

    // Feature 015: the journeys give the portable folder; otherwise it is detected (next to the
    // program, or the AppImage's).
    platform::Dirs dirs =
        options.portable_dir.empty()
            ? platform::resolve_dirs(options.data_dir)
            : platform::resolve_dirs(options.data_dir,
                                     std::optional<std::filesystem::path>(
                                         platform::path_from_utf8(options.portable_dir)));
    platform::ensure_dirs(dirs);
    log::init(dirs.logs);

    impl.services = std::make_unique<server::Services>(
        options, dirs, resolve_resources_dir(options.resources_dir),
        resolve_scripts_dir(options.scripts_dir), impl);
    server::Services& services = *impl.services;
    services.token = options.token.empty() ? random_token_hex() : options.token;
    impl.previous_schema_dir = validation::schema_dir();
    impl.schema_dir_set = true;
    validation::set_schema_dir(services.resources_dir / "schema");
    services.refresh_genres();  // effective genre list -> validator (FR-054)
    if (options.own_copy_registry && options.copy_registry == nullptr) {
        services.own_copies = std::make_unique<copies::CopyRegistry>(dirs.data);
        services.own_copies->acquire();
    }
#ifdef MFBE_TEST_HOOKS
    services.test_hooks = options.test_hooks;
    if (services.test_hooks) {
        services.queued_dialogs = std::make_shared<QueuedDialogProvider>();
        services.set_dialog_provider(services.queued_dialogs);
        services.queued_clipboard = std::make_shared<QueuedClipboardProvider>();
        services.set_clipboard_provider(services.queued_clipboard);
        services.recording_layouts = std::make_shared<RecordingKeyboardLayoutProvider>();
        services.set_keyboard_layout_provider(services.recording_layouts);
        services.queued_print = std::make_shared<QueuedPrintService>();
        services.set_print_service(services.queued_print);
    }
#else
    if (options.test_hooks) {
        log::warning("core", "server.testHooksUnavailable",
                     "test hooks requested but not compiled in (MFBE_TEST_HOOKS off)");
    }
#endif
    services.post = [&impl](std::function<void()> fn) { return impl.post(std::move(fn)); };
    services.request_quit = [&impl] { impl.request_stop(); };
    services.request_restart = options.on_restart;  // unset without a shell
    impl.register_handlers();

    std::promise<std::string> ready;  // "" = ok, otherwise error text
    auto ready_future = ready.get_future();
    impl.thread_started = true;
    impl.thread = std::thread([&impl, &services, ready = std::move(ready)]() mutable {
        impl.loop_thread_id = std::this_thread::get_id();
        std::unique_ptr<server::LoopbackServer> transport;
        try {
            transport = std::make_unique<server::LoopbackServer>(services, impl.router);
        } catch (const std::exception& e) {
            ready.set_value(std::string("cannot create server: ") + e.what());
            impl.finished_promise.set_value();
            return;
        }
        if (!transport->listen()) {
            ready.set_value("cannot bind 127.0.0.1:" + std::to_string(services.options.port));
            transport.reset();
            impl.finished_promise.set_value();
            return;
        }
        {
            std::lock_guard<std::mutex> lock(impl.loop_mutex);
            impl.transport = transport.get();
            impl.loop_alive = true;
        }
        transport->notify_open_paths(services.options.open_paths);
        ready.set_value("");
        transport->run();
        {
            std::lock_guard<std::mutex> lock(impl.loop_mutex);
            impl.loop_alive = false;
            impl.transport = nullptr;
        }
        transport.reset();
        impl.finished_promise.set_value();
    });

    const std::string error = ready_future.get();
    if (!error.empty()) {
        impl.thread.join();
        log::error("core", "server.startFailed", error,
                   log::extras({{"port", std::to_string(options.port)}}));
        throw std::runtime_error(error);
    }
    log::info("server", "listening on " + server->url());
    return server;
}

int CoreServer::port() const {
    return impl_->services ? impl_->services->port : 0;
}

const std::string& CoreServer::token() const {
    static const std::string empty;
    return impl_->services ? impl_->services->token : empty;
}

std::string CoreServer::url() const {
    return "http://127.0.0.1:" + std::to_string(port()) + "/?token=" + token();
}

void CoreServer::set_dialog_provider(std::shared_ptr<DialogProvider> provider) {
    if (impl_->services) {
        impl_->services->set_dialog_provider(std::move(provider));
    }
}

void CoreServer::set_print_service(std::shared_ptr<PrintService> service) {
    if (impl_->services) {
        impl_->services->set_print_service(std::move(service));
    }
}

void CoreServer::set_clipboard_provider(std::shared_ptr<ClipboardProvider> provider) {
    if (impl_->services) {
        impl_->services->set_clipboard_provider(std::move(provider));
    }
}

void CoreServer::set_keyboard_layout_provider(std::shared_ptr<KeyboardLayoutProvider> provider) {
    if (impl_->services) {
        impl_->services->set_keyboard_layout_provider(std::move(provider));
    }
}

void CoreServer::notify_open_paths(const std::vector<std::string>& paths) {
    impl_->post([this, paths] {
        if (impl_->transport != nullptr) {
            impl_->transport->notify_open_paths(paths);
        }
    });
}

void CoreServer::notify_open_request(const nlohmann::json& request) {
    impl_->post([this, request] {
        if (impl_->transport != nullptr) {
            impl_->transport->notify_open_request(request);
        }
    });
}

void CoreServer::request_close(std::function<void(bool)> on_delivered) {
    // The same notification test.requestClose emits (test_handlers.cpp), so the headless
    // journeys exercise the UI side of the handshake exactly.
    const std::string text = rpc::RpcRouter::wire_text(
        rpc::RpcRouter::make_notification("app.closeRequested", nlohmann::json::object()));
    const bool posted = impl_->post([this, text, on_delivered] {
        bool delivered = false;
        if (impl_->transport != nullptr) {
            delivered = impl_->transport->client_count() > 0;
            impl_->transport->broadcast(text);
        }
        if (on_delivered) {
            on_delivered(delivered);
        }
    });
    if (!posted && on_delivered) {
        on_delivered(false);
    }
}

void CoreServer::count_clients(std::function<void(std::size_t)> on_result) {
    if (!on_result) {
        return;
    }
    const bool posted = impl_->post([this, on_result] {
        on_result(impl_->transport != nullptr ? impl_->transport->client_count() : 0);
    });
    if (!posted) {
        on_result(0);
    }
}

nlohmann::json CoreServer::setting(const std::string& dotted_path) const {
    nlohmann::json value;
    if (!impl_->services) {
        return value;
    }
    impl_->run_with_services([&] {
        if (const nlohmann::json* found =
                find_setting(impl_->services->settings.get(), dotted_path)) {
            value = *found;
        }
    });
    return value;
}

bool CoreServer::set_setting(const std::string& dotted_path, nlohmann::json value,
                             std::string* error) {
    const nlohmann::json patch = setting_patch(dotted_path, std::move(value));
    if (!impl_->services || patch.is_null()) {
        if (error != nullptr) {
            *error = patch.is_null() ? "empty setting path" : "no settings store";
        }
        return false;
    }
    bool applied = false;
    std::string reason;
    const bool ran = impl_->run_with_services([&] {
        try {
            const settings::ApplyResult result = impl_->services->settings.apply_patch(patch);
            applied = true;
            // Connected UIs learn of it as after settings.set (a no-op once the loop ended).
            impl_->notify("settings.changed", nlohmann::json{{"settings", result.settings}});
        } catch (const settings::SettingsError& e) {
            reason = e.what();
        }
    });
    if (!ran) {
        reason = "the core did not answer";
    }
    if (!applied && error != nullptr) {
        *error = reason;
    }
    return applied;
}

void CoreServer::stop() {
    impl_->request_stop();
}

void CoreServer::wait() {
    if (!impl_->thread_started.load() || std::this_thread::get_id() == impl_->loop_thread_id) {
        return;  // nothing to wait for / never block the loop thread on itself
    }
    impl_->finished.wait();
}

bool CoreServer::stopped() const {
    if (!impl_->thread_started.load()) {
        return true;
    }
    return impl_->finished.wait_for(std::chrono::seconds(0)) == std::future_status::ready;
}

}  // namespace mfbe
