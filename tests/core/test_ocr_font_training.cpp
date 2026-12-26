// Feature 027 (T031, T035): Integration tests for Custom Font Training, .fb2ocr v3 format,
// v2 backward-compatibility upgrade signal, >v3 rejection (1129), line extraction, unicharset
// validation, real LSTMTrainer execution (train, stop-best, cancel, Iteration 2 continuation),
// in-session Undo (restoreFontModel), and Export / Install to OCR Folder.
#include "ocr_project/ocr_project_worker.hpp"
#include "pdf/import/reader_process.hpp"
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/core_server.hpp>
#include <mfbe/images.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <set>
#include <string>
#include <vector>

using namespace mfbe;
using namespace mfbe::ocr_project;
using nlohmann::json;
namespace fs = std::filesystem;

namespace {

fs::path ocr_fixture(const std::string& name) {
    return fs::path(MFBE_TEST_FIXTURES_DIR) / "pdf" / "ocr" / name;
}

fs::path bundled_ocr_pack(const std::string& filename) {
    return fs::path(MFBE_RESOURCES_SOURCE_DIR) / "ocr" / filename;
}

// Copies a valid `.traineddata` and flips bit 0 (`TF_INT_MODE`) of the LSTM 28-byte trailer so
// `inspect_traineddata_capability()` classifies it as a compact non-trainable (`fast`) model.
void synthesize_fast_flagged_pack(const fs::path& src_pack, const fs::path& dst_pack) {
    std::string bytes = atomic_file::read_file(src_pack);
    REQUIRE(bytes.size() > 256);
    auto u8 = [&](std::size_t off) -> unsigned char {
        return static_cast<unsigned char>(bytes[off]);
    };
    const std::int32_t count = static_cast<std::int32_t>(
        static_cast<std::uint32_t>(u8(0)) | (static_cast<std::uint32_t>(u8(1)) << 8) |
        (static_cast<std::uint32_t>(u8(2)) << 16) | (static_cast<std::uint32_t>(u8(3)) << 24));
    REQUIRE(count > 17);
    auto read_le64 = [&](std::size_t off) -> std::int64_t {
        std::uint64_t v = 0;
        for (int i = 0; i < 8; ++i) {
            v |= static_cast<std::uint64_t>(u8(off + static_cast<std::size_t>(i))) << (i * 8);
        }
        return static_cast<std::int64_t>(v);
    };
    std::int64_t lstm_end = static_cast<std::int64_t>(bytes.size());
    for (std::int32_t i = 18; i < count; ++i) {
        const std::int64_t off = read_le64(4u + static_cast<std::size_t>(i) * 8u);
        if (off >= 0) {
            lstm_end = off;
            break;
        }
    }
    REQUIRE(lstm_end >= 28);
    bytes[static_cast<std::size_t>(lstm_end - 28)] = static_cast<char>(
        static_cast<unsigned char>(bytes[static_cast<std::size_t>(lstm_end - 28)]) | 1u);
    atomic_file::write_atomic(dst_pack, bytes);
}

// Synthesizes a tiny genuine full-precision float `.traineddata` offline using the test hook in
// `mfbe-pdf-reader`, inheriting the bundled English unicharset/recoder.
void synthesize_trainable_pack(const fs::path& base_pack, const fs::path& output_pack) {
    const fs::path reader = pdf_import::find_reader();
    REQUIRE_FALSE(reader.empty());
    pdf_import::ReaderOptions opts;
    opts.reader = reader;
    opts.folder = output_pack;
    opts.max_memory_mb = 512;
    opts.silence_timeout = std::chrono::seconds(30);
    opts.extra_args = {"--test-make-trainable-model", platform::utf8_from_path(base_pack)};
    std::string err;
    auto proc = pdf_import::ReaderProcess::start(opts, err);
    REQUIRE(proc != nullptr);
    std::string line;
    bool created = false;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
    while (std::chrono::steady_clock::now() < deadline) {
        if (!proc->next_event(line, std::chrono::milliseconds(100))) {
            if (proc->end() != pdf_import::ReaderEnd::running) {
                break;
            }
            continue;
        }
        const auto ev = json::parse(line, nullptr, false);
        if (ev.is_object() && ev.value("event", "") == "created") {
            created = true;
            break;
        }
    }
    proc->kill();
    REQUIRE(created);
    REQUIRE(fs::is_regular_file(output_pack));
}

struct FontTrainingRpcFixture {
    test::TempDir data{"mfbe-ocr-train-rpc"};
    CoreServerOptions options;
    std::unique_ptr<CoreServer> server;
    test::WsClient ws;

    FontTrainingRpcFixture() {
        options.data_dir = platform::utf8_from_path(data.path());
        options.test_hooks = true;
        server = CoreServer::start(options);
        REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);
    }

    json call(const std::string& method, const json& params = json::object()) {
        return ws.call(method, params, 30000);
    }

    json run_job(const std::string& method, const json& params = json::object(),
                 std::vector<json>* progress_out = nullptr) {
        const json resp = call(method, params);
        if (resp.contains("error")) {
            return resp;
        }
        REQUIRE(resp.contains("result"));
        if (!resp["result"].contains("jobId")) {
            return resp;
        }
        const std::string job_id = resp["result"]["jobId"].get<std::string>();
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(90);
        while (std::chrono::steady_clock::now() < deadline) {
            for (std::size_t i = 0; i < ws.inbox.size(); ++i) {
                const std::string m = ws.inbox[i].value("method", "");
                if (m == "job.progress" && ws.inbox[i]["params"]["jobId"] == job_id) {
                    if (progress_out != nullptr) {
                        progress_out->push_back(ws.inbox[i]["params"]);
                    }
                    ws.inbox.erase(ws.inbox.begin() + static_cast<std::ptrdiff_t>(i));
                    --i;
                    continue;
                }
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
            if (m == "job.progress" && (*msg)["params"]["jobId"] == job_id) {
                if (progress_out != nullptr) {
                    progress_out->push_back((*msg)["params"]);
                }
                continue;
            }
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

TEST_CASE("fb2ocr schema v2 backward-compat upgrade signal and version > 3 rejection (1129)",
          "[ocr][training][rpc][027]") {
    FontTrainingRpcFixture fx;
    test::TempDir io_dir{"mfbe-ocr-schema-v"};

    images::Bitmap bmp;
    bmp.width = 48;
    bmp.height = 48;
    bmp.rgba.assign(48 * 48 * 4, 240);
    const std::string png = images::encode_ocr_page_png(bmp, 300);

    // 1. Hand-crafted schema v2 .fb2ocr opens cleanly and flags upgradedFromOlderFormat = true.
    const std::string v2_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"2\" xmlns=\"http://maxfbeditor.local/fb2ocr/1\" "
        "source-name=\"legacy.pdf\">\n"
        "  <pages>\n"
        "    <page id=\"p_legacy_1\" image=\"pages/p_legacy_1.png\" width=\"48\" height=\"48\" "
        "dpi=\"300\"/>\n"
        "  </pages>\n"
        "</fb2ocr-project>\n";
    const fs::path v2_path = io_dir.path() / "legacy_v2.fb2ocr";
    atomic_file::write_atomic(v2_path,
                              archive::zip_entries({{"project.xml", v2_xml, false, false},
                                                    {"pages/p_legacy_1.png", png, false, false}}));

    const json opened_v2 =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(v2_path)}});
    INFO("opened_v2: " << opened_v2.dump());
    REQUIRE(opened_v2.contains("result"));
    CHECK(opened_v2["result"].value("opened", false));
    CHECK(opened_v2["result"].value("loadedSchemaVersion", 0) == 2);
    CHECK(opened_v2["result"].value("upgradedFromOlderFormat", false));
    CHECK(opened_v2["result"]["project"].value("schemaVersion", 0) == 4);
    fx.call("ocrProject.close", {{"sessionId", opened_v2["result"]["sessionId"]}});

    // 2. Future schema v5 .fb2ocr fails cleanly with 1129 carrying {version: 5,
    // maxSupportedVersion: 4}.
    const std::string v5_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"5\" xmlns=\"http://maxfbeditor.local/fb2ocr/1\" "
        "source-name=\"future.pdf\">\n"
        "  <pages/>\n"
        "</fb2ocr-project>\n";
    const fs::path v5_path = io_dir.path() / "future_v5.fb2ocr";
    atomic_file::write_atomic(v5_path,
                              archive::zip_entries({{"project.xml", v5_xml, false, false}}));

    const json opened_v5 =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(v5_path)}});
    REQUIRE(opened_v5.contains("error"));
    CHECK(opened_v5["error"].value("code", 0) == rpc::codes::kOcrProjectUnsupportedVersion);
    CHECK(opened_v5["error"]["data"].value("version", 0) == 5);
    CHECK(opened_v5["error"]["data"].value("maxSupportedVersion", 0) == 4);
}

TEST_CASE(
    "Custom font training full lifecycle: extract, validate, train, stop-best, cancel, "
    "Iteration 2, v3 save/reopen, Undo, export & install",
    "[ocr][training][rpc][027]") {
    // All 10 bundled starter language packs ship as high-accuracy trainable `tessdata_best`.
    for (const char* code :
         {"eng", "rus", "ukr", "deu", "fra", "spa", "ita", "por", "pol", "bel"}) {
        const fs::path pack_path = bundled_ocr_pack(std::string(code) + ".traineddata");
        REQUIRE(fs::is_regular_file(pack_path));
        const auto cap = ocr::inspect_traineddata_capability(pack_path);
        CHECK(cap.model_precision == "best");
        CHECK(cap.trainable);
    }

    const fs::path bundled_eng = bundled_ocr_pack("eng.traineddata");
    test::TempDir work{"mfbe-ocr-train-e2e"};
    const fs::path custom_ocr_dir = work.path() / "user_ocr";
    fs::create_directories(custom_ocr_dir);
    // Use a tiny float trainable `eng.traineddata` so the test finishes in seconds, and place a
    // fast-flagged `deu.traineddata` to exercise the `1136 kOcrPackNotTrainable` guard.
    const fs::path trainable_eng = custom_ocr_dir / "eng.traineddata";
    synthesize_trainable_pack(bundled_eng, trainable_eng);
    const fs::path fast_deu = custom_ocr_dir / "deu.traineddata";
    synthesize_fast_flagged_pack(trainable_eng, fast_deu);
    const auto fast_cap = ocr::inspect_traineddata_capability(fast_deu);
    CHECK(fast_cap.model_precision == "fast");
    CHECK_FALSE(fast_cap.trainable);

    const auto best_cap = ocr::inspect_traineddata_capability(trainable_eng);
    CHECK(best_cap.model_precision == "best");
    CHECK(best_cap.trainable);

    FontTrainingRpcFixture fx;
    // Point OCR custom folder at our temp dir containing the float trainable `eng.traineddata`.
    REQUIRE(fx.call("settings.set", {{"patch",
                                      {{"ocr",
                                        {{"folder", platform::utf8_from_path(custom_ocr_dir)},
                                         {"enabledLanguages", {"eng"}}}}}}})
                .contains("result"));

    // 1. Open scanned PDF into Manual OCR project.
    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    json project = created["result"]["project"];
    const std::string page1_id = project["pages"][0]["id"].get<std::string>();

    project["pages"][0]["areas"] = json::array({
        {{"id", "a_text"},
         {"type", "text"},
         {"rect", {{"x", 0.03}, {"y", 0.03}, {"w", 0.94}, {"h", 0.94}}},
         {"order", 1},
         {"language", "auto"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    project["trainedFonts"] = json::array({
        {{"id", "pf_book"},
         {"name", "Book Serif"},
         {"baseLanguage", "eng"},
         {"modelEntry", ""},
         {"hasModel", false},
         {"iteration", 0},
         {"baselineCer", 0.0},
         {"trainedCer", 0.0},
         {"samples", json::array()},
         {"history", json::array()}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    // 2a. Draft extraction (`allowDraft: true`) works before a font is committed to `trainedFonts`,
    // while omitting `allowDraft` still rejects unknown font IDs with `1138 kOcrFontNotFound`.
    const json draft_missing =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_draft_probe"},
                    {"targets", json::array({{{"pageId", page1_id}, {"areaId", "a_text"}}})},
                    {"prefillRawOcr", true}});
    REQUIRE(draft_missing.contains("error"));
    CHECK(draft_missing["error"].value("code", 0) == rpc::codes::kOcrFontNotFound);

    const json draft_ok =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_draft_probe"},
                    {"targets", json::array({{{"pageId", page1_id}, {"areaId", "a_text"}}})},
                    {"prefillRawOcr", true},
                    {"allowDraft", true},
                    {"prefillLanguage", "eng"}});
    REQUIRE(draft_ok.contains("result"));
    REQUIRE(draft_ok["result"]["lines"].is_array());
    CHECK_FALSE(draft_ok["result"]["lines"].empty());

    // 2. Extract training lines from the text area + verify HTTP serving (401 unauth, 200 auth).
    const json extracted =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_book"},
                    {"targets", json::array({{{"pageId", page1_id}, {"areaId", "a_text"}}})},
                    {"prefillRawOcr", true}});
    REQUIRE(extracted.contains("result"));
    REQUIRE(extracted["result"]["lines"].is_array());
    REQUIRE_FALSE(extracted["result"]["lines"].empty());

    json samples = extracted["result"]["lines"];
    const std::string first_line_id = samples[0]["id"].get<std::string>();
    const std::string line_url = "/ocr-project/" + sid + "/training-line/pf_book/" + first_line_id;
    CHECK(test::http_request(fx.server->port(), "GET", line_url).status == 401);
    const auto authed_line =
        test::http_get(fx.server->port(), line_url + "?token=" + fx.server->token());
    CHECK(authed_line.status == 200);
    CHECK(authed_line.body.size() > 64);

    // 3. Ensure at least 12 confirmed training lines by adding manual line crops if needed.
    for (int k = 0; samples.size() < 12 && k < 15; ++k) {
        const double y = 0.06 + static_cast<double>(k) * 0.06;
        const json cropped =
            fx.run_job("ocrProject.cropTrainingLine",
                       {{"sessionId", sid},
                        {"fontId", "pf_book"},
                        {"lineId", "ln_man_" + std::to_string(k + 1)},
                        {"pageId", page1_id},
                        {"rect", {{"x", 0.05}, {"y", std::min(0.85, y)}, {"w", 0.85}, {"h", 0.05}}},
                        {"prefillRawOcr", false}});
        REQUIRE(cropped.contains("result"));
        samples.push_back(cropped["result"]["line"]);
    }
    REQUIRE(samples.size() >= 12);

    // Put an unsupported character (`ѣ`) in sample 0 first to test unicharset validation.
    for (std::size_t i = 0; i < samples.size(); ++i) {
        samples[i]["text"] = (i == 0) ? "Hello ѣ world" : ("Sample line " + std::to_string(i + 1));
        samples[i]["status"] = "confirmed";
    }
    project["trainedFonts"][0]["samples"] = samples;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    const json val_unsupported =
        fx.run_job("ocrProject.validateTraining",
                   {{"sessionId", sid}, {"fontId", "pf_book"}, {"startFrom", "base"}});
    REQUIRE(val_unsupported.contains("result"));
    CHECK(val_unsupported["result"].value("ok", false));
    CHECK(val_unsupported["result"].value("baseStatus", "") == "trainable");
    CHECK(val_unsupported["result"].value("confirmedCount", 0) >= 12);
    REQUIRE(val_unsupported["result"]["unsupportedChars"].is_array());
    CHECK_FALSE(val_unsupported["result"]["unsupportedChars"].empty());

    // Replace sample 0 with valid ASCII English text and verify zero unsupported chars.
    samples[0]["text"] = "Sample line 0";
    project["trainedFonts"][0]["samples"] = samples;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    const json val_clean =
        fx.run_job("ocrProject.validateTraining",
                   {{"sessionId", sid}, {"fontId", "pf_book"}, {"startFrom", "base"}});
    REQUIRE(val_clean.contains("result"));
    CHECK(val_clean["result"]["unsupportedChars"].empty());

    // 4. Test forkTrainingLines into a second font.
    const json forked =
        fx.call("ocrProject.forkTrainingLines",
                {{"sessionId", sid}, {"sourceFontId", "pf_book"}, {"targetFontId", "pf_italic"}});
    REQUIRE(forked.contains("result"));
    CHECK(forked["result"]["lines"].size() == samples.size());

    // 5. Run Iteration 1 real LSTMTrainer training (maxSteps=6 under test hooks) & collect
    // progress.
    std::vector<json> progress_events;
    const json train1 = fx.run_job("ocrProject.trainFont",
                                   {{"sessionId", sid},
                                    {"fontId", "pf_book"},
                                    {"startFrom", "base"},
                                    {"preset", "quick"},
                                    {"maxSteps", 6}},
                                   &progress_events);
    REQUIRE(train1.contains("result"));
    CHECK_FALSE(train1["result"].value("candidateId", "").empty());
    CHECK(train1["result"].value("stepsRun", 0) == 6);
    CHECK(train1["result"].value("evalLines", 0) >= 2);
    CHECK_FALSE(progress_events.empty());

    // Apply trained font + set as Project Default.
    const std::string cand1 = train1["result"]["candidateId"].get<std::string>();
    const json applied1 = fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                                  {"fontId", "pf_book"},
                                                                  {"candidateId", cand1},
                                                                  {"setAsDefault", true}});
    REQUIRE(applied1.contains("result"));
    CHECK(applied1["result"]["project"].value("defaultTrainedFontId", "") == "pf_book");
    CHECK(applied1["result"]["project"]["trainedFonts"][0].value("hasModel", false));
    CHECK(applied1["result"]["project"]["trainedFonts"][0].value("iteration", 0) == 1);
    const std::string prev_rev = applied1["result"].value("previousRevisionToken", "");
    const std::string cur_rev = applied1["result"].value("currentRevisionToken", "");
    CHECK(prev_rev == "__none__");
    CHECK_FALSE(cur_rev.empty());

    // 6. Test in-session Undo/Redo model file restoration via restoreFontModel.
    REQUIRE(fx.call("ocrProject.restoreFontModel",
                    {{"sessionId", sid}, {"fontId", "pf_book"}, {"revisionToken", prev_rev}})
                .contains("result"));
    REQUIRE(fx.call("ocrProject.restoreFontModel",
                    {{"sessionId", sid}, {"fontId", "pf_book"}, {"revisionToken", cur_rev}})
                .contains("result"));

    // 7. Save .fb2ocr v3, close, reopen, verify full-precision model & line snapshots round-trip,
    // and run Iteration 2 continuing from previous (`startFrom: "previous"`).
    const fs::path v3_path = work.path() / "trained_v3.fb2ocr";
    const json saved_v3 =
        fx.run_job("ocrProject.save", {{"sessionId", sid},
                                       {"path", platform::utf8_from_path(v3_path)},
                                       {"project", applied1["result"]["project"]}});
    REQUIRE(saved_v3.contains("result"));
    REQUIRE(fs::is_regular_file(v3_path));
    fx.call("ocrProject.close", {{"sessionId", sid}});

    const json reopened =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(v3_path)}});
    REQUIRE(reopened.contains("result"));
    CHECK(reopened["result"].value("loadedSchemaVersion", 0) == 4);
    CHECK_FALSE(reopened["result"].value("upgradedFromOlderFormat", true));
    const std::string sid2 = reopened["result"]["sessionId"].get<std::string>();
    CHECK(reopened["result"]["project"]["trainedFonts"][0].value("hasModel", false));
    CHECK(reopened["result"]["project"]["trainedFonts"][0].value("iteration", 0) == 1);

    // Iteration 2 from saved full-precision model.
    const json train2 = fx.run_job("ocrProject.trainFont", {{"sessionId", sid2},
                                                            {"fontId", "pf_book"},
                                                            {"startFrom", "previous"},
                                                            {"preset", "quick"},
                                                            {"maxSteps", 4}});
    REQUIRE(train2.contains("result"));
    CHECK(train2["result"].value("stepsRun", 0) == 4);
    const json applied2 =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid2},
                                                {"fontId", "pf_book"},
                                                {"candidateId", train2["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied2.contains("result"));
    CHECK(applied2["result"]["project"]["trainedFonts"][0].value("iteration", 0) == 2);

    // 8. Test stopTrainFont (stop-best) and job.cancel (< 5 s teardown).
    const json start_stop = fx.call("ocrProject.trainFont", {{"sessionId", sid2},
                                                             {"fontId", "pf_book"},
                                                             {"startFrom", "previous"},
                                                             {"preset", "quick"},
                                                             {"maxSteps", 200}});
    REQUIRE(start_stop.contains("result"));
    const std::string stop_job_id = start_stop["result"]["jobId"].get<std::string>();
    // Send stop-best once training starts.
    const auto stop_deadline = std::chrono::steady_clock::now() + std::chrono::seconds(30);
    bool sent_stop = false;
    bool saw_stop_done = false;
    while (std::chrono::steady_clock::now() < stop_deadline) {
        const auto msg = fx.ws.receive_json(5000);
        REQUIRE(msg.has_value());
        const std::string m = msg->value("method", "");
        if (!sent_stop && m == "job.progress" && (*msg)["params"]["jobId"] == stop_job_id &&
            (*msg)["params"].value("done", 0) >= 1) {
            const json stop_ack =
                fx.call("ocrProject.stopTrainFont", {{"sessionId", sid2}, {"jobId", stop_job_id}});
            CHECK(stop_ack["result"].value("accepted", false));
            sent_stop = true;
        }
        if (m == "job.done" && (*msg)["params"]["jobId"] == stop_job_id) {
            CHECK((*msg)["params"]["result"].value("stoppedEarly", false));
            CHECK((*msg)["params"]["result"].value("stepsRun", 999) < 200);
            fx.call(
                "ocrProject.discardTrainedFont",
                {{"sessionId", sid2}, {"candidateId", (*msg)["params"]["result"]["candidateId"]}});
            saw_stop_done = true;
            break;
        }
    }
    CHECK(saw_stop_done);

    const json start_cancel = fx.call("ocrProject.trainFont", {{"sessionId", sid2},
                                                               {"fontId", "pf_book"},
                                                               {"startFrom", "previous"},
                                                               {"preset", "quick"},
                                                               {"maxSteps", 200}});
    REQUIRE(start_cancel.contains("result"));
    const std::string cancel_job_id = start_cancel["result"]["jobId"].get<std::string>();
    const auto cancel_t0 = std::chrono::steady_clock::now();
    REQUIRE(fx.call("job.cancel", {{"jobId", cancel_job_id}}).contains("result"));
    bool saw_cancelled = false;
    while (std::chrono::steady_clock::now() - cancel_t0 < std::chrono::seconds(10)) {
        const auto msg = fx.ws.receive_json(5000);
        REQUIRE(msg.has_value());
        if (msg->value("method", "") == "job.failed" &&
            (*msg)["params"]["jobId"] == cancel_job_id) {
            CHECK((*msg)["params"]["error"].value("code", 0) == rpc::codes::kCancelled);
            saw_cancelled = true;
            break;
        }
    }
    const auto cancel_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                               std::chrono::steady_clock::now() - cancel_t0)
                               .count();
    CHECK(saw_cancelled);
    CHECK(cancel_ms < 5000);

    // 9. US2 (T035): Export trained font & Install to OCR Folder (with overwrite check, trainable
    // verification, <base>_* language inheritance, and auto-enable).
    const fs::path exported_path = work.path() / "exported" / "eng_book_serif.traineddata";
    const json exported = fx.call("ocrProject.exportTrainedFont",
                                  {{"sessionId", sid2},
                                   {"fontId", "pf_book"},
                                   {"targetPath", platform::utf8_from_path(exported_path)}});
    REQUIRE(exported.contains("result"));
    CHECK(exported["result"].value("sizeBytes", 0ULL) > 1000ULL);
    REQUIRE(fs::is_regular_file(exported_path));
    CHECK(ocr::inspect_traineddata_capability(exported_path).trainable);

    const json installed = fx.call("ocrProject.installTrainedFont", {{"sessionId", sid2},
                                                                     {"fontId", "pf_book"},
                                                                     {"packCode", "eng_book_serif"},
                                                                     {"overwrite", false}});
    REQUIRE(installed.contains("result"));
    CHECK(installed["result"].value("code", "") == "eng_book_serif");
    const fs::path installed_file =
        platform::path_from_utf8(installed["result"].value("installedPath", ""));
    REQUIRE(fs::is_regular_file(installed_file));
    CHECK(installed_file.parent_path() == custom_ocr_dir);
    CHECK(ocr::inspect_traineddata_capability(installed_file).trainable);
    CHECK(ocr::language_info_for_code("eng_book_serif").fb2_lang == "en");
    CHECK(ocr::language_info_for_code("eng_book_serif").script == "latin");

    // Re-installing without overwrite returns 1137 kOcrPackExists.
    const json dup_install =
        fx.call("ocrProject.installTrainedFont", {{"sessionId", sid2},
                                                  {"fontId", "pf_book"},
                                                  {"packCode", "eng_book_serif"},
                                                  {"overwrite", false}});
    REQUIRE(dup_install.contains("error"));
    CHECK(dup_install["error"].value("code", 0) == rpc::codes::kOcrPackExists);

    // Re-installing with overwrite: true succeeds cleanly.
    const json forced_install =
        fx.call("ocrProject.installTrainedFont", {{"sessionId", sid2},
                                                  {"fontId", "pf_book"},
                                                  {"packCode", "eng_book_serif"},
                                                  {"overwrite", true}});
    REQUIRE(forced_install.contains("result"));

    // Verify auto-enabled in settings.
    const json settings_after = fx.call("settings.get");
    const auto& enabled_langs = settings_after["result"]["ocr"]["enabledLanguages"];
    bool found_custom = false;
    for (const auto& item : enabled_langs) {
        if (item.is_string() && item.get<std::string>() == "eng_book_serif") {
            found_custom = true;
            break;
        }
    }
    CHECK(found_custom);

    // T060: Recognize with explicit `"project:pf_book"` and via Project Default (`"auto"`), then
    // verify `ocrProject.generateFb2` shares the project-font path cleanly.
    const json reloaded_proj = applied2["result"]["project"];
    const std::string area1_id = reloaded_proj["pages"][0]["areas"][0]["id"].get<std::string>();
    json explicit_proj = reloaded_proj;
    explicit_proj["pages"][0]["areas"][0]["language"] = "project:pf_book";
    explicit_proj["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", explicit_proj}})
                .contains("result"));
    const json rec_explicit =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", sid2}, {"pageId", page1_id}, {"areaId", area1_id}});
    INFO("rec_explicit: " << rec_explicit.dump());
    REQUIRE(rec_explicit.contains("result"));
    CHECK_FALSE(rec_explicit["result"].contains("languageIssue"));
    REQUIRE(rec_explicit["result"].contains("recognition"));
    REQUIRE(rec_explicit["result"]["recognition"].is_object());
    CHECK(rec_explicit["result"]["recognition"].value("source", "") == "ocr");
    CHECK(rec_explicit["result"]["recognition"].value("detectedLang", "") == "en");

    json proj_default = reloaded_proj;
    proj_default["defaultTrainedFontId"] = "pf_book";
    proj_default["defaultTrainedFontIds"] = json::array({"pf_book"});
    proj_default["pages"][0]["areas"][0]["language"] = "auto";
    proj_default["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", proj_default}})
                .contains("result"));
    // Because Auto retains script detection and enabled languages when defaultTrainedFontIds is
    // set, recognizing the Cyrillic page 1 with only `eng` enabled reports a Cyrillic disabled
    // languageIssue unless `ignoreDetectedScriptMismatch` is passed.
    const json rec_default_mismatch =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", sid2}, {"pageId", page1_id}, {"areaId", area1_id}});
    REQUIRE(rec_default_mismatch.contains("result"));
    REQUIRE(rec_default_mismatch["result"].contains("languageIssue"));
    CHECK(rec_default_mismatch["result"]["languageIssue"].value("kind", "") == "disabled");
    CHECK(rec_default_mismatch["result"]["languageIssue"].value("detectedScript", "") ==
          "cyrillic");

    const json rec_default =
        fx.run_job("ocrProject.recognizeArea", {{"sessionId", sid2},
                                                {"pageId", page1_id},
                                                {"areaId", area1_id},
                                                {"ignoreDetectedScriptMismatch", true}});
    INFO("rec_default: " << rec_default.dump());
    REQUIRE(rec_default.contains("result"));
    CHECK_FALSE(rec_default["result"].contains("languageIssue"));
    REQUIRE(rec_default["result"].contains("recognition"));
    REQUIRE(rec_default["result"]["recognition"].is_object());
    CHECK(rec_default["result"]["recognition"].value("source", "") == "ocr");
    CHECK(rec_default["result"]["recognition"].value("detectedLang", "") == "en");

    // Clear recognition so generateFb2 exercises on-the-fly project-font OCR.
    proj_default["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", proj_default}})
                .contains("result"));
    const json gen_fb2 = fx.run_job("ocrProject.generateFb2", {{"sessionId", sid2}});
    INFO("gen_fb2: " << gen_fb2.dump());
    REQUIRE(gen_fb2.contains("result"));
    CHECK_FALSE(gen_fb2["result"].value("docId", "").empty());
    REQUIRE(gen_fb2["result"].contains("summary"));
    CHECK(gen_fb2["result"]["summary"].value("areasRecognizedOnFly", 0) == 1);

    // T059/T060: Cyrillic case-insensitive duplicate font names fail syncState with 1139.
    json dup_cyr = proj_default;
    dup_cyr["trainedFonts"].push_back(
        {{"id", "pf_cyr_1"}, {"name", "Шрифт"}, {"baseLanguage", "rus"}, {"hasModel", false}});
    dup_cyr["trainedFonts"].push_back(
        {{"id", "pf_cyr_2"}, {"name", "шрифт"}, {"baseLanguage", "rus"}, {"hasModel", false}});
    const json cyr_err =
        fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", dup_cyr}});
    REQUIRE(cyr_err.contains("error"));
    CHECK(cyr_err["error"].value("code", 0) == rpc::codes::kOcrFontNameConflict);

    // T060: trainFont with < 10 confirmed lines returns 1140 kOcrTrainingInvalid, and fast-only
    // base pack (`deu`) returns 1136 kOcrPackNotTrainable.
    json extra_fonts = proj_default;
    extra_fonts["trainedFonts"].push_back(
        {{"id", "pf_few"}, {"name", "Few Lines"}, {"baseLanguage", "eng"}, {"hasModel", false}});
    json fast_samples = json::array();
    for (int i = 0; i < 10; ++i) {
        fast_samples.push_back(reloaded_proj["trainedFonts"][0]["samples"][i]);
    }
    extra_fonts["trainedFonts"].push_back({{"id", "pf_fast"},
                                           {"name", "Fast Pack Font"},
                                           {"baseLanguage", "deu"},
                                           {"hasModel", false},
                                           {"samples", fast_samples}});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", extra_fonts}})
                .contains("result"));
    const json few_err = fx.run_job(
        "ocrProject.trainFont",
        {{"sessionId", sid2}, {"fontId", "pf_few"}, {"startFrom", "base"}, {"preset", "quick"}});
    REQUIRE(few_err.contains("error"));
    CHECK(few_err["error"].value("code", 0) == rpc::codes::kOcrTrainingInvalid);

    const json fast_err = fx.run_job(
        "ocrProject.trainFont",
        {{"sessionId", sid2}, {"fontId", "pf_fast"}, {"startFrom", "base"}, {"preset", "quick"}});
    REQUIRE(fast_err.contains("error"));
    CHECK(fast_err["error"].value("code", 0) == rpc::codes::kOcrPackNotTrainable);

    // T059/T062: Dangling / untrained "project:<fontId>" area references fall back safely without
    // emitting a spurious languageIssue for "project:...".
    json dangling_proj = extra_fonts;
    dangling_proj["pages"][0]["areas"][0]["language"] = "project:pf_does_not_exist";
    dangling_proj["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", dangling_proj}})
                .contains("result"));
    const json rec_dangling =
        fx.run_job("ocrProject.recognizeArea", {{"sessionId", sid2},
                                                {"pageId", page1_id},
                                                {"areaId", area1_id},
                                                {"ignoreDetectedScriptMismatch", true}});
    INFO("rec_dangling: " << rec_dangling.dump());
    REQUIRE(rec_dangling.contains("result"));
    CHECK_FALSE(rec_dangling["result"].contains("languageIssue"));
    REQUIRE(rec_dangling["result"].contains("recognition"));
    REQUIRE(rec_dangling["result"]["recognition"].is_object());
    CHECK(rec_dangling["result"]["recognition"].value("source", "") == "ocr");

    // Untrained project font ("project:pf_fast", baseLanguage="deu") falls back to baseLanguage
    // ("deu", which is disabled in settings) rather than reporting a spurious "project:pf_fast".
    json untrained_proj = extra_fonts;
    untrained_proj["defaultTrainedFontId"] = "";
    untrained_proj["pages"][0]["areas"][0]["language"] = "project:pf_fast";
    untrained_proj["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid2}, {"project", untrained_proj}})
                .contains("result"));
    const json rec_untrained =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", sid2}, {"pageId", page1_id}, {"areaId", area1_id}});
    INFO("rec_untrained: " << rec_untrained.dump());
    REQUIRE(rec_untrained.contains("result"));
    REQUIRE(rec_untrained["result"].contains("languageIssue"));
    REQUIRE(rec_untrained["result"]["languageIssue"].is_object());
    CHECK(rec_untrained["result"]["languageIssue"].value("code", "") == "deu");

    // T060: Verify saved .fb2ocr v3 ZIP uses DEFLATE (8) for fonts/*.traineddata and STORE (0)
    // for fonts/*/lines/*.png, and preserves raw compressed bytes across unchanged re-saves.
    auto read_cd = [](const fs::path& zip_path) {
        std::ifstream in(zip_path, std::ios::binary);
        REQUIRE(in.good());
        return archive::read_source_central_directory(in, fs::file_size(zip_path),
                                                      platform::utf8_from_path(zip_path));
    };
    const auto cd1 = read_cd(v3_path);
    bool saw_font_deflate = false;
    bool saw_line_store = false;
    std::uint32_t font_crc_before = 0;
    for (const auto& rec : cd1) {
        if (rec.raw_name == "fonts/pf_book.traineddata") {
            CHECK(rec.method == 8);
            saw_font_deflate = true;
            font_crc_before = rec.crc32;
        }
        if (rec.raw_name.rfind("fonts/pf_book/lines/", 0) == 0 && rec.raw_name.ends_with(".png")) {
            CHECK(rec.method == 0);
            saw_line_store = true;
        }
    }
    CHECK(saw_font_deflate);
    CHECK(saw_line_store);
    const fs::path resaved_path = work.path() / "resaved-v3.fb2ocr";
    REQUIRE(fx.run_job("ocrProject.save",
                       {{"sessionId", sid2}, {"path", platform::utf8_from_path(resaved_path)}})
                .contains("result"));
    const auto cd2 = read_cd(resaved_path);
    std::uint32_t font_crc_cd2 = 0;
    std::uint64_t font_comp_cd2 = 0;
    for (const auto& rec : cd2) {
        if (rec.raw_name == "fonts/pf_book.traineddata") {
            CHECK(rec.method == 8);
            CHECK(rec.crc32 != 0);
            font_crc_cd2 = rec.crc32;
            font_comp_cd2 = rec.compressed_size;
        }
    }
    CHECK(font_crc_cd2 != 0);
    // Saving a second time without modifying the model exercises CRC-verified raw pass-through.
    const fs::path passthrough_path = work.path() / "resaved-v3-passthrough.fb2ocr";
    REQUIRE(fx.run_job("ocrProject.save",
                       {{"sessionId", sid2}, {"path", platform::utf8_from_path(passthrough_path)}})
                .contains("result"));
    const auto cd3 = read_cd(passthrough_path);
    bool saw_passthrough_font = false;
    for (const auto& rec : cd3) {
        if (rec.raw_name == "fonts/pf_book.traineddata") {
            CHECK(rec.method == 8);
            CHECK(rec.crc32 == font_crc_cd2);
            CHECK(rec.compressed_size == font_comp_cd2);
            saw_passthrough_font = true;
        }
    }
    CHECK(saw_passthrough_font);
    (void)font_crc_before;

    fx.call("ocrProject.close", {{"sessionId", sid2}});
}

TEST_CASE("T055/T060: .fb2ocr v3 rejects undeclared fonts/ entries and corrupt font/line assets",
          "[ocr][font-training][archive][027]") {
    test::TempDir dir{"mfbe-ocr-v3-hostile"};
    // Minimal 1x1 PNG bytes.
    static constexpr unsigned char kTinyPng[] = {
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
        0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x78,
        0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
        0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82};
    const std::string png_bytes(reinterpret_cast<const char*>(kTinyPng), sizeof(kTinyPng));

    auto write_zip = [&](const fs::path& out,
                         const std::vector<std::pair<std::string, std::string>>& entries) {
        archive::StreamingZipWriter zw(out, platform::utf8_from_path(out));
        for (const auto& [name, content] : entries) {
            zw.write_memory_entry(name, false, content);
        }
        zw.finish();
    };

    const std::string base_v3_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"3\" xmlns=\"http://maxfbeditor.local/fb2ocr/1\" "
        "source-name=\"doc.pdf\">\n"
        "  <pages><page id=\"p1\" image=\"pages/p1.png\" width=\"1\" height=\"1\" "
        "dpi=\"300\"/></pages>\n"
        "</fb2ocr-project>\n";

    // 1. Undeclared fonts/ entry absent from project.xml must be rejected (T055).
    const fs::path undeclared_zip = dir.path() / "undeclared-font.fb2ocr";
    write_zip(undeclared_zip, {{"project.xml", base_v3_xml},
                               {"pages/p1.png", png_bytes},
                               {"fonts/sneaky.traineddata", "not-declared"}});
    const auto res_undeclared =
        open_ocr_project_archive(undeclared_zip, dir.path() / "out_undeclared");
    CHECK_FALSE(res_undeclared.ok);
    CHECK(res_undeclared.error.find("undeclared fonts/") != std::string::npos);

    // 2. Corrupt embedded .traineddata must be rejected (T060).
    const std::string bad_font_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"3\" xmlns=\"http://maxfbeditor.local/fb2ocr/1\" "
        "source-name=\"doc.pdf\">\n"
        "  <pages><page id=\"p1\" image=\"pages/p1.png\" width=\"1\" height=\"1\" "
        "dpi=\"300\"/></pages>\n"
        "  <trained-fonts><font id=\"pf_bad\" name=\"Bad\" base-language=\"eng\" "
        "model-entry=\"fonts/pf_bad.traineddata\" iteration=\"1\"/></trained-fonts>\n"
        "</fb2ocr-project>\n";
    const fs::path corrupt_font_zip = dir.path() / "corrupt-font.fb2ocr";
    write_zip(corrupt_font_zip, {{"project.xml", bad_font_xml},
                                 {"pages/p1.png", png_bytes},
                                 {"fonts/pf_bad.traineddata", "CORRUPT_HEADER"}});
    const auto res_bad_font = open_ocr_project_archive(corrupt_font_zip, dir.path() / "out_font");
    CHECK_FALSE(res_bad_font.ok);

    // 3. Non-PNG training line snapshot must be rejected (T060).
    const std::string bad_line_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"3\" xmlns=\"http://maxfbeditor.local/fb2ocr/1\" "
        "source-name=\"doc.pdf\">\n"
        "  <pages><page id=\"p1\" image=\"pages/p1.png\" width=\"1\" height=\"1\" "
        "dpi=\"300\"/></pages>\n"
        "  <trained-fonts><font id=\"pf_ln\" name=\"BadLine\" base-language=\"eng\">"
        "<samples><line id=\"ln_1\" page-id=\"p1\" area-id=\"\" x=\"0\" y=\"0\" w=\"0.5\" "
        "h=\"0.1\" image-entry=\"fonts/pf_ln/lines/ln_1.png\" status=\"confirmed\">"
        "<text>abc</text></line></samples></font></trained-fonts>\n"
        "</fb2ocr-project>\n";
    const fs::path corrupt_line_zip = dir.path() / "corrupt-line.fb2ocr";
    write_zip(corrupt_line_zip, {{"project.xml", bad_line_xml},
                                 {"pages/p1.png", png_bytes},
                                 {"fonts/pf_ln/lines/ln_1.png", "NOT_A_PNG"}});
    const auto res_bad_line = open_ocr_project_archive(corrupt_line_zip, dir.path() / "out_line");
    CHECK_FALSE(res_bad_line.ok);
}

TEST_CASE("T052: mid-session pack replacement clears staged tessdata and re-stages fresh pack",
          "[ocr][font-training][rpc][027]") {
    FontTrainingRpcFixture fx;
    test::TempDir work{"mfbe-ocr-restage"};
    const fs::path custom_ocr_dir = work.path() / "ocr";
    fs::create_directories(custom_ocr_dir);
    // Start with a non-trainable fast-flagged `eng.traineddata` overriding the bundled best pack.
    synthesize_fast_flagged_pack(bundled_ocr_pack("eng.traineddata"),
                                 custom_ocr_dir / "eng.traineddata");
    REQUIRE_FALSE(
        ocr::inspect_traineddata_capability(custom_ocr_dir / "eng.traineddata").trainable);

    REQUIRE(fx.call("settings.set", {{"patch",
                                      {{"ocr",
                                        {{"folder", platform::utf8_from_path(custom_ocr_dir)},
                                         {"enabledLanguages", json::array({"eng", "rus"})}}}}}})
                .contains("result"));

    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    json proj = created["result"]["project"];
    const std::string p1_id = proj["pages"][0]["id"].get<std::string>();
    proj["pages"][0]["areas"] = json::array({
        {{"id", "a_restage"},
         {"type", "text"},
         {"rect", {{"x", 0.05}, {"y", 0.05}, {"w", 0.9}, {"h", 0.4}}},
         {"order", 1},
         {"language", "eng"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // First recognize stages bundled compact fast-only `eng.traineddata` into worker scratch.
    REQUIRE(fx.run_job("ocrProject.recognizeArea",
                       {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_restage"}})
                .contains("result"));

    auto find_staged_eng = [&]() -> fs::path {
        std::error_code ec;
        for (const auto& entry : fs::recursive_directory_iterator(fx.data.path(), ec)) {
            if (entry.is_regular_file(ec) && entry.path().filename() == "eng.traineddata" &&
                entry.path().parent_path().filename() == "tessdata") {
                return entry.path();
            }
        }
        return {};
    };

    const fs::path staged_before = find_staged_eng();
    REQUIRE_FALSE(staged_before.empty());
    CHECK_FALSE(ocr::inspect_traineddata_capability(staged_before).trainable);

    // Drop a freshly synthesized trainable `eng.traineddata` directly into custom_ocr_dir and call
    // `ocr.report` (simulating manual folder placement + Re-check / Refresh).
    synthesize_trainable_pack(bundled_ocr_pack("eng.traineddata"),
                              custom_ocr_dir / "eng.traineddata");
    const json rep = fx.call("ocr.report");
    REQUIRE(rep.contains("result"));
    CHECK_FALSE(fs::exists(staged_before));

    // Re-recognize in the SAME live session -> staged tessdata must now contain the trainable pack!
    const json rec2 = fx.run_job("ocrProject.recognizeArea",
                                 {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_restage"}});
    REQUIRE(rec2.contains("result"));
    const fs::path staged_after = find_staged_eng();
    REQUIRE_FALSE(staged_after.empty());
    CHECK(ocr::inspect_traineddata_capability(staged_after).trainable);

    fx.call("ocrProject.close", {{"sessionId", sid}});
}

TEST_CASE(
    "Per-area small-dataset training allows 1 confirmed line while full mode still requires 10",
    "[ocr][font-training][rpc][027]") {
    FontTrainingRpcFixture fx;
    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    json proj = created["result"]["project"];
    const std::string p1_id = proj["pages"][0]["id"].get<std::string>();

    proj["pages"][0]["areas"] = json::array({
        {{"id", "a_one"},
         {"type", "text"},
         {"rect", {{"x", 0.05}, {"y", 0.05}, {"w", 0.9}, {"h", 0.35}}},
         {"order", 1},
         {"language", "eng"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    proj["trainedFonts"] = json::array({
        {{"id", "pf_area_one"},
         {"name", "Area Quick Font"},
         {"baseLanguage", "eng"},
         {"modelEntry", ""},
         {"hasModel", false},
         {"iteration", 0},
         {"baselineCer", -1.0},
         {"trainedCer", -1.0},
         {"samples", json::array()},
         {"history", json::array()}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // Extract a single line and confirm it.
    const json ext =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_area_one"},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_one"}}})},
                    {"prefillRawOcr", false}});
    REQUIRE(ext.contains("result"));
    REQUIRE_FALSE(ext["result"]["lines"].empty());
    json one_line = ext["result"]["lines"][0];
    one_line["text"] = "Single area refinement line";
    one_line["status"] = "confirmed";
    proj["trainedFonts"][0]["samples"] = json::array({one_line});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // 1. Default full mode still rejects 1 confirmed line with 1140 kOcrTrainingInvalid.
    const json full_fail = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                               {"fontId", "pf_area_one"},
                                                               {"startFrom", "base"},
                                                               {"preset", "quick"},
                                                               {"maxSteps", 2}});
    REQUIRE(full_fail.contains("error"));
    CHECK(full_fail["error"].value("code", 0) == rpc::codes::kOcrTrainingInvalid);

    // 2. Per-area mode (`allowSmallDataset: true`) trains cleanly on 1 confirmed line.
    const json area_ok = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                             {"fontId", "pf_area_one"},
                                                             {"startFrom", "base"},
                                                             {"preset", "quick"},
                                                             {"allowSmallDataset", true},
                                                             {"maxSteps", 2}});
    REQUIRE(area_ok.contains("result"));
    CHECK(area_ok["result"].value("trainLines", 0) == 1);
    CHECK(area_ok["result"].value("evalLines", -1) == 0);
    CHECK(area_ok["result"].value("stepsRun", 0) >= 1);
    CHECK_FALSE(area_ok["result"].value("candidateId", "").empty());

    // 3. Per-line unsupported-character diagnostics: Latin 'I' on Russian base pack reports
    //    `usableConfirmedCount == 0`, `skippedConfirmedCount == 1`, and the offending line id.
    proj["trainedFonts"][0]["baseLanguage"] = "rus";
    one_line["text"] = "ЧАСТЬ I";
    proj["trainedFonts"][0]["samples"] = json::array({one_line});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json val_bad =
        fx.run_job("ocrProject.validateTraining",
                   {{"sessionId", sid}, {"fontId", "pf_area_one"}, {"startFrom", "base"}});
    REQUIRE(val_bad.contains("result"));
    CHECK(val_bad["result"].value("usableConfirmedCount", -1) == 0);
    CHECK(val_bad["result"].value("skippedConfirmedCount", -1) == 1);
    REQUIRE(val_bad["result"]["unsupportedLines"].is_array());
    REQUIRE(val_bad["result"]["unsupportedLines"].size() == 1);
    CHECK(val_bad["result"]["unsupportedLines"][0].value("id", "") == one_line.value("id", ""));
    CHECK(val_bad["result"]["unsupportedLines"][0]["chars"] == json::array({"I"}));

    // Launching training when all confirmed lines are unsupported is rejected cleanly with
    // `code: "noUsableSamples"` before spawning the training subprocess.
    const json train_all_bad = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                                   {"fontId", "pf_area_one"},
                                                                   {"startFrom", "base"},
                                                                   {"preset", "quick"},
                                                                   {"allowSmallDataset", true},
                                                                   {"maxSteps", 2}});
    REQUIRE(train_all_bad.contains("error"));
    CHECK(train_all_bad["error"].value("code", 0) == rpc::codes::kOcrTrainingInvalid);
    CHECK(train_all_bad["error"]["data"].value("code", "") == "noUsableSamples");

    // 4. [bad, good, bad] on Russian base pack: unsupported lines are filtered BEFORE train/eval
    //    splitting so the lone usable line at index 1 lands in `trainLines` (never stranded alone
    //    in `evalSamples`) and per-area training succeeds with `trainLines == 1, evalLines == 0`.
    json bad_line_1 = one_line;
    bad_line_1["id"] = "ln_bad_0";
    bad_line_1["text"] = "ЧАСТЬ I";
    json good_line = one_line;
    good_line["id"] = "ln_good_1";
    good_line["text"] = "ШЛЕЗВИГ-ГОЛЬШТЕЙН";
    json bad_line_2 = one_line;
    bad_line_2["id"] = "ln_bad_2";
    bad_line_2["text"] = "ГЛАВА II";
    proj["trainedFonts"][0]["samples"] = json::array({bad_line_1, good_line, bad_line_2});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json val_mixed =
        fx.run_job("ocrProject.validateTraining",
                   {{"sessionId", sid}, {"fontId", "pf_area_one"}, {"startFrom", "base"}});
    REQUIRE(val_mixed.contains("result"));
    CHECK(val_mixed["result"].value("usableConfirmedCount", -1) == 1);
    CHECK(val_mixed["result"].value("skippedConfirmedCount", -1) == 2);

    const json train_mixed = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                                 {"fontId", "pf_area_one"},
                                                                 {"startFrom", "base"},
                                                                 {"preset", "quick"},
                                                                 {"allowSmallDataset", true},
                                                                 {"maxSteps", 2}});
    REQUIRE(train_mixed.contains("result"));
    CHECK(train_mixed["result"].value("trainLines", 0) == 1);
    CHECK(train_mixed["result"].value("evalLines", -1) == 0);
    CHECK(train_mixed["result"].value("stepsRun", 0) >= 1);

    fx.call("ocrProject.close", {{"sessionId", sid}});
}

TEST_CASE("Multi-language areas and project defaultLanguage recognize mixed Cyrillic + Roman I",
          "[ocr][font-training][multi-lang][rpc][027]") {
    FontTrainingRpcFixture fx;
    REQUIRE(fx.call("settings.set",
                    {{"patch", {{"ocr", {{"enabledLanguages", json::array({"rus", "eng"})}}}}}})
                .contains("result"));

    // 1. XML v3 & normalize_project round-trip for `defaultLanguage` and multi-language areas,
    //    including safe per-token fallback when a referenced trained font is removed.
    {
        ocr_project::OcrProjectDocument doc;
        doc.schema_version = ocr_project::kProjectSchemaVersion;
        doc.source_file_name = "mixed.png";
        doc.default_language = "project:pf_ru1 + eng + eng";
        ocr_project::OcrProjectTrainedFont ru_font;
        ru_font.id = "pf_ru1";
        ru_font.name = "Vintage Cyrillic";
        ru_font.base_language = "rus";
        ru_font.has_model = true;
        ru_font.model_entry = "fonts/pf_ru1.traineddata";
        doc.trained_fonts.push_back(ru_font);

        ocr_project::OcrLogicalPage pg;
        pg.id = "p1";
        pg.image_entry = "pages/p1.png";
        pg.width_px = 800;
        pg.height_px = 200;
        ocr_project::OcrPageArea area;
        area.id = "a1";
        area.type = "text";
        area.rect = {0.0, 0.0, 1.0, 1.0};
        area.order = 1;
        area.language = "project:pf_ru1 + eng";
        pg.areas.push_back(area);
        doc.pages.push_back(pg);

        const std::string xml = ocr_project::serialize_project_xml(doc);
        const auto parsed = ocr_project::parse_project_xml(xml);
        REQUIRE(parsed.ok);
        CHECK(parsed.project.default_language == "project:pf_ru1+eng");
        REQUIRE(parsed.project.pages.size() == 1);
        CHECK(parsed.project.pages[0].areas[0].language == "project:pf_ru1+eng");

        // Removing the font cleanly falls back its token to `rus` while preserving `+eng`.
        ocr_project::OcrProjectDocument after_untrain = parsed.project;
        after_untrain.trained_fonts[0].has_model = false;
        ocr_project::normalize_project(after_untrain);
        CHECK(after_untrain.default_language == "rus+eng");
        CHECK(after_untrain.pages[0].areas[0].language == "rus+eng");

        // 4-token cap and dangling `project:<missing>` stripping inside multi-language specs.
        ocr_project::OcrProjectDocument capped = after_untrain;
        capped.default_language = "project:pf_missing + rus + eng + deu + fra + ita";
        capped.pages[0].areas[0].language = "project:pf_missing + eng";
        ocr_project::normalize_project(capped);
        CHECK(capped.default_language == "rus+eng+deu+fra");
        CHECK(capped.pages[0].areas[0].language == "eng");

        // T086: Adversarial `model_entry` collision deduplicates via retry loop, and shared
        // `line.image_entry` across two fonts saves and reopens without duplicate ZIP records.
        ocr_project::OcrProjectDocument col_doc;
        col_doc.schema_version = ocr_project::kProjectSchemaVersion;
        col_doc.source_file_name = "shared.png";
        ocr_project::OcrLogicalPage col_pg;
        col_pg.id = "p1";
        col_pg.image_entry = "pages/p1.png";
        col_pg.width_px = 10;
        col_pg.height_px = 10;
        col_doc.pages.push_back(col_pg);

        ocr_project::OcrTrainingSampleLine shared_ln;
        shared_ln.id = "ln_shared";
        shared_ln.page_id = "p1";
        shared_ln.image_entry = "fonts/pf_a/lines/ln_shared.png";
        shared_ln.text = "Hello";
        shared_ln.status = "confirmed";
        shared_ln.rect = {0.0, 0.0, 1.0, 1.0};

        ocr_project::OcrProjectTrainedFont fa;
        fa.id = "pf_a";
        fa.name = "Font A";
        fa.base_language = "eng";
        fa.has_model = true;
        fa.model_entry = "fonts/pf_b.traineddata";  // intentionally collides with pf_b's default
        fa.samples.push_back(shared_ln);

        ocr_project::OcrProjectTrainedFont fb;
        fb.id = "pf_b";
        fb.name = "Font B";
        fb.base_language = "eng";
        fb.has_model = true;
        fb.model_entry = "fonts/pf_b.traineddata";
        fb.samples.push_back(shared_ln);

        col_doc.trained_fonts.push_back(fa);
        col_doc.trained_fonts.push_back(fb);
        ocr_project::normalize_project(col_doc);
        REQUIRE(col_doc.trained_fonts.size() == 2);
        CHECK(col_doc.trained_fonts[0].model_entry == "fonts/pf_b.traineddata");
        CHECK(col_doc.trained_fonts[1].model_entry == "fonts/pf_b_2.traineddata");

        test::TempDir shared_dir{"mfbe-027-shared-zip"};
        const fs::path assets = shared_dir.path() / "assets";
        fs::create_directories(assets / "pages");
        fs::create_directories(assets / "fonts/pf_a/lines");
        fs::copy_file(ocr_fixture("heading-ru-roman-i.png"), assets / "pages/p1.png");
        fs::copy_file(ocr_fixture("heading-ru-roman-i.png"),
                      assets / "fonts/pf_a/lines/ln_shared.png");
        const fs::path eng_pack = fs::path(MFBE_RESOURCES_SOURCE_DIR) / "ocr" / "eng.traineddata";
        fs::copy_file(eng_pack, assets / "fonts/pf_b.traineddata");
        fs::copy_file(eng_pack, assets / "fonts/pf_b_2.traineddata");

        const fs::path shared_zip = shared_dir.path() / "shared-v3.fb2ocr";
        std::string save_err;
        std::uint64_t shared_bytes = 0;
        REQUIRE(ocr_project::save_ocr_project_archive(shared_zip, col_doc, assets, std::nullopt,
                                                      save_err, shared_bytes));
        CHECK(shared_bytes > 0);
        const fs::path reopen_dir = shared_dir.path() / "reopened";
        const auto opened = ocr_project::open_ocr_project_archive(shared_zip, reopen_dir);
        INFO("shared reopen error: " << opened.error);
        REQUIRE(opened.ok);
        CHECK(opened.extracted_training_lines.size() == 2);
    }

    // 2. Real Tesseract recognition on a single mixed Cyrillic + slab-serif Roman numeral `I` area.
    const json created = fx.run_job("ocrProject.createEmpty", json::object());
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    const json inserted = fx.run_job(
        "ocrProject.insertFiles",
        {{"sessionId", sid},
         {"paths", json::array({platform::utf8_from_path(ocr_fixture("heading-ru-roman-i.png"))})},
         {"insertIndex", 0}});
    REQUIRE(inserted.contains("result"));
    json proj = inserted["result"]["project"];
    REQUIRE_FALSE(proj["pages"].empty());
    const std::string p1_id = proj["pages"][0]["id"].get<std::string>();
    proj["pages"][0]["areas"] = json::array({
        {{"id", "a_mix"},
         {"type", "text"},
         {"rect", {{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}},
         {"order", 1},
         {"language", "rus"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // Baseline single-pack `rus`: Cyrillic works, Roman numeral `I` cannot be emitted.
    const json rec_rus = fx.run_job("ocrProject.recognizeArea",
                                    {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_rus.contains("result"));
    REQUIRE_FALSE(rec_rus["result"].contains("languageIssue"));
    const std::string rus_text = rec_rus["result"]["recognition"].value("text", "");
    CHECK(rus_text.find("ШЛЕЗВИГ-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(rus_text.find('I') == std::string::npos);

    // Explicit multi-language `rus+eng` on the SAME single area: recognizes BOTH Cyrillic and `I`!
    proj["pages"][0]["areas"][0]["language"] = "rus+eng";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json rec_multi = fx.run_job("ocrProject.recognizeArea",
                                      {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_multi.contains("result"));
    REQUIRE_FALSE(rec_multi["result"].contains("languageIssue"));
    const std::string multi_text = rec_multi["result"]["recognition"].value("text", "");
    CHECK(multi_text.find("ШЛЕЗВИГ-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(multi_text.find('I') != std::string::npos);
    CHECK(rec_multi["result"]["recognition"].value("detectedLang", "") == "ru");

    // Project Default `defaultLanguage = "rus+eng"` inherited automatically by `Auto` areas!
    proj["defaultLanguage"] = "rus+eng";
    proj["pages"][0]["areas"][0]["language"] = "auto";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json rec_proj_def = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_proj_def.contains("result"));
    REQUIRE_FALSE(rec_proj_def["result"].contains("languageIssue"));
    const std::string def_text = rec_proj_def["result"]["recognition"].value("text", "");
    CHECK(def_text.find("ШЛЕЗВИГ-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(def_text.find('I') != std::string::npos);

    // Project trained font + secondary standard pack (`project:pf_ru_mix+eng`) in ONE area!
    // Train a real Russian project font on the Cyrillic heading line, apply it, then combine
    // `project:pf_ru_mix+eng` as the project default and verify BOTH Cyrillic and Roman `I`!
    proj["trainedFonts"] = json::array({
        {{"id", "pf_ru_mix"},
         {"name", "Russian Slab"},
         {"baseLanguage", "rus"},
         {"modelEntry", ""},
         {"hasModel", false},
         {"iteration", 0},
         {"baselineCer", -1.0},
         {"trainedCer", -1.0},
         {"samples", json::array()},
         {"history", json::array()}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json crop_ru = fx.run_job("ocrProject.cropTrainingLine",
                                    {{"sessionId", sid},
                                     {"fontId", "pf_ru_mix"},
                                     {"lineId", "ln_ru_heading"},
                                     {"pageId", p1_id},
                                     {"rect", {{"x", 0.05}, {"y", 0.05}, {"w", 0.9}, {"h", 0.45}}},
                                     {"prefillRawOcr", false}});
    REQUIRE(crop_ru.contains("result"));
    json ru_line = crop_ru["result"]["line"];
    ru_line["text"] = "ШЛЕЗВИГ-ГОЛЬШТЕЙН";
    ru_line["status"] = "confirmed";
    proj["trainedFonts"][0]["samples"] = json::array({ru_line});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json tr_ru = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                           {"fontId", "pf_ru_mix"},
                                                           {"startFrom", "base"},
                                                           {"preset", "quick"},
                                                           {"allowSmallDataset", true},
                                                           {"maxSteps", 2}});
    REQUIRE(tr_ru.contains("result"));
    const std::string cand_id = tr_ru["result"].value("candidateId", "");
    REQUIRE_FALSE(cand_id.empty());
    // T077: Applying with setAsDefault=true while project.defaultLanguage="rus+eng" upgrades
    // `rus` -> `project:pf_ru_mix` in place (preserving `+eng`) instead of getting shadowed.
    const json applied_ru = fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                                    {"fontId", "pf_ru_mix"},
                                                                    {"candidateId", cand_id},
                                                                    {"setAsDefault", true}});
    REQUIRE(applied_ru.contains("result"));
    proj = applied_ru["result"]["project"];
    CHECK(proj.value("defaultTrainedFontId", "") == "pf_ru_mix");
    CHECK(proj.value("defaultLanguage", "") == "project:pf_ru_mix+eng");
    proj["pages"][0]["areas"][0]["language"] = "auto";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // Also verify Global language-scoped substitution rules apply for BOTH `rus` and `eng` tokens!
    REQUIRE(fx.call("ocrAccuracy.saveGlobal", {{"version", 1},
                                               {"words", json::array()},
                                               {"rules", json::array({{{"id", "sr_ru"},
                                                                       {"find", "ШЛЕЗВИГ"},
                                                                       {"replace", "ШЛЕЗВИГ_RU"},
                                                                       {"matchCase", true},
                                                                       {"regex", false},
                                                                       {"enabled", true},
                                                                       {"language", "rus"}},
                                                                      {{"id", "sr_en"},
                                                                       {"find", "I"},
                                                                       {"replace", "I_EN"},
                                                                       {"matchCase", true},
                                                                       {"regex", false},
                                                                       {"enabled", true},
                                                                       {"language", "eng"}}})}})
                .contains("result"));

    // Helper to list staged `mfbe_pf_*.traineddata` filenames in the session worker tessdata dir.
    auto list_staged_project_fonts = [&]() {
        std::set<std::string> names;
        const fs::path tess_dir = fx.data.path() / "ocr-editor" / sid / "tessdata";
        std::error_code dir_ec;
        if (fs::is_directory(tess_dir, dir_ec)) {
            for (const auto& entry : fs::directory_iterator(tess_dir, dir_ec)) {
                const std::string fn = platform::utf8_from_path(entry.path().filename());
                if (fn.rfind("mfbe_pf_", 0) == 0 && fn.ends_with(".traineddata")) {
                    names.insert(fn);
                }
            }
        }
        return names;
    };

    const json rec_pf_multi = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    INFO("rec_pf_multi=" << rec_pf_multi.dump());
    REQUIRE(rec_pf_multi.contains("result"));
    REQUIRE_FALSE(rec_pf_multi["result"].contains("languageIssue"));
    const std::string pf_text = rec_pf_multi["result"]["recognition"].value("text", "");
    CHECK(pf_text.find("ШЛЕЗВИГ_RU-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(pf_text.find("I_EN") != std::string::npos);
    const std::set<std::string> staged_iter1 = list_staged_project_fonts();
    REQUIRE(staged_iter1.size() == 1);

    // T079 + T088: Iteration 2 rotates staged `mfbe_pf_*.traineddata` & evicts old multi-lang LRU,
    // and `ocrProject.restoreFontModel` rotates back to Iteration 1 cleanly.
    const json tr_ru2 = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                            {"fontId", "pf_ru_mix"},
                                                            {"startFrom", "previous"},
                                                            {"preset", "quick"},
                                                            {"allowSmallDataset", true},
                                                            {"maxSteps", 2}});
    REQUIRE(tr_ru2.contains("result"));
    const json applied_ru2 =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                {"fontId", "pf_ru_mix"},
                                                {"candidateId", tr_ru2["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied_ru2.contains("result"));
    const std::string prev_rev_iter1 = applied_ru2["result"].value("previousRevisionToken", "");
    REQUIRE_FALSE(prev_rev_iter1.empty());
    CHECK(applied_ru2["result"]["project"].value("defaultLanguage", "") == "project:pf_ru_mix+eng");
    const json rec_after_iter2 = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_after_iter2.contains("result"));
    REQUIRE_FALSE(rec_after_iter2["result"].contains("languageIssue"));
    const std::string iter2_text = rec_after_iter2["result"]["recognition"].value("text", "");
    CHECK(iter2_text.find("ШЛЕЗВИГ_RU-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(iter2_text.find("I_EN") != std::string::npos);
    const std::set<std::string> staged_iter2 = list_staged_project_fonts();
    INFO("staged_iter1=" << json(staged_iter1).dump()
                         << " staged_iter2=" << json(staged_iter2).dump());
    REQUIRE(staged_iter2.size() == 1);
    CHECK(staged_iter2 != staged_iter1);

    REQUIRE(
        fx.call("ocrProject.restoreFontModel",
                {{"sessionId", sid}, {"fontId", "pf_ru_mix"}, {"revisionToken", prev_rev_iter1}})
            .contains("result"));
    const json rec_restored = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_restored.contains("result"));
    CHECK(list_staged_project_fonts() == staged_iter1);

    // T080 + T088 + T090: Train a second project font (`pf_en_mix`, `eng`) verifying explicit
    // single/multi `prefillLanguage` on an existing untrained font, simultaneous multi-project-font
    // staging (`project:pf_ru_mix+project:pf_en_mix`), and 4-token-full `setAsDefault` replacement!
    proj = applied_ru2["result"]["project"];
    proj["trainedFonts"].push_back({{"id", "pf_en_mix"},
                                    {"name", "Latin Roman"},
                                    {"baseLanguage", "eng"},
                                    {"modelEntry", ""},
                                    {"hasModel", false},
                                    {"iteration", 0},
                                    {"baselineCer", -1.0},
                                    {"trainedCer", -1.0},
                                    {"samples", json::array()},
                                    {"history", json::array()}});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // T080: explicit `+`-separated `prefillLanguage: "rus+eng"` on an existing untrained `eng`
    // font overrides `font.base_language` and parses `+`-separated packs in
    // `prefill_raw_single_line` (pure `eng` would produce Latin garble; broken `+` handling would
    // produce empty text).
    const json ext_multi =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_en_mix"},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_mix"}}})},
                    {"prefillRawOcr", true},
                    {"prefillLanguage", "rus+eng"}});
    REQUIRE(ext_multi.contains("result"));
    REQUIRE(ext_multi["result"]["lines"].is_array());
    REQUIRE(ext_multi["result"]["lines"].size() == 2);
    std::string ext_joined;
    for (const auto& l : ext_multi["result"]["lines"]) {
        CHECK_FALSE(l.value("rawOcrText", "").empty());
        ext_joined += l.value("rawOcrText", "") + "\n";
    }
    CHECK(ext_joined.find("ШЛЕЗВИГ-ГОЛЬШТЕЙН") != std::string::npos);

    // T080 + T092: verify `ocrProject.cropTrainingLine` also honors both `+`-separated and single
    // explicit `prefillLanguage` overrides on an existing untrained `eng` font.
    const json crop_override_multi =
        fx.run_job("ocrProject.cropTrainingLine",
                   {{"sessionId", sid},
                    {"fontId", "pf_en_mix"},
                    {"lineId", "ln_en_override_multi"},
                    {"pageId", p1_id},
                    {"rect", {{"x", 0.05}, {"y", 0.05}, {"w", 0.9}, {"h", 0.45}}},
                    {"prefillRawOcr", true},
                    {"prefillLanguage", "rus+eng"}});
    REQUIRE(crop_override_multi.contains("result"));
    CHECK(crop_override_multi["result"]["line"].value("rawOcrText", "").find("ШЛЕЗВИГ-ГОЛЬШТЕЙН") !=
          std::string::npos);

    const json crop_override_rus =
        fx.run_job("ocrProject.cropTrainingLine",
                   {{"sessionId", sid},
                    {"fontId", "pf_en_mix"},
                    {"lineId", "ln_en_override_rus"},
                    {"pageId", p1_id},
                    {"rect", {{"x", 0.05}, {"y", 0.05}, {"w", 0.9}, {"h", 0.45}}},
                    {"prefillRawOcr", true},
                    {"prefillLanguage", "rus"}});
    REQUIRE(crop_override_rus.contains("result"));
    CHECK(crop_override_rus["result"]["line"].value("rawOcrText", "").find("ШЛЕЗВИГ-ГОЛЬШТЕЙН") !=
          std::string::npos);

    const json crop_en = fx.run_job("ocrProject.cropTrainingLine",
                                    {{"sessionId", sid},
                                     {"fontId", "pf_en_mix"},
                                     {"lineId", "ln_en_roman"},
                                     {"pageId", p1_id},
                                     {"rect", {{"x", 0.3}, {"y", 0.52}, {"w", 0.4}, {"h", 0.45}}},
                                     {"prefillRawOcr", true},
                                     {"prefillLanguage", "eng"}});
    REQUIRE(crop_en.contains("result"));
    json en_line = crop_en["result"]["line"];
    CHECK(en_line.value("rawOcrText", "").find('I') != std::string::npos);
    en_line["text"] = "I";
    en_line["status"] = "confirmed";
    proj["trainedFonts"][1]["samples"] = json::array({en_line});
    // Set a 4-token non-matching default (`rus+deu+fra+spa`) to verify T090 replaces the 4th slot.
    proj["defaultLanguage"] = "rus+deu+fra+spa";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    const json tr_en = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                           {"fontId", "pf_en_mix"},
                                                           {"startFrom", "base"},
                                                           {"preset", "quick"},
                                                           {"allowSmallDataset", true},
                                                           {"maxSteps", 2}});
    REQUIRE(tr_en.contains("result"));
    const json applied_en =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                {"fontId", "pf_en_mix"},
                                                {"candidateId", tr_en["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied_en.contains("result"));
    CHECK(applied_en["result"]["project"].value("defaultLanguage", "") ==
          "rus+deu+fra+project:pf_en_mix");

    // Verify single-language explicit `defaultLanguage` upgrades cleanly to `project:pf_en_mix`
    // while per-base-language `defaultTrainedFontIds` preserves other base languages too.
    proj = applied_en["result"]["project"];
    proj["defaultLanguage"] = "eng";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json tr_en2 = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                            {"fontId", "pf_en_mix"},
                                                            {"startFrom", "previous"},
                                                            {"preset", "quick"},
                                                            {"allowSmallDataset", true},
                                                            {"maxSteps", 2}});
    REQUIRE(tr_en2.contains("result"));
    const json applied_en2 =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                {"fontId", "pf_en_mix"},
                                                {"candidateId", tr_en2["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied_en2.contains("result"));
    CHECK(applied_en2["result"]["project"].value("defaultLanguage", "") == "project:pf_en_mix");
    CHECK(applied_en2["result"]["project"].value("defaultTrainedFontId", "") == "pf_en_mix");
    REQUIRE(applied_en2["result"]["project"].contains("defaultTrainedFontIds"));
    CHECK(applied_en2["result"]["project"]["defaultTrainedFontIds"].size() == 2);

    // Simultaneous multi-project-font recognition (`project:pf_ru_mix+project:pf_en_mix`)!
    proj = applied_en2["result"]["project"];
    proj["pages"][0]["areas"][0]["language"] = "project:pf_ru_mix+project:pf_en_mix";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json rec_two_pfs = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    INFO("rec_two_pfs=" << rec_two_pfs.dump());
    REQUIRE(rec_two_pfs.contains("result"));
    REQUIRE_FALSE(rec_two_pfs["result"].contains("languageIssue"));
    const std::string two_pf_text = rec_two_pfs["result"]["recognition"].value("text", "");
    CHECK(two_pf_text.find("ШЛЕЗВИГ_RU-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(two_pf_text.find("I_EN") != std::string::npos);
    CHECK(list_staged_project_fonts().size() == 2);

    // T083: applySubstitutionRules merges both `rus` and `eng` global rules on a multi-lang area.
    proj = applied_ru2["result"]["project"];
    proj["pages"][0]["areas"][0]["language"] = "rus+eng";
    proj["pages"][0]["areas"][0]["recognition"] = {
        {"text", "ШЛЕЗВИГ I"}, {"source", "ocr"}, {"detectedLang", "ru"},
        {"userEdited", false}, {"stale", false},  {"uncertainWords", json::array()}};
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json sub_res = fx.call("ocrProject.applySubstitutionRules", {{"sessionId", sid}});
    REQUIRE(sub_res.contains("result"));
    CHECK(sub_res["result"].value("updatedAreas", 0) == 1);
    CHECK(sub_res["result"]["project"]["pages"][0]["areas"][0]["recognition"].value("text", "") ==
          "ШЛЕЗВИГ_RU I_EN");

    // T075: recognizeScope handles valid multi-language areas, missing/disabled component packs,
    // skipLanguageCodes per component token, and project.defaultLanguage on Auto areas.
    proj = sub_res["result"]["project"];
    proj["pages"][0]["areas"][0]["language"] = "rus+eng";
    proj["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json scope_ok =
        fx.run_job("ocrProject.recognizeScope",
                   {{"sessionId", sid},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_mix"}}})},
                    {"overwriteExisting", true}});
    REQUIRE(scope_ok.contains("result"));
    REQUIRE_FALSE(scope_ok["result"].contains("languageIssue"));
    CHECK(scope_ok["result"].value("recognized", 0) == 1);

    // Disabled component pack (`deu` is installed in bundled OCR, disabled in settings).
    proj["pages"][0]["areas"][0]["language"] = "rus+deu";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json rec_disabled = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_disabled.contains("result"));
    REQUIRE(rec_disabled["result"].contains("languageIssue"));
    CHECK(rec_disabled["result"]["languageIssue"].value("kind", "") == "disabled");
    CHECK(rec_disabled["result"]["languageIssue"].value("code", "") == "deu");

    const json scope_disabled =
        fx.run_job("ocrProject.recognizeScope",
                   {{"sessionId", sid},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_mix"}}})},
                    {"overwriteExisting", true}});
    REQUIRE(scope_disabled.contains("result"));
    REQUIRE(scope_disabled["result"].contains("languageIssue"));
    CHECK(scope_disabled["result"]["languageIssue"].value("kind", "") == "disabled");
    CHECK(scope_disabled["result"]["languageIssue"].value("code", "") == "deu");
    CHECK(scope_disabled["result"]["languageIssue"].value("affectedAreas", 0) == 1);

    // Missing component pack in a multi-language spec reports structured `languageIssue` for `heb`,
    // and skipLanguageCodes: ["heb"] cleanly skips it in recognizeScope without looping.
    proj["pages"][0]["areas"][0]["language"] = "rus+heb";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json rec_missing = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_mix"}});
    REQUIRE(rec_missing.contains("result"));
    REQUIRE(rec_missing["result"].contains("languageIssue"));
    CHECK(rec_missing["result"]["languageIssue"].value("kind", "") == "missing");
    CHECK(rec_missing["result"]["languageIssue"].value("code", "") == "heb");

    const json scope_skipped =
        fx.run_job("ocrProject.recognizeScope",
                   {{"sessionId", sid},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_mix"}}})},
                    {"overwriteExisting", true},
                    {"skipLanguageCodes", json::array({"heb"})}});
    REQUIRE(scope_skipped.contains("result"));
    REQUIRE_FALSE(scope_skipped["result"].contains("languageIssue"));
    CHECK(scope_skipped["result"].value("recognized", 0) == 0);

    // Project Default `rus+heb` inherited by `auto` area is caught in recognizeScope pre-check.
    proj["defaultLanguage"] = "rus+heb";
    proj["pages"][0]["areas"][0]["language"] = "auto";
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json scope_def_missing =
        fx.run_job("ocrProject.recognizeScope",
                   {{"sessionId", sid},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_mix"}}})},
                    {"overwriteExisting", true}});
    REQUIRE(scope_def_missing.contains("result"));
    REQUIRE(scope_def_missing["result"].contains("languageIssue"));
    CHECK(scope_def_missing["result"]["languageIssue"].value("kind", "") == "missing");
    CHECK(scope_def_missing["result"]["languageIssue"].value("code", "") == "heb");

    // T085: ocrProject.save rejects inline project override with duplicate font names (1139).
    test::TempDir out_tmp{"mfbe-027-multilang"};
    json bad_save_proj = proj;
    bad_save_proj["trainedFonts"].push_back(bad_save_proj["trainedFonts"][0]);
    bad_save_proj["trainedFonts"][1]["id"] = "pf_dup_name";
    const json bad_save = fx.call(
        "ocrProject.save", {{"sessionId", sid},
                            {"path", platform::utf8_from_path(out_tmp.path() / "bad.fb2ocr")},
                            {"project", bad_save_proj}});
    REQUIRE(bad_save.contains("error"));
    CHECK(bad_save["error"].value("code", 0) == rpc::codes::kOcrFontNameConflict);

    // T083: Full .fb2ocr v3 ZIP save + reopen preserves `defaultLanguage` and multi-lang areas,
    // and generateFb2 recognizes an unrecognized Auto area using `project:pf_ru_mix+eng`.
    proj["defaultLanguage"] = "project:pf_ru_mix+eng";
    proj["pages"][0]["areas"][0]["language"] = "auto";
    proj["pages"][0]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const fs::path v3_zip = out_tmp.path() / "multilang-v3.fb2ocr";
    const json saved = fx.run_job("ocrProject.save",
                                  {{"sessionId", sid}, {"path", platform::utf8_from_path(v3_zip)}});
    REQUIRE(saved.contains("result"));
    fx.call("ocrProject.close", {{"sessionId", sid}});

    const json reopened =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(v3_zip)}});
    REQUIRE(reopened.contains("result"));
    const std::string sid2 = reopened["result"].value("sessionId", "");
    CHECK(reopened["result"]["project"].value("defaultLanguage", "") == "project:pf_ru_mix+eng");
    const json gen_fb2 = fx.run_job("ocrProject.generateFb2", {{"sessionId", sid2}});
    REQUIRE(gen_fb2.contains("result"));
    CHECK(gen_fb2["result"]["summary"].value("areasRecognizedOnFly", 0) == 1);
    const std::string fb2_dump = gen_fb2["result"]["document"].dump();
    CHECK(fb2_dump.find("ШЛЕЗВИГ_RU-ГОЛЬШТЕЙН") != std::string::npos);
    CHECK(fb2_dump.find("I_EN") != std::string::npos);

    fx.call("ocrProject.close", {{"sessionId", sid2}});
}

TEST_CASE(
    "Auto per-base-language default font substitution preserves English, plus draft "
    "validation and trainFont sample overrides",
    "[ocr][training][rpc][027]") {
    test::TempDir work{"mfbe-027-auto-sub"};
    const fs::path custom_ocr_dir = work.path() / "user_ocr";
    fs::create_directories(custom_ocr_dir);
    synthesize_trainable_pack(bundled_ocr_pack("rus.traineddata"),
                              custom_ocr_dir / "rus.traineddata");
    // Keep real high-accuracy `eng.traineddata` so Auto mode recognizes real English text cleanly
    // while substituting our trained `pf_ru` model for Russian.
    fs::copy_file(bundled_ocr_pack("eng.traineddata"), custom_ocr_dir / "eng.traineddata",
                  fs::copy_options::overwrite_existing);

    FontTrainingRpcFixture fx;
    REQUIRE(fx.call("settings.set", {{"patch",
                                      {{"ocr",
                                        {{"folder", platform::utf8_from_path(custom_ocr_dir)},
                                         {"enabledLanguages", {"rus", "eng"}}}}}}})
                .contains("result"));

    // Open Russian page 1 and append a pure English page from `scan-en-10p.pdf` so page 1 is
    // Cyrillic and page 3 is Latin.
    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    const json added_en = fx.run_job(
        "ocrProject.insertFiles",
        {{"sessionId", sid},
         {"paths", json::array({platform::utf8_from_path(ocr_fixture("scan-en-10p.pdf"))})},
         {"insertIndex", 2}});
    REQUIRE(added_en.contains("result"));
    json proj = added_en["result"]["project"];
    REQUIRE(proj["pages"].size() >= 3);
    const std::string p1_id = proj["pages"][0]["id"].get<std::string>();
    const std::string p2_id = proj["pages"][2]["id"].get<std::string>();

    proj["pages"][0]["areas"] = json::array({
        {{"id", "a_ru"},
         {"type", "text"},
         {"rect", {{"x", 0.03}, {"y", 0.03}, {"w", 0.94}, {"h", 0.94}}},
         {"order", 1},
         {"language", "auto"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    proj["pages"][2]["areas"] = json::array({
        {{"id", "a_en"},
         {"type", "text"},
         {"rect", {{"x", 0.03}, {"y", 0.03}, {"w", 0.94}, {"h", 0.94}}},
         {"order", 1},
         {"language", "auto"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    // 1. Extract draft training lines from Russian page 1 and English page 2 into a shared storage
    //    font ID without creating any project font yet.
    const json ext_ru =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_shared"},
                    {"targets", json::array({{{"pageId", p1_id}, {"areaId", "a_ru"}}})},
                    {"prefillRawOcr", false},
                    {"allowDraft", true}});
    REQUIRE(ext_ru.contains("result"));
    REQUIRE(!ext_ru["result"]["lines"].empty());
    json ru_line = ext_ru["result"]["lines"][0];
    ru_line["text"] = "Привет";
    ru_line["status"] = "confirmed";

    const json ext_en =
        fx.run_job("ocrProject.extractTrainingLines",
                   {{"sessionId", sid},
                    {"fontId", "pf_shared"},
                    {"targets", json::array({{{"pageId", p2_id}, {"areaId", "a_en"}}})},
                    {"prefillRawOcr", false},
                    {"allowDraft", true}});
    REQUIRE(ext_en.contains("result"));
    REQUIRE(!ext_en["result"]["lines"].empty());
    json en_line = ext_en["result"]["lines"][0];
    en_line["text"] = "Hello";
    en_line["status"] = "confirmed";

    // 2. Validate uncommitted draft with `allowDraft: true` + `samples` override (no mutation!).
    const json val_draft =
        fx.run_job("ocrProject.validateTraining", {{"sessionId", sid},
                                                   {"fontId", "pf_draft_en"},
                                                   {"startFrom", "base"},
                                                   {"allowDraft", true},
                                                   {"baseLanguage", "eng"},
                                                   {"samples", json::array({en_line})}});
    REQUIRE(val_draft.contains("result"));
    CHECK(val_draft["result"].value("ok", false));
    CHECK(val_draft["result"].value("baseStatus", "") == "trainable");
    CHECK(val_draft["result"].value("confirmedCount", 0) == 1);
    CHECK(val_draft["result"].value("usableConfirmedCount", 0) == 1);

    // `allowDraft: true` must not mutate `project.trainedFonts`, `allowDraft: false` still rejects
    // missing fonts with `1138`, and `allowDraft: true` without `baseLanguage` is invalid params.
    const json val_missing_nodraft =
        fx.run_job("ocrProject.validateTraining", {{"sessionId", sid},
                                                   {"fontId", "pf_draft_en"},
                                                   {"startFrom", "base"},
                                                   {"allowDraft", false}});
    REQUIRE(val_missing_nodraft.contains("error"));
    CHECK(val_missing_nodraft["error"].value("code", 0) == rpc::codes::kOcrFontNotFound);

    const json val_draft_nobase =
        fx.run_job("ocrProject.validateTraining", {{"sessionId", sid},
                                                   {"fontId", "pf_draft_en"},
                                                   {"startFrom", "base"},
                                                   {"allowDraft", true},
                                                   {"samples", json::array({en_line})}});
    REQUIRE(val_draft_nobase.contains("error"));
    CHECK(val_draft_nobase["error"].value("code", 0) == rpc::codes::kInvalidParams);

    // Path traversal inside override `samples[].imageEntry` is rejected by BOTH validate & train.
    json bad_line = en_line;
    bad_line["imageEntry"] = "fonts/../../etc/passwd";
    const json bad_val =
        fx.call("ocrProject.validateTraining", {{"sessionId", sid},
                                                {"fontId", "pf_draft_en"},
                                                {"startFrom", "base"},
                                                {"allowDraft", true},
                                                {"baseLanguage", "eng"},
                                                {"samples", json::array({bad_line})}});
    REQUIRE(bad_val.contains("error"));

    // 3. Create two project fonts (`pf_ru` with an unrelated old sample that has Latin `I`, and
    //    `pf_en` with zero stored samples), and train BOTH using `samples` overrides referencing
    //    the shared `pf_shared` line PNGs!
    json stale_area1_line = en_line;
    stale_area1_line["id"] = "ln_stale_area1";
    stale_area1_line["text"] = "I";
    stale_area1_line["status"] = "confirmed";
    proj["trainedFonts"] = json::array({
        {{"id", "pf_ru"},
         {"name", "Russian Auto Font"},
         {"baseLanguage", "rus"},
         {"modelEntry", ""},
         {"hasModel", false},
         {"iteration", 0},
         {"baselineCer", -1.0},
         {"trainedCer", -1.0},
         {"samples", json::array({stale_area1_line})},
         {"history", json::array()}},
        {{"id", "pf_en"},
         {"name", "English Auto Font"},
         {"baseLanguage", "eng"},
         {"modelEntry", ""},
         {"hasModel", false},
         {"iteration", 0},
         {"baselineCer", -1.0},
         {"trainedCer", -1.0},
         {"samples", json::array()},
         {"history", json::array()}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    const json bad_train = fx.call("ocrProject.trainFont", {{"sessionId", sid},
                                                            {"fontId", "pf_en"},
                                                            {"startFrom", "base"},
                                                            {"preset", "quick"},
                                                            {"allowSmallDataset", true},
                                                            {"samples", json::array({bad_line})}});
    REQUIRE(bad_train.contains("error"));

    // Training `pf_ru` with `samples: [ru_line]` isolates it from `stale_area1_line` ("I")!
    const json tr_ru = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                           {"fontId", "pf_ru"},
                                                           {"startFrom", "base"},
                                                           {"preset", "quick"},
                                                           {"allowSmallDataset", true},
                                                           {"samples", json::array({ru_line})},
                                                           {"maxSteps", 2}});
    REQUIRE(tr_ru.contains("result"));
    CHECK(tr_ru["result"].value("trainLines", 0) == 1);

    const json applied_ru =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                {"fontId", "pf_ru"},
                                                {"candidateId", tr_ru["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied_ru.contains("result"));
    // Setting Russian default font in pure Auto mode MUST leave defaultLanguage empty so Auto
    // preserves English (`eng`) alongside substituting `pf_ru` for `rus`.
    CHECK(applied_ru["result"]["project"].value("defaultLanguage", "") == "");
    CHECK(applied_ru["result"]["project"].value("defaultTrainedFontId", "") == "pf_ru");
    CHECK(applied_ru["result"]["project"]["defaultTrainedFontIds"] == json::array({"pf_ru"}));

    // Configure global language-scoped word list & substitution rules to verify T093:
    // Auto mode with `defaultTrainedFontIds = ["pf_ru"]` MUST NOT drop `eng` global words or
    // leak `rus`-scoped rules onto English / empty-detectedLang Auto areas.
    REQUIRE(fx.call("ocrAccuracy.saveGlobal",
                    {{"version", 1},
                     {"words", json::array({{{"word", "AutoEngWord"}, {"language", "eng"}}})},
                     {"rules", json::array({{{"id", "sr_ru_auto"},
                                             {"find", "Chapter"},
                                             {"replace", "RUS_LEAK"},
                                             {"matchCase", true},
                                             {"regex", false},
                                             {"enabled", true},
                                             {"language", "rus"}},
                                            {{"id", "sr_en_auto"},
                                             {"find", "Chapter"},
                                             {"replace", "EN_OK"},
                                             {"matchCase", true},
                                             {"regex", false},
                                             {"enabled", true},
                                             {"language", "eng"}},
                                            {{"id", "sr_all_auto"},
                                             {"find", "ALL_TAG"},
                                             {"replace", "ALL_OK"},
                                             {"matchCase", true},
                                             {"regex", false},
                                             {"enabled", true},
                                             {"language", "all"}}})}})
                .contains("result"));

    auto list_staged_auto_fonts = [&](const std::string& session_id) {
        std::set<std::string> names;
        const fs::path tess_dir = fx.data.path() / "ocr-editor" / session_id / "tessdata";
        std::error_code dir_ec;
        if (fs::is_directory(tess_dir, dir_ec)) {
            for (const auto& entry : fs::directory_iterator(tess_dir, dir_ec)) {
                const std::string fn = platform::utf8_from_path(entry.path().filename());
                if (fn.rfind("mfbe_pf_", 0) == 0 && fn.ends_with(".traineddata")) {
                    names.insert(fn);
                }
            }
        }
        return names;
    };

    // Recognizing Auto on Russian Page 1 stages and runs `pf_ru` (`ru`), AND recognizing Auto on
    // English Page 2 STILL succeeds with `eng` (`en`) without leaking Russian substitution rules!
    CHECK(list_staged_auto_fonts(sid).empty());
    const json rec_p1 = fx.run_job("ocrProject.recognizeArea",
                                   {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_ru"}});
    REQUIRE(rec_p1.contains("result"));
    REQUIRE_FALSE(rec_p1["result"].contains("languageIssue"));
    REQUIRE(rec_p1["result"].contains("recognition"));
    CHECK(rec_p1["result"]["recognition"].value("detectedLang", "") == "ru");
    CHECK(list_staged_auto_fonts(sid).size() == 1);

    const json rec_p2 = fx.run_job("ocrProject.recognizeArea",
                                   {{"sessionId", sid}, {"pageId", p2_id}, {"areaId", "a_en"}});
    REQUIRE(rec_p2.contains("result"));
    REQUIRE_FALSE(rec_p2["result"].contains("languageIssue"));
    REQUIRE(rec_p2["result"].contains("recognition"));
    CHECK(rec_p2["result"]["recognition"].value("detectedLang", "") == "en");
    CHECK(rec_p2["result"]["recognition"].value("text", "").find("RUS_LEAK") == std::string::npos);

    // T093: verify the staged Auto user-words file includes `AutoEngWord` (NOT filtered out by
    // Russian default font `pf_ru`).
    bool found_auto_eng_word = false;
    {
        const fs::path tess_dir = fx.data.path() / "ocr-editor" / sid / "tessdata";
        std::error_code dir_ec;
        if (fs::is_directory(tess_dir, dir_ec)) {
            for (const auto& entry : fs::directory_iterator(tess_dir, dir_ec)) {
                const std::string fn = platform::utf8_from_path(entry.path().filename());
                if (fn.rfind("words_", 0) == 0 && fn.ends_with(".txt")) {
                    std::ifstream in(entry.path(), std::ios::binary);
                    std::string content((std::istreambuf_iterator<char>(in)),
                                        std::istreambuf_iterator<char>());
                    if (content.find("AutoEngWord") != std::string::npos) {
                        found_auto_eng_word = true;
                        break;
                    }
                }
            }
        }
    }
    CHECK(found_auto_eng_word);

    // T093 + T104: applySubstitutionRules on Auto areas with `defaultTrainedFontIds = ["pf_ru"]`:
    // English Auto area (`detectedLang: "en"`) applies `eng` rule (`EN_OK`), NOT `rus`
    // (`RUS_LEAK`), and an Auto area with empty `detectedLang` (`""`) applies only `"all"` global
    // rules (`ALL_OK`) without leaking `"rus"` or `"eng"` language-scoped rules.
    proj = applied_ru["result"]["project"];
    proj["pages"][0]["areas"][0]["recognition"] = {
        {"text", "Chapter ALL_TAG"}, {"source", "ocr"}, {"detectedLang", ""},
        {"userEdited", false},       {"stale", false},  {"uncertainWords", json::array()}};
    proj["pages"][2]["areas"][0]["recognition"] = {
        {"text", "Chapter"},   {"source", "ocr"}, {"detectedLang", "en"},
        {"userEdited", false}, {"stale", false},  {"uncertainWords", json::array()}};
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json sub_auto = fx.call("ocrProject.applySubstitutionRules", {{"sessionId", sid}});
    REQUIRE(sub_auto.contains("result"));
    CHECK(sub_auto["result"]["project"]["pages"][0]["areas"][0]["recognition"].value("text", "") ==
          "Chapter ALL_OK");
    CHECK(sub_auto["result"]["project"]["pages"][2]["areas"][0]["recognition"].value("text", "") ==
          "EN_OK");

    // 4. Now train `pf_en` against the shared `en_line` and set it as Project Default too:
    //    BOTH `pf_ru` and `pf_en` remain active per-base-language defaults!
    const json tr_en = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                           {"fontId", "pf_en"},
                                                           {"startFrom", "base"},
                                                           {"preset", "quick"},
                                                           {"allowSmallDataset", true},
                                                           {"samples", json::array({en_line})},
                                                           {"maxSteps", 2}});
    REQUIRE(tr_en.contains("result"));
    const json applied_en =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                {"fontId", "pf_en"},
                                                {"candidateId", tr_en["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied_en.contains("result"));
    CHECK(applied_en["result"]["project"].value("defaultLanguage", "") == "");
    CHECK(applied_en["result"]["project"]["defaultTrainedFontIds"] ==
          json::array({"pf_ru", "pf_en"}));

    // 5. Replacing a same-base default (`pf_ru2`, base `rus`) replaces `pf_ru` while preserving
    //    `pf_en` in `defaultTrainedFontIds`!
    proj = applied_en["result"]["project"];
    proj["trainedFonts"].push_back({{"id", "pf_ru2"},
                                    {"name", "Russian Auto Font 2"},
                                    {"baseLanguage", "rus"},
                                    {"modelEntry", ""},
                                    {"hasModel", false},
                                    {"iteration", 0},
                                    {"baselineCer", -1.0},
                                    {"trainedCer", -1.0},
                                    {"samples", json::array()},
                                    {"history", json::array()}});
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));
    const json tr_ru2 = fx.run_job("ocrProject.trainFont", {{"sessionId", sid},
                                                            {"fontId", "pf_ru2"},
                                                            {"startFrom", "base"},
                                                            {"preset", "quick"},
                                                            {"allowSmallDataset", true},
                                                            {"samples", json::array({ru_line})},
                                                            {"maxSteps", 2}});
    REQUIRE(tr_ru2.contains("result"));
    const json applied_ru2 =
        fx.call("ocrProject.applyTrainedFont", {{"sessionId", sid},
                                                {"fontId", "pf_ru2"},
                                                {"candidateId", tr_ru2["result"]["candidateId"]},
                                                {"setAsDefault", true}});
    REQUIRE(applied_ru2.contains("result"));
    CHECK(applied_ru2["result"]["project"].value("defaultLanguage", "") == "");
    CHECK(applied_ru2["result"]["project"].value("defaultTrainedFontId", "") == "pf_ru2");
    CHECK(applied_ru2["result"]["project"]["defaultTrainedFontIds"] ==
          json::array({"pf_ru2", "pf_en"}));

    // Embedded default font (`pf_ru2`) remains usable on Auto Russian Page 1 even when its base
    // pack `rus` is disabled in Settings (`enabledLanguages: ["eng"]`).
    REQUIRE(fx.call("settings.set", {{"patch", {{"ocr", {{"enabledLanguages", {"eng"}}}}}}})
                .contains("result"));
    const json rec_p1_disabled_base = fx.run_job(
        "ocrProject.recognizeArea", {{"sessionId", sid}, {"pageId", p1_id}, {"areaId", "a_ru"}});
    REQUIRE(rec_p1_disabled_base.contains("result"));
    REQUIRE_FALSE(rec_p1_disabled_base["result"].contains("languageIssue"));
    CHECK(rec_p1_disabled_base["result"]["recognition"].value("detectedLang", "") == "ru");

    REQUIRE(fx.call("settings.set", {{"patch", {{"ocr", {{"enabledLanguages", {"rus", "eng"}}}}}}})
                .contains("result"));

    // Clear recognitions and verify v3 save/reopen + `generateFb2` on-the-fly Auto recognition
    // with `defaultTrainedFontIds = ["pf_ru2", "pf_en"]` and `defaultLanguage == ""`.
    proj = applied_ru2["result"]["project"];
    proj["pages"][0]["areas"][0]["recognition"] = nullptr;
    proj["pages"][2]["areas"][0]["recognition"] = nullptr;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", proj}})
                .contains("result"));

    const fs::path v3_zip = work.path() / "auto-sub-v3.fb2ocr";
    REQUIRE(fx.run_job("ocrProject.save",
                       {{"sessionId", sid}, {"path", platform::utf8_from_path(v3_zip)}})
                .contains("result"));
    fx.call("ocrProject.close", {{"sessionId", sid}});

    const json reopened =
        fx.run_job("ocrProject.open", {{"path", platform::utf8_from_path(v3_zip)}});
    REQUIRE(reopened.contains("result"));
    const std::string sid2 = reopened["result"].value("sessionId", "");
    CHECK(reopened["result"]["project"].value("defaultLanguage", "") == "");
    CHECK(reopened["result"]["project"]["defaultTrainedFontIds"] ==
          json::array({"pf_ru2", "pf_en"}));

    const json gen_auto = fx.run_job("ocrProject.generateFb2", {{"sessionId", sid2}});
    REQUIRE(gen_auto.contains("result"));
    CHECK(gen_auto["result"]["summary"].value("areasRecognizedOnFly", 0) == 2);

    // T105: Direct `OcrInteractiveWorker` (`--interactive-pages`) test exercising `T095`'s
    // `is_regular_file` filter & enabled-pack fallback for missing and directory `autoDefaultFonts`
    // entries (bypassing `ocr_project_handlers.cpp`'s pre-filter).
    {
        const fs::path worker_scratch = work.path() / "t105_worker_scratch";
        fs::create_directories(worker_scratch / "pages");
        const fs::path dir_as_font = work.path() / "not_a_file_dir";
        fs::create_directories(dir_as_font);
        const std::string p1_img_entry =
            reopened["result"]["project"]["pages"][0].value("imageEntry", "");
        const fs::path src_p1_png =
            fx.data.path() / "ocr-editor" / sid2 / platform::path_from_utf8(p1_img_entry);
        REQUIRE(fs::is_regular_file(src_p1_png));
        fs::copy_file(src_p1_png, worker_scratch / "pages" / "p1.png",
                      fs::copy_options::overwrite_existing);

        pdf_import::ReaderOcrOptions w_opts;
        w_opts.enabled = true;
        w_opts.dirs = {custom_ocr_dir, fs::path(MFBE_RESOURCES_SOURCE_DIR) / "ocr"};
        w_opts.languages = {"eng"};  // `rus` is installed but disabled

        ocr_project::OcrInteractiveWorker worker(fs::path{}, worker_scratch, fs::path{}, w_opts);
        REQUIRE(worker.start().opened);

        const auto make_req = [&](const std::string& bad_path, const json& enabled_langs) {
            return json{
                {"op", "recognize-area"},
                {"imageEntry", "pages/p1.png"},
                {"dpi", 300},
                {"transform",
                 {{"rotationCw", 0},
                  {"skewDeg", 0.0},
                  {"crop", {{"left", 0.0}, {"top", 0.0}, {"right", 0.0}, {"bottom", 0.0}}}}},
                {"cleanup",
                 {{"backgroundNorm", false},
                  {"despeckle", false},
                  {"brightness", 0},
                  {"contrast", 0},
                  {"invert", false},
                  {"adaptiveBinarize", false},
                  {"binarizeThreshold", 0},
                  {"strokeWeight", 0}}},
                {"rect", {{"x", 0.03}, {"y", 0.03}, {"w", 0.94}, {"h", 0.94}}},
                {"ignoredMasks", json::array()},
                {"language", "auto"},
                {"enabledLanguages", enabled_langs},
                {"autoDefaultFonts",
                 json::array({{{"id", "pf_bad"}, {"path", bad_path}, {"baseLang", "rus"}}})}};
        };

        const std::string missing_path =
            platform::utf8_from_path(work.path() / "missing.traineddata");
        const std::string dir_path = platform::utf8_from_path(dir_as_font);

        // 1. With `rus` disabled, missing and directory `autoDefaultFonts` entries are ignored ->
        //    OSD reports `languageIssue { kind: "disabled", source: "auto", code: "rus" }`
        //    (FR-016).
        for (const std::string& bad_path : {missing_path, dir_path}) {
            const json reply = worker.request(make_req(bad_path, json::array({"eng"})));
            REQUIRE(reply.value("ok", false));
            REQUIRE(reply.contains("languageIssue"));
            CHECK(reply["languageIssue"].value("kind", "") == "disabled");
            CHECK(reply["languageIssue"].value("source", "") == "auto");
            CHECK(reply["languageIssue"].value("code", "") == "rus");
        }

        // 2. With `rus` enabled, missing and directory `autoDefaultFonts` entries fall back cleanly
        //    to enabled `rus` and report `usedPack == "rus"` (never stale `"project:pf_bad"`).
        w_opts.languages = {"rus", "eng"};
        worker.set_ocr_config(w_opts);
        for (const std::string& bad_path : {missing_path, dir_path}) {
            const json reply = worker.request(make_req(bad_path, json::array({"rus", "eng"})));
            REQUIRE(reply.value("ok", false));
            REQUIRE_FALSE(reply.contains("languageIssue"));
            CHECK(reply.value("usedPack", "") == "rus");
            CHECK(reply.value("usedBaseLang", "") == "rus");
            CHECK(reply.value("detectedLang", "") == "ru");
        }

        worker.stop();
    }

    fx.call("ocrProject.close", {{"sessionId", sid2}});
}

TEST_CASE("defaultTrainedFontIds normalization, XML/JSON legacy migration, and clearing edge cases",
          "[ocr][training][project][027]") {
    auto make_font = [](const std::string& id, const std::string& base, bool has_model) {
        ocr_project::OcrProjectTrainedFont f;
        f.id = id;
        f.name = id;
        f.base_language = base;
        f.has_model = has_model;
        if (has_model) {
            f.model_entry = "fonts/" + id + ".traineddata";
            f.iteration = 1;
        }
        return f;
    };

    // 1. Legacy XML with only `default-font-id` migrates cleanly into `default_trained_font_ids`.
    const std::string legacy_xml = R"(<?xml version="1.0" encoding="utf-8"?>
<fb2ocr-project version="3" xmlns="http://maxfbeditor.local/fb2ocr/1" source-name="legacy.pdf">
  <pages/>
  <trained-fonts default-font-id="  pf_ru  ">
    <font id="pf_ru" name="Ru" base-language="rus" model-entry="fonts/pf_ru.traineddata" has-model="true" iteration="1"/>
  </trained-fonts>
</fb2ocr-project>)";
    auto parsed_legacy = ocr_project::parse_project_xml(legacy_xml);
    REQUIRE(parsed_legacy.ok);
    ocr_project::normalize_project(parsed_legacy.project);
    CHECK(parsed_legacy.project.default_trained_font_id == "pf_ru");
    CHECK(parsed_legacy.project.default_trained_font_ids == std::vector<std::string>{"pf_ru"});

    // 2. Explicit empty `default-font-ids=""` in XML MUST NOT resurrect stale `default-font-id`.
    const std::string cleared_xml = R"(<?xml version="1.0" encoding="utf-8"?>
<fb2ocr-project version="3" xmlns="http://maxfbeditor.local/fb2ocr/1" source-name="cleared.pdf">
  <pages/>
  <trained-fonts default-font-id="pf_ru" default-font-ids="">
    <font id="pf_ru" name="Ru" base-language="rus" model-entry="fonts/pf_ru.traineddata" has-model="true" iteration="1"/>
  </trained-fonts>
</fb2ocr-project>)";
    auto parsed_cleared = ocr_project::parse_project_xml(cleared_xml);
    REQUIRE(parsed_cleared.ok);
    ocr_project::normalize_project(parsed_cleared.project);
    CHECK(parsed_cleared.project.default_trained_font_id.empty());
    CHECK(parsed_cleared.project.default_trained_font_ids.empty());

    // 3. Explicit empty JSON `defaultTrainedFontIds: []` clears defaults even if stale
    //    `defaultTrainedFontId` is still present, and explicit subset drops removed legacy ID.
    ocr_project::OcrProjectDocument base_doc;
    base_doc.trained_fonts = {make_font("pf_ru", "rus", true), make_font("pf_en", "eng", true)};
    json j_cleared = ocr_project::to_json(base_doc);
    j_cleared["defaultTrainedFontId"] = "pf_ru";
    j_cleared["defaultTrainedFontIds"] = json::array();
    ocr_project::OcrProjectDocument from_j_cleared = ocr_project::project_from_json(j_cleared);
    ocr_project::normalize_project(from_j_cleared);
    CHECK(from_j_cleared.default_trained_font_id.empty());
    CHECK(from_j_cleared.default_trained_font_ids.empty());

    json j_subset = ocr_project::to_json(base_doc);
    j_subset["defaultTrainedFontId"] = "pf_ru";
    j_subset["defaultTrainedFontIds"] = json::array({" pf_en "});
    ocr_project::OcrProjectDocument from_j_subset = ocr_project::project_from_json(j_subset);
    ocr_project::normalize_project(from_j_subset);
    CHECK(from_j_subset.default_trained_font_ids == std::vector<std::string>{"pf_en"});
    CHECK(from_j_subset.default_trained_font_id == "pf_en");

    // 4. `normalize_project` trims whitespace, prunes missing/untrained fonts, and deduplicates
    //    same-base-language defaults while preserving distinct base languages.
    ocr_project::OcrProjectDocument dirty_doc;
    dirty_doc.trained_fonts = {
        make_font("pf_ru1", "rus", true),
        make_font("pf_ru2", "rus", true),
        make_font("pf_untrained", "deu", false),
        make_font("pf_en1", "eng", true),
    };
    dirty_doc.default_trained_font_id = "  pf_ru1 ";
    dirty_doc.default_trained_font_ids = {" pf_missing ", "pf_untrained", " pf_ru1 ",
                                          "pf_ru2",       "pf_en1",       "pf_en1"};
    ocr_project::normalize_project(dirty_doc);
    CHECK(dirty_doc.default_trained_font_ids == std::vector<std::string>{"pf_ru1", "pf_en1"});
    CHECK(dirty_doc.default_trained_font_id == "pf_ru1");
}
