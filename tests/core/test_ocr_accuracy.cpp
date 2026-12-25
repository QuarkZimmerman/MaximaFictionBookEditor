// Feature 027 (T047): Catch2 tests for OCR Accuracy helpers:
// - PCRE2 Cyrillic/Ukrainian case folding, lookbehind, ReDoS match_limit, zero-length UTF-8 advance
// - Deterministic Global + Project word-list & substitution rule merge & override precedence
// - OcrAccuracyStore locked atomic persistence & validation
// - Extended Scan Cleanup (Sauvola adaptiveBinarize + binarizeThreshold + strokeWeight) & RPCs
// - user_words_file LSTM execution and applySubstitutionRules preserving userEdited areas.
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/core_server.hpp>
#include <mfbe/ocr_accuracy.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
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

struct AccuracyRpcFixture {
    test::TempDir data{"mfbe-ocr-acc-rpc"};
    CoreServerOptions options;
    std::unique_ptr<CoreServer> server;
    test::WsClient ws;

    AccuracyRpcFixture() {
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

TEST_CASE(
    "PCRE2 OCR substitution engine handles Cyrillic case folding, lookbehind, ReDoS, and "
    "zero-length matches",
    "[ocr][accuracy][027]") {
    // 1. Plain-text UTF-8 case-insensitive Cyrillic/Ukrainian matching + literal $1 replacement.
    std::vector<OcrSubstitutionRule> rules;
    rules.push_back(OcrSubstitutionRule{"sr_1", "глаеа", "Глава", /*match_case=*/false,
                                        /*regex=*/false, /*enabled=*/true, "all"});
    rules.push_back(OcrSubstitutionRule{"sr_2", "їжак", "Їжак $1", /*match_case=*/false,
                                        /*regex=*/false, /*enabled=*/true, "all"});
    const auto plain_res = apply_substitution_rules("ГЛАЕА 1 и ЇЖАК", rules);
    CHECK(plain_res.rule_errors.empty());
    CHECK(plain_res.applied_count == 2);
    CHECK(plain_res.text == "Глава 1 и Їжак $1");

    // 2. PCRE2 lookbehind and capture group replacement.
    std::vector<OcrSubstitutionRule> regex_rules;
    regex_rules.push_back(
        OcrSubstitutionRule{"sr_lb", "(?<=Глава\\s)0дин", "один", true, true, true, "all"});
    regex_rules.push_back(
        OcrSubstitutionRule{"sr_cap", "(\\d+),(\\d+)", "$1.$2", true, true, true, "all"});
    const auto regex_res = apply_substitution_rules("Глава 0дин: цена 12,50", regex_rules);
    CHECK(regex_res.rule_errors.empty());
    CHECK(regex_res.applied_count == 2);
    CHECK(regex_res.text == "Глава один: цена 12.50");

    // 3. Catastrophic backtracking hits match_limit cleanly without hanging.
    std::vector<OcrSubstitutionRule> redos_rules;
    redos_rules.push_back(
        OcrSubstitutionRule{"sr_redos", "^(a+a+)+$", "X", true, true, true, "all"});
    const std::string evil(35, 'a');
    const auto t0 = std::chrono::steady_clock::now();
    const auto redos_res = apply_substitution_rules(evil + "!", redos_rules);
    const auto elapsed_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0)
            .count();
    CHECK(elapsed_ms < 2000);
    REQUIRE(redos_res.rule_errors.size() == 1);
    CHECK(redos_res.rule_errors[0].rule_id == "sr_redos");
    CHECK(redos_res.text == evil + "!");

    // 4. Zero-length regex match advances UTF-8 multibyte code points without spinning.
    std::vector<OcrSubstitutionRule> zl_rules;
    zl_rules.push_back(OcrSubstitutionRule{"sr_zl", "(?<=а)", "|", true, true, true, "all"});
    const auto zl_res = apply_substitution_rules("аа", zl_rules);
    CHECK(zl_res.rule_errors.empty());
    CHECK(zl_res.text == "а|а|");
}

TEST_CASE(
    "Global + Project accuracy merger enforces override precedence, suppression, and language "
    "scoping",
    "[ocr][accuracy][027]") {
    OcrGlobalAccuracyConfig global_cfg;
    global_cfg.words = {
        {"GlobalAllWord", "all"},
        {"РусскоеСлово", "rus"},
        {"EnglishOnlyWord", "eng"},
    };
    global_cfg.rules = {
        {"g_override", "rn", "m", true, false, true, "all"},
        {"g_suppress", ",,", "\"", true, false, true, "all"},
        {"g_rus_only", "0", "О", true, false, true, "rus"},
        {"g_eng_only", "1", "l", true, false, true, "eng"},
    };

    OcrProjectAccuracyConfig project_cfg;
    project_cfg.include_global_words = true;
    project_cfg.apply_global_rules = true;
    project_cfg.suppressed_global_rule_ids = {"g_suppress"};
    project_cfg.words = {"BookSpecialTerm", "GlobalAllWord"};
    project_cfg.rules = {
        {"p_override", "rn", "M_PROJECT", true, false, true, "all"},
    };

    // Custom pack `rus_old` inherits base language `rus`.
    const auto eff = resolve_effective_accuracy(global_cfg, project_cfg, "rus_old", "rus");
    REQUIRE(eff.words.size() == 3);
    CHECK(eff.words[0] == "BookSpecialTerm");
    CHECK(eff.words[1] == "GlobalAllWord");
    CHECK(eff.words[2] == "РусскоеСлово");

    // T059: variant pack codes with `-` and `.` separators match base language scope too.
    const auto eff_dash = resolve_effective_accuracy(global_cfg, project_cfg, "rus-old", "");
    REQUIRE(eff_dash.words.size() == 3);
    CHECK(eff_dash.words[2] == "РусскоеСлово");
    REQUIRE(eff_dash.rules.size() == 2);
    CHECK(eff_dash.rules[1].id == "g_rus_only");

    const auto eff_dot = resolve_effective_accuracy(global_cfg, project_cfg, "rus.vintage", "");
    REQUIRE(eff_dot.words.size() == 3);
    REQUIRE(eff_dot.rules.size() == 2);

    // T083: Multi-language specs merge language-scoped global words and rules across all tokens.
    const auto eff_multi = resolve_effective_accuracy(global_cfg, project_cfg, "rus+eng", "rus+eng");
    REQUIRE(eff_multi.words.size() == 4);
    CHECK(std::find(eff_multi.words.begin(), eff_multi.words.end(), "РусскоеСлово") !=
          eff_multi.words.end());
    CHECK(std::find(eff_multi.words.begin(), eff_multi.words.end(), "EnglishOnlyWord") !=
          eff_multi.words.end());
    REQUIRE(eff_multi.rules.size() == 3);
    CHECK(eff_multi.rules[1].id == "g_rus_only");
    CHECK(eff_multi.rules[2].id == "g_eng_only");
}

TEST_CASE("OcrAccuracyStore validates PCRE2 rules before saving and persists atomically",
          "[ocr][accuracy][027]") {
    test::TempDir cfg_dir{"mfbe-ocr-acc-store"};
    OcrAccuracyStore store(cfg_dir.path());

    OcrGlobalAccuracyConfig bad;
    bad.rules.push_back(OcrSubstitutionRule{"sr_bad", "(unclosed", "x", true, true, true, "all"});
    std::vector<OcrRuleValidationError> errs;
    std::string io_err;
    CHECK_FALSE(store.save(bad, errs, io_err));
    REQUIRE(errs.size() == 1);
    CHECK(io_err.empty());
    CHECK_FALSE(fs::exists(store.file_path()));

    OcrGlobalAccuracyConfig good;
    good.words = {{"Максимилиян", "rus"}};
    good.rules.push_back(OcrSubstitutionRule{"sr_ok", "0", "О", true, false, true, "rus"});
    REQUIRE(store.save(good, errs, io_err));
    CHECK(errs.empty());
    CHECK(io_err.empty());

    OcrAccuracyStore reloaded(cfg_dir.path());
    const auto loaded = reloaded.load();
    REQUIRE(loaded.words.size() == 1);
    CHECK(loaded.words[0].word == "Максимилиян");
    CHECK(loaded.words[0].language == "rus");
    REQUIRE(loaded.rules.size() == 1);
    CHECK(loaded.rules[0].find == "0");
}

TEST_CASE("ocrAccuracy RPCs, extended Scan Cleanup, user_words_file, and applySubstitutionRules",
          "[ocr][accuracy][rpc][027]") {
    AccuracyRpcFixture fx;

    // 1. ocrAccuracy.saveGlobal rejects invalid PCRE2 with 1142 kOcrRuleInvalid.
    const json bad_save =
        fx.call("ocrAccuracy.saveGlobal", {{"words", json::array()},
                                           {"rules", json::array({{{"id", "sr_bad"},
                                                                   {"find", "[unterminated"},
                                                                   {"replace", ""},
                                                                   {"matchCase", true},
                                                                   {"regex", true},
                                                                   {"enabled", true},
                                                                   {"language", "all"}}})}});
    REQUIRE(bad_save.contains("error"));
    CHECK(bad_save["error"].value("code", 0) == rpc::codes::kOcrRuleInvalid);

    // 2. ocrAccuracy.saveGlobal + getGlobal + testRules work end-to-end.
    const json good_save =
        fx.call("ocrAccuracy.saveGlobal",
                {{"words", json::array({{{"word", "CustomBookWord"}, {"language", "all"}}})},
                 {"rules", json::array({{{"id", "sr_g1"},
                                         {"find", "Hello"},
                                         {"replace", "GLOBAL_REPL"},
                                         {"matchCase", false},
                                         {"regex", false},
                                         {"enabled", true},
                                         {"language", "all"}}})}});
    REQUIRE(good_save.contains("result"));

    const json tested = fx.call("ocrAccuracy.testRules", {{"sampleText", "hello world"},
                                                          {"language", "eng"},
                                                          {"rules", good_save["result"]["rules"]}});
    REQUIRE(tested.contains("result"));
    CHECK(tested["result"].value("outputText", "") == "GLOBAL_REPL world");
    CHECK(tested["result"].value("appliedCount", 0) == 1);

    // 3. Create OCR project, enable Sauvola adaptiveBinarize + strokeWeight + project accuracy,
    // verify render & recognizeArea execute cleanly with user_words_file + post-OCR substitutions.
    const json created =
        fx.run_job("ocrProject.createFromPdf",
                   {{"path", platform::utf8_from_path(ocr_fixture("scan-bilingual-ru-en.pdf"))}});
    REQUIRE(created.contains("result"));
    const std::string sid = created["result"].value("sessionId", "");
    json project = created["result"]["project"];
    const std::string page1_id = project["pages"][0]["id"].get<std::string>();

    project["pages"][0]["cleanup"]["adaptiveBinarize"] = true;
    project["pages"][0]["cleanup"]["binarizeThreshold"] = 10;
    project["pages"][0]["cleanup"]["strokeWeight"] = 1;
    project["accuracy"] = {
        {"includeGlobalWords", true},
        {"applyGlobalRules", true},
        {"suppressedGlobalRuleIds", json::array()},
        {"words", json::array({"ProjectSpecificTerm"})},
        {"rules", json::array({{{"id", "sr_p1"},
                                {"find", "a"},
                                {"replace", "@"},
                                {"matchCase", true},
                                {"regex", false},
                                {"enabled", true}}})},
    };
    project["pages"][0]["areas"] = json::array({
        {{"id", "a_unedited"},
         {"type", "text"},
         {"rect", {{"x", 0.03}, {"y", 0.03}, {"w", 0.94}, {"h", 0.45}}},
         {"order", 1},
         {"language", "auto"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition", nullptr}},
        {{"id", "a_edited"},
         {"type", "text"},
         {"rect", {{"x", 0.03}, {"y", 0.50}, {"w", 0.94}, {"h", 0.45}}},
         {"order", 2},
         {"language", "eng"},
         {"sectionTitle", false},
         {"applyPageCleanup", false},
         {"recognition",
          {{"text", "keep aaa edited"},
           {"source", "ocr"},
           {"detectedLang", "en"},
           {"meanConf", 95.0},
           {"userEdited", true},
           {"stale", false},
           {"uncertainWords", json::array()}}}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    // Render with Sauvola + strokeWeight (+1) succeeds over HTTP.
    const auto render = test::http_get(
        fx.server->port(), "/ocr-project/" + sid + "/render?pageId=" + page1_id +
                               "&kind=page&cleanup=1&rev=2&token=" + fx.server->token());
    CHECK(render.status == 200);
    CHECK(render.body.size() > 200);

    // Recognize area uses user_words_file + Sauvola + automatic PCRE2 substitution.
    const json rec =
        fx.run_job("ocrProject.recognizeArea",
                   {{"sessionId", sid}, {"pageId", page1_id}, {"areaId", "a_unedited"}});
    REQUIRE(rec.contains("result"));
    REQUIRE(rec["result"].contains("recognition"));
    const std::string rec_text = rec["result"]["recognition"]["text"].get<std::string>();
    CHECK_FALSE(rec_text.empty());
    CHECK(rec_text.find('a') == std::string::npos);

    // 4. Add a new project substitution rule and call applySubstitutionRules: unedited area is
    // updated while userEdited area (`a_edited`) is strictly preserved.
    project["pages"][0]["areas"][0]["recognition"] = {
        {"text", "replace_me_token"},
        {"source", "ocr"},
        {"detectedLang", "en"},
        {"meanConf", 90.0},
        {"userEdited", false},
        {"stale", false},
        {"uncertainWords", json::array()},
    };
    project["accuracy"]["rules"] = json::array({
        {{"id", "sr_apply"},
         {"find", "replace_me_token"},
         {"replace", "REPLACED_OK"},
         {"matchCase", true},
         {"regex", false},
         {"enabled", true}},
        {{"id", "sr_edit_guard"},
         {"find", "aaa"},
         {"replace", "ZZZ"},
         {"matchCase", true},
         {"regex", false},
         {"enabled", true}},
    });
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", project}})
                .contains("result"));

    const json applied = fx.call("ocrProject.applySubstitutionRules", {{"sessionId", sid}});
    REQUIRE(applied.contains("result"));
    CHECK(applied["result"].value("updatedAreas", 0) == 1);
    CHECK(applied["result"].value("updatedPages", 0) == 1);
    const json& updated_areas = applied["result"]["project"]["pages"][0]["areas"];
    CHECK(updated_areas[0]["recognition"]["text"] == "REPLACED_OK");
    CHECK(updated_areas[1]["recognition"]["text"] == "keep aaa edited");

    // T060: Verify grayscale strokeWeight (-1 and +2) and cleanup_active fast-path bypass:
    // default cleanup serves raw image/png, while strokeWeight != 0 or adaptiveBinarize alone
    // routes through the worker and serves cleaned image/jpeg with distinct pixels.
    int rev_counter = 1;
    auto fetch_page_image = [&](const std::string& page_id) -> std::pair<std::string, std::string> {
        const auto resp = test::http_get(
            fx.server->port(),
            "/ocr-project/" + sid + "/render?pageId=" + page_id + "&kind=page&token=" +
                fx.server->token() + "&rev=" + std::to_string(rev_counter++));
        REQUIRE(resp.status == 200);
        const auto it = resp.headers.find("content-type");
        return {it != resp.headers.end() ? it->second : std::string{}, resp.body};
    };

    json clean_proj = applied["result"]["project"];
    clean_proj["pages"][0]["cleanup"] = {{"backgroundNorm", false},
                                         {"despeckle", false},
                                         {"brightness", 0},
                                         {"contrast", 0},
                                         {"invert", false},
                                         {"adaptiveBinarize", false},
                                         {"binarizeThreshold", 0},
                                         {"strokeWeight", 0}};
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", clean_proj}})
                .contains("result"));
    const auto [raw_ct, raw_body] = fetch_page_image(page1_id);
    CHECK(raw_ct.find("image/png") != std::string::npos);

    clean_proj["pages"][0]["cleanup"]["strokeWeight"] = -1;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", clean_proj}})
                .contains("result"));
    const auto [thin_ct, thin_body] = fetch_page_image(page1_id);
    CHECK(thin_ct.find("image/jpeg") != std::string::npos);
    CHECK(thin_body != raw_body);

    clean_proj["pages"][0]["cleanup"]["strokeWeight"] = 2;
    REQUIRE(fx.call("ocrProject.syncState", {{"sessionId", sid}, {"project", clean_proj}})
                .contains("result"));
    const auto [thick_ct, thick_body] = fetch_page_image(page1_id);
    CHECK(thick_ct.find("image/jpeg") != std::string::npos);
    CHECK(thick_body != thin_body);

    fx.call("ocrProject.close", {{"sessionId", sid}});
}
