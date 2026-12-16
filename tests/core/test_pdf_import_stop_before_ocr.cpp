// Feature 025 (T019): Catch2 tests for `--stop-before-ocr` interactive PDF import handshake:
// - Zero pause on clean searchable PDFs (including searchable PDFs with embedded raster images)
// - Pause on scanned PDFs with `auto` seamless resume (no double Pass 1), `manual` hand-off
//   preserving the PDF for ocrProject.createFromPdf, and `cancel`
// - Non-interactive guarantee when stopBeforeOcr is false (Batch Converter path).
#include "pdf/import/session.hpp"
#include "test_support.hpp"

#include <atomic>
#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
#include <string>
#include <thread>
#include <vector>

using namespace mfbe;
using namespace mfbe::pdf_import;
using json = nlohmann::json;

namespace {

std::filesystem::path ocr_fixture(const std::string& name) {
    return std::filesystem::path(MFBE_TEST_FIXTURES_DIR) / "pdf" / "ocr" / name;
}

std::filesystem::path pdf_fixture(const std::string& name) {
    return std::filesystem::path(MFBE_TEST_FIXTURES_DIR) / "pdf" / name;
}

std::filesystem::path bundled_ocr_dir() {
    return std::filesystem::path(MFBE_RESOURCES_SOURCE_DIR) / "ocr";
}

std::filesystem::path bundled_fonts_dir() {
    return std::filesystem::path(MFBE_RESOURCES_SOURCE_DIR) / "fonts";
}

ReaderOcrOptions make_ocr(std::vector<std::string> langs) {
    ReaderOcrOptions o;
    o.enabled = true;
    o.auto_detect = true;
    o.languages = std::move(langs);
    o.dirs = {bundled_ocr_dir()};
    o.threads = 2;
    return o;
}

}  // namespace

TEST_CASE("stopBeforeOcr never pauses on clean searchable PDFs", "[ocr][stop_before_ocr][025]") {
    REQUIRE_FALSE(find_reader().empty());

    SECTION("searchable PDF with embedded raster layer (clean-ocr-layer.pdf)") {
        test::TempDir work;
        Session session(work.path() / "clean", ocr_fixture("clean-ocr-layer.pdf"), 85,
                        bundled_fonts_dir());
        const json opened = session.inspect(make_ocr({"eng", "rus"}), /*stop_before_ocr=*/true);
        REQUIRE(opened.value("opened", false));

        bool saw_choice_prompt = false;
        json result;
        const std::string err = session.read(
            [&](const std::string& phase, int, int) {
                if (phase == "ocrChoiceNeeded") {
                    saw_choice_prompt = true;
                }
                return true;
            },
            result, /*stop_before_ocr=*/true);

        REQUIRE(err.empty());
        CHECK_FALSE(saw_choice_prompt);
        CHECK_FALSE(result.value("handedOffToManualOcr", false));
    }

    SECTION("pure text PDF (chromium-sample.pdf)") {
        test::TempDir work;
        Session session(work.path() / "text", pdf_fixture("chromium-sample.pdf"), 85,
                        bundled_fonts_dir());
        const json opened = session.inspect(make_ocr({"eng"}), /*stop_before_ocr=*/true);
        REQUIRE(opened.value("opened", false));

        bool saw_choice_prompt = false;
        json result;
        const std::string err = session.read(
            [&](const std::string& phase, int, int) {
                if (phase == "ocrChoiceNeeded") {
                    saw_choice_prompt = true;
                }
                return true;
            },
            result, /*stop_before_ocr=*/true);

        REQUIRE(err.empty());
        CHECK_FALSE(saw_choice_prompt);
    }
}

TEST_CASE("stopBeforeOcr pauses scanned PDFs and honors auto, manual, and cancel decisions",
          "[ocr][stop_before_ocr][025]") {
    REQUIRE_FALSE(find_reader().empty());

    SECTION("auto choice resumes Pass 2-4 seamlessly without re-running Pass 1") {
        test::TempDir work;
        Session session(work.path() / "auto", ocr_fixture("scan-bilingual-ru-en.pdf"), 85,
                        bundled_fonts_dir());
        const json opened = session.inspect(make_ocr({"eng", "rus"}), /*stop_before_ocr=*/true);
        REQUIRE(opened.value("opened", false));
        const int total_pages = opened.value("pages", 0);
        REQUIRE(total_pages > 0);

        std::atomic<int> choice_ocr_pages{0};
        std::atomic<int> choice_total_pages{0};
        std::atomic<int> pass1_page_events{0};
        std::thread decider;

        json result;
        const std::string err = session.read(
            [&](const std::string& phase, int done, int total) {
                if (phase == "read" && done > 0) {
                    ++pass1_page_events;
                } else if (phase == "ocrChoiceNeeded") {
                    choice_ocr_pages = done;
                    choice_total_pages = total;
                    decider = std::thread([&] {
                        std::this_thread::sleep_for(std::chrono::milliseconds(30));
                        CHECK(session.decide_ocr("auto"));
                    });
                }
                return true;
            },
            result, /*stop_before_ocr=*/true);

        if (decider.joinable()) {
            decider.join();
        }
        REQUIRE(err.empty());
        CHECK(choice_ocr_pages.load() > 0);
        CHECK(choice_total_pages.load() == total_pages);
        // Pass 1 ran strictly once.
        CHECK(pass1_page_events.load() == total_pages);
        REQUIRE(result.contains("ocr"));
        CHECK(result["ocr"]["used"] == true);
    }

    SECTION("manual choice hands off cleanly keeping PDF path accessible") {
        test::TempDir work;
        Session session(work.path() / "manual", ocr_fixture("scan-bilingual-ru-en.pdf"), 85,
                        bundled_fonts_dir());
        const json opened = session.inspect(make_ocr({"eng", "rus"}), /*stop_before_ocr=*/true);
        REQUIRE(opened.value("opened", false));

        std::thread decider;
        json result;
        const std::string err = session.read(
            [&](const std::string& phase, int, int) {
                if (phase == "ocrChoiceNeeded") {
                    decider = std::thread([&] {
                        std::this_thread::sleep_for(std::chrono::milliseconds(20));
                        CHECK(session.decide_ocr("manual"));
                    });
                }
                return true;
            },
            result, /*stop_before_ocr=*/true);

        if (decider.joinable()) {
            decider.join();
        }
        REQUIRE(err.empty());
        CHECK(result.value("handedOffToManualOcr", false));
        CHECK(std::filesystem::is_regular_file(session.pdf_path()));
    }

    SECTION("cancel choice aborts cleanly") {
        test::TempDir work;
        Session session(work.path() / "cancel", ocr_fixture("scan-bilingual-ru-en.pdf"), 85,
                        bundled_fonts_dir());
        const json opened = session.inspect(make_ocr({"eng", "rus"}), /*stop_before_ocr=*/true);
        REQUIRE(opened.value("opened", false));

        std::thread decider;
        json result;
        const std::string err = session.read(
            [&](const std::string& phase, int, int) {
                if (phase == "ocrChoiceNeeded") {
                    decider = std::thread([&] {
                        std::this_thread::sleep_for(std::chrono::milliseconds(20));
                        CHECK(session.decide_ocr("cancel"));
                    });
                }
                return true;
            },
            result, /*stop_before_ocr=*/true);

        if (decider.joinable()) {
            decider.join();
        }
        CHECK(err == "cancelled");
    }

    SECTION("Batch Converter path (stopBeforeOcr=false) never pauses on scanned PDFs") {
        test::TempDir work;
        Session session(work.path() / "batch", ocr_fixture("scan-bilingual-ru-en.pdf"), 85,
                        bundled_fonts_dir());
        const json opened = session.inspect(make_ocr({"eng", "rus"}), /*stop_before_ocr=*/false);
        REQUIRE(opened.value("opened", false));

        bool saw_choice = false;
        json result;
        const std::string err = session.read(
            [&](const std::string& phase, int, int) {
                if (phase == "ocrChoiceNeeded") {
                    saw_choice = true;
                }
                return true;
            },
            result, /*stop_before_ocr=*/false);

        REQUIRE(err.empty());
        CHECK_FALSE(saw_choice);
        CHECK(result["ocr"]["used"] == true);
    }
}
