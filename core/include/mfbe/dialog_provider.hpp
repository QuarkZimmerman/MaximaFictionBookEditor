// Native dialog provider interface (T025) - contracts/rpc-api.md §3.9.
//
// The shell (CEF) implements DialogProvider with native dialogs; headless/test runs attach the
// QueuedDialogProvider fed by `test.enqueueDialog`. All calls are asynchronous: the provider
// invokes the callback exactly once, from any thread; the core marshals the result back to
// its transport thread. Without a provider every dialog.* RPC fails with 1050
// `dialog.unavailable`.
//
// JSON shapes (as on the wire; feature 002 adds selectedFilter, folder, the Open defaultPath,
// selectedEncoding and encodingLabel):
//   openFile   {title, filters: [{name, extensions: ["fb2","fbd"]}], multiple?, selectedFilter?,
//               folder?, defaultPath?} -> {paths: []}
//   saveFile   {title, filters, defaultPath?, encodingChoices?: [], selectedEncoding?,
//               encodingLabel?, selectedFilter?} -> {path?, encoding?}
//   pickFolder {title} -> {path?}
//   message    {text, caption, buttons: ["OK","Cancel"]} -> {button}
//   latest release (app.latestRelease) -> {tag, version, url} | 1060 {reason}
//
// The document dialogs - Open and Save As, the dialogs that offer FictionBook files - share one
// remembered folder, the user's documents folder until one is kept: Windows keeps it through the
// shell's client GUID, Linux and macOS in the setting session.lastFileDialogFolder, which the
// dialog.* handlers apply as the folder of every file dialog that names none
// (`SaveFileRequest::folder` is set by the core only, never read from the wire).
#pragma once

#include <nlohmann/json.hpp>

#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace mfbe {

struct FileFilter {
    std::string name;                     // e.g. "FictionBook files"
    std::vector<std::string> extensions;  // without dot, e.g. {"fb2", "fbd"}
};

struct DialogCheck {
    std::string id;
    std::string label;
    bool checked = false;
};

struct OpenFileRequest {
    std::string title;
    std::vector<FileFilter> filters;
    bool multiple = false;
    int selectedFilter = 0;                  // index of the type selected when the dialog opens
    std::optional<std::string> folder;       // where the dialog opens (UTF-8); default: last used
    std::optional<std::string> defaultPath;  // the file proposed: its folder, its name filled in
    bool documentDialog = false;             // `role: "document"`: Open (feature 011, D32)
    // Feature 020: optional checkboxes inside the Open dialog (e.g. PDF import "Use OCR").
    using Check = DialogCheck;
    std::vector<Check> checks;
};
struct OpenFileResult {
    std::vector<std::string> paths;  // empty = cancelled
    // Feature 020: checkbox states by id; nullopt when the dialog could not show them.
    std::optional<std::vector<std::pair<std::string, bool>>> checks;
};

struct SaveFileRequest {
    std::string title;
    std::vector<FileFilter> filters;
    std::optional<std::string> defaultPath;
    std::vector<std::string> encodingChoices;     // the "Encoding:" extra control
    std::optional<std::string> selectedEncoding;  // the choice selected (default: the first)
    std::optional<std::string> encodingLabel;     // its label (default: the shell's own text)
    int selectedFilter = 0;                       // index of the type selected when it opens
    std::optional<std::string> folder;            // where it opens when defaultPath names no folder
    bool documentDialog = false;                  // `role: "document"`: Save As (feature 011, D32)
    // Feature 009 (DP-8): the "save as ZIP archive" checkbox beside the encoding choice - its
    // label (none = no checkbox) and whether it starts ticked.
    std::optional<std::string> zipLabel;
    bool zipChecked = false;
    // While the dialog is open the file name follows the box (the requester after his smoke test of
    // 0.0.12-rc.4): "append" adds or drops ".zip" (book.fb2.zip), "replace" puts it in place of the
    // first type's extension (book.zip); none: the box names no archive (the Markdown export's
    // "Include pictures"). `zipFilter`: the ZIP archive type in `filters`, which follows the box
    // and ticks it when chosen (-1: none).
    std::optional<std::string> zipRename;
    int zipFilter = -1;
    // Feature 017 (DP-5): further boxes (the TXT export's "Byte-order mark"), each with its id,
    // label and starting state.
    using Check = DialogCheck;
    std::vector<Check> checks;
    // Feature 018 (DP-5, contracts/rpc-api.md §4): multi-select dropdowns inside the Save dialog.
    struct SelectChoice {
        std::string value;
        std::string label;
        std::optional<std::string> extension;
    };
    struct Select {
        std::string id;
        std::string label;
        std::vector<SelectChoice> choices;
        std::string selected;
    };
    std::vector<Select> selects;
};
struct SaveFileResult {
    std::optional<std::string> path;  // nullopt = cancelled
    std::optional<std::string> encoding;
    std::optional<bool> zip;  // feature 009: nullopt when the dialog could not carry the box
    // Feature 024: 0-based index of the active filter when confirmed; nullopt when unavailable.
    std::optional<int> selectedFilter;
    // Feature 017 (DP-5): the boxes' final states by id; nullopt when the dialog could not show
    // them.
    std::optional<std::vector<std::pair<std::string, bool>>> checks;
    // Feature 018 (DP-5): the selects' final values by id; nullopt when the dialog could not show
    // them (prompting the UI fallback modal).
    std::optional<std::vector<std::pair<std::string, std::string>>> selects;
};

struct PickFolderRequest {
    std::string title;
    std::optional<std::string> folder;  // feature 019: optional initial folder hint (UTF-8)
};
struct PickFolderResult {
    std::optional<std::string> path;
};

struct MessageRequest {
    std::string text;
    std::string caption;
    std::vector<std::string> buttons;
};
struct MessageResult {
    std::string button;
};

// Feature 029 (data-model.md §4.2): matching-architecture Linux AppImage asset on a release.
struct ReleaseAppImageAsset {
    std::string name;
    std::string url;
    std::uint64_t size = 0;
    std::string arch;
};

// The latest published release of the editor (app.latestRelease, feature 002 decision D15).
struct ReleaseInfo {
    std::string tag;      // e.g. "v0.0.2"
    std::string version;  // the tag without a leading "v"
    std::string url;      // the release's page, .../releases/tag/<tag>
    // Feature 029: matching-architecture .AppImage asset & SHA256SUMS URL, parsed from the same
    // single GitHub release response (omitted when absent or when no asset matches CPU arch).
    std::optional<ReleaseAppImageAsset> appimage_asset;
    std::optional<std::string> sha256_sums_url;
};
struct ReleaseResult {
    std::optional<ReleaseInfo> release;  // set on success
    std::string error;                   // otherwise "offline" | "timeout" | "http" | "format"
};

// True when one of the types offers FictionBook files (.fb2 or .fbd, any letter case, with or
// without a leading "." or "*."): the dialog is Open or Save As of a document.
bool offers_fictionbook_files(const std::vector<FileFilter>& filters);

nlohmann::json to_json(const FileFilter& f);
nlohmann::json to_json(const OpenFileRequest& r);
nlohmann::json to_json(const OpenFileResult& r);
nlohmann::json to_json(const SaveFileRequest& r);
nlohmann::json to_json(const SaveFileResult& r);
nlohmann::json to_json(const PickFolderRequest& r);
nlohmann::json to_json(const PickFolderResult& r);
nlohmann::json to_json(const MessageRequest& r);
nlohmann::json to_json(const MessageResult& r);
nlohmann::json to_json(const ReleaseResult& r);  // {tag, version, url} or {error: {reason}}

// Reads the release service's answer to the latest-release request (the GitHub REST "latest
// release" object): the release, or the error "http" (a status other than 200) or "format"
// (not JSON, no tag, a draft or a pre-release).
ReleaseResult release_from_github(int http_status, std::string_view body);
ReleaseResult release_from_github(int http_status, std::string_view body,
                                  std::string_view target_arch);

// Tolerant parsers (missing fields -> defaults); throw std::invalid_argument on wrong types.
// The request parsers set documentDialog from `role: "document"` (feature 011, D32: Open and Save
// As only; every export and import dialog keeps no folder, whatever its filters offer).
OpenFileRequest open_file_request_from_json(const nlohmann::json& j);
OpenFileResult open_file_result_from_json(const nlohmann::json& j);
SaveFileRequest save_file_request_from_json(const nlohmann::json& j);
SaveFileResult save_file_result_from_json(const nlohmann::json& j);
PickFolderRequest pick_folder_request_from_json(const nlohmann::json& j);
PickFolderResult pick_folder_result_from_json(const nlohmann::json& j);
MessageRequest message_request_from_json(const nlohmann::json& j);
MessageResult message_result_from_json(const nlohmann::json& j);
// {result: {tag, version?, url?}} | {error: {reason}} (test.enqueueRelease); version defaults to
// the tag without "v", url to the project's release page of the tag.
ReleaseResult release_result_from_json(const nlohmann::json& j);

// Thrown synchronously by a provider that cannot show the dialog right now (no window, no
// queued test answer); the RPC fails with 1050 `dialog.unavailable` {reason}.
struct DialogUnavailable : std::runtime_error {
    using std::runtime_error::runtime_error;
};

class DialogProvider {
public:
    virtual ~DialogProvider() = default;

    template <typename R>
    using Callback = std::function<void(R)>;

    virtual void open_file(const OpenFileRequest& request, Callback<OpenFileResult> done) = 0;
    virtual void save_file(const SaveFileRequest& request, Callback<SaveFileResult> done) = 0;
    virtual void pick_folder(const PickFolderRequest& request, Callback<PickFolderResult> done) = 0;
    virtual void message(const MessageRequest& request, Callback<MessageResult> done) = 0;

    // Shell-delegated "open this folder in the file manager" (app.openFolder/openLogFolder).
    // Return false to let the core fall back to the OS default opener (xdg-open/explorer/open).
    virtual bool open_path(const std::string& /*path*/) { return false; }

    // "Open this http(s) address in the system browser" (app.openUrl): the AI assistant's terms
    // and privacy links, About's links (feature 007). Return false to let the core use the OS
    // default opener; the test provider records the address instead (test.openedUrls).
    virtual bool open_url(const std::string& /*url*/) { return false; }

    // System beep (app.beep): Windows MessageBeep(MB_ICONASTERISK), macOS NSBeep, the display
    // beep on Linux. Default: silent.
    virtual void beep() {}

    // The latest published release (app.latestRelease): the shell asks the release service and
    // invokes `done` once. Default: unavailable.
    virtual void latest_release(Callback<ReleaseResult> /*done*/) {
        throw DialogUnavailable("no shell to ask for the latest release");
    }
};

// Answers dialogs from a FIFO queue of pre-recorded results (`test.enqueueDialog`).
// Thread-safe; callbacks are invoked synchronously inside the call. A call whose queue head
// is missing or belongs to another method throws DialogUnavailable (and records the miss)
// so tests see 1050 instead of a silent "cancelled".
class QueuedDialogProvider : public DialogProvider {
public:
    struct Queued {
        std::string method;     // "dialog.openFile" | "dialog.saveFile" | "dialog.pickFolder" |
                                // "dialog.message"
        nlohmann::json result;  // the result object to return
    };

    // Returns the queue length after enqueueing.
    std::size_t enqueue(const std::string& method, nlohmann::json result);
    std::size_t pending() const;
    void clear();
    // Dialog calls that found no queued answer (method names), for diagnostics.
    std::vector<std::string> missed() const;
    // Paths passed to open_path (recorded, nothing is opened).
    std::vector<std::string> opened_paths() const;
    // Addresses passed to open_url, in order (recorded, nothing is opened; test.openedUrls).
    std::vector<std::string> opened_urls() const;
    // Every file dialog request received, answered or not (test.dialogRequests): the request
    // JSON plus "method" ("dialog.openFile" | "dialog.saveFile" | "dialog.pickFolder") and
    // "mode" ("open" | "openMultiple" | "save" | "folder").
    std::vector<nlohmann::json> dialog_requests() const;
    // Beeps requested since start (test.beeps).
    std::size_t beeps() const;
    // Pre-answers the next latest_release (test.enqueueRelease); returns the queue length.
    std::size_t enqueue_release(ReleaseResult result);
    // Every shell-delegated network request received since start, answered or not
    // (test.requests): {method: "app.latestRelease", at: ISO 8601 UTC time of the call}.
    std::vector<nlohmann::json> network_requests() const;
    // Records an app.restart call (feature 003): `reopen` as given, `argv` what the caller
    // passes (empty in headless mode, which answers 1070 after recording).
    void record_restart(std::optional<std::string> reopen, std::vector<std::string> argv);
    // The recorded app.restart calls (test.restartRequests): {reopen?, argv: []}.
    std::vector<nlohmann::json> restart_requests() const;

    void open_file(const OpenFileRequest& request, Callback<OpenFileResult> done) override;
    void save_file(const SaveFileRequest& request, Callback<SaveFileResult> done) override;
    void pick_folder(const PickFolderRequest& request, Callback<PickFolderResult> done) override;
    void message(const MessageRequest& request, Callback<MessageResult> done) override;
    bool open_path(const std::string& path) override;
    bool open_url(const std::string& url) override;
    void beep() override;
    void latest_release(Callback<ReleaseResult> done) override;

private:
    std::optional<nlohmann::json> take(const std::string& method);
    void record(nlohmann::json request, const char* method, const char* mode);
    mutable std::mutex mutex_;
    std::deque<Queued> queue_;
    std::vector<std::string> missed_;
    std::vector<std::string> opened_paths_;
    std::vector<std::string> opened_urls_;
    std::vector<nlohmann::json> requests_;
    std::size_t beeps_ = 0;
    std::deque<ReleaseResult> releases_;
    std::vector<nlohmann::json> network_requests_;
    std::vector<nlohmann::json> restart_requests_;
};

}  // namespace mfbe
