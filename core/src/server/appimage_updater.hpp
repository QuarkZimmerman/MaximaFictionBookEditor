// Feature 029 (T049; US6, FR-012 to FR-015, contracts/rpc-api-029.md §1–§3):
// Explicit user-confirmed Linux AppImage in-place self-update service.
//
// Strictly offline until `run_appimage_update()` is explicitly invoked by `app.updateAppImage`.
// Enforces HTTPS-only transfers (with optional loopback HTTP override strictly under
// `MFBE_TEST_HOOKS`), streaming SHA-256 verification against the release's `SHA256SUMS` manifest,
// sibling temporary file creation with `0755` permissions, `fsync()`, atomic `rename()` over the
// resolved `$APPIMAGE` path, and guaranteed temporary file cleanup on any error or cancellation.
#pragma once

#include <nlohmann/json.hpp>

#include <cstdint>
#include <filesystem>
#include <functional>
#include <optional>
#include <string>
#include <string_view>
#include <variant>

namespace mfbe::server {

struct AppImageStatus {
    bool active = false;
    bool writable = false;
    std::string arch;
    // Empty when active && writable; otherwise "notAppImage" | "readOnly" | "missingPath".
    std::string reason;
    // Canonical on-disk path of the AppImage binary (never exposed over JSON-RPC).
    std::filesystem::path resolved_path;

    nlohmann::json to_json() const;
};

struct AppImageOverrideConfig {
    bool enabled = false;
    bool active = false;
    std::string path;
    std::optional<bool> writable;
    std::string arch;
    bool allow_loopback_http = false;
};

struct AppImageUpdateParams {
    std::string asset_url;
    std::string asset_name;
    std::string sha256_sums_url;
    std::string version;
};

struct AppImageUpdateResult {
    bool updated = false;
    std::string version;
    std::string sha256;
    std::uint64_t bytes_written = 0;
};

struct AppImageUpdateError {
    int code = 0;
    std::string reason;
    std::string detail;
};

using AppImageProgressFn =
    std::function<void(const std::string& phase, std::int64_t done, std::int64_t total)>;
using AppImageCancelFn = std::function<bool()>;

// Canonical Linux CPU architecture label ("x86_64", "aarch64", ...).
std::string current_linux_arch();

// Probes whether the current process is running from a Linux AppImage (`$APPIMAGE`), resolving
// symlinks and verifying target file + parent directory writability. When `test_override` is
// non-null and `enabled == true`, evaluates the configured path/flags instead.
AppImageStatus probe_appimage_status(const AppImageOverrideConfig* test_override = nullptr);

// Extracts the lowercase 64-hex SHA-256 digest matching `asset_name` from a GNU `SHA256SUMS`
// manifest (`<64-hex>  <name>` or `<64-hex> *<name>`, allowing an optional `./` prefix).
std::optional<std::string> parse_sha256sums_entry(std::string_view body,
                                                  std::string_view asset_name);

// Enforces HTTPS-only update URLs; permits loopback `http://127.0.0.1|localhost|[::1]` ONLY when
// `allow_loopback_http == true` (for headless test fixtures).
bool is_allowed_update_url(std::string_view url, bool allow_loopback_http);

// Executes the full download -> SHA-256 verification -> chmod 0755 -> atomic rename workflow.
std::variant<AppImageUpdateResult, AppImageUpdateError> run_appimage_update(
    const AppImageUpdateParams& params, const AppImageStatus& status,
    const std::filesystem::path& resources_dir, bool allow_loopback_http,
    AppImageProgressFn on_progress, AppImageCancelFn is_cancelled);

}  // namespace mfbe::server
