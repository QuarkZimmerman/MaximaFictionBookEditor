// Feature 025 (T043): Verify CEF shell drag-and-drop document path classifier accepts `.fb2ocr`
// alongside `.fb2`, `.fbd`, `.xml`, and `.zip` (case-insensitive) and rejects unrelated files.
#include "document_paths.h"

#include <catch2/catch_test_macros.hpp>

TEST_CASE("isDocumentPath accepts FB2, FBD, FB2OCR, XML, and ZIP paths case-insensitively",
          "[shell][document_paths]") {
    CHECK(mfbe::shell::isDocumentPath("/tmp/book.fb2"));
    CHECK(mfbe::shell::isDocumentPath("/tmp/book.FBD"));
    CHECK(mfbe::shell::isDocumentPath("/tmp/scan.fb2ocr"));
    CHECK(mfbe::shell::isDocumentPath("C:/Books/Scan.FB2OCR"));
    CHECK(mfbe::shell::isDocumentPath("/tmp/книга.fb2ocr"));
    CHECK(mfbe::shell::isDocumentPath("/tmp/book.xml"));
    CHECK(mfbe::shell::isDocumentPath("/tmp/archive.fb2.zip"));

    CHECK_FALSE(mfbe::shell::isDocumentPath("/tmp/book.pdf"));
    CHECK_FALSE(mfbe::shell::isDocumentPath("/tmp/readme.txt"));
    CHECK_FALSE(mfbe::shell::isDocumentPath("/tmp/no_extension"));
    CHECK_FALSE(mfbe::shell::isDocumentPath(""));
}
