// Feature 029 (T049; US6, FR-012 to FR-015, contracts/rpc-api-029.md §1–§3):
// Explicit user-confirmed Linux AppImage in-place self-update implementation.
#include "server/appimage_updater.hpp"

#include "util/sha256.hpp"

#include <mfbe/http_client.hpp>
#include <mfbe/log.hpp>
#include <mfbe/platform.hpp>
#include <mfbe/rpc.hpp>
#include <mfbe/utf8_paths.hpp>
#include <mfbe/version.hpp>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cstdlib>
#include <cstring>
#include <curl/curl.h>
#include <fstream>
#include <system_error>

#if !defined(_WIN32)
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace mfbe::server {
namespace {

namespace fs = std::filesystem;
using Clock = std::chrono::steady_clock;

constexpr std::size_t kMaxChecksumsBytes = 256u << 10;  // 256 KiB
constexpr long kConnectTimeoutMs = 20000;
constexpr long kChecksumsTimeoutMs = 30000;
constexpr long kMaxRedirects = 5;
constexpr std::int64_t kProgressThrottleBytes = 64 * 1024;
constexpr int kProgressThrottleMs = 100;

std::atomic<std::uint64_t> g_temp_counter{1};

std::string ascii_lower(std::string_view in) {
    std::string out(in);
    for (auto& c : out) {
        c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    return out;
}

bool is_hex_digit(char c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
}

bool has_any_write_bit(const fs::path& p) {
    std::error_code ec;
    const fs::file_status st = fs::status(p, ec);
    if (ec || !fs::exists(st)) {
        return false;
    }
    const fs::perms perms = st.permissions();
    constexpr fs::perms kWriteBits =
        fs::perms::owner_write | fs::perms::group_write | fs::perms::others_write;
    return (perms & kWriteBits) != fs::perms::none;
}

bool check_path_and_parent_writable(const fs::path& target) {
    const fs::path parent = target.parent_path();
    if (parent.empty()) {
        return false;
    }
#if !defined(_WIN32)
    // Combine POSIX effective-user access check with explicit permission-bit check so that
    // read-only (0444/0555) targets are still detected as non-writable even when running as root.
    const bool access_ok =
        ::access(target.c_str(), W_OK) == 0 && ::access(parent.c_str(), W_OK | X_OK) == 0;
    return access_ok && has_any_write_bit(target) && has_any_write_bit(parent);
#else
    return has_any_write_bit(target) && has_any_write_bit(parent);
#endif
}

struct CurlSlistGuard {
    curl_slist* list = nullptr;
    ~CurlSlistGuard() {
        if (list != nullptr) {
            curl_slist_free_all(list);
        }
    }
    void add(const std::string& header) { list = curl_slist_append(list, header.c_str()); }
};

// RAII owner for the sibling temporary download file; unlinks automatically on any error/cancel.
class SiblingTempFile {
public:
    SiblingTempFile() = default;
    ~SiblingTempFile() { cleanup(); }
    SiblingTempFile(const SiblingTempFile&) = delete;
    SiblingTempFile& operator=(const SiblingTempFile&) = delete;

    bool open_exclusive(const fs::path& target_path, std::string& error_out) {
        const fs::path parent = target_path.parent_path();
        const std::string base = platform::utf8_from_path(target_path.filename());
        const auto pid = static_cast<std::uint64_t>(platform::current_pid());
        for (int attempt = 0; attempt < 32; ++attempt) {
            const std::uint64_t seq = g_temp_counter.fetch_add(1, std::memory_order_relaxed);
            const fs::path candidate =
                parent / platform::path_from_utf8(base + ".update." + std::to_string(pid) + "." +
                                                  std::to_string(seq) + ".tmp");
#if !defined(_WIN32)
            const int flags = O_CREAT | O_EXCL | O_WRONLY
#ifdef O_CLOEXEC
                              | O_CLOEXEC
#endif
                ;
            const int fd = ::open(candidate.c_str(), flags, 0600);
            if (fd >= 0) {
                path_ = candidate;
                fd_ = fd;
                active_ = true;
                return true;
            }
            if (errno == EEXIST) {
                continue;
            }
            error_out = std::strerror(errno);
            return false;
#else
            std::error_code ec;
            if (fs::exists(candidate, ec)) {
                continue;
            }
            stream_.open(candidate, std::ios::binary | std::ios::out | std::ios::trunc);
            if (stream_.is_open()) {
                path_ = candidate;
                active_ = true;
                return true;
            }
            error_out = "failed to create temporary update file";
            return false;
#endif
        }
        error_out = "could not allocate unique temporary update file";
        return false;
    }

    bool write_all(const char* data, std::size_t size, std::string& error_out) {
#if !defined(_WIN32)
        std::size_t written = 0;
        while (written < size) {
            const ssize_t n = ::write(fd_, data + written, size - written);
            if (n < 0) {
                if (errno == EINTR) {
                    continue;
                }
                error_out = std::strerror(errno);
                return false;
            }
            written += static_cast<std::size_t>(n);
        }
        return true;
#else
        stream_.write(data, static_cast<std::streamsize>(size));
        if (!stream_.good()) {
            error_out = "failed writing temporary update file";
            return false;
        }
        return true;
#endif
    }

    bool flush_and_close(std::string& error_out) {
#if !defined(_WIN32)
        if (fd_ < 0) {
            return true;
        }
        if (::fsync(fd_) != 0) {
            error_out = std::strerror(errno);
            ::close(fd_);
            fd_ = -1;
            return false;
        }
        if (::close(fd_) != 0) {
            error_out = std::strerror(errno);
            fd_ = -1;
            return false;
        }
        fd_ = -1;
        return true;
#else
        if (stream_.is_open()) {
            stream_.flush();
            const bool ok = stream_.good();
            stream_.close();
            if (!ok) {
                error_out = "failed flushing temporary update file";
                return false;
            }
        }
        return true;
#endif
    }

    bool commit_atomic_replace(const fs::path& target_path, std::string& error_out) {
        if (!flush_and_close(error_out)) {
            return false;
        }
#if !defined(_WIN32)
        if (::chmod(path_.c_str(), 0755) != 0) {
            error_out = std::string("chmod failed: ") + std::strerror(errno);
            return false;
        }
        if (::rename(path_.c_str(), target_path.c_str()) != 0) {
            error_out = std::string("rename failed: ") + std::strerror(errno);
            return false;
        }
        committed_ = true;
        // Best-effort parent directory fsync so the atomic rename survives power loss.
        const int dir_fd = ::open(target_path.parent_path().c_str(), O_RDONLY | O_DIRECTORY);
        if (dir_fd >= 0) {
            (void)::fsync(dir_fd);
            ::close(dir_fd);
        }
        return true;
#else
        std::error_code ec;
        fs::permissions(path_,
                        fs::perms::owner_all | fs::perms::group_read | fs::perms::group_exec |
                            fs::perms::others_read | fs::perms::others_exec,
                        fs::perm_options::replace, ec);
        fs::rename(path_, target_path, ec);
        if (ec) {
            error_out = ec.message();
            return false;
        }
        committed_ = true;
        return true;
#endif
    }

    void cleanup() {
#if !defined(_WIN32)
        if (fd_ >= 0) {
            ::close(fd_);
            fd_ = -1;
        }
#else
        if (stream_.is_open()) {
            stream_.close();
        }
#endif
        if (active_ && !committed_ && !path_.empty()) {
            std::error_code ec;
            fs::remove(path_, ec);
        }
        active_ = false;
    }

    const fs::path& path() const { return path_; }

private:
    fs::path path_;
    bool active_ = false;
    bool committed_ = false;
#if !defined(_WIN32)
    int fd_ = -1;
#else
    std::ofstream stream_;
#endif
};

struct TransferOutcome {
    bool ok = false;
    bool cancelled = false;
    bool invalid_url = false;
    long http_status = 0;
    std::string effective_url;
    std::string error_detail;
};

struct CurlTransferContext {
    std::function<bool(const char*, std::size_t, std::string&)> on_chunk;
    AppImageCancelFn is_cancelled;
    std::function<void(std::int64_t, std::int64_t)> on_progress;
    std::int64_t downloaded = 0;
    std::int64_t last_reported_bytes = 0;
    Clock::time_point last_report_time = Clock::now();
    bool write_failed = false;
    bool cancelled = false;
    bool invalid_redirect = false;
    bool allow_loopback_http = false;
    std::string write_error;
};

std::size_t curl_header_cb(char* buffer, std::size_t size, std::size_t nitems, void* userdata) {
    const std::size_t total = size * nitems;
    auto* ctx = static_cast<CurlTransferContext*>(userdata);
    std::string_view line(buffer, total);
    constexpr std::string_view kPrefix = "location:";
    if (line.size() >= kPrefix.size() && ascii_lower(line.substr(0, kPrefix.size())) == kPrefix) {
        std::string_view val = line.substr(kPrefix.size());
        while (!val.empty() && (val.front() == ' ' || val.front() == '\t')) {
            val.remove_prefix(1);
        }
        while (!val.empty() && (val.back() == '\r' || val.back() == '\n' || val.back() == ' ' ||
                                val.back() == '\t')) {
            val.remove_suffix(1);
        }
        // Reject absolute redirects to disallowed schemes/hosts before libcurl resolves or
        // connects.
        if (val.find("://") != std::string_view::npos &&
            !is_allowed_update_url(val, ctx->allow_loopback_http)) {
            ctx->invalid_redirect = true;
            return 0;
        }
    }
    return total;
}

std::size_t curl_write_cb(char* ptr, std::size_t size, std::size_t nmemb, void* userdata) {
    const std::size_t total = size * nmemb;
    auto* ctx = static_cast<CurlTransferContext*>(userdata);
    if (ctx->is_cancelled && ctx->is_cancelled()) {
        ctx->cancelled = true;
        return 0;
    }
    if (total == 0) {
        return 0;
    }
    if (!ctx->on_chunk(ptr, total, ctx->write_error)) {
        ctx->write_failed = true;
        return 0;
    }
    ctx->downloaded += static_cast<std::int64_t>(total);
    return total;
}

int curl_xferinfo_cb(void* userdata, curl_off_t dltotal, curl_off_t dlnow, curl_off_t /*ultotal*/,
                     curl_off_t /*ulnow*/) {
    auto* ctx = static_cast<CurlTransferContext*>(userdata);
    if (ctx->is_cancelled && ctx->is_cancelled()) {
        ctx->cancelled = true;
        return 1;
    }
    if (ctx->on_progress) {
        const auto now = Clock::now();
        const auto elapsed =
            std::chrono::duration_cast<std::chrono::milliseconds>(now - ctx->last_report_time)
                .count();
        const std::int64_t done = static_cast<std::int64_t>(dlnow);
        const std::int64_t total = dltotal > 0 ? static_cast<std::int64_t>(dltotal) : 0;
        if (done - ctx->last_reported_bytes >= kProgressThrottleBytes ||
            elapsed >= kProgressThrottleMs) {
            ctx->last_reported_bytes = done;
            ctx->last_report_time = now;
            ctx->on_progress(done, total);
        }
    }
    return 0;
}

TransferOutcome perform_curl_download(const std::string& url, const fs::path& resources_dir,
                                      bool allow_loopback_http, long total_timeout_ms,
                                      CurlTransferContext& ctx) {
    TransferOutcome outcome;
    mfbe::net::global_init_once();

    const bool is_https =
        ascii_lower(url.substr(0, std::min<std::size_t>(url.size(), 8))) == "https://";
    const auto env = mfbe::net::process_env();
    const auto ca = mfbe::net::select_ca_bundle(env, {}, resources_dir);
    if (is_https && ca.source == mfbe::net::CaSource::none) {
        outcome.error_detail = "No readable TLS CA certificate bundle found";
        return outcome;
    }

    CURLM* multi = curl_multi_init();
    CURL* easy = curl_easy_init();
    if (multi == nullptr || easy == nullptr) {
        if (easy != nullptr) {
            curl_easy_cleanup(easy);
        }
        if (multi != nullptr) {
            curl_multi_cleanup(multi);
        }
        outcome.error_detail = "libcurl could not allocate transfer handles";
        return outcome;
    }

    char error_buffer[CURL_ERROR_SIZE] = {};
    const char* allowed_protos = allow_loopback_http ? "http,https" : "https";

    curl_easy_setopt(easy, CURLOPT_URL, url.c_str());
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(easy, CURLOPT_TCP_KEEPALIVE, 1L);
    curl_easy_setopt(easy, CURLOPT_PROTOCOLS_STR, allowed_protos);
    curl_easy_setopt(easy, CURLOPT_REDIR_PROTOCOLS_STR, allowed_protos);
    curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(easy, CURLOPT_MAXREDIRS, kMaxRedirects);
    curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT_MS, kConnectTimeoutMs);
    if (total_timeout_ms > 0) {
        curl_easy_setopt(easy, CURLOPT_TIMEOUT_MS, total_timeout_ms);
    }
    curl_easy_setopt(easy, CURLOPT_SSL_VERIFYPEER, 1L);
    curl_easy_setopt(easy, CURLOPT_SSL_VERIFYHOST, 2L);
    curl_easy_setopt(easy, CURLOPT_SSLVERSION, static_cast<long>(CURL_SSLVERSION_TLSv1_2));
    curl_easy_setopt(easy, CURLOPT_ERRORBUFFER, error_buffer);
    ctx.allow_loopback_http = allow_loopback_http;
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, curl_write_cb);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, &ctx);
    curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, curl_header_cb);
    curl_easy_setopt(easy, CURLOPT_HEADERDATA, &ctx);
    curl_easy_setopt(easy, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(easy, CURLOPT_XFERINFOFUNCTION, curl_xferinfo_cb);
    curl_easy_setopt(easy, CURLOPT_XFERINFODATA, &ctx);

    const std::string no_proxy = mfbe::net::merged_no_proxy(env);
    curl_easy_setopt(easy, CURLOPT_NOPROXY, no_proxy.c_str());

    const std::string ca_file = ca.source == mfbe::net::CaSource::native ||
                                        ca.source == mfbe::net::CaSource::none || ca.path.empty()
                                    ? std::string()
                                    : platform::utf8_from_path(ca.path);
    const char* const no_path = nullptr;
#if defined(_WIN32)
    (void)no_path;
    (void)ca_file;
    curl_easy_setopt(easy, CURLOPT_SSL_OPTIONS, static_cast<long>(CURLSSLOPT_REVOKE_BEST_EFFORT));
#elif defined(__APPLE__)
    curl_easy_setopt(easy, CURLOPT_SSL_OPTIONS, static_cast<long>(CURLSSLOPT_NATIVE_CA));
    if (ca.source == mfbe::net::CaSource::ssl_cert_file) {
        curl_easy_setopt(easy, CURLOPT_CAINFO, ca_file.c_str());
    } else {
        curl_easy_setopt(easy, CURLOPT_CAINFO, no_path);
    }
    curl_easy_setopt(easy, CURLOPT_CAPATH, no_path);
#else
    if (!ca_file.empty()) {
        curl_easy_setopt(easy, CURLOPT_CAINFO, ca_file.c_str());
    }
    curl_easy_setopt(easy, CURLOPT_CAPATH, no_path);
#endif

    CurlSlistGuard headers;
    headers.add(std::string("User-Agent: MaximaFictionBookEditor/") + version::kVersion);
    headers.add("Accept: application/octet-stream, text/plain, */*");
    curl_easy_setopt(easy, CURLOPT_HTTPHEADER, headers.list);

    curl_multi_add_handle(multi, easy);

    int still_running = 1;
    CURLcode easy_code = CURLE_OK;
    bool finished = false;
    while (still_running > 0) {
        if (ctx.is_cancelled && ctx.is_cancelled()) {
            ctx.cancelled = true;
            break;
        }
        const CURLMcode mc = curl_multi_perform(multi, &still_running);
        if (mc != CURLM_OK) {
            outcome.error_detail = curl_multi_strerror(mc);
            break;
        }
        int msgs_in_queue = 0;
        while (CURLMsg* msg = curl_multi_info_read(multi, &msgs_in_queue)) {
            if (msg->msg == CURLMSG_DONE && msg->easy_handle == easy) {
                easy_code = msg->data.result;
                finished = true;
            }
        }
        if (still_running > 0) {
            if (ctx.is_cancelled && ctx.is_cancelled()) {
                ctx.cancelled = true;
                break;
            }
            curl_multi_poll(multi, nullptr, 0, 50, nullptr);
        }
    }

    if (!finished && !ctx.cancelled) {
        int msgs_in_queue = 0;
        while (CURLMsg* msg = curl_multi_info_read(multi, &msgs_in_queue)) {
            if (msg->msg == CURLMSG_DONE && msg->easy_handle == easy) {
                easy_code = msg->data.result;
                finished = true;
            }
        }
    }

    curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &outcome.http_status);
    char* eff_url = nullptr;
    if (curl_easy_getinfo(easy, CURLINFO_EFFECTIVE_URL, &eff_url) == CURLE_OK &&
        eff_url != nullptr) {
        outcome.effective_url = eff_url;
    }

    curl_multi_remove_handle(multi, easy);
    curl_easy_cleanup(easy);
    curl_multi_cleanup(multi);

    if (ctx.cancelled) {
        outcome.cancelled = true;
        return outcome;
    }
    if (ctx.invalid_redirect || easy_code == CURLE_UNSUPPORTED_PROTOCOL ||
        easy_code == CURLE_URL_MALFORMAT) {
        outcome.invalid_url = true;
        outcome.error_detail = ctx.invalid_redirect
                                   ? "Redirected to a disallowed non-HTTPS URL"
                                   : (error_buffer[0] != '\0' ? std::string(error_buffer)
                                                              : curl_easy_strerror(easy_code));
        return outcome;
    }
    if (ctx.write_failed) {
        outcome.error_detail = ctx.write_error.empty() ? "write error" : ctx.write_error;
        return outcome;
    }
    if (easy_code != CURLE_OK) {
        outcome.error_detail =
            error_buffer[0] != '\0' ? std::string(error_buffer) : curl_easy_strerror(easy_code);
        return outcome;
    }
    if (!outcome.effective_url.empty() &&
        !is_allowed_update_url(outcome.effective_url, allow_loopback_http)) {
        outcome.invalid_url = true;
        outcome.error_detail = "Redirected to a disallowed non-HTTPS URL";
        return outcome;
    }
    if (outcome.http_status != 200) {
        outcome.error_detail = "HTTP " + std::to_string(outcome.http_status);
        return outcome;
    }
    outcome.ok = true;
    return outcome;
}

}  // namespace

nlohmann::json AppImageStatus::to_json() const {
    nlohmann::json j{
        {"active", active},
        {"writable", writable},
        {"arch", arch},
    };
    if (!reason.empty()) {
        j["reason"] = reason;
    }
    return j;
}

std::string current_linux_arch() {
#if defined(__x86_64__) || defined(_M_X64)
    return "x86_64";
#elif defined(__aarch64__) || defined(_M_ARM64)
    return "aarch64";
#elif defined(__i386__) || defined(_M_IX86)
    return "i686";
#elif defined(__arm__) || defined(_M_ARM)
    return "armhf";
#else
    return "unknown";
#endif
}

AppImageStatus probe_appimage_status(const AppImageOverrideConfig* test_override) {
    AppImageStatus status;
    status.arch = (test_override && test_override->enabled && !test_override->arch.empty())
                      ? test_override->arch
                      : current_linux_arch();

    std::string raw_path;
    if (test_override && test_override->enabled) {
        if (!test_override->active) {
            status.active = false;
            status.writable = false;
            status.reason = "notAppImage";
            return status;
        }
        status.active = true;
        raw_path = test_override->path;
    } else {
#if defined(__linux__)
        const char* env_val = std::getenv("APPIMAGE");
        if (env_val == nullptr || env_val[0] == '\0') {
            status.active = false;
            status.writable = false;
            status.reason = "notAppImage";
            return status;
        }
        status.active = true;
        raw_path = env_val;
#else
        status.active = false;
        status.writable = false;
        status.reason = "notAppImage";
        return status;
#endif
    }

    if (raw_path.empty()) {
        status.writable = false;
        status.reason = "missingPath";
        return status;
    }

    const fs::path input_path = platform::path_from_utf8(raw_path);
    std::error_code ec;
    if (!fs::exists(input_path, ec) || ec) {
        status.writable = false;
        status.reason = "missingPath";
        return status;
    }
    fs::path resolved = fs::canonical(input_path, ec);
    if (ec || resolved.empty()) {
        resolved = fs::weakly_canonical(input_path, ec);
    }
    if (resolved.empty() || !fs::is_regular_file(resolved, ec)) {
        status.writable = false;
        status.reason = "missingPath";
        return status;
    }
    status.resolved_path = resolved;

    if (test_override && test_override->enabled && test_override->writable.has_value()) {
        status.writable = *test_override->writable;
    } else {
        status.writable = check_path_and_parent_writable(resolved);
    }
    if (!status.writable) {
        status.reason = "readOnly";
    }
    return status;
}

std::optional<std::string> parse_sha256sums_entry(std::string_view body,
                                                  std::string_view asset_name) {
    if (asset_name.empty()) {
        return std::nullopt;
    }
    std::size_t pos = 0;
    while (pos < body.size()) {
        const std::size_t nl = body.find('\n', pos);
        std::string_view line =
            nl == std::string_view::npos ? body.substr(pos) : body.substr(pos, nl - pos);
        pos = nl == std::string_view::npos ? body.size() : nl + 1;

        while (!line.empty() &&
               (line.back() == '\r' || line.back() == ' ' || line.back() == '\t')) {
            line.remove_suffix(1);
        }
        while (!line.empty() && (line.front() == ' ' || line.front() == '\t')) {
            line.remove_prefix(1);
        }
        if (line.size() < 66) {
            continue;
        }
        const std::string_view hash_part = line.substr(0, 64);
        bool valid_hex = true;
        for (char c : hash_part) {
            if (!is_hex_digit(c)) {
                valid_hex = false;
                break;
            }
        }
        if (!valid_hex) {
            continue;
        }
        std::string_view rest = line.substr(64);
        if (rest.empty() || (rest.front() != ' ' && rest.front() != '\t')) {
            continue;
        }
        while (!rest.empty() && (rest.front() == ' ' || rest.front() == '\t')) {
            rest.remove_prefix(1);
        }
        if (!rest.empty() && rest.front() == '*') {
            rest.remove_prefix(1);
        }
        if (rest.size() >= 2 && rest[0] == '.' && rest[1] == '/') {
            rest.remove_prefix(2);
        }
        if (rest == asset_name) {
            return ascii_lower(hash_part);
        }
    }
    return std::nullopt;
}

bool is_allowed_update_url(std::string_view url, bool allow_loopback_http) {
    if (url.empty()) {
        return false;
    }
    for (unsigned char c : url) {
        if (c <= 0x20 || c == 0x7F) {
            return false;
        }
    }
    const std::string low = ascii_lower(url);
    auto extract_host = [](std::string_view rest) -> std::string_view {
        const std::size_t slash = rest.find_first_of("/?#");
        std::string_view authority = slash == std::string_view::npos ? rest : rest.substr(0, slash);
        if (authority.empty() || authority.find('@') != std::string_view::npos) {
            return {};
        }
        if (authority.front() == '[') {
            const std::size_t close = authority.find(']');
            if (close == std::string_view::npos) {
                return {};
            }
            return authority.substr(0, close + 1);
        }
        const std::size_t colon = authority.find(':');
        return colon == std::string_view::npos ? authority : authority.substr(0, colon);
    };

    if (low.rfind("https://", 0) == 0) {
        return !extract_host(std::string_view(low).substr(8)).empty();
    }
    if (allow_loopback_http && low.rfind("http://", 0) == 0) {
        const std::string_view host = extract_host(std::string_view(low).substr(7));
        return host == "127.0.0.1" || host == "localhost" || host == "[::1]";
    }
    return false;
}

std::variant<AppImageUpdateResult, AppImageUpdateError> run_appimage_update(
    const AppImageUpdateParams& params, const AppImageStatus& status, const fs::path& resources_dir,
    bool allow_loopback_http, AppImageProgressFn on_progress, AppImageCancelFn is_cancelled) {
    auto report = [&](const std::string& phase, std::int64_t done, std::int64_t total) {
        if (on_progress) {
            on_progress(phase, done, total);
        }
    };
    auto cancelled = [&]() -> bool { return is_cancelled && is_cancelled(); };

    if (!status.active || !status.writable || status.resolved_path.empty()) {
        return AppImageUpdateError{
            rpc::codes::kUpdateNotSupported,
            status.reason.empty() ? "notAppImage" : status.reason,
            "In-app AppImage update is unavailable for this installation",
        };
    }
    if (!is_allowed_update_url(params.asset_url, allow_loopback_http) ||
        !is_allowed_update_url(params.sha256_sums_url, allow_loopback_http)) {
        return AppImageUpdateError{
            rpc::codes::kUpdateInvalidUrl,
            "invalidUrl",
            "Update downloads require HTTPS URLs",
        };
    }
    if (params.asset_name.empty()) {
        return AppImageUpdateError{
            rpc::codes::kUpdateChecksumMissing,
            "checksumMissing",
            "Missing asset filename for SHA256SUMS verification",
        };
    }
    if (cancelled()) {
        return AppImageUpdateError{rpc::codes::kCancelled, "cancelled", "Update cancelled"};
    }

    // 1. Download SHA256SUMS into memory (bounded to 256 KiB).
    report("downloadingChecksums", 0, 0);
    std::string checksums_body;
    {
        CurlTransferContext sum_ctx;
        sum_ctx.is_cancelled = is_cancelled;
        sum_ctx.on_chunk = [&checksums_body](const char* data, std::size_t len,
                                             std::string& err) -> bool {
            if (checksums_body.size() + len > kMaxChecksumsBytes) {
                err = "SHA256SUMS exceeds maximum allowed size";
                return false;
            }
            checksums_body.append(data, len);
            return true;
        };
        const TransferOutcome sum_res =
            perform_curl_download(params.sha256_sums_url, resources_dir, allow_loopback_http,
                                  kChecksumsTimeoutMs, sum_ctx);
        if (sum_res.cancelled) {
            return AppImageUpdateError{rpc::codes::kCancelled, "cancelled", "Update cancelled"};
        }
        if (sum_res.invalid_url) {
            return AppImageUpdateError{rpc::codes::kUpdateInvalidUrl, "invalidUrl",
                                       sum_res.error_detail};
        }
        if (!sum_res.ok) {
            return AppImageUpdateError{rpc::codes::kUpdateDownloadFailed, "downloadFailed",
                                       "Failed to download SHA256SUMS: " + sum_res.error_detail};
        }
    }

    const std::optional<std::string> expected_sha256 =
        parse_sha256sums_entry(checksums_body, params.asset_name);
    if (!expected_sha256) {
        return AppImageUpdateError{
            rpc::codes::kUpdateChecksumMissing,
            "checksumMissing",
            "SHA256SUMS does not contain an entry for " + params.asset_name,
        };
    }

    if (cancelled()) {
        return AppImageUpdateError{rpc::codes::kCancelled, "cancelled", "Update cancelled"};
    }

    // 2. Stream the .AppImage into a sibling temporary file while hashing on the fly (O(1) RAM).
    SiblingTempFile temp_file;
    std::string io_err;
    if (!temp_file.open_exclusive(status.resolved_path, io_err)) {
        return AppImageUpdateError{rpc::codes::kUpdateReplaceFailed, "replaceFailed",
                                   "Cannot create temporary file beside AppImage: " + io_err};
    }

    report("downloadingAppImage", 0, 0);
    util::Sha256Hasher hasher;
    std::uint64_t bytes_written = 0;
    {
        CurlTransferContext bin_ctx;
        bin_ctx.is_cancelled = is_cancelled;
        bin_ctx.on_progress = [&](std::int64_t done, std::int64_t total) {
            report("downloadingAppImage", done, total);
        };
        bin_ctx.on_chunk = [&](const char* data, std::size_t len, std::string& err) -> bool {
            if (!temp_file.write_all(data, len, err)) {
                return false;
            }
            hasher.update(data, len);
            bytes_written += static_cast<std::uint64_t>(len);
            return true;
        };
        const TransferOutcome bin_res =
            perform_curl_download(params.asset_url, resources_dir, allow_loopback_http, 0, bin_ctx);
        if (bin_res.cancelled) {
            return AppImageUpdateError{rpc::codes::kCancelled, "cancelled", "Update cancelled"};
        }
        if (bin_res.invalid_url) {
            return AppImageUpdateError{rpc::codes::kUpdateInvalidUrl, "invalidUrl",
                                       bin_res.error_detail};
        }
        if (!bin_res.ok) {
            return AppImageUpdateError{rpc::codes::kUpdateDownloadFailed, "downloadFailed",
                                       "Failed to download AppImage: " + bin_res.error_detail};
        }
        if (bytes_written == 0) {
            return AppImageUpdateError{rpc::codes::kUpdateDownloadFailed, "downloadFailed",
                                       "Downloaded AppImage is empty"};
        }
        report("downloadingAppImage", static_cast<std::int64_t>(bytes_written),
               static_cast<std::int64_t>(bytes_written));
    }

    if (cancelled()) {
        return AppImageUpdateError{rpc::codes::kCancelled, "cancelled", "Update cancelled"};
    }

    // 3. Verify SHA-256 against the manifest before touching permissions or replacing the target.
    report("verifying", 0, 1);
    const std::string actual_sha256 = hasher.final_hex();
    if (actual_sha256 != *expected_sha256) {
        log::warning("update", "update.checksumMismatch",
                     "AppImage SHA-256 mismatch for " + params.asset_name);
        return AppImageUpdateError{
            rpc::codes::kUpdateChecksumMismatch,
            "checksumMismatch",
            "SHA-256 verification failed for " + params.asset_name,
        };
    }
    report("verifying", 1, 1);

    if (cancelled()) {
        return AppImageUpdateError{rpc::codes::kCancelled, "cancelled", "Update cancelled"};
    }

    // 4. Fsync, set executable mode 0755, and atomically rename over the resolved AppImage path.
    report("replacing", 0, 1);
    if (!temp_file.commit_atomic_replace(status.resolved_path, io_err)) {
        return AppImageUpdateError{rpc::codes::kUpdateReplaceFailed, "replaceFailed",
                                   "Failed to replace AppImage: " + io_err};
    }
    report("replacing", 1, 1);

    log::info("update", "AppImage updated atomically to version " + params.version);
    return AppImageUpdateResult{
        true,
        params.version,
        actual_sha256,
        bytes_written,
    };
}

}  // namespace mfbe::server
