// Feature 025 (T042): Catch2 tests for .fb2ocr XML serialization, hardened libxml2 parsing,
// atomic streaming save with raw source.pdf pass-through, hostile archive rejection, and
// is_ocr_project_archive sniffing.
#include "test_support.hpp"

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

OcrProjectDocument sample_project() {
    OcrProjectDocument doc;
    doc.schema_version = 1;
    doc.source_file_name = "Dune Scan.pdf";
    doc.source_page_count = 2;
    doc.description_xml =
        "<description><title-info><genre>sf</genre><author><last-name>Herbert</last-name></author>"
        "<book-title>Dune</book-title><lang>en</lang></title-info>"
        "<document-info><author><nickname>Test</nickname></author><date>2026</date>"
        "<id>dune-1</id><version>1.0</version></document-info></description>";

    OcrLogicalPage p1;
    p1.id = "lp_1";
    p1.source_page = 1;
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
    p2.id = "lp_2";
    p2.source_page = 2;
    p2.split = {"verticalLeft", 0.51};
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
    doc.cover = OcrCoverTarget{"area", "lp_1", "a_1", true};
    return doc;
}

}  // namespace

TEST_CASE(".fb2ocr XML serialization and hardened parsing round-trips cleanly",
          "[ocr][archive][025]") {
    const OcrProjectDocument orig = sample_project();
    const std::string xml = serialize_project_xml(orig);
    const XmlParseResult parsed = parse_project_xml(xml);
    REQUIRE(parsed.ok);
    CHECK_FALSE(parsed.unsupported_version);
    CHECK(parsed.project.schema_version == 1);
    CHECK(parsed.project.source_file_name == orig.source_file_name);
    CHECK(parsed.project.source_page_count == 2);
    CHECK(parsed.project.description_xml == orig.description_xml);
    REQUIRE(parsed.project.cover.has_value());
    CHECK(parsed.project.cover->kind == "area");
    CHECK(parsed.project.cover->page_id == "lp_1");
    CHECK(parsed.project.cover->area_id == "a_1");
    REQUIRE(parsed.project.pages.size() == 2);
    CHECK(parsed.project.pages[0].transform.rotation_cw == 90);
    CHECK(parsed.project.pages[0].cleanup.background_norm);
    CHECK(parsed.project.pages[1].ignored);
    CHECK(parsed.project.pages[1].split.kind == "verticalLeft");
    REQUIRE(parsed.project.pages[1].areas.size() == 2);
    REQUIRE(parsed.project.pages[1].areas[0].recognition.has_value());
    CHECK(parsed.project.pages[1].areas[0].recognition->text ==
          "Глава 1\nТекст с кавычками <>& и переносом.");
    CHECK(parsed.project.pages[1].areas[0].recognition->user_edited);
    REQUIRE(parsed.project.pages[1].areas[0].recognition->uncertain_words.size() == 1);
    CHECK(parsed.project.pages[1].areas[0].recognition->uncertain_words[0].conf == 62);
}

TEST_CASE(".fb2ocr XML rejects future major versions and XXE payloads",
          "[ocr][archive][security][025]") {
    const std::string future_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<fb2ocr-project version=\"2\" xmlns=\"urn:mfbe:ocr-project:1\"/>";
    const auto future = parse_project_xml(future_xml);
    CHECK_FALSE(future.ok);
    CHECK(future.unsupported_version);

    const std::string xxe_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<!DOCTYPE foo [<!ENTITY ext SYSTEM \"file:///etc/passwd\">]>"
        "<fb2ocr-project version=\"1\" xmlns=\"urn:mfbe:ocr-project:1\">"
        "<source filename=\"&ext;\" pages=\"1\"/>"
        "</fb2ocr-project>";
    const auto xxe = parse_project_xml(xxe_xml);
    // Hardened libxml2 (XML_PARSE_NO_XXE) refuses external entity expansion outright or leaves it
    // unexpanded; it must NEVER leak /etc/passwd contents.
    if (xxe.ok) {
        CHECK(xxe.project.source_file_name.find("root:") == std::string::npos);
    }
}

TEST_CASE(".fb2ocr archive save, in-place pass-through re-save, reopen, and sniffing",
          "[ocr][archive][025]") {
    test::TempDir tmp;
    const std::filesystem::path src_pdf = tmp.path() / "orig.pdf";
    std::string pdf_bytes = "%PDF-1.7\n" + std::string(120 * 1024, 'P') + "\n%%EOF\n";
    atomic_file::write_atomic(src_pdf, pdf_bytes);

    const std::filesystem::path proj_path = tmp.path() / "book.fb2ocr";
    OcrProjectDocument proj = sample_project();
    std::string err;
    std::uint64_t written = 0;

    REQUIRE(save_ocr_project_archive(proj_path, proj, src_pdf, std::nullopt, err, written));
    CHECK(written > pdf_bytes.size());
    CHECK(is_ocr_project_archive(proj_path));

    // Delete original external PDF and re-save in place using raw pass-through from proj_path!
    std::filesystem::remove(src_pdf);
    proj.pages[0].ignored = true;
    REQUIRE(save_ocr_project_archive(proj_path, proj, src_pdf, proj_path, err, written));

    const std::filesystem::path extracted_pdf = tmp.path() / "scratch" / "source.pdf";
    const auto reopened = open_ocr_project_archive(proj_path, extracted_pdf);
    REQUIRE(reopened.ok);
    CHECK(reopened.project.pages[0].ignored);
    CHECK(atomic_file::read_file(extracted_pdf) == pdf_bytes);
}

TEST_CASE(".fb2ocr archive opener rejects hostile/corrupt archives",
          "[ocr][archive][security][025]") {
    test::TempDir tmp;
    const std::filesystem::path out_pdf = tmp.path() / "out.pdf";

    SECTION("path traversal entry rejected") {
        const std::filesystem::path bad = tmp.path() / "traversal.fb2ocr";
        {
            archive::StreamingZipWriter w(bad, "traversal.fb2ocr");
            w.write_memory_entry("../evil.txt", true, "bad");
            w.write_memory_entry("project.xml", true, serialize_project_xml(sample_project()));
            w.write_memory_entry("source.pdf", false, "%PDF-1.4\n%%EOF\n");
            w.finish();
        }
        CHECK_FALSE(is_ocr_project_archive(bad));
        const auto res = open_ocr_project_archive(bad, out_pdf);
        CHECK_FALSE(res.ok);
    }

    SECTION("non-PDF source.pdf header rejected") {
        const std::filesystem::path bad = tmp.path() / "notpdf.fb2ocr";
        {
            archive::StreamingZipWriter w(bad, "notpdf.fb2ocr");
            w.write_memory_entry("project.xml", true, serialize_project_xml(sample_project()));
            w.write_memory_entry("source.pdf", false, "NOT_A_PDF_FILE_AT_ALL");
            w.finish();
        }
        const auto res = open_ocr_project_archive(bad, out_pdf);
        CHECK_FALSE(res.ok);
    }

    SECTION("ZIP with .fb2 entry is not misidentified as .fb2ocr") {
        const std::filesystem::path fb2_zip = tmp.path() / "book.fb2.zip";
        {
            archive::StreamingZipWriter w(fb2_zip, "book.fb2.zip");
            w.write_memory_entry("book.fb2", true, "<FictionBook/>");
            w.write_memory_entry("project.xml", true, "<x/>");
            w.write_memory_entry("source.pdf", false, "%PDF-1.4");
            w.finish();
        }
        CHECK_FALSE(is_ocr_project_archive(fb2_zip));
    }
}
