// Feature 025 (T045; contracts/project-format.md §1):
// Multi-source .fb2ocr archive sniffer, hostile-archive validator, scratch source extractor, and
// atomic streaming writer with zero-copy 64 KiB raw pass-through for unchanged embedded sources.
#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <vector>
#include <zlib.h>

namespace mfbe::ocr_project {
namespace {

namespace fs = std::filesystem;

constexpr std::uint64_t kMaxArchiveBytes = 2ull * 1024 * 1024 * 1024;   // 2 GiB
constexpr std::uint64_t kMaxProjectXmlBytes = 128ull * 1024 * 1024;     // 128 MiB
constexpr std::uint64_t kMaxPageTextJsonBytes = 64ull * 1024 * 1024;    // 64 MiB
constexpr std::uint64_t kMaxTrainedFontBytes = 64ull * 1024 * 1024;     // 64 MiB
constexpr std::uint64_t kMaxTrainingLinePngBytes = 4ull * 1024 * 1024;  // 4 MiB
constexpr std::uint64_t kZipBombCheckFloor = 1ull * 1024 * 1024;        // 1 MiB
constexpr std::uint64_t kMaxCompressionRatio = 100;
constexpr std::size_t kStreamChunkBytes = 64 * 1024;

bool has_unsafe_entry_name(std::string_view name) {
    if (name.empty()) {
        return true;
    }
    if (name.front() == '/' || name.front() == '\\') {
        return true;
    }
    if (name.find('\0') != std::string_view::npos || name.find('\\') != std::string_view::npos) {
        return true;
    }
    std::size_t pos = 0;
    while (pos <= name.size()) {
        const std::size_t slash = name.find('/', pos);
        const std::string_view seg = name.substr(
            pos, slash == std::string_view::npos ? std::string_view::npos : slash - pos);
        if (seg == "..") {
            return true;
        }
        if (slash == std::string_view::npos) {
            break;
        }
        pos = slash + 1;
    }
    return false;
}

bool is_page_png_entry_path(std::string_view name) {
    constexpr std::string_view kPrefix = "pages/";
    constexpr std::string_view kSuffix = ".png";
    if (name.size() <= kPrefix.size() + kSuffix.size()) {
        return false;
    }
    return name.substr(0, kPrefix.size()) == kPrefix &&
           name.substr(name.size() - kSuffix.size()) == kSuffix && name.back() != '/';
}

bool is_font_model_entry_path(std::string_view name) {
    constexpr std::string_view kPrefix = "fonts/";
    constexpr std::string_view kSuffix = ".traineddata";
    if (name.size() <= kPrefix.size() + kSuffix.size()) {
        return false;
    }
    return name.substr(0, kPrefix.size()) == kPrefix &&
           name.substr(name.size() - kSuffix.size()) == kSuffix && name.back() != '/';
}

bool is_training_line_png_entry_path(std::string_view name) {
    constexpr std::string_view kPrefix = "fonts/";
    constexpr std::string_view kSuffix = ".png";
    if (name.size() <= kPrefix.size() + kSuffix.size()) {
        return false;
    }
    return name.substr(0, kPrefix.size()) == kPrefix &&
           name.substr(name.size() - kSuffix.size()) == kSuffix && name.back() != '/';
}

// Verifies whether an on-disk asset matches a previous archive record's size and CRC-32 so
// zero-copy raw pass-through never reuses stale bytes after an in-place font update (Iteration 2+).
bool file_matches_zip_record(const fs::path& file_path, const archive::SourceCdRecord& rec) {
    std::error_code ec;
    const auto sz = fs::file_size(file_path, ec);
    if (ec || static_cast<std::uint64_t>(sz) != rec.uncompressed_size) {
        return false;
    }
    std::ifstream in(file_path, std::ios::binary);
    if (!in) {
        return false;
    }
    uLong crc = ::crc32(0L, Z_NULL, 0);
    std::array<char, kStreamChunkBytes> buf{};
    while (in) {
        in.read(buf.data(), static_cast<std::streamsize>(buf.size()));
        const auto got = static_cast<std::size_t>(std::max<std::streamsize>(0, in.gcount()));
        if (got > 0) {
            crc = ::crc32(crc, reinterpret_cast<const Bytef*>(buf.data()), static_cast<uInt>(got));
        }
    }
    return static_cast<std::uint32_t>(crc) == rec.crc32;
}

bool is_source_entry_path(std::string_view name) {
    if (is_page_png_entry_path(name) || name == "source.pdf") {
        return true;
    }
    constexpr std::string_view kPrefix = "sources/";
    return name.size() > kPrefix.size() && name.substr(0, kPrefix.size()) == kPrefix &&
           name.back() != '/';
}

std::string lower_ascii(std::string s) {
    std::transform(s.begin(), s.end(), s.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

bool ends_with_ci(std::string_view text, std::string_view suffix) {
    if (text.size() < suffix.size()) {
        return false;
    }
    return lower_ascii(std::string(text.substr(text.size() - suffix.size()))) == suffix;
}

std::uint16_t read_u16(const unsigned char* p) {
    return static_cast<std::uint16_t>(p[0]) | (static_cast<std::uint16_t>(p[1]) << 8);
}

// Extracts one STORE or DEFLATE ZIP entry directly to `dst_path` in 64 KiB chunks while checking
// uncompressed size bounds and CRC-32 (never loading large source files into RAM).
bool stream_extract_entry_to_file(const fs::path& zip_path, const archive::SourceCdRecord& rec,
                                  const fs::path& dst_path, std::uint64_t max_bytes,
                                  std::string& error_out) {
    if ((rec.flags & 0x0001u) != 0) {
        error_out = "encrypted ZIP entry is not supported";
        return false;
    }
    if (rec.method != 0 && rec.method != 8) {
        error_out = "unsupported ZIP compression method for " + rec.raw_name;
        return false;
    }
    if (rec.uncompressed_size > max_bytes) {
        error_out = "ZIP entry exceeds maximum allowed size";
        return false;
    }
    if (rec.uncompressed_size > kZipBombCheckFloor && rec.compressed_size > 0 &&
        rec.uncompressed_size / rec.compressed_size > kMaxCompressionRatio) {
        error_out = "ZIP entry exceeds safe compression ratio";
        return false;
    }

    std::ifstream in(zip_path, std::ios::binary);
    if (!in) {
        error_out = "cannot open archive for reading";
        return false;
    }
    unsigned char lfh[30];
    in.seekg(static_cast<std::streamoff>(rec.local_header_offset));
    in.read(reinterpret_cast<char*>(lfh), sizeof(lfh));
    if (!in || in.gcount() != sizeof(lfh) || lfh[0] != 0x50 || lfh[1] != 0x4B || lfh[2] != 0x03 ||
        lfh[3] != 0x04) {
        error_out = "damaged ZIP local file header";
        return false;
    }
    const std::uint16_t name_len = read_u16(lfh + 26);
    const std::uint16_t extra_len = read_u16(lfh + 28);
    in.seekg(static_cast<std::streamoff>(rec.local_header_offset + 30 + name_len + extra_len));
    if (!in) {
        error_out = "truncated ZIP local file header";
        return false;
    }

    std::error_code ec;
    if (!dst_path.parent_path().empty()) {
        fs::create_directories(dst_path.parent_path(), ec);
    }
    std::ofstream out(dst_path, std::ios::binary | std::ios::trunc);
    if (!out) {
        error_out = "cannot write extracted file to scratch directory";
        return false;
    }

    uLong crc = ::crc32(0L, Z_NULL, 0);
    std::uint64_t total_out = 0;

    if (rec.method == 0) {
        std::array<char, kStreamChunkBytes> buf{};
        std::uint64_t remaining = rec.compressed_size;
        while (remaining > 0) {
            const std::size_t step =
                static_cast<std::size_t>(std::min<std::uint64_t>(remaining, buf.size()));
            in.read(buf.data(), static_cast<std::streamsize>(step));
            if (!in || static_cast<std::size_t>(in.gcount()) != step) {
                error_out = "unexpected EOF while reading stored ZIP entry";
                return false;
            }
            out.write(buf.data(), static_cast<std::streamsize>(step));
            if (!out) {
                error_out = "failed writing extracted entry";
                return false;
            }
            crc = ::crc32(crc, reinterpret_cast<const Bytef*>(buf.data()), static_cast<uInt>(step));
            total_out += step;
            remaining -= step;
            if (total_out > max_bytes) {
                error_out = "extracted entry exceeded size limit";
                return false;
            }
        }
    } else {
        z_stream zs{};
        if (inflateInit2(&zs, -MAX_WBITS) != Z_OK) {
            error_out = "zlib inflateInit2 failed";
            return false;
        }
        struct ZGuard {
            z_stream* s;
            ~ZGuard() { inflateEnd(s); }
        } guard{&zs};

        std::array<unsigned char, kStreamChunkBytes> in_buf{};
        std::array<unsigned char, kStreamChunkBytes> out_buf{};
        std::uint64_t remaining = rec.compressed_size;
        bool stream_end = false;
        while (!stream_end) {
            if (zs.avail_in == 0 && remaining > 0) {
                const std::size_t step =
                    static_cast<std::size_t>(std::min<std::uint64_t>(remaining, in_buf.size()));
                in.read(reinterpret_cast<char*>(in_buf.data()), static_cast<std::streamsize>(step));
                if (!in || static_cast<std::size_t>(in.gcount()) != step) {
                    error_out = "unexpected EOF in compressed ZIP entry";
                    return false;
                }
                zs.next_in = in_buf.data();
                zs.avail_in = static_cast<uInt>(step);
                remaining -= step;
            }
            zs.next_out = out_buf.data();
            zs.avail_out = static_cast<uInt>(out_buf.size());
            const int ret = ::inflate(&zs, Z_NO_FLUSH);
            if (ret != Z_OK && ret != Z_STREAM_END) {
                error_out = "corrupt deflate stream in ZIP entry";
                return false;
            }
            const std::size_t produced = out_buf.size() - zs.avail_out;
            if (produced > 0) {
                total_out += produced;
                if (total_out > max_bytes || total_out > rec.uncompressed_size + 1024) {
                    error_out = "ZIP entry expanded beyond declared size";
                    return false;
                }
                out.write(reinterpret_cast<const char*>(out_buf.data()),
                          static_cast<std::streamsize>(produced));
                if (!out) {
                    error_out = "failed writing decompressed entry";
                    return false;
                }
                crc = ::crc32(crc, out_buf.data(), static_cast<uInt>(produced));
            }
            if (ret == Z_STREAM_END) {
                stream_end = true;
            } else if (zs.avail_in == 0 && remaining == 0 && produced == 0) {
                error_out = "truncated deflate stream";
                return false;
            }
        }
    }

    out.flush();
    out.close();
    if (!out) {
        error_out = "failed closing extracted file";
        return false;
    }
    if (total_out != rec.uncompressed_size) {
        error_out = "extracted byte count mismatch";
        return false;
    }
    if (static_cast<std::uint32_t>(crc) != rec.crc32) {
        error_out = "ZIP CRC-32 verification failed";
        return false;
    }
    return true;
}

bool validate_source_magic(const fs::path& file_path, std::string_view media_type,
                           std::string& error_out) {
    std::ifstream in(file_path, std::ios::binary);
    if (!in) {
        error_out = "cannot read extracted source file";
        return false;
    }
    std::array<unsigned char, 1024> head{};
    in.read(reinterpret_cast<char*>(head.data()), static_cast<std::streamsize>(head.size()));
    const auto got = static_cast<std::size_t>(std::max<std::streamsize>(0, in.gcount()));
    if (got == 0) {
        error_out = "embedded source file is empty";
        return false;
    }
    const std::string mime = lower_ascii(std::string(media_type));
    if (mime == "application/pdf") {
        const std::string_view view(reinterpret_cast<const char*>(head.data()), got);
        if (view.find("%PDF-") == std::string_view::npos) {
            error_out = "embedded PDF source does not have a valid %PDF- header";
            return false;
        }
        return true;
    }
    if (mime == "image/png") {
        static constexpr unsigned char kPngSig[8] = {0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
        if (got < sizeof(kPngSig) || std::memcmp(head.data(), kPngSig, sizeof(kPngSig)) != 0) {
            error_out = "embedded PNG source does not have a valid PNG header";
            return false;
        }
        return true;
    }
    if (mime == "image/jpeg" || mime == "image/jpg") {
        if (got < 3 || head[0] != 0xFF || head[1] != 0xD8 || head[2] != 0xFF) {
            error_out = "embedded JPEG source does not have a valid JPEG header";
            return false;
        }
        return true;
    }
    if (mime == "image/tiff") {
        const bool le =
            got >= 4 && head[0] == 'I' && head[1] == 'I' &&
            ((head[2] == 0x2A && head[3] == 0x00) || (head[2] == 0x2B && head[3] == 0x00));
        const bool be =
            got >= 4 && head[0] == 'M' && head[1] == 'M' &&
            ((head[2] == 0x00 && head[3] == 0x2A) || (head[2] == 0x00 && head[3] == 0x2B));
        if (!le && !be) {
            error_out = "embedded TIFF source does not have a valid TIFF header";
            return false;
        }
        return true;
    }
    if (mime == "image/webp") {
        if (got < 12 || std::memcmp(head.data(), "RIFF", 4) != 0 ||
            std::memcmp(head.data() + 8, "WEBP", 4) != 0) {
            error_out = "embedded WebP source does not have a valid RIFF/WEBP header";
            return false;
        }
        return true;
    }
    if (mime == "image/bmp") {
        if (got < 2 || head[0] != 'B' || head[1] != 'M') {
            error_out = "embedded BMP source does not have a valid BM header";
            return false;
        }
        return true;
    }
    if (mime == "image/gif") {
        if (got < 6 || (std::memcmp(head.data(), "GIF87a", 6) != 0 &&
                        std::memcmp(head.data(), "GIF89a", 6) != 0)) {
            error_out = "embedded GIF source does not have a valid GIF header";
            return false;
        }
        return true;
    }
    return true;
}

}  // namespace

bool is_ocr_project_archive(const fs::path& path) {
    std::error_code ec;
    if (!fs::is_regular_file(path, ec)) {
        return false;
    }
    if (archive::detect_kind(path) != archive::Kind::zip) {
        return false;
    }
    const auto sz = fs::file_size(path, ec);
    if (ec || sz < 22 || sz > kMaxArchiveBytes) {
        return false;
    }
    try {
        std::ifstream in(path, std::ios::binary);
        if (!in) {
            return false;
        }
        const auto records = archive::read_source_central_directory(
            in, static_cast<std::uint64_t>(sz), platform::utf8_from_path(path));
        bool has_project_xml = false;
        bool has_source_entry = false;
        for (const auto& r : records) {
            if (has_unsafe_entry_name(r.raw_name)) {
                return false;
            }
            if (ends_with_ci(r.raw_name, ".fb2") || ends_with_ci(r.raw_name, ".fbd")) {
                return false;
            }
            if (r.raw_name == "project.xml") {
                has_project_xml = true;
            } else if (is_source_entry_path(r.raw_name)) {
                has_source_entry = true;
            }
        }
        return has_project_xml && has_source_entry;
    } catch (...) {
        return false;
    }
}

ArchiveOpenResult open_ocr_project_archive(const fs::path& archive_path,
                                           const fs::path& extract_dir) {
    ArchiveOpenResult res;
    std::error_code ec;
    if (!fs::is_regular_file(archive_path, ec)) {
        res.error = "OCR project file does not exist";
        return res;
    }
    const auto sz = fs::file_size(archive_path, ec);
    if (ec) {
        res.error = "cannot read OCR project file size";
        return res;
    }
    if (static_cast<std::uint64_t>(sz) > kMaxArchiveBytes) {
        res.error = "OCR project archive exceeds 2 GiB limit";
        return res;
    }
    if (archive::detect_kind(archive_path) != archive::Kind::zip) {
        res.error = "file is not a valid .fb2ocr ZIP archive";
        return res;
    }

    std::vector<archive::SourceCdRecord> records;
    try {
        std::ifstream in(archive_path, std::ios::binary);
        if (!in) {
            res.error = "cannot open .fb2ocr archive";
            return res;
        }
        records = archive::read_source_central_directory(in, static_cast<std::uint64_t>(sz),
                                                         platform::utf8_from_path(archive_path));
    } catch (const std::exception& e) {
        res.error = e.what();
        return res;
    }

    std::map<std::string, const archive::SourceCdRecord*> by_name;
    for (const auto& rec : records) {
        if (has_unsafe_entry_name(rec.raw_name)) {
            res.error = "archive contains unsafe path traversal entry";
            return res;
        }
        if ((rec.flags & 0x0001u) != 0) {
            res.error = "encrypted .fb2ocr archives are not supported";
            return res;
        }
        if (!by_name.emplace(rec.raw_name, &rec).second) {
            res.error = "archive contains duplicate entry: " + rec.raw_name;
            return res;
        }
    }

    const auto xml_it = by_name.find("project.xml");
    if (xml_it == by_name.end()) {
        res.error = "archive is missing required project.xml";
        return res;
    }
    const archive::SourceCdRecord* xml_rec = xml_it->second;
    if (xml_rec->uncompressed_size > kMaxProjectXmlBytes) {
        res.error = "project.xml exceeds 128 MiB limit";
        return res;
    }
    if (xml_rec->uncompressed_size > kZipBombCheckFloor &&
        (xml_rec->compressed_size == 0 ||
         xml_rec->uncompressed_size / xml_rec->compressed_size > kMaxCompressionRatio)) {
        res.error = "project.xml compression ratio exceeds safety limit";
        return res;
    }

    fs::create_directories(extract_dir, ec);
    const fs::path xml_tmp = extract_dir / "project_read.xml";
    std::string extract_err;
    if (!stream_extract_entry_to_file(archive_path, *xml_rec, xml_tmp, kMaxProjectXmlBytes,
                                      extract_err)) {
        std::error_code rm_ec;
        fs::remove(xml_tmp, rm_ec);
        res.error = extract_err;
        return res;
    }

    std::string xml_bytes;
    try {
        xml_bytes = atomic_file::read_file(xml_tmp);
    } catch (const std::exception& e) {
        std::error_code rm_ec;
        fs::remove(xml_tmp, rm_ec);
        res.error = e.what();
        return res;
    }
    {
        std::error_code rm_ec;
        fs::remove(xml_tmp, rm_ec);
    }

    XmlParseResult parsed = parse_project_xml(xml_bytes);
    res.loaded_schema_version = parsed.loaded_schema_version;
    if (!parsed.ok) {
        res.unsupported_version = parsed.unsupported_version;
        res.error = parsed.error;
        return res;
    }
    if (parsed.project.schema_version < 2) {
        res.unsupported_version = true;
        res.error =
            "This .fb2ocr project uses an outdated pre-release schema (v1); please "
            "re-import the original PDF.";
        return res;
    }
    if (parsed.project.pages.empty()) {
        res.error = "project.xml declares no pages";
        return res;
    }

    // Extract every page PNG (verifying PNG signature + CRC + cumulative size) and every optional
    // embedded text JSON sidecar into `extract_dir`.
    std::vector<fs::path> created_files;
    auto cleanup_extracted = [&] {
        std::error_code rm_ec;
        for (const auto& f : created_files) {
            fs::remove(f, rm_ec);
        }
    };

    std::uint64_t total_extracted = xml_rec->uncompressed_size;
    std::map<std::string, fs::path> extracted_pages;
    std::map<std::string, fs::path> extracted_texts;
    for (const auto& page : parsed.project.pages) {
        if (has_unsafe_entry_name(page.image_entry) || !is_page_png_entry_path(page.image_entry)) {
            cleanup_extracted();
            res.error = "project.xml declares unsafe page image entry: " + page.image_entry;
            return res;
        }
        const auto rec_it = by_name.find(page.image_entry);
        if (rec_it == by_name.end()) {
            cleanup_extracted();
            res.error = "archive is missing page image entry: " + page.image_entry;
            return res;
        }
        const archive::SourceCdRecord* rec = rec_it->second;
        if (rec->uncompressed_size > kMaxArchiveBytes ||
            total_extracted > kMaxArchiveBytes - rec->uncompressed_size) {
            cleanup_extracted();
            res.error = "extracted project pages exceed 2 GiB limit";
            return res;
        }
        total_extracted += rec->uncompressed_size;

        const fs::path dst_png = extract_dir / platform::path_from_utf8(page.image_entry);
        if (!stream_extract_entry_to_file(archive_path, *rec, dst_png, kMaxArchiveBytes,
                                          extract_err)) {
            cleanup_extracted();
            res.error = extract_err;
            return res;
        }
        created_files.push_back(dst_png);

        std::string magic_err;
        if (!validate_source_magic(dst_png, "image/png", magic_err)) {
            cleanup_extracted();
            res.error = magic_err;
            return res;
        }
        extracted_pages[page.id] = dst_png;

        if (!page.text_entry.empty()) {
            if (has_unsafe_entry_name(page.text_entry) || page.text_entry.rfind("pages/", 0) != 0 ||
                page.text_entry.back() == '/') {
                cleanup_extracted();
                res.error = "project.xml declares unsafe page text entry: " + page.text_entry;
                return res;
            }
            const auto txt_it = by_name.find(page.text_entry);
            if (txt_it == by_name.end()) {
                cleanup_extracted();
                res.error = "archive is missing page text entry: " + page.text_entry;
                return res;
            }
            const archive::SourceCdRecord* trec = txt_it->second;
            if (trec->uncompressed_size > kMaxPageTextJsonBytes ||
                total_extracted > kMaxArchiveBytes - trec->uncompressed_size) {
                cleanup_extracted();
                res.error = "page embedded text entry exceeds size limit";
                return res;
            }
            total_extracted += trec->uncompressed_size;
            const fs::path dst_txt = extract_dir / platform::path_from_utf8(page.text_entry);
            if (!stream_extract_entry_to_file(archive_path, *trec, dst_txt, kMaxPageTextJsonBytes,
                                              extract_err)) {
                cleanup_extracted();
                res.error = extract_err;
                return res;
            }
            created_files.push_back(dst_txt);
            extracted_texts[page.id] = dst_txt;
        }
    }

    // Extract project trained fonts (<= 64 MiB, validated TessdataManager header) and lightweight
    // training line PNG snapshots (<= 4 MiB, PNG magic) declared in schema v3 archives.
    std::map<std::string, fs::path> extracted_fonts;
    std::map<std::string, fs::path> extracted_training_lines;
    std::set<std::string> declared_font_entries;
    std::map<std::string, fs::path> extracted_line_by_entry;
    for (const auto& font : parsed.project.trained_fonts) {
        if (font.has_model && !font.model_entry.empty()) {
            if (has_unsafe_entry_name(font.model_entry) ||
                !is_font_model_entry_path(font.model_entry)) {
                cleanup_extracted();
                res.error = "project.xml declares unsafe trained font path: " + font.model_entry;
                return res;
            }
            declared_font_entries.insert(font.model_entry);
            const auto fit = by_name.find(font.model_entry);
            if (fit == by_name.end()) {
                cleanup_extracted();
                res.error = "archive is missing trained font entry: " + font.model_entry;
                return res;
            }
            const archive::SourceCdRecord* frec = fit->second;
            if (frec->uncompressed_size > kMaxTrainedFontBytes ||
                total_extracted > kMaxArchiveBytes - frec->uncompressed_size) {
                cleanup_extracted();
                res.error = "trained font entry exceeds size limit: " + font.model_entry;
                return res;
            }
            total_extracted += frec->uncompressed_size;
            const fs::path dst_font = extract_dir / platform::path_from_utf8(font.model_entry);
            if (!stream_extract_entry_to_file(archive_path, *frec, dst_font, kMaxTrainedFontBytes,
                                              extract_err)) {
                cleanup_extracted();
                res.error = extract_err;
                return res;
            }
            created_files.push_back(dst_font);
            if (const std::string td_err = ocr::validate_traineddata_file(dst_font);
                !td_err.empty()) {
                cleanup_extracted();
                res.error =
                    "embedded trained font is invalid (" + td_err + "): " + font.model_entry;
                return res;
            }
            extracted_fonts[font.id] = dst_font;
        }
        for (const auto& line : font.samples) {
            if (has_unsafe_entry_name(line.image_entry) ||
                !is_training_line_png_entry_path(line.image_entry)) {
                cleanup_extracted();
                res.error = "project.xml declares unsafe training line path: " + line.image_entry;
                return res;
            }
            declared_font_entries.insert(line.image_entry);
            if (const auto shared_it = extracted_line_by_entry.find(line.image_entry);
                shared_it != extracted_line_by_entry.end()) {
                extracted_training_lines[font.id + "/" + line.id] = shared_it->second;
                continue;
            }
            const auto lit = by_name.find(line.image_entry);
            if (lit == by_name.end()) {
                cleanup_extracted();
                res.error = "archive is missing training line image: " + line.image_entry;
                return res;
            }
            const archive::SourceCdRecord* lrec = lit->second;
            if (lrec->uncompressed_size > kMaxTrainingLinePngBytes ||
                total_extracted > kMaxArchiveBytes - lrec->uncompressed_size) {
                cleanup_extracted();
                res.error = "training line image exceeds 4 MiB limit: " + line.image_entry;
                return res;
            }
            total_extracted += lrec->uncompressed_size;
            const fs::path dst_line = extract_dir / platform::path_from_utf8(line.image_entry);
            if (!stream_extract_entry_to_file(archive_path, *lrec, dst_line,
                                              kMaxTrainingLinePngBytes, extract_err)) {
                cleanup_extracted();
                res.error = extract_err;
                return res;
            }
            created_files.push_back(dst_line);
            std::string magic_err;
            if (!validate_source_magic(dst_line, "image/png", magic_err)) {
                cleanup_extracted();
                res.error = magic_err;
                return res;
            }
            extracted_line_by_entry[line.image_entry] = dst_line;
            extracted_training_lines[font.id + "/" + line.id] = dst_line;
        }
    }

    // Reject any undeclared `fonts/` archive entry absent from project.xml.
    for (const auto& [entry_name, rec] : by_name) {
        (void)rec;
        if (entry_name.rfind("fonts/", 0) == 0 && !entry_name.empty() && entry_name.back() != '/' &&
            !declared_font_entries.contains(entry_name)) {
            cleanup_extracted();
            res.error = "archive contains undeclared fonts/ entry: " + entry_name;
            return res;
        }
    }

    res.ok = true;
    res.project = std::move(parsed.project);
    res.extracted_pages = std::move(extracted_pages);
    res.extracted_texts = std::move(extracted_texts);
    res.extracted_fonts = std::move(extracted_fonts);
    res.extracted_training_lines = std::move(extracted_training_lines);
    return res;
}

bool save_ocr_project_archive(const fs::path& target_path, const OcrProjectDocument& input_project,
                              const fs::path& assets_root,
                              const std::optional<fs::path>& previous_archive_path,
                              std::string& error_out, std::uint64_t& bytes_written_out,
                              const SaveProgressFn& on_progress, const SaveCancelFn& is_cancelled) {
    bytes_written_out = 0;
    const std::string target_label = platform::utf8_from_path(target_path);

    OcrProjectDocument project = input_project;
    project.schema_version = kProjectSchemaVersion;
    normalize_project(project);
    if (project.pages.empty()) {
        error_out = "cannot save an OCR project with no pages";
        return false;
    }

    // Serialize and self-verify project.xml with hardened libxml2 before touching disk.
    const std::string xml_bytes = serialize_project_xml(project);
    const XmlParseResult self_check = parse_project_xml(xml_bytes);
    if (!self_check.ok) {
        error_out = "internal XML validation failed: " + self_check.error;
        return false;
    }

    // Index STORE (method 0) and DEFLATE (method 8) entries in `previous_archive_path` for
    // zero-copy 64 KiB raw pass-through on unchanged pages, training lines, and .traineddata files.
    std::ifstream prev_stream;
    std::map<std::string, archive::SourceCdRecord> prev_stored_records;
    std::map<std::string, archive::SourceCdRecord> prev_deflated_records;
    if (previous_archive_path.has_value()) {
        std::error_code ec;
        const auto sz = fs::file_size(*previous_archive_path, ec);
        if (!ec && sz >= 22) {
            prev_stream.open(*previous_archive_path, std::ios::binary);
            if (prev_stream) {
                try {
                    const auto recs = archive::read_source_central_directory(
                        prev_stream, static_cast<std::uint64_t>(sz),
                        platform::utf8_from_path(*previous_archive_path));
                    for (const auto& r : recs) {
                        if ((r.flags & 0x0001u) != 0 || has_unsafe_entry_name(r.raw_name)) {
                            continue;
                        }
                        if (r.method == 0) {
                            prev_stored_records[r.raw_name] = r;
                        } else if (r.method == 8) {
                            prev_deflated_records[r.raw_name] = r;
                        }
                    }
                } catch (...) {
                    prev_stored_records.clear();
                    prev_deflated_records.clear();
                }
            }
        }
        if (prev_stored_records.empty() && prev_deflated_records.empty() && prev_stream.is_open()) {
            prev_stream.close();
        }
    }

    struct WritePlan {
        std::string target_entry;
        bool deflate = false;
        const archive::SourceCdRecord* raw_rec = nullptr;
        fs::path disk_path;
    };
    std::vector<WritePlan> plans;
    plans.reserve(project.pages.size() * 2);

    std::uint64_t total_bytes = xml_bytes.size();
    bool uses_prev_stream = false;

    for (const auto& page : project.pages) {
        // 1. Lossless PNG stored without recompression (ZIP method 0 / STORE).
        WritePlan img_plan;
        img_plan.target_entry = page.image_entry;
        img_plan.deflate = false;
        if (const auto it = prev_stored_records.find(page.image_entry);
            it != prev_stored_records.end()) {
            img_plan.raw_rec = &it->second;
            total_bytes += it->second.compressed_size;
            uses_prev_stream = true;
        } else {
            const fs::path disk = assets_root / platform::path_from_utf8(page.image_entry);
            std::error_code ec;
            if (!fs::is_regular_file(disk, ec)) {
                if (prev_stream.is_open()) {
                    prev_stream.close();
                }
                error_out = "page image file is unavailable on disk: " + page.image_entry;
                return false;
            }
            const auto file_sz = fs::file_size(disk, ec);
            if (ec) {
                if (prev_stream.is_open()) {
                    prev_stream.close();
                }
                error_out = "cannot read page image size: " + page.image_entry;
                return false;
            }
            img_plan.disk_path = disk;
            total_bytes += static_cast<std::uint64_t>(file_sz);
        }
        plans.push_back(std::move(img_plan));

        // 2. Optional embedded text sidecar JSON (DEFLATE).
        if (page.has_embedded_text && !page.text_entry.empty()) {
            const fs::path disk = assets_root / platform::path_from_utf8(page.text_entry);
            std::error_code ec;
            if (!fs::is_regular_file(disk, ec)) {
                if (prev_stream.is_open()) {
                    prev_stream.close();
                }
                error_out = "page embedded text file is unavailable on disk: " + page.text_entry;
                return false;
            }
            const auto file_sz = fs::file_size(disk, ec);
            if (ec) {
                if (prev_stream.is_open()) {
                    prev_stream.close();
                }
                error_out = "cannot read page embedded text size: " + page.text_entry;
                return false;
            }
            WritePlan txt_plan;
            txt_plan.target_entry = page.text_entry;
            txt_plan.deflate = true;
            txt_plan.disk_path = disk;
            total_bytes += static_cast<std::uint64_t>(file_sz);
            plans.push_back(std::move(txt_plan));
        }
    }

    // 3. Project trained fonts (DEFLATE with CRC-verified raw pass-through) and line PNGs (STORE).
    // Deduplicate target ZIP entry names so shared line snapshots never produce duplicate records.
    std::set<std::string> planned_font_entries;
    for (const auto& font : project.trained_fonts) {
        if (font.has_model && !font.model_entry.empty() &&
            planned_font_entries.insert(font.model_entry).second) {
            const fs::path disk = assets_root / platform::path_from_utf8(font.model_entry);
            std::error_code ec;
            const bool disk_exists = fs::is_regular_file(disk, ec);
            const auto prev_it = prev_deflated_records.find(font.model_entry);
            WritePlan font_plan;
            font_plan.target_entry = font.model_entry;
            font_plan.deflate = true;
            if (prev_it != prev_deflated_records.end() &&
                (!disk_exists || file_matches_zip_record(disk, prev_it->second))) {
                font_plan.raw_rec = &prev_it->second;
                total_bytes += prev_it->second.compressed_size;
                uses_prev_stream = true;
            } else if (disk_exists) {
                const auto file_sz = fs::file_size(disk, ec);
                if (ec) {
                    if (prev_stream.is_open()) {
                        prev_stream.close();
                    }
                    error_out = "cannot read trained font size: " + font.model_entry;
                    return false;
                }
                font_plan.disk_path = disk;
                total_bytes += static_cast<std::uint64_t>(file_sz);
            } else {
                if (prev_stream.is_open()) {
                    prev_stream.close();
                }
                error_out = "trained font file is unavailable on disk: " + font.model_entry;
                return false;
            }
            plans.push_back(std::move(font_plan));
        }

        for (const auto& line : font.samples) {
            if (!planned_font_entries.insert(line.image_entry).second) {
                continue;
            }
            const fs::path disk = assets_root / platform::path_from_utf8(line.image_entry);
            std::error_code ec;
            const bool disk_exists = fs::is_regular_file(disk, ec);
            const auto prev_it = prev_stored_records.find(line.image_entry);
            WritePlan line_plan;
            line_plan.target_entry = line.image_entry;
            line_plan.deflate = false;
            if (prev_it != prev_stored_records.end() &&
                (!disk_exists || file_matches_zip_record(disk, prev_it->second))) {
                line_plan.raw_rec = &prev_it->second;
                total_bytes += prev_it->second.compressed_size;
                uses_prev_stream = true;
            } else if (disk_exists) {
                const auto file_sz = fs::file_size(disk, ec);
                if (ec) {
                    if (prev_stream.is_open()) {
                        prev_stream.close();
                    }
                    error_out = "cannot read training line image size: " + line.image_entry;
                    return false;
                }
                line_plan.disk_path = disk;
                total_bytes += static_cast<std::uint64_t>(file_sz);
            } else {
                if (prev_stream.is_open()) {
                    prev_stream.close();
                }
                error_out = "training line image is unavailable on disk: " + line.image_entry;
                return false;
            }
            plans.push_back(std::move(line_plan));
        }
    }

    if (!uses_prev_stream && prev_stream.is_open()) {
        prev_stream.close();
    }

    fs::path temp_path;
    try {
        temp_path = atomic_file::make_sibling_temp_path(target_path);
    } catch (const std::exception& e) {
        if (prev_stream.is_open()) {
            prev_stream.close();
        }
        error_out = e.what();
        return false;
    }

    auto cleanup_temp = [&] {
        std::error_code rm_ec;
        if (!temp_path.empty()) {
            fs::remove(temp_path, rm_ec);
        }
    };

    try {
        {
            archive::StreamingZipWriter writer(temp_path, target_label, on_progress, is_cancelled,
                                               total_bytes);
            writer.write_memory_entry("project.xml", /*deflate=*/true, xml_bytes);
            for (const auto& plan : plans) {
                if (plan.raw_rec != nullptr) {
                    const std::string override_name = plan.raw_rec->raw_name == plan.target_entry
                                                          ? std::string{}
                                                          : plan.target_entry;
                    writer.write_raw_from_source(prev_stream, *plan.raw_rec, override_name);
                } else {
                    writer.write_disk_file(plan.target_entry, plan.deflate, plan.disk_path);
                }
            }
            writer.finish();
        }

        // Always close previous archive handle before atomic replace (Windows safety when saving in
        // place over the open .fb2ocr).
        if (prev_stream.is_open()) {
            prev_stream.close();
        }

        std::error_code sz_ec;
        const auto written = fs::file_size(temp_path, sz_ec);
        atomic_file::replace_from_temp(target_path, temp_path);
        bytes_written_out = sz_ec ? 0u : static_cast<std::uint64_t>(written);
        return true;
    } catch (const archive::StreamingZipError& e) {
        if (prev_stream.is_open()) {
            prev_stream.close();
        }
        cleanup_temp();
        error_out = e.code == "cancelled" ? "cancelled" : e.detail;
        return false;
    } catch (const std::exception& e) {
        if (prev_stream.is_open()) {
            prev_stream.close();
        }
        cleanup_temp();
        error_out = e.what();
        return false;
    }
}

}  // namespace mfbe::ocr_project
