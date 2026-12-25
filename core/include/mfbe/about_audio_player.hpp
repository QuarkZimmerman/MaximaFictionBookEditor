// Best-effort silent background audio player for Help > About using each OS's built-in audio
// playback facility (Windows WinMM MCI, macOS /usr/bin/afplay, Linux desktop audio stack).
#pragma once

#include <filesystem>
#include <functional>
#include <memory>
#include <string>

namespace mfbe::platform {

class AboutAudioPlayer {
public:
    AboutAudioPlayer();
    ~AboutAudioPlayer();

    AboutAudioPlayer(const AboutAudioPlayer&) = delete;
    AboutAudioPlayer& operator=(const AboutAudioPlayer&) = delete;

    // Starts playing `audio_path` asynchronously at default system volume (replacing any active
    // playback). Returns false silently if the file does not exist or playback is unavailable.
    bool start(const std::filesystem::path& audio_path);

    // Stops any active playback immediately. Safe to call repeatedly or when idle.
    void stop();

    // Test hook: intercepts start/stop calls without spawning real OS audio players.
    using TestHook =
        std::function<void(const std::string& action, const std::filesystem::path& path)>;
    static void set_hook_for_tests(TestHook hook);
    static bool has_test_hook();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace mfbe::platform
