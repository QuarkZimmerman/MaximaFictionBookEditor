// Feature 029 (T044; US5): Catch2 tests covering .fb2ocr v4 XML/JSON round-trip (all 8 roles,
// area & training-sample inline styles, font styleCalibration, embedded word styles), legacy
// v1-v3 migration, strict v5+ rejection, and FB2 2.1 XSD-validated assembly.
#include "test_support.hpp"

#include <mfbe/ocr_project.hpp>
#include <mfbe/validator.hpp>

#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers_floating_point.hpp>
#include <catch2/matchers/catch_matchers_string.hpp>
#include <string>
#include <vector>

using namespace mfbe;
using namespace mfbe::ocr_project;
using Catch::Matchers::ContainsSubstring;
using Catch::Matchers::WithinAbs;

namespace {

OcrPageArea make_text_area(const std::string& id, int order, const std::string& role,
                           const std::string& text, std::vector<OcrInlineStyleSpan> styles = {},
                           const std::string& lang = "en") {
    OcrPageArea a;
    a.id = id;
    a.type = "text";
    a.rect = {0.1, 0.1, 0.8, 0.2};
    a.order = order;
    a.language = "eng";
    a.semantic_role = role;
    a.role_user_edited = (role != "body");
    a.section_title = (role == "heading1" || role == "heading2" || role == "heading3");
    OcrAreaRecognition rec;
    rec.text = text;
    rec.source = "ocr";
    rec.detected_lang = lang;
    rec.styles = std::move(styles);
    a.recognition = std::move(rec);
    return a;
}

}  // namespace

TEST_CASE("fb2ocr v4 XML & JSON round-trip preserves all 8 roles, styles, and font calibration",
          "[fb2ocr][029]") {
    OcrProjectDocument doc;
    doc.schema_version = kProjectSchemaVersion;
    doc.source_file_name = "typography-book.pdf";
    doc.source_page_count = 1;

    OcrLogicalPage p1;
    p1.id = "p_1";
    p1.source_page = 1;
    p1.image_entry = "pages/p_1.png";
    p1.width_px = 1200;
    p1.height_px = 1600;
    p1.dpi = 300;

    const std::vector<std::string> roles = {"heading1", "heading2", "heading3", "subtitle",
                                            "epigraph", "cite",     "poem",     "body"};
    for (std::size_t i = 0; i < roles.size(); ++i) {
        auto area = make_text_area("a_" + std::to_string(i + 1), static_cast<int>(i + 1), roles[i],
                                   "Alpha Beta Gamma 2",
                                   {{0, 5, "bold"}, {6, 10, "italic"}, {17, 18, "sup"}});
        p1.areas.push_back(std::move(area));
    }
    doc.pages.push_back(std::move(p1));

    OcrProjectTrainedFont font;
    font.id = "pf_v4";
    font.name = "Book Serif";
    font.base_language = "rus";
    font.has_model = true;
    font.model_entry = "fonts/pf_v4.traineddata";
    font.iteration = 1;

    OcrTrainingSampleLine sample;
    sample.id = "ln_1";
    sample.page_id = "p_1";
    sample.area_id = "a_8";
    sample.rect = {0.1, 0.1, 0.8, 0.05};
    sample.image_entry = "fonts/pf_v4/lines/ln_1.png";
    sample.text = "Hello Italic Bold 2";
    sample.status = "confirmed";
    sample.styles = {{6, 12, "italic"}, {13, 17, "bold"}, {18, 19, "sup"}};
    font.samples.push_back(std::move(sample));

    OcrFontStyleCalibration cal;
    cal.normal_slant_deg = 0.5;
    cal.italic_slant_deg = 12.5;
    cal.italic_slant_threshold_deg = 6.5;
    cal.normal_stroke_width_px = 2.4;
    cal.bold_stroke_width_px = 3.8;
    cal.bold_stroke_ratio = 1.29;
    cal.sup_max_height_ratio = 0.68;
    cal.sup_baseline_lift_ratio = 0.24;
    cal.sub_max_height_ratio = 0.66;
    cal.sub_baseline_drop_ratio = 0.16;
    cal.has_sample_counts = true;
    cal.count_normal = 12;
    cal.count_italic = 4;
    cal.count_bold = 3;
    cal.count_sup = 2;
    cal.count_sub = 1;
    font.style_calibration = cal;
    doc.trained_fonts.push_back(std::move(font));

    // XML round-trip
    const std::string xml = serialize_project_xml(doc);
    CHECK_THAT(xml, ContainsSubstring("version=\"4\""));
    CHECK_THAT(xml, ContainsSubstring("xmlns=\"urn:mfbe:ocr-project:4\""));
    CHECK_THAT(xml, ContainsSubstring("<style-calibration"));
    CHECK_THAT(xml, ContainsSubstring("<styles>"));

    const auto parsed = parse_project_xml(xml);
    REQUIRE(parsed.ok);
    CHECK(parsed.loaded_schema_version == 4);
    REQUIRE(parsed.project.pages.size() == 1);
    REQUIRE(parsed.project.pages[0].areas.size() == roles.size());
    for (std::size_t i = 0; i < roles.size(); ++i) {
        const auto& a = parsed.project.pages[0].areas[i];
        CHECK(a.semantic_role == roles[i]);
        CHECK(a.role_user_edited == (roles[i] != "body"));
        REQUIRE(a.recognition.has_value());
        REQUIRE(a.recognition->styles.size() == 3);
        CHECK(a.recognition->styles[0].style == "bold");
        CHECK(a.recognition->styles[1].style == "italic");
        CHECK(a.recognition->styles[2].style == "sup");
    }
    REQUIRE(parsed.project.trained_fonts.size() == 1);
    const auto& pf = parsed.project.trained_fonts[0];
    REQUIRE(pf.samples.size() == 1);
    REQUIRE(pf.samples[0].styles.size() == 3);
    REQUIRE(pf.style_calibration.has_value());
    CHECK_THAT(*pf.style_calibration->italic_slant_threshold_deg, WithinAbs(6.5, 1e-6));
    CHECK_THAT(*pf.style_calibration->bold_stroke_ratio, WithinAbs(1.29, 1e-6));
    CHECK(pf.style_calibration->count_italic == 4);
    CHECK(pf.style_calibration->count_sub == 1);

    // JSON round-trip
    const auto j = to_json(parsed.project);
    const auto from_j = project_from_json(j);
    REQUIRE(from_j.trained_fonts.size() == 1);
    REQUIRE(from_j.trained_fonts[0].style_calibration.has_value());
    CHECK_THAT(*from_j.trained_fonts[0].style_calibration->sup_baseline_lift_ratio,
               WithinAbs(0.24, 1e-6));
    CHECK(from_j.pages[0].areas[6].semantic_role == "poem");
}

TEST_CASE("fb2ocr v1-v3 legacy section-title migrates to heading1 and v5+ is rejected",
          "[fb2ocr][029]") {
    const std::string v3_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"3\" xmlns=\"urn:mfbe:ocr-project:3\" "
        "source-name=\"legacy.pdf\">\n"
        "  <pages>\n"
        "    <page id=\"p1\" source-page=\"1\" image=\"pages/p1.png\" width=\"100\" height=\"100\" "
        "dpi=\"300\">\n"
        "      <areas>\n"
        "        <area id=\"a1\" type=\"text\" x=\"0.1\" y=\"0.1\" w=\"0.8\" h=\"0.1\" order=\"1\" "
        "language=\"eng\" section-title=\"true\"/>\n"
        "        <area id=\"a2\" type=\"text\" x=\"0.1\" y=\"0.3\" w=\"0.8\" h=\"0.4\" order=\"2\" "
        "language=\"eng\" section-title=\"false\"/>\n"
        "      </areas>\n"
        "    </page>\n"
        "  </pages>\n"
        "</fb2ocr-project>\n";

    const auto legacy = parse_project_xml(v3_xml);
    REQUIRE(legacy.ok);
    CHECK(legacy.loaded_schema_version == 3);
    REQUIRE(legacy.project.pages.size() == 1);
    REQUIRE(legacy.project.pages[0].areas.size() == 2);
    CHECK(legacy.project.pages[0].areas[0].semantic_role == "heading1");
    CHECK(legacy.project.pages[0].areas[0].role_user_edited == true);
    CHECK(legacy.project.pages[0].areas[0].section_title == true);
    CHECK(legacy.project.pages[0].areas[1].semantic_role == "body");
    CHECK(legacy.project.pages[0].areas[1].role_user_edited == false);

    const std::string v5_xml =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
        "<fb2ocr-project version=\"5\" xmlns=\"urn:mfbe:ocr-project:5\" "
        "source-name=\"future.pdf\">\n"
        "  <pages/>\n"
        "</fb2ocr-project>\n";
    const auto future = parse_project_xml(v5_xml);
    CHECK_FALSE(future.ok);
    CHECK(future.unsupported_version);
    CHECK(future.loaded_schema_version == 5);
}

TEST_CASE("OcrPageEmbeddedText preserves italic, bold, sup, sub flags across JSON & rect extract",
          "[fb2ocr][029]") {
    OcrPageEmbeddedText emb;
    emb.words.push_back(
        {0.10, 0.20, 0.12, 0.03, 0, 0, 0, "Plain", true, false, false, false, false});
    emb.words.push_back({0.25, 0.20, 0.12, 0.03, 0, 0, 0, "Bold", true, false, true, false, false});
    emb.words.push_back(
        {0.40, 0.20, 0.14, 0.03, 0, 0, 0, "Italic", true, true, false, false, false});
    emb.words.push_back({0.56, 0.19, 0.03, 0.02, 0, 0, 0, "1", false, false, false, true, false});

    const auto rt = embedded_text_from_json(to_json(emb));
    REQUIRE(rt.words.size() == 4);
    CHECK(rt.words[1].bold);
    CHECK(rt.words[2].italic);
    CHECK(rt.words[3].sup);

    const auto extracted =
        extract_embedded_text_and_styles_for_rect(rt, OcrPageTransform{}, {0.0, 0.0, 1.0, 1.0}, {});
    CHECK(extracted.text == "Plain Bold Italic 1");
    REQUIRE(extracted.styles.size() == 3);
    CHECK(extracted.styles[0].style == "bold");
    CHECK(extracted.styles[0].start == 6);
    CHECK(extracted.styles[0].end == 10);
    CHECK(extracted.styles[1].style == "italic");
    CHECK(extracted.styles[1].start == 11);
    CHECK(extracted.styles[1].end == 17);
    CHECK(extracted.styles[2].style == "sup");
    CHECK(extracted.styles[2].start == 18);
    CHECK(extracted.styles[2].end == 19);
}

TEST_CASE("assemble_fb2_from_ocr_project emits XSD-valid FB2 2.1 for all 8 roles, styles & notes",
          "[fb2ocr][029][validator]") {
    std::string schema_err;
    REQUIRE(validation::schema_ready(&schema_err));

    OcrProjectDocument proj;
    proj.source_file_name = "structured.pdf";
    proj.source_page_count = 2;

    OcrLogicalPage p1;
    p1.id = "p1";
    p1.source_page = 1;
    p1.image_entry = "pages/p1.png";
    // H1 -> opening epigraph -> intro body (with overlapping bold+italic+sup footnote 1 + H2O)
    // -> mid-section epigraph (must safely fall back to <cite> + warning!)
    // -> H2 -> subtitle -> cite -> poem (2 stanzas) -> H3 -> cross-page hyphenated body
    p1.areas.push_back(make_text_area("a1", 1, "heading1", "Chapter One"));
    p1.areas.push_back(make_text_area("a2", 2, "epigraph", "Opening motto.", {{0, 14, "italic"}}));
    p1.areas.push_back(
        make_text_area("a3", 3, "body", "Very important1 and H2O formula.",
                       {{0, 14, "bold"}, {5, 14, "italic"}, {14, 15, "sup"}, {21, 22, "sub"}}));
    p1.areas.push_back(make_text_area("a4", 4, "epigraph", "Mid-section quote fallback."));
    p1.areas.push_back(make_text_area("a5", 5, "heading2", "Part 1.1"));
    p1.areas.push_back(
        make_text_area("a6", 6, "subtitle", "A Centered Subtitle", {{2, 10, "italic"}}));
    p1.areas.push_back(make_text_area("a7", 7, "cite", "First cited line.\nSecond cited line."));
    p1.areas.push_back(make_text_area("a8", 8, "poem",
                                      "Line one of verse\nLine two of verse\n\nSecond stanza line",
                                      {{0, 8, "italic"}}));
    p1.areas.push_back(make_text_area("a9", 9, "heading3", "Deep Subsection"));
    p1.areas.push_back(
        make_text_area("a10", 10, "body", "Continues across hyphen-", {{0, 9, "bold"}}));

    // Footnote area on page 1 for marker "1" (unified Text area with semantic_role = "note").
    OcrPageArea notes1;
    notes1.id = "a11";
    notes1.type = "text";
    notes1.semantic_role = "note";
    notes1.rect = {0.1, 0.85, 0.8, 0.1};
    notes1.order = 11;
    notes1.language = "eng";
    OcrAreaRecognition nrec;
    nrec.text = "1. Footnote body with emphasis.";
    nrec.source = "ocr";
    nrec.detected_lang = "en";
    nrec.styles = {{22, 30, "italic"}};
    notes1.recognition = std::move(nrec);
    p1.areas.push_back(std::move(notes1));

    OcrLogicalPage p2;
    p2.id = "p2";
    p2.source_page = 2;
    p2.image_entry = "pages/p2.png";
    // Cross-page body continuation with italic span on the second half.
    p2.areas.push_back(
        make_text_area("b1", 1, "body", "ated word on page two.", {{5, 9, "italic"}}));

    proj.pages.push_back(std::move(p1));
    proj.pages.push_back(std::move(p2));

    // 1. With link_superscript_notes = true
    {
        OcrFb2AssemblyInput in;
        in.project = proj;
        in.rejoin_hyphens = true;
        in.merge_paragraphs = true;
        in.link_superscript_notes = true;
        const auto res = assemble_fb2_from_ocr_project(in);
        REQUIRE(res.ok);
        CHECK(res.summary.notes_count == 1);
        CHECK(res.summary.notes_linked == 1);
        REQUIRE_FALSE(res.summary.warnings.empty());

        CHECK_THAT(res.fb2_xml, ContainsSubstring("<epigraph>"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<subtitle>"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<cite>"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<poem>"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<stanza>"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<v><emphasis>Line one</emphasis> of verse</v>"));
        CHECK_THAT(res.fb2_xml,
                   ContainsSubstring("<a l:href=\"#n_1\" type=\"note\"><sup>1</sup></a>"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("H<sub>2</sub>O"));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<strong>Continues</strong> across hyphenated "
                                                  "<emphasis>word</emphasis> on page two."));
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<emphasis>emphasis</emphasis>"));

        const auto report = validation::validate_xml_text(res.fb2_xml);
        INFO("FB2 XML:\n" << res.fb2_xml);
        for (const auto& issue : report.issues) {
            INFO("Validation issue: " << issue.code << " " << nlohmann::json(issue.params).dump());
        }
        CHECK(report.errorCount == 0);
    }

    // 2. With link_superscript_notes = false: `<sup>1</sup>` stays plain superscript unlinked.
    {
        OcrFb2AssemblyInput in;
        in.project = proj;
        in.rejoin_hyphens = true;
        in.merge_paragraphs = true;
        in.link_superscript_notes = false;
        const auto res = assemble_fb2_from_ocr_project(in);
        REQUIRE(res.ok);
        CHECK(res.summary.notes_count == 1);
        CHECK(res.summary.notes_linked == 0);
        CHECK_THAT(res.fb2_xml, ContainsSubstring("<sup>1</sup>"));
        CHECK(res.fb2_xml.find("type=\"note\"") == std::string::npos);

        const auto report = validation::validate_xml_text(res.fb2_xml);
        CHECK(report.errorCount == 0);
    }
}

TEST_CASE("Legacy notes area type migrates cleanly to Text area with note role and links * notes",
          "[ocr][v4][029]") {
    const std::string legacy_xml = R"(<?xml version="1.0" encoding="utf-8"?>
<fb2ocr-project version="3" xmlns="urn:mfbe:ocr-project:3" source-name="legacy.pdf">
  <pages>
    <page id="p1" source-page="1" image="pages/p1.png" width="100" height="100" dpi="300">
      <areas>
        <area id="a1" type="text" order="1" x="0.1" y="0.1" w="0.8" h="0.4" language="rus">
          <recognition source="ocr" detected-lang="ru" user-edited="true" stale="false">
            <text>Письмо по почте из Зальцбурга»*.</text>
          </recognition>
        </area>
        <area id="a2" type="notes" order="2" x="0.1" y="0.85" w="0.8" h="0.08" language="rus">
          <recognition source="ocr" detected-lang="ru" user-edited="true" stale="false">
            <text>* Приписка сделана рукой короля карандашом.</text>
          </recognition>
        </area>
      </areas>
    </page>
  </pages>
</fb2ocr-project>
)";

    const auto parsed = parse_project_xml(legacy_xml);
    REQUIRE(parsed.ok);
    const auto& doc = parsed.project;
    REQUIRE(doc.pages.size() == 1);
    REQUIRE(doc.pages[0].areas.size() == 2);
    CHECK(doc.pages[0].areas[1].type == "text");
    CHECK(doc.pages[0].areas[1].semantic_role == "note");
    CHECK(doc.pages[0].areas[1].role_user_edited);

    // JSON round-trip also migrates any legacy `type: "notes"` payload into `text` + `note`.
    auto j = to_json(doc);
    j["pages"][0]["areas"][1]["type"] = "notes";
    j["pages"][0]["areas"][1].erase("semanticRole");
    const auto from_j = project_from_json(j);
    CHECK(from_j.pages[0].areas[1].type == "text");
    CHECK(from_j.pages[0].areas[1].semantic_role == "note");

    OcrFb2AssemblyInput in;
    in.project = from_j;
    const auto res = assemble_fb2_from_ocr_project(in);
    REQUIRE(res.ok);
    CHECK(res.summary.notes_count == 1);
    CHECK(res.summary.notes_linked == 1);
    CHECK_THAT(res.fb2_xml, ContainsSubstring("<body name=\"notes\">"));
    CHECK_THAT(res.fb2_xml, ContainsSubstring("<a l:href=\"#n_1\" type=\"note\">*</a>"));
    CHECK_THAT(res.fb2_xml, ContainsSubstring("Приписка сделана рукой короля карандашом."));
    CHECK(validation::validate_xml_text(res.fb2_xml).errorCount == 0);
}
