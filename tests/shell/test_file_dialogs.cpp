// Feature 002 (spec FR-010 to FR-013, decision D14): how the shell turns a file dialog request
// into each platform's dialog - Windows filter specs and the 1-based type index, GTK patterns
// that ignore letter case, macOS extension lists, the Save As folder, name and encoding choice,
// and CEF's accept filters for the fallback dialog.
#include "file_dialog_request.h"

#include <catch2/catch_test_macros.hpp>
#include <string>
#include <vector>

using namespace mfbe::shell;

namespace {

// The editor's Open / Save As types (spec FR-010).
std::vector<FileFilter> documentTypes() {
    return {{"FictionBook files (*.fb2)", {"fb2"}},
            {"FictionBook descriptors (*.fbd)", {"fbd"}},
            {"All files (*.*)", {"*"}}};
}

// Image insertion and the cover image file.
std::vector<FileFilter> imageTypes() {
    return {{"Supported images (*.jpg;*.jpeg;*.png)", {"jpg", "jpeg", "png"}},
            {"JPEG (*.jpg)", {"jpg"}},
            {"PNG (*.png)", {"png"}},
            {"Bitmap (*.bmp)", {"bmp"}},
            {"GIF (*.gif)", {"gif"}},
            {"TIFF (*.tif)", {"tif"}},
            {"WebP (*.webp)", {"webp"}}};
}

FileDialogRequest request(FileDialogMode mode, std::vector<FileFilter> filters, int selected) {
    FileDialogRequest r;
    r.mode = mode;
    r.filters = std::move(filters);
    r.selected_filter = selected;
    return r;
}

}  // namespace

TEST_CASE("file dialogs: the selected type is the request's when it names one, else the first",
          "[shell][dialogs]") {
    CHECK(selectedFilterIndex(request(FileDialogMode::kOpen, documentTypes(), 0)) == 0);
    CHECK(selectedFilterIndex(request(FileDialogMode::kSave, documentTypes(), 1)) == 1);
    CHECK(selectedFilterIndex(request(FileDialogMode::kSave, documentTypes(), 2)) == 2);
    CHECK(selectedFilterIndex(request(FileDialogMode::kOpen, documentTypes(), 3)) == 0);
    CHECK(selectedFilterIndex(request(FileDialogMode::kOpen, documentTypes(), -1)) == 0);
    CHECK(selectedFilterIndex(request(FileDialogMode::kOpen, {}, 2)) == 0);
}

TEST_CASE("file dialogs: extensions travel without the dot; '*' lists every file",
          "[shell][dialogs]") {
    CHECK(bareExtension("fb2") == "fb2");
    CHECK(bareExtension(".fb2") == "fb2");
    CHECK(bareExtension("*.fb2") == "fb2");
    CHECK(bareExtension("*") == "*");
    CHECK(bareExtension("*.*") == "*");
    CHECK(bareExtension("") == "*");
    CHECK(listsAllFiles(FileFilter{"All files (*.*)", {"*"}}));
    CHECK(listsAllFiles(FileFilter{"Anything", {}}));
    CHECK_FALSE(listsAllFiles(FileFilter{"FictionBook files (*.fb2)", {"fb2"}}));
}

TEST_CASE("file dialogs: Windows type specs and the 1-based type index", "[shell][dialogs]") {
    const std::vector<FileFilter> documents = documentTypes();
    CHECK(windowsFilterSpec(documents[0]) == "*.fb2");
    CHECK(windowsFilterSpec(documents[1]) == "*.fbd");
    CHECK(windowsFilterSpec(documents[2]) == "*.*");
    const std::vector<FileFilter> images = imageTypes();
    CHECK(windowsFilterSpec(images[0]) == "*.jpg;*.jpeg;*.png");
    CHECK(windowsFilterSpec(images[5]) == "*.tif");
    CHECK(windowsFilterSpec(FileFilter{"Dictionaries (*.dic)", {".dic"}}) == "*.dic");

    CHECK(windowsFileTypeIndex(request(FileDialogMode::kOpen, documents, 0)) == 1);
    // Save As of a descriptor (.fbd) document.
    CHECK(windowsFileTypeIndex(request(FileDialogMode::kSave, documents, 1)) == 2);
    // Add Binary Object: "All files" first, "Supported images" selected (the original's
    // nFilterIndex = 2).
    std::vector<FileFilter> binaries{{"All files (*.*)", {"*"}}};
    binaries.insert(binaries.end(), images.begin(), images.end());
    CHECK(windowsFileTypeIndex(request(FileDialogMode::kOpenMultiple, binaries, 1)) == 2);
    CHECK(windowsFileTypeIndex(request(FileDialogMode::kOpen, documents, 7)) == 1);
}

TEST_CASE("file dialogs: a name typed without an extension gets the selected type's",
          "[shell][dialogs]") {
    CHECK(defaultExtension(request(FileDialogMode::kSave, documentTypes(), 0)) == "fb2");
    CHECK(defaultExtension(request(FileDialogMode::kSave, documentTypes(), 1)) == "fbd");
    CHECK(defaultExtension(request(FileDialogMode::kSave, documentTypes(), 2)).empty());
    CHECK(defaultExtension(request(FileDialogMode::kOpen, documentTypes(), 0)).empty());
    const std::vector<FileFilter> saved_image{{"JPEG files (*.jpg)", {"jpg"}},
                                              {"PNG files (*.png)", {"png"}},
                                              {"All files (*.*)", {"*"}}};
    CHECK(defaultExtension(request(FileDialogMode::kSave, saved_image, 0)) == "jpg");
    CHECK(defaultExtension(request(FileDialogMode::kSave, {}, 0)).empty());
}

TEST_CASE("file dialogs: GTK patterns match extensions in any letter case", "[shell][dialogs]") {
    CHECK(gtkPattern("fb2") == "*.[fF][bB]2");
    CHECK(gtkPattern(".FBD") == "*.[fF][bB][dD]");
    CHECK(gtkPattern("*.tif") == "*.[tT][iI][fF]");
    CHECK(gtkPattern("*") == "*");
    CHECK(gtkPatterns(imageTypes()[0]) ==
          std::vector<std::string>{"*.[jJ][pP][gG]", "*.[jJ][pP][eE][gG]", "*.[pP][nN][gG]"});
    CHECK(gtkPatterns(FileFilter{"All files (*.*)", {"*"}}) == std::vector<std::string>{"*"});
}

TEST_CASE("file dialogs: macOS extension lists are lower case; all files is an empty list",
          "[shell][dialogs]") {
    CHECK(macExtensions(FileFilter{"FictionBook files (*.fb2)", {"FB2"}}) ==
          std::vector<std::string>{"fb2"});
    CHECK(macExtensions(imageTypes()[0]) == std::vector<std::string>{"jpg", "jpeg", "png"});
    CHECK(macExtensions(FileFilter{"All files (*.*)", {"*"}}).empty());
}

TEST_CASE("file dialogs: a dialog opens on the proposed file, or the folder last used with no name",
          "[shell][dialogs]") {
    FileDialogRequest saved = request(FileDialogMode::kSave, documentTypes(), 0);
    saved.default_path = "/книги/Толстой/Война и мир.fb2";
    saved.folder = "/ignored";
    const ProposedFile current = proposedFile(saved);
    CHECK(current.folder == "/книги/Толстой");
    CHECK(current.name == "Война и мир.fb2");

    FileDialogRequest never_saved = request(FileDialogMode::kSave, documentTypes(), 0);
    never_saved.folder = "/книги";
    const ProposedFile last_used = proposedFile(never_saved);
    CHECK(last_used.folder == "/книги");
    CHECK(last_used.name.empty());

    // Save image as: the image's name in the folder the core gave.
    FileDialogRequest image = request(FileDialogMode::kSave, {}, 0);
    image.default_path = "обложка.jpg";
    image.folder = "/книги";
    const ProposedFile named = proposedFile(image);
    CHECK(named.folder == "/книги");
    CHECK(named.name == "обложка.jpg");
    image.folder.clear();
    CHECK(proposedFile(image).folder.empty());
    CHECK(proposedFile(image).name == "обложка.jpg");

    // Save As of a never-saved document (feature 004, FR-050): the name composed from the
    // description - letters, spaces and a hyphen, no separator - travels as a bare name into
    // the folder the core gave, untouched on every platform.
    FileDialogRequest composed = request(FileDialogMode::kSave, documentTypes(), 0);
    composed.default_path = "Толстой Лев - Война и мир.fb2";
    composed.folder = "/книги";
    const ProposedFile proposed = proposedFile(composed);
    CHECK(proposed.folder == "/книги");
    CHECK(proposed.name == "Толстой Лев - Война и мир.fb2");
    composed.folder.clear();
    CHECK(proposedFile(composed).folder.empty());
    CHECK(proposedFile(composed).name == "Толстой Лев - Война и мир.fb2");

    // Open proposing a file (the custom dictionary): its folder and name.
    FileDialogRequest dictionary =
        request(FileDialogMode::kOpen, {{"Dictionaries (*.dic)", {"dic"}}}, 0);
    dictionary.default_path = "/home/пользователь/словари/мой.dic";
    const ProposedFile dic = proposedFile(dictionary);
    CHECK(dic.folder == "/home/пользователь/словари");
    CHECK(dic.name == "мой.dic");
    // Open without one: the folder the core gave, no name.
    FileDialogRequest open = request(FileDialogMode::kOpen, documentTypes(), 0);
    open.folder = "/книги";
    CHECK(proposedFile(open).folder == "/книги");
    CHECK(proposedFile(open).name.empty());
}

TEST_CASE("file dialogs: the Save As encoding choice - label, items, the selected one",
          "[shell][dialogs]") {
    CHECK(encodingLabel("ru") == "Кодировка:");
    CHECK(encodingLabel("ru-RU") == "Кодировка:");
    CHECK(encodingLabel("uk") == "Кодування:");
    CHECK(encodingLabel("en") == "Encoding:");
    CHECK(encodingLabel("") == "Encoding:");

    // The original's order with the document's encoding selected.
    FileDialogRequest save = request(FileDialogMode::kSave, documentTypes(), 0);
    save.encodings = {"utf-8", "utf-16", "windows-1251", "koi8-r"};
    CHECK(selectedEncodingIndex(save) == 0);  // none named: the first
    save.selected_encoding = "windows-1251";
    CHECK(selectedEncodingIndex(save) == 2);
    save.selected_encoding = "koi8-r";
    CHECK(selectedEncodingIndex(save) == 3);
    save.selected_encoding = "iso-8859-5";  // not offered: the first
    CHECK(selectedEncodingIndex(save) == 0);
    CHECK(encodingOfItem(save, kEncodingItemBase) == "utf-8");
    CHECK(encodingOfItem(save, kEncodingItemBase + 2) == "windows-1251");
    CHECK(encodingOfItem(save, kEncodingItemBase + 3) == "koi8-r");
    CHECK(encodingOfItem(save, kEncodingItemBase + 4).empty());
    CHECK(encodingOfItem(save, kEncodingItemBase - 1).empty());
}

TEST_CASE("file dialogs: CEF's fallback dialog gets the selected type's extensions",
          "[shell][dialogs]") {
    CHECK(cefAcceptFilters(request(FileDialogMode::kOpen, documentTypes(), 0)) ==
          std::vector<std::string>{".fb2"});
    CHECK(cefAcceptFilters(request(FileDialogMode::kOpen, imageTypes(), 0)) ==
          std::vector<std::string>{".jpg", ".jpeg", ".png"});
    CHECK(cefAcceptFilters(request(FileDialogMode::kSave, documentTypes(), 2)).empty());
    CHECK(cefAcceptFilters(request(FileDialogMode::kOpen, {}, 0)).empty());
}

TEST_CASE("file dialogs: the name and the type follow the ZIP box (smoke test of 0.0.12-rc.4)",
          "[shell][file-dialogs]") {
    // The TXT export: the text type first, the ZIP archive second; ticked, the name ends in .zip.
    FileDialogRequest txt = request(FileDialogMode::kSave,
                                    {{"Text files (*.txt)", {"txt"}}, {"ZIP archives (*.zip)", {"zip"}}}, 0);
    txt.zip_label = "Save in ZIP archive";
    txt.zip_rename = FileDialogRequest::ZipRename::kReplace;
    txt.zip_filter = 1;
    CHECK(zipFollowName(txt, "Book.txt", true) == "Book.zip");
    CHECK(zipFollowName(txt, "Book.TXT", true) == "Book.zip");
    CHECK(zipFollowName(txt, "Book", true) == "Book.zip");
    CHECK(zipFollowName(txt, "Book.zip", true) == "Book.zip");
    CHECK(zipFollowName(txt, "Book.zip", false) == "Book.txt");
    CHECK(zipFollowName(txt, "Book.ZIP", false) == "Book.txt");
    CHECK(zipFollowName(txt, "Book.txt", false) == "Book.txt");
    CHECK(zipFollowName(txt, "", true).empty());
    CHECK(zipFollowFilter(txt, true) == 1);
    CHECK(zipFollowFilter(txt, false) == 0);
    // Opened with the box ticked (the ZIP type selected), unticking goes back to the first type.
    txt.selected_filter = 1;
    CHECK(zipFollowFilter(txt, false) == 0);

    // Save As: the box adds .zip to the book's name and takes it off again.
    FileDialogRequest saveAs = request(FileDialogMode::kSave, documentTypes(), 1);
    saveAs.filters.push_back({"ZIP archives (*.zip)", {"zip"}});
    saveAs.zip_rename = FileDialogRequest::ZipRename::kAppend;
    saveAs.zip_filter = static_cast<int>(saveAs.filters.size()) - 1;
    CHECK(zipFollowName(saveAs, "book.fb2", true) == "book.fb2.zip");
    CHECK(zipFollowName(saveAs, "book.fb2.zip", true) == "book.fb2.zip");
    CHECK(zipFollowName(saveAs, "book.fb2.zip", false) == "book.fb2");
    CHECK(zipFollowFilter(saveAs, false) == 1);  // the type it opened on, descriptors here

    // The Markdown export's "Include pictures" names no archive: nothing follows it.
    FileDialogRequest markdown = request(FileDialogMode::kSave, {{"Markdown (*.md)", {"md"}}}, 0);
    markdown.zip_label = "Include pictures";
    CHECK(zipFollowName(markdown, "book.md", true) == "book.md");
    CHECK(zipFollowFilter(markdown, true) == 0);
}

TEST_CASE("file dialogs: Open dialog carries checks alongside filters (feature 020)",
          "[shell][dialogs]") {
    FileDialogRequest pdf =
        request(FileDialogMode::kOpen,
                {{"PDF files (*.pdf)", {"pdf"}}, {"ZIP archives (*.zip)", {"zip"}}}, 0);
    pdf.checks.push_back({"useOcr", "Use OCR for scanned or image-based text", true});
    REQUIRE(pdf.checks.size() == 1);
    CHECK(pdf.checks[0].id == "useOcr");
    CHECK(pdf.checks[0].checked);
    CHECK(defaultExtension(pdf).empty());
    CHECK(windowsFilterSpec(pdf.filters[0]) == "*.pdf");
    CHECK(gtkPatterns(pdf.filters[0]) == std::vector<std::string>{"*.[pP][dD][fF]"});
    CHECK(macExtensions(pdf.filters[0]) == std::vector<std::string>{"pdf"});
}

TEST_CASE("Document save dialog 2-filter independent ZIP helpers (feature 024)", "[shell]") {
    FileDialogRequest doc;
    doc.mode = FileDialogMode::kSave;
    doc.filters = {
        {"Word documents (*.docx)", {"docx"}},
        {"OpenDocument Text (*.odt)", {"odt"}},
    };
    doc.selected_filter = 0;
    doc.zip_label = "Save in ZIP archive";
    doc.zip_rename = FileDialogRequest::ZipRename::kReplace;
    doc.zip_filter = -1;

    CHECK(filterExtension(doc, 0) == "docx");
    CHECK(filterExtension(doc, 1) == "odt");
    CHECK(filterExtension(doc, 2).empty());

    // Switching filter updates plain extension when ZIP is unticked and preserves .zip when ticked.
    CHECK(selectFollowName(doc, "Book.docx", "odt", false) == "Book.odt");
    CHECK(selectFollowName(doc, "Book.odt", "docx", false) == "Book.docx");
    CHECK(selectFollowName(doc, "Book.odt", "odt", true) == "Book.zip");
    CHECK(selectFollowName(doc, "Book.zip", "odt", false) == "Book.odt");
    CHECK(selectFollowName(doc, "Book.zip", "docx", true) == "Book.zip");
}
