// Shared streaming ZIP64-capable temp-file atomic writer with 64 KiB raw-slice pass-through
// (extracted from core/src/package/fbd_package_zip_writer.cpp for Feature 022 & Feature 025 D2).
#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <stdexcept>
#include <string>
#include <vector>

namespace mfbe::archive {

struct StreamingZipError : std::runtime_error {
    std::string code;
    std::string item;
    std::string detail;

    StreamingZipError(std::string code_, std::string item_, std::string detail_)
        : std::runtime_error(detail_),
          code(std::move(code_)),
          item(std::move(item_)),
          detail(std::move(detail_)) {}
};

using StreamingZipProgress =
    std::function<void(std::uint64_t done_bytes, std::uint64_t total_bytes)>;
using StreamingZipCancel = std::function<bool()>;
using StreamingZipReadChunk = std::function<std::size_t(char* dst, std::size_t cap)>;

struct SourceCdRecord {
    std::uint16_t version_made = 20;
    std::uint16_t version_needed = 20;
    std::uint16_t flags = 0;
    std::uint16_t method = 0;
    std::uint16_t dos_time = 0;
    std::uint16_t dos_date = 0;
    std::uint32_t crc32 = 0;
    std::uint64_t compressed_size = 0;
    std::uint64_t uncompressed_size = 0;
    std::uint16_t internal_attr = 0;
    std::uint32_t external_attr = 0;
    std::uint64_t local_header_offset = 0;
    std::string raw_name;
    std::string extra;
    std::string comment;
};

// Parses every Central Directory header of an existing ZIP32/ZIP64 archive (CD capped at 256 MiB).
std::vector<SourceCdRecord> read_source_central_directory(std::ifstream& in,
                                                          std::uint64_t file_size,
                                                          const std::string& zip_label);

// Streams entries into a temporary ZIP64 file with 64 KiB buffers and optional zero-copy raw
// pass-through from an existing source ZIP archive.
class StreamingZipWriter {
public:
    StreamingZipWriter(const std::filesystem::path& temp_path, std::string target_label,
                       StreamingZipProgress progress = {}, StreamingZipCancel cancel = {},
                       std::uint64_t total_bytes = 0);
    ~StreamingZipWriter();

    StreamingZipWriter(const StreamingZipWriter&) = delete;
    StreamingZipWriter& operator=(const StreamingZipWriter&) = delete;

    // Copies a compressed entry slice raw from `src` with zero decompression/recompression.
    void write_raw_from_source(std::ifstream& src, const SourceCdRecord& rec,
                               const std::string& override_utf8_name = "");

    // Streams bytes from `read_chunk` into a new STORE (`deflate=false`) or DEFLATE entry.
    void write_streamed_entry(const std::string& utf8_name, bool deflate,
                              std::uint64_t expected_uncompressed,
                              const StreamingZipReadChunk& read_chunk);

    // Convenience helper for streaming a regular file from disk in 64 KiB chunks.
    void write_disk_file(const std::string& utf8_name, bool deflate,
                         const std::filesystem::path& disk_path);

    // Convenience helper for writing an in-memory buffer.
    void write_memory_entry(const std::string& utf8_name, bool deflate, std::string_view bytes);

    // Writes the Central Directory, optional ZIP64 EOCD/locator, EOCD, and closes the temp file.
    void finish();

private:
    struct WrittenCdRecord {
        std::uint16_t version_made = 20;
        std::uint16_t version_needed = 20;
        std::uint16_t flags = 0;
        std::uint16_t method = 0;
        std::uint16_t dos_time = 0;
        std::uint16_t dos_date = 0;
        std::uint32_t crc32 = 0;
        std::uint64_t compressed_size = 0;
        std::uint64_t uncompressed_size = 0;
        std::uint16_t internal_attr = 0;
        std::uint32_t external_attr = 0;
        std::uint64_t local_header_offset = 0;
        std::string raw_name;
        std::string extra_without_z64;
        std::string comment;
    };

    void check_cancel() const;
    void write_bytes(const void* data, std::size_t size);
    void report_progress(std::uint64_t delta);

    std::filesystem::path temp_path_;
    std::string target_label_;
    std::ofstream out_;
    std::uint64_t offset_ = 0;
    std::uint16_t now_time_ = 0;
    std::uint16_t now_date_ = 0;
    std::vector<WrittenCdRecord> cd_records_;
    StreamingZipProgress progress_;
    StreamingZipCancel cancel_;
    std::uint64_t total_bytes_ = 0;
    std::uint64_t done_bytes_ = 0;
};

}  // namespace mfbe::archive
