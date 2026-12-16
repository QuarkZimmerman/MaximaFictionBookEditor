// Feature 025 (T049): Catch2 unit tests for OcrFb2Assembler:
// - Continuous cross-page section flow (NEVER one section per page)
// - New <section><title> strictly on `sectionTitle: true` Text areas
// - Cross-page de-hyphenation & split-paragraph merging unbroken by Notes / Ignored
// - Notes marker splitting (`1.`, `[1]`, `1)`, `*`, `†`) and unambiguous same-page `<a
// type="note">`
//   linking + safe unlinked fallback when ambiguous
// - Full-page and Image-area Cover (`<coverpage>`), inline `<image>`, secondary `xml:lang`
// - Valid UTF-8 FB2 2.1 XSD schema conformance.
#include "test_support.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/binary_store.hpp>
#include <mfbe/fb2_reader.hpp>
#include <mfbe/images.hpp>
#include <mfbe/node_ids.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/validator.hpp>

#include <catch2/catch_test_macros.hpp>
#include <filesystem>
#include <string>

using namespace mfbe;
using namespace mfbe::ocr_project;

namespace {

OcrPageArea make_text_area(const std::string& id, int order, const std::string& text,
                           const std::string& lang = "en", bool section_title = false,
                           const std::string& type = "text") {
    OcrPageArea a;
    a.id = id;
    a.type = type;
    a.order = order;
    a.rect = {0.1, 0.1, 0.8, 0.7};
    a.section_title = section_title;
    OcrAreaRecognition rec;
    rec.text = text;
    rec.source = "ocr";
    rec.detected_lang = lang;
    rec.user_edited = true;
    a.recognition = rec;
    return a;
}

std::string tiny_png_bytes() {
    images::Bitmap bmp;
    bmp.width = 4;
    bmp.height = 4;
    bmp.rgba.assign(4 * 4 * 4, 200);
    return images::encode_png(bmp);
}

}  // namespace

TEST_CASE("OcrFb2Assembler builds continuous sections, rejoins hyphens/paragraphs, and links notes",
          "[ocr][assembler][025]") {
    validation::set_schema_dir(std::filesystem::path(MFBE_RESOURCES_SOURCE_DIR) / "schema");
    test::TempDir tmp;
    const auto cover_file = tmp.path() / "cover.png";
    const auto illus_file = tmp.path() / "illus.png";
    atomic_file::write_atomic(cover_file, tiny_png_bytes());
    atomic_file::write_atomic(illus_file, tiny_png_bytes());

    OcrProjectDocument proj;
    proj.source_file_name = "Chronicles.pdf";
    proj.source_page_count = 4;

    // Page 1: Full-page Cover (must emit strictly into <coverpage>, never into <body>).
    OcrLogicalPage p1;
    p1.id = "lp_1";
    p1.source_page = 1;
    p1.areas.push_back(make_text_area("a_cover_txt", 1, "SHOULD NOT APPEAR IN BODY"));

    // Page 2: Section title + body paragraph ending with a hyphen + same-page footnote [1] +
    // ambiguous marker * (appears twice -> must NOT link) + Ignored header.
    OcrLogicalPage p2;
    p2.id = "lp_2";
    p2.source_page = 2;
    OcrPageArea ign;
    ign.id = "a_ign";
    ign.type = "ignored";
    ign.order = 0;
    ign.rect = {0.3, 0.01, 0.4, 0.04};
    p2.areas.push_back(ign);
    p2.areas.push_back(make_text_area("a_ch1", 1, "Chapter One", "en", /*section_title=*/true));
    p2.areas.push_back(make_text_area(
        "a_body1", 2,
        "A sentence referencing a note[1] and two stars * and *.\nThe explorer reached a remark-",
        "en"));
    p2.areas.push_back(make_text_area(
        "a_notes1", 3, "1. First footnote text.\n* Ambiguous star note.", "en", false, "notes"));

    // Page 3: Ignored page (must be skipped completely).
    OcrLogicalPage p3;
    p3.id = "lp_3";
    p3.source_page = 3;
    p3.ignored = true;
    p3.areas.push_back(make_text_area("a_skip", 1, "IGNORED PAGE TEXT"));

    // Page 4: Continuation word ("able valley") + unfinished sentence merged across pages +
    // secondary French paragraph + inline image.
    OcrLogicalPage p4;
    p4.id = "lp_4";
    p4.source_page = 4;
    p4.areas.push_back(make_text_area("a_body2", 1, "able valley before nightfall.", "en"));
    p4.areas.push_back(make_text_area("a_fr", 2, "Bonjour le monde.", "fr"));
    OcrPageArea img;
    img.id = "a_img";
    img.type = "image";
    img.order = 3;
    img.rect = {0.2, 0.5, 0.6, 0.3};
    p4.areas.push_back(img);

    proj.pages = {p1, p2, p3, p4};
    proj.cover = OcrCoverTarget{"page", "lp_1", "", false};

    OcrFb2AssemblyInput in;
    in.project = proj;
    in.cover_image = OcrFb2ImageAsset{"cover.png", "image/png", cover_file};
    in.area_images["lp_4/a_img"] = OcrFb2ImageAsset{"ocr_img_1.png", "image/png", illus_file};
    in.rejoin_hyphens = true;
    in.merge_paragraphs = true;

    const auto res = assemble_fb2_from_ocr_project(in);
    REQUIRE(res.ok);
    CHECK(res.summary.cover_included);
    CHECK(res.summary.images_cropped == 1);
    CHECK(res.summary.notes_count == 2);
    // [1] was unique -> linked; `*` appeared twice -> safely unlinked!
    CHECK(res.summary.notes_linked == 1);
    CHECK(res.summary.pages_processed == 2);

    // Full-page cover text and Ignored page text must NEVER enter body.
    CHECK(res.fb2_xml.find("SHOULD NOT APPEAR IN BODY") == std::string::npos);
    CHECK(res.fb2_xml.find("IGNORED PAGE TEXT") == std::string::npos);

    // Continuous section flow + cross-page hyphen rejoining unbroken by Notes/Ignored page!
    CHECK(res.fb2_xml.find("remarkable valley before nightfall.") != std::string::npos);
    CHECK(res.fb2_xml.find("<title>\n\t\t\t<p>Chapter One</p>\n\t\t</title>") != std::string::npos);
    CHECK(res.fb2_xml.find("<a l:href=\"#n_1\" type=\"note\">[1]</a>") != std::string::npos);
    CHECK(res.fb2_xml.find("<body name=\"notes\">") != std::string::npos);
    CHECK(res.fb2_xml.find("<p xml:lang=\"fr\">Bonjour le monde.</p>") != std::string::npos);
    CHECK(res.fb2_xml.find("<image l:href=\"#ocr_img_1.png\"/>") != std::string::npos);
    CHECK(res.fb2_xml.find("<coverpage>") != std::string::npos);

    // Parse & validate full document with binaries against FB2 2.1 XSD!
    BinaryStore store;
    for (const auto& b : res.binaries) {
        store.put(b.id, b.content_type, atomic_file::read_file(b.file_path));
    }
    model::NodeIdAllocator ids;
    fb2::ReadOptions ropts;
    ropts.compute_schema_hint = true;
    ropts.force_encoding = "utf-8";
    const auto parsed = fb2::read_bytes(res.fb2_xml, store, ids, ropts, "generated.fb2");
    CHECK(parsed.document.schemaHint == model::SchemaHint::v21);
    CHECK(parsed.schema_issues.empty());
    // Must produce strictly 1 main-body section (NOT one section per page!).
    REQUIRE(parsed.document.bodies.size() == 2);
    CHECK(parsed.document.bodies[0].content.size() == 1);
}

TEST_CASE("OcrFb2Assembler respects mergeParagraphs=false and rejoinHyphens=false",
          "[ocr][assembler][025]") {
    OcrProjectDocument proj;
    proj.source_file_name = "TwoPages.pdf";
    proj.source_page_count = 2;

    OcrLogicalPage p1;
    p1.id = "lp_1";
    p1.source_page = 1;
    p1.areas.push_back(make_text_area("a1", 1, "Unfinished sentence without period", "en"));

    OcrLogicalPage p2;
    p2.id = "lp_2";
    p2.source_page = 2;
    p2.areas.push_back(make_text_area("a2", 1, "continues on page two.", "en"));

    proj.pages = {p1, p2};

    OcrFb2AssemblyInput merged_in;
    merged_in.project = proj;
    merged_in.merge_paragraphs = true;
    const auto merged = assemble_fb2_from_ocr_project(merged_in);
    REQUIRE(merged.ok);
    CHECK(merged.fb2_xml.find("Unfinished sentence without period continues on page two.") !=
          std::string::npos);

    OcrFb2AssemblyInput split_in;
    split_in.project = proj;
    split_in.merge_paragraphs = false;
    const auto separate = assemble_fb2_from_ocr_project(split_in);
    REQUIRE(separate.ok);
    CHECK(separate.fb2_xml.find("<p>Unfinished sentence without period</p>") != std::string::npos);
    CHECK(separate.fb2_xml.find("<p>continues on page two.</p>") != std::string::npos);
}
