// Feature 029 (T030, T045; US4, US5): End-to-end synthetic-scan Catch2 tests via mfbe-pdf-reader
// verifying:
// - Automatic solid circular & square leading bullet (`• `) detection on Russian & English scans
//   (180-300 DPI), clean first-word recovery, wrapped continuation lines, and 0% false positives
//   on control text (`i`, `і`, `—`, `-`, `.`, quotes, dust).
// - Conservative Title/Subtitle layout classification (on vs off).
// - Geometric Italic, Bold, Superscript, and Subscript detection (on vs off, with 0% false
//   positives on punctuation and Cyrillic/Latin descenders).
// - Automatic PDF OCR inline typography (`--ocr-detect-inline-styles` & `--ocr-detect-scripts`).
// - Per-font style calibration computed by `mfbe-pdf-reader --train-font` from styled lines.
#include "ocr_project/ocr_font_trainer_runner.hpp"
#include "ocr_project/ocr_project_worker.hpp"
#include "pdf/import/reader_process.hpp"
#include "test_support.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/images.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <catch2/matchers/catch_matchers_string.hpp>
#include <ft2build.h>
#include FT_FREETYPE_H

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <filesystem>
#include <string>
#include <string_view>
#include <vector>

using namespace mfbe;
using namespace mfbe::ocr_project;
using Catch::Matchers::ContainsSubstring;
using json = nlohmann::json;
namespace fs = std::filesystem;

namespace {

fs::path bundled_ocr_dir() {
    return fs::path(MFBE_RESOURCES_SOURCE_DIR) / "ocr";
}

fs::path bundled_fonts_dir() {
    return fs::path(MFBE_RESOURCES_SOURCE_DIR) / "fonts";
}

std::vector<char32_t> utf8_to_u32(std::string_view s) {
    std::vector<char32_t> out;
    std::size_t i = 0;
    while (i < s.size()) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        if (c < 0x80u) {
            out.push_back(c);
            ++i;
        } else if ((c & 0xE0u) == 0xC0u && i + 1 < s.size()) {
            out.push_back(((c & 0x1Fu) << 6) | (static_cast<unsigned char>(s[i + 1]) & 0x3Fu));
            i += 2;
        } else if ((c & 0xF0u) == 0xE0u && i + 2 < s.size()) {
            out.push_back(((c & 0x0Fu) << 12) |
                          ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 6) |
                          (static_cast<unsigned char>(s[i + 2]) & 0x3Fu));
            i += 3;
        } else if ((c & 0xF8u) == 0xF0u && i + 3 < s.size()) {
            out.push_back(((c & 0x07u) << 18) |
                          ((static_cast<unsigned char>(s[i + 1]) & 0x3Fu) << 12) |
                          ((static_cast<unsigned char>(s[i + 2]) & 0x3Fu) << 6) |
                          (static_cast<unsigned char>(s[i + 3]) & 0x3Fu));
            i += 4;
        } else {
            ++i;
        }
    }
    return out;
}

class SyntheticScanCanvas {
public:
    SyntheticScanCanvas(int w, int h, int dpi) : dpi_(dpi) {
        bmp_.width = w;
        bmp_.height = h;
        bmp_.has_alpha = false;
        bmp_.rgba.assign(static_cast<std::size_t>(w) * static_cast<std::size_t>(h) * 4, 255);
        REQUIRE(FT_Init_FreeType(&ft_) == 0);
        load_face(regular_, "NotoSerif-Regular.ttf");
        load_face(bold_, "NotoSerif-Bold.ttf");
        load_face(italic_, "NotoSerif-Italic.ttf");
    }

    ~SyntheticScanCanvas() {
        if (regular_)
            FT_Done_Face(regular_);
        if (bold_)
            FT_Done_Face(bold_);
        if (italic_)
            FT_Done_Face(italic_);
        if (ft_)
            FT_Done_FreeType(ft_);
    }

    enum class FaceKind { regular, bold, italic };

    void fill_disk(int cx, int cy, int r) {
        for (int y = cy - r; y <= cy + r; ++y) {
            if (y < 0 || y >= bmp_.height)
                continue;
            for (int x = cx - r; x <= cx + r; ++x) {
                if (x < 0 || x >= bmp_.width)
                    continue;
                const int dx = x - cx;
                const int dy = y - cy;
                if (dx * dx + dy * dy <= r * r) {
                    set_dark(x, y, 255);
                }
            }
        }
    }

    void fill_square(int x0, int y0, int size) {
        for (int y = y0; y < y0 + size; ++y) {
            if (y < 0 || y >= bmp_.height)
                continue;
            for (int x = x0; x < x0 + size; ++x) {
                if (x < 0 || x >= bmp_.width)
                    continue;
                set_dark(x, y, 255);
            }
        }
    }

    int draw_text(int pen_x, int baseline_y, int pixel_h, FaceKind kind, std::string_view text) {
        FT_Face face = (kind == FaceKind::bold)     ? bold_
                       : (kind == FaceKind::italic) ? italic_
                                                    : regular_;
        FT_Set_Pixel_Sizes(face, 0, static_cast<FT_UInt>(pixel_h));
        for (char32_t cp : utf8_to_u32(text)) {
            if (FT_Load_Char(face, static_cast<FT_ULong>(cp), FT_LOAD_RENDER) != 0) {
                continue;
            }
            const FT_GlyphSlot slot = face->glyph;
            const int gx = pen_x + slot->bitmap_left;
            const int gy = baseline_y - slot->bitmap_top;
            for (unsigned int row = 0; row < slot->bitmap.rows; ++row) {
                const int py = gy + static_cast<int>(row);
                if (py < 0 || py >= bmp_.height)
                    continue;
                for (unsigned int col = 0; col < slot->bitmap.width; ++col) {
                    const int px = gx + static_cast<int>(col);
                    if (px < 0 || px >= bmp_.width)
                        continue;
                    const std::uint8_t alpha =
                        slot->bitmap
                            .buffer[row * static_cast<unsigned int>(slot->bitmap.pitch) + col];
                    if (alpha > 0) {
                        set_dark(px, py, alpha);
                    }
                }
            }
            pen_x += static_cast<int>(slot->advance.x >> 6);
        }
        return pen_x;
    }

    void write_png(const fs::path& dst) const {
        const std::string png = images::encode_ocr_page_png(bmp_, dpi_);
        std::error_code ec;
        fs::create_directories(dst.parent_path(), ec);
        atomic_file::write_atomic(dst, png);
    }

private:
    void load_face(FT_Face& dst, const char* filename) {
        const std::string path = platform::utf8_from_path(bundled_fonts_dir() / filename);
        REQUIRE(FT_New_Face(ft_, path.c_str(), 0, &dst) == 0);
    }

    void set_dark(int x, int y, std::uint8_t ink_alpha) {
        const std::size_t off =
            (static_cast<std::size_t>(y) * static_cast<std::size_t>(bmp_.width) +
             static_cast<std::size_t>(x)) *
            4;
        const int cur = bmp_.rgba[off];
        const int next = std::clamp(cur - static_cast<int>(ink_alpha), 0, 255);
        bmp_.rgba[off] = static_cast<std::uint8_t>(next);
        bmp_.rgba[off + 1] = static_cast<std::uint8_t>(next);
        bmp_.rgba[off + 2] = static_cast<std::uint8_t>(next);
    }

    int dpi_ = 300;
    images::Bitmap bmp_;
    FT_Library ft_ = nullptr;
    FT_Face regular_ = nullptr;
    FT_Face bold_ = nullptr;
    FT_Face italic_ = nullptr;
};

pdf_import::ReaderOcrOptions make_ocr_opts(std::vector<std::string> langs = {"eng", "rus"}) {
    pdf_import::ReaderOcrOptions o;
    o.enabled = true;
    o.auto_detect = true;
    o.languages = std::move(langs);
    o.dirs = {bundled_ocr_dir()};
    o.threads = 1;
    return o;
}

bool has_style_on_substring(const std::string& text, const json& styles, std::string_view needle,
                            std::string_view expected_style) {
    const auto pos = text.find(needle);
    if (pos == std::string::npos || !styles.is_array()) {
        return false;
    }
    const int n_start = utf16_length(std::string_view(text).substr(0, pos));
    const int n_end = n_start + utf16_length(needle);
    for (const auto& sp : styles) {
        if (!sp.is_object())
            continue;
        if (sp.value("style", "") != expected_style)
            continue;
        const int s = sp.value("start", -1);
        const int e = sp.value("end", -1);
        if (s <= n_start && e >= n_end) {
            return true;
        }
    }
    return false;
}

}  // namespace

TEST_CASE(
    "OCR typography detects solid round/square bullets cleanly with 0% control false positives",
    "[ocr][typography][029]") {
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;

    // 1. English 300 DPI bulleted list (2 circular bullets + wrapped continuation + 1 square
    // bullet)
    {
        SyntheticScanCanvas canvas(1200, 620, 300);
        // Line 1: solid circle bullet + English text
        canvas.fill_disk(92, 118, 7);
        canvas.draw_text(132, 130, 36, SyntheticScanCanvas::FaceKind::regular,
                         "First item explains the method");
        // Wrapped continuation line (no bullet)
        canvas.draw_text(132, 185, 36, SyntheticScanCanvas::FaceKind::regular,
                         "continuing cleanly without marker.");
        // Line 3: solid circle bullet
        canvas.fill_disk(92, 248, 7);
        canvas.draw_text(132, 260, 36, SyntheticScanCanvas::FaceKind::regular,
                         "Second item checks crisp words.");
        // Line 4: solid square bullet
        canvas.fill_square(85, 312, 13);
        canvas.draw_text(132, 330, 36, SyntheticScanCanvas::FaceKind::regular,
                         "Third item uses a square dot.");
        // Control lines: i, -, —, ., quotes, dust speck (MUST produce 0 false bullets!)
        canvas.draw_text(100, 410, 36, SyntheticScanCanvas::FaceKind::regular,
                         "inside line starting with i letter.");
        canvas.draw_text(100, 465, 36, SyntheticScanCanvas::FaceKind::regular,
                         "- dashed item stays a normal dash.");
        canvas.draw_text(100, 520, 36, SyntheticScanCanvas::FaceKind::regular,
                         "\"Quoted line\" and . period control.");
        // 2x2 dust speck left of control text
        canvas.fill_square(60, 505, 2);
        canvas.write_png(work.path() / "pages" / "bullets_en.png");
    }

    // 2. Russian 220 DPI bulleted list + control lines (`і`, `—`)
    {
        SyntheticScanCanvas canvas(1100, 460, 220);
        canvas.fill_disk(76, 98, 6);
        canvas.draw_text(110, 108, 28, SyntheticScanCanvas::FaceKind::regular,
                         "Первый пункт списка для проверки");
        canvas.fill_square(70, 152, 11);
        canvas.draw_text(110, 168, 28, SyntheticScanCanvas::FaceKind::regular,
                         "Второй пункт с квадратным маркером");
        canvas.draw_text(86, 245, 28, SyntheticScanCanvas::FaceKind::regular,
                         "— тире в начале диалога без маркера");
        canvas.draw_text(86, 305, 28, SyntheticScanCanvas::FaceKind::regular,
                         "простая строка с буквами р у д ц щ");
        canvas.write_png(work.path() / "pages" / "bullets_ru.png");
    }

    OcrInteractiveWorker worker(fs::path{}, work.path(), bundled_fonts_dir(),
                                make_ocr_opts({"eng", "rus"}));
    REQUIRE(worker.start().opened);

    // Recognize English bullet block (top half)
    const json en_bullets = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/bullets_en.png"},
        {"dpi", 300},
        {"rect", {{"x", 0.02}, {"y", 0.05}, {"w", 0.96}, {"h", 0.56}}},
        {"language", "eng"},
        {"detectInlineStyles", false},
        {"detectScripts", false},
    });
    REQUIRE(en_bullets.value("ok", false));
    const std::string en_text = en_bullets.value("text", "");
    INFO("EN bullet OCR:\n" << en_text);
    CHECK_THAT(en_text, ContainsSubstring("\xE2\x80\xA2 First"));
    CHECK_THAT(en_text, ContainsSubstring("\xE2\x80\xA2 Second"));
    CHECK_THAT(en_text, ContainsSubstring("\xE2\x80\xA2 Third"));
    CHECK(en_text.find("\xE2\x80\xA2 continuing") == std::string::npos);

    // Recognize English control block (bottom half): 0 false bullets!
    const json en_ctrl = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/bullets_en.png"},
        {"dpi", 300},
        {"rect", {{"x", 0.02}, {"y", 0.60}, {"w", 0.96}, {"h", 0.38}}},
        {"language", "eng"},
        {"detectInlineStyles", false},
        {"detectScripts", false},
    });
    REQUIRE(en_ctrl.value("ok", false));
    const std::string ctrl_text = en_ctrl.value("text", "");
    INFO("EN control OCR:\n" << ctrl_text);
    CHECK(ctrl_text.find("\xE2\x80\xA2") == std::string::npos);

    // Recognize Russian bullet block (top) & control block (bottom)
    const json ru_bullets = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/bullets_ru.png"},
        {"dpi", 220},
        {"rect", {{"x", 0.02}, {"y", 0.05}, {"w", 0.96}, {"h", 0.42}}},
        {"language", "rus"},
        {"detectInlineStyles", false},
        {"detectScripts", false},
    });
    REQUIRE(ru_bullets.value("ok", false));
    const std::string ru_text = ru_bullets.value("text", "");
    INFO("RU bullet OCR:\n" << ru_text);
    CHECK_THAT(ru_text, ContainsSubstring("\xE2\x80\xA2 Первый"));
    CHECK_THAT(ru_text, ContainsSubstring("\xE2\x80\xA2 Второй"));

    const json ru_ctrl = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/bullets_ru.png"},
        {"dpi", 220},
        {"rect", {{"x", 0.02}, {"y", 0.46}, {"w", 0.96}, {"h", 0.50}}},
        {"language", "rus"},
        {"detectInlineStyles", false},
        {"detectScripts", false},
    });
    REQUIRE(ru_ctrl.value("ok", false));
    CHECK(ru_ctrl.value("text", "").find("\xE2\x80\xA2") == std::string::npos);
}

TEST_CASE("OCR typography detects Title/Subtitle roles, Bold, Italic, Sup, Sub, and calibration",
          "[ocr][typography][029]") {
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;

    // 1. Page with large centered Chapter Title, medium centered Subtitle, and regular multi-line
    // Body
    {
        SyntheticScanCanvas page(1200, 1500, 300);
        // Large title (66px vs 34px body -> ratio ~1.94 -> heading1)
        page.draw_text(360, 170, 66, SyntheticScanCanvas::FaceKind::bold, "CHAPTER ONE");
        // Medium centered subtitle (42px -> ratio ~1.23 -> heading2 or subtitle)
        page.draw_text(410, 290, 42, SyntheticScanCanvas::FaceKind::italic, "The Early Morning");
        // Regular body block (34px, 4 lines)
        page.draw_text(100, 460, 34, SyntheticScanCanvas::FaceKind::regular,
                       "Regular body paragraph text begins clearly on the page.");
        page.draw_text(100, 515, 34, SyntheticScanCanvas::FaceKind::regular,
                       "It continues across multiple lines with steady height.");
        page.draw_text(100, 570, 34, SyntheticScanCanvas::FaceKind::regular,
                       "Another normal body line establishes the page baseline.");
        page.draw_text(100, 625, 34, SyntheticScanCanvas::FaceKind::regular,
                       "Final line closes this normal body paragraph cleanly.");
        page.write_png(work.path() / "pages" / "titles_page.png");
    }

    // 2. Inline styles page: Regular + Bold + Italic + Superscript + Subscript + descenders control
    {
        SyntheticScanCanvas styles(1400, 480, 300);
        int x = 80;
        x = styles.draw_text(x, 120, 42, SyntheticScanCanvas::FaceKind::regular, "Plain ");
        x = styles.draw_text(x, 120, 42, SyntheticScanCanvas::FaceKind::bold, "StrongWord ");
        x = styles.draw_text(x, 120, 42, SyntheticScanCanvas::FaceKind::regular, "normal ");
        x = styles.draw_text(x, 120, 42, SyntheticScanCanvas::FaceKind::italic, "SlantedWord ");
        styles.draw_text(x, 120, 42, SyntheticScanCanvas::FaceKind::regular, "text.");

        // Superscript and Subscript line at 300 DPI (48px body, 30px script aligned cleanly
        // like printed book / Word typography: sup top aligns near cap-height, sub drops ~18%).
        int x2 = 80;
        x2 = styles.draw_text(x2, 240, 48, SyntheticScanCanvas::FaceKind::regular, "Text");
        x2 = styles.draw_text(x2 + 4, 230, 30, SyntheticScanCanvas::FaceKind::regular, "12");
        x2 = styles.draw_text(x2 + 14, 240, 48, SyntheticScanCanvas::FaceKind::regular, " and X");
        x2 = styles.draw_text(x2 + 6, 246, 34, SyntheticScanCanvas::FaceKind::regular, "34");
        styles.draw_text(x2 + 12, 240, 48, SyntheticScanCanvas::FaceKind::regular, "formula.");

        // Descender & punctuation control line (Latin + Cyrillic descenders; MUST produce 0
        // sup/sub)
        styles.draw_text(80, 340, 42, SyntheticScanCanvas::FaceKind::regular,
                         "gypsy puppy quality, \"quoted.\" — test.");
        styles.draw_text(80, 415, 36, SyntheticScanCanvas::FaceKind::regular,
                         "рыба дробь цапля щука, «цитата» — тест.");
        styles.write_png(work.path() / "pages" / "inline_styles.png");
    }

    OcrInteractiveWorker worker(fs::path{}, work.path(), bundled_fonts_dir(),
                                make_ocr_opts({"eng", "rus"}));
    REQUIRE(worker.start().opened);

    // A. Title/Subtitle layout classification ON vs OFF
    const json layout_on = worker.request({
        {"op", "analyze-layout"},
        {"imageEntry", "pages/titles_page.png"},
        {"dpi", 300},
        {"markHeadersFootersIgnored", false},
        {"detectTitles", true},
    });
    REQUIRE(layout_on.value("ok", false));
    REQUIRE(layout_on.contains("areas"));
    bool found_heading = false;
    bool found_body = false;
    for (const auto& a : layout_on["areas"]) {
        const std::string role = a.value("semanticRole", "body");
        if (role == "heading1" || role == "heading2" || role == "subtitle") {
            found_heading = true;
        } else if (role == "body") {
            found_body = true;
        }
    }
    CHECK(found_heading);
    CHECK(found_body);

    const json layout_off = worker.request({
        {"op", "analyze-layout"},
        {"imageEntry", "pages/titles_page.png"},
        {"dpi", 300},
        {"markHeadersFootersIgnored", false},
        {"detectTitles", false},
    });
    REQUIRE(layout_off.value("ok", false));
    for (const auto& a : layout_off["areas"]) {
        CHECK(a.value("semanticRole", "body") == "body");
    }

    // B. Inline Bold + Italic + Sup + Sub ON vs OFF
    const json rec_on = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/inline_styles.png"},
        {"dpi", 300},
        {"rect", {{"x", 0.02}, {"y", 0.04}, {"w", 0.96}, {"h", 0.56}}},
        {"language", "eng"},
        {"detectInlineStyles", true},
        {"detectScripts", true},
    });
    REQUIRE(rec_on.value("ok", false));
    const std::string rec_text = rec_on.value("text", "");
    const json rec_styles = rec_on.value("styles", json::array());
    INFO("Inline OCR text: " << rec_text << "\nstyles: " << rec_styles.dump());
    CHECK(has_style_on_substring(rec_text, rec_styles, "StrongWord", "bold"));
    CHECK(has_style_on_substring(rec_text, rec_styles, "SlantedWord", "italic"));
    const auto sup_pos = rec_text.find("12");
    REQUIRE(sup_pos != std::string::npos);
    const int sup_off = utf16_length(std::string_view(rec_text).substr(0, sup_pos));
    bool found_sup = false;
    for (const auto& sp : rec_styles) {
        if (sp.value("style", "") == "sup" && sp.value("start", -1) <= sup_off &&
            sp.value("end", -1) >= sup_off + 2) {
            found_sup = true;
        }
    }
    CHECK(found_sup);
    // Verify the subscript `34` after `X`.
    const auto sub_pos = rec_text.find("34");
    REQUIRE(sub_pos != std::string::npos);
    const int sub_off = utf16_length(std::string_view(rec_text).substr(0, sub_pos));
    bool found_sub = false;
    for (const auto& sp : rec_styles) {
        if (sp.value("style", "") == "sub" && sp.value("start", -1) <= sub_off &&
            sp.value("end", -1) >= sub_off + 2) {
            found_sub = true;
        }
    }
    CHECK(found_sub);

    // Control descender/punctuation lines (EN + RU): 0 sup/sub false positives
    const json rec_ctrl = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/inline_styles.png"},
        {"dpi", 300},
        {"rect", {{"x", 0.02}, {"y", 0.62}, {"w", 0.96}, {"h", 0.36}}},
        {"language", "eng+rus"},
        {"detectInlineStyles", true},
        {"detectScripts", true},
    });
    REQUIRE(rec_ctrl.value("ok", false));
    for (const auto& sp : rec_ctrl.value("styles", json::array())) {
        CHECK(sp.value("style", "") != "sup");
        CHECK(sp.value("style", "") != "sub");
    }

    // Both toggles OFF -> styles must be empty
    const json rec_off = worker.request({
        {"op", "recognize-area"},
        {"imageEntry", "pages/inline_styles.png"},
        {"dpi", 300},
        {"rect", {{"x", 0.02}, {"y", 0.04}, {"w", 0.96}, {"h", 0.56}}},
        {"language", "eng"},
        {"detectInlineStyles", false},
        {"detectScripts", false},
    });
    REQUIRE(rec_off.value("ok", false));
    CHECK(rec_off.value("styles", json::array()).empty());

    // C. Per-font style calibration via `mfbe-pdf-reader --train-font`
    const fs::path tiny_model = work.path() / "tiny_eng.traineddata";
    {
        pdf_import::ReaderOptions mopts;
        mopts.reader = pdf_import::find_reader();
        mopts.folder = tiny_model;
        mopts.max_memory_mb = 512;
        mopts.silence_timeout = std::chrono::seconds(30);
        mopts.extra_args = {"--test-make-trainable-model",
                            platform::utf8_from_path(bundled_ocr_dir() / "eng.traineddata")};
        std::string err;
        auto proc = pdf_import::ReaderProcess::start(mopts, err);
        REQUIRE(proc != nullptr);
        std::string line;
        bool created = false;
        while (proc->next_event(line, std::chrono::seconds(15))) {
            const auto ev = json::parse(line, nullptr, false);
            if (ev.is_object() && ev.value("event", "") == "created") {
                created = true;
                break;
            }
        }
        REQUIRE(created);
    }

    // Create a single-line training crop containing normal, italic, and bold words.
    SyntheticScanCanvas line_crop(900, 90, 300);
    int lx = 20;
    lx = line_crop.draw_text(lx, 62, 42, SyntheticScanCanvas::FaceKind::regular, "Plain ");
    lx = line_crop.draw_text(lx, 62, 42, SyntheticScanCanvas::FaceKind::italic, "ItalicWord ");
    line_crop.draw_text(lx, 62, 42, SyntheticScanCanvas::FaceKind::bold, "BoldWord");
    const fs::path crop_path = work.path() / "line_cal.png";
    line_crop.write_png(crop_path);

    const fs::path manifest_path = work.path() / "train_cal_manifest.json";
    const fs::path trained_out = work.path() / "trained_cal.traineddata";
    const json manifest = {
        {"mode", "train"},
        {"baseTraineddata", platform::utf8_from_path(tiny_model)},
        {"outputTraineddata", platform::utf8_from_path(trained_out)},
        {"languageCode", "eng"},
        {"maxSteps", 5},
        {"learningRate", 0.0005},
        {"trainSamples",
         json::array(
             {{{"id", "ln_cal_1"},
               {"imagePath", platform::utf8_from_path(crop_path)},
               {"text", "Plain ItalicWord BoldWord"},
               {"styles", json::array({{{"start", 6}, {"end", 16}, {"style", "italic"}},
                                       {{"start", 17}, {"end", 25}, {"style", "bold"}}})}}})},
        {"evalSamples", json::array()},
    };
    atomic_file::write_atomic(manifest_path, manifest.dump());

    pdf_import::ReaderOptions topts;
    topts.reader = pdf_import::find_reader();
    topts.folder = work.path();
    topts.max_memory_mb = 1024;
    topts.silence_timeout = std::chrono::seconds(60);
    topts.extra_args = {"--train-font", "--manifest", platform::utf8_from_path(manifest_path)};
    std::string terr;
    auto tproc = pdf_import::ReaderProcess::start(topts, terr);
    REQUIRE(tproc != nullptr);
    std::string tline;
    json done_ev;
    while (tproc->next_event(tline, std::chrono::seconds(30))) {
        const auto ev = json::parse(tline, nullptr, false);
        if (ev.is_object() && ev.value("event", "") == "done") {
            done_ev = ev;
            break;
        }
    }
    REQUIRE(done_ev.is_object());
    REQUIRE(done_ev.contains("styleCalibration"));
    const auto cal = style_calibration_from_json(done_ev["styleCalibration"]);
    REQUIRE(cal.italic_slant_threshold_deg.has_value());
    CHECK(*cal.italic_slant_threshold_deg >= 4.5);
    CHECK(*cal.italic_slant_threshold_deg <= 14.0);
    REQUIRE(cal.bold_stroke_ratio.has_value());
    CHECK(*cal.bold_stroke_ratio >= 1.15);
    CHECK(*cal.bold_stroke_ratio <= 1.75);
    CHECK(cal.count_italic >= 1);
    CHECK(cal.count_bold >= 1);
}

namespace {

// Builds a minimal valid PDF 1.4 containing standard Type1 Regular, Bold, and Oblique text plus
// superscript and subscript tokens so Poppler embedded-word style extraction can be tested without
// external fixtures.
std::string make_styled_embedded_pdf() {
    const std::string stream =
        "BT\n"
        "/F1 12 Tf 72 700 Td (Plain ) Tj\n"
        "/F2 12 Tf (BoldToken ) Tj\n"
        "/F3 12 Tf (ItalicToken ) Tj\n"
        "/F1 7 Tf 0 4.5 Ts (9) Tj\n"
        "0 0 Ts /F1 12 Tf ( and H) Tj\n"
        "/F1 7 Tf 0 -3.2 Ts (2) Tj\n"
        "0 0 Ts /F1 12 Tf ( O) Tj\n"
        "ET\n";

    std::vector<std::string> objs;
    objs.push_back("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    objs.push_back("2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
    objs.push_back(
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        "/Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>\nendobj\n");
    objs.push_back("4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n");
    objs.push_back(
        "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n");
    objs.push_back(
        "6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique >>\nendobj\n");
    objs.push_back("7 0 obj\n<< /Length " + std::to_string(stream.size()) + " >>\nstream\n" +
                   stream + "endstream\nendobj\n");

    std::string pdf = "%PDF-1.4\n";
    std::vector<std::size_t> offsets;
    offsets.push_back(0);
    for (const auto& o : objs) {
        offsets.push_back(pdf.size());
        pdf += o;
    }
    const std::size_t xref_off = pdf.size();
    pdf += "xref\n0 " + std::to_string(offsets.size()) + "\n";
    pdf += "0000000000 65535 f \n";
    for (std::size_t i = 1; i < offsets.size(); ++i) {
        char buf[32];
        std::snprintf(buf, sizeof(buf), "%010zu 00000 n \n", offsets[i]);
        pdf += buf;
    }
    pdf += "trailer\n<< /Size " + std::to_string(offsets.size()) + " /Root 1 0 R >>\n";
    pdf += "startxref\n" + std::to_string(xref_off) + "\n%%EOF\n";
    return pdf;
}

}  // namespace

TEST_CASE("OCR typography extracts Poppler embedded bold, italic, sup, and sub word styles",
          "[ocr][typography][029]") {
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;
    const fs::path pdf_path = work.path() / "styled.pdf";
    atomic_file::write_atomic(pdf_path, make_styled_embedded_pdf());

    OcrInteractiveWorker worker(pdf_path, work.path(), bundled_fonts_dir(), make_ocr_opts({"eng"}));
    REQUIRE(worker.start().opened);

    const json emb_resp = worker.request({
        {"op", "extract-embedded-text"},
        {"sourcePage", 1},
        {"rect", {{"x", 0.0}, {"y", 0.0}, {"w", 1.0}, {"h", 1.0}}},
    });
    REQUIRE(emb_resp.value("ok", false));
    REQUIRE(emb_resp.value("available", false));
    const std::string emb_text = emb_resp.value("text", "");
    const json emb_styles = emb_resp.value("styles", json::array());
    INFO("Embedded text: " << emb_text << "\nstyles: " << emb_styles.dump());
    CHECK(has_style_on_substring(emb_text, emb_styles, "BoldToken", "bold"));
    CHECK(has_style_on_substring(emb_text, emb_styles, "ItalicToken", "italic"));
    CHECK(has_style_on_substring(emb_text, emb_styles, "9", "sup"));
    CHECK(has_style_on_substring(emb_text, emb_styles, "2", "sub"));
}

TEST_CASE(
    "OCR reading-order band sort places tight right-aligned headers above body and preserves "
    "columns",
    "[ocr][typography][029]") {
    using mfbe::ocr_project::NormalizedRect;
    using mfbe::ocr_project::order_rects_reading_order;

    // 1. Tightly spaced right-aligned date strictly above a full-width body paragraph (gap 0.008 <
    //    the old buggy 0.025 threshold): date MUST come before body!
    const std::vector<NormalizedRect> tight_date_page = {
        {0.10, 0.226, 0.80, 0.450},  // 0: full-width body paragraph below
        {0.62, 0.200, 0.28, 0.018},  // 1: right-aligned date strictly above (bottom 0.218)
        {0.10, 0.060, 0.80, 0.110},  // 2: previous paragraph above date (bottom 0.170)
    };
    CHECK(order_rects_reading_order(tight_date_page) == std::vector<std::size_t>{2, 1, 0});

    // 2. Full-width header + two-column body + full-width footer.
    const std::vector<NormalizedRect> two_col_page = {
        {0.53, 0.18, 0.39, 0.55},  // 0: right column
        {0.08, 0.82, 0.84, 0.06},  // 1: footer
        {0.08, 0.48, 0.39, 0.25},  // 2: left column bottom paragraph
        {0.08, 0.05, 0.84, 0.08},  // 3: header
        {0.08, 0.18, 0.39, 0.24},  // 4: left column top paragraph
    };
    CHECK(order_rects_reading_order(two_col_page) == std::vector<std::size_t>{3, 4, 2, 0, 1});

    // 3. Live `analyze-layout` via mfbe-pdf-reader on a synthetic scan with a tight right-aligned
    //    date line strictly above a left-aligned body paragraph.
    REQUIRE_FALSE(pdf_import::find_reader().empty());
    test::TempDir work;
    {
        SyntheticScanCanvas page(1200, 1800, 300);
        // Top paragraph
        page.draw_text(100, 260, 32, SyntheticScanCanvas::FaceKind::regular,
                       "Previous paragraph closes clearly before the letter date.");
        page.draw_text(100, 306, 32, SyntheticScanCanvas::FaceKind::regular,
                       "Second closing line completes the opening section cleanly.");
        // Right-aligned date line strictly above the letter body (~32px gap < 2% of 1800px height)
        page.draw_text(740, 410, 30, SyntheticScanCanvas::FaceKind::regular, "Berlin, 24 Oct 1862");
        // Full-width letter body directly below date
        page.draw_text(100, 468, 32, SyntheticScanCanvas::FaceKind::regular,
                       "Regarding the question raised earlier in the council session,");
        page.draw_text(100, 514, 32, SyntheticScanCanvas::FaceKind::regular,
                       "it is essential to keep the public discussion calm and orderly.");
        page.draw_text(100, 560, 32, SyntheticScanCanvas::FaceKind::regular,
                       "Every member should review the published draft carefully.");
        page.write_png(work.path() / "pages" / "tight_date_order.png");
    }

    OcrInteractiveWorker worker(fs::path{}, work.path(), bundled_fonts_dir(),
                                make_ocr_opts({"eng"}));
    REQUIRE(worker.start().opened);

    const json layout = worker.request({
        {"op", "analyze-layout"},
        {"imageEntry", "pages/tight_date_order.png"},
        {"dpi", 300},
        {"markHeadersFootersIgnored", false},
        {"detectTitles", false},
    });
    REQUIRE(layout.value("ok", false));
    REQUIRE(layout.contains("areas"));
    const auto& areas = layout["areas"];
    REQUIRE(areas.size() >= 2);
    // For every pair of returned areas where one is strictly above the other, the higher area must
    // precede the lower one in layout order.
    for (std::size_t i = 0; i < areas.size(); ++i) {
        const double yi = areas[i]["rect"]["y"].get<double>();
        const double hi = areas[i]["rect"]["h"].get<double>();
        for (std::size_t j = i + 1; j < areas.size(); ++j) {
            const double yj = areas[j]["rect"]["y"].get<double>();
            const double hj = areas[j]["rect"]["h"].get<double>();
            INFO("Area " << i << " y=" << yi << " bottom=" << (yi + hi) << " vs Area " << j
                         << " y=" << yj << " bottom=" << (yj + hj));
            CHECK_FALSE(yj + hj <= yi - 0.002);
        }
    }
}
