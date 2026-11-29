// Features 023 & 024 (T007 / T009; contracts/document-formats.md §3.2): deterministic document
// format sniffer. Classifies `.docx`, `.odt`, Word 97-2003 & Word 6.0/95 `.doc`, `.rtf` (including
// RTF-disguised `.doc`), outer `.zip` containing any supported document, encrypted Office/ODT
// containers, macro-enabled `.docm`, non-text ODF (`.ods`/`.odp`/`.odg`/`.ott`/`.fodt`),
// pre-Word-6 `.doc`, FictionBook XML, other archives, and unrelated files.
#include <mfbe/archive.hpp>
#include <mfbe/docx.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <fstream>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace mfbe::docx {
namespace {

namespace fs = std::filesystem;

constexpr std::uint8_t kOle2Magic[8] = {0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1};
constexpr std::uint32_t kEndOfChain = 0xFFFFFFFEu;
constexpr std::uint32_t kFreeSector = 0xFFFFFFFFu;
constexpr std::size_t kMaxOle2DirectorySectors = 256;
constexpr std::uint64_t kMaxContentTypesBytes = 4ull << 20;
constexpr std::uint64_t kMaxMimetypeBytes = 256;

std::string lower_ascii(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        out.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
    }
    return out;
}

std::string_view trim_ascii(std::string_view s) {
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front())) != 0) {
        s.remove_prefix(1);
    }
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back())) != 0) {
        s.remove_suffix(1);
    }
    return s;
}

std::string_view strip_utf8_bom_and_ws(std::string_view head) {
    if (head.size() >= 3 && static_cast<unsigned char>(head[0]) == 0xEF &&
        static_cast<unsigned char>(head[1]) == 0xBB &&
        static_cast<unsigned char>(head[2]) == 0xBF) {
        head.remove_prefix(3);
    }
    while (!head.empty() && std::isspace(static_cast<unsigned char>(head.front())) != 0) {
        head.remove_prefix(1);
    }
    return head;
}

std::uint16_t read_u16_le(const std::uint8_t* p) {
    return static_cast<std::uint16_t>(static_cast<unsigned>(p[0]) |
                                      (static_cast<unsigned>(p[1]) << 8));
}

std::uint32_t read_u32_le(const std::uint8_t* p) {
    return static_cast<std::uint32_t>(p[0]) | (static_cast<std::uint32_t>(p[1]) << 8) |
           (static_cast<std::uint32_t>(p[2]) << 16) | (static_cast<std::uint32_t>(p[3]) << 24);
}

bool looks_like_fictionbook(std::string_view head) {
    head = strip_utf8_bom_and_ws(head);
    if (head.empty() || head.front() != '<') {
        return false;
    }
    return head.find("<FictionBook") != std::string_view::npos;
}

bool looks_like_flat_odf(std::string_view head) {
    head = strip_utf8_bom_and_ws(head);
    if (head.empty() || head.front() != '<') {
        return false;
    }
    return head.find("<office:document") != std::string_view::npos ||
           head.find("urn:oasis:names:tc:opendocument:xmlns:office") != std::string_view::npos;
}

bool looks_like_rtf(std::string_view head) {
    head = strip_utf8_bom_and_ws(head);
    if (head.size() < 5) {
        return false;
    }
    return head[0] == '{' && head[1] == '\\' && (head[2] == 'r' || head[2] == 'R') &&
           (head[3] == 't' || head[3] == 'T') && (head[4] == 'f' || head[4] == 'F');
}

bool looks_like_pre_word6_doc(const std::uint8_t* bytes, std::size_t len) {
    if (len < 2) {
        return false;
    }
    // Word 1.x/2.0 for Windows (0xA59B / 0xA5DB), Word for DOS (0xBE31), Mac Word 4/5 (0x37FE).
    const std::uint16_t magic = read_u16_le(bytes);
    return magic == 0xA5DBu || magic == 0xA59Bu || magic == 0xBE31u || magic == 0x37FEu ||
           magic == 0x32FEu;
}

bool is_unsupported_odf_extension(std::string_view ext) {
    return ext == ".ods" || ext == ".odp" || ext == ".odg" || ext == ".ott" || ext == ".fodt" ||
           ext == ".odm" || ext == ".odf" || ext == ".odb";
}

bool manifest_has_encryption(std::string_view manifest_xml) {
    return manifest_xml.find("encryption-data") != std::string_view::npos;
}

// Inspects the OLE2 directory stream names (minimal FAT walk, capped at 256 sectors) and, when a
// `WordDocument` stream is present with a readable FIB header, checks `wIdent`, `nFib`, and the
// `fEncrypted` flag to classify encrypted Office/Word, Word 6.0/95, Word 97-2003, or pre-Word-6.
DocxSniffResult sniff_ole2_compound(std::ifstream& in, std::uint64_t file_size) {
    if (file_size < 512) {
        return {DocxSniffKind::not_docx, "truncated OLE2 header"};
    }
    std::array<std::uint8_t, 512> hdr{};
    in.seekg(0);
    in.read(reinterpret_cast<char*>(hdr.data()), static_cast<std::streamsize>(hdr.size()));
    if (in.gcount() < 512) {
        return {DocxSniffKind::not_docx, "unreadable OLE2 header"};
    }

    const std::uint16_t sector_shift = read_u16_le(hdr.data() + 30);
    if (sector_shift != 9 && sector_shift != 12) {
        return {DocxSniffKind::not_docx, "invalid OLE2 sector size"};
    }
    const std::uint64_t sector_size = 1ull << sector_shift;
    const std::uint16_t mini_shift = read_u16_le(hdr.data() + 32);
    const std::uint64_t mini_sector_size =
        (mini_shift >= 4 && mini_shift <= 9) ? (1ull << mini_shift) : 64ull;
    const std::uint32_t first_dir_sector = read_u32_le(hdr.data() + 48);
    const std::uint32_t mini_cutoff = read_u32_le(hdr.data() + 56);

    // Collect up to 109 FAT sector indices from header DIFAT table so we can follow directory
    // chains.
    std::vector<std::uint32_t> fat_sectors;
    for (std::size_t i = 0; i < 109; ++i) {
        const std::uint32_t s = read_u32_le(hdr.data() + 76 + i * 4);
        if (s == kFreeSector || s == kEndOfChain) {
            break;
        }
        fat_sectors.push_back(s);
    }

    auto sector_offset = [&](std::uint32_t sector) -> std::optional<std::uint64_t> {
        const std::uint64_t off = (static_cast<std::uint64_t>(sector) + 1ull) * sector_size;
        if (off + sector_size > file_size) {
            return std::nullopt;
        }
        return off;
    };

    auto next_fat_sector = [&](std::uint32_t current) -> std::uint32_t {
        const std::uint64_t entries_per_sector = sector_size / 4;
        const std::uint64_t fat_idx = current / entries_per_sector;
        const std::uint64_t entry_idx = current % entries_per_sector;
        if (fat_idx >= fat_sectors.size()) {
            return kEndOfChain;
        }
        const auto off = sector_offset(fat_sectors[static_cast<std::size_t>(fat_idx)]);
        if (!off) {
            return kEndOfChain;
        }
        std::array<std::uint8_t, 4> raw{};
        in.clear();
        in.seekg(static_cast<std::streamoff>(*off + entry_idx * 4));
        in.read(reinterpret_cast<char*>(raw.data()), 4);
        if (in.gcount() != 4) {
            return kEndOfChain;
        }
        return read_u32_le(raw.data());
    };

    bool has_encrypted_package = false;
    bool has_encryption_info = false;
    bool has_word_document = false;
    std::uint32_t word_start_sector = kEndOfChain;
    std::uint64_t word_stream_size = 0;
    std::uint32_t root_start_sector = kEndOfChain;
    std::uint64_t root_stream_size = 0;

    std::vector<std::uint8_t> buf(static_cast<std::size_t>(sector_size));
    std::uint32_t sector = first_dir_sector;
    for (std::size_t step = 0; step < kMaxOle2DirectorySectors && sector < 0xFFFFFFFAu; ++step) {
        const auto off = sector_offset(sector);
        if (!off) {
            break;
        }
        in.clear();
        in.seekg(static_cast<std::streamoff>(*off));
        in.read(reinterpret_cast<char*>(buf.data()), static_cast<std::streamsize>(sector_size));
        if (static_cast<std::uint64_t>(in.gcount()) < sector_size) {
            break;
        }
        for (std::size_t pos = 0; pos + 128 <= sector_size; pos += 128) {
            const std::uint8_t* entry = buf.data() + pos;
            const std::uint8_t obj_type = entry[66];
            if (obj_type == 0) {
                continue;
            }
            const std::uint16_t name_bytes = read_u16_le(entry + 64);
            if (name_bytes < 2 || name_bytes > 64 || (name_bytes % 2) != 0) {
                continue;
            }
            std::string ascii_name;
            ascii_name.reserve(name_bytes / 2);
            for (std::size_t k = 0; k + 2 <= name_bytes; k += 2) {
                const std::uint16_t ch = read_u16_le(entry + k);
                if (ch == 0) {
                    break;
                }
                ascii_name.push_back(ch < 128 ? static_cast<char>(ch) : '?');
            }
            const std::uint32_t start_sec = read_u32_le(entry + 116);
            const std::uint64_t size_val =
                sector_shift == 12 ? (static_cast<std::uint64_t>(read_u32_le(entry + 120)) |
                                      (static_cast<std::uint64_t>(read_u32_le(entry + 124)) << 32))
                                   : static_cast<std::uint64_t>(read_u32_le(entry + 120));
            if (obj_type == 5 && root_start_sector == kEndOfChain) {
                root_start_sector = start_sec;
                root_stream_size = size_val;
            }
            if (ascii_name == "EncryptedPackage") {
                has_encrypted_package = true;
            } else if (ascii_name == "EncryptionInfo") {
                has_encryption_info = true;
            } else if (ascii_name == "WordDocument" && !has_word_document) {
                has_word_document = true;
                word_start_sector = start_sec;
                word_stream_size = size_val;
            }
        }
        if (has_encrypted_package || has_encryption_info) {
            return {DocxSniffKind::encrypted_office, "OLE2 encrypted Office container"};
        }
        const std::uint32_t next = next_fat_sector(sector);
        if (next == sector) {
            break;
        }
        sector = next;
    }

    if (has_encrypted_package || has_encryption_info) {
        return {DocxSniffKind::encrypted_office, "OLE2 encrypted Office container"};
    }
    if (!has_word_document) {
        return {DocxSniffKind::not_docx, "non-Word OLE2 container"};
    }

    // Best-effort peek of the first 12 bytes of `WordDocument` (FibBase) so we can detect
    // Word encryption (`fEncrypted`), Word 6.0/95 (`nFib < 0x00C0`), or pre-Word-6 (`nFib < 101`).
    if (word_stream_size >= 12 && word_start_sector < 0xFFFFFFFAu) {
        std::array<std::uint8_t, 12> fib{};
        bool have_fib = false;
        const bool in_mini =
            mini_cutoff > 0 && word_stream_size < mini_cutoff && root_start_sector < 0xFFFFFFFAu &&
            root_stream_size >=
                (static_cast<std::uint64_t>(word_start_sector) + 1ull) * mini_sector_size;
        if (!in_mini) {
            if (const auto off = sector_offset(word_start_sector)) {
                in.clear();
                in.seekg(static_cast<std::streamoff>(*off));
                in.read(reinterpret_cast<char*>(fib.data()),
                        static_cast<std::streamsize>(fib.size()));
                have_fib = (in.gcount() == static_cast<std::streamsize>(fib.size()));
            }
        } else {
            // Walk root mini-stream container sectors to find the mini-sector holding byte 0 of
            // `WordDocument`.
            const std::uint64_t byte_off =
                static_cast<std::uint64_t>(word_start_sector) * mini_sector_size;
            const std::uint64_t sec_steps = byte_off / sector_size;
            const std::uint64_t in_sec = byte_off % sector_size;
            std::uint32_t cur = root_start_sector;
            for (std::uint64_t step = 0; step < sec_steps && cur < 0xFFFFFFFAu && step < 1024;
                 ++step) {
                const std::uint32_t nxt = next_fat_sector(cur);
                if (nxt == cur) {
                    cur = kEndOfChain;
                    break;
                }
                cur = nxt;
            }
            if (cur < 0xFFFFFFFAu && in_sec + fib.size() <= sector_size) {
                if (const auto off = sector_offset(cur)) {
                    in.clear();
                    in.seekg(static_cast<std::streamoff>(*off + in_sec));
                    in.read(reinterpret_cast<char*>(fib.data()),
                            static_cast<std::streamsize>(fib.size()));
                    have_fib = (in.gcount() == static_cast<std::streamsize>(fib.size()));
                }
            }
        }

        if (have_fib) {
            const std::uint16_t w_ident = read_u16_le(fib.data());
            const std::uint16_t n_fib = read_u16_le(fib.data() + 2);
            const std::uint16_t flags = read_u16_le(fib.data() + 10);
            if ((w_ident == 0xA5ECu || w_ident == 0xA5DCu) && (flags & 0x0100u) != 0) {
                return {DocxSniffKind::encrypted_office, "encrypted legacy Word .doc"};
            }
            if (w_ident == 0xA59Bu || w_ident == 0xA5DBu ||
                (w_ident != 0 && n_fib > 0 && n_fib < 0x0065u)) {
                return {DocxSniffKind::unsupported_old_doc, "pre-Word-6 binary .doc"};
            }
            if (w_ident == 0xA5DCu || (n_fib >= 0x0065u && n_fib < 0x00C0u)) {
                return {DocxSniffKind::legacy_doc_95, "Word 6.0/95 binary document"};
            }
        }
    }

    return {DocxSniffKind::legacy_doc, "legacy Word 97-2003 binary document"};
}

}  // namespace

const char* document_input_format_name(DocumentInputFormat fmt) {
    switch (fmt) {
        case DocumentInputFormat::docx:
            return "docx";
        case DocumentInputFormat::odt:
            return "odt";
        case DocumentInputFormat::doc:
            return "doc";
        case DocumentInputFormat::rtf:
            return "rtf";
    }
    return "docx";
}

const char* docx_refusal_name(DocxRefusal reason) {
    switch (reason) {
        case DocxRefusal::not_docx:
            return "notDocx";
        case DocxRefusal::encrypted:
            return "encrypted";
        case DocxRefusal::legacy_doc:
            return "legacyDoc";
        case DocxRefusal::macro_enabled:
            return "macroEnabled";
        case DocxRefusal::unsupported_odf:
            return "unsupportedOdf";
        case DocxRefusal::unsupported_old_doc:
            return "unsupportedOldDoc";
        case DocxRefusal::too_large:
            return "tooLarge";
        case DocxRefusal::too_many_entries:
            return "tooManyEntries";
        case DocxRefusal::zip_bomb:
            return "zipBomb";
        case DocxRefusal::damaged:
            return "damaged";
        case DocxRefusal::empty:
            return "empty";
        case DocxRefusal::fiction_book:
            return "fictionBook";
        case DocxRefusal::no_docx_in_archive:
            return "noDocxInArchive";
        case DocxRefusal::other_archive:
            return "otherArchive";
        case DocxRefusal::archive_encrypted:
            return "archiveEncrypted";
        case DocxRefusal::archive_too_large:
            return "archiveTooLarge";
        case DocxRefusal::archive_damaged:
            return "archiveDamaged";
    }
    return "damaged";
}

bool is_docx_extension(std::string_view name) {
    return name.size() > 5 && lower_ascii(name.substr(name.size() - 5)) == ".docx";
}

bool is_docm_extension(std::string_view name) {
    return name.size() > 5 && lower_ascii(name.substr(name.size() - 5)) == ".docm";
}

std::optional<DocumentInputFormat> document_format_from_extension(std::string_view name) {
    if (name.size() > 5 && lower_ascii(name.substr(name.size() - 5)) == ".docx") {
        return DocumentInputFormat::docx;
    }
    if (name.size() > 4) {
        const std::string ext4 = lower_ascii(name.substr(name.size() - 4));
        if (ext4 == ".odt") {
            return DocumentInputFormat::odt;
        }
        if (ext4 == ".doc") {
            return DocumentInputFormat::doc;
        }
        if (ext4 == ".rtf") {
            return DocumentInputFormat::rtf;
        }
    }
    return std::nullopt;
}

bool is_document_extension(std::string_view name) {
    return document_format_from_extension(name).has_value();
}

DocxSniffResult sniff_docx_file(const fs::path& path, const DocxArchiveLimits& limits) {
    std::error_code ec;
    if (!fs::is_regular_file(path, ec)) {
        return {DocxSniffKind::not_docx, "missing or not a regular file"};
    }
    const std::uint64_t file_size = fs::file_size(path, ec);
    if (ec || file_size == 0) {
        return {DocxSniffKind::not_docx, "empty file"};
    }

    const std::string ext = lower_ascii(platform::utf8_from_path(path.extension()));

    std::ifstream in(path, std::ios::binary);
    if (!in) {
        return {DocxSniffKind::not_docx, "cannot open file"};
    }
    char head[1024] = {};
    in.read(head, sizeof head);
    const std::size_t got = static_cast<std::size_t>(in.gcount());
    const std::string_view head_view(head, got);

    if (looks_like_fictionbook(head_view)) {
        return {DocxSniffKind::fiction_book, "FictionBook XML"};
    }
    if (looks_like_flat_odf(head_view) || ext == ".fodt") {
        return {DocxSniffKind::unsupported_odf, "flat OpenDocument XML (.fodt)"};
    }
    if (looks_like_rtf(head_view)) {
        return {DocxSniffKind::rtf, "Rich Text Format document"};
    }
    if (looks_like_pre_word6_doc(reinterpret_cast<const std::uint8_t*>(head), got)) {
        return {DocxSniffKind::unsupported_old_doc, "pre-Word-6 binary .doc"};
    }

    if (got >= 8 && std::equal(std::begin(kOle2Magic), std::end(kOle2Magic),
                               reinterpret_cast<const std::uint8_t*>(head))) {
        return sniff_ole2_compound(in, file_size);
    }

    const archive::Kind kind = archive::detect_kind(path);
    if (archive::is_other_archive(kind)) {
        return {DocxSniffKind::other_archive, archive::kind_name(kind)};
    }
    if (kind != archive::Kind::zip) {
        if (ext == ".docm") {
            return {DocxSniffKind::macro_enabled_docm, "macro-enabled .docm extension"};
        }
        if (is_unsupported_odf_extension(ext)) {
            return {DocxSniffKind::unsupported_odf, "non-text OpenDocument extension"};
        }
        return {DocxSniffKind::not_docx, "not a supported document container"};
    }

    if (file_size > limits.max_file_bytes) {
        if (ext == ".docm") {
            return {DocxSniffKind::macro_enabled_docm, "macro-enabled .docm"};
        }
        if (is_unsupported_odf_extension(ext)) {
            return {DocxSniffKind::unsupported_odf, "non-text OpenDocument"};
        }
        const std::string fname = platform::utf8_from_path(path.filename());
        if (is_docx_extension(fname)) {
            return {DocxSniffKind::docx, "oversized DOCX"};
        }
        if (ext == ".odt") {
            return {DocxSniffKind::odt, "oversized ODT"};
        }
        return {DocxSniffKind::outer_zip_with_docx, "oversized archive"};
    }

    archive::Listing listing;
    try {
        listing = archive::list(path);
    } catch (const archive::ArchiveError&) {
        if (ext == ".docm") {
            return {DocxSniffKind::macro_enabled_docm, "macro-enabled .docm"};
        }
        if (is_unsupported_odf_extension(ext)) {
            return {DocxSniffKind::unsupported_odf, "non-text OpenDocument"};
        }
        return {DocxSniffKind::not_docx, "damaged ZIP"};
    }

    const archive::Entry* content_types = nullptr;
    const archive::Entry* odf_mimetype = nullptr;
    const archive::Entry* odf_manifest = nullptr;
    bool has_word_document = false;
    bool has_odf_content = false;
    bool has_nested_doc = false;

    for (const archive::Entry& e : listing.entries) {
        if (e.directory) {
            continue;
        }
        const std::string folded = fold_docx_entry_name(e.name);
        if (folded == "[content_types].xml") {
            content_types = &e;
        } else if (folded == "word/document.xml") {
            has_word_document = true;
        } else if (folded == "mimetype") {
            odf_mimetype = &e;
        } else if (folded == "meta-inf/manifest.xml") {
            odf_manifest = &e;
        } else if (folded == "content.xml") {
            has_odf_content = true;
        }
        if (is_document_extension(e.name)) {
            has_nested_doc = true;
        }
    }

    // 1. OpenDocument (ODT vs non-text ODF vs encrypted ODT).
    if (odf_mimetype != nullptr) {
        if ((odf_mimetype->flags & 1u) != 0) {
            return {DocxSniffKind::encrypted_office, "encrypted ODF mimetype entry"};
        }
        if (odf_mimetype->size <= kMaxMimetypeBytes) {
            try {
                const std::string raw_mime = archive::read_entry_at(path, *odf_mimetype);
                const std::string_view mime = trim_ascii(raw_mime);
                if (mime == "application/vnd.oasis.opendocument.text") {
                    if (odf_manifest != nullptr) {
                        if ((odf_manifest->flags & 1u) != 0) {
                            return {DocxSniffKind::encrypted_office, "encrypted ODT manifest"};
                        }
                        if (odf_manifest->size <= kMaxContentTypesBytes) {
                            const std::string mxml = archive::read_entry_at(path, *odf_manifest);
                            if (manifest_has_encryption(mxml)) {
                                return {DocxSniffKind::encrypted_office, "encrypted ODT document"};
                            }
                        }
                    }
                    return {DocxSniffKind::odt, "OpenDocument Text document"};
                }
                if (mime.rfind("application/vnd.oasis.opendocument.", 0) == 0) {
                    return {DocxSniffKind::unsupported_odf,
                            "non-text OpenDocument: " + std::string(mime)};
                }
            } catch (const archive::ArchiveError&) {
                return {DocxSniffKind::not_docx, "unreadable ODF mimetype"};
            }
        }
    }
    if (odf_manifest != nullptr &&
        (has_odf_content || is_unsupported_odf_extension(ext) || ext == ".odt")) {
        if ((odf_manifest->flags & 1u) != 0) {
            return {DocxSniffKind::encrypted_office, "encrypted ODT manifest"};
        }
        if (odf_manifest->size <= kMaxContentTypesBytes) {
            try {
                const std::string mxml = archive::read_entry_at(path, *odf_manifest);
                if (manifest_has_encryption(mxml)) {
                    return {DocxSniffKind::encrypted_office, "encrypted ODT document"};
                }
                if (mxml.find("application/vnd.oasis.opendocument.text\"") != std::string::npos) {
                    return {DocxSniffKind::odt, "OpenDocument Text document"};
                }
                if (mxml.find("application/vnd.oasis.opendocument.") != std::string::npos) {
                    return {DocxSniffKind::unsupported_odf, "non-text OpenDocument"};
                }
            } catch (const archive::ArchiveError&) {
                return {DocxSniffKind::not_docx, "unreadable ODF manifest"};
            }
        }
    }
    if (is_unsupported_odf_extension(ext)) {
        return {DocxSniffKind::unsupported_odf, "non-text OpenDocument extension"};
    }

    // 2. OOXML WordprocessingML (.docx / .docm).
    if (content_types != nullptr) {
        if ((content_types->flags & 1u) != 0) {
            return {DocxSniffKind::encrypted_office, "encrypted ZIP entry"};
        }
        if (content_types->size <= kMaxContentTypesBytes) {
            try {
                const std::string ct = archive::read_entry_at(path, *content_types);
                if (ct.find("word.document.macroEnabled.main+xml") != std::string::npos ||
                    ct.find("word.template.macroEnabledTemplate.main+xml") != std::string::npos) {
                    return {DocxSniffKind::macro_enabled_docm, "macro-enabled WordprocessingML"};
                }
                if (ext == ".docm") {
                    return {DocxSniffKind::macro_enabled_docm, "macro-enabled .docm extension"};
                }
                if (ct.find("wordprocessingml.document.main+xml") != std::string::npos ||
                    has_word_document) {
                    return {DocxSniffKind::docx, "OOXML WordprocessingML document"};
                }
            } catch (const archive::ArchiveError&) {
                return {DocxSniffKind::not_docx, "unreadable [Content_Types].xml"};
            }
        }
    }

    if (ext == ".docm") {
        return {DocxSniffKind::macro_enabled_docm, "macro-enabled .docm extension"};
    }
    if (has_word_document) {
        return {DocxSniffKind::docx, "OOXML document without standard content types"};
    }
    if (has_nested_doc) {
        return {DocxSniffKind::outer_zip_with_docx, "ZIP archive containing document"};
    }
    return {DocxSniffKind::not_docx, "ZIP archive without supported document"};
}

bool is_bare_docx_file(const fs::path& path) {
    const DocxSniffResult res = sniff_docx_file(path);
    return res.kind == DocxSniffKind::docx;
}

std::optional<DocumentInputFormat> detect_bare_document_file(const fs::path& path) {
    const DocxSniffResult res = sniff_docx_file(path);
    switch (res.kind) {
        case DocxSniffKind::docx:
            return DocumentInputFormat::docx;
        case DocxSniffKind::odt:
            return DocumentInputFormat::odt;
        case DocxSniffKind::legacy_doc:
        case DocxSniffKind::legacy_doc_95:
            return DocumentInputFormat::doc;
        case DocxSniffKind::rtf: {
            const std::string ext = lower_ascii(platform::utf8_from_path(path.extension()));
            // An RTF file renamed to `.doc` should report as `.doc` when refused by File > Open.
            return ext == ".doc" ? DocumentInputFormat::doc : DocumentInputFormat::rtf;
        }
        default:
            return std::nullopt;
    }
}

}  // namespace mfbe::docx
