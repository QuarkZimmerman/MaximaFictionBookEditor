// Feature 021 (T011): End-to-end CoreServer JSON-RPC tests for maximaLookup.* handlers,
// server-side test verification gate, settings.set guard, cancellation, exact hasMore paging,
// Retry-After cooldown, restart encrypted token persistence, and startup tamper recovery.
#include "test_http_server.hpp"
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/core_server.hpp>
#include <mfbe/maxima_lookup_url.hpp>
#include <mfbe/platform.hpp>
#include <mfbe/version.hpp>

#include <catch2/catch_test_macros.hpp>
#include <nlohmann/json.hpp>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <string>

using namespace mfbe;
using nlohmann::json;

namespace {

json start_test_and_wait(test::WsClient& ws, const json& params) {
    const json started = ws.call("maximaLookup.test", params);
    REQUIRE(started.contains("result"));
    const std::string job_id = started["result"].at("jobId").get<std::string>();
    while (true) {
        auto done = ws.wait_notification("job.done", 5000);
        REQUIRE(done.has_value());
        if ((*done)["params"].value("jobId", "") == job_id) {
            return (*done)["params"]["result"];
        }
    }
}

}  // namespace

TEST_CASE("maximaLookup RPC enforces test gate, encrypted persistence, paging, and cooldown",
          "[maxima_lookup][rpc]") {
    test::TempDir data("mfbe-lookup-rpc");
    test::HttpTestServer mock_site;
    const std::string secret_token = "tok_live_secret_987654321";

    {
        CoreServerOptions opts;
        opts.data_dir = platform::utf8_from_path(data.path());
        opts.test_hooks = true;
        auto server = CoreServer::start(opts);
        test::WsClient ws;
        REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

        // 1. Default status: disabled, default domain, no token, zero HTTP calls.
        const json st0 = ws.call("maximaLookup.status", json::object());
        REQUIRE(st0.contains("result"));
        CHECK(st0["result"]["enabled"] == false);
        CHECK(st0["result"]["domain"] == "https://www.maxima-library.com");
        CHECK(st0["result"]["hasToken"] == false);
        CHECK(st0["result"]["tokenReadable"] == true);
        CHECK(st0["result"]["verified"] == false);
        CHECK(st0["result"]["tokenPageUrl"] ==
              "https://www.maxima-library.com/index.php?option=com_maxlib&view=maxlibuserconfig&tab=token");

        // 2. Disabled fast path makes zero outbound HTTP requests.
        const json disabled_search =
            ws.call("maximaLookup.search",
                    json{{"kind", "publisher"}, {"publisherName", "АСТ"}, {"page", 0}});
        REQUIRE(disabled_search.contains("result"));
        CHECK(disabled_search["result"]["ok"] == false);
        CHECK(disabled_search["result"]["code"] == "disabled");
        CHECK(mock_site.request_count() == 0);

        // 3. settings.set rejects direct enabling or verifiedFingerprint tampering (1040).
        const json bad_set = ws.call(
            "settings.set", json{{"patch", {{"maximaLibrary", {{"enabled", true}}}}}});
        REQUIRE(bad_set.contains("error"));
        CHECK(bad_set["error"]["code"] == 1040);

        const json bad_fp = ws.call(
            "settings.set",
            json{{"patch", {{"maximaLibrary", {{"verifiedFingerprint", std::string(64, 'a')}}}}}});
        REQUIRE(bad_fp.contains("error"));
        CHECK(bad_fp["error"]["code"] == 1040);

        // 4. maximaLookup.saveConfig rejects enabled=true before a passing test (1040 notVerified).
        const json bad_save = ws.call(
            "maximaLookup.saveConfig",
            json{{"enabled", true}, {"domain", mock_site.base_url()}, {"token", secret_token}});
        REQUIRE(bad_save.contains("error"));
        CHECK(bad_save["error"]["code"] == 1040);
        CHECK(bad_save["error"]["data"]["reason"] == "notVerified");

        // 5. Test cancellation via job.cancel aborts a slow reply promptly.
        mock_site.enqueue(
            test::ScriptedResponse::json(200, R"({"id":"","code":"","err":""})").with_delay(3000));
        const auto t0 = std::chrono::steady_clock::now();
        const json slow_started = ws.call(
            "maximaLookup.test", json{{"domain", mock_site.base_url()}, {"token", secret_token}});
        const std::string slow_job = slow_started["result"].at("jobId").get<std::string>();
        REQUIRE(mock_site.wait_for_requests(1, 2000));
        ws.call("job.cancel", json{{"jobId", slow_job}});
        auto failed = ws.wait_notification("job.failed", 2000);
        REQUIRE(failed.has_value());
        CHECK((*failed)["params"]["error"]["code"] == 1090);
        const auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                                    std::chrono::steady_clock::now() - t0)
                                    .count();
        CHECK(elapsed_ms < 1500);
        mock_site.clear_requests();

        // 6. Passing test unlocks saveConfig and encrypts token outside settings.json.
        mock_site.enqueue(test::ScriptedResponse::json(200, R"({"id":"","code":"","err":""})"));
        const json test_ok = start_test_and_wait(
            ws, json{{"domain", mock_site.base_url() + "/"}, {"token", secret_token}});
        REQUIRE(test_ok["ok"] == true);
        CHECK(test_ok["normalizedDomain"] == mock_site.base_url());
        CHECK(lookup::is_valid_fingerprint_hex(test_ok["verifiedFingerprint"].get<std::string>()));

        const json saved = ws.call("maximaLookup.saveConfig",
                                   json{{"enabled", true},
                                        {"domain", mock_site.base_url() + "/"},
                                        {"token", secret_token}});
        REQUIRE(saved.contains("result"));
        CHECK(saved["result"]["status"]["enabled"] == true);
        CHECK(saved["result"]["status"]["verified"] == true);
        CHECK(saved["result"]["status"]["hasToken"] == true);
        CHECK(saved["result"]["status"]["tokenReadable"] == true);

        // Zero plaintext token in settings.json or maxima-lookup-token.json.
        const std::string settings_txt = test::read_text(data / "settings.json");
        CHECK(settings_txt.find(secret_token) == std::string::npos);
        const std::string token_txt = test::read_text(data / "maxima-lookup-token.json");
        CHECK(token_txt.find(secret_token) == std::string::npos);

        // Reveal token returns plaintext only on explicit call.
        const json revealed = ws.call("maximaLookup.revealToken", json::object());
        REQUIRE(revealed.contains("result"));
        CHECK(revealed["result"]["readable"] == true);
        CHECK(revealed["result"]["token"] == secret_token);

        // 7. Enabled search slices pageSize + 1 -> pageSize with exact hasMore.
        mock_site.clear_requests();
        mock_site.enqueue(test::ScriptedResponse::json(
            200,
            R"({"id":"","code":"","err":"","returned":3,"items":[
                {"id":1,"name":"Pub1","bookCount":10,"url":"http://127.0.0.1/p1"},
                {"id":2,"name":"Pub2","bookCount":20,"url":"http://127.0.0.1/p2"},
                {"id":3,"name":"Pub3","bookCount":30,"url":"http://127.0.0.1/p3"}
            ]})"));
        const json sr = ws.call(
            "maximaLookup.search",
            json{{"kind", "publisher"}, {"publisherName", "Pub"}, {"page", 0}, {"pageSize", 2}});
        REQUIRE(sr.contains("result"));
        REQUIRE(sr["result"]["ok"] == true);
        CHECK(sr["result"]["hasMore"] == true);
        CHECK(sr["result"]["items"].size() == 2);
        REQUIRE(mock_site.request_count() == 1);
        const json sent_body = json::parse(mock_site.requests().front().body);
        CHECK(sent_body["recordsPerSearch"] == 3);

        // 7b. Features 030 & 031: app.info reports apiMinor >= 28, groupByRole forwards to Lookup
        // v2, preserves matchedRole/isPrimaryRole and optional shortDescription (including repeated
        // multi-secondary IDs and 'none'), slices strictly by person entries, handles flat and
        // legacy responses, and rejects non-bools.
        const json app_info = ws.call("app.info", json::object());
        REQUIRE(app_info.contains("result"));
        CHECK(app_info["result"]["apiMinor"] == version::kApiMinor);
        CHECK(version::kApiMinor >= 28);

        mock_site.clear_requests();
        mock_site.enqueue(test::ScriptedResponse::json(
            200,
            R"json({"id":"","code":"","err":"","returned":4,"items":[
                {"id":601,"lastName":"Группиров","firstName":"Автор","middleName":"","fullName":"Группиров Автор","url":"http://127.0.0.1/a/601","shortDescription":"писатель-фантаст","matchedRole":"author","isPrimaryRole":true},
                {"id":604,"lastName":"Группиров","firstName":"Двухрольный","middleName":"","fullName":"Группиров Двухрольный","url":"http://127.0.0.1/a/604","shortDescription":"художник (США)","matchedRole":"illustrator","isPrimaryRole":false},
                {"id":604,"lastName":"Группиров","firstName":"Двухрольный","middleName":"","fullName":"Группиров Двухрольный","url":"http://127.0.0.1/a/604","shortDescription":"художник (США)","matchedRole":"editor","isPrimaryRole":false},
                {"id":609,"lastName":"Группиров","firstName":"Безрольный","middleName":"","fullName":"Группиров Безрольный","url":"http://127.0.0.1/a/609","matchedRole":"none","isPrimaryRole":false}
            ]})json"));
        const json grouped_sr = ws.call("maximaLookup.search",
                                        json{{"kind", "person"},
                                             {"role", "author"},
                                             {"lastName", "Групп"},
                                             {"firstName", ""},
                                             {"groupByRole", true},
                                             {"page", 0},
                                             {"pageSize", 3}});
        REQUIRE(grouped_sr.contains("result"));
        REQUIRE(grouped_sr["result"]["ok"] == true);
        CHECK(grouped_sr["result"]["hasMore"] == true);
        REQUIRE(grouped_sr["result"]["items"].size() == 3);
        CHECK(grouped_sr["result"]["items"][0]["matchedRole"] == "author");
        CHECK(grouped_sr["result"]["items"][0]["isPrimaryRole"] == true);
        CHECK(grouped_sr["result"]["items"][0]["shortDescription"] == "писатель-фантаст");
        CHECK(grouped_sr["result"]["items"][1]["id"] == 604);
        CHECK(grouped_sr["result"]["items"][1]["matchedRole"] == "illustrator");
        CHECK(grouped_sr["result"]["items"][1]["isPrimaryRole"] == false);
        CHECK(grouped_sr["result"]["items"][1]["shortDescription"] == "художник (США)");
        CHECK(grouped_sr["result"]["items"][2]["id"] == 604);
        CHECK(grouped_sr["result"]["items"][2]["matchedRole"] == "editor");
        CHECK(grouped_sr["result"]["items"][2]["isPrimaryRole"] == false);
        CHECK(grouped_sr["result"]["items"][2]["shortDescription"] == "художник (США)");
        REQUIRE(mock_site.request_count() == 1);
        const json grouped_body = json::parse(mock_site.requests().front().body);
        CHECK(grouped_body["groupByRole"] == true);
        CHECK(grouped_body["recordsPerSearch"] == 4);

        // Flat search (groupByRole omitted) also passes shortDescription through when present
        // and omits it when absent from the Lookup v2 answer (feature 031).
        mock_site.clear_requests();
        mock_site.enqueue(test::ScriptedResponse::json(
            200,
            R"({"id":"","code":"","err":"","returned":2,"items":[
                {"id":801,"lastName":"Тезкин","firstName":"Иван","middleName":"","fullName":"Тезкин Иван","url":"http://127.0.0.1/a/801","shortDescription":"писатель-фантаст"},
                {"id":803,"lastName":"Тезкин","firstName":"Пётр","middleName":"","fullName":"Тезкин Пётр","url":"http://127.0.0.1/a/803"}
            ]})"));
        const json flat_short_desc_sr = ws.call("maximaLookup.search",
                                                json{{"kind", "person"},
                                                     {"role", "author"},
                                                     {"lastName", "Тез"},
                                                     {"firstName", ""},
                                                     {"page", 0},
                                                     {"pageSize", 30}});
        REQUIRE(flat_short_desc_sr.contains("result"));
        REQUIRE(flat_short_desc_sr["result"]["ok"] == true);
        CHECK(flat_short_desc_sr["result"]["hasMore"] == false);
        REQUIRE(flat_short_desc_sr["result"]["items"].size() == 2);
        CHECK(flat_short_desc_sr["result"]["items"][0]["shortDescription"] == "писатель-фантаст");
        CHECK_FALSE(flat_short_desc_sr["result"]["items"][1].contains("shortDescription"));

        // Legacy v2 server omitting matchedRole/isPrimaryRole/shortDescription passes cleanly.
        mock_site.clear_requests();
        mock_site.enqueue(test::ScriptedResponse::json(
            200,
            R"({"id":"","code":"","err":"","returned":1,"items":[
                {"id":101,"lastName":"Толстой","firstName":"Лев","middleName":"","fullName":"Толстой Лев","url":"http://127.0.0.1/a/101"}
            ]})"));
        const json legacy_sr = ws.call("maximaLookup.search",
                                       json{{"kind", "person"},
                                            {"role", "author"},
                                            {"lastName", "Тол"},
                                            {"firstName", ""},
                                            {"groupByRole", true},
                                            {"page", 0},
                                            {"pageSize", 30}});
        REQUIRE(legacy_sr.contains("result"));
        REQUIRE(legacy_sr["result"]["ok"] == true);
        CHECK(legacy_sr["result"]["hasMore"] == false);
        REQUIRE(legacy_sr["result"]["items"].size() == 1);
        CHECK_FALSE(legacy_sr["result"]["items"][0].contains("matchedRole"));
        CHECK_FALSE(legacy_sr["result"]["items"][0].contains("isPrimaryRole"));
        CHECK_FALSE(legacy_sr["result"]["items"][0].contains("shortDescription"));

        // Non-boolean groupByRole rejected locally without hitting upstream server.
        mock_site.clear_requests();
        const json invalid_group = ws.call("maximaLookup.search",
                                           json{{"kind", "person"},
                                                {"role", "author"},
                                                {"lastName", "Тол"},
                                                {"firstName", ""},
                                                {"groupByRole", "yes"},
                                                {"page", 0}});
        REQUIRE(invalid_group.contains("result"));
        CHECK(invalid_group["result"]["ok"] == false);
        CHECK(invalid_group["result"]["code"] == "invalid_request");
        CHECK(mock_site.request_count() == 0);

        // 8. Enabled exists returns matchedIds for persons.
        mock_site.enqueue(
            test::ScriptedResponse::json(200, R"({"id":"","code":"","err":"","matchedIds":[101]})"));
        const json ex = ws.call("maximaLookup.exists",
                                json{{"kind", "person"},
                                     {"role", "author"},
                                     {"lastName", "Толстой"},
                                     {"firstName", "Лев"},
                                     {"middleName", "Николаевич"}});
        REQUIRE(ex.contains("result"));
        REQUIRE(ex["result"]["ok"] == true);
        CHECK(ex["result"]["matchedIds"] == json::array({101}));

        // 9. HTTP 429 Retry-After suppresses follow-up request during cooldown.
        mock_site.clear_requests();
        mock_site.enqueue(
            test::ScriptedResponse::json(429, R"({"id":"","code":"rate_limited","err":"Slow"})")
                .with_header("Retry-After", "10"));
        const json rl1 = ws.call(
            "maximaLookup.search",
            json{{"kind", "publisher"}, {"publisherName", "Pub"}, {"page", 0}});
        CHECK(rl1["result"]["ok"] == false);
        CHECK(rl1["result"]["code"] == "rate_limited");
        CHECK(mock_site.request_count() == 1);

        const json rl2 = ws.call(
            "maximaLookup.search",
            json{{"kind", "publisher"}, {"publisherName", "Pub"}, {"page", 0}});
        CHECK(rl2["result"]["ok"] == false);
        CHECK(rl2["result"]["code"] == "rate_limited");
        CHECK(mock_site.request_count() == 1);  // suppressed locally without hitting server
    }

    // 10. Restart over the same data_dir preserves verified enabled state with 0 network calls.
    mock_site.clear_requests();
    {
        CoreServerOptions opts;
        opts.data_dir = platform::utf8_from_path(data.path());
        opts.test_hooks = true;
        auto server = CoreServer::start(opts);
        test::WsClient ws;
        REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

        const json st = ws.call("maximaLookup.status", json::object());
        CHECK(st["result"]["enabled"] == true);
        CHECK(st["result"]["verified"] == true);
        CHECK(st["result"]["hasToken"] == true);
        CHECK(st["result"]["tokenReadable"] == true);
        CHECK(mock_site.request_count() == 0);
    }

    // 11. Corrupting token file before restart safely disables lookup and reports tokenReadable=false.
    {
        std::ofstream out(data / "maxima-lookup-token.json", std::ios::binary | std::ios::trunc);
        out << "{corrupt";
    }
    {
        CoreServerOptions opts;
        opts.data_dir = platform::utf8_from_path(data.path());
        opts.test_hooks = true;
        auto server = CoreServer::start(opts);
        test::WsClient ws;
        REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

        const json st = ws.call("maximaLookup.status", json::object());
        CHECK(st["result"]["enabled"] == false);
        CHECK(st["result"]["verified"] == false);
        CHECK(st["result"]["tokenReadable"] == false);
    }
}

TEST_CASE("maximaLookup RPC computes exact pagination against pageSize and preserves Feature 032 Lookup v2 fields",
          "[maxima_lookup][rpc]") {
    test::TempDir data("mfbe-lookup-032");
    test::HttpTestServer mock_site;
    const std::string secret_token = "tok_live_032_secret";

    CoreServerOptions opts;
    opts.data_dir = platform::utf8_from_path(data.path());
    opts.test_hooks = true;
    auto server = CoreServer::start(opts);
    test::WsClient ws;
    REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

    // Verify additive apiMinor == 29.
    const json info = ws.call("app.info", json::object());
    REQUIRE(info.contains("result"));
    CHECK(info["result"]["apiMinor"] == 29);
    CHECK(info["result"]["apiMinor"] == version::kApiMinor);

    // Enable integration via verify + saveConfig.
    mock_site.enqueue(test::ScriptedResponse::json(200, R"json({"id":"","code":"","err":""})json"));
    const json test_ok = start_test_and_wait(
        ws, json{{"domain", mock_site.base_url()}, {"token", secret_token}});
    REQUIRE(test_ok["ok"] == true);
    const json saved = ws.call(
        "maximaLookup.saveConfig",
        json{{"enabled", true}, {"domain", mock_site.base_url()}, {"token", secret_token}});
    REQUIRE(saved.contains("result"));
    REQUIRE(saved["result"]["status"]["enabled"] == true);
    mock_site.clear_requests();

    // 1. Author Series (T007): rich disambiguation fields pass through verbatim; legacy v2 omits cleanly.
    mock_site.enqueue(test::ScriptedResponse::json(
        200,
        R"json({
            "id":"",
            "code":"",
            "err":"",
            "returned":2,
            "total":2,
            "totalPages":1,
            "hasMore":false,
            "items":[
                {
                    "id":3190,
                    "name":"Войны клонов",
                    "authors":false,
                    "makers":true,
                    "url":"https://maxima-library.com/s/3190",
                    "isDuplicateName":true,
                    "hasBooks":true,
                    "parent":{"id":760,"name":"Звездные войны: становление Империи"},
                    "ancestors":[
                        {"id":47096,"name":"Звёздные войны. Приключения","url":"https://maxima-library.com/s/47096"},
                        {"id":760,"name":"Звездные войны: становление Империи","url":"https://maxima-library.com/s/760"}
                    ],
                    "seriesAuthors":[
                        {
                            "id":1234,
                            "lastName":"Зан",
                            "firstName":"Тимоти",
                            "middleName":"",
                            "displayName":"Зан, Тимоти",
                            "shortDescription":"фантаст (США)",
                            "url":"https://maxima-library.com/a/1234"
                        }
                    ],
                    "totalAuthorCount":4
                },
                {
                    "id":3191,
                    "name":"Устаревшая серия",
                    "authors":false,
                    "makers":false,
                    "url":"https://maxima-library.com/s/3191",
                    "parent":{"id":10,"name":"Родитель"}
                }
            ]
        })json"));
    const json as_res = ws.call(
        "maximaLookup.search",
        json{{"kind", "authorSeries"}, {"seriesName", "Войны"}, {"narrow", "all"}, {"page", 0}});
    REQUIRE(as_res["result"]["ok"] == true);
    CHECK(as_res["result"]["total"] == 2);
    CHECK(as_res["result"]["totalPages"] == 1);
    CHECK(as_res["result"]["hasMore"] == false);
    REQUIRE(as_res["result"]["items"].size() == 2);
    const json& s0 = as_res["result"]["items"][0];
    CHECK(s0["isDuplicateName"] == true);
    CHECK(s0["hasBooks"] == true);
    REQUIRE(s0["ancestors"].size() == 2);
    CHECK(s0["ancestors"][0]["url"] == "https://maxima-library.com/s/47096");
    REQUIRE(s0["seriesAuthors"].size() == 1);
    CHECK(s0["seriesAuthors"][0]["displayName"] == "Зан, Тимоти");
    CHECK(s0["seriesAuthors"][0]["shortDescription"] == "фантаст (США)");
    CHECK(s0["seriesAuthors"][0]["url"] == "https://maxima-library.com/a/1234");
    CHECK(s0["totalAuthorCount"] == 4);
    const json& s1 = as_res["result"]["items"][1];
    CHECK_FALSE(s1.contains("isDuplicateName"));
    CHECK_FALSE(s1.contains("ancestors"));
    CHECK(s1["parent"]["name"] == "Родитель");

    // 2. Publisher & Publisher Series search + exists (T012): shortDescription, url, unset, isDuplicateName, hasBooks.
    mock_site.enqueue(test::ScriptedResponse::json(
        200,
        R"json({
            "id":"",
            "code":"",
            "err":"",
            "returned":2,
            "total":2,
            "totalPages":1,
            "hasMore":false,
            "items":[
                {"id":410,"name":"Прогресс","shortDescription":"Москва","bookCount":1450,"url":"https://maxima-library.com/p/410"},
                {"id":411,"name":"Прогресс","bookCount":220,"url":"https://maxima-library.com/p/411"}
            ]
        })json"));
    const json pub_search = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisher"}, {"publisherName", "Прогресс"}, {"page", 0}});
    REQUIRE(pub_search["result"]["ok"] == true);
    CHECK(pub_search["result"]["items"][0]["shortDescription"] == "Москва");
    CHECK_FALSE(pub_search["result"]["items"][1].contains("shortDescription"));

    mock_site.enqueue(test::ScriptedResponse::json(
        200,
        R"json({
            "id":"",
            "code":"",
            "err":"",
            "returned":2,
            "items":[
                {"id":410,"name":"Прогресс","shortDescription":"Москва","bookCount":1450,"url":"https://maxima-library.com/p/410"},
                {"id":411,"name":"Прогресс","shortDescription":"Киев","bookCount":220,"url":"https://maxima-library.com/p/411"}
            ]
        })json"));
    const json pub_exists = ws.call(
        "maximaLookup.exists", json{{"kind", "publisher"}, {"publisherName", "Прогресс"}});
    REQUIRE(pub_exists["result"]["ok"] == true);
    CHECK(pub_exists["result"]["items"][0]["shortDescription"] == "Москва");
    CHECK(pub_exists["result"]["items"][1]["shortDescription"] == "Киев");

    const std::string ps_payload = R"json({
        "id":"",
        "code":"",
        "err":"",
        "returned":2,
        "total":2,
        "totalPages":1,
        "hasMore":false,
        "items":[
            {
                "id":531,
                "name":"Ужастики",
                "publishers":[
                    {"id":410,"name":"Прогресс","shortDescription":"Москва","url":"https://maxima-library.com/p/410"}
                ],
                "unset":false,
                "text":"",
                "linked":true,
                "nameMatch":false,
                "isDuplicateName":true,
                "hasBooks":false,
                "url":"https://maxima-library.com/ps/531"
            },
            {
                "id":532,
                "name":"Ужастики",
                "publishers":[],
                "unset":true,
                "text":"Игнор",
                "linked":false,
                "nameMatch":false,
                "isDuplicateName":true,
                "hasBooks":true,
                "url":"https://maxima-library.com/ps/532"
            }
        ]
    })json";
    mock_site.enqueue(test::ScriptedResponse::json(200, ps_payload));
    const json ps_search = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisherSeries"}, {"seriesName", "Ужастики"}, {"page", 0}});
    REQUIRE(ps_search["result"]["ok"] == true);
    CHECK(ps_search["result"]["items"][0]["publishers"][0]["shortDescription"] == "Москва");
    CHECK(ps_search["result"]["items"][0]["publishers"][0]["url"] ==
          "https://maxima-library.com/p/410");
    CHECK(ps_search["result"]["items"][0]["isDuplicateName"] == true);
    CHECK(ps_search["result"]["items"][0]["hasBooks"] == false);
    CHECK(ps_search["result"]["items"][1]["unset"] == true);

    mock_site.enqueue(test::ScriptedResponse::json(200, ps_payload));
    const json ps_exists = ws.call(
        "maximaLookup.exists", json{{"kind", "publisherSeries"}, {"seriesName", "Ужастики"}});
    REQUIRE(ps_exists["result"]["ok"] == true);
    CHECK(ps_exists["result"]["items"][0]["publishers"][0]["url"] ==
          "https://maxima-library.com/p/410");
    CHECK(ps_exists["result"]["items"][1]["unset"] == true);

    // 3. Exact pagination arithmetic against pageSize=30 across all 4 kinds (T017).
    auto make_dummy_items = [](int count, int start_id) {
        json arr = json::array();
        for (int i = 0; i < count; ++i) {
            arr.push_back(json{{"id", start_id + i},
                               {"name", "Item " + std::to_string(start_id + i)},
                               {"bookCount", i},
                               {"url", "https://maxima-library.com/p/" + std::to_string(start_id + i)}});
        }
        return arr;
    };

    // 3a. total = 0
    mock_site.enqueue(test::ScriptedResponse::json(
        200, R"json({"id":"","code":"","err":"","returned":0,"total":0,"totalPages":0,"hasMore":false,"items":[]})json"));
    const json p0 = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisher"}, {"publisherName", "Нет"}, {"page", 0}, {"pageSize", 30}});
    REQUIRE(p0["result"]["ok"] == true);
    CHECK(p0["result"]["total"] == 0);
    CHECK(p0["result"]["totalPages"] == 0);
    CHECK(p0["result"]["hasMore"] == false);

    // 3b. total = 15 (< pageSize)
    mock_site.enqueue(test::ScriptedResponse::json(
        200, json{{"id", ""},
                  {"code", ""},
                  {"err", ""},
                  {"returned", 15},
                  {"total", 15},
                  {"totalPages", 1},
                  {"hasMore", false},
                  {"items", make_dummy_items(15, 1)}}
                 .dump()));
    const json p15 = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisher"}, {"publisherName", "Пятнадцать"}, {"page", 0}, {"pageSize", 30}});
    CHECK(p15["result"]["total"] == 15);
    CHECK(p15["result"]["totalPages"] == 1);
    CHECK(p15["result"]["hasMore"] == false);

    // 3c. Exact multiple total = 30 -> totalPages = 1, hasMore = false (no phantom page 2)
    mock_site.enqueue(test::ScriptedResponse::json(
        200, json{{"id", ""},
                  {"code", ""},
                  {"err", ""},
                  {"returned", 30},
                  {"total", 30},
                  {"totalPages", 1},
                  {"hasMore", false},
                  {"items", make_dummy_items(30, 100)}}
                 .dump()));
    const json p30 = ws.call(
        "maximaLookup.search",
        json{{"kind", "person"},
             {"role", "author"},
             {"lastName", "Тридцать"},
             {"firstName", ""},
             {"page", 0},
             {"pageSize", 30}});
    CHECK(p30["result"]["total"] == 30);
    CHECK(p30["result"]["totalPages"] == 1);
    CHECK(p30["result"]["hasMore"] == false);
    CHECK(p30["result"]["items"].size() == 30);

    // 3d. Exact multiple total = 60 on page 1 (firstRecord = 30, 30 items) -> totalPages = 2, hasMore = false
    mock_site.enqueue(test::ScriptedResponse::json(
        200, json{{"id", ""},
                  {"code", ""},
                  {"err", ""},
                  {"returned", 30},
                  {"total", 60},
                  {"totalPages", 2},
                  {"hasMore", false},
                  {"items", make_dummy_items(30, 200)}}
                 .dump()));
    const json p60 = ws.call(
        "maximaLookup.search",
        json{{"kind", "authorSeries"},
             {"seriesName", "Шестьдесят"},
             {"narrow", "all"},
             {"page", 1},
             {"pageSize", 30}});
    CHECK(p60["result"]["total"] == 60);
    CHECK(p60["result"]["totalPages"] == 2);
    CHECK(p60["result"]["hasMore"] == false);

    // 3e. Lookahead boundary total = 62: upstream saw recordsPerSearch=31 so server sent totalPages=2
    // and 31 items; mfbe-core MUST slice to 30 items and recompute totalPages=3 (NOT 2) & hasMore=true.
    mock_site.clear_requests();
    mock_site.enqueue(test::ScriptedResponse::json(
        200, json{{"id", ""},
                  {"code", ""},
                  {"err", ""},
                  {"returned", 31},
                  {"total", 62},
                  {"totalPages", 2},
                  {"hasMore", true},
                  {"items", make_dummy_items(31, 300)}}
                 .dump()));
    const json p62_0 = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisherSeries"}, {"seriesName", "Граница"}, {"page", 0}, {"pageSize", 30}});
    REQUIRE(p62_0["result"]["ok"] == true);
    CHECK(p62_0["result"]["items"].size() == 30);
    CHECK(p62_0["result"]["total"] == 62);
    CHECK(p62_0["result"]["totalPages"] == 3);
    CHECK(p62_0["result"]["hasMore"] == true);
    const json sent62 = json::parse(mock_site.requests().back().body);
    CHECK(sent62["recordsPerSearch"] == 31);
    CHECK(sent62["firstRecord"] == 0);

    // Final page of 62 (page = 2, firstRecord = 60, 2 items) -> totalPages = 3, hasMore = false.
    mock_site.enqueue(test::ScriptedResponse::json(
        200, json{{"id", ""},
                  {"code", ""},
                  {"err", ""},
                  {"returned", 2},
                  {"total", 62},
                  {"totalPages", 2},
                  {"hasMore", false},
                  {"items", make_dummy_items(2, 360)}}
                 .dump()));
    const json p62_2 = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisherSeries"}, {"seriesName", "Граница"}, {"page", 2}, {"pageSize", 30}});
    CHECK(p62_2["result"]["items"].size() == 2);
    CHECK(p62_2["result"]["total"] == 62);
    CHECK(p62_2["result"]["totalPages"] == 3);
    CHECK(p62_2["result"]["hasMore"] == false);

    // 3f. Malformed/negative/non-integer total and legacy v2 response omitting total fall back to lookahead cleanly.
    const std::vector<json> malformed_totals = {json(-5), json(true), json(30.5), json("62")};
    for (const json& bad_total : malformed_totals) {
        mock_site.enqueue(test::ScriptedResponse::json(
            200, json{{"id", ""},
                      {"code", ""},
                      {"err", ""},
                      {"returned", 31},
                      {"total", bad_total},
                      {"items", make_dummy_items(31, 400)}}
                     .dump()));
        const json p_bad = ws.call(
            "maximaLookup.search",
            json{{"kind", "publisher"}, {"publisherName", "BadTotal"}, {"page", 0}, {"pageSize", 30}});
        CHECK(p_bad["result"]["items"].size() == 30);
        CHECK(p_bad["result"]["hasMore"] == true);
        CHECK_FALSE(p_bad["result"].contains("total"));
        CHECK_FALSE(p_bad["result"].contains("totalPages"));
    }

    mock_site.enqueue(test::ScriptedResponse::json(
        200, json{{"id", ""},
                  {"code", ""},
                  {"err", ""},
                  {"returned", 31},
                  {"items", make_dummy_items(31, 500)}}
                 .dump()));
    const json p_legacy = ws.call(
        "maximaLookup.search",
        json{{"kind", "publisher"}, {"publisherName", "Old"}, {"page", 0}, {"pageSize", 30}});
    CHECK(p_legacy["result"]["items"].size() == 30);
    CHECK(p_legacy["result"]["hasMore"] == true);
    CHECK_FALSE(p_legacy["result"].contains("total"));
    CHECK_FALSE(p_legacy["result"].contains("totalPages"));

    // 4. Normalized & punctuation-variant query verbatim forwarding + exact server order (T021).
    mock_site.clear_requests();
    const std::vector<std::pair<std::string, std::string>> queries = {
        {"publisher", "HarperCollins"},
        {"authorSeries", "STALKER"},
        {"authorSeries", "Я - вор"},
        {"publisher", "«АСТ»"},
        {"publisherSeries", "---"},
    };
    for (const auto& [kind, q] : queries) {
        mock_site.enqueue(test::ScriptedResponse::json(
            200,
            R"json({"id":"","code":"","err":"","returned":2,"total":2,"totalPages":1,"hasMore":false,"items":[{"id":902,"name":"Z-ExactFirst","bookCount":1,"url":"https://x/2"},{"id":901,"name":"A-NormSecond","bookCount":1,"url":"https://x/1"}]})json"));
        json params{{"kind", kind}, {"page", 0}};
        if (kind == "publisher") {
            params["publisherName"] = q;
        } else {
            params["seriesName"] = q;
            if (kind == "authorSeries") {
                params["narrow"] = "all";
            }
        }
        const json r = ws.call("maximaLookup.search", params);
        REQUIRE(r["result"]["ok"] == true);
        // Exact server ordering preserved without client re-sorting (902 stays before 901).
        REQUIRE(r["result"]["items"].size() == 2);
        CHECK(r["result"]["items"][0]["id"] == 902);
        CHECK(r["result"]["items"][1]["id"] == 901);
        const json upstream = json::parse(mock_site.requests().back().body);
        if (kind == "publisher") {
            CHECK(upstream["publisherName"] == q);
        } else {
            CHECK(upstream["seriesName"] == q);
        }
    }

    // exists forwards exact trimmed string verbatim.
    mock_site.clear_requests();
    mock_site.enqueue(test::ScriptedResponse::json(
        200, R"json({"id":"","code":"","err":"","returned":0,"items":[]})json"));
    const json ex_punct = ws.call(
        "maximaLookup.exists", json{{"kind", "publisher"}, {"publisherName", "HarperCollins"}});
    REQUIRE(ex_punct["result"]["ok"] == true);
    CHECK(json::parse(mock_site.requests().back().body)["publisherName"] == "HarperCollins");
}
