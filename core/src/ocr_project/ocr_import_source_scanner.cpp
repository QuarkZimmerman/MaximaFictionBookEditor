// Feature 026 (T007; research.md DD-3, DD-6; contracts/rpc-api.md §1.2):
// Off-loop scanner for Manual OCR import sources (folder, ZIP archive, and explicit files).
#include "ocr_project/ocr_import_source_scanner.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/case_fold.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cctype>
#include <chrono>
#include <filesystem>
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace mfbe::ocr_project {
namespace {

namespace fs = std::filesystem;

constexpr std::size_t kMaxScannedEntries = 100000;

std::string lower_ascii(std::string_view sv) {
    std::string out(sv);
    std::transform(out.begin(), out.end(), out.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return out;
}

std::string absolute_utf8(const fs::path& p) {
    std::error_code ec;
    const fs::path abs = fs::absolute(p, ec);
    return platform::utf8_from_path(ec ? p : abs.lexically_normal());
}

std::string normalize_slashes(std::string s) {
    std::replace(s.begin(), s.end(), '\\', '/');
    while (!s.empty() && s.front() == '/') {
        s.erase(s.begin());
    }
    return s;
}

std::string basename_of_posix(std::string_view p) {
    const std::size_t slash = p.find_last_of('/');
    return std::string(slash == std::string_view::npos ? p : p.substr(slash + 1));
}

std::string extension_of_name(std::string_view name) {
    const std::size_t dot = name.rfind('.');
    if (dot == std::string_view::npos || dot == 0 || dot + 1 >= name.size()) {
        return {};
    }
    return lower_ascii(name.substr(dot));
}

std::string stem_of_name(std::string_view name) {
    const std::size_t dot = name.rfind('.');
    if (dot == std::string_view::npos || dot == 0) {
        return std::string(name);
    }
    return std::string(name.substr(0, dot));
}

std::optional<std::string> supported_image_badge(std::string_view ext_lower) {
    if (ext_lower == ".png") {
        return std::string("PNG");
    }
    if (ext_lower == ".jpg" || ext_lower == ".jpeg") {
        return std::string("JPEG");
    }
    if (ext_lower == ".tif" || ext_lower == ".tiff") {
        return std::string("TIFF");
    }
    if (ext_lower == ".webp") {
        return std::string("WEBP");
    }
    if (ext_lower == ".bmp") {
        return std::string("BMP");
    }
    return std::nullopt;
}

std::optional<std::int64_t> file_mtime_ms(const fs::path& p) {
    std::error_code ec;
    const auto ftime = fs::last_write_time(p, ec);
    if (ec) {
        return std::nullopt;
    }
    const auto now_file = fs::file_time_type::clock::now();
    const auto now_sys = std::chrono::system_clock::now();
    const auto delta = std::chrono::duration_cast<std::chrono::milliseconds>(ftime - now_file);
    const auto sys_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(now_sys.time_since_epoch()) + delta;
    return static_cast<std::int64_t>(sys_ms.count());
}

std::size_t path_depth(std::string_view rel_path) {
    return static_cast<std::size_t>(std::count(rel_path.begin(), rel_path.end(), '/'));
}

std::string folder_display_name(const fs::path& folder_path) {
    std::error_code ec;
    fs::path norm = fs::absolute(folder_path, ec).lexically_normal();
    if (ec) {
        norm = folder_path.lexically_normal();
    }
    // Strip trailing empty component when path ends in a separator (e.g. "/tmp/scans/").
    while (norm.filename().empty() && norm.has_parent_path() && norm != norm.parent_path()) {
        norm = norm.parent_path();
    }
    const std::string name = platform::utf8_from_path(norm.filename());
    return name.empty() ? platform::utf8_from_path(norm) : name;
}

}  // namespace

bool is_unsafe_import_zip_entry_path(std::string_view entry_path) {
    if (entry_path.empty()) {
        return true;
    }
    if (entry_path.front() == '/' || entry_path.front() == '\\') {
        return true;
    }
    if (entry_path.find('\0') != std::string_view::npos) {
        return true;
    }
    // Reject Windows drive-letter prefixes (e.g. "C:/foo" or "C:\foo").
    if (entry_path.size() >= 2 && std::isalpha(static_cast<unsigned char>(entry_path[0])) != 0 &&
        entry_path[1] == ':') {
        return true;
    }
    std::size_t pos = 0;
    while (pos <= entry_path.size()) {
        std::size_t sep = entry_path.find_first_of("/\\", pos);
        const std::string_view seg = entry_path.substr(
            pos, sep == std::string_view::npos ? std::string_view::npos : sep - pos);
        if (seg == "..") {
            return true;
        }
        if (sep == std::string_view::npos) {
            break;
        }
        pos = sep + 1;
    }
    return false;
}

bool is_ocr_import_os_junk(std::string_view relative_path, std::string_view basename) {
    // Any entry under a __MACOSX directory segment is macOS archive metadata.
    std::size_t pos = 0;
    while (pos <= relative_path.size()) {
        const std::size_t sep = relative_path.find_first_of("/\\", pos);
        const std::string_view seg = relative_path.substr(
            pos, sep == std::string_view::npos ? std::string_view::npos : sep - pos);
        if (lower_ascii(seg) == "__macosx") {
            return true;
        }
        if (sep == std::string_view::npos) {
            break;
        }
        pos = sep + 1;
    }
    // macOS AppleDouble resource-fork files (" ._001.jpg ") often carry image extensions.
    if (basename.size() >= 2 && basename[0] == '.' && basename[1] == '_') {
        return true;
    }
    const std::string lower_base = lower_ascii(basename);
    return lower_base == ".ds_store" || lower_base == "thumbs.db" || lower_base == "desktop.ini" ||
           lower_base == "ehthumbs.db";
}

std::optional<OcrCompanionFbdCandidate> find_sibling_companion_fbd(const fs::path& target_path) {
    std::error_code ec;
    const fs::path parent = target_path.parent_path();
    if (parent.empty() || !fs::is_directory(parent, ec)) {
        return std::nullopt;
    }
    const std::string stem_utf8 = platform::utf8_from_path(target_path.stem());
    if (stem_utf8.empty()) {
        return std::nullopt;
    }
    const std::string exact_name = stem_utf8 + ".fbd";
    const std::string folded_stem = text::fold_case(stem_utf8);

    std::vector<fs::path> ci_matches;
    for (const auto& entry : fs::directory_iterator(parent, ec)) {
        std::error_code type_ec;
        if (entry.is_symlink(type_ec) || !entry.is_regular_file(type_ec)) {
            continue;
        }
        const fs::path& cand = entry.path();
        const std::string fname = platform::utf8_from_path(cand.filename());
        if (fname == exact_name) {
            OcrCompanionFbdCandidate out;
            out.kind = "file";
            out.path = absolute_utf8(cand);
            out.name = fname;
            return out;
        }
        if (text::fold_case(platform::utf8_from_path(cand.extension())) == ".fbd" &&
            text::fold_case(platform::utf8_from_path(cand.stem())) == folded_stem) {
            ci_matches.push_back(cand);
        }
    }
    if (ci_matches.size() == 1) {
        OcrCompanionFbdCandidate out;
        out.kind = "file";
        out.path = absolute_utf8(ci_matches.front());
        out.name = platform::utf8_from_path(ci_matches.front().filename());
        return out;
    }
    return std::nullopt;
}

OcrImportScanResult scan_ocr_import_folder(const fs::path& folder_path, bool include_subfolders,
                                           const std::function<bool()>& is_cancelled) {
    std::error_code ec;
    if (!fs::is_directory(folder_path, ec)) {
        throw OcrImportScanError("missing",
                                 "Folder not found: " + platform::utf8_from_path(folder_path));
    }

    OcrImportScanResult res;
    res.source_kind = "folder";
    res.source_path = absolute_utf8(folder_path);
    res.source_label = folder_display_name(folder_path);
    res.suggested_project_name = res.source_label;

    const std::string exact_fbd_name = res.source_label + ".fbd";
    const std::string folded_folder = text::fold_case(res.source_label);
    bool exact_fbd_found = false;
    std::vector<fs::path> ci_fbd_matches;
    std::size_t seen_entries = 0;

    auto process_file = [&](const fs::path& file_path, bool top_level) {
        if (is_cancelled && is_cancelled()) {
            throw OcrImportScanError("cancelled", "Folder scan cancelled");
        }
        if (++seen_entries > kMaxScannedEntries) {
            throw OcrImportScanError("tooManyEntries",
                                     "Folder exceeds maximum scannable file count");
        }
        std::error_code rel_ec;
        fs::path rel = fs::relative(file_path, folder_path, rel_ec);
        const std::string rel_utf8 =
            normalize_slashes(platform::utf8_from_path(rel_ec ? file_path.filename() : rel));
        const std::string base_utf8 = platform::utf8_from_path(file_path.filename());
        if (is_ocr_import_os_junk(rel_utf8, base_utf8)) {
            return;
        }
        const std::string ext_lower = extension_of_name(base_utf8);
        if (top_level && ext_lower == ".fbd") {
            if (base_utf8 == exact_fbd_name) {
                OcrCompanionFbdCandidate fbd;
                fbd.kind = "file";
                fbd.path = absolute_utf8(file_path);
                fbd.name = base_utf8;
                res.companion_fbd = std::move(fbd);
                exact_fbd_found = true;
                return;
            }
            if (text::fold_case(stem_of_name(base_utf8)) == folded_folder) {
                ci_fbd_matches.push_back(file_path);
                return;
            }
        }
        const auto badge = supported_image_badge(ext_lower);
        if (!badge.has_value()) {
            ++res.skipped_count;
            return;
        }
        std::error_code sz_ec;
        const auto sz = fs::file_size(file_path, sz_ec);
        const std::string abs_utf8 = absolute_utf8(file_path);
        OcrImportCandidate cand;
        cand.id = "file:" + abs_utf8;
        cand.kind = "image";
        cand.source_kind = "file";
        cand.path = abs_utf8;
        cand.name = base_utf8;
        cand.relative_path = rel_utf8;
        cand.extension = *badge;
        cand.mtime_ms = file_mtime_ms(file_path);
        cand.size_bytes = sz_ec ? 0 : static_cast<std::uint64_t>(sz);
        res.items.push_back(std::move(cand));
    };

    if (!include_subfolders) {
        for (const auto& entry : fs::directory_iterator(
                 folder_path, fs::directory_options::skip_permission_denied, ec)) {
            std::error_code type_ec;
            if (entry.is_symlink(type_ec) || !entry.is_regular_file(type_ec)) {
                continue;
            }
            process_file(entry.path(), true);
        }
    } else {
        fs::recursive_directory_iterator it(folder_path,
                                            fs::directory_options::skip_permission_denied, ec);
        const fs::recursive_directory_iterator end;
        while (!ec && it != end) {
            const auto& entry = *it;
            std::error_code type_ec;
            if (entry.is_symlink(type_ec)) {
                if (entry.is_directory(type_ec)) {
                    it.disable_recursion_pending();
                }
                it.increment(ec);
                continue;
            }
            if (entry.is_directory(type_ec)) {
                const std::string dir_name =
                    lower_ascii(platform::utf8_from_path(entry.path().filename()));
                if (dir_name == "__macosx") {
                    it.disable_recursion_pending();
                }
                it.increment(ec);
                continue;
            }
            if (entry.is_regular_file(type_ec)) {
                process_file(entry.path(), it.depth() == 0);
            }
            it.increment(ec);
        }
    }

    if (!exact_fbd_found) {
        if (ci_fbd_matches.size() == 1) {
            OcrCompanionFbdCandidate fbd;
            fbd.kind = "file";
            fbd.path = absolute_utf8(ci_fbd_matches.front());
            fbd.name = platform::utf8_from_path(ci_fbd_matches.front().filename());
            res.companion_fbd = std::move(fbd);
        } else if (ci_fbd_matches.size() > 1) {
            // Ambiguous case-variant FBD files are treated as skipped non-image files.
            res.skipped_count += static_cast<int>(ci_fbd_matches.size());
        }
    } else if (!ci_fbd_matches.empty()) {
        res.skipped_count += static_cast<int>(ci_fbd_matches.size());
    }

    return res;
}

OcrImportScanResult scan_ocr_import_zip(const fs::path& zip_path,
                                        const std::function<bool()>& is_cancelled) {
    std::error_code ec;
    if (!fs::is_regular_file(zip_path, ec)) {
        throw OcrImportScanError("missing",
                                 "ZIP archive not found: " + platform::utf8_from_path(zip_path));
    }
    if (archive::detect_kind(zip_path) != archive::Kind::zip) {
        throw OcrImportScanError("notZip", "Selected file is not a valid ZIP archive");
    }

    archive::Listing listing;
    try {
        listing = archive::list(zip_path);
    } catch (const archive::ArchiveError& err) {
        switch (err.reason) {
            case archive::Reason::multi_volume:
                throw OcrImportScanError("multiVolume", err.what());
            case archive::Reason::encrypted:
                throw OcrImportScanError("encrypted", err.what());
            default:
                throw OcrImportScanError("damaged", err.what());
        }
    }

    if (listing.entries.size() > kMaxScannedEntries) {
        throw OcrImportScanError("tooManyEntries",
                                 "ZIP archive exceeds maximum scannable entry count");
    }

    OcrImportScanResult res;
    res.source_kind = "zip";
    res.source_path = absolute_utf8(zip_path);
    res.source_label = platform::utf8_from_path(zip_path.filename());
    res.suggested_project_name = platform::utf8_from_path(zip_path.stem());

    const std::string exact_fbd_name = res.suggested_project_name + ".fbd";
    const std::string folded_zip_stem = text::fold_case(res.suggested_project_name);

    struct FbdMatch {
        OcrCompanionFbdCandidate cand;
        std::size_t depth = 0;
        bool exact = false;
    };
    std::optional<FbdMatch> best_fbd;
    int unmatched_fbd_same_stem = 0;

    for (const archive::Entry& entry : listing.entries) {
        if (is_cancelled && is_cancelled()) {
            throw OcrImportScanError("cancelled", "ZIP scan cancelled");
        }
        if (entry.directory || entry.symlink) {
            continue;
        }
        if (is_unsafe_import_zip_entry_path(entry.name)) {
            continue;
        }
        const std::string norm_rel = normalize_slashes(entry.name);
        const std::string base = basename_of_posix(norm_rel);
        if (base.empty() || is_ocr_import_os_junk(norm_rel, base)) {
            continue;
        }
        const std::string ext_lower = extension_of_name(base);
        if (ext_lower == ".fbd" && text::fold_case(stem_of_name(base)) == folded_zip_stem) {
            if ((entry.flags & 0x0001u) != 0) {
                throw OcrImportScanError("encrypted", "Encrypted ZIP archives are not supported");
            }
            const std::size_t depth = path_depth(norm_rel);
            const bool exact = (base == exact_fbd_name);
            const bool better = !best_fbd.has_value() || depth < best_fbd->depth ||
                                (depth == best_fbd->depth && exact && !best_fbd->exact);
            if (better) {
                if (best_fbd.has_value()) {
                    ++unmatched_fbd_same_stem;
                }
                OcrCompanionFbdCandidate fbd;
                fbd.kind = "zipEntry";
                fbd.path = res.source_path;
                fbd.entry = entry.name;
                fbd.raw_entry_name = entry.raw_name;
                fbd.name = base;
                best_fbd = FbdMatch{std::move(fbd), depth, exact};
            } else {
                ++unmatched_fbd_same_stem;
            }
            continue;
        }

        const auto badge = supported_image_badge(ext_lower);
        if (!badge.has_value()) {
            ++res.skipped_count;
            continue;
        }
        if ((entry.flags & 0x0001u) != 0) {
            throw OcrImportScanError("encrypted", "Encrypted ZIP archives are not supported");
        }

        OcrImportCandidate cand;
        cand.id = "zip:" + res.source_path + "::" + entry.name;
        cand.kind = "image";
        cand.source_kind = "zipEntry";
        cand.path = res.source_path;
        cand.entry = entry.name;
        cand.name = base;
        cand.relative_path = norm_rel;
        cand.extension = *badge;
        cand.mtime_ms = entry.mtime_ms;
        cand.size_bytes = entry.size;
        res.items.push_back(std::move(cand));
    }

    res.skipped_count += unmatched_fbd_same_stem;
    if (best_fbd.has_value()) {
        res.companion_fbd = std::move(best_fbd->cand);
    } else {
        res.companion_fbd = find_sibling_companion_fbd(zip_path);
    }

    return res;
}

OcrImportScanResult scan_ocr_import_files(const std::vector<fs::path>& file_paths,
                                          const std::map<std::string, std::string>& pdf_passwords,
                                          const std::function<bool()>& is_cancelled) {
    if (file_paths.empty()) {
        throw OcrImportScanError("missing", "No files selected");
    }

    OcrImportScanResult res;
    res.source_kind = "files";
    res.source_path = absolute_utf8(file_paths.front());
    res.source_label = file_paths.size() == 1
                           ? platform::utf8_from_path(file_paths.front().filename())
                           : (platform::utf8_from_path(file_paths.front().filename()) + " (+" +
                              std::to_string(file_paths.size() - 1) + ")");
    res.suggested_project_name = platform::utf8_from_path(file_paths.front().stem());

    for (const fs::path& file_path : file_paths) {
        if (is_cancelled && is_cancelled()) {
            throw OcrImportScanError("cancelled", "File inspection cancelled");
        }
        std::error_code ec;
        if (!fs::is_regular_file(file_path, ec)) {
            throw OcrImportScanError("missing",
                                     "File not found: " + platform::utf8_from_path(file_path));
        }
        const std::string base_utf8 = platform::utf8_from_path(file_path.filename());
        const std::string ext_lower = extension_of_name(base_utf8);
        if (ext_lower == ".gif") {
            res.gif_rejected_name = base_utf8;
            res.items.clear();
            return res;
        }
        const std::string abs_utf8 = absolute_utf8(file_path);
        std::error_code sz_ec;
        const auto sz = fs::file_size(file_path, sz_ec);

        if (ext_lower == ".pdf") {
            std::optional<std::string> pw;
            if (const auto it = pdf_passwords.find(abs_utf8); it != pdf_passwords.end()) {
                pw = it->second;
            } else if (const auto it2 = pdf_passwords.find(platform::utf8_from_path(file_path));
                       it2 != pdf_passwords.end()) {
                pw = it2->second;
            }
            const PdfInspectResult inspected = inspect_pdf_pages(file_path, pw);
            if (!inspected.ok && !inspected.needs_password) {
                throw OcrImportScanError("damaged", inspected.error.empty()
                                                        ? ("Failed to inspect PDF: " + base_utf8)
                                                        : inspected.error);
            }
            OcrImportCandidate cand;
            cand.id = "file:" + abs_utf8;
            cand.kind = "pdf";
            cand.source_kind = "file";
            cand.path = abs_utf8;
            cand.name = base_utf8;
            cand.relative_path = base_utf8;
            cand.extension = "PDF";
            cand.mtime_ms = file_mtime_ms(file_path);
            cand.size_bytes = sz_ec ? 0 : static_cast<std::uint64_t>(sz);
            if (inspected.ok) {
                cand.page_count = inspected.pages;
                cand.pdf_metadata = inspected.metadata;
            } else {
                cand.needs_password = true;
                cand.wrong_password = inspected.wrong_password;
                cand.owner_password = inspected.owner_password;
            }
            res.items.push_back(std::move(cand));

            if (!res.companion_fbd.has_value()) {
                res.companion_fbd = find_sibling_companion_fbd(file_path);
            }
            continue;
        }

        const auto badge = supported_image_badge(ext_lower);
        if (!badge.has_value()) {
            ++res.skipped_count;
            continue;
        }
        OcrImportCandidate cand;
        cand.id = "file:" + abs_utf8;
        cand.kind = "image";
        cand.source_kind = "file";
        cand.path = abs_utf8;
        cand.name = base_utf8;
        cand.relative_path = base_utf8;
        cand.extension = *badge;
        cand.mtime_ms = file_mtime_ms(file_path);
        cand.size_bytes = sz_ec ? 0 : static_cast<std::uint64_t>(sz);
        res.items.push_back(std::move(cand));
    }

    return res;
}

}  // namespace mfbe::ocr_project
