// Feature 029 (T053; US6, FR-012 to FR-015): Catch2 tests for GitHub release AppImage asset
// extraction, SHA256SUMS parsing, URL policy, probe_appimage_status, and run_appimage_update
// against the in-process HttpTestServer.
#include "server/appimage_updater.hpp"
#include "test_http_server.hpp"
#include "util/sha256.hpp"

#include <mfbe/dialog_provider.hpp>
#include <mfbe/rpc.hpp>
#include <mfbe/utf8_paths.hpp>

#include <atomic>
#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <string>
#include <thread>
#include <vector>

#if !defined(_WIN32)
#include <sys/stat.h>
#endif

namespace {

namespace fs = std::filesystem;

struct TempDir {
    fs::path path;
    TempDir() {
        static std::atomic<int> counter{1};
        path = fs::temp_directory_path() /
               ("mfbe_test_appimage_" + std::to_string(counter.fetch_add(1)) + "_" +
                std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
        fs::create_directories(path);
    }
    ~TempDir() {
        std::error_code ec;
        // Restore write permissions on any read-only children so cleanup succeeds cleanly.
        for (const auto& entry : fs::recursive_directory_iterator(path, ec)) {
            fs::permissions(entry.path(), fs::perms::owner_all, fs::perm_options::add, ec);
        }
        fs::permissions(path, fs::perms::owner_all, fs::perm_options::add, ec);
        fs::remove_all(path, ec);
    }
};

void write_bytes(const fs::path& p, const std::string& bytes) {
    std::ofstream out(p, std::ios::binary | std::ios::trunc);
    REQUIRE(out.good());
    out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
    REQUIRE(out.good());
}

std::string read_bytes(const fs::path& p) {
    std::ifstream in(p, std::ios::binary);
    REQUIRE(in.good());
    return std::string((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
}

std::size_t count_tmp_files(const fs::path& dir) {
    std::size_t count = 0;
    for (const auto& entry : fs::directory_iterator(dir)) {
        const std::string name = mfbe::platform::utf8_from_path(entry.path().filename());
        if (name.find(".update.") != std::string::npos && name.ends_with(".tmp")) {
            ++count;
        }
    }
    return count;
}

}  // namespace

TEST_CASE("appimage: release_from_github extracts matching-arch AppImage and SHA256SUMS",
          "[appimage][dialogs]") {
    const std::string body = R"({
      "tag_name": "v0.0.19",
      "draft": false,
      "prerelease": false,
      "assets": [
        {
          "name": "MaximaFictionBookEditor-0.0.19-x86_64.AppImage",
          "size": 195000000,
          "browser_download_url": "https://github.com/org/repo/releases/download/v0.0.19/MaximaFictionBookEditor-0.0.19-x86_64.AppImage"
        },
        {
          "name": "MaximaFictionBookEditor-0.0.19-aarch64.AppImage",
          "size": 190000000,
          "browser_download_url": "https://github.com/org/repo/releases/download/v0.0.19/MaximaFictionBookEditor-0.0.19-aarch64.AppImage"
        },
        {
          "name": "SHA256SUMS",
          "size": 1024,
          "browser_download_url": "https://github.com/org/repo/releases/download/v0.0.19/SHA256SUMS"
        }
      ]
    })";

    const auto x64 = mfbe::release_from_github(200, body, "x86_64");
    REQUIRE(x64.release);
    REQUIRE(x64.release->appimage_asset);
    CHECK(x64.release->appimage_asset->name == "MaximaFictionBookEditor-0.0.19-x86_64.AppImage");
    CHECK(x64.release->appimage_asset->arch == "x86_64");
    CHECK(x64.release->appimage_asset->size == 195000000u);
    REQUIRE(x64.release->sha256_sums_url);
    CHECK(*x64.release->sha256_sums_url ==
          "https://github.com/org/repo/releases/download/v0.0.19/SHA256SUMS");

    // Round-trip through JSON serialization & deserialization.
    const auto j = mfbe::to_json(x64);
    const auto round = mfbe::release_result_from_json(j);
    REQUIRE(round.release);
    REQUIRE(round.release->appimage_asset);
    CHECK(round.release->appimage_asset->name == x64.release->appimage_asset->name);
    CHECK(round.release->sha256_sums_url == x64.release->sha256_sums_url);

    // Matching arm64 alias normalizes to aarch64.
    const auto arm = mfbe::release_from_github(200, body, "arm64");
    REQUIRE(arm.release);
    REQUIRE(arm.release->appimage_asset);
    CHECK(arm.release->appimage_asset->name == "MaximaFictionBookEditor-0.0.19-aarch64.AppImage");
    CHECK(arm.release->appimage_asset->arch == "aarch64");

    // Missing target architecture omits both appimage_asset and sha256_sums_url.
    const auto riscv = mfbe::release_from_github(200, body, "riscv64");
    REQUIRE(riscv.release);
    CHECK_FALSE(riscv.release->appimage_asset.has_value());
    CHECK_FALSE(riscv.release->sha256_sums_url.has_value());

    // Release with matching AppImage but missing SHA256SUMS exposes asset and nullopt sums URL.
    const std::string no_sums_body = R"({
      "tag_name": "v0.0.19",
      "assets": [
        {
          "name": "MaximaFictionBookEditor-0.0.19-x86_64.AppImage",
          "size": 42,
          "browser_download_url": "https://github.com/org/repo/releases/download/v0.0.19/MaximaFictionBookEditor-0.0.19-x86_64.AppImage"
        }
      ]
    })";
    const auto no_sums = mfbe::release_from_github(200, no_sums_body, "x86_64");
    REQUIRE(no_sums.release);
    REQUIRE(no_sums.release->appimage_asset);
    CHECK_FALSE(no_sums.release->sha256_sums_url.has_value());
}

TEST_CASE("appimage: parse_sha256sums_entry and URL security policy", "[appimage]") {
    const std::string expected = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const std::string sums =
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  other.dmg\n"
        "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF *./Maxima.AppImage\r\n"
        "short  broken.AppImage\n";

    CHECK(mfbe::server::parse_sha256sums_entry(sums, "Maxima.AppImage") == expected);
    CHECK(mfbe::server::parse_sha256sums_entry(sums, "other.dmg") == std::string(64, 'a'));
    CHECK_FALSE(mfbe::server::parse_sha256sums_entry(sums, "broken.AppImage").has_value());
    CHECK_FALSE(mfbe::server::parse_sha256sums_entry(sums, "missing.AppImage").has_value());

    // HTTPS-only policy unless loopback override is explicitly enabled.
    CHECK(mfbe::server::is_allowed_update_url("https://github.com/org/repo/file.AppImage", false));
    CHECK_FALSE(
        mfbe::server::is_allowed_update_url("http://github.com/org/repo/file.AppImage", false));
    CHECK_FALSE(
        mfbe::server::is_allowed_update_url("http://github.com/org/repo/file.AppImage", true));
    CHECK_FALSE(mfbe::server::is_allowed_update_url("file:///tmp/a.AppImage", true));
    CHECK_FALSE(mfbe::server::is_allowed_update_url("http://127.0.0.1:8080/a.AppImage", false));
    CHECK(mfbe::server::is_allowed_update_url("http://127.0.0.1:8080/a.AppImage", true));
    CHECK(mfbe::server::is_allowed_update_url("http://localhost:8080/a.AppImage", true));
    CHECK(mfbe::server::is_allowed_update_url("http://[::1]:8080/a.AppImage", true));
}

TEST_CASE("appimage: probe_appimage_status resolves symlinks and checks writability",
          "[appimage]") {
    TempDir tmp;
    const fs::path real_file = tmp.path / "MFBE.AppImage";
    write_bytes(real_file, "old-appimage-bytes");

    mfbe::server::AppImageOverrideConfig cfg;
    cfg.enabled = true;
    cfg.active = false;
    const auto inactive = mfbe::server::probe_appimage_status(&cfg);
    CHECK_FALSE(inactive.active);
    CHECK_FALSE(inactive.writable);
    CHECK(inactive.reason == "notAppImage");

    cfg.active = true;
    cfg.path = mfbe::platform::utf8_from_path(real_file);
    const auto direct = mfbe::server::probe_appimage_status(&cfg);
    CHECK(direct.active);
    CHECK(direct.writable);
    CHECK(direct.reason.empty());
    CHECK(direct.resolved_path == fs::canonical(real_file));

#if !defined(_WIN32)
    const fs::path link_file = tmp.path / "MFBE-link.AppImage";
    fs::create_symlink(real_file, link_file);
    cfg.path = mfbe::platform::utf8_from_path(link_file);
    const auto via_link = mfbe::server::probe_appimage_status(&cfg);
    CHECK(via_link.active);
    CHECK(via_link.writable);
    CHECK(via_link.resolved_path == fs::canonical(real_file));

    // Read-only file must report active=true, writable=false, reason="readOnly".
    fs::permissions(real_file,
                    fs::perms::owner_read | fs::perms::group_read | fs::perms::others_read,
                    fs::perm_options::replace);
    const auto ro = mfbe::server::probe_appimage_status(&cfg);
    CHECK(ro.active);
    CHECK_FALSE(ro.writable);
    CHECK(ro.reason == "readOnly");
    fs::permissions(real_file, fs::perms::owner_all, fs::perm_options::replace);
#endif

    cfg.path = mfbe::platform::utf8_from_path(tmp.path / "missing.AppImage");
    const auto missing = mfbe::server::probe_appimage_status(&cfg);
    CHECK(missing.active);
    CHECK_FALSE(missing.writable);
    CHECK(missing.reason == "missingPath");
}

TEST_CASE("appimage: run_appimage_update handles valid replace, security, errors, and cancel",
          "[appimage]") {
    TempDir tmp;
    const fs::path target = tmp.path / "MaximaFictionBookEditor-x86_64.AppImage";
    const std::string original_bytes = "ORIGINAL-V0.0.18-APPIMAGE";
    const std::string new_bytes(256 * 1024, 'N');
    const std::string new_sha = mfbe::util::sha256_hex(new_bytes);
    const std::string asset_name = "MaximaFictionBookEditor-0.0.19-x86_64.AppImage";

    mfbe::test::HttpTestServer server;
    server.route("GET", "/SHA256SUMS",
                 mfbe::test::ScriptedResponse::text(200, new_sha + "  " + asset_name + "\n"));
    server.route("GET", "/good.AppImage",
                 mfbe::test::ScriptedResponse::text(200, new_bytes, "application/octet-stream"));
    server.route(
        "GET", "/bad-hash.AppImage",
        mfbe::test::ScriptedResponse::text(200, "CORRUPTED-BYTES", "application/octet-stream"));
    server.route("GET", "/SHA256SUMS-missing",
                 mfbe::test::ScriptedResponse::text(200, new_sha + "  other.AppImage\n"));
    server.route("GET", "/http500.AppImage", mfbe::test::ScriptedResponse::text(500, "boom"));
    server.route("GET", "/slow.AppImage",
                 mfbe::test::ScriptedResponse::text(200, new_bytes, "application/octet-stream")
                     .with_delay(1500));
    server.route(
        "GET", "/redir-http",
        mfbe::test::ScriptedResponse::redirect(302, "http://example.com/downgrade.AppImage"));

    auto make_status = [&]() {
        mfbe::server::AppImageOverrideConfig cfg;
        cfg.enabled = true;
        cfg.active = true;
        cfg.path = mfbe::platform::utf8_from_path(target);
        return mfbe::server::probe_appimage_status(&cfg);
    };

    SECTION("HTTPS-only enforced when loopback override is false") {
        write_bytes(target, original_bytes);
        mfbe::server::AppImageUpdateParams p{server.url("/good.AppImage"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, make_status(), {}, false, nullptr, nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kUpdateInvalidUrl);
        CHECK(server.request_count() == 0u);
        CHECK(read_bytes(target) == original_bytes);
    }

    SECTION("Non-writable status fails with kUpdateNotSupported and zero requests") {
        write_bytes(target, original_bytes);
        auto st = make_status();
        st.writable = false;
        st.reason = "readOnly";
        mfbe::server::AppImageUpdateParams p{server.url("/good.AppImage"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, st, {}, true, nullptr, nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kUpdateNotSupported);
        CHECK(server.request_count() == 0u);
    }

    SECTION("Valid download verifies SHA-256, sets 0755, and replaces atomically") {
        write_bytes(target, original_bytes);
        std::vector<std::string> phases;
        mfbe::server::AppImageUpdateParams p{server.url("/good.AppImage"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(
            p, make_status(), {}, true,
            [&](const std::string& phase, std::int64_t, std::int64_t) {
                if (phases.empty() || phases.back() != phase) {
                    phases.push_back(phase);
                }
            },
            nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateResult>(res));
        const auto& ok = std::get<mfbe::server::AppImageUpdateResult>(res);
        CHECK(ok.updated);
        CHECK(ok.version == "0.0.19");
        CHECK(ok.sha256 == new_sha);
        CHECK(ok.bytes_written == new_bytes.size());
        CHECK(read_bytes(target) == new_bytes);
        CHECK(count_tmp_files(tmp.path) == 0u);
        CHECK(phases == std::vector<std::string>{"downloadingChecksums", "downloadingAppImage",
                                                 "verifying", "replacing"});
#if !defined(_WIN32)
        struct stat st{};
        REQUIRE(::stat(target.c_str(), &st) == 0);
        CHECK((st.st_mode & 0777) == 0755);
#endif
    }

    SECTION("Checksum mismatch deletes temp file and leaves original untouched") {
        write_bytes(target, original_bytes);
        mfbe::server::AppImageUpdateParams p{server.url("/bad-hash.AppImage"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, make_status(), {}, true, nullptr, nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kUpdateChecksumMismatch);
        CHECK(read_bytes(target) == original_bytes);
        CHECK(count_tmp_files(tmp.path) == 0u);
    }

    SECTION("Missing checksum entry returns kUpdateChecksumMissing") {
        write_bytes(target, original_bytes);
        mfbe::server::AppImageUpdateParams p{server.url("/good.AppImage"), asset_name,
                                             server.url("/SHA256SUMS-missing"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, make_status(), {}, true, nullptr, nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kUpdateChecksumMissing);
        CHECK(read_bytes(target) == original_bytes);
        CHECK(count_tmp_files(tmp.path) == 0u);
    }

    SECTION("HTTP 500 error returns kUpdateDownloadFailed and cleans up temp file") {
        write_bytes(target, original_bytes);
        mfbe::server::AppImageUpdateParams p{server.url("/http500.AppImage"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, make_status(), {}, true, nullptr, nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kUpdateDownloadFailed);
        CHECK(read_bytes(target) == original_bytes);
        CHECK(count_tmp_files(tmp.path) == 0u);
    }

    SECTION("Mid-download cancellation cleans up temp file and leaves original untouched") {
        write_bytes(target, original_bytes);
        std::atomic<bool> cancel_flag{false};
        std::thread canceller([&]() {
            std::this_thread::sleep_for(std::chrono::milliseconds(150));
            cancel_flag.store(true);
        });
        mfbe::server::AppImageUpdateParams p{server.url("/slow.AppImage"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, make_status(), {}, true, nullptr,
                                                     [&]() { return cancel_flag.load(); });
        canceller.join();
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kCancelled);
        CHECK(read_bytes(target) == original_bytes);
        CHECK(count_tmp_files(tmp.path) == 0u);
    }

    SECTION("Redirect to non-loopback HTTP is rejected before connecting") {
        write_bytes(target, original_bytes);
        mfbe::server::AppImageUpdateParams p{server.url("/redir-http"), asset_name,
                                             server.url("/SHA256SUMS"), "0.0.19"};
        auto res = mfbe::server::run_appimage_update(p, make_status(), {}, true, nullptr, nullptr);
        REQUIRE(std::holds_alternative<mfbe::server::AppImageUpdateError>(res));
        CHECK(std::get<mfbe::server::AppImageUpdateError>(res).code ==
              mfbe::rpc::codes::kUpdateInvalidUrl);
        CHECK(read_bytes(target) == original_bytes);
        CHECK(count_tmp_files(tmp.path) == 0u);
    }
}
