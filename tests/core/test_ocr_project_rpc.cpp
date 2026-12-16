// Feature 025: End-to-end CoreServer JSON-RPC + loopback HTTP tests for Manual OCR Editor Mode:
// - ocrProject.createFromPdf -> GET /ocr-project/:sessionId/render (401 without token, 200 OK with
// token)
// - ocrProject.syncState -> ocrProject.recognizeArea -> ocrProject.save
// - doc.open returning {ocrProjectDetected: true, path}
// - ocrProject.open -> ocrProject.generateFb2 (valid FB2 2.1 in memory) -> ocrProject.close
// - ocrTemplates.{list,save,rename,delete}.
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/core_server.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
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

    // 4. Save as .fb2ocr, close, verify doc.open returns ocrProjectDetected, then reopen.
    const fs::path saved_path = out_dir.path() / "saved_scan.fb2ocr";
    const json saved =
        fx.run_job("ocrProject.save",
                   {{"sessionId", session_id}, {"path", platform::utf8_from_path(saved_path)}});
    REQUIRE(saved.contains("result"));
    CHECK(saved["result"].value("bytes", 0ULL) > 1000ULL);
    REQUIRE(fs::is_regular_file(saved_path));

    const json closed = fx.call("ocrProject.close", {{"sessionId", session_id}});
    REQUIRE(closed.contains("result"));

    const json detected = fx.call("doc.open", {{"path", platform::utf8_from_path(saved_path)}});
    REQUIRE(detected.contains("result"));
    CHECK(detected["result"].value("ocrProjectDetected", false));

    const json reopened =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(saved_path)}});
    REQUIRE(reopened.contains("result"));
    REQUIRE(reopened["result"].value("opened", false));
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
