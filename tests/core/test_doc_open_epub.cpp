// Feature 012 (T013, D14, guard G18): File > Open takes FB2, FBD and ZIP archives with an FB2
// inside, nothing else. An EPUB - a ZIP archive, but another book format - is refused as a book the
// editor does not open, before it is searched for FB2 books; the files Open took before still open
// exactly as before.
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/core_server.hpp>
#include <mfbe/images.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <filesystem>
#include <fstream>
#include <string>

using namespace mfbe;
using nlohmann::json;
namespace fs = std::filesystem;

namespace {

struct Fixture {
    test::TempDir data{"mfbe-open-epub"};
    CoreServerOptions options;
    std::unique_ptr<CoreServer> server;
    test::WsClient ws;

    Fixture() {
        options.data_dir = data.path().string();
        options.test_hooks = true;
        server = CoreServer::start(options);
        REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);
    }
    static std::string path(const char* folder, const char* name) {
        return platform::utf8_from_path((test::fixtures_dir() / folder / name).lexically_normal());
    }
    json call(const std::string& method, const json& params = json::object()) {
        return ws.call(method, params, 20000);
    }
};

int error_code(const json& response) {
    return response.contains("error") ? response["error"]["code"].get<int>() : 0;
}

}  // namespace

TEST_CASE("open epub: an EPUB is refused before it is read as a ZIP archive", "[epub][archive]") {
    Fixture f;
    for (const char* name : {"epub-3.0.epub", "epub-2.0.epub", "mimetype-late.epub"}) {
        INFO(name);
        const json opened = f.call("doc.open", json{{"path", Fixture::path("epub", name)}});
        CHECK(error_code(opened) == 1004);
        CHECK(opened["error"]["data"]["reason"] == "epub");
        const json source = f.call("doc.openSource", json{{"path", Fixture::path("epub", name)}});
        CHECK(error_code(source) == 1004);
    }
    // A file named .epub that is not an EPUB is not called one.
    const json not_zip = f.call("doc.open", json{{"path", Fixture::path("epub", "not-zip.epub")}});
    CHECK(error_code(not_zip) == 1004);
    CHECK(not_zip["error"]["data"]["reason"] != "epub");
}

TEST_CASE("open epub: FB2, FBD and ZIP-with-FB2 open as before (G18)", "[epub][archive]") {
    Fixture f;
    const json zip =
        f.call("doc.open", json{{"path", Fixture::path("archives", "single.fb2.zip")}});
    REQUIRE(zip.contains("result"));
    CHECK(zip["result"]["document"]["source"]["entry"] == "book.fb2");
    const json fb2 = f.call("doc.open", json{{"path", Fixture::path("books", "modern-utf8.fb2")}});
    CHECK(fb2.contains("result"));
    const json fbd = f.call("doc.open", json{{"path", Fixture::path("books", "descriptor.fbd")}});
    CHECK(fbd.contains("result"));
}

TEST_CASE("epub.write.binary returns natural pixel width and height for raster covers", "[epub]") {
    Fixture f;
    const json created = f.call("doc.new");
    REQUIRE(created.contains("result"));
    const std::string doc_id = created["result"]["docId"].get<std::string>();

    auto add_image = [&](const std::string& filename, const std::string& bytes) {
        const fs::path p = f.data.path() / filename;
        std::ofstream out(p, std::ios::binary);
        out.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
        out.close();
        const json res =
            f.call("binary.add", json{{"docId", doc_id}, {"path", platform::utf8_from_path(p)}});
        REQUIRE(res.contains("result"));
        return res["result"]["id"].get<std::string>();
    };

    images::Bitmap portrait{80, 122, std::vector<std::uint8_t>(80u * 122u * 4u, 200u), false, ""};
    const std::string jpg_id = add_image("cover-portrait.jpg", images::encode_jpeg(portrait, 85));

    images::Bitmap landscape{140, 90, std::vector<std::uint8_t>(140u * 90u * 4u, 150u), false, ""};
    const std::string png_id = add_image("cover-landscape.png", images::encode_png(landscape));

    const json gif_add = f.call(
        "binary.add", json{{"docId", doc_id}, {"path", Fixture::path("images", "tiny.gif")}});
    REQUIRE(gif_add.contains("result"));
    const std::string gif_id = gif_add["result"]["id"].get<std::string>();

    const json webp_add = f.call(
        "binary.add", json{{"docId", doc_id}, {"path", Fixture::path("images", "tiny.webp")}});
    REQUIRE(webp_add.contains("result"));
    const std::string webp_id = webp_add["result"]["id"].get<std::string>();

    const fs::path out_epub = f.data.path() / "dims-test.epub";
    const json begun = f.call(
        "epub.write.begin", json{{"path", platform::utf8_from_path(out_epub)}, {"docId", doc_id}});
    REQUIRE(begun.contains("result"));
    const std::string token = begun["result"]["token"].get<std::string>();

    const json jpg_res = f.call("epub.write.binary", json{{"token", token},
                                                          {"stem", "EPUB/images/cover-portrait"},
                                                          {"docId", doc_id},
                                                          {"binaryId", jpg_id}});
    REQUIRE(jpg_res.contains("result"));
    CHECK(jpg_res["result"]["width"] == 80);
    CHECK(jpg_res["result"]["height"] == 122);

    const json png_res = f.call("epub.write.binary", json{{"token", token},
                                                          {"stem", "EPUB/images/cover-landscape"},
                                                          {"docId", doc_id},
                                                          {"binaryId", png_id}});
    REQUIRE(png_res.contains("result"));
    CHECK(png_res["result"]["width"] == 140);
    CHECK(png_res["result"]["height"] == 90);

    const json gif_res = f.call("epub.write.binary", json{{"token", token},
                                                          {"stem", "EPUB/images/cover-gif"},
                                                          {"docId", doc_id},
                                                          {"binaryId", gif_id}});
    REQUIRE(gif_res.contains("result"));
    CHECK(gif_res["result"]["width"] == 8);
    CHECK(gif_res["result"]["height"] == 6);

    const json webp_res = f.call("epub.write.binary", json{{"token", token},
                                                           {"stem", "EPUB/images/cover-webp"},
                                                           {"docId", doc_id},
                                                           {"binaryId", webp_id}});
    REQUIRE(webp_res.contains("result"));
    CHECK(webp_res["result"]["width"] == 8);
    CHECK(webp_res["result"]["height"] == 6);

    REQUIRE(f.call("epub.write.abort", json{{"token", token}}).contains("result"));
}
