// doc.* handlers (T045) - contracts/rpc-api.md §3.2.
//
//   doc.new() -> Document + {filledIn, templateIssue?}   from the effective template
//   doc.open({path}) -> {document, warnings} | {jobId}   (job above kJobThresholdBytes)
//   doc.openSource({path}) -> {docId, text, encoding, error?, warnings}
//   doc.close({docId}) -> {}
//   doc.toXml({docId, document, elideBinaries?, positions?}) -> {text, serial?}   (feature 004
//       US7: `positions` records the position map of the text under `serial`; the received
//       document becomes the session snapshot - requester decision 2026-10-20)
//   doc.fromXml({docId, text, positions?}) -> {document, warnings, remap?, serial?}   (error 1001
//       when malformed, the map left as it was; a success without `positions` drops the map)
//   doc.mapPositions({docId, serial, toSource?: ModelPoint[], toModel?: number[]})
//       -> {toSource: (number | null)[], toModel: (ModelPoint | null)[], durationMs}   (feature
//       004 US7; 1005 doc.positionsStale {docId, serial} when `serial` is not the current map)
//   doc.save({docId, document? | text?, path?, encoding?, force?})
//       -> {path, encoding, converted: [BinaryMeta + {from, to}], validation}
//          | {needsConfirmation: true, validation} | {jobId}
//       Model saves convert every non-JPEG/PNG image binary in place before writing (FR-110,
//       same ids); Source-only text saves are written verbatim.
//   Every document loaded into the model (doc.new, doc.open, doc.fromXml) gets the details the
//   original filled in on load (feature 002 FR-005); its JSON lists them in `filledIn`.
//   doc.formatDate({value}) -> {text}   the regional long date of a YYYY-MM-DD value (feature
//       003 FR-050, the Today button); invalidParams unless a calendar date
//   doc.validate({docId, document?, text?}) -> ValidationReport | {jobId}   (feature 006: the
//       warning table.irregular per irregular table - in the document form at the line of its
//       `<table` in the writer's text, in the text form at its line and UTF-16 column in the
//       given text; doc.save {text} validates the XML only and gives none)
//   doc.recent() -> RecentFile[] (+ exists; no caret since feature 004), doc.clearRecent() -> {}
//       (recent.json only - the positions record is independent of the menu list, D4)
//   doc.position({docId, position?}) -> {position?}   (feature 004 US8, FR-100/FR-101): the
//       remembered Body position {path, offset} of the session's file - the grammar checked,
//       kept in the session and, with a file and `other.restorePosition` on, recorded in
//       positions.json (the core gates); {} when nothing is remembered or the setting is off
//   doc.caret({docId, caret?}) -> {caret?}   deprecated alias of doc.position in the 1.x caret
//       shape, converted through the session snapshot (node_path / node_id_at_path)
//   doc.watch({docId, enabled}) -> {}   (notification doc.changedOnDisk {docId, path, mtime})
//   doc.readDescription({docId, path}) -> {importId, description, documentDetails, binaries,
//       warnings} | {jobId}   (feature 004 US4, FR-031/FR-032): the file read as doc.open reads
//       it, keeping only its description (as read; node ids from `docId`'s allocator), the
//       document-info after the 002 FR-005 fill-in and the binaries the description's
//       importable entries refer to, held by a hidden session `importId` (GET /binary,
//       binary.copy, doc.close) - no Recent Files, no caret, no watch.
//   doc.exportDescription({docId, document, path, force?}) -> {path, validation, converted}
//       | {needsConfirmation: true, validation} | {jobId}   (feature 004 US5, FR-040 to
//       FR-042): the live description with the binaries it refers to and one empty section,
//       written as UTF-8 to another file, atomically; validated and confirmed as Save; 1006
//       when `path` is the open document's own file; the session is not touched.
//   doc.fragmentToXml({docId, nodes} | {docId, document?, nodeIds}) -> {xml}   (feature 005,
//       the AI assistant): the given nodes as the writer writes them inside a book, re-based
//       to column 0 (fb2::write_fragment); `nodeIds` resolved in `document` or the session
//       snapshot (1003 for a Source-only session), written in document order, a nested id
//       once inside its ancestor. No side effects: snapshot, map and allocator untouched.
//   doc.fragmentFromXml({docId, xml, parent: {nodeId} | {element}}) -> {nodes, inline,
//       warnings}   (feature 005): the fragment parsed as the children of `parent` by the
//       hardened reader (fb2::read_fragment) - 1001 with positions in `xml`, 1201
//       ai.fragmentNotAllowed {element, parent} for an element the schema does not admit
//       there -, the nodes without nodeId (the UI assigns its own). No side effects.
//
// Jobs run on worker threads; everything that touches the session registry is posted back
// to the loop thread (Services::post), so the registry stays single-threaded.
#include "server/services.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/document_details.hpp>
#include <mfbe/docx.hpp>
#include <mfbe/encodings.hpp>
#include <mfbe/epub.hpp>
#include <mfbe/fb2_reader.hpp>
#include <mfbe/fb2_writer.hpp>
#include <mfbe/fbd_package.hpp>
#include <mfbe/images.hpp>
#include <mfbe/json_codec.hpp>
#include <mfbe/log.hpp>
#include <mfbe/mobi.hpp>
#include <mfbe/node_ids.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/platform.hpp>
#include <mfbe/templates.hpp>
#include <mfbe/text_encoding.hpp>
#include <mfbe/unicode.hpp>
#include <mfbe/validator.hpp>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <system_error>

namespace mfbe::server {
namespace {

using nlohmann::json;
namespace fs = std::filesystem;

// Files at least this big are opened/saved/validated as jobs with progress notifications.
constexpr std::uintmax_t kJobThresholdBytes = 2 * 1024 * 1024;

/* ----------------------------------------------------------------------------------------- */
/* Errors and small helpers                                                                   */
/* ----------------------------------------------------------------------------------------- */

rpc::RpcError not_fictionbook(const std::string& path, const std::string& reason) {
    return rpc::RpcError(rpc::codes::kDocNotFictionBook, "",
                         json{{"path", path}, {"reason", reason}});
}

rpc::RpcError parse_error(const fb2::ParseError& e) {
    return rpc::RpcError(rpc::codes::kDocParseError, "",
                         json{{"line", e.line}, {"column", e.column}, {"message", e.message}});
}

rpc::RpcError io_error(const std::string& path, const std::string& reason) {
    return rpc::RpcError(rpc::codes::kDocIoError, "", json{{"path", path}, {"reason", reason}});
}

// Paths travel as UTF-8 text (RPC parameters, sessions, recent files) and become filesystem
// paths through platform::path_from_utf8 where a file is touched.
std::string absolute_path(const std::string& path) {
    std::error_code ec;
    const fs::path abs = fs::absolute(platform::path_from_utf8(path), ec);
    return ec ? path : platform::utf8_from_path(abs.lexically_normal());
}

model::FileKind file_kind_of(const std::string& path) {
    return model::file_kind_from_extension(
        platform::utf8_from_path(platform::path_from_utf8(path).extension()));
}

json issues_json(const std::vector<model::ValidationIssue>& issues) {
    json out = json::array();
    for (const auto& issue : issues) {
        out.push_back(model::to_json(issue));
    }
    return out;
}

model::Document document_param(const json& params) {
    const json& doc = rpc::params::object_field(params, "document");
    try {
        return model::document_from_json(doc);
    } catch (const model::CodecError& e) {
        throw rpc::invalid_params("document: " + e.detail, json{{"field", "document" + e.path}});
    }
}

// Runs `fn` on the loop thread and waits for its result (jobs touching the registry). The
// wait gives up when the job is cancelled (e.g. server shutdown, when the loop is gone); `fn`
// must capture its state by value so a late execution stays safe.
template <typename Fn>
auto on_loop_thread(Services& services, Fn fn, rpc::JobControl* control = nullptr)
    -> decltype(fn()) {
    using Result = decltype(fn());
    if (!services.post) {
        return fn();
    }
    auto promise = std::make_shared<std::promise<Result>>();
    auto future = promise->get_future();
    const bool posted = services.post([promise, fn = std::move(fn)]() mutable {
        try {
            promise->set_value(fn());
        } catch (...) {
            promise->set_exception(std::current_exception());
        }
    });
    if (!posted) {
        throw rpc::RpcError(rpc::codes::kCancelled, "server is shutting down");
    }
    while (future.wait_for(std::chrono::milliseconds(50)) != std::future_status::ready) {
        if (control != nullptr && control->cancelled()) {
            throw rpc::RpcError(rpc::codes::kCancelled,
                                "cancelled while waiting for the server thread");
        }
    }
    return future.get();
}

// The interface language setting (`view.uiLanguage`, "system" included) the filled-in date text
// follows when the regional settings cannot be determined (feature 003 FR-050). Read on the
// loop thread - the settings store is not shared with workers - and passed along by value.
std::string ui_language_setting(const Services& services) {
    return services.settings.get_string("view.uiLanguage", "system");
}

// The interface language resolved for format_long_date ("system" -> the OS language).
std::string resolved_ui_language(const Services& services) {
    const std::string setting = ui_language_setting(services);
    return setting == "system" || setting.empty() ? platform::system_language() : setting;
}

struct CalendarDate {
    int year = 0;
    int month = 0;
    int day = 0;
};

// A date value in the FB2 schema's form, YYYY-MM-DD, that exists in the calendar.
std::optional<CalendarDate> parse_calendar_date(const std::string& value) {
    if (value.size() != 10 || value[4] != '-' || value[7] != '-') {
        return std::nullopt;
    }
    for (std::size_t i : {0u, 1u, 2u, 3u, 5u, 6u, 8u, 9u}) {
        if (!std::isdigit(static_cast<unsigned char>(value[i]))) {
            return std::nullopt;
        }
    }
    CalendarDate date;
    date.year = std::stoi(value.substr(0, 4));
    date.month = std::stoi(value.substr(5, 2));
    date.day = std::stoi(value.substr(8, 2));
    if (date.month < 1 || date.month > 12 || date.day < 1) {
        return std::nullopt;
    }
    constexpr int kDays[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    const bool leap = (date.year % 4 == 0 && date.year % 100 != 0) || date.year % 400 == 0;
    const int days = date.month == 2 && leap ? 29 : kDays[date.month - 1];
    if (date.day > days) {
        return std::nullopt;
    }
    return date;
}

// Encoding a document is written in: explicit request, else the "Keep encoding" setting picks
// the opened file's encoding, else the configured default (utf-8 out of the box).
std::string effective_encoding(Services& services, const session::DocumentSession& s,
                               const std::optional<std::string>& requested) {
    std::string name;
    if (requested && !requested->empty()) {
        const auto canonical = encoding::normalize_name(*requested);
        if (!canonical || !encoding::is_supported(*canonical)) {
            throw rpc::invalid_params("unsupported encoding: " + *requested,
                                      json{{"field", "encoding"}});
        }
        name = *canonical;
    } else if (services.settings.get_bool("other.keepEncoding", false)) {
        name = encoding::normalize_name(s.sourceEncoding).value_or("utf-8");
    } else {
        name =
            encoding::normalize_name(services.settings.get_string("other.defaultEncoding", "utf-8"))
                .value_or("utf-8");
    }
    if (name.rfind("utf-16", 0) == 0) {
        name = "utf-16";  // written as UTF-16LE with a BOM
    }
    return name;
}

// Encoding declared by Source view (`doc.toXml`): the document's own encoding (the opened or last
// saved file's), regardless of whether "Keep encoding" is enabled for a future plain Save.
std::string document_encoding(Services& services, const session::DocumentSession& s) {
    std::string name;
    if (!s.sourceEncoding.empty()) {
        name = encoding::normalize_name(s.sourceEncoding).value_or("utf-8");
    } else {
        name =
            encoding::normalize_name(services.settings.get_string("other.defaultEncoding", "utf-8"))
                .value_or("utf-8");
    }
    if (name.rfind("utf-16", 0) == 0) {
        name = "utf-16";
    }
    return name;
}

/* ----------------------------------------------------------------------------------------- */
/* Remembered position (feature 004 US8)                                                      */
/* ----------------------------------------------------------------------------------------- */

bool restore_position_enabled(const Services& services) {
    return services.settings.get_bool("other.restorePosition", true);
}

// Records the session's position in positions.json when the session has a file, is not
// Source-only and "Restore position" is on - the core gates every write (FR-100; research
// R5.1 H6), so a UI that has not received the settings yet cannot record either.
void record_position(Services& services, const session::DocumentSession& s) {
    if (s.position && s.path && !s.sourceOnly && restore_position_enabled(services)) {
        services.positions.set(*s.path, *s.position, s.archiveEntry);
    }
}

// The answer of doc.position: the session's position, or {} when nothing is remembered or the
// setting is off.
json position_result(const Services& services, const session::DocumentSession& s) {
    json result = json::object();
    if (s.position && restore_position_enabled(services)) {
        result["position"] = settings::to_json(*s.position);
    }
    return result;
}

/* ----------------------------------------------------------------------------------------- */
/* Opening                                                                                    */
/* ----------------------------------------------------------------------------------------- */

struct Opened {
    fb2::ReadResult read;
    std::shared_ptr<BinaryStore> store = std::make_shared<BinaryStore>();
    model::NodeIdAllocator ids;
    platform::FileStamp stamp;
    std::string path;
    // Feature 009: the book's entry when `path` is a ZIP archive.
    std::optional<std::string> entry;
    // Document details filled in on load (see the header).
    std::vector<std::string> filled_in;
    // Set when `doc.open` explicitly forced an encoding (e.g. from the encoding mismatch dialog).
    std::optional<std::string> forced_encoding;
};

// Feature 009: the document's `source` (rpc-api §1) for a book from a ZIP archive.
void add_source(json& document, const Opened& opened) {
    if (opened.entry) {
        document["source"] = json{{"archive", opened.path}, {"entry", *opened.entry}};
    }
}

// Feature 009: an archive's refusal as the contract's error (rpc-api §1).
rpc::RpcError archive_error(const archive::ArchiveError& e, std::uint64_t books = 0) {
    log::error("core", "archive.openFailed", "a book of a ZIP archive could not be read",
               log::extras({{"reason", archive::reason_name(e.reason)}}));
    if (e.reason == archive::Reason::missing) {
        return rpc::RpcError(rpc::codes::kArchiveEntryMissing,
                             "the book is no longer in the archive",
                             json{{"entry", e.entry}, {"books", books}});
    }
    return rpc::RpcError(rpc::codes::kArchiveEntryUnreadable, e.what(),
                         json{{"entry", e.entry}, {"reason", archive::reason_name(e.reason)}});
}

// Feature 009: the bytes of a book in a ZIP archive.
std::string archive_book_bytes(const std::string& path, const std::string& entry) {
    try {
        return archive::read_entry(platform::path_from_utf8(path), entry);
    } catch (const archive::ArchiveError& e) {
        throw archive_error(e);
    }
}

// Feature 009: what a ZIP archive offers to open (data-model §3) - the entry to open, or the
// `needsChoice` answer when several books and no entry were given (rpc-api §1).
struct ArchiveChoice {
    std::optional<std::string> entry;
    std::uint64_t size = 0;
    json needs_choice;  // set when the UI must ask
    bool package_detected = false;
};

ArchiveChoice choose_entry(const std::string& path, const std::optional<std::string>& wanted,
                           bool detect_package = true) {
    archive::Listing listing;
    try {
        listing = archive::list(platform::path_from_utf8(path));
    } catch (const archive::ArchiveError& e) {
        throw archive_error(e);
    }
    ArchiveChoice choice;
    if (detect_package && !wanted) {
        // Feature 022 (FR-003): a ZIP with zero .fb2 entries, >=1 top-level .fbd, and >=1 valid
        // top-level non-FB2 payload routes into Package editing mode instead of FB2 mode.
        const package::FbdPackageInspection inspected = package::inspect_zip_listing(listing);
        if (inspected.classification == package::ZipClassification::fbd_package) {
            choice.package_detected = true;
            return choice;
        }
    }
    if (wanted) {
        const auto it = std::find_if(listing.books.begin(), listing.books.end(),
                                     [&](const archive::Book& b) { return b.entry == *wanted; });
        if (it == listing.books.end()) {
            throw rpc::RpcError(rpc::codes::kArchiveEntryMissing,
                                "the book is no longer in the archive",
                                json{{"entry", *wanted}, {"books", listing.books_total}});
        }
        choice.entry = it->entry;
        choice.size = it->size;
        return choice;
    }
    if (listing.books_total == 0) {
        // Feature 016 (D4): an archive holding a PDF/TXT/MOBI but no book points to the matching
        // import when opening a document; description import always reports no FB2/FBD entries.
        json data = json::object();
        if (detect_package) {
            for (const archive::Entry& e : listing.entries) {
                std::string name = e.name;
                std::transform(name.begin(), name.end(), name.begin(),
                               [](unsigned char c) { return std::tolower(c); });
                if (name.size() > 4 && name.compare(name.size() - 4, 4, ".pdf") == 0) {
                    data["reason"] = "pdfInArchive";
                    break;
                }
                // Feature 017 (D35): a TXT and no book points to the TXT import.
                if (name.size() > 4 && name.compare(name.size() - 4, 4, ".txt") == 0 &&
                    !data.contains("reason")) {
                    data["reason"] = "txtInArchive";
                }
                // Feature 018 (FR-020): a MOBI/KF8/PalmDOC and no FB2/FBD points to the MOBI
                // import.
                if (mobi::is_mobi_extension(name) && !data.contains("reason")) {
                    data["reason"] = "mobiInArchive";
                }
                // Features 023 & 024: a DOCX/ODT/DOC/RTF without FB2/FBD points to Document import.
                if (const auto fmt = docx::document_format_from_extension(name);
                    fmt && !data.contains("reason")) {
                    data["reason"] = "docxInArchive";
                    data["format"] = docx::document_input_format_name(*fmt);
                }
            }
        }
        throw rpc::RpcError(rpc::codes::kArchiveNoBook, "the archive holds no FictionBook book",
                            data);
    }
    if (listing.books_total == 1) {
        choice.entry = listing.books.front().entry;
        choice.size = listing.books.front().size;
        return choice;
    }
    json books = json::array();
    for (const archive::Book& b : listing.books) {
        books.push_back(json{{"entry", b.entry},
                             {"name", b.name},
                             {"folder", b.folder},
                             {"size", b.size},
                             {"kind", b.kind}});
    }
    choice.needs_choice = json{{"archive", path},
                               {"books", std::move(books)},
                               {"otherFiles", listing.other_files},
                               {"booksTotal", listing.books_total}};
    return choice;
}

// Feature 009: the archive kinds the editor does not read are refused before any parsing.
// Feature 012 (D14): so is an EPUB - a ZIP archive, but a book format Open does not take - before
// it is searched for FB2 books; it comes in only through File > Import > EPUB File.
void refuse_other_archives(const fs::path& file) {
    const archive::Kind kind = archive::detect_kind(file);
    if (archive::is_other_archive(kind)) {
        throw rpc::RpcError(rpc::codes::kArchiveUnsupported, "only ZIP archives are supported",
                            json{{"kind", archive::kind_name(kind)}});
    }
    if (kind == archive::Kind::zip && epub::is_epub(file)) {
        throw not_fictionbook(platform::utf8_from_path(file), "epub");
    }
    // Features 023 & 024: bare DOCX, ODT, DOC, and RTF files are refused before ZIP-of-books
    // handling and come in through File > Import > Document File (ZIP archives pairing any of them
    // with an FBD continue opening as FBD ZIP Packages).
    if (const auto doc_fmt = docx::detect_bare_document_file(file)) {
        throw not_fictionbook(platform::utf8_from_path(file),
                              docx::document_input_format_name(*doc_fmt));
    }
    // Feature 016 (D4): a PDF is not opened either; it comes in through File > Import > PDF File.
    // Its header may follow some bytes of something else (PDF 32000-1 7.5.2): the first kilobyte is
    // looked at.
    std::ifstream in(file, std::ios::binary);
    char head[1024] = {};
    in.read(head, sizeof head);
    if (std::string_view(head, static_cast<std::size_t>(in.gcount())).find("%PDF-") !=
        std::string_view::npos) {
        throw not_fictionbook(platform::utf8_from_path(file), "pdf");
    }
    // Feature 017 (D35, DP-15): a text file has no mark of its own; a ".txt" is told by its name
    // and comes in through File > Import > TXT File.
    std::string extension = platform::utf8_from_path(file.extension());
    std::transform(extension.begin(), extension.end(), extension.begin(),
                   [](unsigned char c) { return std::tolower(c); });
    if (extension == ".txt") {
        throw not_fictionbook(platform::utf8_from_path(file), "txt");
    }
    if (const auto ext_fmt = docx::document_format_from_extension(extension)) {
        throw not_fictionbook(platform::utf8_from_path(file),
                              docx::document_input_format_name(*ext_fmt));
    }
    // Feature 018 (FR-020): MOBI / KF8 / PalmDOC files are refused by extension or PalmDB magic
    // and come in through File > Import > MOBI File.
    const std::string_view head_view(head, static_cast<std::size_t>(in.gcount()));
    const mobi::ContainerKind mobi_kind = mobi::sniff_bytes(head_view).kind;
    if (mobi::is_mobi_extension(extension) || mobi_kind == mobi::ContainerKind::mobi7 ||
        mobi_kind == mobi::ContainerKind::joint || mobi_kind == mobi::ContainerKind::kf8 ||
        mobi_kind == mobi::ContainerKind::palmdoc) {
        throw not_fictionbook(platform::utf8_from_path(file), "mobi");
    }
}

// The document JSON of a loaded document, with the details filled in on load.
json loaded_document_json(const model::Document& doc, const std::vector<std::string>& filled_in) {
    json result = model::to_json(doc);
    result["filledIn"] = filled_in;
    return result;
}

// Reads a book with the hardened parser; the reader's failures become Open's errors 1004 /
// 1001 / 1002 (the description import reuses them, rpc-api §3.2).
fb2::ReadResult read_book(const std::string& path, BinaryStore& store, model::NodeIdAllocator& ids,
                          const fb2::ReadOptions& options = {}) {
    try {
        return fb2::read_file(platform::path_from_utf8(path), store, ids, options);
    } catch (const fb2::NotFictionBookFailure& e) {
        throw not_fictionbook(path, e.reason);
    } catch (const fb2::ParseFailure& e) {
        throw parse_error(e.error);
    } catch (const fb2::IoFailure& e) {
        throw io_error(e.path, e.reason);
    }
}

// `ui_language` is the interface language setting for the filled-in date (see above). With
// `entry`, `path` is a ZIP archive and the book is that entry (feature 009).
Opened open_document(const std::string& path, const std::string& ui_language,
                     rpc::JobControl* control, const std::optional<std::string>& entry = {},
                     const std::optional<std::string>& force_encoding = {},
                     bool clean_invalid_chars = false, bool recover = false) {
    Opened opened;
    opened.path = path;
    opened.entry = entry;
    opened.forced_encoding = force_encoding;
    opened.stamp = platform::stamp_of(platform::path_from_utf8(path));
    if (control != nullptr) {
        control->progress("read", 0, 100);
    }
    fb2::ReadOptions read_options;
    if (force_encoding && !force_encoding->empty()) {
        read_options.force_encoding = *force_encoding;
    }
    read_options.clean_invalid_chars = clean_invalid_chars;
    read_options.recover = recover;
    if (entry) {
        const std::string bytes = archive_book_bytes(path, *entry);
        try {
            opened.read = fb2::read_bytes(bytes, *opened.store, opened.ids, read_options, path);
        } catch (const fb2::NotFictionBookFailure& e) {
            throw not_fictionbook(path, e.reason);
        } catch (const fb2::ParseFailure& e) {
            throw parse_error(e.error);
        }
        opened.read.document.fileKind = file_kind_of(*entry);
    } else {
        opened.read = read_book(path, *opened.store, opened.ids, read_options);
    }
    opened.filled_in = model::fill_in_document_details(
        opened.read.document, model::details_context_now(false, ui_language));
    if (control != nullptr) {
        control->check_cancelled();
        control->progress("model", 90, 100);
    }
    return opened;
}

// Loop thread: fills a session with an opened document. `s` was created on the loop thread
// (so the docId was known while the worker serialised the result). When `ephemeral` is true
// (Feature 019 batch conversion), Recent files and remembered positions are left untouched.
void fill_session(Services& services, session::DocumentSession& s, Opened& opened,
                  bool ephemeral = false) {
    model::Document& doc = opened.read.document;
    doc.docId = s.docId;
    s.path = opened.path;
    s.archiveEntry = opened.entry;
    s.fileKind = doc.fileKind;
    s.sourceEncoding = doc.sourceEncoding;
    s.xlinkPrefix = opened.read.xlink_prefix;
    s.schemaHint = doc.schemaHint;
    s.sourceOnly = false;
    s.openWarnings.clear();
    for (const auto& w : opened.read.warnings) {
        if (w.code == "encoding.mismatch") {
            s.openWarnings.push_back(w);
        }
    }
    if (s.openWarnings.empty() && opened.forced_encoding &&
        !opened.read.declared_encoding.empty()) {
        const auto decl = encoding::normalize_name(opened.read.declared_encoding);
        const bool same =
            decl && (*decl == doc.sourceEncoding ||
                     (*decl == "utf-16" && doc.sourceEncoding.rfind("utf-16", 0) == 0));
        if (!same) {
            model::ValidationIssue issue;
            issue.severity = model::Severity::warning;
            issue.code = "encoding.mismatch";
            issue.line = 1;
            issue.params = {{"declared", decl.value_or(opened.read.declared_encoding)},
                            {"detected", doc.sourceEncoding},
                            {"reason", "user-selected"}};
            s.openWarnings.push_back(std::move(issue));
        }
    }
    if (opened.stamp.exists) {
        s.lastKnownMtime = opened.stamp.mtime;
        s.lastKnownSize = opened.stamp.size;
    }
    s.binaries = std::move(opened.store);
    s.ids = opened.ids;
    if (!ephemeral) {
        s.position = services.positions.get(opened.path, opened.entry);
        if (!s.position && !opened.entry) {
            // The one-time conversion of a release 0.0.3 caret kept in recent.json: a Body caret
            // whose node id the freshly loaded document has (ids are deterministic in document
            // order, so "it still fits" = the id exists) becomes a position by place and is
            // recorded like one; any other legacy caret is ignored (resource-formats §8).
            if (const auto legacy = services.recent.legacy_caret(opened.path)) {
                const std::string path = model::node_path(doc, legacy->nodeId);
                if (!path.empty()) {
                    s.position = settings::Position{path, std::max(0, legacy->offset)};
                    record_position(services, s);
                }
            }
        }
        services.recent.touch(opened.path, opened.entry);  // without the legacy caret from now on
    }
    s.snapshot = std::move(doc);
}

// Loop thread, synchronous path: session + result in one go.
json register_session(Services& services, Opened&& opened, bool ephemeral = false) {
    session::DocumentSession& s = services.documents.create();
    opened.read.document.docId = s.docId;
    json result{{"document", loaded_document_json(opened.read.document, opened.filled_in)},
                {"warnings", issues_json(opened.read.warnings)}};
    add_source(result["document"], opened);
    fill_session(services, s, opened, ephemeral);
    return result;
}

// Rough in-memory size of a model (text plus a fixed cost per node) for the job threshold.
std::uintmax_t approximate_size(const model::Document& doc) {
    std::uintmax_t total = 0;
    const std::function<void(const model::Node&)> walk = [&](const model::Node& n) {
        total += 64 + n.text.size();
        for (const auto& c : n.content) {
            walk(c);
        }
    };
    for (const auto& body : doc.bodies) {
        walk(body);
    }
    return total;
}

/* ----------------------------------------------------------------------------------------- */
/* Description import (feature 004 US4)                                                       */
/* ----------------------------------------------------------------------------------------- */

// What doc.readDescription keeps of a source file: its description as read (no filling-in),
// the document-info as Open would have filled it in, the reader's warnings and a store holding
// only the binaries the description's importable entries refer to.
struct ReadDescription {
    model::Document document;  // description only: bodies, stylesheets and extras dropped
    model::DocumentInfo details;
    std::vector<model::ValidationIssue> warnings;
    std::shared_ptr<BinaryStore> store = std::make_shared<BinaryStore>();
    model::NodeIdAllocator ids;
};

// Worker or loop thread: reads the whole file as Open reads it (a malformed body refuses the
// import too), then drops everything but the description and the binaries it refers to from
// an importable entry - the cover pages and the images of the annotations and the history;
// `output` is no importable entry, so a binary referenced only there is dropped as well.
ReadDescription read_description(const std::string& path, const std::string& ui_language,
                                 rpc::JobControl* control,
                                 const std::optional<std::string>& entry = {}) {
    ReadDescription out;
    if (control != nullptr) {
        control->progress("read", 0, 100);
    }
    fb2::ReadResult read;
    if (entry) {
        const std::string bytes = archive_book_bytes(path, *entry);
        try {
            read = fb2::read_bytes(bytes, *out.store, out.ids, {}, path);
        } catch (const fb2::NotFictionBookFailure& e) {
            throw not_fictionbook(path, e.reason);
        } catch (const fb2::ParseFailure& e) {
            throw parse_error(e.error);
        }
        read.document.fileKind = file_kind_of(*entry);
    } else {
        read = read_book(path, *out.store, out.ids);
    }
    out.warnings = std::move(read.warnings);
    model::Document& doc = read.document;
    // The details as Open would fill them in, computed on a copy: the description itself
    // stays as read, so the UI can tell what the file has from what the editor adds.
    model::Document details;
    details.description.documentInfo = doc.description.documentInfo;
    model::fill_in_document_details(details, model::details_context_now(false, ui_language));
    out.details = std::move(details.description.documentInfo);
    doc.bodies.clear();
    doc.stylesheets.clear();
    doc.extras.clear();
    doc.path.reset();
    const std::vector<std::string> referenced =
        referenced_ids(doc, ReferenceRoots{.description = true, .outputs = false, .bodies = false});
    for (const std::string& id : out.store->ids()) {
        if (std::find(referenced.begin(), referenced.end(), id) == referenced.end()) {
            out.store->remove(id);
        }
    }
    sync_binaries(doc, *out.store);
    out.document = std::move(doc);
    if (control != nullptr) {
        control->check_cancelled();
        control->progress("model", 90, 100);
    }
    return out;
}

// Loop thread: gives the imported description its node ids from the target's allocator (so
// the imported annotation and history can be inserted into the open document without a
// collision) and registers the hidden import session holding the binaries. 1000 when the
// target was closed meanwhile.
json register_import(Services& services, const std::string& target_id, ReadDescription& read) {
    session::DocumentSession& target = services.documents.require(target_id);
    model::reassign_node_ids(read.document, target.ids);
    session::DocumentSession& s = services.documents.create();
    read.document.docId = s.docId;
    s.binaries = read.store;
    s.ids = read.ids;
    s.sourceOnly = false;
    json binaries = json::array();
    for (const auto& meta : read.store->list()) {
        binaries.push_back(model::to_json(meta));
    }
    json result{{"importId", s.docId},
                {"description", model::to_json(read.document.description)},
                {"documentDetails", model::to_json(read.details)},
                {"binaries", std::move(binaries)},
                {"warnings", issues_json(read.warnings)}};
    s.snapshot = std::move(read.document);
    return result;
}

// Loop thread: forgets an import session with its previews.
void close_import(Services& services, const std::string& import_id) {
    services.previews.invalidate_prefix(import_id + "/");
    services.documents.close(import_id);
}

/* ----------------------------------------------------------------------------------------- */
/* Saving                                                                                     */
/* ----------------------------------------------------------------------------------------- */

struct SaveRequest {
    std::string doc_id;
    std::optional<model::Document> document;  // model save
    std::optional<std::string> text;          // Source-only save (text written as-is)
    std::string path;                         // absolute target
    std::string encoding;                     // canonical
    bool force = false;
    bool backup = false;     // keep the replaced file as "<path>.bak" (feature 009, FR-001)
    bool ephemeral = false;  // feature 019: skip Recent, positions, and session.path mutation
    // Feature 009 (DP-6): write a new ZIP archive holding only the book under this name.
    std::optional<std::string> archive_entry;
    std::string xlink_prefix;
    std::shared_ptr<BinaryStore> store;
    images::ConversionPolicy policy;  // image conversion on save (FR-110)
};

// BinaryMeta JSON extended with the content types before/after conversion.
json converted_json(const std::vector<images::Converted>& converted) {
    json out = json::array();
    for (const images::Converted& c : converted) {
        json j = model::to_json(c.meta);
        j["from"] = c.from;
        j["to"] = c.to;
        out.push_back(std::move(j));
    }
    return out;
}

// Rewrites (or inserts) the encoding of the XML declaration of Source-only text.
std::string with_declared_encoding(std::string text, const std::string& encoding) {
    std::size_t pos = 0;
    if (text.size() >= 3 && static_cast<unsigned char>(text[0]) == 0xEF &&
        static_cast<unsigned char>(text[1]) == 0xBB &&
        static_cast<unsigned char>(text[2]) == 0xBF) {
        pos = 3;
    }
    while (pos < text.size() &&
           (text[pos] == ' ' || text[pos] == '\n' || text[pos] == '\r' || text[pos] == '\t')) {
        ++pos;
    }
    if (text.compare(pos, 5, "<?xml") != 0) {
        return "<?xml version=\"1.0\" encoding=\"" + encoding + "\"?>\n" + text;
    }
    const std::size_t end = text.find("?>", pos);
    if (end == std::string::npos) {
        return text;
    }
    std::string decl = text.substr(pos, end - pos);
    const std::size_t enc = decl.find("encoding");
    if (enc == std::string::npos) {
        decl += " encoding=\"" + encoding + "\"";
    } else {
        std::size_t q1 = decl.find_first_of("\"'", enc);
        if (q1 == std::string::npos) {
            return text;
        }
        const std::size_t q2 = decl.find(decl[q1], q1 + 1);
        if (q2 == std::string::npos) {
            return text;
        }
        decl.replace(q1 + 1, q2 - q1 - 1, encoding);
    }
    return text.substr(0, pos) + decl + text.substr(end);
}

json perform_save(Services& services, SaveRequest& request, rpc::JobControl* control) {
    const auto progress = [&](const char* phase, int done) {
        if (control != nullptr) {
            control->check_cancelled();
            control->progress(phase, done, 100);
        }
    };
    progress("validate", 0);
    std::string text;
    model::ValidationReport validation;
    std::vector<images::Converted> converted;
    if (request.document) {
        update_reference_counts(*request.document, *request.store);
        validation = validation::validate_document(*request.document, request.store.get(),
                                                   request.xlink_prefix);
        if (validation.errorCount > 0 && !request.force) {
            return json{{"needsConfirmation", true}, {"validation", model::to_json(validation)}};
        }
        // Saved documents contain only JPEG/PNG images (FR-110): convert the `willConvert`
        // binaries in the live store (same ids, so every reference stays valid), then
        // serialise. Undecodable payloads are kept verbatim and reported (FR-111).
        progress("convert", 30);
        converted =
            images::convert_store(
                *request.store, request.policy,
                [&](std::size_t done, std::size_t total) {
                    if (control != nullptr && total > 0) {
                        control->progress("convert",
                                          30 + static_cast<std::int64_t>(30 * done / total), 100);
                    }
                })
                .converted;
        progress("serialize", 60);
        fb2::WriteOptions options;
        options.encoding = request.encoding;
        options.xlink_prefix = request.xlink_prefix;
        text = fb2::write_document(*request.document, request.store.get(), options).text;
    } else {
        text = with_declared_encoding(*request.text, request.encoding);
        progress("validate", 40);
        validation = validation::validate_xml_text(text);
        if (validation.errorCount > 0 && !request.force) {
            return json{{"needsConfirmation", true}, {"validation", model::to_json(validation)}};
        }
    }
    progress("write", 70);
    const std::string bytes = fb2::encode_document(text, request.encoding);
    const fs::path target = platform::path_from_utf8(request.path);
    // A ZIP save writes a new archive; the file it replaces is never read (D8, FR-016).
    std::string archive_bytes;
    if (request.archive_entry) {
        try {
            archive_bytes = archive::zip_one(*request.archive_entry, bytes);
        } catch (const std::exception& e) {
            throw io_error(request.path, e.what());
        }
    }
    atomic_file::BackupOutcome backup;
    try {
        backup = atomic_file::write_atomic(target, request.archive_entry ? archive_bytes : bytes,
                                           atomic_file::WriteOptions{request.backup});
    } catch (const atomic_file::WriteError& e) {
        // Logged once by the router as rpc.doc.ioError (method, docId, path, reason).
        throw io_error(e.path, e.reason);
    }
    if (!backup.reason.empty()) {
        // A backup that could not be made never stops the save (D4); the UI says why.
        log::error("core", "save.backupFailed", "the previous version was not kept as .bak",
                   log::extras({{"reason", backup.reason}}));
    }
    const platform::FileStamp stamp = platform::stamp_of(target);

    // Session bookkeeping on the loop thread (the session may have been closed meanwhile).
    const std::string doc_id = request.doc_id;
    const std::string path = request.path;
    const std::string enc = request.encoding;
    const std::optional<std::string> archive_entry = request.archive_entry;
    auto snapshot = request.document
                        ? std::make_shared<model::Document>(std::move(*request.document))
                        : nullptr;
    std::vector<std::string> converted_ids;
    for (const auto& c : converted) {
        converted_ids.push_back(c.id);
    }
    const bool ephemeral = request.ephemeral;
    auto update = [&services, doc_id, path, enc, stamp, snapshot, converted_ids, archive_entry,
                   ephemeral]() -> int {
        for (const std::string& id : converted_ids) {
            services.previews.invalidate_prefix(doc_id + "/" + id + "@");
        }
        if (ephemeral) {
            return 0;
        }
        session::DocumentSession* s = services.documents.find(doc_id);
        if (s != nullptr) {
            s->path = path;
            // Once saved, the book is tied to the file just written: no archive after a plain
            // save, the new archive after a ZIP save (DP-5 remark, D30).
            s->archiveEntry = archive_entry;
            s->fileKind = file_kind_of(archive_entry ? *archive_entry : path);
            s->sourceEncoding = enc;
            s->openWarnings.clear();
            if (stamp.exists) {
                s->lastKnownMtime = stamp.mtime;
                s->lastKnownSize = stamp.size;
            }
            if (snapshot) {
                snapshot->docId = doc_id;
                snapshot->path = path;
                snapshot->fileKind = s->fileKind;
                snapshot->sourceEncoding = enc;
                sync_binaries(*snapshot, *s->binaries);
                s->snapshot = std::move(*snapshot);
                s->sourceOnly = false;
            }
            if (s->watching && services.watcher) {
                // Re-point + refresh after our own save.
                services.watcher->watch(doc_id, platform::path_from_utf8(path));
            }
            // The remembered position follows the saved name (Save As); the old name's
            // record stays (FR-100).
            record_position(services, *s);
        }
        services.recent.touch(path, archive_entry);
        return 0;
    };
    if (control == nullptr) {
        update();  // synchronous call: already on the loop thread
    } else {
        on_loop_thread(services, update, control);
    }
    progress("done", 100);
    json result{{"path", path},
                {"encoding", enc},
                {"converted", converted_json(converted)},
                {"validation", model::to_json(validation)}};
    if (archive_entry) {
        result["source"] = json{{"archive", path}, {"entry", *archive_entry}};
    }
    if (request.backup) {
        result["backup"] = json{{"kept", backup.kept}};
        if (!backup.reason.empty()) {
            result["backup"]["reason"] = backup.reason;
        }
    }
    return result;
}

/* ----------------------------------------------------------------------------------------- */
/* FBD export (feature 004 US5)                                                               */
/* ----------------------------------------------------------------------------------------- */

struct ExportRequest {
    model::Document document;  // the exported document (see exported_document)
    std::string path;          // absolute target
    bool force = false;
    std::string xlink_prefix;
    std::shared_ptr<BinaryStore> store;  // the session's store, read only
    images::ConversionPolicy policy;     // image conversion in the written copy (FR-110)
};

// The document the export writes (spec FR-041; rpc-api §3.2 doc.exportDescription): the live
// description as received - roles and other rows, the preserved `output` elements and the
// description's own extras included - one body holding one empty section (the smallest body
// the FB2 2.1 schema accepts), no stylesheet and no top-level extra. The two node ids come
// from the session's allocator like every other.
model::Document exported_document(model::Document document, model::NodeIdAllocator& ids) {
    model::Node section;
    section.type = "section";
    section.set_node_id(ids.next());
    model::Node body;
    body.type = "body";
    body.set_node_id(ids.next());
    body.content.push_back(std::move(section));
    document.bodies.clear();
    document.bodies.push_back(std::move(body));
    document.stylesheets.clear();
    std::erase_if(document.extras, [](const model::Node& n) {
        return n.attr_string("slot").value_or("FictionBook") == "FictionBook";
    });
    document.path.reset();
    document.fileKind = model::FileKind::fbd;
    document.sourceEncoding = "utf-8";
    return document;
}

// A store holding copies of the binaries `document` refers to - the cover pages, the images of
// the annotations, the history and the output elements - in the source store's order. The
// source is not changed: the conversion to JPEG/PNG happens in this copy alone.
std::shared_ptr<BinaryStore> referenced_copy(const model::Document& document,
                                             const BinaryStore& source) {
    auto copy = std::make_shared<BinaryStore>();
    const std::vector<std::string> referenced = referenced_ids(document);
    for (const std::string& id : source.ids()) {
        if (std::find(referenced.begin(), referenced.end(), id) == referenced.end()) {
            continue;
        }
        const auto meta = source.meta(id);
        const auto bytes = source.bytes(id);
        if (!meta || !bytes) {
            continue;
        }
        copy->put(id, meta->contentType, *bytes, source.is_raw_text(id));
    }
    return copy;
}

// Worker or loop thread: Save's steps on the exported document and the filtered copy of the
// store - validate (and ask), convert the copy, serialise as UTF-8, write atomically. No
// session bookkeeping: the open document's path, kind, encoding, snapshot, mtime, Recent Files
// and previews stay as they are (FR-042).
json perform_export(ExportRequest& request, rpc::JobControl* control) {
    const auto progress = [&](const char* phase, int done) {
        if (control != nullptr) {
            control->check_cancelled();
            control->progress(phase, done, 100);
        }
    };
    progress("validate", 0);
    model::Document& doc = request.document;
    const std::shared_ptr<BinaryStore> filtered = referenced_copy(doc, *request.store);
    update_reference_counts(doc, *filtered);
    sync_binaries(doc, *filtered);
    // The exported content is what is validated, not the open book (FR-042).
    const model::ValidationReport validation =
        validation::validate_document(doc, filtered.get(), request.xlink_prefix);
    if (validation.errorCount > 0 && !request.force) {
        return json{{"needsConfirmation", true}, {"validation", model::to_json(validation)}};
    }
    progress("convert", 30);
    const std::vector<images::Converted> converted =
        images::convert_store(*filtered, request.policy, [&](std::size_t done, std::size_t total) {
            if (control != nullptr && total > 0) {
                control->progress("convert", 30 + static_cast<std::int64_t>(30 * done / total),
                                  100);
            }
        }).converted;
    sync_binaries(doc, *filtered);
    progress("serialize", 60);
    fb2::WriteOptions options;
    options.encoding = "utf-8";
    options.xlink_prefix = request.xlink_prefix;
    const std::string text = fb2::write_document(doc, filtered.get(), options).text;
    progress("write", 70);
    const std::string bytes = fb2::encode_document(text, "utf-8");
    try {
        atomic_file::write_atomic(platform::path_from_utf8(request.path), bytes);
    } catch (const atomic_file::WriteError& e) {
        // Logged once by the router as rpc.doc.ioError (method, docId, path, reason).
        throw io_error(e.path, e.reason);
    }
    progress("done", 100);
    return json{{"path", request.path},
                {"converted", converted_json(converted)},
                {"validation", model::to_json(validation)}};
}

/* ----------------------------------------------------------------------------------------- */
/* Validation                                                                                 */
/* ----------------------------------------------------------------------------------------- */

model::ValidationReport validate_text_with_model(const std::string& text,
                                                 const std::shared_ptr<BinaryStore>& store,
                                                 const std::string& xlink_prefix) {
    model::ValidationReport report = validation::validate_xml_text(text);
    if (report.errorCount == 0 || report.issues.empty() ||
        report.issues[0].code != "xml.notWellFormed") {
        // Well-formed: add the model-level consistency checks on a scratch parse, which records
        // the tags' positions for the line and UTF-16 column of table.irregular (feature 006,
        // rpc-api.md §3.2; its path is the document form's, its nodeId the scratch read's).
        BinaryStore scratch(BinaryStore::kNoSpill);
        model::NodeIdAllocator ids;
        fb2::ReadOptions options;
        options.force_encoding = "utf-8";
        options.compute_schema_hint = false;
        options.placeholder_source = store.get();
        options.record_positions = true;
        try {
            const fb2::ReadResult read = fb2::read_bytes(text, scratch, ids, options);
            (void)xlink_prefix;
            auto extra = validation::consistency_issues(read.document, &scratch);
            if (read.positions) {
                validation::attach_table_positions(extra, *read.positions, text);
            }
            report.issues.insert(report.issues.end(), extra.begin(), extra.end());
            for (const auto& w : read.warnings) {
                report.issues.push_back(w);
            }
            validation::finalize_report(report);
        } catch (const fb2::ParseFailure&) {
            // already reported by validate_xml_text
        }
    }
    return report;
}

}  // namespace

/* ----------------------------------------------------------------------------------------- */
/* Watcher                                                                                    */
/* ----------------------------------------------------------------------------------------- */

platform::FileWatcher& file_watcher(Services& services) {
    if (!services.watcher) {
        services.watcher = std::make_unique<platform::FileWatcher>(
            [&services](const std::string& doc_id, const std::string& path, std::int64_t mtime) {
                auto notify = [&services, doc_id, path, mtime] {
                    if (session::DocumentSession* s = services.documents.find(doc_id)) {
                        s->lastKnownMtime = mtime;
                        std::error_code ec;
                        s->lastKnownSize = fs::file_size(platform::path_from_utf8(path), ec);
                    }
                    services.notifier.notify(
                        "doc.changedOnDisk",
                        json{{"docId", doc_id}, {"path", path}, {"mtime", mtime}});
                };
                if (!services.post || !services.post(notify)) {
                    services.notifier.notify(
                        "doc.changedOnDisk",
                        json{{"docId", doc_id}, {"path", path}, {"mtime", mtime}});
                }
            });
    }
    return *services.watcher;
}

/* ----------------------------------------------------------------------------------------- */
/* Handlers                                                                                   */
/* ----------------------------------------------------------------------------------------- */

namespace {

// Feature 010 (US8) and 012 (SC-010): the FB2 text of a new untitled book (doc.newFromXml) read,
// with the document details a load fills in; the session's docId and data come after.
void read_new_book(const std::string& xml, Opened& opened, const std::string& ui_language,
                   bool keep_details = false) {
    fb2::ReadOptions options;
    options.file_kind = model::FileKind::fb2;
    try {
        opened.read = fb2::read_bytes(xml, *opened.store, opened.ids, options);
    } catch (const fb2::NotFictionBookFailure& e) {
        throw not_fictionbook("", e.reason);
    } catch (const fb2::ParseFailure& e) {
        throw parse_error(e.error);
    }
    model::Document& doc = opened.read.document;
    doc.path.reset();
    doc.sourceEncoding = "utf-8";
    // Feature 016 (D6): the editor's own PDF gives back its description field by field - its id,
    // date and program are kept, only what is missing is filled in.
    opened.filled_in = model::fill_in_document_details(
        doc, model::details_context_now(!keep_details, ui_language));
}

json new_book_result(Opened& opened, const std::string& doc_id) {
    opened.read.document.docId = doc_id;
    return json{{"document", loaded_document_json(opened.read.document, opened.filled_in)},
                {"warnings", issues_json(opened.read.warnings)}};
}

void fill_new_session(session::DocumentSession& s, Opened& opened) {
    s.fileKind = model::FileKind::fb2;
    s.sourceEncoding = "utf-8";
    s.xlinkPrefix = opened.read.xlink_prefix;
    s.schemaHint = opened.read.document.schemaHint;
    s.binaries = std::move(opened.store);
    s.ids = opened.ids;
    s.snapshot = opened.read.document;
}

}  // namespace

void register_doc_handlers(rpc::RpcRouter& router, Services& services) {
    router.add_method("doc.new", [&services](const json&, rpc::RpcContext&) {
        // The first blank.fb2 of the template layers; a user file that turns out unusable
        // gives way to the bundled one (resource-formats §2a).
        resources::EffectiveTemplate effective = resources::resolve_template(
            services.layers,
            platform::path_from_utf8(services.settings.get_string("other.templateFolder")));
        Opened opened;
        const auto read_template = [&opened](const fs::path& file) {
            opened = Opened{};
            fb2::ReadOptions options;
            options.file_kind = model::FileKind::fb2;
            opened.read =
                fb2::read_bytes(fb2::read_file_bytes(file), *opened.store, opened.ids, options);
        };
        try {
            read_template(effective.path);
        } catch (const std::exception& e) {
            if (effective.layer == resources::LayerName::bundled) {
                throw rpc::internal_error(std::string("blank template unusable: ") + e.what());
            }
            effective.issue = resources::TemplateIssue{effective.path, "notWellFormed", e.what()};
            effective.path =
                services.layers.roots().bundled_resources / resources::kTemplateFileName;
            effective.layer = resources::LayerName::bundled;
            try {
                read_template(effective.path);
            } catch (const std::exception& bundled) {
                throw rpc::internal_error(std::string("blank template unusable: ") +
                                          bundled.what());
            }
        }
        session::DocumentSession& s = services.documents.create();
        model::Document& doc = opened.read.document;
        doc.docId = s.docId;
        doc.path.reset();
        doc.sourceEncoding = "utf-8";
        const std::vector<std::string> filled_in = model::fill_in_document_details(
            doc, model::details_context_now(true, ui_language_setting(services)));
        s.fileKind = model::FileKind::fb2;
        s.sourceEncoding = "utf-8";
        s.xlinkPrefix = opened.read.xlink_prefix;
        s.schemaHint = doc.schemaHint;
        s.binaries = std::move(opened.store);
        s.ids = opened.ids;
        s.snapshot = doc;
        json result = loaded_document_json(doc, filled_in);
        if (effective.issue) {
            result["templateIssue"] = resources::to_json(*effective.issue);
        }
        return result;
    });

    // Feature 010 (US8, rpc-api "template.xml"): the effective template's FB2 text in UTF-8, for
    // the Markdown import to take its description from - the template doc.new would use.
    router.add_method("template.xml", [&services](const json&, rpc::RpcContext&) {
        const resources::EffectiveTemplate effective = resources::resolve_template(
            services.layers,
            platform::path_from_utf8(services.settings.get_string("other.templateFolder")));
        std::string bytes;
        try {
            bytes = fb2::read_file_bytes(effective.path);
        } catch (const std::exception&) {
            bytes = fb2::read_file_bytes(services.layers.roots().bundled_resources /
                                         resources::kTemplateFileName);
        }
        std::string name = "utf-8";
        if (const encoding::Bom bom = encoding::detect_bom(bytes); !bom.encoding.empty()) {
            name = bom.encoding;
        } else if (const std::optional<std::string> declared =
                       encoding::normalize_name(encoding::declared_encoding(bytes));
                   declared && encoding::is_supported(*declared)) {
            name = *declared;
        }
        return json{{"xml", encoding::decode_to_utf8(bytes, name).utf8}};
    });

    // Feature 010 (US8, rpc-api "doc.newFromXml"): a new untitled document from FB2 text - the
    // Markdown and EPUB imports' book. Like doc.new it is tied to no file: no recent entry, no
    // position. Feature 012 (SC-010): a big book is read as a job, as doc.open reads one, so that
    // the import's progress moves while the core reads it; the session exists from the start.
    router.add_method("doc.newFromXml", [&services](const json& params, rpc::RpcContext& ctx) {
        std::string xml = rpc::params::string(params, "xml");
        const std::string ui_language = ui_language_setting(services);
        const bool keep_details = rpc::params::boolean_or(params, "keepDetails", false);
        if (xml.size() < kJobThresholdBytes) {
            Opened opened;
            read_new_book(xml, opened, ui_language, keep_details);
            session::DocumentSession& s = services.documents.create();
            json result = new_book_result(opened, s.docId);
            fill_new_session(s, opened);
            return result;
        }
        const std::string doc_id = services.documents.create().docId;
        const std::string job_id =
            ctx.jobs.start([&services, xml = std::move(xml), ui_language, keep_details,
                            doc_id](rpc::JobControl& control) -> json {
                control.progress("read", 0, 100);
                auto opened = std::make_shared<Opened>();
                try {
                    read_new_book(xml, *opened, ui_language, keep_details);
                } catch (...) {
                    on_loop_thread(
                        services,
                        [&services, doc_id] {
                            services.documents.close(doc_id);
                            return 0;
                        },
                        &control);
                    throw;
                }
                control.progress("model", 90, 100);
                json result = new_book_result(*opened, doc_id);
                const bool registered = on_loop_thread(
                    services,
                    [&services, doc_id, opened] {
                        session::DocumentSession* s = services.documents.find(doc_id);
                        if (s == nullptr) {
                            return false;  // closed while loading
                        }
                        fill_new_session(*s, *opened);
                        return true;
                    },
                    &control);
                if (!registered) {
                    throw rpc::RpcError(rpc::codes::kCancelled, "document was closed while loading",
                                        json{{"docId", doc_id}});
                }
                control.progress("done", 100, 100);
                return result;
            });
        return json{{"jobId", job_id}};
    });

    // Feature 010 (US8, D31, rpc-api "import.readMarkdown"): a Markdown file read as text, never
    // written; without `encoding` the text judge decides, or asks through `needsEncoding`.
    router.add_method("import.readMarkdown", [](const json& params, rpc::RpcContext&) {
        constexpr std::uintmax_t kLimit = 128ULL * 1024 * 1024;
        const std::string path = absolute_path(rpc::params::string(params, "path"));
        const fs::path file = platform::path_from_utf8(path);
        std::error_code ec;
        if (!fs::exists(file, ec)) {
            throw io_error(path, "file not found");
        }
        if (const std::uintmax_t size = fs::file_size(file, ec); !ec && size > kLimit) {
            throw rpc::RpcError(rpc::codes::kImportTooLarge, "",
                                json{{"path", path}, {"limit", kLimit}});
        }
        std::string bytes;
        try {
            bytes = fb2::read_file_bytes(file);
        } catch (const fb2::IoFailure& e) {
            throw io_error(e.path, e.reason);
        }
        if (text::looks_binary(bytes)) {
            throw rpc::RpcError(rpc::codes::kImportNotText, "", json{{"path", path}});
        }
        const std::string wanted = rpc::params::string_or(params, "encoding", "");
        if (!wanted.empty()) {
            std::optional<std::string> decoded = text::decode_text(bytes, wanted);
            if (!decoded) {
                throw rpc::invalid_params("unknown encoding", json{{"field", "encoding"}});
            }
            return json{{"text", std::move(*decoded)},
                        {"encoding", wanted},
                        {"encodingSource", "chosen"},
                        {"size", bytes.size()}};
        }
        text::TextReading reading = text::read_text(bytes);
        if (!reading.decided) {
            return json{{"needsEncoding", json{{"candidates", reading.candidates}}}};
        }
        return json{{"text", std::move(reading.utf8)},
                    {"encoding", reading.encoding},
                    {"encodingSource", reading.source},
                    {"size", bytes.size()}};
    });

    router.add_method("doc.open", [&services](const json& params, rpc::RpcContext& ctx) {
        const std::string path = absolute_path(rpc::params::string(params, "path"));
        const bool ephemeral = rpc::params::boolean_or(params, "ephemeral", false);
        const fs::path file = platform::path_from_utf8(path);
        std::error_code ec;
        if (!fs::exists(file, ec)) {
            if (!ephemeral) {
                services.recent.remove(path);  // prune missing files (resource-formats.md §8)
            }
            throw io_error(path, "file not found");
        }
        std::uintmax_t size = fs::file_size(file, ec);
        // Feature 025: detect .fb2ocr projects by extension before archive refusal so damaged
        // .fb2ocr files still route to ocrProject.open with the proper error message.
        {
            std::string ext = platform::utf8_from_path(file.extension());
            std::transform(ext.begin(), ext.end(), ext.begin(),
                           [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
            if (ext == ".fb2ocr") {
                return json{{"ocrProjectDetected", true}, {"path", path}};
            }
        }
        // Feature 009: ZIP archives are read, other archive kinds refused (FR-010 to FR-022).
        refuse_other_archives(file);
        std::optional<std::string> entry;
        if (archive::detect_kind(file) == archive::Kind::zip) {
            if (ocr_project::is_ocr_project_archive(file)) {
                return json{{"ocrProjectDetected", true}, {"path", path}};
            }
            ArchiveChoice choice = choose_entry(path, rpc::params::opt_string(params, "entry"));
            if (choice.package_detected) {
                return json{{"packageDetected", true}, {"path", path}};
            }
            if (!choice.needs_choice.is_null()) {
                return json{{"needsChoice", std::move(choice.needs_choice)}};
            }
            entry = choice.entry;
            size = static_cast<std::uintmax_t>(choice.size);
        }
        std::optional<std::string> force_encoding;
        if (const auto requested = rpc::params::opt_string(params, "encoding");
            requested && !requested->empty()) {
            const auto canonical = encoding::normalize_name(*requested);
            if (!canonical || !encoding::is_supported(*canonical)) {
                throw rpc::invalid_params("unsupported encoding: " + *requested,
                                          json{{"field", "encoding"}});
            }
            force_encoding = *canonical;
        }
        const bool clean_invalid_chars =
            rpc::params::boolean_or(params, "cleanInvalidChars", false);
        const bool recover = rpc::params::boolean_or(params, "recover", false);
        const std::string ui_language = ui_language_setting(services);
        // Ephemeral batch opens always run on a worker thread so parallel batch workers parse,
        // validate, and serialize FB2 files concurrently across CPU cores instead of blocking the
        // single RPC event loop.
        if (!ephemeral && (ec || size < kJobThresholdBytes)) {
            Opened opened = open_document(path, ui_language, nullptr, entry, force_encoding,
                                          clean_invalid_chars, recover);
            return register_session(services, std::move(opened), ephemeral);
        }
        // The session (and its docId) exists from the start; the worker parses and builds the
        // JSON result, the loop thread only moves the data into the session at the end.
        const std::string doc_id = services.documents.create().docId;
        const std::string job_id = ctx.jobs.start([&services, path, doc_id, ui_language, entry,
                                                   force_encoding, clean_invalid_chars, recover,
                                                   ephemeral](rpc::JobControl& control) -> json {
            auto opened = std::make_shared<Opened>();
            try {
                *opened = open_document(path, ui_language, &control, entry, force_encoding,
                                        clean_invalid_chars, recover);
            } catch (...) {
                on_loop_thread(
                    services,
                    [&services, doc_id] {
                        services.documents.close(doc_id);
                        return 0;
                    },
                    &control);
                throw;
            }
            opened->read.document.docId = doc_id;
            json result{
                {"document", loaded_document_json(opened->read.document, opened->filled_in)},
                {"warnings", issues_json(opened->read.warnings)}};
            add_source(result["document"], *opened);
            const bool registered = on_loop_thread(
                services,
                [&services, doc_id, opened, ephemeral] {
                    session::DocumentSession* s = services.documents.find(doc_id);
                    if (s == nullptr) {
                        return false;  // closed while loading
                    }
                    fill_session(services, *s, *opened, ephemeral);
                    return true;
                },
                &control);
            if (!registered) {
                throw rpc::RpcError(rpc::codes::kCancelled, "document was closed while loading",
                                    json{{"docId", doc_id}});
            }
            control.progress("done", 100, 100);
            return result;
        });
        return json{{"jobId", job_id}};
    });

    // Feature 019: headless ephemeral open for batch export workers. Serializes the full Document
    // JSON on the C++ worker thread into services.batch (served once via GET /batch/doc/:docId)
    // so parallel Web Workers fetch and parse the AST off the browser main thread.
    router.add_method("batch.openDoc", [&services](const json& params, rpc::RpcContext& ctx) {
        const std::string path = absolute_path(rpc::params::string(params, "path"));
        const fs::path file = platform::path_from_utf8(path);
        const std::optional<std::string> requested_entry = rpc::params::opt_string(params, "entry");
        const bool clean_invalid_chars =
            rpc::params::boolean_or(params, "cleanInvalidChars", false);
        const bool recover = rpc::params::boolean_or(params, "recover", false);
        const std::string ui_language = ui_language_setting(services);

        const std::string doc_id = services.documents.create().docId;
        const std::string job_id =
            ctx.jobs.start([&services, path, file, doc_id, ui_language, requested_entry,
                            clean_invalid_chars, recover](rpc::JobControl& control) -> json {
                auto cleanup_doc = [&services, &doc_id, &control] {
                    services.batch.erase_doc_json(doc_id);
                    on_loop_thread(
                        services,
                        [&services, doc_id] {
                            services.documents.close(doc_id);
                            return 0;
                        },
                        &control);
                };
                auto opened = std::make_shared<Opened>();
                try {
                    std::error_code ec;
                    if (!fs::exists(file, ec)) {
                        throw io_error(path, "file not found");
                    }
                    refuse_other_archives(file);
                    std::optional<std::string> entry = requested_entry;
                    if (archive::detect_kind(file) == archive::Kind::zip) {
                        ArchiveChoice choice = choose_entry(path, requested_entry);
                        if (!choice.needs_choice.is_null()) {
                            throw rpc::RpcError(rpc::codes::kArchiveEntryMissing,
                                                "archive requires an explicit book entry",
                                                json{{"path", path}});
                        }
                        entry = choice.entry;
                    }
                    *opened = open_document(path, ui_language, &control, entry, std::nullopt,
                                            clean_invalid_chars, recover);
                } catch (...) {
                    cleanup_doc();
                    throw;
                }
                opened->read.document.docId = doc_id;
                json full_doc = loaded_document_json(opened->read.document, opened->filled_in);
                add_source(full_doc, *opened);
                std::string wire = full_doc.dump();
                json description = model::to_json(opened->read.document.description);
                // Extract book-level leading <subtitle> from the main body's opening section so
                // headless batch export workers can format custom %st% filenames without parsing
                // the body AST on the UI thread.
                std::string leading_subtitle;
                if (!opened->read.document.bodies.empty()) {
                    const model::Node* main_body = &opened->read.document.bodies.front();
                    for (const model::Node& body : opened->read.document.bodies) {
                        const auto name = body.attr_string("name");
                        if (!name || name->empty()) {
                            main_body = &body;
                            break;
                        }
                    }
                    const model::Node* first_section = nullptr;
                    for (const model::Node& child : main_body->content) {
                        if (child.type == "section") {
                            first_section = &child;
                            break;
                        }
                    }
                    if (first_section != nullptr) {
                        auto collect_text = [](const auto& self, const model::Node& node,
                                               std::string& out) -> void {
                            if (node.is_text()) {
                                out.append(node.text);
                                return;
                            }
                            for (const model::Node& child : node.content) {
                                self(self, child, out);
                            }
                        };
                        for (const model::Node& child : first_section->content) {
                            if (child.type == "title" || child.type == "epigraph" ||
                                child.type == "image" || child.type == "empty-line" ||
                                child.type == "annotation") {
                                continue;
                            }
                            if (child.type == "subtitle") {
                                std::string raw;
                                collect_text(collect_text, child, raw);
                                std::string collapsed;
                                bool has_alnum = false;
                                bool pending_space = false;
                                for (char32_t cp : unicode::decode_utf8(raw)) {
                                    const bool is_ws = (cp == U' ' || cp == U'\t' || cp == U'\r' ||
                                                        cp == U'\n' || cp == 0x00A0);
                                    if (is_ws) {
                                        if (!collapsed.empty()) {
                                            pending_space = true;
                                        }
                                        continue;
                                    }
                                    if (pending_space) {
                                        collapsed.push_back(' ');
                                        pending_space = false;
                                    }
                                    if (unicode::is_letter(cp) || (cp >= U'0' && cp <= U'9')) {
                                        has_alnum = true;
                                    }
                                    unicode::append_utf8(collapsed, cp);
                                }
                                if (has_alnum) {
                                    leading_subtitle = std::move(collapsed);
                                    break;
                                }
                                continue;
                            }
                            break;
                        }
                    }
                }
                const std::size_t binary_count = opened->read.document.binaries.size();
                json warnings = issues_json(opened->read.warnings);
                // Store before registering so the HTTP route is ready immediately upon job.done.
                services.batch.store_doc_json(doc_id, std::move(wire));
                const bool registered = on_loop_thread(
                    services,
                    [&services, doc_id, opened] {
                        session::DocumentSession* s = services.documents.find(doc_id);
                        if (s == nullptr) {
                            return false;
                        }
                        fill_session(services, *s, *opened, true);
                        return true;
                    },
                    &control);
                if (!registered) {
                    services.batch.erase_doc_json(doc_id);
                    throw rpc::RpcError(rpc::codes::kCancelled, "document was closed while loading",
                                        json{{"docId", doc_id}});
                }
                control.progress("done", 100, 100);
                json result{{"docId", doc_id},
                            {"description", std::move(description)},
                            {"binaryCount", binary_count},
                            {"warnings", std::move(warnings)}};
                if (!leading_subtitle.empty()) {
                    result["subtitle"] = std::move(leading_subtitle);
                }
                return result;
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("doc.encodingPreview", [](const json& params, rpc::RpcContext&) {
        const std::string path = absolute_path(rpc::params::string(params, "path"));
        const fs::path file = platform::path_from_utf8(path);
        const std::string requested = rpc::params::string(params, "encoding");
        const auto canonical = encoding::normalize_name(requested);
        if (!canonical || !encoding::is_supported(*canonical)) {
            throw rpc::invalid_params("unsupported encoding: " + requested,
                                      json{{"field", "encoding"}});
        }
        const bool clean_invalid = rpc::params::boolean_or(params, "cleanInvalidChars", false);
        const auto entry = rpc::params::opt_string(params, "entry");
        // Read slightly past preview_encoding_bytes()'s 512 KiB window so it can detect truncation
        // and avoid splitting a multi-byte UTF-8 sequence at the boundary.
        constexpr std::size_t kPreviewBytes = 512 * 1024 + 4;
        std::string sample;
        if (entry && !entry->empty()) {
            sample = archive_book_bytes(path, *entry);
            if (sample.size() > kPreviewBytes) {
                sample.resize(kPreviewBytes);
            }
        } else {
            std::ifstream in(file, std::ios::binary);
            if (!in) {
                throw io_error(path, "cannot open file for preview");
            }
            sample.resize(kPreviewBytes);
            in.read(sample.data(), static_cast<std::streamsize>(sample.size()));
            sample.resize(static_cast<std::size_t>(in.gcount()));
        }
        const fb2::EncodingPreview preview =
            fb2::preview_encoding_bytes(sample, *canonical, clean_invalid);
        return json{{"blocks", preview.blocks},
                    {"initialBlock", preview.initial_block},
                    {"undecodableCount", preview.undecodable_count},
                    {"invalidCharCount", preview.invalid_char_count}};
    });

    router.add_method("doc.openSource", [&services](const json& params, rpc::RpcContext&) {
        const std::string path = absolute_path(rpc::params::string(params, "path"));
        const fs::path file = platform::path_from_utf8(path);
        fb2::SourceText source;
        std::optional<std::string> entry;
        refuse_other_archives(file);
        if (archive::detect_kind(file) == archive::Kind::zip) {
            ArchiveChoice choice = choose_entry(path, rpc::params::opt_string(params, "entry"));
            if (!choice.needs_choice.is_null()) {
                return json{{"needsChoice", std::move(choice.needs_choice)}};
            }
            entry = choice.entry;
        }
        try {
            source = entry ? fb2::read_source_bytes(archive_book_bytes(path, *entry))
                           : fb2::read_source(file);
        } catch (const fb2::NotFictionBookFailure& e) {
            throw not_fictionbook(path, e.reason);
        } catch (const fb2::IoFailure& e) {
            services.recent.remove(path);
            throw io_error(e.path, e.reason);
        }
        session::DocumentSession& s = services.documents.create();
        s.path = path;
        s.archiveEntry = entry;
        s.fileKind = file_kind_of(entry ? *entry : path);
        s.sourceEncoding = source.encoding;
        s.schemaHint = model::SchemaHint::unknown;
        s.sourceOnly = source.error.has_value();
        const platform::FileStamp stamp = platform::stamp_of(file);
        if (stamp.exists) {
            s.lastKnownMtime = stamp.mtime;
            s.lastKnownSize = stamp.size;
        }
        // A Source-only session takes no Body caret (FR-101): no position is loaded.
        services.recent.touch(path, entry);
        json result{{"docId", s.docId},
                    {"text", source.text},
                    {"encoding", source.encoding},
                    {"warnings", issues_json(source.warnings)}};
        if (entry) {
            result["source"] = json{{"archive", path}, {"entry", *entry}};
        }
        if (source.error) {
            result["error"] = json{{"line", source.error->line},
                                   {"column", source.error->column},
                                   {"message", source.error->message}};
        }
        return result;
    });

    router.add_method("doc.readDescription", [&services](const json& params, rpc::RpcContext& ctx) {
        const std::string target_id = rpc::params::string(params, "docId");
        services.documents.require(target_id);
        const std::string path = absolute_path(rpc::params::string(params, "path"));
        const fs::path file = platform::path_from_utf8(path);
        std::error_code ec;
        if (!fs::exists(file, ec)) {
            // Unlike doc.open, a missing source prunes nothing: it was never a recent file.
            throw io_error(path, "file not found");
        }
        std::uintmax_t size = fs::file_size(file, ec);
        refuse_other_archives(file);
        std::optional<std::string> entry;
        if (archive::detect_kind(file) == archive::Kind::zip) {
            // Inspect .fb2/.fbd entries directly (without Package mode routing) so descriptions
            // can be imported from both FB2 ZIP archives and FBD ZIP packages.
            ArchiveChoice choice = choose_entry(path, rpc::params::opt_string(params, "entry"),
                                                /*detect_package=*/false);
            if (!choice.needs_choice.is_null()) {
                return json{{"needsChoice", std::move(choice.needs_choice)}};
            }
            entry = choice.entry;
            size = static_cast<std::uintmax_t>(choice.size);
        }
        const std::string ui_language = ui_language_setting(services);
        if (ec || size < kJobThresholdBytes) {
            ReadDescription read = read_description(path, ui_language, nullptr, entry);
            return register_import(services, target_id, read);
        }
        // Open's job: the worker parses, the loop thread registers the hidden session at
        // the end - a cancellation before that leaves nothing behind, one that arrives
        // while the session is being registered takes it down again.
        const std::string job_id = ctx.jobs.start(
            [&services, path, target_id, ui_language, entry](rpc::JobControl& control) -> json {
                auto read = std::make_shared<ReadDescription>(
                    read_description(path, ui_language, &control, entry));
                control.check_cancelled();
                json result = on_loop_thread(
                    services,
                    [&services, target_id, read] {
                        return register_import(services, target_id, *read);
                    },
                    &control);
                if (control.cancelled()) {
                    const std::string import_id = result["importId"];
                    on_loop_thread(services, [&services, import_id] {
                        close_import(services, import_id);
                        return 0;
                    });
                    control.check_cancelled();
                }
                control.progress("done", 100, 100);
                return result;
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("doc.close", [&services](const json& params, rpc::RpcContext&) {
        const std::string doc_id = rpc::params::string(params, "docId");
        services.batch.erase_doc_json(doc_id);
        if (services.watcher) {
            services.watcher->unwatch(doc_id);
        }
        // An import session's previews (the dialog's cover picture) go with it (feature 004).
        services.previews.invalidate_prefix(doc_id + "/");
        if (!services.documents.close(doc_id)) {
            throw rpc::RpcError(rpc::codes::kDocNotFound, "", json{{"docId", doc_id}});
        }
        return json::object();
    });

    router.add_method("doc.toXml", [&services](const json& params, rpc::RpcContext&) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        model::Document doc = document_param(params);
        fb2::WriteOptions options;
        options.elide_binaries = rpc::params::boolean_or(params, "elideBinaries", false);
        options.positions = rpc::params::boolean_or(params, "positions", false);
        options.xlink_prefix = s.xlinkPrefix;
        options.encoding = document_encoding(services, s);
        update_reference_counts(doc, *s.binaries);
        fb2::WriteResult written = fb2::write_document(doc, s.binaries.get(), options);
        json result{{"text", written.text}};
        if (written.positions) {
            // Feature 004 US7: the map of this text becomes the session's current one.
            result["serial"] =
                s.record_positions(std::move(*written.positions), std::move(written.text));
        }
        // The received document is the model the Source text was made from: the base of the
        // next doc.fromXml's remap and the fallback document of doc.save / doc.validate
        // (requester decision 2026-10-20, research R2.1).
        s.snapshot = std::move(doc);
        return result;
    });

    router.add_method("doc.fromXml", [&services](const json& params, rpc::RpcContext&) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        std::string text = rpc::params::string(params, "text");
        const bool positions = rpc::params::boolean_or(params, "positions", false);
        auto store = std::make_shared<BinaryStore>();
        fb2::ReadOptions options;
        options.force_encoding = "utf-8";
        options.file_kind = s.fileKind;
        options.placeholder_source = s.binaries.get();
        options.record_positions = positions;
        fb2::ReadResult read;
        try {
            read = fb2::read_bytes(text, *store, s.ids, options, s.path.value_or(""));
        } catch (const fb2::ParseFailure& e) {
            throw parse_error(e.error);  // the session, its map included, stays as it was
        }
        model::Document& doc = read.document;
        doc.docId = s.docId;
        doc.path = s.path;
        doc.fileKind = s.fileKind;
        doc.sourceEncoding = s.sourceEncoding;
        const std::vector<std::string> filled_in = model::fill_in_document_details(
            doc, model::details_context_now(false, ui_language_setting(services)));
        json result{{"document", nullptr}, {"warnings", issues_json(read.warnings)}};
        if (s.snapshot) {
            result["remap"] = model::build_remap(*s.snapshot, doc).to_json();
        }
        s.binaries = std::move(store);
        s.xlinkPrefix = read.xlink_prefix;
        s.schemaHint = doc.schemaHint;
        s.sourceOnly = false;
        s.snapshot = doc;
        // Feature 004 US7: the map of the parsed text against the new ids - or none, since
        // the ids a previous map named are gone.
        if (read.positions) {
            result["serial"] = s.record_positions(std::move(*read.positions), std::move(text));
        } else {
            s.positionMap.reset();
        }
        result["document"] = loaded_document_json(doc, filled_in);
        // Feature 009 (D8, FR-016): a book from a ZIP archive stays one when its text is parsed
        // back, so every save still goes through Save As.
        if (s.archiveEntry && s.path) {
            result["document"]["source"] = json{{"archive", *s.path}, {"entry", *s.archiveEntry}};
        }
        return result;
    });

    // Feature 004 US7 (rpc-api §3.2): Body <-> Source positions through the session's current
    // position map; no side effects. The parameter shapes are checked before the serial, the
    // source offsets against the text's length after it.
    router.add_method("doc.mapPositions", [&services](const json& params, rpc::RpcContext&) {
        const auto started = std::chrono::steady_clock::now();
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        const json* serial_param = rpc::params::opt_field(params, "serial");
        if (serial_param == nullptr || !serial_param->is_number_integer() ||
            serial_param->get<std::int64_t>() < 0) {
            throw rpc::invalid_params("serial must be a non-negative integer",
                                      json{{"field", "serial"}});
        }
        const json* to_source = rpc::params::opt_field(params, "toSource");
        const json* to_model = rpc::params::opt_field(params, "toModel");
        if (to_source == nullptr && to_model == nullptr) {
            throw rpc::invalid_params("toSource or toModel is required",
                                      json{{"field", "toSource"}});
        }
        std::vector<fb2::ModelPoint> points;
        if (to_source != nullptr) {
            if (!to_source->is_array()) {
                throw rpc::invalid_params("toSource must be an array of {nodeId, offset}",
                                          json{{"field", "toSource"}});
            }
            for (const json& item : *to_source) {
                const json* node_id =
                    item.is_object() ? rpc::params::opt_field(item, "nodeId") : nullptr;
                const json* offset =
                    item.is_object() ? rpc::params::opt_field(item, "offset") : nullptr;
                if (node_id == nullptr || !node_id->is_string() ||
                    (offset != nullptr &&
                     (!offset->is_number_integer() || offset->get<std::int64_t>() < 0))) {
                    throw rpc::invalid_params(
                        "toSource items must be {nodeId: string, offset: non-negative integer}",
                        json{{"field", "toSource"}});
                }
                points.push_back(fb2::ModelPoint{
                    node_id->get<std::string>(),
                    offset == nullptr ? std::size_t{0} : offset->get<std::size_t>()});
            }
        }
        std::vector<std::int64_t> offsets;
        if (to_model != nullptr) {
            if (!to_model->is_array()) {
                throw rpc::invalid_params("toModel must be an array of source offsets",
                                          json{{"field", "toModel"}});
            }
            for (const json& item : *to_model) {
                if (!item.is_number_integer()) {
                    throw rpc::invalid_params("toModel items must be integers",
                                              json{{"field", "toModel"}});
                }
                offsets.push_back(item.get<std::int64_t>());
            }
        }
        const std::uint64_t serial = serial_param->get<std::uint64_t>();
        if (!s.positionMap || s.positionMap->serial != serial) {
            throw rpc::RpcError(rpc::codes::kDocPositionsStale, "",
                                json{{"docId", s.docId}, {"serial", serial}});
        }
        const fb2::PositionMap& map = *s.positionMap;
        for (const std::int64_t offset : offsets) {
            if (offset < 0 || static_cast<std::uint64_t>(offset) > map.length16) {
                throw rpc::invalid_params("toModel offsets must lie within the text",
                                          json{{"field", "toModel"}});
            }
        }
        json source_out = json::array();
        for (const fb2::ModelPoint& point : points) {
            const auto resolved = fb2::resolve_to_source(map, point);
            source_out.push_back(resolved ? json(*resolved) : json(nullptr));
        }
        json model_out = json::array();
        for (const std::int64_t offset : offsets) {
            const auto resolved = fb2::resolve_to_model(map, static_cast<std::size_t>(offset));
            model_out.push_back(
                resolved ? json{{"nodeId", resolved->nodeId}, {"offset", resolved->offset}}
                         : json(nullptr));
        }
        const auto elapsed = std::chrono::steady_clock::now() - started;
        const double duration_ms =
            static_cast<double>(
                std::chrono::duration_cast<std::chrono::microseconds>(elapsed).count()) /
            1000.0;
        return json{{"toSource", std::move(source_out)},
                    {"toModel", std::move(model_out)},
                    {"durationMs", duration_ms}};
    });

    // The Today button's date text (feature 003 FR-050): the same function that fills in the
    // date of a loaded document, so both write the system's regional long date.
    router.add_method("doc.formatDate", [&services](const json& params, rpc::RpcContext&) {
        const std::string value = rpc::params::string(params, "value");
        const std::optional<CalendarDate> date = parse_calendar_date(value);
        if (!date) {
            throw rpc::invalid_params("value must be a calendar date as YYYY-MM-DD",
                                      json{{"field", "value"}});
        }
        return json{{"text", platform::format_long_date(date->year, date->month, date->day,
                                                        resolved_ui_language(services))}};
    });

    router.add_method("doc.save", [&services](const json& params, rpc::RpcContext& ctx) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        SaveRequest request;
        request.doc_id = s.docId;
        if (rpc::params::opt_field(params, "document") != nullptr) {
            request.document = document_param(params);
        } else if (auto text = rpc::params::opt_string(params, "text")) {
            request.text = *text;
        } else if (s.snapshot) {
            request.document = *s.snapshot;
        } else {
            throw rpc::invalid_params("document or text is required", json{{"field", "document"}});
        }
        const auto path = rpc::params::opt_string(params, "path");
        const auto archive_param = params.find("archive");
        const bool zip_save = archive_param != params.end() && !archive_param->is_null();
        if (path && !path->empty()) {
            request.path = absolute_path(*path);
            // Never over the archive a book came from as a plain file (D8, FR-016): only a ZIP
            // save may replace it, which the UI proposes when the archive held only this book.
            std::error_code same_ec;
            if (s.archiveEntry && s.path && !zip_save &&
                (request.path == *s.path ||
                 std::filesystem::equivalent(platform::path_from_utf8(request.path),
                                             platform::path_from_utf8(*s.path), same_ec))) {
                throw rpc::invalid_params("a book from a ZIP archive is saved through Save As",
                                          json{{"field", "path"}});
            }
        } else if (s.archiveEntry) {
            // Never back into the archive a book came from (D8, FR-016): its saves name a file.
            throw rpc::invalid_params("a book from a ZIP archive is saved through Save As",
                                      json{{"field", "path"}});
        } else if (s.path) {
            request.path = *s.path;
        } else {
            throw rpc::invalid_params("path is required for a new document",
                                      json{{"field", "path"}});
        }
        request.encoding =
            effective_encoding(services, s, rpc::params::opt_string(params, "encoding"));
        request.force = rpc::params::boolean_or(params, "force", false);
        request.backup = rpc::params::boolean_or(params, "backup", false);
        request.ephemeral = rpc::params::boolean_or(params, "ephemeral", false);
        if (const auto it = params.find("archive"); it != params.end() && !it->is_null()) {
            const auto name = it->is_object() ? it->find("entryName") : it->end();
            if (!it->is_object() || name == it->end() || !name->is_string() ||
                name->get<std::string>().empty()) {
                throw rpc::invalid_params("archive.entryName is required",
                                          json{{"field", "archive.entryName"}});
            }
            request.archive_entry = name->get<std::string>();
        }
        request.xlink_prefix = s.xlinkPrefix;
        request.store = s.binaries;
        request.policy = services.conversion_policy();

        const std::uintmax_t estimate =
            static_cast<std::uintmax_t>(s.binaries->total_bytes()) +
            (request.text ? request.text->size() : static_cast<std::size_t>(0));
        const bool big =
            request.ephemeral || estimate >= kJobThresholdBytes ||
            (request.document && approximate_size(*request.document) >= kJobThresholdBytes);
        if (!big) {
            return perform_save(services, request, nullptr);
        }
        auto shared = std::make_shared<SaveRequest>(std::move(request));
        const std::string job_id = ctx.jobs.start([&services, shared](rpc::JobControl& control) {
            return perform_save(services, *shared, &control);
        });
        return json{{"jobId", job_id}};
    });

    router.add_method(
        "doc.exportDescription", [&services](const json& params, rpc::RpcContext& ctx) {
            session::DocumentSession& s =
                services.documents.require(rpc::params::string(params, "docId"));
            const std::string given = rpc::params::string(params, "path");
            if (given.empty()) {
                throw rpc::invalid_params("path is required", json{{"field", "path"}});
            }
            model::Document received = document_param(params);
            const std::string path = absolute_path(given);
            // The open document's own file is refused by the platform's file identity (letter
            // case, short names, symbolic links all count) before validation and before anything
            // is written: the book's text would be lost under it (FR-040). A target that does not
            // exist yet cannot be the open file.
            if (s.path) {
                std::error_code ec;
                if (fs::equivalent(platform::path_from_utf8(path),
                                   platform::path_from_utf8(*s.path), ec)) {
                    throw rpc::RpcError(rpc::codes::kDocSameAsOpenFile, "", json{{"path", path}});
                }
            }
            ExportRequest request;
            request.document = exported_document(std::move(received), s.ids);
            request.path = path;
            request.force = rpc::params::boolean_or(params, "force", false);
            request.xlink_prefix = s.xlinkPrefix;
            request.store = s.binaries;
            request.policy = services.conversion_policy();
            // Save's threshold on the session's store: the copy is taken from it in the job.
            if (static_cast<std::uintmax_t>(s.binaries->total_bytes()) < kJobThresholdBytes) {
                return perform_export(request, nullptr);
            }
            auto shared = std::make_shared<ExportRequest>(std::move(request));
            const std::string job_id = ctx.jobs.start(
                [shared](rpc::JobControl& control) { return perform_export(*shared, &control); });
            return json{{"jobId", job_id}};
        });

    router.add_method("doc.validate", [&services](const json& params, rpc::RpcContext& ctx) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        const std::string xlink = s.xlinkPrefix;
        std::shared_ptr<BinaryStore> store = s.binaries;
        const std::vector<model::ValidationIssue> open_warnings = s.openWarnings;
        const auto with_open_warnings = [](model::ValidationReport report,
                                           const std::vector<model::ValidationIssue>& extra) {
            if (!extra.empty()) {
                report.issues.insert(report.issues.end(), extra.begin(), extra.end());
                validation::finalize_report(report);
            }
            return report;
        };
        if (auto text = rpc::params::opt_string(params, "text")) {
            if (text->size() < kJobThresholdBytes) {
                return model::to_json(with_open_warnings(
                    validate_text_with_model(*text, store, xlink), open_warnings));
            }
            auto shared = std::make_shared<std::string>(std::move(*text));
            const std::string job_id =
                ctx.jobs.start([shared, store, xlink, open_warnings,
                                with_open_warnings](rpc::JobControl& control) {
                    control.progress("validate", 0, 100);
                    return model::to_json(with_open_warnings(
                        validate_text_with_model(*shared, store, xlink), open_warnings));
                });
            return json{{"jobId", job_id}};
        }
        model::Document doc;
        if (rpc::params::opt_field(params, "document") != nullptr) {
            doc = document_param(params);
        } else if (s.snapshot) {
            doc = *s.snapshot;
        } else {
            throw rpc::invalid_params("document or text is required", json{{"field", "document"}});
        }
        const bool big = static_cast<std::uintmax_t>(store->total_bytes()) >= kJobThresholdBytes ||
                         approximate_size(doc) >= kJobThresholdBytes;
        if (!big) {
            update_reference_counts(doc, *store);
            return model::to_json(with_open_warnings(
                validation::validate_document(doc, store.get(), xlink), open_warnings));
        }
        auto shared = std::make_shared<model::Document>(std::move(doc));
        const std::string job_id = ctx.jobs.start(
            [shared, store, xlink, open_warnings, with_open_warnings](rpc::JobControl& control) {
                control.progress("validate", 0, 100);
                update_reference_counts(*shared, *store);
                return model::to_json(with_open_warnings(
                    validation::validate_document(*shared, store.get(), xlink), open_warnings));
            });
        return json{{"jobId", job_id}};
    });

    router.add_method("doc.recent", [&services](const json&, rpc::RpcContext&) {
        json out = json::array();
        for (const auto& item : services.recent.items()) {
            json j = settings::to_json(item);
            std::error_code ec;
            j["exists"] = fs::exists(platform::path_from_utf8(item.path), ec);
            out.push_back(std::move(j));
        }
        return out;
    });

    router.add_method("doc.clearRecent", [&services](const json&, rpc::RpcContext&) {
        services.recent.clear();
        return json::object();
    });

    router.add_method("doc.position", [&services](const json& params, rpc::RpcContext&) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        if (const json* position = rpc::params::opt_field(params, "position")) {
            if (!position->is_object()) {
                throw rpc::invalid_params("position must be {path, offset}",
                                          json{{"field", "position"}});
            }
            const json* path = rpc::params::opt_field(*position, "path");
            if (path == nullptr || !path->is_string() ||
                !settings::is_position_path(path->get<std::string>())) {
                throw rpc::invalid_params(
                    "position.path must be a structural path under body[n], "
                    "title-info/annotation[1] or document-info/history[1]",
                    json{{"field", "position.path"}});
            }
            const json* offset = rpc::params::opt_field(*position, "offset");
            if (offset == nullptr || !offset->is_number_integer() ||
                offset->get<std::int64_t>() < 0) {
                throw rpc::invalid_params("position.offset must be an integer >= 0",
                                          json{{"field", "position.offset"}});
            }
            const auto parsed = settings::position_from_json(*position);
            if (!parsed) {
                throw rpc::invalid_params("position must be {path, offset}",
                                          json{{"field", "position"}});
            }
            s.position = parsed;
            s.aliasCaret.reset();
            record_position(services, s);
        }
        return position_result(services, s);
    });

    // Deprecated since feature 004 (rpc-api §3.2 "doc - deprecated"): the 1.x caret shape as
    // an alias of doc.position, converted through the session snapshot - the only model the
    // core has, exact for the document as loaded. Removed with apiVersion 2.
    router.add_method("doc.caret", [&services](const json& params, rpc::RpcContext&) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        if (const json* caret = rpc::params::opt_field(params, "caret")) {
            const auto parsed = settings::caret_from_json(*caret);
            if (!parsed) {
                throw rpc::invalid_params("caret must be {view, nodeId?, offset?, line?, column?}",
                                          json{{"field", "caret"}});
            }
            std::string path;
            if (parsed->view == "body" && !parsed->nodeId.empty() && s.snapshot) {
                path = model::node_path(*s.snapshot, parsed->nodeId);
            }
            if (!path.empty()) {
                // A Body caret the snapshot knows: recorded as doc.position would record it.
                s.position = settings::Position{path, std::max(0, parsed->offset)};
                s.aliasCaret.reset();
                record_position(services, s);
            } else {
                // Another view's caret or an unknown node: the session only, never the record.
                s.aliasCaret = parsed;
            }
        }
        json result = json::object();
        if (!restore_position_enabled(services)) {
            return result;
        }
        if (s.aliasCaret) {
            result["caret"] = settings::to_json(*s.aliasCaret);
        } else if (s.position && s.snapshot) {
            if (const auto node_id = model::node_id_at_path(*s.snapshot, s.position->path);
                node_id && !node_id->empty()) {
                result["caret"] =
                    settings::to_json(settings::Caret{"body", *node_id, s.position->offset});
            }
        }
        return result;
    });

    router.add_method("doc.watch", [&services](const json& params, rpc::RpcContext&) {
        session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        const bool enabled = rpc::params::boolean_or(params, "enabled", true);
        if (enabled) {
            if (!s.path) {
                throw rpc::invalid_params("document has no file to watch",
                                          json{{"field", "docId"}});
            }
            file_watcher(services).watch(s.docId, platform::path_from_utf8(*s.path));
            s.watching = true;
        } else {
            if (services.watcher) {
                services.watcher->unwatch(s.docId);
            }
            s.watching = false;
        }
        return json::object();
    });

    register_fragment_handlers(router, services);
}

/* ----------------------------------------------------------------------------------------- */
/* Fragments (feature 005, the AI assistant - rpc-api.md §3.2 of the feature)                */
/* ----------------------------------------------------------------------------------------- */

namespace {

// doc.fragmentFromXml: the largest `xml` accepted.
constexpr std::size_t kFragmentXmlLimitBytes = 16 * 1024 * 1024;

// The elements a fragment may be parsed under (rpc-api §3.2 of feature 005): the containers
// of the body tree - never FictionBook, description, binary or stylesheet.
bool is_fragment_parent(const std::string& element) {
    static const char* const kParents[] = {
        "body", "section", "title",    "epigraph",    "annotation", "history",
        "cite", "poem",    "stanza",   "table",       "tr",         "td",
        "th",   "p",       "subtitle", "text-author", "v",          "date"};
    return std::any_of(std::begin(kParents), std::end(kParents),
                       [&](const char* name) { return element == name; });
}

// doc.fragmentToXml's nodeIds form: appends the listed nodes of `node`'s subtree in document
// order - a listed node once, as a whole, so an id nested inside a listed ancestor is covered
// by the ancestor (`inside`) - and records every listed id met in `found`.
void collect_listed_nodes(const model::Node& node, const std::set<std::string>& wanted,
                          std::set<std::string>& found, std::vector<model::Node>& out,
                          bool inside) {
    const std::string id = node.node_id();
    const bool listed = !id.empty() && wanted.count(id) != 0;
    if (listed) {
        found.insert(id);
        if (!inside) {
            out.push_back(node);
        }
    }
    for (const model::Node& child : node.content) {
        collect_listed_nodes(child, wanted, found, out, inside || listed);
    }
}

// The roots of a document in the writer's output order: the description's annotation,
// src-title-info annotation and history, the outputs, the bodies and the extras.
void collect_listed_nodes(const model::Document& doc, const std::set<std::string>& wanted,
                          std::set<std::string>& found, std::vector<model::Node>& out) {
    const auto visit = [&](const model::Node& root) {
        collect_listed_nodes(root, wanted, found, out, false);
    };
    if (doc.description.titleInfo.annotation) {
        visit(*doc.description.titleInfo.annotation);
    }
    if (doc.description.srcTitleInfo && doc.description.srcTitleInfo->annotation) {
        visit(*doc.description.srcTitleInfo->annotation);
    }
    if (doc.description.documentInfo.history) {
        visit(*doc.description.documentInfo.history);
    }
    for (const model::Node& output : doc.description.outputs) {
        visit(output);
    }
    for (const model::Node& body : doc.bodies) {
        visit(body);
    }
    for (const model::Node& extra : doc.extras) {
        visit(extra);
    }
}

// A fragment is inline content or block content, never both (the writer takes the first
// node's kind for the whole list).
void require_unmixed(const std::vector<model::Node>& nodes, const char* field) {
    if (nodes.empty()) {
        return;
    }
    const bool inline_fragment = fb2::is_inline_node(nodes.front());
    for (const model::Node& node : nodes) {
        if (fb2::is_inline_node(node) != inline_fragment) {
            throw rpc::invalid_params("a fragment mixes block and inline nodes",
                                      json{{"field", field}});
        }
    }
}

// doc.fragmentToXml's `nodes` form: the nodes as the UI holds them (document-model JSON).
std::vector<model::Node> nodes_param(const json& nodes) {
    if (!nodes.is_array()) {
        throw rpc::invalid_params("nodes must be an array of nodes", json{{"field", "nodes"}});
    }
    std::vector<model::Node> out;
    out.reserve(nodes.size());
    for (const json& j : nodes) {
        try {
            out.push_back(model::node_from_json(j));
        } catch (const model::CodecError& e) {
            throw rpc::invalid_params("nodes: " + e.detail, json{{"field", "nodes"}});
        }
    }
    require_unmixed(out, "nodes");
    return out;
}

// doc.fragmentToXml's `nodeIds` form, resolved in `doc`.
std::vector<model::Node> nodes_by_id(const json& ids, const model::Document& doc) {
    if (!ids.is_array()) {
        throw rpc::invalid_params("nodeIds must be an array of node ids",
                                  json{{"field", "nodeIds"}});
    }
    std::vector<std::string> listed;
    std::set<std::string> wanted;
    for (const json& id : ids) {
        if (!id.is_string() || id.get<std::string>().empty()) {
            throw rpc::invalid_params("nodeIds must be non-empty strings",
                                      json{{"field", "nodeIds"}});
        }
        listed.push_back(id.get<std::string>());
        wanted.insert(listed.back());
    }
    std::set<std::string> found;
    std::vector<model::Node> out;
    collect_listed_nodes(doc, wanted, found, out);
    for (const std::string& id : listed) {
        if (found.count(id) == 0) {
            throw rpc::invalid_params("unknown node id " + id,
                                      json{{"field", "nodeIds"}, {"nodeId", id}});
        }
    }
    require_unmixed(out, "nodeIds");
    return out;
}

}  // namespace

void register_fragment_handlers(rpc::RpcRouter& router, Services& services) {
    // The writer's text of the given nodes; never a job, nothing of the session changes - a
    // `document` given here does not become the snapshot (unlike doc.toXml).
    router.add_method("doc.fragmentToXml", [&services](const json& params, rpc::RpcContext&) {
        const session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        const json* nodes = rpc::params::opt_field(params, "nodes");
        const json* node_ids = rpc::params::opt_field(params, "nodeIds");
        if ((nodes == nullptr) == (node_ids == nullptr)) {
            throw rpc::invalid_params("exactly one of nodes and nodeIds is required",
                                      json{{"field", "nodes"}});
        }
        std::vector<model::Node> fragment;
        if (nodes != nullptr) {
            fragment = nodes_param(*nodes);
        } else if (rpc::params::opt_field(params, "document") != nullptr) {
            fragment = nodes_by_id(*node_ids, document_param(params));
        } else if (s.snapshot && !s.sourceOnly) {
            fragment = nodes_by_id(*node_ids, *s.snapshot);
        } else {
            // A Source-only session has no model to take nodes from.
            throw rpc::RpcError(rpc::codes::kDocSourceMalformed, "", json{{"docId", s.docId}});
        }
        fb2::FragmentOptions options;
        options.xlink_prefix = s.xlinkPrefix;
        return json{{"xml", fb2::write_fragment(fragment, options)}};
    });

    // The reader's nodes of an XML fragment parsed as the children of `parent`, without node
    // ids (the UI assigns its own); 1001 / 1201 are the model's mistakes, fed back and not
    // logged (rpc_router.cpp is_expected_outcome). Never a job, nothing of the session changes.
    router.add_method("doc.fragmentFromXml", [&services](const json& params, rpc::RpcContext&) {
        const session::DocumentSession& s =
            services.documents.require(rpc::params::string(params, "docId"));
        const std::string xml = rpc::params::string(params, "xml");
        if (xml.size() > kFragmentXmlLimitBytes) {
            throw rpc::invalid_params("xml is larger than 16 MiB", json{{"field", "xml"}});
        }
        const json& parent = rpc::params::object_field(params, "parent");
        const std::optional<std::string> element = rpc::params::opt_string(parent, "element");
        const std::optional<std::string> node_id = rpc::params::opt_string(parent, "nodeId");
        if (element.has_value() == node_id.has_value()) {
            throw rpc::invalid_params("parent must name an element or a nodeId",
                                      json{{"field", "parent"}});
        }
        std::string parent_element;
        if (element) {
            if (!is_fragment_parent(*element)) {
                throw rpc::invalid_params("parent.element cannot hold a fragment",
                                          json{{"field", "parent.element"}});
            }
            parent_element = *element;
        } else {
            const model::Node* node =
                s.snapshot && !s.sourceOnly ? model::find_node(*s.snapshot, *node_id) : nullptr;
            if (node == nullptr || !is_fragment_parent(node->type)) {
                throw rpc::invalid_params("parent.nodeId is not a node of the session's snapshot",
                                          json{{"field", "parent.nodeId"}});
            }
            parent_element = node->type;
        }
        fb2::FragmentResult parsed;
        try {
            parsed = fb2::read_fragment(xml, parent_element);
        } catch (const fb2::FragmentNotAllowed& e) {
            throw rpc::RpcError(rpc::codes::kAiFragmentNotAllowed, "",
                                json{{"element", e.element}, {"parent", e.parent}});
        } catch (const fb2::ParseFailure& e) {
            throw parse_error(e.error);
        } catch (const fb2::IoFailure& e) {
            throw io_error(e.path, e.reason);
        }
        json nodes = json::array();
        for (const model::Node& node : parsed.nodes) {
            nodes.push_back(model::to_json(node));
        }
        return json{{"nodes", std::move(nodes)},
                    {"inline", parsed.is_inline},
                    {"warnings", issues_json(parsed.warnings)}};
    });
}

// Feature 017 (D13, DP-4): the book's FBD, as doc.exportDescription writes it - forced, the book's
// validity having been confirmed before the export - for the TXT export's ZIP archive.
void write_description_file(Services& services, const std::string& doc_id, const json& params,
                            const std::string& path) {
    session::DocumentSession& s = services.documents.require(doc_id);
    model::Document doc;
    if (params.contains("document")) {
        doc = document_param(params);
    } else if (s.snapshot) {
        doc = *s.snapshot;
    } else {
        throw rpc::invalid_params("document: missing and session has no snapshot",
                                  json{{"field", "document"}});
    }
    ExportRequest request;
    request.document = exported_document(std::move(doc), s.ids);
    request.path = path;
    request.force = true;
    request.xlink_prefix = s.xlinkPrefix;
    request.store = s.binaries;
    request.policy = services.conversion_policy();
    perform_export(request, nullptr);
}

}  // namespace mfbe::server
