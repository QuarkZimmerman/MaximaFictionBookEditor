// Pure cross-platform local `file://` URI decoder and Chrome-style drop classifier
// (feature 029, US3 / FR-005..FR-007). Compiled into `mfbe_shell_logic` with zero CEF headers so
// `mfbe_shell_tests` exercises it headlessly across POSIX and Windows path formats.
#pragma once

#include <optional>
#include <string>
#include <string_view>

namespace mfbe::shell {

#if defined(_WIN32)
inline constexpr bool kDefaultWindowsFileDropPaths = true;
#else
inline constexpr bool kDefaultWindowsFileDropPaths = false;
#endif

// Decodes a local `file:///...` or `file://localhost/...` URI into an OS file path (UTF-8).
// Rejects non-`file` schemes, remote hosts (e.g. `file://evil.example/...`), malformed percent
// sequences, and embedded NUL bytes (`%00`).
std::optional<std::string> decodeLocalFileUri(std::string_view url,
                                              bool windows_paths = kDefaultWindowsFileDropPaths);

enum class LocalFileDropOutcome {
    // Not a `file:` URI at all (e.g. http/https/mailto/data).
    NotFileUri,
    // A valid local `file://` URI whose path matches `isDocumentPath`
    // (.fb2/.fbd/.fb2ocr/.xml/.zip).
    Document,
    // A `file:` URI that is malformed, remote, or points to a non-document file; must be swallowed
    // without browser navigation or `OpenExternal`.
    UnsupportedLocalFile,
};

struct LocalFileDropClassification {
    LocalFileDropOutcome outcome = LocalFileDropOutcome::NotFileUri;
    std::string path;
};

LocalFileDropClassification classifyLocalFileDrop(
    std::string_view url, bool windows_paths = kDefaultWindowsFileDropPaths);

}  // namespace mfbe::shell
