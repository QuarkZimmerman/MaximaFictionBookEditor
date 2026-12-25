// OS built-in silent background playback for Help > About audio.
//
// - Windows: WinMM MCI (`mciSendStringW` with `type mpegvideo`) on one dedicated STA thread that
//   pumps Win32 messages via MsgWaitForMultipleObjects while idle/playing, because WinMM ties open
//   aliases to the calling thread and delegates MP3 decoding to DirectShow COM filters.
// - macOS:   `/usr/bin/afplay` spawned in its own process group with FDs >= 3 closed, terminated
//   on stop().
// - Linux:   first working built-in/desktop audio player (`pw-play`, `paplay`, `gst-play-1.0`,
//   `ffplay`, `mpg123`, `mpv`, `cvlc`), falling through silently if an earlier player is absent
//   or exits immediately without playing (e.g. missing MP3 codec or inactive audio server), and
//   terminated on stop().
//
// Never changes system volume and never surfaces errors when audio hardware or players are absent.
#include <mfbe/about_audio_player.hpp>
#include <mfbe/utf8_paths.hpp>

#include <atomic>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <optional>
#include <system_error>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
// clang-format off: windows.h must precede mmsystem.h and objbase.h.
#include <windows.h>
#include <mmsystem.h>
#include <objbase.h>
// clang-format on
#else
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
extern char** environ;
#endif

namespace mfbe::platform {
namespace {

std::mutex g_hook_mutex;
AboutAudioPlayer::TestHook g_test_hook;

AboutAudioPlayer::TestHook current_test_hook() {
    std::lock_guard<std::mutex> lock(g_hook_mutex);
    return g_test_hook;
}

#ifdef _WIN32
std::atomic<std::uint64_t> g_mci_alias_seq{0};

std::wstring normalize_mci_path(const std::filesystem::path& path) {
    std::error_code ec;
    std::filesystem::path abs_path = std::filesystem::absolute(path, ec);
    std::filesystem::path chosen = ec ? path : abs_path;
    chosen.make_preferred();
    std::wstring wide = chosen.wstring();
    // WinMM MCI rejects Win32 extended-length path prefixes (`\\?\`).
    if (wide.rfind(L"\\\\?\\UNC\\", 0) == 0) {
        wide = L"\\\\" + wide.substr(8);
    } else if (wide.rfind(L"\\\\?\\", 0) == 0) {
        wide = wide.substr(4);
    }
    // Prefer 8.3 short path when available so WinMM MCI handles long or non-ASCII paths reliably.
    const DWORD needed = ::GetShortPathNameW(wide.c_str(), nullptr, 0);
    if (needed > 1 && needed < 32768) {
        std::wstring short_path(static_cast<std::size_t>(needed), L'\0');
        const DWORD written = ::GetShortPathNameW(wide.c_str(), short_path.data(), needed);
        if (written > 0 && written < needed) {
            short_path.resize(static_cast<std::size_t>(written));
            return short_path;
        }
    }
    return wide;
}
#else
std::vector<std::vector<std::string> > candidate_commands(const std::string& utf8_path) {
#ifdef __APPLE__
    return {{"/usr/bin/afplay", utf8_path}};
#else
    return {
        {"pw-play", utf8_path},
        {"paplay", utf8_path},
        {"gst-play-1.0", "--quiet", "--no-interactive", utf8_path},
        {"ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet", utf8_path},
        {"mpg123", "-q", utf8_path},
        {"mpv", "--no-video", "--really-quiet", utf8_path},
        {"cvlc", "--intf", "dummy", "--play-and-exit", "--quiet", utf8_path},
    };
#endif
}

std::optional<pid_t> spawn_audio_child(const std::vector<std::string>& argv) {
    if (argv.empty()) {
        return std::nullopt;
    }
    std::vector<char*> args;
    args.reserve(argv.size() + 1);
    for (const auto& a : argv) {
        args.push_back(const_cast<char*>(a.c_str()));
    }
    args.push_back(nullptr);

    posix_spawn_file_actions_t actions;
    posix_spawn_file_actions_init(&actions);
    posix_spawn_file_actions_addopen(&actions, STDIN_FILENO, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_addopen(&actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 34))
    // Keep sockets/pipes/locks from the host process out of long-running audio subprocesses.
    posix_spawn_file_actions_addclosefrom_np(&actions, 3);
#endif

    // Isolate the player in its own process group so stop() terminates any helper subprocesses.
    posix_spawnattr_t attr;
    posix_spawnattr_init(&attr);
    short flags = POSIX_SPAWN_SETPGROUP;
#ifdef __APPLE__
    flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
    posix_spawnattr_setflags(&attr, flags);
    posix_spawnattr_setpgroup(&attr, 0);

    pid_t pid = 0;
    const int rc = posix_spawnp(&pid, args[0], &actions, &attr, args.data(), environ);
    posix_spawnattr_destroy(&attr);
    posix_spawn_file_actions_destroy(&actions);
    if (rc != 0 || pid <= 0) {
        return std::nullopt;
    }
    return pid;
}

pid_t waitpid_retry(pid_t pid, int* status, int options) {
    for (;;) {
        const pid_t w = ::waitpid(pid, status, options);
        if (w < 0 && errno == EINTR) {
            continue;
        }
        return w;
    }
}

void terminate_and_reap(pid_t pid) {
    if (pid <= 0) {
        return;
    }
    (void)::kill(-pid, SIGTERM);
    (void)::kill(pid, SIGTERM);
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
    int status = 0;
    while (std::chrono::steady_clock::now() < deadline) {
        const pid_t w = waitpid_retry(pid, &status, WNOHANG);
        if (w == pid || w < 0) {
            return;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
    }
    (void)::kill(-pid, SIGKILL);
    (void)::kill(pid, SIGKILL);
    (void)waitpid_retry(pid, &status, 0);
}
#endif

}  // namespace

struct AboutAudioPlayer::Impl {
    std::mutex mutex;
    std::condition_variable cv;
    std::condition_variable cv_idle;
    std::thread worker;
    std::uint64_t generation = 0;
    std::uint64_t handled_generation = 0;
    std::optional<std::filesystem::path> desired_path;
    bool shutdown = false;
#ifdef _WIN32
    HANDLE wake_event = nullptr;
#endif

    Impl() {
#ifdef _WIN32
        wake_event = ::CreateEventW(nullptr, FALSE, FALSE, nullptr);
#endif
    }

    ~Impl() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            shutdown = true;
            desired_path.reset();
            ++generation;
        }
        notify_worker();
        if (worker.joinable()) {
            worker.join();
        }
#ifdef _WIN32
        if (wake_event != nullptr) {
            ::CloseHandle(wake_event);
            wake_event = nullptr;
        }
#endif
    }

    void notify_worker() {
#ifdef _WIN32
        if (wake_event != nullptr) {
            (void)::SetEvent(wake_event);
        }
#endif
        cv.notify_all();
    }

    void ensure_worker_locked() {
        if (!worker.joinable()) {
            worker = std::thread([this] { run_loop(); });
        }
    }

    void run_loop() {
#ifdef _WIN32
        const HRESULT com_hr = ::CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
        const bool com_init = SUCCEEDED(com_hr);
        const std::wstring alias =
            L"mfbe_about_audio_" +
            std::to_wstring(g_mci_alias_seq.fetch_add(1, std::memory_order_relaxed) + 1);
        const std::wstring close_cmd = L"close " + alias;
        const std::wstring play_cmd = L"play " + alias;
        bool device_open = false;

        auto close_device = [&]() {
            if (device_open) {
                (void)::mciSendStringW(close_cmd.c_str(), nullptr, 0, nullptr);
                device_open = false;
            }
        };

        auto pump_messages = []() {
            MSG msg{};
            while (::PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
                ::TranslateMessage(&msg);
                ::DispatchMessageW(&msg);
            }
        };

        for (;;) {
            std::uint64_t gen = 0;
            std::optional<std::filesystem::path> target;
            bool exiting = false;
            {
                std::unique_lock<std::mutex> lock(mutex);
                while (!shutdown && generation == handled_generation) {
                    if (wake_event == nullptr) {
                        cv.wait(lock);
                        continue;
                    }
                    lock.unlock();
                    pump_messages();
                    const DWORD wait_rc =
                        ::MsgWaitForMultipleObjects(1, &wake_event, FALSE, 200, QS_ALLINPUT);
                    if (wait_rc == WAIT_OBJECT_0 + 1) {
                        pump_messages();
                    }
                    lock.lock();
                }
                gen = generation;
                target = desired_path;
                exiting = shutdown;
            }

            pump_messages();
            close_device();
            if (!exiting && target.has_value()) {
                const std::wstring wide = normalize_mci_path(*target);
                if (!wide.empty() && wide.find(L'"') == std::wstring::npos) {
                    const std::wstring open_cmd =
                        L"open \"" + wide + L"\" type mpegvideo alias " + alias;
                    if (::mciSendStringW(open_cmd.c_str(), nullptr, 0, nullptr) == 0) {
                        device_open = true;
                        if (::mciSendStringW(play_cmd.c_str(), nullptr, 0, nullptr) != 0) {
                            close_device();
                        }
                    }
                }
            }
            pump_messages();

            {
                std::lock_guard<std::mutex> lock(mutex);
                handled_generation = gen;
                cv_idle.notify_all();
                if (shutdown && generation == handled_generation) {
                    break;
                }
            }
        }
        close_device();
        pump_messages();
        if (com_init) {
            ::CoUninitialize();
        }
#else
        std::unique_lock<std::mutex> lock(mutex);
        for (;;) {
            cv.wait(lock, [&] { return shutdown || generation != handled_generation; });
            const std::uint64_t gen = generation;
            const std::optional<std::filesystem::path> target = desired_path;
            const bool exiting = shutdown;
            if (exiting || !target.has_value()) {
                handled_generation = gen;
                cv_idle.notify_all();
                if (shutdown && generation == handled_generation) {
                    break;
                }
                continue;
            }
            lock.unlock();

            const std::string utf8_path = utf8_from_path(*target);
            const auto candidates = candidate_commands(utf8_path);
            for (const auto& cmd : candidates) {
                {
                    std::lock_guard<std::mutex> check_lock(mutex);
                    if (shutdown || generation != gen) {
                        break;
                    }
                }
                const auto started_at = std::chrono::steady_clock::now();
                const auto pid_opt = spawn_audio_child(cmd);
                if (!pid_opt.has_value()) {
                    continue;
                }
                const pid_t pid = *pid_opt;
                bool interrupted = false;
                bool exited_cleanly = false;
                bool failed_early = false;
                int status = 0;

                for (;;) {
                    const pid_t w = waitpid_retry(pid, &status, WNOHANG);
                    if (w == pid) {
                        const auto elapsed = std::chrono::steady_clock::now() - started_at;
                        exited_cleanly = WIFEXITED(status) && WEXITSTATUS(status) == 0;
                        // Fall through when a player fails rapidly or quits almost immediately
                        // (e.g. gst-play-1.0 returns 0 even when missing an MP3 decoder/sink).
                        failed_early =
                            (!exited_cleanly && elapsed < std::chrono::milliseconds(2000)) ||
                            elapsed < std::chrono::milliseconds(500);
                        break;
                    }
                    if (w < 0) {
                        break;
                    }
                    std::unique_lock<std::mutex> wait_lock(mutex);
                    cv.wait_for(wait_lock, std::chrono::milliseconds(40),
                                [&] { return shutdown || generation != gen; });
                    if (shutdown || generation != gen) {
                        interrupted = true;
                        wait_lock.unlock();
                        terminate_and_reap(pid);
                        break;
                    }
                }
                if (interrupted || !failed_early) {
                    break;
                }
            }

            lock.lock();
            handled_generation = gen;
            cv_idle.notify_all();
            if (shutdown && generation == handled_generation) {
                break;
            }
        }
#endif
    }
};

AboutAudioPlayer::AboutAudioPlayer() : impl_(std::make_unique<Impl>()) {}
AboutAudioPlayer::~AboutAudioPlayer() = default;

bool AboutAudioPlayer::start(const std::filesystem::path& audio_path) {
    std::error_code ec;
    if (audio_path.empty() || !std::filesystem::is_regular_file(audio_path, ec)) {
        return false;
    }
    if (auto hook = current_test_hook()) {
        hook("start", audio_path);
        return true;
    }
    {
        std::lock_guard<std::mutex> lock(impl_->mutex);
        impl_->desired_path = audio_path;
        ++impl_->generation;
        impl_->ensure_worker_locked();
    }
    impl_->notify_worker();
    return true;
}

void AboutAudioPlayer::stop() {
    if (auto hook = current_test_hook()) {
        hook("stop", {});
        return;
    }
    std::unique_lock<std::mutex> lock(impl_->mutex);
    if (!impl_->worker.joinable()) {
        impl_->desired_path.reset();
        return;
    }
    impl_->desired_path.reset();
    const std::uint64_t target_gen = ++impl_->generation;
    impl_->notify_worker();
    impl_->cv_idle.wait_for(lock, std::chrono::milliseconds(1000),
                            [&] { return impl_->handled_generation >= target_gen; });
}

void AboutAudioPlayer::set_hook_for_tests(TestHook hook) {
    std::lock_guard<std::mutex> lock(g_hook_mutex);
    g_test_hook = std::move(hook);
}

bool AboutAudioPlayer::has_test_hook() {
    std::lock_guard<std::mutex> lock(g_hook_mutex);
    return static_cast<bool>(g_test_hook);
}

}  // namespace mfbe::platform
