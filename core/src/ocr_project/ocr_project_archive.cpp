// Feature 025 (T045; contracts/project-format.md §1):
// .fb2ocr archive sniffer, hostile-archive validator, scratch source.pdf extractor, and
// atomic streaming writer with zero-copy 64 KiB raw pass-through for unchanged source.pdf.
#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_project.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <set>
#include <string>
#include <string_view>
#include <zlib.h>

namespace mfbe::ocr_project {
namespace {

namespace fs = std::filesystem;

constexpr std::uint64_t kMaxArchiveBytes = 2ull * 1024 * 1024 * 1024;  // 2 GiB
constexpr std::uint64_t kMaxProjectXmlBytes = 128ull * 1024 * 1024;    // 128 MiB
constexpr std::uint64_t kZipBombCheckFloor = 1ull * 1024 * 1024;       // 1 MiB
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
// uncompressed size bounds and CRC-32 (never loading large PDFs into RAM).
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

bool has_pdf_header(const fs::path& pdf_path) {
    std::ifstream in(pdf_path, std::ios::binary);
    if (!in) {
        return false;
    }
    std::string head(1024, '\0');
    in.read(head.data(), static_cast<std::streamsize>(head.size()));
    const std::streamsize got = in.gcount();
    if (got < 5) {
        return false;
    }
    head.resize(static_cast<std::size_t>(got));
    return head.find("%PDF-") != std::string::npos;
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
        bool has_source_pdf = false;
        for (const auto& r : records) {
            if (has_unsafe_entry_name(r.raw_name)) {
                return false;
            }
            if (ends_with_ci(r.raw_name, ".fb2") || ends_with_ci(r.raw_name, ".fbd")) {
                return false;
            }
            if (r.raw_name == "project.xml") {
                has_project_xml = true;
            } else if (r.raw_name == "source.pdf") {
                has_source_pdf = true;
            }
        }
        return has_project_xml && has_source_pdf;
    } catch (...) {
        return false;
    }
}

ArchiveOpenResult open_ocr_project_archive(const fs::path& archive_path,
                                           const fs::path& extracted_pdf_path) {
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

    std::set<std::string> seen_names;
    const archive::SourceCdRecord* xml_rec = nullptr;
    const archive::SourceCdRecord* pdf_rec = nullptr;

    for (const auto& rec : records) {
        if (has_unsafe_entry_name(rec.raw_name)) {
            res.error = "archive contains unsafe path traversal entry";
            return res;
        }
        if ((rec.flags & 0x0001u) != 0) {
            res.error = "encrypted .fb2ocr archives are not supported";
            return res;
        }
        if (!seen_names.insert(rec.raw_name).second) {
            res.error = "archive contains duplicate entry: " + rec.raw_name;
            return res;
        }
        if (rec.raw_name == "project.xml") {
            xml_rec = &rec;
        } else if (rec.raw_name == "source.pdf") {
            pdf_rec = &rec;
        }
    }

    if (xml_rec == nullptr || pdf_rec == nullptr) {
        res.error = "archive is missing required project.xml or source.pdf";
        return res;
    }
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

    // Extract project.xml into a temporary scratch sibling and parse with hardened libxml2.
    const fs::path xml_tmp = extracted_pdf_path.parent_path() / "project_read.xml";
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
    if (!parsed.ok) {
        res.unsupported_version = parsed.unsupported_version;
        res.error = parsed.error;
        return res;
    }

    // Stream source.pdf directly to scratch folder and verify %PDF- header.
    if (!stream_extract_entry_to_file(archive_path, *pdf_rec, extracted_pdf_path, kMaxArchiveBytes,
                                      extract_err)) {
        std::error_code rm_ec;
        fs::remove(extracted_pdf_path, rm_ec);
        res.error = extract_err;
        return res;
    }
    if (!has_pdf_header(extracted_pdf_path)) {
        std::error_code rm_ec;
        fs::remove(extracted_pdf_path, rm_ec);
        res.error = "embedded source.pdf does not have a valid %PDF- header";
        return res;
    }

    res.ok = true;
    res.project = std::move(parsed.project);
    return res;
}

bool save_ocr_project_archive(const fs::path& target_path, const OcrProjectDocument& project,
                              const fs::path& source_pdf_disk_path,
                              const std::optional<fs::path>& previous_archive_path,
                              std::string& error_out, std::uint64_t& bytes_written_out,
                              const SaveProgressFn& on_progress, const SaveCancelFn& is_cancelled) {
    bytes_written_out = 0;
    const std::string target_label = platform::utf8_from_path(target_path);

    // Serialize and self-verify project.xml with hardened libxml2 before touching disk.
    const std::string xml_bytes = serialize_project_xml(project);
    const XmlParseResult self_check = parse_project_xml(xml_bytes);
    if (!self_check.ok) {
        error_out = "internal XML validation failed: " + self_check.error;
        return false;
    }

    // Prefer zero-copy 64 KiB raw pass-through of `source.pdf` from `previous_archive_path` when
    // available and stored cleanly; otherwise stream `source_pdf_disk_path` as STORE.
    std::ifstream prev_stream;
    std::optional<archive::SourceCdRecord> raw_pdf_rec;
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
                        if (r.raw_name == "source.pdf" && r.method == 0 &&
                            (r.flags & 0x0001u) == 0) {
                            raw_pdf_rec = r;
                            break;
                        }
                    }
                } catch (...) {
                    raw_pdf_rec.reset();
                }
            }
        }
        if (!raw_pdf_rec.has_value() && prev_stream.is_open()) {
            prev_stream.close();
        }
    }

    std::uint64_t total_bytes = xml_bytes.size();
    if (raw_pdf_rec.has_value()) {
        total_bytes += raw_pdf_rec->compressed_size;
    } else {
        std::error_code ec;
        if (!fs::is_regular_file(source_pdf_disk_path, ec)) {
            error_out = "source PDF is unavailable on disk";
            return false;
        }
        const auto pdf_sz = fs::file_size(source_pdf_disk_path, ec);
        if (ec) {
            error_out = "cannot read source PDF size";
            return false;
        }
        total_bytes += static_cast<std::uint64_t>(pdf_sz);
    }

    fs::path temp_path;
    try {
        temp_path = atomic_file::make_sibling_temp_path(target_path);
    } catch (const std::exception& e) {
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
            if (raw_pdf_rec.has_value()) {
                writer.write_raw_from_source(prev_stream, *raw_pdf_rec);
            } else {
                writer.write_disk_file("source.pdf", /*deflate=*/false, source_pdf_disk_path);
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
