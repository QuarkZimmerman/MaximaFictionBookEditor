// Feature 020 (T019): OCR language pack catalog discovery, higher-layer override precedence,
// binary header validation, portable readme staging, and ocr.report / resources.openOcrFolder RPC.
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/core_server.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/resources.hpp>

#include <catch2/catch_test_macros.hpp>
#include <cstdint>
#include <cstring>
#include <fstream>
#include <vector>

using namespace mfbe;
using json = nlohmann::json;

namespace {

// Builds a minimal structurally valid TessdataManager binary header (count = 24, 1 component).
void write_valid_traineddata(const std::filesystem::path& path, std::size_t extra_payload = 128) {
    std::filesystem::create_directories(path.parent_path());
    constexpr std::int32_t kCount = 24;
    constexpr std::int64_t kHeaderSize = 4 + kCount * 8;
    std::vector<unsigned char> buf(static_cast<std::size_t>(kHeaderSize) + extra_payload, 0xAB);
    buf[0] = static_cast<unsigned char>(kCount & 0xFF);
    buf[1] = static_cast<unsigned char>((kCount >> 8) & 0xFF);
    buf[2] = static_cast<unsigned char>((kCount >> 16) & 0xFF);
    buf[3] = static_cast<unsigned char>((kCount >> 24) & 0xFF);
    for (int i = 0; i < kCount; ++i) {
        const std::int64_t off = (i == 0) ? kHeaderSize : -1;
        for (int b = 0; b < 8; ++b) {
            buf[static_cast<std::size_t>(4 + i * 8 + b)] =
                static_cast<unsigned char>((static_cast<std::uint64_t>(off) >> (b * 8)) & 0xFF);
        }
    }
    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char*>(buf.data()), static_cast<std::streamsize>(buf.size()));
}

const ocr::LanguagePack* find_pack(const ocr::CatalogReport& report, const std::string& code) {
    for (const auto& p : report.packs) {
        if (p.code == code) {
            return &p;
        }
    }
    return nullptr;
}

}  // namespace

TEST_CASE("ocr catalog: layered override precedence, validation, osd and passedOver",
          "[ocr][020]") {
    test::TempDir tmp;
    resources::Roots roots;
    roots.user_data = tmp / "user-data";
    roots.portable = tmp / "portable";
    roots.bundled_resources = tmp / "bundled";
    roots.bundled_scripts = tmp / "bundled-scripts";
    roots.settings_ocr = tmp / "custom-ocr";

    // Bundled layer: eng, rus, osd
    write_valid_traineddata(tmp / "bundled" / "ocr" / "eng.traineddata", 100);
    write_valid_traineddata(tmp / "bundled" / "ocr" / "rus.traineddata", 120);
    write_valid_traineddata(tmp / "bundled" / "ocr" / "osd.traineddata", 80);
    test::write_text(tmp / "bundled" / "user-readme" / "ocr.md", "# OCR readme\n");
    test::write_text(tmp / "bundled" / "user-readme" / "data.md", "# Data readme\n");

    // User layer: custom pack ces + empty file + corrupt file + unsupported file + ignored
    // readme/txt
    write_valid_traineddata(tmp / "user-data" / "ocr" / "ces.traineddata", 200);
    test::write_text(tmp / "user-data" / "ocr" / "empty.traineddata", "");
    test::write_text(tmp / "user-data" / "ocr" / "broken.traineddata", std::string(256, '\x7F'));
    test::write_text(tmp / "user-data" / "ocr" / "archive.zip", "PK\x03\x04");
    test::write_text(tmp / "user-data" / "ocr" / "README.md", "user readme");
    test::write_text(tmp / "user-data" / "ocr" / "notes.txt", "ignored txt");

    // Custom (settings) layer: overrides bundled rus with a larger (tessdata_best-sized) file
    write_valid_traineddata(tmp / "custom-ocr" / "rus.traineddata", 900);

    resources::ResourceLayers layers(roots);
    layers.place_readmes();
    CHECK(std::filesystem::exists(tmp / "user-data" / "ocr" / "readme.md"));

    const ocr::CatalogReport report = ocr::build_catalog(layers, (tmp / "custom-ocr").string());

    CHECK(report.osd_available);
    REQUIRE(report.osd_layer.has_value());
    CHECK(*report.osd_layer == resources::LayerName::bundled);
    CHECK_FALSE(report.custom_folder_issue.has_value());
    CHECK(report.active_folder == tmp / "custom-ocr");

    // osd must never appear in user-selectable packs
    CHECK(find_pack(report, "osd") == nullptr);
    REQUIRE(report.packs.size() == 3);

    const auto* eng = find_pack(report, "eng");
    REQUIRE(eng != nullptr);
    CHECK(eng->fb2_lang == "en");
    CHECK(eng->script == "latin");
    CHECK(eng->layer == resources::LayerName::bundled);
    CHECK(eng->bundled);
    CHECK_FALSE(eng->overrides_bundled);

    const auto* rus = find_pack(report, "rus");
    REQUIRE(rus != nullptr);
    CHECK(rus->fb2_lang == "ru");
    CHECK(rus->script == "cyrillic");
    CHECK(rus->layer == resources::LayerName::settings);
    CHECK(rus->bundled);
    CHECK(rus->overrides_bundled);
    CHECK(rus->size_bytes > eng->size_bytes);

    const auto* ces = find_pack(report, "ces");
    REQUIRE(ces != nullptr);
    CHECK(ces->fb2_lang == "cs");
    CHECK(ces->layer == resources::LayerName::user);
    CHECK_FALSE(ces->bundled);
    CHECK_FALSE(ces->overrides_bundled);

    // passedOver flags empty, corrupt, and unsupportedFile, while ignoring README.md and *.txt
    std::map<std::string, std::string> passed;
    for (const auto& item : report.passed_over) {
        passed[item.path.filename().string()] = item.reason;
    }
    CHECK(passed.size() == 3);
    CHECK(passed["empty.traineddata"] == "empty");
    CHECK(passed["broken.traineddata"] == "corrupt");
    CHECK(passed["archive.zip"] == "unsupportedFile");

    // Removing the custom override immediately restores bundled rus
    std::filesystem::remove(tmp / "custom-ocr" / "rus.traineddata");
    const ocr::CatalogReport after = ocr::build_catalog(layers, (tmp / "custom-ocr").string());
    const auto* rus_after = find_pack(after, "rus");
    REQUIRE(rus_after != nullptr);
    CHECK(rus_after->layer == resources::LayerName::bundled);
    CHECK_FALSE(rus_after->overrides_bundled);
}

TEST_CASE("ocr catalog: missing custom folder reports customFolderIssue and portable layer label",
          "[ocr][020]") {
    test::TempDir tmp;
    resources::Roots roots;
    roots.user_data = tmp / "portable" / "user";
    roots.portable = tmp / "portable" / "user";  // portable mode: data dir IS portable dir
    roots.bundled_resources = tmp / "bundled";
    roots.settings_ocr = tmp / "does-not-exist";

    write_valid_traineddata(tmp / "bundled" / "ocr" / "eng.traineddata", 100);
    write_valid_traineddata(tmp / "portable" / "user" / "ocr" / "eng.traineddata", 500);

    resources::ResourceLayers layers(roots);
    const ocr::CatalogReport report = ocr::build_catalog(layers, (tmp / "does-not-exist").string());
    REQUIRE(report.custom_folder_issue.has_value());
    CHECK(*report.custom_folder_issue == "missing");

    const auto* eng = find_pack(report, "eng");
    REQUIRE(eng != nullptr);
    CHECK(eng->layer == resources::LayerName::portable);
    CHECK(eng->overrides_bundled);
}

TEST_CASE("ocr RPC: ocr.report, resources.openOcrFolder and resources.passedOver(ocr)",
          "[ocr][rpc][020]") {
    test::TempDir tmp;
    CoreServerOptions opts;
    opts.port = 0;
    opts.data_dir = (tmp / "data").string();
    opts.test_hooks = true;
    auto server = CoreServer::start(opts);
    REQUIRE(server != nullptr);

    test::WsClient ws;
    REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

    const json info = ws.call("app.info")["result"];
    CHECK(info["apiMinor"].get<int>() >= 18);

    // Bundled 10 packs + osd from MFBE_RESOURCES_SOURCE_DIR
    const json rep = ws.call("ocr.report")["result"];
    CHECK(rep["osdAvailable"] == true);
    CHECK(rep["osdLayer"] == "bundled");
    REQUIRE(rep["packs"].is_array());
    CHECK(rep["packs"].size() >= 10);

    // resources.openOcrFolder creates <Data>/ocr with readme.md and returns its path
    const json opened = ws.call("resources.openOcrFolder")["result"];
    const std::filesystem::path ocr_dir = opened["path"].get<std::string>();
    CHECK(std::filesystem::is_directory(ocr_dir));
    CHECK(std::filesystem::is_regular_file(ocr_dir / "readme.md"));

    // Drop a corrupt file into <Data>/ocr and verify both ocr.report and resources.passedOver
    test::write_text(ocr_dir / "bad.traineddata", "not-tessdata");
    const json po = ws.call("resources.passedOver", json{{"kind", "ocr"}})["result"]["items"];
    REQUIRE(po.size() == 1);
    CHECK(po[0]["kind"] == "ocr");
    CHECK(po[0]["reason"] == "corrupt");
}

namespace {

// Builds a synthetic TessdataManager file containing entries 17 (LSTM), 21 (UNICHARSET), and
// 22 (RECODER) with the exact 28-byte LSTM trailer holding `training_flags` at offset -28.
void write_lstm_traineddata(const std::filesystem::path& path, std::int32_t training_flags) {
    std::filesystem::create_directories(path.parent_path());
    constexpr std::int32_t kCount = 24;
    constexpr std::int64_t kHeaderSize = 4 + kCount * 8;
    constexpr std::size_t kLstmSize = 64;
    constexpr std::size_t kUniSize = 16;
    constexpr std::size_t kRecSize = 16;
    const std::int64_t off_lstm = kHeaderSize;
    const std::int64_t off_uni = off_lstm + static_cast<std::int64_t>(kLstmSize);
    const std::int64_t off_rec = off_uni + static_cast<std::int64_t>(kUniSize);

    std::vector<unsigned char> buf(static_cast<std::size_t>(off_rec) + kRecSize, 0x00);
    auto put_u32 = [&](std::size_t at, std::uint32_t v) {
        buf[at] = static_cast<unsigned char>(v & 0xFFu);
        buf[at + 1] = static_cast<unsigned char>((v >> 8) & 0xFFu);
        buf[at + 2] = static_cast<unsigned char>((v >> 16) & 0xFFu);
        buf[at + 3] = static_cast<unsigned char>((v >> 24) & 0xFFu);
    };
    auto put_i64 = [&](std::size_t at, std::int64_t v) {
        const auto u = static_cast<std::uint64_t>(v);
        for (int b = 0; b < 8; ++b) {
            buf[at + static_cast<std::size_t>(b)] =
                static_cast<unsigned char>((u >> (b * 8)) & 0xFFu);
        }
    };
    put_u32(0, static_cast<std::uint32_t>(kCount));
    for (int i = 0; i < kCount; ++i) {
        std::int64_t off = -1;
        if (i == 17)
            off = off_lstm;
        if (i == 21)
            off = off_uni;
        if (i == 22)
            off = off_rec;
        put_i64(4 + static_cast<std::size_t>(i) * 8, off);
    }
    // training_flags_ sits at the start of the 28-byte trailer at the end of entry 17.
    put_u32(static_cast<std::size_t>(off_uni - 28), static_cast<std::uint32_t>(training_flags));

    std::ofstream out(path, std::ios::binary);
    out.write(reinterpret_cast<const char*>(buf.data()), static_cast<std::streamsize>(buf.size()));
}

}  // namespace

TEST_CASE("ocr capability & importPack: TF_INT_MODE detection, knownPacks, and atomic import",
          "[ocr][rpc][027]") {
    test::TempDir tmp;

    // 1. Binary TF_INT_MODE inspection on synthetic float (0x40), int8 (0x41), and legacy packs.
    const auto float_pack = tmp / "downloads" / "ces (1).traineddata";
    const auto fast_pack = tmp / "downloads" / "heb.traineddata";
    const auto legacy_pack = tmp / "downloads" / "old.traineddata";
    const auto corrupt_pack = tmp / "downloads" / "bad.traineddata";
    write_lstm_traineddata(float_pack, 0x40);
    write_lstm_traineddata(fast_pack, 0x41);
    write_valid_traineddata(legacy_pack, 128);
    test::write_text(corrupt_pack, "not a tessdata file");

    const auto cap_best = ocr::inspect_traineddata_capability(float_pack);
    CHECK(cap_best.model_precision == "best");
    CHECK(cap_best.trainable);

    const auto cap_fast = ocr::inspect_traineddata_capability(fast_pack);
    CHECK(cap_fast.model_precision == "fast");
    CHECK_FALSE(cap_fast.trainable);

    const auto cap_legacy = ocr::inspect_traineddata_capability(legacy_pack);
    CHECK(cap_legacy.model_precision == "legacy");
    CHECK_FALSE(cap_legacy.trainable);

    // 2. Live server: ocr.report exposes precision/trainable on bundled packs + knownPacks.
    CoreServerOptions opts;
    opts.port = 0;
    opts.data_dir = (tmp / "data").string();
    opts.test_hooks = true;
    auto server = CoreServer::start(opts);
    REQUIRE(server != nullptr);

    test::WsClient ws;
    REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

    const json info = ws.call("app.info")["result"];
    CHECK(info["apiMinor"].get<int>() >= 25);

    const json rep = ws.call("ocr.report")["result"];
    REQUIRE(rep["knownPacks"].is_array());
    CHECK(rep["knownPacks"].size() >= 100);
    bool saw_eng_fast = false;
    for (const auto& p : rep["packs"]) {
        if (p["code"] == "eng") {
            saw_eng_fast = (p["modelPrecision"] == "fast" && p["trainable"] == false);
        }
    }
    CHECK(saw_eng_fast);

    // 3. ocr.importPack rejects corrupt pack (1135) and fast-only pack when requireTrainable=true
    // (1136).
    const json err_corrupt = ws.call("ocr.importPack", json{{"sourcePath", corrupt_pack.string()}});
    REQUIRE(err_corrupt.contains("error"));
    CHECK(err_corrupt["error"]["code"] == rpc::codes::kOcrPackInvalid);

    const json err_not_trainable = ws.call(
        "ocr.importPack", json{{"sourcePath", fast_pack.string()}, {"requireTrainable", true}});
    REQUIRE(err_not_trainable.contains("error"));
    CHECK(err_not_trainable["error"]["code"] == rpc::codes::kOcrPackNotTrainable);

    // 4. Import float pack "ces (1).traineddata" -> normalizes stem to "ces", copies to user OCR
    // folder, reports trainable=true, and auto-enables in Settings.
    const json imported = ws.call(
        "ocr.importPack", json{{"sourcePath", float_pack.string()}, {"requireTrainable", true}});
    REQUIRE(imported.contains("result"));
    CHECK(imported["result"]["code"] == "ces");
    CHECK(imported["result"]["modelPrecision"] == "best");
    CHECK(imported["result"]["trainable"] == true);
    CHECK(imported["result"]["enabled"] == true);
    const std::filesystem::path installed = imported["result"]["installedPath"].get<std::string>();
    CHECK(std::filesystem::is_regular_file(installed));
    CHECK(installed.string().find((tmp / "data").string()) == 0);

    const json settings = ws.call("settings.get")["result"];
    const auto& enabled_langs = settings["ocr"]["enabledLanguages"];
    CHECK(std::find(enabled_langs.begin(), enabled_langs.end(), "ces") != enabled_langs.end());

    // 5. Importing the same code without overwrite=true returns 1137 kOcrPackExists; overwrite=true
    // succeeds.
    const json exists_err =
        ws.call("ocr.importPack", json{{"sourcePath", float_pack.string()}, {"overwrite", false}});
    REQUIRE(exists_err.contains("error"));
    CHECK(exists_err["error"]["code"] == rpc::codes::kOcrPackExists);

    const json overwritten =
        ws.call("ocr.importPack", json{{"sourcePath", float_pack.string()}, {"overwrite", true}});
    REQUIRE(overwritten.contains("result"));
    CHECK(overwritten["result"]["code"] == "ces");
}
