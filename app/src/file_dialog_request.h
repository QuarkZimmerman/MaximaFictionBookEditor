// The shell's file dialog request and its conversion into each platform dialog's terms (feature
// 002, decision D14): Windows filter specs and the 1-based type index, GTK glob patterns that
// ignore letter case, macOS extension lists, the folder and file name a dialog opens on, the
// encoding choice of Save As and the accept filters of CEF's own dialog (the fallback).
//
// Plain C++ without CEF types or exceptions (library mfbe_shell_logic): used by the platform
// dialogs (file_dialog_win.cpp, file_dialog_gtk.cpp, file_dialog_mac.mm), by dialog_provider.cpp
// and by tests/shell/test_file_dialogs.cpp.
#pragma once

#include <cstddef>
#include <functional>
#include <string>
#include <vector>

namespace mfbe::shell {

struct FileFilter {
    std::string name;                     // shown as written: "FictionBook files (*.fb2)"
    std::vector<std::string> extensions;  // without the dot ("fb2"); "*" = all files
};

enum class FileDialogMode { kOpen, kOpenMultiple, kSave, kFolder };

struct FileDialogRequest {
    FileDialogMode mode = FileDialogMode::kOpen;
    std::string title;                   // empty = the platform's default title
    std::vector<FileFilter> filters;     // in display order
    int selected_filter = 0;             // index of the type selected when the dialog opens
    std::string folder;                  // where the dialog opens ("" = the platform's choice)
    std::string default_path;            // the file proposed, or a name without a folder
    std::vector<std::string> encodings;  // Save As: the "Encoding:" choice
    std::string selected_encoding;       // the choice selected ("" = the first)
    std::string encoding_label;          // label of that choice
    bool document_dialog = false;        // Open / Save As of a document: one remembered folder
    // Feature 009 (DP-8): Save As's "save as ZIP archive" checkbox beside the encoding choice
    // ("" = none) and whether it starts ticked.
    std::string zip_label;
    bool zip_checked = false;
    // While the dialog is open the file name and type follow the ZIP box (the requester after his
    // smoke test of 0.0.12-rc.4) where the platform tells the box's changes - Windows and macOS;
    // GTK's dialog reports its boxes only when it closes. kAppend adds or drops ".zip" (book.fb2
    // <-> book.fb2.zip), kReplace puts it in place of the plain type's extension (book.txt <->
    // book.zip); kNone: the box names no archive (the Markdown export's "Include pictures").
    // `zip_filter`: the ZIP archive type in `filters` (-1: none), which ticks the box when chosen.
    enum class ZipRename { kNone, kAppend, kReplace };
    ZipRename zip_rename = ZipRename::kNone;
    int zip_filter = -1;
    // Feature 017 (DP-5): further boxes after the ZIP box (the TXT export's "Byte-order mark").
    struct Check {
        std::string id;
        std::string label;
        bool checked = false;
    };
    std::vector<Check> checks;
    // Feature 018 (DP-5, contracts/rpc-api.md §4): multi-select dropdowns inside the Save dialog.
    struct SelectChoice {
        std::string value;
        std::string label;
        std::string extension;  // optional bare plain-file extension (e.g. "mobi", "azw3")
    };
    struct Select {
        std::string id;
        std::string label;
        std::vector<SelectChoice> choices;
        std::string selected;
    };
    std::vector<Select> selects;
};

struct FileDialogResult {
    bool cancelled = true;           // true when dismissed without a selection
    std::vector<std::string> paths;  // UTF-8; one entry except for kOpenMultiple
    std::string encoding;            // Save As: the chosen encoding ("" when none was offered)
    int zip = -1;  // feature 009: the checkbox's final state (0/1); -1 = the dialog had none
    // Feature 024: 0-based index of the active filter on confirmation (-1 = unavailable).
    int selected_filter = -1;
    // Feature 017 (DP-5): the further boxes' final states by id; `checks_shown` false when the
    // dialog could not show them (the interface then asks in its own window).
    std::vector<std::pair<std::string, bool>> checks;
    bool checks_shown = false;
    // Feature 018 (DP-5): final select values by id; `selects_shown` false when unavailable.
    std::vector<std::pair<std::string, std::string>> selects;
    bool selects_shown = false;
};

using FileDialogCallback = std::function<void(FileDialogResult)>;

// First bare non-wildcard extension of `request.filters[filter_index]`, or "" when none.
std::string filterExtension(const FileDialogRequest& request, std::size_t filter_index);

// The index of the type selected when the dialog opens: `selected_filter` when it names a type,
// otherwise 0.
std::size_t selectedFilterIndex(const FileDialogRequest& request);

// "fb2", ".fb2" and "*.fb2" -> "fb2"; "*" and "*.*" -> "*".
std::string bareExtension(const std::string& extension);

// True when the type lists every file ("*").
bool listsAllFiles(const FileFilter& filter);

// Windows COMDLG_FILTERSPEC pattern: "*.jpg;*.jpeg;*.png", "*.*" for all files.
std::string windowsFilterSpec(const FileFilter& filter);

// IFileDialog::SetFileTypeIndex counts from 1.
unsigned windowsFileTypeIndex(const FileDialogRequest& request);

// The extension a save dialog adds to a name typed without one: the selected type's first
// extension ("fb2"); "" for all files and for open dialogs.
std::string defaultExtension(const FileDialogRequest& request);

// GTK 3 matches glob patterns case-sensitively: every letter of the extension matches both
// cases, "fb2" -> "*.[fF][bB]2"; "*" -> "*".
std::string gtkPattern(const std::string& extension);
std::vector<std::string> gtkPatterns(const FileFilter& filter);

// macOS: the lower-case extensions of a type; empty for all files.
std::vector<std::string> macExtensions(const FileFilter& filter);

// Where a dialog opens and the file name it proposes: the folder and name of `default_path`, or
// `folder` and a name without a folder (or no name).
struct ProposedFile {
    std::string folder;
    std::string name;
};
ProposedFile proposedFile(const FileDialogRequest& request);

// The file name as the ZIP box turns it (FileDialogRequest::zip_rename): ticked, kAppend adds
// ".zip" and kReplace puts it in place of the plain type's extension ("book.txt" -> "book.zip");
// unticked, a ".zip" ending goes back - with kReplace to the plain type's extension. Endings
// compare without letter case; an empty name, kNone and every other name stay as typed.
std::string zipFollowName(const FileDialogRequest& request, const std::string& name, bool zip);

// The type (an index into `filters`) that goes with the box: the ZIP type when ticked, else the
// plain type - the one selected when the dialog opened, or the first when that is the ZIP type.
std::size_t zipFollowFilter(const FileDialogRequest& request, bool zip);

// Label of the Save As encoding choice in the shell's language, as the original's IDS_ENCODING.
std::string encodingLabel(const std::string& language);

// The index of the encoding selected when Save As opens: `selected_encoding` among `encodings`,
// otherwise 0.
std::size_t selectedEncodingIndex(const FileDialogRequest& request);

// Windows IFileDialogCustomize items of the encoding choice: 1100 + index, as the original.
inline constexpr unsigned kEncodingItemBase = 1100;
// The encoding of an item id; "" when the id names none.
std::string encodingOfItem(const FileDialogRequest& request, unsigned item_id);

// Feature 018 (DP-5): multi-select dropdown helpers (Windows item ids, live extension & filter
// switching for Save dialogs with format selects + ZIP checkbox).
inline constexpr unsigned kSelectGroupBase = 1200;
inline constexpr unsigned kSelectComboBase = 1300;
inline constexpr unsigned kSelectItemBase = 2000;
inline constexpr unsigned kSelectItemStride = 100;

std::size_t selectedSelectChoiceIndex(const FileDialogRequest::Select& select);
unsigned selectItemId(std::size_t select_index, std::size_t choice_index);
std::string selectValueOfItem(const FileDialogRequest::Select& select, std::size_t select_index,
                              unsigned item_id);
// Extension of the currently selected choice (if any select defines extensions), else "".
std::string activeSelectExtension(
    const FileDialogRequest& request,
    const std::vector<std::pair<std::string, std::string>>& current_values = {});
// Updates filename when a select choice carrying `new_ext` is chosen or ZIP is toggled.
std::string selectFollowName(const FileDialogRequest& request, const std::string& name,
                             const std::string& plain_ext, bool zip);
// Picks the filter index matching `plain_ext` (or `zip_filter` when `zip` is true).
std::size_t selectFollowFilter(const FileDialogRequest& request, const std::string& plain_ext,
                               bool zip);

// CEF's own dialog (the fallback) accepts only ".ext" filters - CEF 150 passes "Name|.ext"
// unchanged to Chromium, which drops it: the selected type's extensions; none for all files.
std::vector<std::string> cefAcceptFilters(const FileDialogRequest& request);

}  // namespace mfbe::shell
