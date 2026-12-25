// Feature 025 (schema v2): Catch2 tests for UUID page-backed `.fb2ocr` XML serialization,
// hardened libxml2 parsing, lossless STORE PNG + DEFLATE `.text.json` archive save/reopen with
// zero-copy raw pass-through, embedded text geometric split/extract, hostile archive rejection,
// and `is_ocr_project_archive` sniffing.
#include "test_support.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <filesystem>
#include <fstream>
#include <string>

using namespace mfbe;
using namespace mfbe::ocr_project;

namespace {

std::string make_fake_png(char fill = 'P', std::size_t payload_len = 4096) {
    std::string bytes;
    const unsigned char sig[8] = {0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
    bytes.append(reinterpret_cast<const char*>(sig), sizeof(sig));
    bytes.append(payload_len, fill);
    return bytes;
}

OcrProjectDocument sample_project() {
    OcrProjectDocument doc;
    doc.schema_version = kProjectSchemaVersion;
    doc.source_file_name = "Dune Scan.pdf";
    doc.description_xml =
        "<description><title-info><genre>sf</genre><author><last-name>Herbert</last-name></author>"
        "<book-title>Dune</book-title><lang>en</lang></title-info>"
        "<document-info><author><nickname>Test</nickname></author><date>2026</date>"
        "<id>dune-1</id><version>1.0</version></document-info></description>";

    OcrLogicalPage p1;
    p1.id = "11111111-1111-4111-8111-111111111111";
    p1.image_entry = "pages/" + p1.id + ".png";
    p1.width_px = 1200;
    p1.height_px = 1800;
    p1.dpi = 300;
    p1.transform.rotation_cw = 90;
    p1.transform.skew_deg = -1.25;
    p1.transform.crop = {0.02, 0.03, 0.04, 0.05};
    p1.cleanup = {true, true, 5, 10, false};
    p1.ignored = false;

    OcrPageArea a1;
    a1.id = "a_1";
    a1.type = "image";
    a1.order = 1;
    a1.rect = {0.05, 0.05, 0.90, 0.90};
    a1.apply_page_cleanup = true;
    p1.areas.push_back(a1);

    OcrLogicalPage p2;
    p2.id = "22222222-2222-4222-8222-222222222222";
    p2.image_entry = "pages/" + p2.id + ".png";
    p2.text_entry = "pages/" + p2.id + ".text.json";
    p2.has_embedded_text = true;
    p2.width_px = 1400;
    p2.height_px = 2000;
    p2.dpi = 400;
    p2.ignored = true;

    OcrPageArea a2;
    a2.id = "a_2";
    a2.type = "text";
    a2.order = 1;
    a2.rect = {0.10, 0.12, 0.80, 0.70};
    a2.language = "rus";
    a2.section_title = true;
    OcrAreaRecognition rec;
    rec.text = "Глава 1\nТекст с кавычками <>& и переносом.";
    rec.source = "ocr";
    rec.detected_lang = "ru";
    rec.user_edited = true;
    rec.stale = false;
    rec.uncertain_words.push_back(
        OcrUncertainWord{6, 7, 62, NormalizedRect{0.15, 0.15, 0.04, 0.02}});
    a2.recognition = rec;
    p2.areas.push_back(a2);

    OcrPageArea a3;
    a3.id = "a_3";
    a3.type = "ignored";
    a3.order = 0;
    a3.rect = {0.30, 0.01, 0.40, 0.04};
    p2.areas.push_back(a3);

    doc.pages = {p1, p2};
    doc.cover = OcrCoverTarget{"area", p1.id, "a_1", true};
    return doc;
}

}  // namespace

TEST_CASE(".fb2ocr schema v2 XML serialization and hardened parsing round-trips cleanly",
          "[ocr][archive][025]") {
    const OcrProjectDocument orig = sample_project();
    const std::string xml = serialize_project_xml(orig);
    CHECK(xml.find("version=\"3\"") != std::string::npos);
    CHECK(xml.find("image=\"pages/11111111-1111-4111-8111-111111111111.png\"") !=
          std::string::npos);
    CHECK(xml.find("text=\"pages/22222222-2222-4222-8222-222222222222.text.json\"") !=
          std::string::npos);

    const XmlParseResult parsed = parse_project_xml(xml);
    REQUIRE(parsed.ok);
    CHECK_FALSE(parsed.unsupported_version);
    CHECK(parsed.loaded_schema_version == kProjectSchemaVersion);
    CHECK(parsed.project.schema_version == kProjectSchemaVersion);
    CHECK(parsed.project.source_file_name == orig.source_file_name);
    CHECK(parsed.project.source_page_count == 2);
    CHECK(parsed.project.description_xml == orig.description_xml);
    REQUIRE(parsed.project.cover.has_value());
    CHECK(parsed.project.cover->kind == "area");
    CHECK(parsed.project.cover->page_id == orig.pages[0].id);
    CHECK(parsed.project.cover->area_id == "a_1");
    REQUIRE(parsed.project.pages.size() == 2);
    CHECK(parsed.project.pages[0].image_entry == orig.pages[0].image_entry);
    CHECK(parsed.project.pages[0].width_px == 1200);
    CHECK(parsed.project.pages[0].height_px == 1800);
    CHECK(parsed.project.pages[0].dpi == 300);
    CHECK_FALSE(parsed.project.pages[0].has_embedded_text);
    CHECK(parsed.project.pages[0].transform.rotation_cw == 90);
    CHECK(parsed.project.pages[0].cleanup.background_norm);
    CHECK(parsed.project.pages[1].ignored);
    CHECK(parsed.project.pages[1].has_embedded_text);
    CHECK(parsed.project.pages[1].text_entry == orig.pages[1].text_entry);
    CHECK(parsed.project.pages[1].dpi == 400);
    REQUIRE(parsed.project.pages[1].areas.size() == 2);
    REQUIRE(parsed.project.pages[1].areas[0].recognition.has_value());
    CHECK(parsed.project.pages[1].areas[0].recognition->text ==
          "Глава 1\nТекст с кавычками <>& и переносом.");
    CHECK(parsed.project.pages[1].areas[0].recognition->user_edited);
    REQUIRE(parsed.project.pages[1].areas[0].recognition->uncertain_words.size() == 1);
    CHECK(parsed.project.pages[1].areas[0].recognition->uncertain_words[0].conf == 62);
}

TEST_CASE(".fb2ocr XML rejects future versions, unsafe page paths, and XXE payloads",
          "[ocr][archive][security][025]") {
    const std::string future_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<fb2ocr-project version=\"4\" xmlns=\"urn:mfbe:ocr-project:4\"/>";
    const auto future = parse_project_xml(future_xml);
    CHECK_FALSE(future.ok);
    CHECK(future.unsupported_version);
    CHECK(future.loaded_schema_version == 4);

    const std::string unsafe_entry_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<fb2ocr-project version=\"2\" xmlns=\"urn:mfbe:ocr-project:2\">"
        "  <pages><page id=\"p1\" image=\"../evil.png\" ignored=\"false\"><areas/></page></pages>"
        "</fb2ocr-project>";
    CHECK_FALSE(parse_project_xml(unsafe_entry_xml).ok);

    const std::string xxe_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<!DOCTYPE foo [<!ENTITY ext SYSTEM \"file:///etc/passwd\">]>"
        "<fb2ocr-project version=\"2\" xmlns=\"urn:mfbe:ocr-project:2\" source-name=\"&ext;\"/>";
    const auto xxe = parse_project_xml(xxe_xml);
    if (xxe.ok) {
        CHECK(xxe.project.source_file_name.find("root:") == std::string::npos);
    }
}

TEST_CASE(
    ".fb2ocr schema v2 stores PNGs uncompressed (STORE), deflates metadata, and passes "
    "unchanged PNGs through on reorder & re-save",
    "[ocr][archive][025]") {
    test::TempDir tmp;
    const std::filesystem::path assets_dir = tmp.path() / "assets";
    std::filesystem::create_directories(assets_dir / "pages");

    OcrProjectDocument proj = sample_project();
    const std::string png1 = make_fake_png('A', 64 * 1024);
    const std::string png2 = make_fake_png('B', 64 * 1024);
    atomic_file::write_atomic(assets_dir / proj.pages[0].image_entry, png1);
    atomic_file::write_atomic(assets_dir / proj.pages[1].image_entry, png2);

    OcrPageEmbeddedText emb;
    emb.words.push_back(OcrEmbeddedWord{0.1, 0.1, 0.2, 0.04, 0, 0, 0, "Hello", true});
    emb.words.push_back(OcrEmbeddedWord{0.35, 0.1, 0.2, 0.04, 0, 0, 0, "world", false});
    std::string txt_err;
    REQUIRE(save_page_embedded_text(assets_dir / proj.pages[1].text_entry, emb, txt_err));

    const std::filesystem::path proj_path = tmp.path() / "book.fb2ocr";
    std::string err;
    std::uint64_t written = 0;
    REQUIRE(save_ocr_project_archive(proj_path, proj, assets_dir, std::nullopt, err, written));
    CHECK(is_ocr_project_archive(proj_path));

    // Verify ZIP central directory compression methods: PNGs MUST be STORE (0), XML/JSON DEFLATE
    // (8).
    {
        std::ifstream in(proj_path, std::ios::binary);
        const auto sz = std::filesystem::file_size(proj_path);
        const auto recs = archive::read_source_central_directory(
            in, static_cast<std::uint64_t>(sz), platform::utf8_from_path(proj_path));
        bool saw_xml = false, saw_png1 = false, saw_png2 = false, saw_txt2 = false;
        for (const auto& r : recs) {
            if (r.raw_name == "project.xml") {
                saw_xml = true;
                CHECK(r.method == 8);
            } else if (r.raw_name == proj.pages[0].image_entry) {
                saw_png1 = true;
                CHECK(r.method == 0);
            } else if (r.raw_name == proj.pages[1].image_entry) {
                saw_png2 = true;
                CHECK(r.method == 0);
            } else if (r.raw_name == proj.pages[1].text_entry) {
                saw_txt2 = true;
                CHECK(r.method == 8);
            }
        }
        CHECK(saw_xml);
        CHECK(saw_png1);
        CHECK(saw_png2);
        CHECK(saw_txt2);
    }

    // Remove the scratch PNGs, reorder spine pages (swap p1 & p2), and re-save in place using
    // zero-copy 64 KiB raw pass-through from proj_path!
    std::filesystem::remove(assets_dir / proj.pages[0].image_entry);
    std::filesystem::remove(assets_dir / proj.pages[1].image_entry);
    std::swap(proj.pages[0], proj.pages[1]);
    REQUIRE(save_ocr_project_archive(proj_path, proj, assets_dir, proj_path, err, written));

    const std::filesystem::path extract_dir = tmp.path() / "reopened_scratch";
    const auto reopened = open_ocr_project_archive(proj_path, extract_dir);
    REQUIRE(reopened.ok);
    REQUIRE(reopened.project.pages.size() == 2);
    // Reordered spine carries every page's UUID, PNG, embedded text sidecar, and areas together.
    CHECK(reopened.project.pages[0].id == "22222222-2222-4222-8222-222222222222");
    CHECK(reopened.project.pages[0].has_embedded_text);
    CHECK(reopened.project.pages[1].id == "11111111-1111-4111-8111-111111111111");
    CHECK(atomic_file::read_file(reopened.extracted_pages.at(reopened.project.pages[0].id)) ==
          png2);
    CHECK(atomic_file::read_file(reopened.extracted_pages.at(reopened.project.pages[1].id)) ==
          png1);
    OcrPageEmbeddedText loaded_emb;
    REQUIRE(load_page_embedded_text(reopened.extracted_texts.at(reopened.project.pages[0].id),
                                    loaded_emb, txt_err));
    REQUIRE(loaded_emb.words.size() == 2);
    CHECK(loaded_emb.words[0].text == "Hello");
    CHECK(loaded_emb.words[1].text == "world");
}

TEST_CASE("Embedded text sidecar transforms, splits physically, and extracts cleanly per rect",
          "[ocr][embedded_text][025]") {
    OcrPageEmbeddedText page;
    // Left half words (x ~ 0.1..0.4) and right half words (x ~ 0.6..0.9).
    page.words.push_back(OcrEmbeddedWord{0.10, 0.20, 0.12, 0.03, 0, 0, 0, "Left", true});
    page.words.push_back(OcrEmbeddedWord{0.25, 0.20, 0.12, 0.03, 0, 0, 0, "side-", false});
    page.words.push_back(OcrEmbeddedWord{0.10, 0.25, 0.12, 0.03, 0, 0, 1, "word", false});
    page.words.push_back(OcrEmbeddedWord{0.60, 0.20, 0.15, 0.03, 0, 0, 0, "Right", true});
    page.words.push_back(OcrEmbeddedWord{0.78, 0.20, 0.12, 0.03, 0, 0, 0, "page", false});
    page.words.push_back(OcrEmbeddedWord{0.60, 0.40, 0.15, 0.03, 0, 1, 2, "Footer", false});

    const auto split = split_embedded_text(page, OcrPageTransform{}, "vertical", 0.5);
    REQUIRE(split.first.words.size() == 3);
    REQUIRE(split.second.words.size() == 3);
    // Coordinates in first half scaled by 1 / 0.5 = 2x.
    CHECK(split.first.words[0].x >= 0.19);
    CHECK(split.first.words[0].x <= 0.21);
    // Coordinates in second half shifted by -0.5 and scaled by 2x -> 0.60 maps to 0.20.
    CHECK(split.second.words[0].x >= 0.19);
    CHECK(split.second.words[0].x <= 0.21);

    // Hyphenated line wrap rejoins cleanly in left half.
    const std::string left_text = extract_embedded_text_for_rect(
        split.first, OcrPageTransform{}, NormalizedRect{0.0, 0.0, 1.0, 1.0}, {});
    CHECK(left_text == "Left sideword");

    // Ignored mask suppresses "Footer" in right half while keeping "Right page".
    const std::string right_text = extract_embedded_text_for_rect(
        split.second, OcrPageTransform{}, NormalizedRect{0.0, 0.0, 1.0, 1.0},
        {NormalizedRect{0.0, 0.35, 1.0, 0.20}});
    CHECK(right_text == "Right page");
}

TEST_CASE(".fb2ocr archive opener rejects hostile/corrupt and outdated v1 archives",
          "[ocr][archive][security][025]") {
    test::TempDir tmp;
    const std::filesystem::path extract_dir = tmp.path() / "bad_scratch";

    SECTION("path traversal entry rejected") {
        const std::filesystem::path bad = tmp.path() / "traversal.fb2ocr";
        {
            archive::StreamingZipWriter w(bad, "traversal.fb2ocr");
            w.write_memory_entry("../evil.txt", true, "bad");
            w.write_memory_entry("project.xml", true, serialize_project_xml(sample_project()));
            w.write_memory_entry("pages/11111111-1111-4111-8111-111111111111.png", false,
                                 make_fake_png());
            w.finish();
        }
        CHECK_FALSE(is_ocr_project_archive(bad));
        CHECK_FALSE(open_ocr_project_archive(bad, extract_dir / "t").ok);
    }

    SECTION("non-PNG page header rejected") {
        OcrProjectDocument p = sample_project();
        p.pages.resize(1);
        const std::filesystem::path bad = tmp.path() / "notpng.fb2ocr";
        {
            archive::StreamingZipWriter w(bad, "notpng.fb2ocr");
            w.write_memory_entry("project.xml", true, serialize_project_xml(p));
            w.write_memory_entry(p.pages[0].image_entry, false, "NOT_A_PNG_AT_ALL");
            w.finish();
        }
        CHECK_FALSE(open_ocr_project_archive(bad, extract_dir / "np").ok);
    }

    SECTION("outdated pre-release v1 archive reports unsupported_version") {
        const std::string legacy_xml =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
            "<fb2ocr-project version=\"1\" xmlns=\"urn:mfbe:ocr-project:1\">\n"
            "  <source filename=\"Legacy.pdf\" pages=\"1\"/>\n"
            "  <pages><page id=\"lp_1\" source-page=\"1\" "
            "ignored=\"false\"><areas/></page></pages>\n"
            "</fb2ocr-project>\n";
        const std::filesystem::path legacy = tmp.path() / "legacy_v1.fb2ocr";
        {
            archive::StreamingZipWriter w(legacy, "legacy_v1.fb2ocr");
            w.write_memory_entry("project.xml", true, legacy_xml);
            w.write_memory_entry("source.pdf", false, "%PDF-1.4\n%%EOF\n");
            w.finish();
        }
        const auto res = open_ocr_project_archive(legacy, extract_dir / "v1");
        CHECK_FALSE(res.ok);
        CHECK(res.unsupported_version);
    }

    SECTION("ZIP with .fb2 entry is not misidentified as .fb2ocr") {
        const std::filesystem::path fb2_zip = tmp.path() / "book.fb2.zip";
        {
            archive::StreamingZipWriter w(fb2_zip, "book.fb2.zip");
            w.write_memory_entry("book.fb2", true, "<FictionBook/>");
            w.write_memory_entry("project.xml", true, "<x/>");
            w.write_memory_entry("pages/p1.png", false, make_fake_png());
            w.finish();
        }
        CHECK_FALSE(is_ocr_project_archive(fb2_zip));
    }
}
