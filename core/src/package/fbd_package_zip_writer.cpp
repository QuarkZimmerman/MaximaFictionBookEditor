// FBD Package ZIP atomic writer delegating to shared mfbe::archive::StreamingZipWriter
// (Feature 022 D2, refactored to shared archive primitive in Feature 025 D2).
#include <mfbe/atomic_file.hpp>
#include <mfbe/fbd_package.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <map>
#include <string>

namespace mfbe::package {
namespace {

namespace fs = std::filesystem;

[[noreturn]] void rethrow_as_zip_write_error(const archive::StreamingZipError& e) {
    throw ZipWriteError(e.code, e.item, e.detail);
}

}  // namespace

void write_package_zip_atomic(const PackageZipWritePlan& plan,
                              const ZipProgressCallback& on_progress,
                              const ZipCancelCheck& is_cancelled) {
    const std::string target_label = platform::utf8_from_path(plan.targetZipPath);

    // Pre-open source ZIP (if needed) and validate disk sources before creating any temp file.
    std::ifstream source_stream;
    std::map<std::string, archive::SourceCdRecord> source_by_raw_name;
    const bool needs_source =
        plan.sourceZipPath.has_value() &&
        (plan.preserveNonManaged ||
         std::any_of(plan.managedEntries.begin(), plan.managedEntries.end(),
                     [](const PackageZipWriteEntry& e) {
                         return !e.isMemory && e.sourceKind == PayloadSourceKind::zip_entry;
                     }));

    if (needs_source) {
        const fs::path& sp = *plan.sourceZipPath;
        const std::string sp_utf8 = platform::utf8_from_path(sp);
        std::error_code ec;
        const auto sz = fs::file_size(sp, ec);
        if (ec) {
            throw ZipWriteError("sourceMissing", sp_utf8, "source package ZIP is no longer found");
        }
        source_stream.open(sp, std::ios::binary);
        if (!source_stream) {
            throw ZipWriteError("sourceUnreadable", sp_utf8, "cannot open source package ZIP");
        }
        try {
            for (archive::SourceCdRecord& rec :
                 archive::read_source_central_directory(source_stream, sz, sp_utf8)) {
                source_by_raw_name.emplace(rec.raw_name, std::move(rec));
            }
        } catch (const archive::StreamingZipError& e) {
            rethrow_as_zip_write_error(e);
        }
    }

    // Compute total byte budget for smooth progress notifications.
    std::uint64_t total_bytes = 0;
    if (plan.preserveNonManaged) {
        for (const FbdPackagePreservedZipEntry& p : plan.preservedEntries) {
            const auto it = source_by_raw_name.find(p.rawName);
            if (it != source_by_raw_name.end()) {
                total_bytes += it->second.compressed_size;
            }
        }
    }
    for (const PackageZipWriteEntry& e : plan.managedEntries) {
        if (e.isMemory) {
            total_bytes += e.memoryBytes.size();
        } else if (e.sourceKind == PayloadSourceKind::zip_entry) {
            if (!e.sourceZipRawName || !source_by_raw_name.contains(*e.sourceZipRawName)) {
                throw ZipWriteError("sourceMissing", e.entryName,
                                    "retained payload entry is missing from source ZIP");
            }
            total_bytes += source_by_raw_name.at(*e.sourceZipRawName).compressed_size;
        } else {
            if (!e.diskPath) {
                throw ZipWriteError("sourceMissing", e.entryName, "missing source disk path");
            }
            std::error_code ec;
            if (!fs::is_regular_file(*e.diskPath, ec)) {
                throw ZipWriteError("sourceMissing", e.entryName,
                                    "source file is no longer available on disk");
            }
            const auto sz = fs::file_size(*e.diskPath, ec);
            if (ec) {
                throw ZipWriteError("sourceUnreadable", e.entryName,
                                    "source file size cannot be read");
            }
            total_bytes += static_cast<std::uint64_t>(sz);
        }
    }

    fs::path temp_path;
    try {
        temp_path = atomic_file::make_sibling_temp_path(plan.targetZipPath);
    } catch (const atomic_file::WriteError& e) {
        throw ZipWriteError("ioError", target_label, e.what());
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

            if (plan.preserveNonManaged) {
                for (const FbdPackagePreservedZipEntry& p : plan.preservedEntries) {
                    const auto it = source_by_raw_name.find(p.rawName);
                    if (it != source_by_raw_name.end()) {
                        writer.write_raw_from_source(source_stream, it->second);
                    }
                }
            }

            for (const PackageZipWriteEntry& e : plan.managedEntries) {
                if (e.isMemory) {
                    writer.write_memory_entry(e.entryName, e.compressDeflate, e.memoryBytes);
                } else if (e.sourceKind == PayloadSourceKind::zip_entry) {
                    const archive::SourceCdRecord& rec = source_by_raw_name.at(*e.sourceZipRawName);
                    writer.write_raw_from_source(source_stream, rec, e.entryName);
                } else {
                    writer.write_disk_file(e.entryName, e.compressDeflate, *e.diskPath);
                }
            }

            writer.finish();
        }

        // Close source stream before atomic replace (required on Windows when overwriting source).
        if (source_stream.is_open()) {
            source_stream.close();
        }

        try {
            atomic_file::replace_from_temp(plan.targetZipPath, temp_path);
        } catch (const atomic_file::WriteError& e) {
            throw ZipWriteError("ioError", target_label, e.what());
        }
    } catch (const archive::StreamingZipError& e) {
        if (source_stream.is_open()) {
            source_stream.close();
        }
        cleanup_temp();
        rethrow_as_zip_write_error(e);
    } catch (...) {
        if (source_stream.is_open()) {
            source_stream.close();
        }
        cleanup_temp();
        throw;
    }
}

}  // namespace mfbe::package
