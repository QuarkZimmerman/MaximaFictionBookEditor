// Internal: everything RPC handlers need, bundled (not part of the public API).
#pragma once

#include "batch/run_state.hpp"
#include "mobi/mobi_reader.hpp"
#include "mobi/mobi_writer.hpp"
#include "ocr_project/ocr_project_session.hpp"
#include "pdf/import/session.hpp"
#include "print/queued_print_service.hpp"
#include "server/ai_state.hpp"
#include "server/appimage_updater.hpp"

#include <mfbe/about_audio_player.hpp>
#include <mfbe/clipboard_provider.hpp>
#include <mfbe/copy_registry.hpp>
#include <mfbe/core_server.hpp>
#include <mfbe/dialog_provider.hpp>
#include <mfbe/document_session.hpp>
#include <mfbe/docx.hpp>
#include <mfbe/epub.hpp>
#include <mfbe/exclusions.hpp>
#include <mfbe/fbd_package.hpp>
#include <mfbe/file_watch.hpp>
#include <mfbe/genres.hpp>
#include <mfbe/hotkeys.hpp>
#include <mfbe/images.hpp>
#include <mfbe/keyboard_layout_provider.hpp>
#include <mfbe/maxima_lookup_service.hpp>
#include <mfbe/ocr_accuracy.hpp>
#include <mfbe/ocr_project_view_state.hpp>
#include <mfbe/ocr_templates.hpp>
#include <mfbe/platform.hpp>
#include <mfbe/positions.hpp>
#include <mfbe/print_service.hpp>
#include <mfbe/recent_files.hpp>
#include <mfbe/resource_tables.hpp>
#include <mfbe/resources.hpp>
#include <mfbe/rpc.hpp>
#include <mfbe/scripts.hpp>
#include <mfbe/settings.hpp>
#include <mfbe/spell.hpp>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>

namespace mfbe::server {

struct Services {
    CoreServerOptions options;
    platform::Dirs dirs;
    std::filesystem::path resources_dir;
    std::filesystem::path scripts_dir;
    bool test_hooks = false;
    // Feature 010 (test.holdStartup, test hooks only): the next connection's requests are
    // answered after this many milliseconds; taken by that connection.
    std::atomic<int> hold_next_connection_ms{0};
    // Feature 019 (test.setCpuCores, test hooks only): 0 = real hardware_concurrency().
    std::atomic<int> cpu_cores_override{0};
    // Feature 029 (test.setAppImageConfig, test hooks only): mock AppImage path/status override.
    mutable std::mutex appimage_mutex;
    AppImageOverrideConfig appimage_override;

    settings::SettingsStore settings;
    settings::RecentFiles recent;
    // The remembered positions record (feature 004 US8), beside recent.json.
    settings::Positions positions;
    settings::ExclusionList exclusions;
    settings::HotkeysStore hotkeys;
    resources::ResourceLayers layers;
    session::DocumentRegistry documents;
    // Feature 012 (epub.*): the EPUBs opened for an import and the EPUBs being written for an
    // export, by their tokens; each ends with epub.close, epub.write.commit or epub.write.abort.
    struct EpubState {
        std::mutex mutex;
        std::map<std::string, epub::Source> sources;
        std::map<std::string, std::unique_ptr<epub::Writer>> writers;
    } epub;

    // Feature 014 (pdf.export.*, contracts/rpc-api.md): the PDF exports under way, by token. Each
    // keeps its paged parts and printed parts in its own folder of the data folder, removed by
    // pdf.export.finish, pdf.export.abort, or after ten minutes without a call.
    struct PdfExport {
        std::filesystem::path target;
        std::string doc_id;
        std::string page_size;
        double width_in = 0;
        double height_in = 0;
        std::filesystem::path work;
        int parts = 1;
        std::chrono::steady_clock::time_point touched;
        // Feature 016 (D25): a ZIP archive with <stem>.pdf and <stem>.fbd instead of the PDF.
        bool zip = false;
        std::string stem;
    };
    struct PdfState {
        std::mutex mutex;
        std::map<std::string, PdfExport> exports;
        // Feature 014 (DP-4): installed fonts' data uploaded for pdf.fonts.addData, by upload id.
        std::map<std::string, std::string> font_uploads;
    } pdf;

    // Feature 016 (pdfImport.*): the PDF imports under way, by token; each ends with pdfImport.end.
    struct PdfImportState {
        std::mutex mutex;
        std::map<std::string, std::shared_ptr<pdf_import::Session>> sessions;
        bool cleaned = false;  // stale folders removed (DP-2)
    } pdf_import;

    // Feature 017 (txtImport.*, DP-10): the TXT imports under way, by token - the file read (beside
    // the archive's extracted entries in the session's folder) and its archive; each ends with
    // txtImport.end, which removes the folder.
    struct TxtImportSession {
        std::filesystem::path folder;
        std::filesystem::path file;
        std::optional<std::filesystem::path> archive;
    };
    struct TxtImportState {
        std::mutex mutex;
        std::map<std::string, TxtImportSession> sessions;
        bool cleaned = false;
    } txt_import;

    // Feature 018 (mobi.write.* and mobiImport.*): active MOBI/KF8 write and import sessions.
    struct MobiWriteSession {
        std::unique_ptr<mobi::MobiWriter> writer;
        std::string doc_id;
        std::filesystem::path work_dir;
    };
    struct MobiImportSession {
        std::mutex mutex;
        std::filesystem::path source_file;
        std::optional<std::filesystem::path> archive_path;
        std::optional<std::string> archive_entry;
        std::filesystem::path folder;
        std::optional<mobi::MobiReadResult> parsed;
    };
    struct MobiState {
        std::mutex mutex;
        std::map<std::string, std::shared_ptr<MobiWriteSession>> writers;
        std::map<std::string, std::shared_ptr<MobiImportSession>> imports;
        bool cleaned = false;
    } mobi;

    // Feature 023 (docx.write.* and docxImport.*): active DOCX export and import sessions.
    struct DocxWriteSession {
        std::mutex mutex;
        std::unique_ptr<docx::DocxPackageWriter> writer;
        std::string doc_id;
        std::filesystem::path work_dir;
    };
    struct DocxImportSession {
        std::mutex mutex;
        std::filesystem::path source_path;
        std::optional<std::filesystem::path> archive_path;
        std::optional<std::string> archive_entry;
        std::filesystem::path folder;
        docx::DocumentInputFormat input_format = docx::DocumentInputFormat::docx;
        std::optional<docx::DocxOpenedArchive> opened;
        // Virtual parts for core-parsed DOC/RTF imports (`__mfbe_ir.json` + `media/imageN.*`) so
        // binary picture bytes transfer directly into BinaryStore without crossing JSON-RPC.
        std::unordered_map<std::string, std::string> virtual_parts;
        std::vector<std::string> fbd_entries;
    };
    struct DocxState {
        std::mutex mutex;
        std::map<std::string, std::shared_ptr<DocxWriteSession>> writers;
        std::map<std::string, std::shared_ptr<DocxImportSession>> imports;
        bool cleaned = false;
    } docx;

    // Feature 019 (batch.*): per-run target locks and temporary extraction directories.
    batch::BatchState batch;
    // Feature 022 (package.*): active FBD ZIP package sessions and entry metadata.
    package::FbdPackageRegistry packages;
    // Feature 025 (ocrProject.*, ocrTemplates.*): Manual OCR editor sessions, templates library,
    // and external per-project view state (`ocr-project-views.json`).
    ocr_project::OcrProjectRegistry ocr_projects;
    ocr_project::OcrTemplatesStore ocr_templates;
    ocr_project::OcrAccuracyStore ocr_accuracy;
    ocr_project::OcrProjectViewStateStore ocr_project_views;

    rpc::Notifier& notifier;
    rpc::JobManager jobs;
    // The AI assistant (feature 005): the service list and the transport, both created on the
    // first ai.* call and never at start-up; the test hooks' overrides and request record.
    AiState ai;
    // Feature 021 (maximaLookup.*): Maxima Library Lookup Service v2 runtime state, encrypted
    // token cache, verified-test gate, cooldown, and lazy worker pool (zero network at startup).
    lookup::MaximaLookupService maxima_lookup;
    std::unique_ptr<platform::FileWatcher> watcher;  // doc.watch polling (created on demand)

    // Spell checking (US6): dictionaries through the layers, Hunspell instances, custom.dic.
    std::unique_ptr<spell::SpellService> spell;
    // Feature 008: the headless core's own copy registry (--copy-registry) and, for test.copies,
    // the shell requests made without a shell.
    std::unique_ptr<copies::CopyRegistry> own_copies;
    copies::CopyRegistry* copies() const {
        return options.copy_registry != nullptr ? options.copy_registry : own_copies.get();
    }
    std::vector<std::vector<std::string>> new_copy_requests;
    std::vector<std::pair<int, std::string>> activation_requests;
    std::vector<std::string> open_request_acks;
    // Scaled image previews (US7), shared by every document (keyed by docId + binary id).
    images::PreviewCache previews;
    // Best-effort OS built-in player for Help > About audio; stopped on close or shutdown.
    platform::AboutAudioPlayer about_audio;

    std::chrono::steady_clock::time_point started_at = std::chrono::steady_clock::now();
    int port = 0;
    std::string token;

    // Runs `fn` on the transport (loop) thread; returns false when the server is gone.
    std::function<bool(std::function<void()>)> post;
    // Requests an orderly shutdown (app.quit).
    std::function<void()> request_quit;
    // The shell's relaunch (app.restart, feature 003 US3): CoreServerOptions::on_restart; unset
    // without a shell (1070 app.restartUnavailable).
    std::function<RestartOutcome(const std::optional<std::string>& reopen)> request_restart;

    // Dialog provider (set from any thread).
    std::shared_ptr<DialogProvider> dialog_provider() const;
    void set_dialog_provider(std::shared_ptr<DialogProvider> provider);
    std::shared_ptr<QueuedDialogProvider> queued_dialogs;  // only with test hooks
    // Clipboard provider (shell-delegated image paste; null in headless mode).
    std::shared_ptr<ClipboardProvider> clipboard_provider() const;
    void set_clipboard_provider(std::shared_ptr<ClipboardProvider> provider);
    std::shared_ptr<QueuedClipboardProvider> queued_clipboard;  // only with test hooks
    // Keyboard layout provider (feature 004 US11; shell-delegated switch at a document open;
    // null in headless mode without test hooks -> the "noShell" / "unsupported" results).
    std::shared_ptr<KeyboardLayoutProvider> keyboard_layouts() const;
    void set_keyboard_layout_provider(std::shared_ptr<KeyboardLayoutProvider> provider);
    std::shared_ptr<RecordingKeyboardLayoutProvider> recording_layouts;  // only with test hooks
    // Print service (feature 014, contracts/print-service.md): the shell's hidden browser, or the
    // journeys' seam under test hooks; null in a headless core without test hooks, whose PDF
    // export then fails with "printing needs the editor's window".
    std::shared_ptr<PrintService> print_service() const;
    void set_print_service(std::shared_ptr<PrintService> service);
    std::shared_ptr<QueuedPrintService> queued_print;  // only with test hooks

    Services(CoreServerOptions opts, platform::Dirs dirs_, std::filesystem::path resources,
             std::filesystem::path scripts, rpc::Notifier& notifier_);
    ~Services();

    // Recomputes the resource layer roots from the current settings/dirs.
    void refresh_layers();
    // Rebuilds the effective genre catalogue (schema + bundled + user layers) and installs it
    // as the validator's genre check. Thread-safe.
    void refresh_genres();
    std::shared_ptr<const genres::GenreCatalog> genre_catalog() const;
    // Rebuilds the script package catalogue from the layers (US12). Thread-safe.
    void refresh_scripts();
    std::shared_ptr<const scripts::Catalog> script_catalog() const;  // null until refreshed
    // Bundled lookup tables (loaded on first use).
    const resources::LanguageTable& languages();
    const std::vector<resources::SymbolEntry>& symbols();
    // Image conversion policy from the current settings (other.pasteImageFormat/jpegQuality).
    images::ConversionPolicy conversion_policy() const;
    std::int64_t uptime_ms() const;

private:
    mutable std::mutex dialog_mutex_;
    std::shared_ptr<DialogProvider> dialogs_;
    std::shared_ptr<ClipboardProvider> clipboard_;
    std::shared_ptr<KeyboardLayoutProvider> keyboard_layouts_;
    std::shared_ptr<PrintService> print_;
    mutable std::mutex genres_mutex_;
    std::shared_ptr<const genres::GenreCatalog> genres_;
    mutable std::mutex scripts_mutex_;
    std::shared_ptr<const scripts::Catalog> scripts_;
    std::optional<resources::LanguageTable> languages_;
    std::optional<std::vector<resources::SymbolEntry>> symbols_;
};

void register_app_handlers(rpc::RpcRouter& router, Services& services);
void register_epub_handlers(rpc::RpcRouter& router, Services& services);
// Feature 014: pdf.export.* (pdf_handlers.cpp).
void register_pdf_handlers(rpc::RpcRouter& router, Services& services);
void register_pdf_import_handlers(rpc::RpcRouter& router, Services& services);
void register_txt_handlers(rpc::RpcRouter& router, Services& services);
// Feature 018: mobi.write.* and mobiImport.* (mobi_handlers.cpp).
void register_mobi_handlers(rpc::RpcRouter& router, Services& services);
// Feature 023: docx.write.* and docxImport.* (docx_handlers.cpp).
void register_docx_handlers(rpc::RpcRouter& router, Services& services);
// Feature 019: batch.* (batch_handlers.cpp).
void register_batch_handlers(rpc::RpcRouter& router, Services& services);
// Feature 017 (D13): the FBD of the book `doc_id`, the description of `params["document"]`, written
// at `path` as doc.exportDescription writes it (forced); defined with the doc handlers.
void write_description_file(Services& services, const std::string& doc_id,
                            const nlohmann::json& params, const std::string& path);
void register_log_handlers(rpc::RpcRouter& router, Services& services);
void register_settings_handlers(rpc::RpcRouter& router, Services& services);
void register_dialog_handlers(rpc::RpcRouter& router, Services& services);
void register_doc_handlers(rpc::RpcRouter& router, Services& services);
// Feature 011 (US5, US6): export.markdown.
void register_export_handlers(rpc::RpcRouter& router, Services& services);
// Feature 011 (US8): styles.check.
void register_styles_handlers(rpc::RpcRouter& router, Services& services);
// doc.fragmentToXml / doc.fragmentFromXml (feature 005); called by register_doc_handlers.
void register_fragment_handlers(rpc::RpcRouter& router, Services& services);
void register_binary_handlers(rpc::RpcRouter& router, Services& services);
void register_resources_handlers(rpc::RpcRouter& router, Services& services);
// Feature 020: ocr.report (ocr_handlers.cpp).
void register_ocr_handlers(rpc::RpcRouter& router, Services& services);
// Feature 025: ocrProject.* and ocrTemplates.* (ocr_project_handlers.cpp).
void register_ocr_project_handlers(rpc::RpcRouter& router, Services& services);
pdf_import::ReaderOcrOptions build_ocr_reader_options(Services& services);
// Feature 022: package.* (package_handlers.cpp).
void register_package_handlers(rpc::RpcRouter& router, Services& services);
void register_spell_handlers(rpc::RpcRouter& router, Services& services);
void register_words_handlers(rpc::RpcRouter& router, Services& services);
void register_scripts_handlers(rpc::RpcRouter& router, Services& services);
// files.saveText / files.saveBinaries (feature 007): the script API's mfbe.files.
void register_files_handlers(rpc::RpcRouter& router, Services& services);
void register_system_handlers(rpc::RpcRouter& router, Services& services);
// schema.text (feature 005).
void register_schema_handlers(rpc::RpcRouter& router, Services& services);
// ai.services / ai.reloadServices / ai.createUserServices and the ai.complete / ai.models /
// ai.test jobs (feature 005, rpc-api §3.12).
void register_ai_handlers(rpc::RpcRouter& router, Services& services);
// Feature 021: maximaLookup.{status,revealToken,test,saveConfig,search,exists}.
void register_maxima_lookup_handlers(rpc::RpcRouter& router, Services& services);
// Lazily creates the external-change watcher (emits doc.changedOnDisk through the notifier).
platform::FileWatcher& file_watcher(Services& services);
// Opens a folder through the shell (dialog provider) or the OS opener; 1050 without a shell.
nlohmann::json open_folder_with_shell(Services& services, const std::filesystem::path& path);
#ifdef MFBE_TEST_HOOKS
void register_test_handlers(rpc::RpcRouter& router, Services& services);
#endif

}  // namespace mfbe::server
