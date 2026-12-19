// Feature 025 (T007): Unit and fault-injection tests for shared mfbe::archive::StreamingZipWriter.
#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/streaming_zip_writer.hpp>
#include <mfbe/utf8_paths.hpp>

#include <atomic>
#include <catch2/catch_test_macros.hpp>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <map>
#include <string>
#include <vector>

namespace {

namespace fs = std::filesystem;

struct TempDir {
    fs::path path;
    TempDir() {
        static std::atomic<int> counter{0};
        path = fs::temp_directory_path() / ("mfbe_test_streaming_zip_" + std::to_string(++counter));
        std::error_code ec;
        fs::remove_all(path, ec);
        fs::create_directories(path);
    }
    ~TempDir() {
        std::error_code ec;
        fs::remove_all(path, ec);
    }
};

std::map<std::string, std::string> read_all_zip_entries(const fs::path& zip_path) {
    std::map<std::string, std::string> out;
    const auto listing = mfbe::archive::list(zip_path);
    for (const auto& entry : listing.entries) {
        out[entry.name] = mfbe::archive::read_entry_at(zip_path, entry);
    }
    return out;
}

}  // namespace

TEST_CASE("StreamingZipWriter writes STORE and DEFLATE entries with UTF-8 names",
          "[archive][streaming_zip]") {
    TempDir tmp;
    const fs::path disk_src = tmp.path / "source.pdf";
    std::string pdf_payload(150 * 1024, '\0');
    pdf_payload.replace(0, 8, "%PDF-1.7");
    for (std::size_t i = 8; i < pdf_payload.size(); ++i) {
        pdf_payload[i] = static_cast<char>((i * 131 + 17) & 0xFF);
    }
    {
        std::ofstream out(disk_src, std::ios::binary);
        out.write(pdf_payload.data(), static_cast<std::streamsize>(pdf_payload.size()));
    }

    const std::string xml_payload =
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><ocr-project version=\"1\">" +
        std::string(4096, 'A') + "</ocr-project>";

    const fs::path zip_path = tmp.path / "project.fb2ocr";
    const fs::path temp_path = mfbe::atomic_file::make_sibling_temp_path(zip_path);

    std::uint64_t last_done = 0;
    {
        mfbe::archive::StreamingZipWriter writer(
            temp_path, mfbe::platform::utf8_from_path(zip_path),
            [&](std::uint64_t done, std::uint64_t) { last_done = done; }, {},
            pdf_payload.size() + xml_payload.size());
        writer.write_memory_entry("project.xml", /*deflate=*/true, xml_payload);
        writer.write_disk_file("source.pdf", /*deflate=*/false, disk_src);
        writer.write_memory_entry("заметка.txt", /*deflate=*/true, "привет");
        writer.finish();
    }
    mfbe::atomic_file::replace_from_temp(zip_path, temp_path);

    REQUIRE(last_done >= pdf_payload.size() + xml_payload.size());

    // Inspect central directory compression methods.
    std::ifstream in(zip_path, std::ios::binary);
    const auto sz = fs::file_size(zip_path);
    const auto records = mfbe::archive::read_source_central_directory(
        in, sz, mfbe::platform::utf8_from_path(zip_path));
    REQUIRE(records.size() == 3);
    CHECK(records[0].raw_name == "project.xml");
    CHECK(records[0].method == 8);  // DEFLATE
    CHECK(records[0].compressed_size < records[0].uncompressed_size);
    CHECK(records[1].raw_name == "source.pdf");
    CHECK(records[1].method == 0);  // STORE
    CHECK(records[1].compressed_size == pdf_payload.size());
    CHECK(records[2].raw_name == "заметка.txt");
    CHECK((records[2].flags & 0x0800u) != 0);

    const auto entries = read_all_zip_entries(zip_path);
    REQUIRE(entries.size() == 3);
    CHECK(entries.at("project.xml") == xml_payload);
    CHECK(entries.at("source.pdf") == pdf_payload);
    CHECK(entries.at("заметка.txt") == "привет");
}

TEST_CASE("StreamingZipWriter raw pass-through preserves entry bytes without recompression",
          "[archive][streaming_zip]") {
    TempDir tmp;
    const fs::path first_zip = tmp.path / "v1.fb2ocr";
    std::string raw_pdf(200 * 1024, '\0');
    raw_pdf.replace(0, 8, "%PDF-1.4");
    for (std::size_t i = 8; i < raw_pdf.size(); ++i) {
        raw_pdf[i] = static_cast<char>((i * 29 + 7) & 0xFF);
    }

    {
        mfbe::archive::StreamingZipWriter w(first_zip, "v1.fb2ocr");
        w.write_memory_entry("project.xml", true, "<v1/>");
        w.write_memory_entry("source.pdf", false, raw_pdf);
        w.finish();
    }

    // Rewrite in place, updating project.xml while passing source.pdf raw from the original file.
    std::ifstream src(first_zip, std::ios::binary);
    const auto records =
        mfbe::archive::read_source_central_directory(src, fs::file_size(first_zip), "v1.fb2ocr");
    REQUIRE(records.size() == 2);
    REQUIRE(records[1].raw_name == "source.pdf");

    const fs::path temp_path = mfbe::atomic_file::make_sibling_temp_path(first_zip);
    {
        mfbe::archive::StreamingZipWriter w(temp_path, "v1.fb2ocr");
        w.write_memory_entry("project.xml", true, "<v2 updated=\"true\"/>");
        w.write_raw_from_source(src, records[1]);
        w.finish();
    }
    src.close();
    mfbe::atomic_file::replace_from_temp(first_zip, temp_path);

    const auto entries = read_all_zip_entries(first_zip);
    REQUIRE(entries.size() == 2);
    CHECK(entries.at("project.xml") == "<v2 updated=\"true\"/>");
    CHECK(entries.at("source.pdf") == raw_pdf);
}

TEST_CASE("StreamingZipWriter cancellation aborts cleanly and leaves original target intact",
          "[archive][streaming_zip]") {
    TempDir tmp;
    const fs::path target = tmp.path / "existing.fb2ocr";
    {
        mfbe::archive::StreamingZipWriter w(target, "existing.fb2ocr");
        w.write_memory_entry("project.xml", true, "<original/>");
        w.finish();
    }

    const fs::path temp_path = mfbe::atomic_file::make_sibling_temp_path(target);
    bool cancelled = false;
    int chunks = 0;
    try {
        mfbe::archive::StreamingZipWriter w(temp_path, "existing.fb2ocr", {},
                                            [&] { return cancelled; });
        w.write_streamed_entry("big.bin", false, 512 * 1024, [&](char* dst, std::size_t cap) {
            ++chunks;
            if (chunks >= 2) {
                cancelled = true;
            }
            std::fill_n(dst, cap, 'Z');
            return cap;
        });
        FAIL("Expected cancellation exception");
    } catch (const mfbe::archive::StreamingZipError& e) {
        CHECK(e.code == "cancelled");
    }
    std::error_code ec;
    fs::remove(temp_path, ec);

    // Original archive must remain completely intact.
    const auto entries = read_all_zip_entries(target);
    REQUIRE(entries.size() == 1);
    CHECK(entries.at("project.xml") == "<original/>");
}

TEST_CASE("read_source_central_directory rejects truncated or non-ZIP files",
          "[archive][streaming_zip]") {
    TempDir tmp;
    const fs::path bad = tmp.path / "corrupt.zip";
    {
        std::ofstream out(bad, std::ios::binary);
        out << "not a zip file at all";
    }
    std::ifstream in(bad, std::ios::binary);
    CHECK_THROWS_AS(
        mfbe::archive::read_source_central_directory(in, fs::file_size(bad), "corrupt.zip"),
        mfbe::archive::StreamingZipError);
}
