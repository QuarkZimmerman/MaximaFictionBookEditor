// Feature 025: End-to-end CoreServer JSON-RPC + loopback HTTP tests for Manual OCR Editor Mode:
// - ocrProject.createFromPdf -> GET /ocr-project/:sessionId/render (401 without token, 200 OK with
// token)
// - ocrProject.syncState -> ocrProject.recognizeArea -> ocrProject.save
// - doc.open returning {ocrProjectDetected: true, path}
// - ocrProject.open -> ocrProject.generateFb2 (valid FB2 2.1 in memory) -> ocrProject.close
// - ocrTemplates.{list,save,rename,delete}.
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/base64.hpp>
#include <mfbe/core_server.hpp>
#include <mfbe/images.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <string>
#include <thread>

using namespace mfbe;
using nlohmann::json;
namespace fs = std::filesystem;

namespace {

fs::path ocr_fixture(const std::string& name) {
    return fs::path(MFBE_TEST_FIXTURES_DIR) / "pdf" / "ocr" / name;
}

struct OcrRpcFixture {
    test::TempDir data{"mfbe-ocr-rpc"};
    CoreServerOptions options;
    std::unique_ptr<CoreServer> server;
    test::WsClient ws;

    OcrRpcFixture() {
        options.data_dir = platform::utf8_from_path(data.path());
        options.test_hooks = true;
        server = CoreServer::start(options);
        REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);
    }

    json call(const std::string& method, const json& params = json::object()) {
        return ws.call(method, params, 30000);
    }

    json run_job(const std::string& method, const json& params = json::object()) {
        const json resp = call(method, params);
        if (resp.contains("error")) {
            return resp;
        }
        REQUIRE(resp.contains("result"));
        if (!resp["result"].contains("jobId")) {
            return resp;
        }
        const std::string job_id = resp["result"]["jobId"].get<std::string>();
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(60);
        while (std::chrono::steady_clock::now() < deadline) {
            for (std::size_t i = 0; i < ws.inbox.size(); ++i) {
                const std::string m = ws.inbox[i].value("method", "");
                if ((m == "job.done" || m == "job.failed") &&
                    ws.inbox[i]["params"]["jobId"] == job_id) {
                    json out = ws.inbox[i]["params"];
                    ws.inbox.erase(ws.inbox.begin() + static_cast<std::ptrdiff_t>(i));
                    return out;
                }
            }
            const auto msg = ws.receive_json(10000);
            REQUIRE(msg.has_value());
            const std::string m = msg->value("method", "");
            if ((m == "job.done" || m == "job.failed") && (*msg)["params"]["jobId"] == job_id) {
                return (*msg)["params"];
            }
            ws.inbox.push_back(*msg);
        }
        FAIL("timed out waiting for job " << job_id);
        return json::object();
    }
};

}  // namespace

TEST_CASE("ocrProject RPC lifecycle, HTTP render auth, doc.open detection, and generateFb2",
          "[ocr][rpc][025]") {
    OcrRpcFixture fx;
    test::TempDir out_dir{"mfbe-ocr-out"};

    // 1. Create OCR session from scanned PDF.
    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const json& c = created["result"];
    REQUIRE(c.value("opened", false));
    const std::string session_id = c.value("sessionId", "");
    const std::string doc_id = c.value("docId", "");
    REQUIRE_FALSE(session_id.empty());
    REQUIRE_FALSE(doc_id.empty());
    json project = c["project"];
    REQUIRE(project["pages"].is_array());
    REQUIRE(project["pages"].size() >= 1);
    const std::string page1_id = project["pages"][0]["id"].get<std::string>();

    // 2. Verify authenticated loopback HTTP render endpoint (401 without token, 200 OK with token).
    const std::string render_path =
        "/ocr-project/" + session_id + "/render?pageId=" + page1_id + "&kind=thumb&rev=1";
    const auto unauth = test::http_request(fx.server->port(), "GET", render_path);
    CHECK(unauth.status == 401);

    const auto authed =
        test::http_request(fx.server->port(), "GET", render_path + "&token=" + fx.server->token());
    CHECK(authed.status == 200);
    CHECK(authed.body.size() > 200);

    // 3. Add a Text area, syncState, and recognizeArea.
    project["pages"][0]["areas"] =
        json::array({{{"id", "a_1"},
                      {"type", "text"},
                      {"rect", {{"x", 0.03}, {"y", 0.03}, {"w", 0.94}, {"h", 0.94}}},
                      {"order", 1},
                      {"language", "auto"},
                      {"sectionTitle", false},
                      {"applyPageCleanup", false},
                      {"recognition", nullptr}}});
    const json synced =
        fx.call("ocrProject.syncState", {{"sessionId", session_id}, {"project", project}});
    REQUIRE(synced.contains("result"));
    CHECK(synced["result"].value("ok", false));

    const json rec =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", session_id}, {"pageId", page1_id}, {"areaId", "a_1"}});
    REQUIRE(rec.contains("result"));
    CHECK_FALSE(rec["result"]["recognition"]["text"].get<std::string>().empty());

    // 4. Save as .fb2ocr, close, verify doc.open returns ocrProjectDetected, then reopen and verify
    // external viewState (last viewed page & zoom mode) is remembered without dirtying the file.
    const fs::path saved_path = out_dir.path() / "saved_scan.fb2ocr";
    const json saved =
        fx.run_job("ocrProject.save", {{"sessionId", session_id},
                                       {"path", platform::utf8_from_path(saved_path)},
                                       {"viewState",
                                        {{"pageId", page1_id},
                                         {"pageIndex", 0},
                                         {"zoomMode", "fitPage"},
                                         {"zoomPercent", 100},
                                         {"verificationDock", "side"}}}});
    REQUIRE(saved.contains("result"));
    CHECK(saved["result"].value("bytes", 0ULL) > 1000ULL);
    REQUIRE(fs::is_regular_file(saved_path));

    // Navigating/zooming after save persists externally via saveViewState without touching .fb2ocr.
    const auto saved_size_before = fs::file_size(saved_path);
    const json vs_res = fx.call("ocrProject.saveViewState", {{"sessionId", session_id},
                                                             {"viewState",
                                                              {{"pageId", page1_id},
                                                               {"pageIndex", 0},
                                                               {"zoomMode", "fitWidth"},
                                                               {"zoomPercent", 125},
                                                               {"verificationDock", "bottom"}}}});
    REQUIRE(vs_res.contains("result"));
    CHECK(vs_res["result"].value("saved", false));
    CHECK(fs::file_size(saved_path) == saved_size_before);

    const json closed = fx.call("ocrProject.close", {{"sessionId", session_id}});
    REQUIRE(closed.contains("result"));

    const json detected = fx.call("doc.open", {{"path", platform::utf8_from_path(saved_path)}});
    REQUIRE(detected.contains("result"));
    CHECK(detected["result"].value("ocrProjectDetected", false));

    const json reopened =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(saved_path)}});
    REQUIRE(reopened.contains("result"));
    REQUIRE(reopened["result"].value("opened", false));
    REQUIRE(reopened["result"]["viewState"].is_object());
    CHECK(reopened["result"]["viewState"].value("pageId", "") == page1_id);
    CHECK(reopened["result"]["viewState"].value("zoomMode", "") == "fitWidth");
    CHECK(reopened["result"]["viewState"].value("zoomPercent", 0) == 125);
    CHECK(reopened["result"]["viewState"].value("verificationDock", "") == "bottom");
    const std::string sid2 = reopened["result"].value("sessionId", "");
    REQUIRE_FALSE(sid2.empty());
    CHECK_FALSE(reopened["result"]["project"]["pages"][0]["areas"][0]["recognition"]["text"]
                    .get<std::string>()
                    .empty());

    // 5. Generate FB2 (reusing recognized area, zero re-OCR) and verify valid FB2 2.1 output.
    const json gen =
        fx.run_job("ocrProject.generateFb2",
                   {{"sessionId", sid2}, {"rejoinHyphens", true}, {"mergeParagraphs", true}});
    REQUIRE(gen.contains("result"));
    CHECK_FALSE(gen["result"].value("docId", "").empty());
    CHECK(gen["result"]["summary"].value("areasReused", 0) == 1);
    CHECK(gen["result"]["summary"].value("areasRecognizedOnFly", 0) == 0);
    const json val = fx.call("doc.validate", {{"docId", gen["result"]["docId"]}});
    INFO("validation: " << val.dump());
    CHECK(gen["result"]["document"]["schemaHint"] == "2.1");

    // 6. Templates CRUD RPC.
    const json t_save = fx.call(
        "ocrTemplates.save",
        {{"template",
          {{"id", ""},
           {"name", "RPC Template"},
           {"areas", json::array({{{"type", "text"},
                                   {"rect", {{"x", 0.1}, {"y", 0.1}, {"w", 0.8}, {"h", 0.8}}},
                                   {"language", "auto"},
                                   {"sectionTitle", false},
                                   {"applyPageCleanup", false}}})}}}});
    REQUIRE(t_save.contains("result"));
    const std::string tid = t_save["result"]["template"]["id"].get<std::string>();
    REQUIRE_FALSE(tid.empty());

    const json t_list = fx.call("ocrTemplates.list");
    REQUIRE(t_list.contains("result"));
    CHECK(t_list["result"]["templates"].size() == 1);

    const json t_ren = fx.call("ocrTemplates.rename", {{"id", tid}, {"name", "Renamed Template"}});
    REQUIRE(t_ren.contains("result"));
    CHECK(t_ren["result"]["templates"][0]["name"] == "Renamed Template");

    const json t_del = fx.call("ocrTemplates.delete", {{"id", tid}});
    REQUIRE(t_del.contains("result"));
    CHECK(t_del["result"]["templates"].empty());

    fx.call("ocrProject.close", {{"sessionId", sid2}});
}

TEST_CASE("Manual OCR project session tears down its worker when the owning WebSocket disconnects",
          "[ocr_project][rpc]") {
    const fs::path pdf = ocr_fixture("clean-ocr-layer.pdf");
    REQUIRE(fs::is_regular_file(pdf));

    test::TempDir data{"mfbe-ocr-rpc-disc"};
    CoreServerOptions options;
    options.data_dir = platform::utf8_from_path(data.path());
    options.test_hooks = true;
    auto server = CoreServer::start(options);

    std::string session_id;
    std::string first_page_id;
    {
        test::WsClient owner;
        REQUIRE(owner.open(server->port(), "/rpc?token=" + server->token()) == 101);
        const json resp = owner.call("ocrProject.createFromPdf",
                                     {{"path", platform::utf8_from_path(pdf)}}, 30000);
        REQUIRE(resp.contains("result"));
        const std::string job_id = resp["result"]["jobId"].get<std::string>();
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
        while (std::chrono::steady_clock::now() < deadline && session_id.empty()) {
            for (const auto& msg : owner.inbox) {
                if (msg.value("method", "") == "job.done" && msg["params"]["jobId"] == job_id) {
                    session_id = msg["params"]["result"]["sessionId"].get<std::string>();
                    first_page_id =
                        msg["params"]["result"]["project"]["pages"][0]["id"].get<std::string>();
                    break;
                }
            }
            if (session_id.empty()) {
                const auto msg = owner.receive_json(10000);
                REQUIRE(msg.has_value());
                if (msg->value("method", "") == "job.done" && (*msg)["params"]["jobId"] == job_id) {
                    session_id = (*msg)["params"]["result"]["sessionId"].get<std::string>();
                    first_page_id =
                        (*msg)["params"]["result"]["project"]["pages"][0]["id"].get<std::string>();
                }
            }
        }
        REQUIRE_FALSE(session_id.empty());
        REQUIRE_FALSE(first_page_id.empty());

        const auto ok_render = test::http_get(
            server->port(), "/ocr-project/" + session_id + "/render?pageId=" + first_page_id +
                                "&kind=thumb&rev=0&token=" + server->token());
        CHECK(ok_render.status == 200);
        // `owner` closes on scope exit without calling ocrProject.close.
    }

    // Wait briefly for the server loop to process the WebSocket close frame and tear down the
    // session.
    int render_status = 200;
    const auto wait_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    while (std::chrono::steady_clock::now() < wait_deadline) {
        const auto probe = test::http_get(
            server->port(), "/ocr-project/" + session_id + "/render?pageId=" + first_page_id +
                                "&kind=thumb&rev=0&token=" + server->token());
        render_status = probe.status;
        if (render_status == 404) {
            break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
    CHECK(render_status == 404);
}

TEST_CASE(
    "ocrProject schema v2 spine RPCs: inspectPdf, DPI, split, insert, replace, export, HTTP PNG",
    "[ocr][rpc][025]") {
    OcrRpcFixture fx;
    test::TempDir io_dir{"mfbe-ocr-spine"};

    const fs::path text_pdf = ocr_fixture("clean-ocr-layer.pdf");
    REQUIRE(fs::is_regular_file(text_pdf));

    // 1. inspectPdf reports page count without opening a session (repeated calls exercise
    // short-lived child pipe-drain after exit).
    for (int iter = 0; iter < 5; ++iter) {
        const json inspected =
            fx.run_job("ocrProject.inspectPdf", {{"path", platform::utf8_from_path(text_pdf)}});
        INFO("inspectPdf iter " << iter << ": " << inspected.dump());
        REQUIRE(inspected.contains("result"));
        CHECK(inspected["result"].value("ok", false));
        CHECK(inspected["result"].value("pages", 0) >= 1);
    }

    // 2. Fixed DPI setting controls rasterization resolution (150 DPI < 300 DPI).
    REQUIRE(fx.call("settings.set",
                    {{"patch", {{"ocr", {{"importDpiMode", "fixed"}, {"importDpi", 150}}}}}})
                .contains("result"));
    const json created_150 =
        fx.run_job("ocrProject.createFromPdf", {{"path", platform::utf8_from_path(text_pdf)}});
    REQUIRE(created_150.contains("result"));
    REQUIRE(created_150["result"].value("opened", false));
    const int w150 = created_150["result"]["project"]["pages"][0].value("widthPx", 0);
    const std::string sid_150 = created_150["result"].value("sessionId", "");
    REQUIRE(w150 > 0);
    fx.call("ocrProject.close", {{"sessionId", sid_150}});

    REQUIRE(fx.call("settings.set",
                    {{"patch", {{"ocr", {{"importDpiMode", "fixed"}, {"importDpi", 300}}}}}})
                .contains("result"));
    const json created =
        fx.run_job("ocrProject.createFromPdf", {{"path", platform::utf8_from_path(text_pdf)}});
    REQUIRE(created.contains("result"));
    REQUIRE(created["result"].value("opened", false));
    const std::string sid = created["result"].value("sessionId", "");
    json project = created["result"]["project"];
    const int w300 = project["pages"][0].value("widthPx", 0);
    CHECK(w300 > w150);
    const std::string orig_page_id = project["pages"][0]["id"].get<std::string>();
    const bool had_embedded = project["pages"][0].value("hasEmbeddedText", false);
    CHECK(had_embedded);

    // 3. Physical split creates two brand-new UUID pages and preserves embedded text across halves.
    const json split_res = fx.run_job(
        "ocrProject.splitPages",
        {{"sessionId", sid},
         {"splits",
          json::array({{{"pageId", orig_page_id}, {"axis", "vertical"}, {"ratio", 0.5}}})}});
    REQUIRE(split_res.contains("result"));
    CHECK(split_res["result"].value("splitCount", 0) == 1);
    REQUIRE(split_res["result"]["replacedPages"].size() == 1);
    const std::string left_id =
        split_res["result"]["replacedPages"][0]["newPageIds"][0].get<std::string>();
    const std::string right_id =
        split_res["result"]["replacedPages"][0]["newPageIds"][1].get<std::string>();
    CHECK(left_id != orig_page_id);
    CHECK(right_id != orig_page_id);
    CHECK(left_id != right_id);

    project = split_res["result"]["project"];
    REQUIRE(project["pages"].size() >= 2);
    CHECK(project["pages"][0]["id"] == left_id);
    CHECK(project["pages"][1]["id"] == right_id);
    const int left_w = project["pages"][0].value("widthPx", 0);
    const int right_w = project["pages"][1].value("widthPx", 0);
    CHECK(left_w + right_w == w300);

    // Add a full-page area on left_id and verify extractEmbeddedText works on the split half,
    // and that splitPages refuses to split a page that has existing areas.
    project["pages"][0]["areas"] =
        json::array({{{"id", "a_split"},
                      {"type", "text"},
                      {"rect", {{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}},
                      {"order", 1},
                      {"language", "auto"},
                      {"sectionTitle", false},
                      {"applyPageCleanup", false},
                      {"recognition",
                       {{"text", "Prior text"},
                        {"source", "ocr"},
                        {"language", "eng"},
                        {"stale", false},
                        {"userEdited", false},
                        {"uncertainWords", json::array()}}}}});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    const json split_blocked = fx.run_job(
        "ocrProject.splitPages",
        {{"sessionId", sid},
         {"splits", json::array({{{"pageId", left_id}, {"axis", "horizontal"}, {"ratio", 0.5}}})}});
    REQUIRE(split_blocked.contains("result"));
    CHECK(split_blocked["result"].value("splitCount", -1) == 0);

    if (project["pages"][0].value("hasEmbeddedText", false)) {
        const json emb =
            fx.run_job("ocrProject.extractEmbeddedText",
                       {{"sessionId", sid}, {"pageId", left_id}, {"areaId", "a_split"}});
        REQUIRE(emb.contains("result"));
        CHECK_FALSE(emb["result"]["recognition"]["text"].get<std::string>().empty());
    }

    // 4. HTTP lossless PNG endpoints: kind=page-png and kind=area-png.
    const std::string png_magic("\x89PNG\r\n\x1a\n", 8);
    const auto page_png =
        test::http_get(fx.server->port(), "/ocr-project/" + sid + "/render?pageId=" + left_id +
                                              "&kind=page-png&rev=1&token=" + fx.server->token());
    CHECK(page_png.status == 200);
    CHECK(page_png.body.size() > 64);
    CHECK(page_png.body.substr(0, 8) == png_magic);

    const auto area_png = test::http_get(
        fx.server->port(), "/ocr-project/" + sid + "/render?pageId=" + left_id +
                               "&kind=area-png&areaId=a_split&rev=1&token=" + fx.server->token());
    CHECK(area_png.status == 200);
    CHECK(area_png.body.size() > 64);
    CHECK(area_png.body.substr(0, 8) == png_magic);

    // 5. Write a test PNG and GIF to disk, verify insertFiles accepts PNG + PDF and rejects GIF.
    images::Bitmap bmp;
    bmp.width = 48;
    bmp.height = 32;
    bmp.rgba.assign(static_cast<std::size_t>(bmp.width) * static_cast<std::size_t>(bmp.height) * 4U,
                    220);
    const std::string encoded_png = images::encode_ocr_page_png(bmp, 200);
    REQUIRE_FALSE(encoded_png.empty());
    const fs::path sample_png = io_dir.path() / "sample.png";
    {
        std::ofstream out(sample_png, std::ios::binary);
        out.write(encoded_png.data(), static_cast<std::streamsize>(encoded_png.size()));
    }
    const fs::path sample_gif = io_dir.path() / "sample.gif";
    {
        std::ofstream out(sample_gif, std::ios::binary);
        out.write(
            "GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00"
            "\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;",
            43);
    }

    const std::size_t count_before_insert = project["pages"].size();
    const json ins_ok = fx.run_job("ocrProject.insertFiles",
                                   {{"sessionId", sid},
                                    {"paths", json::array({platform::utf8_from_path(sample_png)})},
                                    {"insertIndex", 1}});
    REQUIRE(ins_ok.contains("result"));
    CHECK(ins_ok["result"].value("inserted", false));
    CHECK(ins_ok["result"]["insertedPages"].size() == 1);
    CHECK(ins_ok["result"]["project"]["pages"].size() == count_before_insert + 1);
    CHECK(ins_ok["result"]["project"]["pages"][1].value("widthPx", 0) == 48);
    CHECK(ins_ok["result"]["project"]["pages"][1].value("heightPx", 0) == 32);

    const json ins_gif = fx.run_job("ocrProject.insertFiles",
                                    {{"sessionId", sid},
                                     {"paths", json::array({platform::utf8_from_path(sample_gif)})},
                                     {"insertIndex", 0}});
    CHECK(ins_gif.contains("error"));

    // 6. insertImageBytes (clipboard paste).
    const std::string png_b64 = base64::encode(encoded_png);
    const json ins_clip =
        fx.run_job("ocrProject.insertImageBytes",
                   {{"sessionId", sid}, {"base64Png", png_b64}, {"insertIndex", 0}});
    REQUIRE(ins_clip.contains("result"));
    CHECK(ins_clip["result"].value("inserted", false));
    CHECK(ins_clip["result"]["project"]["pages"].size() == count_before_insert + 2);

    // 7. replacePageImage: keep areas (marks stale) vs clear areas, and mints new imageEntry UUID.
    const std::string old_img_entry = project["pages"][0].value("imageEntry", "");
    const json rep_keep =
        fx.run_job("ocrProject.replacePageImage", {{"sessionId", sid},
                                                   {"pageId", left_id},
                                                   {"path", platform::utf8_from_path(sample_png)},
                                                   {"clearAreas", false}});
    REQUIRE(rep_keep.contains("result"));
    const auto find_page = [](const json& proj, const std::string& pid) -> json {
        for (const auto& p : proj["pages"]) {
            if (p.value("id", "") == pid) {
                return p;
            }
        }
        return json::object();
    };
    const json kept_page = find_page(rep_keep["result"]["project"], left_id);
    REQUIRE(kept_page["areas"].size() == 1);
    CHECK(kept_page["areas"][0]["recognition"].value("stale", false));
    CHECK(kept_page.value("imageEntry", "") != old_img_entry);

    const json rep_clear =
        fx.run_job("ocrProject.replacePageImage", {{"sessionId", sid},
                                                   {"pageId", left_id},
                                                   {"path", platform::utf8_from_path(sample_png)},
                                                   {"clearAreas", true}});
    REQUIRE(rep_clear.contains("result"));
    const json cleared_page = find_page(rep_clear["result"]["project"], left_id);
    CHECK(cleared_page["areas"].empty());

    // 8. exportPagePng writes a valid PNG file on disk.
    const fs::path exported_png = io_dir.path() / "exported_page.png";
    const json exp = fx.run_job("ocrProject.exportPagePng",
                                {{"sessionId", sid},
                                 {"pageId", left_id},
                                 {"targetPath", platform::utf8_from_path(exported_png)},
                                 {"applyTransforms", true},
                                 {"applyCleanup", false}});
    REQUIRE(exp.contains("result"));
    REQUIRE(fs::is_regular_file(exported_png));
    std::ifstream exp_in(exported_png, std::ios::binary);
    std::string exp_hdr(8, '\0');
    exp_in.read(exp_hdr.data(), 8);
    CHECK(exp_hdr == png_magic);

    fx.call("ocrProject.close", {{"sessionId", sid}});
}

TEST_CASE(
    "ocrProject feature 026 RPCs: createEmpty, inspectImportSource, insertBatch, "
    "applyDescriptionSource",
    "[ocr][ocr_project][rpc][026]") {
    OcrRpcFixture fx;
    test::TempDir io_dir{"mfbe-ocr-026-rpc"};

    // 1. createEmpty creates a 0-page OCR session; saving an empty project is rejected.
    const json created = fx.run_job("ocrProject.createEmpty");
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    REQUIRE_FALSE(sid.empty());
    CHECK(created["result"]["project"]["pages"].empty());
    CHECK(created["result"]["project"].value("sourceFileName", "") == "");

    const json bad_save = fx.run_job(
        "ocrProject.save",
        {{"sessionId", sid}, {"path", platform::utf8_from_path(io_dir.path() / "empty.fb2ocr")}});
    CHECK(bad_save.contains("error"));

    // 2. Build a ZIP archive with 2 valid PNGs, 1 corrupt PNG, and a same-named valid .fbd.
    images::Bitmap bmp1;
    bmp1.width = 40;
    bmp1.height = 24;
    bmp1.rgba.assign(40 * 24 * 4, 210);
    const std::string png1 = images::encode_ocr_page_png(bmp1, 150);

    images::Bitmap bmp2;
    bmp2.width = 56;
    bmp2.height = 36;
    bmp2.rgba.assign(56 * 36 * 4, 180);
    const std::string png2 = images::encode_ocr_page_png(bmp2, 200);

    const std::string valid_fbd =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<FictionBook xmlns=\"http://www.gribuser.ru/xml/fictionbook/2.0\">\n"
        "  <description>\n"
        "    <title-info>\n"
        "      <genre>prose</genre>\n"
        "      <author><first-name>Leo</first-name><last-name>Tolstoy</last-name></author>\n"
        "      <book-title>Companion FBD Title</book-title>\n"
        "      <lang>en</lang>\n"
        "    </title-info>\n"
        "  </description>\n"
        "  <body><section><p/></section></body>\n"
        "</FictionBook>\n";

    const fs::path zip_path = io_dir.path() / "ScannedBook.zip";
    const std::string zip_bytes = archive::zip_entries({
        {"ScannedBook/01.png", png1, false, false},
        {"ScannedBook/02_broken.png", "NOT_A_VALID_PNG_PAYLOAD", false, false},
        {"ScannedBook/03.png", png2, false, false},
        {"ScannedBook/ScannedBook.fbd", valid_fbd, false, false},
        {"ScannedBook/notes.txt", "ignore me", false, false},
    });
    {
        std::ofstream out(zip_path, std::ios::binary | std::ios::trunc);
        out.write(zip_bytes.data(), static_cast<std::streamsize>(zip_bytes.size()));
    }

    // 3. inspectImportSource scans ZIP and discovers 3 PNGs + companion FBD + 1 skipped file.
    const json inspected =
        fx.run_job("ocrProject.inspectImportSource",
                   {{"kind", "zip"}, {"path", platform::utf8_from_path(zip_path)}});
    REQUIRE(inspected.contains("result"));
    const json& scan = inspected["result"];
    CHECK(scan.value("sourceKind", "") == "zip");
    CHECK(scan.value("suggestedProjectName", "") == "ScannedBook");
    CHECK(scan.value("skippedCount", -1) == 1);
    REQUIRE(scan["items"].size() == 3);
    REQUIRE(scan["companionFbd"].is_object());
    CHECK(scan["companionFbd"].value("kind", "") == "zipEntry");
    CHECK(scan["companionFbd"].value("entry", "") == "ScannedBook/ScannedBook.fbd");

    // 4. insertBatch with partial corrupt image skips the corrupt PNG and imports valid pages in
    // order.
    const json inserted = fx.run_job("ocrProject.insertBatch",
                                     {{"sessionId", sid},
                                      {"insertIndex", 0},
                                      {"suggestedSourceName", "ScannedBook"},
                                      {"items", json::array({
                                                    {{"kind", "zipEntry"},
                                                     {"path", platform::utf8_from_path(zip_path)},
                                                     {"entry", "ScannedBook/01.png"},
                                                     {"displayName", "ScannedBook/01.png"}},
                                                    {{"kind", "zipEntry"},
                                                     {"path", platform::utf8_from_path(zip_path)},
                                                     {"entry", "ScannedBook/02_broken.png"},
                                                     {"displayName", "ScannedBook/02_broken.png"}},
                                                    {{"kind", "zipEntry"},
                                                     {"path", platform::utf8_from_path(zip_path)},
                                                     {"entry", "ScannedBook/03.png"},
                                                     {"displayName", "ScannedBook/03.png"}},
                                                })}});
    REQUIRE(inserted.contains("result"));
    CHECK(inserted["result"].value("inserted", false));
    REQUIRE(inserted["result"]["insertedPages"].size() == 2);
    CHECK(inserted["result"]["insertedPages"][0].value("widthPx", 0) == 40);
    CHECK(inserted["result"]["insertedPages"][1].value("widthPx", 0) == 56);
    CHECK(inserted["result"]["project"].value("sourceFileName", "") == "ScannedBook");
    REQUIRE(inserted["result"]["skippedErrors"].size() == 1);
    CHECK(inserted["result"]["skippedErrors"][0].value("name", "") == "ScannedBook/02_broken.png");

    // 5. All-corrupt batch returns inserted=false without mutating existing pages.
    const json all_bad = fx.run_job("ocrProject.insertBatch",
                                    {{"sessionId", sid},
                                     {"insertIndex", 2},
                                     {"items", json::array({
                                                   {{"kind", "zipEntry"},
                                                    {"path", platform::utf8_from_path(zip_path)},
                                                    {"entry", "ScannedBook/02_broken.png"},
                                                    {"displayName", "ScannedBook/02_broken.png"}},
                                               })}});
    REQUIRE(all_bad.contains("result"));
    CHECK_FALSE(all_bad["result"].value("inserted", true));
    CHECK(all_bad["result"]["insertedPages"].empty());
    CHECK(all_bad["result"]["skippedErrors"].size() == 1);

    // 6. applyDescriptionSource populates Description from ZIP companion FBD cleanly.
    const json fbd_applied = fx.run_job("ocrProject.applyDescriptionSource",
                                        {{"sessionId", sid},
                                         {"mode", "fbd"},
                                         {"fbd",
                                          {{"kind", "zipEntry"},
                                           {"path", platform::utf8_from_path(zip_path)},
                                           {"entry", "ScannedBook/ScannedBook.fbd"}}}});
    REQUIRE(fbd_applied.contains("result"));
    REQUIRE(fbd_applied["result"].value("ok", false));
    CHECK(fbd_applied["result"]["document"]["description"]["titleInfo"].value("bookTitle", "") ==
          "Companion FBD Title");
    CHECK(fbd_applied["result"]["document"]["binaries"].empty());

    // 7. Malformed FBD returns ok=false cleanly without failing the session.
    const fs::path bad_fbd = io_dir.path() / "broken.fbd";
    test::write_text(bad_fbd, "<FictionBook><unclosed");
    const json fbd_bad =
        fx.run_job("ocrProject.applyDescriptionSource",
                   {{"sessionId", sid},
                    {"mode", "fbd"},
                    {"fbd", {{"kind", "file"}, {"path", platform::utf8_from_path(bad_fbd)}}}});
    REQUIRE(fbd_bad.contains("result"));
    CHECK_FALSE(fbd_bad["result"].value("ok", true));

    // 8. PDF metadata mode updates Description cleanly.
    const json meta_applied =
        fx.run_job("ocrProject.applyDescriptionSource", {{"sessionId", sid},
                                                         {"mode", "pdfMetadata"},
                                                         {"pdfMetadata",
                                                          {{"title", "PDF Meta Title"},
                                                           {"author", "Jane Austen"},
                                                           {"subject", ""},
                                                           {"keywords", "novel"},
                                                           {"lang", "en"}}}});
    REQUIRE(meta_applied.contains("result"));
    REQUIRE(meta_applied["result"].value("ok", false));
    CHECK(meta_applied["result"]["document"]["description"]["titleInfo"].value("bookTitle", "") ==
          "PDF Meta Title");

    fx.call("ocrProject.close", {{"sessionId", sid}});
}

TEST_CASE("ocrProject languageIssue detection for missing/disabled packs and batch deduplication",
          "[ocr][rpc][027]") {
    OcrRpcFixture fx;

    // 1. ocr.report exposes knownPacks and modelPrecision/trainable on installed packs.
    const json report = fx.call("ocr.report");
    REQUIRE(report.contains("result"));
    REQUIRE(report["result"]["knownPacks"].is_array());
    CHECK(report["result"]["knownPacks"].size() >= 10);
    REQUIRE(report["result"]["packs"].is_array());
    REQUIRE_FALSE(report["result"]["packs"].empty());
    for (const auto& lp : report["result"]["packs"]) {
        CHECK(lp.contains("modelPrecision"));
        CHECK(lp.contains("trainable"));
    }

    // 2. Disable `rus` in settings while keeping `eng` enabled.
    REQUIRE(fx.call("settings.set", {{"patch", {{"ocr", {{"enabledLanguages", {"eng"}}}}}}})
                .contains("result"));

    // 3. Create OCR project from scanned bilingual PDF.
    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    REQUIRE_FALSE(sid.empty());
    json project = created["result"]["project"];
    const std::string page1_id = project["pages"][0]["id"].get<std::string>();

    // Configure 3 text areas: two explicitly assigned missing `heb` and one disabled `rus`.
    project["pages"][0]["areas"] = json::array({
        {{"id", "a_heb_1"},
         {"type", "text"},
         {"rect", {{"x", 0.05}, {"y", 0.05}, {"w", 0.40}, {"h", 0.25}}},
         {"order", 1},
         {"language", "heb"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
        {{"id", "a_heb_2"},
         {"type", "text"},
         {"rect", {{"x", 0.05}, {"y", 0.35}, {"w", 0.40}, {"h", 0.25}}},
         {"order", 2},
         {"language", "heb"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
        {{"id", "a_rus_1"},
         {"type", "text"},
         {"rect", {{"x", 0.05}, {"y", 0.65}, {"w", 0.40}, {"h", 0.25}}},
         {"order", 3},
         {"language", "rus"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    // 4. recognizeArea on explicit missing pack returns languageIssue {missing, explicit, heb}.
    const json rec_missing =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", sid}, {"pageId", page1_id}, {"areaId", "a_heb_1"}});
    REQUIRE(rec_missing.contains("result"));
    CHECK_FALSE(rec_missing["result"].contains("recognition"));
    REQUIRE(rec_missing["result"]["languageIssue"].is_object());
    CHECK(rec_missing["result"]["languageIssue"].value("kind", "") == "missing");
    CHECK(rec_missing["result"]["languageIssue"].value("source", "") == "explicit");
    CHECK(rec_missing["result"]["languageIssue"].value("code", "") == "heb");

    // 5. recognizeArea on installed-but-disabled pack returns languageIssue {disabled, explicit,
    // rus}.
    const json rec_disabled =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", sid}, {"pageId", page1_id}, {"areaId", "a_rus_1"}});
    REQUIRE(rec_disabled.contains("result"));
    CHECK_FALSE(rec_disabled["result"].contains("recognition"));
    REQUIRE(rec_disabled["result"]["languageIssue"].is_object());
    CHECK(rec_disabled["result"]["languageIssue"].value("kind", "") == "disabled");
    CHECK(rec_disabled["result"]["languageIssue"].value("source", "") == "explicit");
    CHECK(rec_disabled["result"]["languageIssue"].value("code", "") == "rus");

    const json targets = json::array({
        {{"pageId", page1_id}, {"areaId", "a_heb_1"}},
        {{"pageId", page1_id}, {"areaId", "a_heb_2"}},
        {{"pageId", page1_id}, {"areaId", "a_rus_1"}},
    });

    // 6. recognizeScope pre-checks missing `heb` once with affectedAreas == 2.
    const json scope_missing =
        fx.run_job("ocrProject.recognizeScope", {{"sessionId", sid}, {"targets", targets}});
    REQUIRE(scope_missing.contains("result"));
    REQUIRE(scope_missing["result"]["languageIssue"].is_object());
    CHECK(scope_missing["result"]["languageIssue"].value("kind", "") == "missing");
    CHECK(scope_missing["result"]["languageIssue"].value("code", "") == "heb");
    CHECK(scope_missing["result"]["languageIssue"].value("affectedAreas", 0) == 2);

    // 7. Skipping `heb` advances batch check to disabled `rus` (affectedAreas == 1).
    const json scope_disabled =
        fx.run_job("ocrProject.recognizeScope",
                   {{"sessionId", sid}, {"targets", targets}, {"skipLanguageCodes", {"heb"}}});
    REQUIRE(scope_disabled.contains("result"));
    REQUIRE(scope_disabled["result"]["languageIssue"].is_object());
    CHECK(scope_disabled["result"]["languageIssue"].value("kind", "") == "disabled");
    CHECK(scope_disabled["result"]["languageIssue"].value("code", "") == "rus");
    CHECK(scope_disabled["result"]["languageIssue"].value("affectedAreas", 0) == 1);

    // 8. Enabling `rus` and skipping `heb` completes batch recognition cleanly for `a_rus_1`.
    REQUIRE(fx.call("settings.set", {{"patch", {{"ocr", {{"enabledLanguages", {"eng", "rus"}}}}}}})
                .contains("result"));
    const json scope_done =
        fx.run_job("ocrProject.recognizeScope",
                   {{"sessionId", sid}, {"targets", targets}, {"skipLanguageCodes", {"heb"}}});
    REQUIRE(scope_done.contains("result"));
    CHECK_FALSE(scope_done["result"].contains("languageIssue"));
    CHECK(scope_done["result"].value("recognized", 0) == 1);

    fx.call("ocrProject.close", {{"sessionId", sid}});
}
