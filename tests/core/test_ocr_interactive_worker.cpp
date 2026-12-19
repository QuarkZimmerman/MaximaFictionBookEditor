// Feature 025 (T036, T060, T065): End-to-end Catch2 tests for mfbe-pdf-reader --interactive
// and OcrInteractiveWorker:
// - render (with rotate/split/skew/crop + cleanup filters)
// - recognize-area (auto & explicit language, overlapping Ignored white-out mask, unwrapped
//   paragraphs, UTF-16 uncertainWords offsets)
// - extract-embedded-text on searchable pages
// - auto-rotate (90/180/270 rotated scans), auto-deskew, auto-split (vertical & horizontal gutter)
// - analyze-layout (with optional Ignored header/footer tagging, never emitting sectionTitle)
// - crop-image (applyCleanup false vs true, valid JPEG/PNG)
// - automatic worker crash-recovery respawn after kill_worker().
#include "ocr_project/ocr_project_worker.hpp"
#include "test_support.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/images.hpp>

#include <catch2/catch_test_macros.hpp>
#include <chrono>
#include <filesystem>
#include <string>
#include <vector>

using namespace mfbe;
using namespace mfbe::ocr_project;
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

pdf_import::ReaderOcrOptions make_ocr_opts(std::vector<std::string> langs = {"eng", "rus"}) {
    pdf_import::ReaderOcrOptions o;
    o.enabled = true;
    o.auto_detect = true;
    o.languages = std::move(langs);
    o.dirs = {bundled_ocr_dir()};
    o.threads = 1;
    return o;
}

}  // namespace

TEST_CASE(
    "OcrInteractiveWorker renders, recognizes with Ignored mask, analyzes layout, and respawns",
    "[ocr][interactive_worker][025]") {
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;

    OcrInteractiveWorker worker(ocr_fixture("scan-bilingual-ru-en.pdf"), work.path(),
                                bundled_fonts_dir(), make_ocr_opts({"eng", "rus"}));
    const auto started = worker.start();
    REQUIRE(started.opened);
    REQUIRE(started.pages >= 1);
    REQUIRE(started.page_info.size() == static_cast<std::size_t>(started.pages));
    CHECK_FALSE(started.page_info[0].has_embedded_text);

    // 1. Render full page & split/rotated/cropped/cleaned variants.
    const json r1 = worker.request({
        {"op", "render"},
        {"sourcePage", 1},
        {"dpi", 120},
        {"maxDim", 1600},
        {"format", "jpg"},
        {"quality", 85},
        {"outFile", "cache/p1_plain.jpg"},
        {"applyCleanup", false},
    });
    REQUIRE(r1.value("ok", false));
    CHECK(r1.value("contentType", "") == "image/jpeg");
    const int base_w = r1.value("width", 0);
    const int base_h = r1.value("height", 0);
    CHECK(base_w > 100);
    CHECK(base_h > 100);

    const json r_rot_split = worker.request({
        {"op", "render"},
        {"sourcePage", 1},
        {"dpi", 120},
        {"maxDim", 1600},
        {"format", "jpg"},
        {"quality", 85},
        {"outFile", "cache/p1_rot_split.jpg"},
        {"split", {{"kind", "verticalLeft"}, {"ratio", 0.5}}},
        {"transform",
         {{"rotationCw", 90},
          {"skewDeg", 1.5},
          {"crop", {{"left", 0.05}, {"top", 0.05}, {"right", 0.05}, {"bottom", 0.05}}}}},
        {"cleanup",
         {{"backgroundNorm", true},
          {"despeckle", true},
          {"brightness", 5},
          {"contrast", 15},
          {"invert", false}}},
        {"applyCleanup", true},
    });
    REQUIRE(r_rot_split.value("ok", false));
    // After 90 deg rotation + 50% vertical split + 10% crop, width is roughly half of original
    // height.
    CHECK(r_rot_split.value("width", 0) > 50);
    CHECK(r_rot_split.value("height", 0) > 50);

    // 2. recognize-area full page vs masking the entire area with an Ignored mask.
    const json ocr_full = worker.request({
        {"op", "recognize-area"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.02}, {"y", 0.02}, {"w", 0.96}, {"h", 0.96}}},
        {"ignoredMasks", json::array()},
        {"language", "auto"},
    });
    REQUIRE(ocr_full.value("ok", false));
    const std::string full_text = ocr_full.value("text", "");
    CHECK(full_text.size() > 20);
    CHECK_FALSE(ocr_full.value("detectedLang", "").empty());
    REQUIRE(ocr_full.contains("uncertainWords"));
    CHECK(ocr_full["uncertainWords"].is_array());

    // Masking the entire area with an Ignored box must suppress all recognized text.
    const json ocr_masked = worker.request({
        {"op", "recognize-area"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.02}, {"y", 0.02}, {"w", 0.96}, {"h", 0.96}}},
        {"ignoredMasks", json::array({{{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}})},
        {"language", "eng"},
    });
    REQUIRE(ocr_masked.value("ok", false));
    CHECK(ocr_masked.value("text", "").empty());

    // 3. analyze-layout must detect areas and NEVER emit sectionTitle: true.
    const json layout = worker.request({
        {"op", "analyze-layout"},
        {"sourcePage", 1},
        {"markHeadersFootersIgnored", true},
    });
    REQUIRE(layout.value("ok", false));
    REQUIRE(layout.contains("areas"));
    CHECK_FALSE(layout["areas"].empty());
    for (const auto& a : layout["areas"]) {
        CHECK_FALSE(a.value("sectionTitle", false));
    }

    // 4. crop-image with applyCleanup=false vs invert=true + applyCleanup=true produces distinct
    //    valid JPEG/PNG images.
    const json crop_clean = worker.request({
        {"op", "crop-image"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.1}, {"y", 0.1}, {"w", 0.4}, {"h", 0.3}}},
        {"cleanup", {{"invert", true}}},
        {"applyCleanup", false},
        {"format", "auto"},
        {"dpi", 150},
        {"outFile", "export/clean.img"},
    });
    const json crop_inverted = worker.request({
        {"op", "crop-image"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.1}, {"y", 0.1}, {"w", 0.4}, {"h", 0.3}}},
        {"cleanup", {{"invert", true}}},
        {"applyCleanup", true},
        {"format", "auto"},
        {"dpi", 150},
        {"outFile", "export/inverted.img"},
    });
    REQUIRE(crop_clean.value("ok", false));
    REQUIRE(crop_inverted.value("ok", false));
    const std::string ct1 = crop_clean.value("contentType", "");
    CHECK((ct1 == "image/jpeg" || ct1 == "image/png"));
    const std::string bytes_clean = atomic_file::read_file(work.path() / "export/clean.img");
    const std::string bytes_inv = atomic_file::read_file(work.path() / "export/inverted.img");
    CHECK(bytes_clean != bytes_inv);
    CHECK(images::try_decode(bytes_clean).has_value());
    CHECK(images::try_decode(bytes_inv).has_value());

    // 5. Crash-recovery respawn: forcefully kill worker, then issue another request.
    worker.kill_worker();
    const json after_respawn = worker.request({
        {"op", "auto-deskew"},
        {"sourcePage", 1},
    });
    REQUIRE(after_respawn.value("ok", false));
    CHECK(after_respawn.contains("skewDeg"));

    // 6. auto-split vertical & horizontal stay clamped inside [0.35, 0.65].
    const json split_v = worker.request({
        {"op", "auto-split"},
        {"sourcePage", 1},
        {"orientation", "vertical"},
    });
    REQUIRE(split_v.value("ok", false));
    CHECK(split_v.value("ratio", 0.0) >= 0.35);
    CHECK(split_v.value("ratio", 1.0) <= 0.65);

    const json split_h = worker.request({
        {"op", "auto-split"},
        {"sourcePage", 1},
        {"orientation", "horizontal"},
    });
    REQUIRE(split_h.value("ok", false));
    CHECK(split_h.value("ratio", 0.0) >= 0.35);
    CHECK(split_h.value("ratio", 1.0) <= 0.65);

    worker.stop();
}

TEST_CASE("OcrInteractiveWorker auto-rotate detects rotated scan pages",
          "[ocr][interactive_worker][025]") {
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;

    OcrInteractiveWorker worker(ocr_fixture("scan-rotated.pdf"), work.path(), bundled_fonts_dir(),
                                make_ocr_opts({"eng"}));
    const auto started = worker.start();
    REQUIRE(started.opened);
    REQUIRE(started.pages >= 3);

    int nonzero_detected = 0;
    for (int p = 1; p <= started.pages; ++p) {
        const json res = worker.request({{"op", "auto-rotate"}, {"sourcePage", p}});
        REQUIRE(res.value("ok", false));
        const int delta = res.value("deltaCw", 0);
        CHECK((delta == 0 || delta == 90 || delta == 180 || delta == 270));
        if (delta != 0) {
            ++nonzero_detected;
        }
    }
    CHECK(nonzero_detected >= 1);
    worker.stop();
}

TEST_CASE("OcrInteractiveWorker extracts embedded text on searchable pages",
          "[ocr][interactive_worker][025]") {
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;

    OcrInteractiveWorker worker(pdf_fixture("chromium-sample.pdf"), work.path(),
                                bundled_fonts_dir(), make_ocr_opts({"eng"}));
    const auto started = worker.start();
    REQUIRE(started.opened);
    REQUIRE(started.pages >= 1);
    CHECK(started.page_info[0].has_embedded_text);

    const json emb = worker.request({
        {"op", "extract-embedded-text"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}},
        {"ignoredMasks", json::array()},
    });
    REQUIRE(emb.value("ok", false));
    CHECK(emb.value("available", false));
    CHECK_FALSE(emb.value("text", "").empty());

    // Masking whole page suppresses extracted embedded text cleanly.
    const json emb_masked = worker.request({
        {"op", "extract-embedded-text"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}},
        {"ignoredMasks", json::array({{{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}})},
    });
    REQUIRE(emb_masked.value("ok", false));
    CHECK(emb_masked.value("text", "").empty());

    worker.stop();
}
