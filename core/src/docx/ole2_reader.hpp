// Feature 024 (T017; contracts/document-formats.md §3.1): clean-room, bounds-checked OLE2 /
// Compound File Binary Format (MS-CFB v3/v4) reader for legacy Word `.doc` streams and metadata.
// Detects embedded macro/VBA storages without ever executing or decoding macro code.
#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace mfbe::docx {

struct Ole2Limits {
    std::uint64_t max_file_bytes = 256ull << 20;
    std::uint64_t max_stream_bytes = 128ull << 20;
    std::size_t max_dir_entries = 16384;
    std::size_t max_fat_sectors = 65536;
};

struct Ole2DirectoryEntry {
    std::string name;
    std::uint8_t object_type = 0;  // 1 = storage, 2 = stream, 5 = root storage
    std::uint32_t left_sibling = 0xFFFFFFFFu;
    std::uint32_t right_sibling = 0xFFFFFFFFu;
    std::uint32_t child = 0xFFFFFFFFu;
    std::uint32_t start_sector = 0xFFFFFFFEu;
    std::uint64_t stream_size = 0;
};

class Ole2Reader {
public:
    // Opens and validates an OLE2 compound file from disk or in-memory bytes.
    // Throws `DocxRefused` on invalid/corrupted/oversized containers.
    static Ole2Reader open_file(const std::filesystem::path& path, const Ole2Limits& limits = {});
    static Ole2Reader open_bytes(std::string bytes, const Ole2Limits& limits = {});

    // True when a stream with the given name exists (case-insensitive ASCII match on top-level or
    // nested entries; exact binary match for `\x05SummaryInformation` property streams).
    bool has_stream(std::string_view name) const;

    // Reads the complete bytes of the named stream (from regular FAT or mini-FAT).
    // Returns std::nullopt if absent; throws DocxRefused on cyclic/corrupt chains or size caps.
    std::optional<std::string> read_stream(std::string_view name) const;

    // Names of any macro/VBA storages or streams found (`Macros`, `VBA`, `_VBA_PROJECT_CUR`, etc.).
    const std::vector<std::string>& macro_entries() const { return macro_entries_; }

    const std::vector<Ole2DirectoryEntry>& entries() const { return entries_; }

private:
    Ole2Reader() = default;

    void parse(const Ole2Limits& limits);
    std::string read_fat_chain(std::uint32_t start_sector, std::uint64_t expected_size,
                               std::uint64_t cap) const;
    std::string read_mini_chain(std::uint32_t start_sector, std::uint64_t expected_size,
                                std::uint64_t cap) const;

    std::string data_;
    Ole2Limits limits_{};
    std::uint16_t major_version_ = 3;
    std::uint32_t sector_size_ = 512;
    std::uint32_t mini_sector_size_ = 64;
    std::uint32_t mini_cutoff_ = 4096;
    std::vector<std::uint32_t> fat_;
    std::vector<std::uint32_t> mini_fat_;
    std::string mini_stream_;
    std::vector<Ole2DirectoryEntry> entries_;
    std::vector<std::string> macro_entries_;
};

}  // namespace mfbe::docx
