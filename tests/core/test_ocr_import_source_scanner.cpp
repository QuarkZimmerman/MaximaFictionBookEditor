// Feature 026 (T011): Unit tests for OcrImportSourceScanner covering top-level vs. recursive
// folder scanning, always-recursive ZIP scanning, OS & AppleDouble junk filtering, images-only
// filtering, GIF explicit rejection, unsafe ZIP entry handling, and companion .fbd precedence.
#include "ocr_project/ocr_import_source_scanner.hpp"
#include "test_support.hpp"

#include <mfbe/images.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <archive.h>
#include <archive_entry.h>
#include <catch2/catch_test_macros.hpp>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>

using namespace mfbe;
using namespace mfbe::ocr_project;
namespace fs = std::filesystem;

namespace {

la_ssize_t append_cb(struct archive*, void* client, const void* buffer, size_t length) {
    static_cast<std::string*>(client)->append(static_cast<const char*>(buffer), length);
    return static_cast<la_ssize_t>(length);
}

struct ZipSpecEntry {
    std::string path;
    std::string bytes;
    std::time_t mtime = 1720000000;
    bool symlink = false;
};

void write_test_zip(const fs::path& dst, const std::vector<ZipSpecEntry>& entries) {
    std::string out;
    struct archive* a = archive_write_new();
    archive_write_set_format_zip(a);
    archive_write_set_format_option(a, "zip", "compression", "deflate");
    archive_write_set_bytes_in_last_block(a, 1);
    archive_write_open2(a, &out, nullptr, append_cb, nullptr, nullptr);
    for (const auto& item : entries) {
        archive_entry* e = archive_entry_new();
        archive_entry_set_pathname(e, item.path.c_str());
        archive_entry_set_mtime(e, item.mtime, 0);
        if (item.symlink) {
            archive_entry_set_filetype(e, AE_IFLNK);
            archive_entry_set_symlink(e, "/etc/passwd");
            archive_entry_set_perm(e, 0777);
            archive_write_header(a, e);
        } else {
            archive_entry_set_size(e, static_cast<la_int64_t>(item.bytes.size()));
            archive_entry_set_filetype(e, AE_IFREG);
            archive_entry_set_perm(e, 0644);
            archive_write_header(a, e);
            archive_write_data(a, item.bytes.data(), item.bytes.size());
        }
        archive_entry_free(e);
    }
    archive_write_close(a);
    archive_write_free(a);
    std::ofstream f(dst, std::ios::binary | std::ios::trunc);
    f.write(out.data(), static_cast<std::streamsize>(out.size()));
}

std::string make_tiny_png() {
    images::Bitmap bmp;
    bmp.width = 8;
    bmp.height = 8;
    bmp.rgba.assign(8 * 8 * 4, 240);
    return images::encode_ocr_page_png(bmp, 150);
}

}  // namespace

TEST_CASE("OcrImportSourceScanner: folder top-level vs recursive, OS junk, and companion FBD",
          "[ocr_project][026]") {
    test::TempDir root("mfbe-scan-folder");
    const fs::path book_dir = root.path() / "War_and_Peace";
    fs::create_directories(book_dir / "ch1");
    fs::create_directories(book_dir / "__MACOSX");

    const std::string png = make_tiny_png();
    test::write_text(book_dir / "page_1.png", png);
    test::write_text(book_dir / "page_2.jpg", png);
    test::write_text(book_dir / "ch1" / "sub_page.webp", png);
    // OS junk — silently ignored (not in skippedCount)
    test::write_text(book_dir / ".DS_Store", "junk");
    test::write_text(book_dir / "Thumbs.db", "junk");
    test::write_text(book_dir / "._page_1.png", "appledouble");
    test::write_text(book_dir / "__MACOSX" / "page_1.png", "macosx");
    // Companion same-named FBD (case-insensitive) — detected and excluded from skippedCount
    test::write_text(book_dir / "war_and_peace.fbd", "<FictionBook/>");
    // Non-image unsupported files — skipped and counted in skippedCount
    test::write_text(book_dir / "notes.txt", "readme");
    test::write_text(book_dir / "anim.gif", "GIF89a");
    test::write_text(book_dir / "extra.pdf", "%PDF-1.4");
    test::write_text(book_dir / "other.fbd", "<FictionBook/>");

    // 1. Default top-level only (include_subfolders == false)
    const auto top = scan_ocr_import_folder(book_dir, false);
    CHECK(top.source_kind == "folder");
    CHECK(top.source_label == "War_and_Peace");
    CHECK(top.suggested_project_name == "War_and_Peace");
    REQUIRE(top.items.size() == 2);
    CHECK(top.skipped_count == 4);  // notes.txt, anim.gif, extra.pdf, other.fbd
    REQUIRE(top.companion_fbd.has_value());
    CHECK(top.companion_fbd->kind == "file");
    CHECK(top.companion_fbd->name == "war_and_peace.fbd");

    // 2. Recursive (include_subfolders == true) includes ch1/sub_page.webp but still skips __MACOSX
    const auto rec = scan_ocr_import_folder(book_dir, true);
    REQUIRE(rec.items.size() == 3);
    const bool has_sub = std::any_of(rec.items.begin(), rec.items.end(), [](const auto& item) {
        return item.relative_path == "ch1/sub_page.webp" && item.extension == "WEBP";
    });
    CHECK(has_sub);
    CHECK(rec.skipped_count == 4);
}

TEST_CASE("OcrImportSourceScanner: ZIP always recursive, unsafe paths, symlinks, FBD precedence",
          "[ocr_project][026]") {
    test::TempDir root("mfbe-scan-zip");
    const std::string png = make_tiny_png();

    // Case 1: Archive-embedded FBD takes precedence over sibling disk FBD; nested paths scanned;
    // unsafe traversal paths, symlinks, and OS junk ignored.
    const fs::path zip1 = root.path() / "MyBook.zip";
    test::write_text(root.path() / "MyBook.fbd", "<FictionBook/>");
    write_test_zip(zip1, {
                             {"MyBook/001.png", png, 1720000100, false},
                             {"MyBook/002.tif", png, 1720000200, false},
                             {"MyBook/MyBook.fbd", "<FictionBook/>", 1720000150, false},
                             {"__MACOSX/MyBook/._001.png", "junk", 1720000100, false},
                             {"MyBook/._002.tif", "junk", 1720000100, false},
                             {"../evil.png", png, 1720000100, false},
                             {"MyBook/sym.png", "", 1720000100, true},
                             {"MyBook/nested.zip", "PK\x03\x04", 1720000100, false},
                             {"MyBook/doc.pdf", "%PDF-1.4", 1720000100, false},
                         });

    const auto r1 = scan_ocr_import_zip(zip1);
    CHECK(r1.source_kind == "zip");
    CHECK(r1.suggested_project_name == "MyBook");
    REQUIRE(r1.items.size() == 2);
    CHECK(r1.skipped_count == 2);  // nested.zip + doc.pdf
    REQUIRE(r1.companion_fbd.has_value());
    CHECK(r1.companion_fbd->kind == "zipEntry");
    CHECK(r1.companion_fbd->entry == "MyBook/MyBook.fbd");

    // Case 2: No embedded FBD -> falls back to sibling disk FBD.
    const fs::path zip2 = root.path() / "SiblingBook.zip";
    test::write_text(root.path() / "siblingbook.fbd", "<FictionBook/>");
    write_test_zip(zip2, {{"01.bmp", png, 1720000100, false}});
    const auto r2 = scan_ocr_import_zip(zip2);
    REQUIRE(r2.items.size() == 1);
    REQUIRE(r2.companion_fbd.has_value());
    CHECK(r2.companion_fbd->kind == "file");
    CHECK(r2.companion_fbd->name == "siblingbook.fbd");

    // Case 3: Encrypted ZIP image entry throws OcrImportScanError("encrypted").
    const fs::path enc_zip = test::fixtures_dir() / "archives" / "encrypted.zip";
    // Build an encrypted ZIP with a .png entry by flipping general-purpose bit 0 on a valid ZIP.
    const fs::path enc_img_zip = root.path() / "enc-img.zip";
    write_test_zip(enc_img_zip, {{"01.png", png, 1720000100, false}});
    std::string raw = test::read_text(enc_img_zip);
    const std::size_t cd_pos = raw.rfind(std::string("PK\x01\x02", 4));
    REQUIRE(cd_pos != std::string::npos);
    raw[cd_pos + 8] = static_cast<char>(raw[cd_pos + 8] | 0x01);
    test::write_text(enc_img_zip, raw);
    try {
        (void)scan_ocr_import_zip(enc_img_zip);
        FAIL("expected encrypted ZIP scan rejection");
    } catch (const OcrImportScanError& err) {
        CHECK(err.reason == "encrypted");
    }

    // Encrypted matched companion .fbd alongside an unencrypted image must also reject as
    // encrypted per data-model.md §3.3.
    const fs::path enc_fbd_zip = root.path() / "EncFbd.zip";
    write_test_zip(enc_fbd_zip, {{"01.png", png, 1720000100, false},
                                 {"EncFbd.fbd", "<FictionBook/>", 1720000100, false}});
    std::string raw_fbd = test::read_text(enc_fbd_zip);
    const std::size_t fbd_cd = raw_fbd.rfind(std::string("PK\x01\x02", 4));
    REQUIRE(fbd_cd != std::string::npos);
    raw_fbd[fbd_cd + 8] = static_cast<char>(raw_fbd[fbd_cd + 8] | 0x01);
    test::write_text(enc_fbd_zip, raw_fbd);
    try {
        (void)scan_ocr_import_zip(enc_fbd_zip);
        FAIL("expected encrypted matched companion FBD rejection");
    } catch (const OcrImportScanError& err) {
        CHECK(err.reason == "encrypted");
    }
    (void)enc_zip;
}

TEST_CASE("OcrImportSourceScanner: explicit files reject GIF and inspect PDF with sibling FBD",
          "[ocr_project][026]") {
    test::TempDir root("mfbe-scan-files");
    const std::string png = make_tiny_png();
    const fs::path p1 = root.path() / "a.png";
    const fs::path gif = root.path() / "bad.gif";
    test::write_text(p1, png);
    test::write_text(gif, "GIF89a");

    const auto gif_res = scan_ocr_import_files({p1, gif});
    REQUIRE(gif_res.gif_rejected_name.has_value());
    CHECK(*gif_res.gif_rejected_name == "bad.gif");
    CHECK(gif_res.items.empty());

    // PDF with sibling same-named FBD inspects page count and discovers sibling FBD.
    const fs::path src_pdf =
        fs::path(MFBE_TEST_FIXTURES_DIR) / "pdf" / "ocr" / "scan-bilingual-ru-en.pdf";
    const fs::path copied_pdf = root.path() / "Bilingual.pdf";
    fs::copy_file(src_pdf, copied_pdf);
    test::write_text(root.path() / "Bilingual.fbd", "<FictionBook/>");

    const auto pdf_res = scan_ocr_import_files({copied_pdf});
    CHECK_FALSE(pdf_res.gif_rejected_name.has_value());
    REQUIRE(pdf_res.items.size() == 1);
    CHECK(pdf_res.items[0].kind == "pdf");
    CHECK(pdf_res.items[0].extension == "PDF");
    REQUIRE(pdf_res.items[0].page_count.has_value());
    CHECK(*pdf_res.items[0].page_count >= 1);
    REQUIRE(pdf_res.companion_fbd.has_value());
    CHECK(pdf_res.companion_fbd->kind == "file");
    CHECK(pdf_res.companion_fbd->name == "Bilingual.fbd");
}
