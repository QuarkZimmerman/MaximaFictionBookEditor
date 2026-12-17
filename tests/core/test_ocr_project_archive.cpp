// Feature 025 (T042): Catch2 tests for multi-source .fb2ocr XML serialization, hardened libxml2
// parsing, atomic streaming save with zero-copy raw pass-through across one or many embedded files
// (PDF, TIFF, JPEG, PNG, WebP), legacy single-source.pdf compatibility, hostile archive rejection,
// and is_ocr_project_archive sniffing.
#include "test_support.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <filesystem>
#include <fstream>
#include <map>
#include <string>

using namespace mfbe;
using namespace mfbe::ocr_project;

namespace {

OcrProjectDocument sample_project() {
    OcrProjectDocument doc;
    doc.schema_version = 1;
    doc.source_file_name = "Dune Scan.pdf";
    doc.source_page_count = 2;
    doc.sources.push_back(
        OcrProjectSource{"s_1", "sources/s_1.pdf", "Dune Scan.pdf", "application/pdf", 2});
    doc.description_xml =
        "<description><title-info><genre>sf</genre><author><last-name>Herbert</last-name></author>"
        "<book-title>Dune</book-title><lang>en</lang></title-info>"
        "<document-info><author><nickname>Test</nickname></author><date>2026</date>"
        "<id>dune-1</id><version>1.0</version></document-info></description>";

    OcrLogicalPage p1;
    p1.id = "lp_1";
    p1.source_id = "s_1";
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
    p2.source_id = "s_1";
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

std::string make_fake_tiff() {
    std::string bytes;
    bytes.push_back('I');
    bytes.push_back('I');
    bytes.push_back(0x2A);
    bytes.push_back(0x00);
    bytes.append(4096, 'T');
    return bytes;
}

std::string make_fake_jpeg() {
    std::string bytes;
    bytes.push_back(static_cast<char>(0xFF));
    bytes.push_back(static_cast<char>(0xD8));
    bytes.push_back(static_cast<char>(0xFF));
    bytes.push_back(static_cast<char>(0xE0));
    bytes.append(4096, 'J');
    return bytes;
}

std::string make_fake_png() {
    std::string bytes;
    const unsigned char sig[8] = {0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
    bytes.append(reinterpret_cast<const char*>(sig), sizeof(sig));
    bytes.append(4096, 'P');
    return bytes;
}

std::string make_fake_webp() {
    std::string bytes("RIFF\x20\x00\x00\x00WEBP", 12);
    bytes.append(2048, 'W');
    return bytes;
}

OcrLogicalPage make_page(std::string id, std::string source_id, int source_page) {
    OcrLogicalPage page;
    page.id = std::move(id);
    page.source_id = std::move(source_id);
    page.source_page = source_page;
    return page;
}

}  // namespace

TEST_CASE(".fb2ocr XML serialization and hardened parsing round-trips cleanly",
          "[ocr][archive][025]") {
    const OcrProjectDocument orig = sample_project();
    const std::string xml = serialize_project_xml(orig);
    CHECK(xml.find("<sources>") != std::string::npos);
    CHECK(xml.find("entry=\"sources/s_1.pdf\"") != std::string::npos);
    CHECK(xml.find("media-type=\"application/pdf\"") != std::string::npos);

    const XmlParseResult parsed = parse_project_xml(xml);
    REQUIRE(parsed.ok);
    CHECK_FALSE(parsed.unsupported_version);
    CHECK(parsed.project.schema_version == 1);
    CHECK(parsed.project.source_file_name == orig.source_file_name);
    CHECK(parsed.project.source_page_count == 2);
    REQUIRE(parsed.project.sources.size() == 1);
    CHECK(parsed.project.sources[0].id == "s_1");
    CHECK(parsed.project.sources[0].entry == "sources/s_1.pdf");
    CHECK(parsed.project.sources[0].media_type == "application/pdf");
    CHECK(parsed.project.sources[0].page_count == 2);
    CHECK(parsed.project.description_xml == orig.description_xml);
    REQUIRE(parsed.project.cover.has_value());
    CHECK(parsed.project.cover->kind == "area");
    CHECK(parsed.project.cover->page_id == "lp_1");
    CHECK(parsed.project.cover->area_id == "a_1");
    REQUIRE(parsed.project.pages.size() == 2);
    CHECK(parsed.project.pages[0].source_id == "s_1");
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

TEST_CASE(".fb2ocr XML rejects future major versions, unsafe source paths, and XXE payloads",
          "[ocr][archive][security][025]") {
    const std::string future_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<fb2ocr-project version=\"2\" xmlns=\"urn:mfbe:ocr-project:1\"/>";
    const auto future = parse_project_xml(future_xml);
    CHECK_FALSE(future.ok);
    CHECK(future.unsupported_version);

    const std::string unsafe_entry_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
        "<fb2ocr-project version=\"1\" xmlns=\"urn:mfbe:ocr-project:1\">"
        "  <sources><source id=\"s_1\" entry=\"../evil.png\" filename=\"evil.png\" "
        "media-type=\"image/png\" pages=\"1\"/></sources>"
        "</fb2ocr-project>";
    CHECK_FALSE(parse_project_xml(unsafe_entry_xml).ok);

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

    const std::map<std::string, std::filesystem::path> disk_paths{{"s_1", src_pdf}};
    REQUIRE(save_ocr_project_archive(proj_path, proj, disk_paths, std::nullopt, err, written));
    CHECK(written > pdf_bytes.size());
    CHECK(is_ocr_project_archive(proj_path));

    // Delete original external PDF and re-save in place using raw pass-through from proj_path!
    std::filesystem::remove(src_pdf);
    proj.pages[0].ignored = true;
    REQUIRE(save_ocr_project_archive(proj_path, proj, disk_paths, proj_path, err, written));

    const std::filesystem::path extract_dir = tmp.path() / "scratch";
    const auto reopened = open_ocr_project_archive(proj_path, extract_dir);
    REQUIRE(reopened.ok);
    CHECK(reopened.project.pages[0].ignored);
    REQUIRE(reopened.extracted_sources.count("s_1") == 1);
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_1")) == pdf_bytes);
}

TEST_CASE(".fb2ocr multi-file container supports folders of TIFF, JPEG, PNG, WebP, and PDF sources",
          "[ocr][archive][025]") {
    test::TempDir tmp;
    const std::string tiff_bytes = make_fake_tiff();
    const std::string jpeg_bytes = make_fake_jpeg();
    const std::string png_bytes = make_fake_png();
    const std::string pdf_bytes = "%PDF-1.5\n" + std::string(8192, 'D') + "\n%%EOF\n";
    const std::string webp_bytes = make_fake_webp();

    const std::filesystem::path p_tif = tmp.path() / "001_spread.tif";
    const std::filesystem::path p_jpg = tmp.path() / "002_photo.jpg";
    const std::filesystem::path p_png = tmp.path() / "003_plate.png";
    const std::filesystem::path p_pdf = tmp.path() / "004_appendix.pdf";
    const std::filesystem::path p_webp = tmp.path() / "005_cover.webp";
    atomic_file::write_atomic(p_tif, tiff_bytes);
    atomic_file::write_atomic(p_jpg, jpeg_bytes);
    atomic_file::write_atomic(p_png, png_bytes);
    atomic_file::write_atomic(p_pdf, pdf_bytes);
    atomic_file::write_atomic(p_webp, webp_bytes);

    OcrProjectDocument proj;
    proj.schema_version = 1;
    proj.source_file_name = "Scanned Folio";
    proj.sources = {
        {"s_1", "sources/s_1.tif", "001_spread.tif", "image/tiff", 2},
        {"s_2", "sources/s_2.jpg", "002_photo.jpg", "image/jpeg", 1},
        {"s_3", "sources/s_3.png", "003_plate.png", "image/png", 1},
        {"s_4", "sources/s_4.pdf", "004_appendix.pdf", "application/pdf", 1},
    };
    proj.pages = {
        make_page("lp_1", "s_1", 1),
        make_page("lp_2", "s_1", 2),
        make_page("lp_3", "s_2", 1),
        make_page("lp_4", "s_3", 1),
        make_page("lp_5", "s_4", 1),
    };

    // JSON round-trip preserves all sources and per-page sourceId bindings.
    const OcrProjectDocument from_json = project_from_json(to_json(proj));
    CHECK(from_json.source_file_name == "Scanned Folio");
    CHECK(from_json.source_page_count == 5);
    REQUIRE(from_json.sources.size() == 4);
    CHECK(from_json.sources[0].media_type == "image/tiff");
    CHECK(from_json.pages[1].source_id == "s_1");
    CHECK(from_json.pages[1].source_page == 2);
    CHECK(from_json.pages[2].source_id == "s_2");
    CHECK(from_json.pages[3].source_id == "s_3");
    CHECK(from_json.pages[4].source_id == "s_4");

    // Save 4-file .fb2ocr archive, delete all external originals, then re-save in place adding a
    // 5th source (WebP) so the first 4 use zero-copy raw pass-through while the 5th streams from
    // disk.
    const std::filesystem::path proj_path = tmp.path() / "folio.fb2ocr";
    std::string err;
    std::uint64_t written = 0;
    std::map<std::string, std::filesystem::path> disk_paths{
        {"s_1", p_tif}, {"s_2", p_jpg}, {"s_3", p_png}, {"s_4", p_pdf}};
    REQUIRE(save_ocr_project_archive(proj_path, proj, disk_paths, std::nullopt, err, written));
    CHECK(is_ocr_project_archive(proj_path));

    std::filesystem::remove(p_tif);
    std::filesystem::remove(p_jpg);
    std::filesystem::remove(p_png);
    std::filesystem::remove(p_pdf);

    proj.sources.push_back({"s_5", "sources/s_5.webp", "005_cover.webp", "image/webp", 1});
    proj.pages.push_back(make_page("lp_6", "s_5", 1));
    disk_paths["s_5"] = p_webp;
    REQUIRE(save_ocr_project_archive(proj_path, proj, disk_paths, proj_path, err, written));

    const std::filesystem::path extract_dir = tmp.path() / "multi_scratch";
    const auto reopened = open_ocr_project_archive(proj_path, extract_dir);
    REQUIRE(reopened.ok);
    CHECK(reopened.project.source_file_name == "Scanned Folio");
    CHECK(reopened.project.source_page_count == 6);
    REQUIRE(reopened.project.sources.size() == 5);
    REQUIRE(reopened.extracted_sources.size() == 5);
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_1")) == tiff_bytes);
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_2")) == jpeg_bytes);
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_3")) == png_bytes);
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_4")) == pdf_bytes);
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_5")) == webp_bytes);
    CHECK(reopened.project.pages[5].source_id == "s_5");
}

TEST_CASE(".fb2ocr opens legacy single-source.pdf archives and upgrades cleanly on save",
          "[ocr][archive][025]") {
    test::TempDir tmp;
    const std::string pdf_bytes = "%PDF-1.4\nLegacyPayload\n%%EOF\n";
    const std::string legacy_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"1\" xmlns=\"urn:mfbe:ocr-project:1\">\n"
        "  <source filename=\"Legacy.pdf\" pages=\"1\"/>\n"
        "  <pages>\n"
        "    <page id=\"lp_1\" source-page=\"1\" ignored=\"false\"><areas/></page>\n"
        "  </pages>\n"
        "</fb2ocr-project>\n";

    const std::filesystem::path legacy_path = tmp.path() / "legacy.fb2ocr";
    {
        archive::StreamingZipWriter w(legacy_path, "legacy.fb2ocr");
        w.write_memory_entry("project.xml", true, legacy_xml);
        w.write_memory_entry("source.pdf", false, pdf_bytes);
        w.finish();
    }

    CHECK(is_ocr_project_archive(legacy_path));
    const std::filesystem::path extract_dir = tmp.path() / "legacy_scratch";
    const auto opened = open_ocr_project_archive(legacy_path, extract_dir);
    REQUIRE(opened.ok);
    REQUIRE(opened.project.sources.size() == 1);
    CHECK(opened.project.sources[0].id == "s_1");
    CHECK(opened.project.sources[0].entry == "source.pdf");
    CHECK(opened.project.pages[0].source_id == "s_1");
    CHECK(atomic_file::read_file(opened.extracted_sources.at("s_1")) == pdf_bytes);

    // Re-saving upgrades to canonical `sources/s_1.pdf` using raw pass-through without needing disk
    // copy.
    std::string err;
    std::uint64_t written = 0;
    REQUIRE(save_ocr_project_archive(legacy_path, opened.project, {}, legacy_path, err, written));
    const auto reopened = open_ocr_project_archive(legacy_path, tmp.path() / "upgraded_scratch");
    REQUIRE(reopened.ok);
    REQUIRE(reopened.project.sources.size() == 1);
    CHECK(reopened.project.sources[0].entry == "sources/s_1.pdf");
    CHECK(atomic_file::read_file(reopened.extracted_sources.at("s_1")) == pdf_bytes);
}

TEST_CASE(".fb2ocr archive opener rejects hostile/corrupt archives",
          "[ocr][archive][security][025]") {
    test::TempDir tmp;
    const std::filesystem::path extract_dir = tmp.path() / "bad_scratch";

    SECTION("path traversal entry rejected") {
        const std::filesystem::path bad = tmp.path() / "traversal.fb2ocr";
        {
            archive::StreamingZipWriter w(bad, "traversal.fb2ocr");
            w.write_memory_entry("../evil.txt", true, "bad");
            w.write_memory_entry("project.xml", true, serialize_project_xml(sample_project()));
            w.write_memory_entry("sources/s_1.pdf", false, "%PDF-1.4\n%%EOF\n");
            w.finish();
        }
        CHECK_FALSE(is_ocr_project_archive(bad));
        const auto res = open_ocr_project_archive(bad, extract_dir);
        CHECK_FALSE(res.ok);
    }

    SECTION("non-PDF source header rejected") {
        const std::filesystem::path bad = tmp.path() / "notpdf.fb2ocr";
        {
            archive::StreamingZipWriter w(bad, "notpdf.fb2ocr");
            w.write_memory_entry("project.xml", true, serialize_project_xml(sample_project()));
            w.write_memory_entry("sources/s_1.pdf", false, "NOT_A_PDF_FILE_AT_ALL");
            w.finish();
        }
        const auto res = open_ocr_project_archive(bad, extract_dir);
        CHECK_FALSE(res.ok);
    }

    SECTION("invalid image magic header and missing declared source entry rejected") {
        OcrProjectDocument img_proj;
        img_proj.sources = {{"s_1", "sources/s_1.jpg", "page1.jpg", "image/jpeg", 1},
                            {"s_2", "sources/s_2.png", "page2.png", "image/png", 1}};
        img_proj.pages = {make_page("lp_1", "s_1", 1), make_page("lp_2", "s_2", 1)};

        const std::filesystem::path bad_magic = tmp.path() / "badimg.fb2ocr";
        {
            archive::StreamingZipWriter w(bad_magic, "badimg.fb2ocr");
            w.write_memory_entry("project.xml", true, serialize_project_xml(img_proj));
            w.write_memory_entry("sources/s_1.jpg", false, "NOT_A_JPEG");
            w.write_memory_entry("sources/s_2.png", false, make_fake_png());
            w.finish();
        }
        CHECK_FALSE(open_ocr_project_archive(bad_magic, extract_dir / "m1").ok);

        const std::filesystem::path missing_src = tmp.path() / "missing.fb2ocr";
        {
            archive::StreamingZipWriter w(missing_src, "missing.fb2ocr");
            w.write_memory_entry("project.xml", true, serialize_project_xml(img_proj));
            w.write_memory_entry("sources/s_1.jpg", false, make_fake_jpeg());
            w.finish();
        }
        CHECK_FALSE(open_ocr_project_archive(missing_src, extract_dir / "m2").ok);
    }

    SECTION("ZIP with .fb2 entry is not misidentified as .fb2ocr") {
        const std::filesystem::path fb2_zip = tmp.path() / "book.fb2.zip";
        {
            archive::StreamingZipWriter w(fb2_zip, "book.fb2.zip");
            w.write_memory_entry("book.fb2", true, "<FictionBook/>");
            w.write_memory_entry("project.xml", true, "<x/>");
            w.write_memory_entry("sources/s_1.pdf", false, "%PDF-1.4");
            w.finish();
        }
        CHECK_FALSE(is_ocr_project_archive(fb2_zip));
    }
}
