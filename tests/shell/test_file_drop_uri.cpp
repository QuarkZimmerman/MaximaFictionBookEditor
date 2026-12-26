// Feature 029 (T025; US3 / SC-002): Cross-platform local `file://` URI decoding and Chrome-style
// document drop classification for OS drag-and-drop across Linux, Windows, and macOS.
#include "file_drop_uri.h"

#include <catch2/catch_test_macros.hpp>

using namespace mfbe::shell;

TEST_CASE("decodeLocalFileUri decodes POSIX paths with spaces, Cyrillic, #, ?, and localhost",
          "[shell][dnd][029]") {
    CHECK(decodeLocalFileUri("file:///home/user/book.fb2", /*windows_paths=*/false) ==
          "/home/user/book.fb2");
    CHECK(decodeLocalFileUri("FILE://LOCALHOST/home/user/my%20book.fb2", false) ==
          "/home/user/my book.fb2");
    // UTF-8 Cyrillic + space + '#' (%23) + '?' (%3F) percent-encoded by Chromium.
    CHECK(decodeLocalFileUri("file:///home/user/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B0%20%231%3F.fb2ocr",
                             false) == "/home/user/Книга #1?.fb2ocr");
    // Unencoded query/fragment is stripped cleanly.
    CHECK(decodeLocalFileUri("file:///tmp/sample.xml?foo=1#bar", false) == "/tmp/sample.xml");
}

TEST_CASE("decodeLocalFileUri normalizes Windows drive-letter URIs", "[shell][dnd][029]") {
    CHECK(decodeLocalFileUri("file:///C:/Users/Alice/My%20Books/novel.fb2",
                             /*windows_paths=*/true) == "C:\\Users\\Alice\\My Books\\novel.fb2");
    CHECK(decodeLocalFileUri("file://localhost/D:/%D0%9A%D0%BD%D0%B8%D0%B3%D0%B0.zip", true) ==
          "D:\\Книга.zip");
    // Non-drive path is rejected on Windows.
    CHECK_FALSE(decodeLocalFileUri("file:///relative/path.fb2", true).has_value());
}

TEST_CASE("decodeLocalFileUri rejects non-file schemes, remote hosts, malformed escapes, and NUL",
          "[shell][dnd][security][029]") {
    CHECK_FALSE(decodeLocalFileUri("https://example.com/book.fb2", false).has_value());
    CHECK_FALSE(decodeLocalFileUri("file://evil.example/share/book.fb2", false).has_value());
    CHECK_FALSE(decodeLocalFileUri("file://192.168.1.5/book.fb2", false).has_value());
    CHECK_FALSE(decodeLocalFileUri("file:///home/user/bad%2.fb2", false).has_value());
    CHECK_FALSE(decodeLocalFileUri("file:///home/user/bad%ZZ.fb2", false).has_value());
    CHECK_FALSE(decodeLocalFileUri("file:///home/user/nul%00.fb2", false).has_value());
    CHECK_FALSE(decodeLocalFileUri("file://", false).has_value());
}

TEST_CASE(
    "classifyLocalFileDrop routes native document formats and swallows unsupported local files",
    "[shell][dnd][029]") {
    for (const char* url : {
             "file:///tmp/a.fb2",
             "file:///tmp/a.FBD",
             "file:///tmp/project.fb2ocr",
             "file:///tmp/book.xml",
             "file:///tmp/archive.fb2.zip",
         }) {
        const auto c = classifyLocalFileDrop(url, false);
        CHECK(c.outcome == LocalFileDropOutcome::Document);
        CHECK_FALSE(c.path.empty());
    }

    // Non-document local files and remote file:// URLs must be swallowed, never opened externally.
    for (const char* url : {
             "file:///tmp/picture.png",
             "file:///tmp/program.exe",
             "file:///tmp/readme.txt",
             "file://remote.host/book.fb2",
             "file:///tmp/bad%00.fb2",
         }) {
        const auto c = classifyLocalFileDrop(url, false);
        CHECK(c.outcome == LocalFileDropOutcome::UnsupportedLocalFile);
        CHECK(c.path.empty());
    }

    // External web URLs remain NotFileUri so normal OpenExternal handling stays intact.
    CHECK(classifyLocalFileDrop("https://github.com/QuarkZimmerman/MaximaFictionBookEditor", false)
              .outcome == LocalFileDropOutcome::NotFileUri);
    CHECK(classifyLocalFileDrop("mailto:test@example.com", false).outcome ==
          LocalFileDropOutcome::NotFileUri);
}
