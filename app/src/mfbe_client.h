// CefClient of the shell: browser life span (quit when the last window closes; the main
// window's close is first offered to the UI - close_handshake.h - so the cancel-script and
// save prompts run before the window goes), window title (mirrors document.title, e.g.
// "book.fb2* - Maxima Fiction Book Editor" with the modified marker set by the UI), inline
// load-error page, navigation policy (stay on the loopback origin, external links go to the OS
// browser), OS drag-and-drop of documents onto the window (opened through app.openPaths;
// images and other files reach the page as HTML5 drops), the right-click menu (a text box's
// edit menu, nothing elsewhere: context_menu.h), permission requests (the clipboard for the
// editor's page, nothing else: permission_policy.h), and (feature 007, engine_commands.h) the
// gate every Chrome command passes - keys, mouse buttons and menus alike - and the navigation
// guard that keeps the editor's page loaded once; the developer tools follow the gate.
#pragma once

#include "close_handshake.h"
#include "engine_commands.h"
#include "include/cef_client.h"
#include "include/cef_command_handler.h"

#include <chrono>
#include <functional>
#include <list>
#include <memory>
#include <string>
#include <vector>

namespace mfbe::shell {

class CoreHost;
class NativeDialogs;

class MfbeClient : public CefClient,
                   public CefCommandHandler,
                   public CefContextMenuHandler,
                   public CefDisplayHandler,
                   public CefDragHandler,
                   public CefLifeSpanHandler,
                   public CefLoadHandler,
                   public CefPermissionHandler,
                   public CefRequestHandler {
public:
    struct Config {
        std::string app_origin;  // "http://127.0.0.1:<port>" - the only navigable origin
        // A developer run (MFBE_SHELL_DEVTOOLS builds, --remote-debugging-port): the developer
        // tools' commands pass the engine command gate (contracts/shell.md §5 of feature 007).
        bool devtools_enabled = false;
        // Receives the absolute paths of .fb2/.fbd/.xml files dragged onto the window.
        std::function<void(const std::vector<std::string>&)> open_paths;
        // Close handshake (feature 003 FR-013): asks the UI to close through the core
        // (app.closeRequested); the callback tells whether a UI client received the request
        // and may run on any thread. Unset = no core: the window closes at once.
        std::function<void(std::function<void(bool delivered)>)> request_close;
        // Whether a UI client is connected to the core (callback on any thread); asked when
        // the UI did not answer the close request in time.
        std::function<void(std::function<void(bool connected)>)> query_ui_connected;
    };

    MfbeClient(Config config, std::shared_ptr<NativeDialogs> dialogs);
    ~MfbeClient() override;

    MfbeClient(const MfbeClient&) = delete;
    MfbeClient& operator=(const MfbeClient&) = delete;

    // The single client instance (nullptr before creation / after destruction).
    static MfbeClient* GetInstance();

    // CefClient methods:
    CefRefPtr<CefCommandHandler> GetCommandHandler() override { return this; }
    CefRefPtr<CefContextMenuHandler> GetContextMenuHandler() override { return this; }
    CefRefPtr<CefDisplayHandler> GetDisplayHandler() override { return this; }
    CefRefPtr<CefDragHandler> GetDragHandler() override { return this; }
    CefRefPtr<CefLifeSpanHandler> GetLifeSpanHandler() override { return this; }
    CefRefPtr<CefLoadHandler> GetLoadHandler() override { return this; }
    CefRefPtr<CefPermissionHandler> GetPermissionHandler() override { return this; }
    CefRefPtr<CefRequestHandler> GetRequestHandler() override { return this; }

    // CefCommandHandler methods: the engine command gate (engine_commands.h) - true blocks.
    bool OnChromeCommand(CefRefPtr<CefBrowser> browser, int command_id,
                         cef_window_open_disposition_t disposition) override;

    // CefContextMenuHandler methods:
    void OnBeforeContextMenu(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                             CefRefPtr<CefContextMenuParams> params,
                             CefRefPtr<CefMenuModel> model) override;
    bool OnContextMenuCommand(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                              CefRefPtr<CefContextMenuParams> params, int command_id,
                              EventFlags event_flags) override;

    // CefDisplayHandler methods:
    void OnTitleChange(CefRefPtr<CefBrowser> browser, const CefString& title) override;

    // CefDragHandler methods:
    bool OnDragEnter(CefRefPtr<CefBrowser> browser, CefRefPtr<CefDragData> dragData,
                     DragOperationsMask mask) override;

    // CefLifeSpanHandler methods:
    bool OnBeforePopup(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, int popup_id,
                       const CefString& target_url, const CefString& target_frame_name,
                       cef_window_open_disposition_t target_disposition, bool user_gesture,
                       const CefPopupFeatures& popup_features, CefWindowInfo& window_info,
                       CefRefPtr<CefClient>& client, CefBrowserSettings& settings,
                       CefRefPtr<CefDictionaryValue>& extra_info,
                       bool* no_javascript_access) override;
    void OnAfterCreated(CefRefPtr<CefBrowser> browser) override;
    bool DoClose(CefRefPtr<CefBrowser> browser) override;
    void OnBeforeClose(CefRefPtr<CefBrowser> browser) override;

    // CefLoadHandler methods:
    void OnLoadStart(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                     TransitionType transition_type) override;
    void OnLoadError(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame, ErrorCode error_code,
                     const CefString& error_text, const CefString& failed_url) override;

    // CefPermissionHandler methods:
    bool OnShowPermissionPrompt(CefRefPtr<CefBrowser> browser, uint64_t prompt_id,
                                const CefString& requesting_origin, uint32_t requested_permissions,
                                CefRefPtr<CefPermissionPromptCallback> callback) override;

    // CefRequestHandler methods:
    bool OnBeforeBrowse(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                        CefRefPtr<CefRequest> request, bool user_gesture,
                        bool is_redirect) override;
    bool OnOpenURLFromTab(CefRefPtr<CefBrowser> browser, CefRefPtr<CefFrame> frame,
                          const CefString& target_url,
                          cef_window_open_disposition_t target_disposition,
                          bool user_gesture) override;

    // Brings the main window to the front (any thread).
    void ShowMainWindow();

    // A close of the main window the user can still cancel - the title-bar button, Alt+F4 and
    // the system shutdown reach MainWindowDelegate::CanClose, Cmd+Q the macOS application
    // delegate - is offered to the UI through the close handshake (close_handshake.h). Returns
    // true when the close may proceed now (no core to ask, or the UI already agreed with
    // app.quit); false when the UI has been asked - its quit flow ends in app.quit, which stops
    // the core and closes the window through CloseAllBrowsers(true). CEF UI thread.
    bool OfferCloseToUi();

    // Requests that all existing browser windows close (any thread). A forced close skips the
    // UI's quit flow (the core already stopped on app.quit, or the OS is quitting the app).
    void CloseAllBrowsers(bool force_close);

    bool IsClosing() const { return is_closing_; }

    // True when `url` may be loaded in the shell window (loopback origin, about:/data:,
    // DevTools) - the navigation guard's rule before the editor's page has loaded.
    bool IsAllowedUrl(const std::string& url) const;

private:
    void OpenExternal(const std::string& url);
    // Chrome-style CEF does not invoke CefDragHandler::OnDragEnter (upstream CEF #3970);
    // dropped files arrive as local `file://` URLs in OnOpenURLFromTab / OnBeforeBrowse.
    bool HandleLocalFileDropUrl(const std::string& url);
    void OpenDroppedDocumentPaths(const std::vector<std::string>& paths);

    // Close handshake of the main window (CEF UI thread). AskUiToClose() emits
    // app.closeRequested through the core and arms the answer timeout; the callbacks carry the
    // handshake ticket so that late answers of an earlier request are ignored.
    void AskUiToClose(unsigned ticket);
    void OnCloseRequestDelivered(unsigned ticket, bool delivered);
    void OnCloseAnswerTimeout(unsigned ticket);
    void OnCloseUiQueried(unsigned ticket, bool connected);
    void ForceCloseMainBrowser();

    const Config config_;
    std::shared_ptr<NativeDialogs> dialogs_;
    // The engine command gate's id map (built once from the running engine) and the
    // navigation guard (feature 007); CEF UI thread.
    const EngineCommandNames command_names_;
    NavigationGuard navigation_guard_;

    // Existing browsers (main window + DevTools); only accessed on the CEF UI thread.
    std::list<CefRefPtr<CefBrowser>> browser_list_;
    bool is_closing_ = false;
    CloseHandshake close_handshake_;

    // Short deduplication state guarding against double delivery if both OnDragEnter and
    // OnOpenURLFromTab/OnBeforeBrowse fire for the same file drop.
    std::string last_dropped_path_;
    std::chrono::steady_clock::time_point last_drop_time_{};

    IMPLEMENT_REFCOUNTING(MfbeClient);
};

}  // namespace mfbe::shell
