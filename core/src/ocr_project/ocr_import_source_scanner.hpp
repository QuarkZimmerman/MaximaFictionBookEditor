// Feature 026 (T006; data-model.md §1.2, contracts/rpc-api.md §1.2):
// Off-loop scanner for Manual OCR import sources (folder, ZIP archive, or explicit image/PDF files)
// with OS/AppleDouble junk filtering, hostile ZIP path/symlink/encryption checks, and
// case-insensitive same-named companion `.fbd` descriptor discovery.
#pragma once

#include "ocr_project/ocr_project_worker.hpp"

#include <cstdint>
#include <filesystem>
#include <functional>
#include <map>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

namespace mfbe::ocr_project {

struct OcrImportScanError : std::runtime_error {
    OcrImportScanError(std::string reason_, const std::string& detail)
        : std::runtime_error(detail), reason(std::move(reason_)) {}
    // "missing" | "notZip" | "damaged" | "encrypted" | "multiVolume" | "tooManyEntries" |
    // "cancelled"
    std::string reason;
};

struct OcrCompanionFbdCandidate {
    std::string kind;            // "file" | "zipEntry"
    std::string path;            // UTF-8 disk path (.fbd file or .zip archive)
    std::string entry;           // Decoded UTF-8 ZIP entry path (non-empty iff kind == "zipEntry")
    std::string raw_entry_name;  // Exact Central Directory raw bytes key (internal to core)
    std::string name;            // Display filename (e.g., "War_and_Peace.fbd")
};

struct OcrImportCandidate {
    std::string id;             // Stable unique key ("file:<absPath>" or "zip:<absZip>::<entry>")
    std::string kind;           // "image" | "pdf"
    std::string source_kind;    // "file" | "zipEntry"
    std::string path;           // UTF-8 disk path (file or ZIP archive)
    std::string entry;          // Decoded UTF-8 ZIP entry path (iff source_kind == "zipEntry")
    std::string name;           // Basename (e.g., "page_001.png")
    std::string relative_path;  // "/"-separated relative path inside folder/ZIP (or basename)
    std::string extension;      // "PNG" | "JPEG" | "TIFF" | "WEBP" | "BMP" | "PDF"
    std::optional<std::int64_t> mtime_ms;
    std::uint64_t size_bytes = 0;
    std::optional<int> page_count;
    std::optional<InteractivePdfMetadata> pdf_metadata;
    bool needs_password = false;
    bool wrong_password = false;
    bool owner_password = false;
};

struct OcrImportScanResult {
    std::string source_kind;             // "folder" | "zip" | "files"
    std::string source_path;             // Folder path, ZIP path, or first file path
    std::string source_label;            // Human-readable label shown in Add Pages dialog
    std::string suggested_project_name;  // Clean stem for default project/save name
    std::vector<OcrImportCandidate> items;
    int skipped_count = 0;
    std::optional<std::string> gif_rejected_name;
    std::optional<OcrCompanionFbdCandidate> companion_fbd;
};

// Returns true when a ZIP entry path contains path traversal, absolute roots, drive letters, or
// NUL.
bool is_unsafe_import_zip_entry_path(std::string_view entry_path);

// Returns true when an entry is standard OS metadata or macOS AppleDouble junk (silently ignored).
bool is_ocr_import_os_junk(std::string_view relative_path, std::string_view basename);

// Scans a directory on disk (top-level only when `include_subfolders == false`, recursive
// otherwise) for supported image files only plus an optional top-level same-named `<folder>.fbd`
// companion.
OcrImportScanResult scan_ocr_import_folder(const std::filesystem::path& folder_path,
                                           bool include_subfolders,
                                           const std::function<bool()>& is_cancelled = nullptr);

// Scans a `.zip` archive across all nested paths for supported image files only, checking for
// encryption, unsafe entry paths, and symlinks, plus a companion same-named `.fbd`
// (archive-embedded preferred over sibling on disk).
OcrImportScanResult scan_ocr_import_zip(const std::filesystem::path& zip_path,
                                        const std::function<bool()>& is_cancelled = nullptr);

// Inspects an explicit list of image and/or PDF disk files (rejecting GIFs via `gif_rejected_name`,
// inspecting PDF page counts/metadata with optional per-path passwords, and checking for a sibling
// same-named `.fbd` when a PDF is present).
OcrImportScanResult scan_ocr_import_files(
    const std::vector<std::filesystem::path>& file_paths,
    const std::map<std::string, std::string>& pdf_passwords = {},
    const std::function<bool()>& is_cancelled = nullptr);

// Searches for a case-insensitive sibling `<stem>.fbd` in `target_path.parent_path()`.
std::optional<OcrCompanionFbdCandidate> find_sibling_companion_fbd(
    const std::filesystem::path& target_path);

}  // namespace mfbe::ocr_project
