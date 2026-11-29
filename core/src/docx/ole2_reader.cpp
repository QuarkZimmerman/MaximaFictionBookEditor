// Feature 024 (T017): clean-room bounds-checked OLE2/CFBF (v3 512B & v4 4096B) reader.
#include "docx/ole2_reader.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/docx.hpp>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <filesystem>
#include <string>
#include <string_view>
#include <unordered_set>
#include <vector>

namespace mfbe::docx {
namespace {

constexpr std::uint8_t kOle2Magic[8] = {0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1};
constexpr std::uint32_t kMaxRegSect = 0xFFFFFFFAu;
constexpr std::uint32_t kEndOfChain = 0xFFFFFFFEu;
constexpr std::uint32_t kFreeSect = 0xFFFFFFFFu;
constexpr std::uint32_t kNoStream = 0xFFFFFFFFu;

std::uint16_t read_u16_le(const std::uint8_t* p) {
    return static_cast<std::uint16_t>(static_cast<unsigned>(p[0]) |
                                      (static_cast<unsigned>(p[1]) << 8));
}

std::uint32_t read_u32_le(const std::uint8_t* p) {
    return static_cast<std::uint32_t>(p[0]) | (static_cast<std::uint32_t>(p[1]) << 8) |
           (static_cast<std::uint32_t>(p[2]) << 16) | (static_cast<std::uint32_t>(p[3]) << 24);
}

std::string lower_ascii(std::string_view s) {
    std::string out;
    out.reserve(s.size());
    for (char c : s) {
        out.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
    }
    return out;
}

void append_utf8(std::string& out, std::uint32_t cp) {
    if (cp < 0x80u) {
        out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800u) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp < 0x10000u) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp <= 0x10FFFFu) {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

std::string decode_utf16le_name(const std::uint8_t* p, std::uint16_t byte_len) {
    std::string out;
    const std::size_t units = std::min<std::size_t>(byte_len / 2, 32);
    out.reserve(units);
    for (std::size_t i = 0; i < units; ++i) {
        const std::uint16_t u = read_u16_le(p + i * 2);
        if (u == 0) {
            break;
        }
        if (u >= 0xD800u && u <= 0xDBFFu && i + 1 < units) {
            const std::uint16_t u2 = read_u16_le(p + (i + 1) * 2);
            if (u2 >= 0xDC00u && u2 <= 0xDFFFu) {
                const std::uint32_t cp =
                    0x10000u + ((static_cast<std::uint32_t>(u - 0xD800u) << 10) | (u2 - 0xDC00u));
                append_utf8(out, cp);
                ++i;
                continue;
            }
        }
        append_utf8(out, u);
    }
    return out;
}

bool is_macro_storage_name(std::string_view name) {
    const std::string low = lower_ascii(name);
    return low == "macros" || low == "vba" || low == "_vba_project_cur" || low == "_vba_project" ||
           low == "vbaproject.bin" || low == "project" || low == "projectwm";
}

}  // namespace

Ole2Reader Ole2Reader::open_file(const std::filesystem::path& path, const Ole2Limits& limits) {
    std::error_code ec;
    if (!std::filesystem::is_regular_file(path, ec)) {
        throw DocxRefused(DocxRefusal::not_docx, "OLE2 file does not exist");
    }
    const std::uint64_t fsize = std::filesystem::file_size(path, ec);
    if (ec || fsize < 512) {
        throw DocxRefused(DocxRefusal::damaged, "OLE2 file is truncated or unreadable");
    }
    if (fsize > limits.max_file_bytes) {
        throw DocxRefused(DocxRefusal::too_large, "DOC file exceeds maximum allowed size");
    }
    return open_bytes(atomic_file::read_file(path), limits);
}

Ole2Reader Ole2Reader::open_bytes(std::string bytes, const Ole2Limits& limits) {
    if (bytes.size() > limits.max_file_bytes) {
        throw DocxRefused(DocxRefusal::too_large, "DOC file exceeds maximum allowed size");
    }
    Ole2Reader reader;
    reader.data_ = std::move(bytes);
    reader.limits_ = limits;
    reader.parse(limits);
    return reader;
}

void Ole2Reader::parse(const Ole2Limits& limits) {
    if (data_.size() < 512) {
        throw DocxRefused(DocxRefusal::damaged, "truncated OLE2 header");
    }
    const auto* raw = reinterpret_cast<const std::uint8_t*>(data_.data());
    if (!std::equal(std::begin(kOle2Magic), std::end(kOle2Magic), raw)) {
        throw DocxRefused(DocxRefusal::not_docx, "invalid OLE2 magic");
    }

    major_version_ = read_u16_le(raw + 26);
    const std::uint16_t byte_order = read_u16_le(raw + 28);
    if (byte_order != 0xFFFEu) {
        throw DocxRefused(DocxRefusal::damaged, "invalid OLE2 byte order marker");
    }
    const std::uint16_t sector_shift = read_u16_le(raw + 30);
    if (sector_shift != 9 && sector_shift != 12) {
        throw DocxRefused(DocxRefusal::damaged, "unsupported OLE2 sector size");
    }
    sector_size_ = 1u << sector_shift;
    const std::uint16_t mini_shift = read_u16_le(raw + 32);
    if (mini_shift < 4 || mini_shift > 9) {
        throw DocxRefused(DocxRefusal::damaged, "unsupported OLE2 mini-sector size");
    }
    mini_sector_size_ = 1u << mini_shift;

    const std::uint32_t num_fat_sectors = read_u32_le(raw + 44);
    const std::uint32_t first_dir_sector = read_u32_le(raw + 48);
    mini_cutoff_ = read_u32_le(raw + 56);
    const std::uint32_t first_minifat_sector = read_u32_le(raw + 60);
    const std::uint32_t num_minifat_sectors = read_u32_le(raw + 64);
    const std::uint32_t first_difat_sector = read_u32_le(raw + 68);
    const std::uint32_t num_difat_sectors = read_u32_le(raw + 72);

    if (num_fat_sectors == 0 || num_fat_sectors > limits.max_fat_sectors) {
        throw DocxRefused(DocxRefusal::damaged, "invalid OLE2 FAT sector count");
    }

    auto sector_ptr = [&](std::uint32_t sector) -> const std::uint8_t* {
        if (sector > kMaxRegSect) {
            return nullptr;
        }
        const std::uint64_t off = (static_cast<std::uint64_t>(sector) + 1ull) * sector_size_;
        if (off + sector_size_ > data_.size()) {
            return nullptr;
        }
        return raw + off;
    };

    // 1. Collect FAT sector indices from header DIFAT (109 entries) + optional chained DIFAT
    // sectors.
    std::vector<std::uint32_t> fat_sector_ids;
    fat_sector_ids.reserve(std::min<std::size_t>(num_fat_sectors, 1024));
    for (std::size_t i = 0; i < 109 && fat_sector_ids.size() < num_fat_sectors; ++i) {
        const std::uint32_t s = read_u32_le(raw + 76 + i * 4);
        if (s == kFreeSect || s == kEndOfChain) {
            break;
        }
        fat_sector_ids.push_back(s);
    }

    if (first_difat_sector <= kMaxRegSect && num_difat_sectors > 0 &&
        fat_sector_ids.size() < num_fat_sectors) {
        std::unordered_set<std::uint32_t> visited_difat;
        std::uint32_t cur = first_difat_sector;
        const std::size_t entries_per_difat = (sector_size_ / 4) - 1;
        const std::size_t difat_cap = std::min<std::size_t>(num_difat_sectors, 4096);
        for (std::size_t step = 0;
             step < difat_cap && cur <= kMaxRegSect && fat_sector_ids.size() < num_fat_sectors;
             ++step) {
            if (!visited_difat.insert(cur).second) {
                throw DocxRefused(DocxRefusal::damaged, "cyclic OLE2 DIFAT chain");
            }
            const std::uint8_t* sp = sector_ptr(cur);
            if (!sp) {
                break;
            }
            for (std::size_t i = 0;
                 i < entries_per_difat && fat_sector_ids.size() < num_fat_sectors; ++i) {
                const std::uint32_t s = read_u32_le(sp + i * 4);
                if (s == kFreeSect || s == kEndOfChain) {
                    continue;
                }
                fat_sector_ids.push_back(s);
            }
            cur = read_u32_le(sp + entries_per_difat * 4);
        }
    }

    // 2. Build flat FAT vector.
    const std::size_t entries_per_sector = sector_size_ / 4;
    fat_.reserve(fat_sector_ids.size() * entries_per_sector);
    for (const std::uint32_t s : fat_sector_ids) {
        const std::uint8_t* sp = sector_ptr(s);
        if (!sp) {
            // Pad missing trailing FAT sector defensively.
            fat_.insert(fat_.end(), entries_per_sector, kFreeSect);
            continue;
        }
        for (std::size_t i = 0; i < entries_per_sector; ++i) {
            fat_.push_back(read_u32_le(sp + i * 4));
        }
    }

    // 3. Read directory stream (capped to limits.max_dir_entries * 128 bytes).
    const std::string dir_bytes =
        read_fat_chain(first_dir_sector, 0, limits.max_dir_entries * 128ull);
    const std::size_t dir_count = std::min(dir_bytes.size() / 128, limits.max_dir_entries);
    entries_.reserve(dir_count);
    const auto* dp = reinterpret_cast<const std::uint8_t*>(dir_bytes.data());
    for (std::size_t i = 0; i < dir_count; ++i) {
        const std::uint8_t* e = dp + i * 128;
        Ole2DirectoryEntry entry;
        entry.object_type = e[66];
        const std::uint16_t name_bytes = read_u16_le(e + 64);
        if (entry.object_type != 0 && name_bytes >= 2 && name_bytes <= 64 &&
            (name_bytes % 2) == 0) {
            entry.name = decode_utf16le_name(e, name_bytes);
        }
        entry.left_sibling = read_u32_le(e + 68);
        entry.right_sibling = read_u32_le(e + 72);
        entry.child = read_u32_le(e + 76);
        entry.start_sector = read_u32_le(e + 116);
        entry.stream_size = major_version_ >= 4
                                ? (static_cast<std::uint64_t>(read_u32_le(e + 120)) |
                                   (static_cast<std::uint64_t>(read_u32_le(e + 124)) << 32))
                                : static_cast<std::uint64_t>(read_u32_le(e + 120));
        if (entry.object_type != 0 && is_macro_storage_name(entry.name)) {
            macro_entries_.push_back(entry.name);
        }
        entries_.push_back(std::move(entry));
    }

    if (entries_.empty() || entries_[0].object_type != 5) {
        throw DocxRefused(DocxRefusal::damaged, "OLE2 container is missing Root Entry");
    }

    // 4. Load mini-FAT and Root Entry's mini-stream container when present.
    if (first_minifat_sector <= kMaxRegSect && num_minifat_sectors > 0 &&
        entries_[0].start_sector <= kMaxRegSect && entries_[0].stream_size > 0) {
        const std::uint64_t mf_cap =
            std::min<std::uint64_t>(static_cast<std::uint64_t>(num_minifat_sectors) * sector_size_,
                                    limits.max_stream_bytes);
        const std::string mf_bytes = read_fat_chain(first_minifat_sector, mf_cap, mf_cap);
        const std::size_t mf_entries = mf_bytes.size() / 4;
        mini_fat_.reserve(mf_entries);
        const auto* mfp = reinterpret_cast<const std::uint8_t*>(mf_bytes.data());
        for (std::size_t i = 0; i < mf_entries; ++i) {
            mini_fat_.push_back(read_u32_le(mfp + i * 4));
        }
        const std::uint64_t ms_size = std::min(entries_[0].stream_size, limits.max_stream_bytes);
        mini_stream_ = read_fat_chain(entries_[0].start_sector, ms_size, limits.max_stream_bytes);
    }
}

std::string Ole2Reader::read_fat_chain(std::uint32_t start_sector, std::uint64_t expected_size,
                                       std::uint64_t cap) const {
    if (start_sector > kMaxRegSect) {
        return {};
    }
    if (expected_size > cap) {
        throw DocxRefused(DocxRefusal::too_large, "OLE2 stream exceeds size cap");
    }
    std::string out;
    if (expected_size > 0) {
        out.reserve(static_cast<std::size_t>(expected_size));
    }
    const auto* raw = reinterpret_cast<const std::uint8_t*>(data_.data());
    std::unordered_set<std::uint32_t> visited;
    std::uint32_t cur = start_sector;
    const std::size_t max_steps = static_cast<std::size_t>((cap / sector_size_) + 2);
    for (std::size_t step = 0; step < max_steps && cur <= kMaxRegSect; ++step) {
        if (!visited.insert(cur).second) {
            throw DocxRefused(DocxRefusal::damaged, "cyclic OLE2 FAT sector chain");
        }
        const std::uint64_t off = (static_cast<std::uint64_t>(cur) + 1ull) * sector_size_;
        if (off >= data_.size()) {
            break;
        }
        const std::size_t avail =
            static_cast<std::size_t>(std::min<std::uint64_t>(sector_size_, data_.size() - off));
        out.append(reinterpret_cast<const char*>(raw + off), avail);
        if (expected_size > 0 && out.size() >= expected_size) {
            out.resize(static_cast<std::size_t>(expected_size));
            break;
        }
        if (out.size() > cap) {
            out.resize(static_cast<std::size_t>(cap));
            break;
        }
        if (cur >= fat_.size()) {
            break;
        }
        cur = fat_[cur];
    }
    if (expected_size > 0 && out.size() > expected_size) {
        out.resize(static_cast<std::size_t>(expected_size));
    }
    return out;
}

std::string Ole2Reader::read_mini_chain(std::uint32_t start_sector, std::uint64_t expected_size,
                                        std::uint64_t cap) const {
    if (start_sector > kMaxRegSect || mini_stream_.empty()) {
        return {};
    }
    if (expected_size > cap) {
        throw DocxRefused(DocxRefusal::too_large, "OLE2 mini-stream exceeds size cap");
    }
    std::string out;
    if (expected_size > 0) {
        out.reserve(static_cast<std::size_t>(expected_size));
    }
    std::unordered_set<std::uint32_t> visited;
    std::uint32_t cur = start_sector;
    const std::size_t max_steps = static_cast<std::size_t>((cap / mini_sector_size_) + 2);
    for (std::size_t step = 0; step < max_steps && cur <= kMaxRegSect; ++step) {
        if (!visited.insert(cur).second) {
            throw DocxRefused(DocxRefusal::damaged, "cyclic OLE2 mini-FAT sector chain");
        }
        const std::uint64_t off = static_cast<std::uint64_t>(cur) * mini_sector_size_;
        if (off >= mini_stream_.size()) {
            break;
        }
        const std::size_t avail = static_cast<std::size_t>(
            std::min<std::uint64_t>(mini_sector_size_, mini_stream_.size() - off));
        out.append(mini_stream_.data() + off, avail);
        if (expected_size > 0 && out.size() >= expected_size) {
            out.resize(static_cast<std::size_t>(expected_size));
            break;
        }
        if (cur >= mini_fat_.size()) {
            break;
        }
        cur = mini_fat_[cur];
    }
    if (expected_size > 0 && out.size() > expected_size) {
        out.resize(static_cast<std::size_t>(expected_size));
    }
    return out;
}

bool Ole2Reader::has_stream(std::string_view name) const {
    const std::string want = lower_ascii(name);
    for (const auto& e : entries_) {
        if (e.object_type == 2 && lower_ascii(e.name) == want) {
            return true;
        }
    }
    return false;
}

std::optional<std::string> Ole2Reader::read_stream(std::string_view name) const {
    const std::string want = lower_ascii(name);
    // Prefer top-level child tree of Root Entry first, then fall back to any matching stream.
    const Ole2DirectoryEntry* found = nullptr;
    if (!entries_.empty() && entries_[0].child != kNoStream) {
        std::vector<std::uint32_t> stack = {entries_[0].child};
        std::unordered_set<std::uint32_t> seen;
        while (!stack.empty()) {
            const std::uint32_t idx = stack.back();
            stack.pop_back();
            if (idx >= entries_.size() || !seen.insert(idx).second) {
                continue;
            }
            const auto& e = entries_[idx];
            if (e.left_sibling != kNoStream) {
                stack.push_back(e.left_sibling);
            }
            if (e.right_sibling != kNoStream) {
                stack.push_back(e.right_sibling);
            }
            if (e.object_type == 2 && lower_ascii(e.name) == want) {
                found = &e;
                break;
            }
        }
    }
    if (!found) {
        for (const auto& e : entries_) {
            if (e.object_type == 2 && lower_ascii(e.name) == want) {
                found = &e;
                break;
            }
        }
    }
    if (!found) {
        return std::nullopt;
    }
    if (found->stream_size == 0) {
        return std::string{};
    }
    if (found->stream_size > limits_.max_stream_bytes) {
        throw DocxRefused(DocxRefusal::too_large, "OLE2 stream exceeds size cap");
    }
    if (found->stream_size < mini_cutoff_ && !mini_stream_.empty()) {
        return read_mini_chain(found->start_sector, found->stream_size, limits_.max_stream_bytes);
    }
    return read_fat_chain(found->start_sector, found->stream_size, limits_.max_stream_bytes);
}

}  // namespace mfbe::docx
