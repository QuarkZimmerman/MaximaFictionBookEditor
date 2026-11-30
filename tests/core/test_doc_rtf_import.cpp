// Feature 024 (T024): Catch2 unit and RPC integration tests for clean-room OLE2/MS-DOC (Word
// 97-2003, Word 6.0/95, encrypted, pre-Word-6, VBA stripping, UTF-16LE/CP125x, STSH headings, FKP
// bold/italic, tables, footnotes, bookmarks, hyperlinks, PICF PNG/WMF, OLE SummaryInformation)
// and RTF 1.x (Cyrillic/Ukrainian/Western codepages, \uN surrogates, RTF-in-.doc, \shppict,
// tables, footnotes/endnotes, tracked deletions/comments, outer ZIP extraction, virtual media).
#include "docx/doc_reader.hpp"
#include "docx/ole2_reader.hpp"
#include "docx/rtf_reader.hpp"
#include "test_support.hpp"
#include "ws_test_client.hpp"

#include <mfbe/archive.hpp>
#include <mfbe/atomic_file.hpp>
#include <mfbe/core_server.hpp>
#include <mfbe/docx.hpp>
#include <mfbe/rpc.hpp>
#include <mfbe/utf8_paths.hpp>

#include <catch2/catch_test_macros.hpp>
#include <cstdint>
#include <filesystem>
#include <string>
#include <utility>
#include <vector>

using namespace mfbe;
using nlohmann::json;
namespace fs = std::filesystem;

namespace {

void put_u16(std::string& s, std::size_t off, std::uint16_t v) {
    s[off] = static_cast<char>(v & 0xFFu);
    s[off + 1] = static_cast<char>((v >> 8) & 0xFFu);
}

void put_u32(std::string& s, std::size_t off, std::uint32_t v) {
    s[off] = static_cast<char>(v & 0xFFu);
    s[off + 1] = static_cast<char>((v >> 8) & 0xFFu);
    s[off + 2] = static_cast<char>((v >> 16) & 0xFFu);
    s[off + 3] = static_cast<char>((v >> 24) & 0xFFu);
}

void push_u16(std::string& s, std::uint16_t v) {
    s.push_back(static_cast<char>(v & 0xFFu));
    s.push_back(static_cast<char>((v >> 8) & 0xFFu));
}

void push_u32(std::string& s, std::uint32_t v) {
    s.push_back(static_cast<char>(v & 0xFFu));
    s.push_back(static_cast<char>((v >> 8) & 0xFFu));
    s.push_back(static_cast<char>((v >> 16) & 0xFFu));
    s.push_back(static_cast<char>((v >> 24) & 0xFFu));
}

std::string tiny_png_bytes() {
    static constexpr std::uint8_t kPng[] = {
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48,
        0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00,
        0x00, 0x90, 0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08,
        0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D,
        0xB0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82};
    return std::string(reinterpret_cast<const char*>(kPng), sizeof(kPng));
}

std::string to_hex(const std::string& bytes) {
    static constexpr char kHex[] = "0123456789abcdef";
    std::string out;
    out.reserve(bytes.size() * 2);
    for (unsigned char c : bytes) {
        out.push_back(kHex[c >> 4]);
        out.push_back(kHex[c & 0x0Fu]);
    }
    return out;
}

// Builds a valid v3 OLE2 container storing arbitrary regular-FAT streams (all >= 0 bytes, with
// `mini_cutoff = 0` so streams live directly in regular 512-byte sectors) and optional macro
// storage entries.
std::string build_ole2_with_streams(
    const std::vector<std::pair<std::string, std::string>>& streams,
    const std::vector<std::string>& extra_storages = {}) {
    // Sector layout:
    // sector 0: FAT
    // sector 1..D: Directory
    // sector D+1..: stream data sectors
    const std::size_t total_dir_entries = 1 + streams.size() + extra_storages.size();
    const std::uint32_t dir_sectors = static_cast<std::uint32_t>((total_dir_entries + 3) / 4);
    std::uint32_t next_sector = 1 + dir_sectors;

    struct StreamLayout {
        std::string name;
        std::uint8_t type;
        std::uint32_t start;
        std::uint32_t size;
        std::string bytes;
    };
    std::vector<StreamLayout> layouts;
    for (const auto& [name, content] : streams) {
        std::uint32_t start = 0xFFFFFFFEu;
        if (!content.empty()) {
            start = next_sector;
            const std::uint32_t secs = static_cast<std::uint32_t>((content.size() + 511) / 512);
            next_sector += secs;
        }
        layouts.push_back({name, 2, start, static_cast<std::uint32_t>(content.size()), content});
    }
    for (const auto& st : extra_storages) {
        layouts.push_back({st, 1, 0xFFFFFFFEu, 0, {}});
    }

    const std::uint32_t total_sectors = next_sector;
    std::string out((total_sectors + 1) * 512, '\0');
    static constexpr std::uint8_t kMagic[8] = {0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1};
    for (std::size_t i = 0; i < 8; ++i) out[i] = static_cast<char>(kMagic[i]);
    put_u16(out, 24, 0x003Eu);
    put_u16(out, 26, 0x0003u);
    put_u16(out, 28, 0xFFFEu);
    put_u16(out, 30, 9u);           // 512B sectors
    put_u16(out, 32, 6u);           // 64B mini-sectors
    put_u32(out, 44, 1u);           // 1 FAT sector (up to 128 sectors total)
    put_u32(out, 48, 1u);           // first dir sector = 1
    put_u32(out, 56, 0u);           // mini cutoff = 0 -> regular FAT for all streams
    put_u32(out, 60, 0xFFFFFFFEu);  // no mini FAT
    put_u32(out, 68, 0xFFFFFFFEu);  // no DIFAT chain
    put_u32(out, 76, 0u);           // FAT is sector 0
    for (std::size_t i = 1; i < 109; ++i) put_u32(out, 76 + i * 4, 0xFFFFFFFFu);

    // Populate FAT (sector 0 at offset 512).
    auto set_fat = [&](std::uint32_t sec, std::uint32_t val) { put_u32(out, 512 + sec * 4, val); };
    for (std::uint32_t i = 0; i < 128; ++i) set_fat(i, 0xFFFFFFFFu);
    set_fat(0, 0xFFFFFFFDu);  // FATSECT
    for (std::uint32_t d = 0; d < dir_sectors; ++d) {
        set_fat(1 + d, (d + 1 < dir_sectors) ? (1 + d + 1) : 0xFFFFFFFEu);
    }

    // Write directory entries starting at sector 1 (offset 1024).
    auto write_dir = [&](std::size_t idx, const std::string& name, std::uint8_t obj_type,
                         std::uint32_t start_sec, std::uint32_t size, std::uint32_t child,
                         std::uint32_t right) {
        const std::size_t base = 1024 + idx * 128;
        for (std::size_t k = 0; k < name.size() && k < 31; ++k) {
            put_u16(out, base + k * 2, static_cast<unsigned char>(name[k]));
        }
        put_u16(out, base + 64, static_cast<std::uint16_t>((name.size() + 1) * 2));
        out[base + 66] = static_cast<char>(obj_type);
        put_u32(out, base + 68, 0xFFFFFFFFu);
        put_u32(out, base + 72, right);
        put_u32(out, base + 76, child);
        put_u32(out, base + 116, start_sec);
        put_u32(out, base + 120, size);
    };

    write_dir(0, "Root Entry", 5, 0xFFFFFFFEu, 0, layouts.empty() ? 0xFFFFFFFFu : 1u, 0xFFFFFFFFu);
    for (std::size_t i = 0; i < layouts.size(); ++i) {
        const auto& l = layouts[i];
        const std::uint32_t right =
            (i + 1 < layouts.size()) ? static_cast<std::uint32_t>(i + 2) : 0xFFFFFFFFu;
        write_dir(i + 1, l.name, l.type, l.start, l.size, 0xFFFFFFFFu, right);
        if (!l.bytes.empty()) {
            const std::uint32_t secs = static_cast<std::uint32_t>((l.bytes.size() + 511) / 512);
            for (std::uint32_t s = 0; s < secs; ++s) {
                set_fat(l.start + s, (s + 1 < secs) ? (l.start + s + 1) : 0xFFFFFFFEu);
            }
            const std::size_t off = (static_cast<std::size_t>(l.start) + 1) * 512;
            out.replace(off, l.bytes.size(), l.bytes);
        }
    }
    return out;
}

// Builds a minimal `\x05SummaryInformation` property set with Title & Author in UTF-8 (cp 65001).
std::string build_summary_info(const std::string& title, const std::string& author) {
    std::string sec;
    push_u32(sec, 0);   // size patched later
    push_u32(sec, 3);   // 3 properties: codepage, title, author
    // Header inside section: 8 + 3*8 = 32 bytes.
    const std::uint32_t off_cp = 32;
    const std::uint32_t off_title = off_cp + 8;
    const std::string t_z = title + '\0';
    const std::uint32_t off_author = off_title + 8 + static_cast<std::uint32_t>(t_z.size());
    const std::string a_z = author + '\0';

    push_u32(sec, 1); push_u32(sec, off_cp);
    push_u32(sec, 2); push_u32(sec, off_title);
    push_u32(sec, 4); push_u32(sec, off_author);

    push_u32(sec, 2); push_u16(sec, 65001); push_u16(sec, 0);  // VT_I2 UTF-8
    push_u32(sec, 30); push_u32(sec, static_cast<std::uint32_t>(t_z.size())); sec += t_z;
    push_u32(sec, 30); push_u32(sec, static_cast<std::uint32_t>(a_z.size())); sec += a_z;
    put_u32(sec, 0, static_cast<std::uint32_t>(sec.size()));

    std::string out(48, '\0');
    put_u16(out, 0, 0xFFFEu);
    put_u32(out, 24, 1u);
    put_u32(out, 44, 48u);
    out += sec;
    return out;
}

// Builds a real Word 97-2003 `.doc` binary with FIB, UTF-16LE piece table (Cyrillic + English),
// STSH (`Heading 1`), PAPX FKP (heading + normal paragraph), CHPX FKP (bold run + inline PNG PICF),
// `Data` stream PNG BLIP, `\x05SummaryInformation`, and optional VBA macro storage or encryption.
std::string build_synthetic_word97_doc(bool encrypted = false, bool add_vba = false) {
    // Text in UTF-16LE placed at offset 1024 in `WordDocument`:
    // Paragraph 0 (CP 0..10, Heading 1): "Глава 1\r" (8 chars)
    // Paragraph 1 (CP 8..22, Normal): "Hello " + "bold" (bold) + " \x01\r" (13 chars)
    // Footnote 0 (CP 21..31): "Note text\r" (10 chars)
    const std::u16string p0 = u"\u0413\u043B\u0430\u0432\u0430 1\r";      // 8 chars
    const std::u16string p1 = u"Hello bold \x0001\x0002\r";              // 14 chars
    const std::u16string fn0 = u"Note text\r";                           // 10 chars
    const std::u16string all = p0 + p1 + fn0;
    const std::uint32_t ccp_text = static_cast<std::uint32_t>(p0.size() + p1.size());
    const std::uint32_t ccp_ftn = static_cast<std::uint32_t>(fn0.size());

    // Build `WordDocument`:
    // bytes 0..1023: FIB
    // bytes 1024..1535: UTF-16LE text
    // bytes 1536..2047: PAPX FKP (pn = 3)
    // bytes 2048..2559: CHPX FKP (pn = 4)
    std::string wd(2560, '\0');
    const std::uint32_t text_fc = 1024;
    for (std::size_t i = 0; i < all.size(); ++i) {
        put_u16(wd, text_fc + i * 2, static_cast<std::uint16_t>(all[i]));
    }

    // PAPX FKP at sector 3 (offset 1536):
    // run 0: [1024, 1024 + 16) -> istd = 1 (Heading 1), sprmPOutLvl = 0
    // run 1: [1024 + 16, 1024 + all*2) -> istd = 0 (Normal)
    {
        const std::size_t pg = 1536;
        put_u32(wd, pg + 0, text_fc);
        put_u32(wd, pg + 4, text_fc + static_cast<std::uint32_t>(p0.size() * 2));
        put_u32(wd, pg + 8, text_fc + static_cast<std::uint32_t>(all.size() * 2));
        // rgbx starts at offset 12 (2 entries * 13 bytes):
        wd[pg + 12] = static_cast<char>(100);  // bOffset = 100 -> byte 200 inside page
        wd[pg + 25] = static_cast<char>(0);    // default Normal
        // PAPX at pg + 200: cb = 3 (5 bytes = istd(2) + sprmPOutLvl(2) + val(1))
        wd[pg + 200] = 3;
        put_u16(wd, pg + 201, 1);        // istd = 1
        put_u16(wd, pg + 203, 0x2640u);  // sprmPOutLvl
        wd[pg + 205] = 0;                // level 0 -> Heading 1
        wd[pg + 511] = 2;                // crun = 2
    }

    // CHPX FKP at sector 4 (offset 2048):
    // run 0: [1024, 1024 + (8+6)*2) -> normal
    // run 1: "bold" [1024 + 28, 1024 + 36) -> sprmCFBold = 1
    // run 2: " " [1024 + 36, 1024 + 38) -> normal
    // run 3: "\x01" [1024 + 38, 1024 + 40) -> sprmCFSpec=1 + sprmCPicLocation=0
    {
        const std::size_t pg = 2048;
        put_u32(wd, pg + 0, text_fc);
        put_u32(wd, pg + 4, text_fc + 28);
        put_u32(wd, pg + 8, text_fc + 36);
        put_u32(wd, pg + 12, text_fc + 38);
        put_u32(wd, pg + 16, text_fc + 40);
        // rgb starts at offset 20 (4 entries):
        wd[pg + 20] = 0;
        wd[pg + 21] = 100;  // byte 200: bold
        wd[pg + 22] = 0;
        wd[pg + 23] = 110;  // byte 220: special + pic_location=0
        // Bold CHPX at byte 200:
        wd[pg + 200] = 3;
        put_u16(wd, pg + 201, 0x0835u);  // sprmCFBold
        wd[pg + 203] = 1;
        // Picture CHPX at byte 220:
        wd[pg + 220] = 9;
        put_u16(wd, pg + 221, 0x0855u);  // sprmCFSpec
        wd[pg + 223] = 1;
        put_u16(wd, pg + 224, 0x6A03u);  // sprmCPicLocation
        put_u32(wd, pg + 226, 0u);       // offset 0 in Data stream
        wd[pg + 511] = 4;                // crun = 4
    }

    // Build `1Table` stream: STSH, PlcffndRef, PlcffndTxt, PlcfbteChpx, PlcfbtePapx, Clx.
    std::string tbl;
    auto align_pos = [&]() -> std::uint32_t { return static_cast<std::uint32_t>(tbl.size()); };

    // 1. STSH: 2 styles (istd 0 = Normal, istd 1 = Heading 1 sti=1)
    const std::uint32_t fc_stsh = align_pos();
    {
        push_u16(tbl, 4);  // cbStshi = 4
        push_u16(tbl, 2);  // cstd = 2
        push_u16(tbl, 4);  // cbSTDBaseInFile = 4
        // istd 0: empty
        push_u16(tbl, 0);
        // istd 1: sti=1 ("Heading 1")
        push_u16(tbl, 4);
        push_u16(tbl, 1);       // sti = 1
        push_u16(tbl, 0xFFF0);  // base = none
    }
    const std::uint32_t lcb_stsh = align_pos() - fc_stsh;

    // 2. PlcffndRef (1 footnote at CP 20 = index of `\x02`)
    const std::uint32_t fc_fnd_ref = align_pos();
    push_u32(tbl, 20);
    push_u32(tbl, ccp_text);
    push_u16(tbl, 1);  // FRD (2 bytes)
    const std::uint32_t lcb_fnd_ref = align_pos() - fc_fnd_ref;

    // 3. PlcffndTxt (range 0..ccp_ftn)
    const std::uint32_t fc_fnd_txt = align_pos();
    push_u32(tbl, 0);
    push_u32(tbl, ccp_ftn);
    const std::uint32_t lcb_fnd_txt = align_pos() - fc_fnd_txt;

    // 4. PlcfbteChpx (pn = 4)
    const std::uint32_t fc_chpx = align_pos();
    push_u32(tbl, text_fc);
    push_u32(tbl, text_fc + static_cast<std::uint32_t>(all.size() * 2));
    push_u32(tbl, 4u);
    const std::uint32_t lcb_chpx = align_pos() - fc_chpx;

    // 5. PlcfbtePapx (pn = 3)
    const std::uint32_t fc_papx = align_pos();
    push_u32(tbl, text_fc);
    push_u32(tbl, text_fc + static_cast<std::uint32_t>(all.size() * 2));
    push_u32(tbl, 3u);
    const std::uint32_t lcb_papx = align_pos() - fc_papx;

    // 6. Clx (1 UTF-16LE piece covering 0..all.size())
    const std::uint32_t fc_clx = align_pos();
    tbl.push_back(0x02);  // Pcdt
    push_u32(tbl, 16);    // 2 CPs (8) + 1 Pcd (8)
    push_u32(tbl, 0);
    push_u32(tbl, static_cast<std::uint32_t>(all.size()));
    push_u16(tbl, 0);        // Pcd flags
    push_u32(tbl, text_fc);  // UTF-16LE FC (bit 30 clear)
    push_u16(tbl, 0);        // prm
    const std::uint32_t lcb_clx = align_pos() - fc_clx;

    // Populate Word 97 FIB in `wd`:
    put_u16(wd, 0, 0xA5ECu);                                         // wIdent
    put_u16(wd, 2, 0x00C1u);                                         // nFib (Word 97)
    put_u16(wd, 6, 0x0419u);                                         // lid = ru
    put_u16(wd, 10, static_cast<std::uint16_t>(0x0200u | (encrypted ? 0x0100u : 0u)));  // 1Table
    put_u16(wd, 32, 14);                                             // csw = 14
    const std::size_t cslw_off = 32 + 2 + 28;
    put_u16(wd, cslw_off, 22);                                       // cslw = 22
    const std::size_t lw_off = cslw_off + 2;
    put_u32(wd, lw_off + 3 * 4, ccp_text);
    put_u32(wd, lw_off + 4 * 4, ccp_ftn);
    const std::size_t fclcb_cnt_off = lw_off + 22 * 4;
    put_u16(wd, fclcb_cnt_off, 60);                                  // cbRgFcLcb = 60
    const std::size_t fclcb_off = fclcb_cnt_off + 2;
    auto set_fl = [&](std::size_t idx, std::uint32_t fc, std::uint32_t lcb) {
        put_u32(wd, fclcb_off + idx * 8, fc);
        put_u32(wd, fclcb_off + idx * 8 + 4, lcb);
    };
    set_fl(1, fc_stsh, lcb_stsh);
    set_fl(2, fc_fnd_ref, lcb_fnd_ref);
    set_fl(3, fc_fnd_txt, lcb_fnd_txt);
    set_fl(12, fc_chpx, lcb_chpx);
    set_fl(13, fc_papx, lcb_papx);
    set_fl(33, fc_clx, lcb_clx);

    // Build `Data` stream containing a PICF header (68B) + OfficeArt PNG BLIP (`0xF01E`).
    const std::string png = tiny_png_bytes();
    std::string data_stream(68, '\0');
    const std::uint32_t blip_payload = static_cast<std::uint32_t>(16 + 1 + png.size());
    put_u32(data_stream, 0, 68 + 8 + blip_payload);  // lcb
    put_u16(data_stream, 4, 68);                     // cbHeader
    push_u16(data_stream, 0x6E00u);                  // recVerInstance (PNG 1-UID)
    push_u16(data_stream, 0xF01Eu);                  // OfficeArtBlipPNG
    push_u32(data_stream, blip_payload);
    data_stream.append(16, '\xAA');                  // rgbUid1
    data_stream.push_back('\xFF');                   // tag
    data_stream.append(png);

    std::vector<std::pair<std::string, std::string>> streams = {
        {"WordDocument", wd},
        {"1Table", tbl},
        {"Data", data_stream},
        {"\x05SummaryInformation", build_summary_info("Legacy Novel", "Ivan Franko")},
    };
    std::vector<std::string> extras;
    if (add_vba) {
        extras.push_back("Macros");
    }
    return build_ole2_with_streams(streams, extras);
}

// Builds a minimal Word 6.0/95 `.doc` (wIdent=0xA5DC, nFib=0x0065) with Windows-1251 Cyrillic text.
std::string build_synthetic_word95_doc() {
    std::string wd(1024, '\0');
    put_u16(wd, 0, 0xA5DCu);
    put_u16(wd, 2, 0x0065u);  // Word 6.0
    put_u16(wd, 6, 0x0419u);  // Russian -> windows-1251
    // CP1251 bytes for "Привет\r" (CF F0 E8 E2 E5 F2 0D)
    const std::string cp1251 = "\xCF\xF0\xE8\xE2\xE5\xF2\r";
    const std::uint32_t fc_min = 512;
    put_u32(wd, 24, fc_min);
    put_u32(wd, 28, fc_min + static_cast<std::uint32_t>(cp1251.size()));
    put_u32(wd, 52, static_cast<std::uint32_t>(cp1251.size()));
    wd.replace(fc_min, cp1251.size(), cp1251);
    return build_ole2_with_streams({{"WordDocument", wd}});
}

}  // namespace

TEST_CASE("MS-DOC clean-room parser reads Word 97-2003, Word 6/95, refuses encrypted/pre-Word-6, "
          "and strips VBA macros without execution",
          "[docx][doc][ole2]") {
    // 1. Rich Word 97-2003 with Cyrillic UTF-16LE heading, bold run, PNG BLIP, footnote, OLE meta, VBA.
    const std::string doc97 = build_synthetic_word97_doc(/*encrypted=*/false, /*add_vba=*/true);
    const docx::ParsedDocumentIrResult res = docx::parse_doc_bytes(doc97);
    REQUIRE(res.stray_macros.size() == 1);
    CHECK(res.stray_macros[0] == "Macros");
    REQUIRE(res.virtual_media.size() == 1);
    CHECK(res.virtual_media.count("media/image1.png") == 1);

    const json ir = json::parse(res.ir_json);
    CHECK(ir["sourceFormat"] == "doc");
    CHECK(ir["core"]["title"] == "Legacy Novel");
    CHECK(ir["core"]["creators"][0] == "Ivan Franko");
    CHECK(ir["core"]["language"] == "ru");

    REQUIRE(ir["blocks"].size() >= 2);
    CHECK(ir["blocks"][0]["type"] == "heading");
    CHECK(ir["blocks"][0]["level"] == 1);
    CHECK(ir["blocks"][0]["inlines"][0]["text"] == "\xD0\x93\xD0\xBB\xD0\xB0\xD0\xB2\xD0\xB0 1");

    // Second paragraph has normal text, bold run, inline image, and footnote reference.
    bool saw_bold = false;
    bool saw_img = false;
    bool saw_note = false;
    for (const auto& seg : ir["blocks"][1]["inlines"]) {
        if (seg.value("kind", "") == "text" && seg.value("bold", false) &&
            seg.value("text", "") == "bold") {
            saw_bold = true;
        }
        if (seg.value("kind", "") == "image" && seg.value("mediaEntry", "") == "media/image1.png") {
            saw_img = true;
        }
        if (seg.value("kind", "") == "noteRef" && seg.value("noteKey", "") == "fn_1") {
            saw_note = true;
        }
    }
    CHECK(saw_bold);
    CHECK(saw_img);
    CHECK(saw_note);
    REQUIRE(ir["notes"].size() == 1);
    CHECK(ir["notes"][0]["blocks"][0]["inlines"][0]["text"] == "Note text");

    // 2. Encrypted Word 97-2003 `.doc` -> refused with `encrypted`.
    const std::string enc_doc = build_synthetic_word97_doc(/*encrypted=*/true, false);
    try {
        (void)docx::parse_doc_bytes(enc_doc);
        FAIL("expected encrypted refusal");
    } catch (const docx::DocxRefused& e) {
        CHECK(e.reason == docx::DocxRefusal::encrypted);
    }

    // 3. Word 6.0/95 best-effort Cyrillic decoding via `single_byte.hpp`.
    const docx::ParsedDocumentIrResult res95 = docx::parse_doc_bytes(build_synthetic_word95_doc());
    const json ir95 = json::parse(res95.ir_json);
    REQUIRE(ir95["blocks"].size() == 1);
    CHECK(ir95["blocks"][0]["inlines"][0]["text"] == "\xD0\x9F\xD1\x80\xD0\xB8\xD0\xB2\xD0\xB5\xD1\x82");

    // 4. Pre-Word-6 binary `.doc` (Word 2.0 magic `0xA5DB`) sniffed as `unsupported_old_doc`.
    test::TempDir tmp{"mfbe-old-doc"};
    const fs::path old_doc = tmp.path() / "word2.doc";
    std::string old_bytes(128, '\0');
    old_bytes[0] = static_cast<char>(0xDBu);
    old_bytes[1] = static_cast<char>(0xA5u);
    atomic_file::write_atomic(old_doc, old_bytes);
    CHECK(docx::sniff_docx_file(old_doc).kind == docx::DocxSniffKind::unsupported_old_doc);
}

TEST_CASE("RTF 1.x clean-room parser handles codepages, surrogates, explicit headings, tables, "
          "footnotes, hyperlinks, images, tracked deletions, and RTF-disguised .doc",
          "[docx][rtf]") {
    const std::string png_hex = to_hex(tiny_png_bytes());
    const std::string rtf =
        "{\\rtf1\\ansi\\ansicpg1251\\deff0"
        "{\\fonttbl{\\f0\\fswiss Arial;}{\\f1\\fmodern Courier New;}}"
        "{\\stylesheet{\\s0 Normal;}{\\s1\\outlinelevel0 Heading 1;}{\\s2 Quote;}}"
        "{\\info{\\title RTF Book}{\\author Lesya Ukrainka}{\\keywords verse, drama}}"
        "{\\header Page header dropped}"
        "\\pard\\s1{\\*\\bkmkstart ch1}\\'c3\\'eb\\'e0\\'e2\\'e0 1\\par"
        "\\pard\\s0 Plain {\\b bold} {\\i italic} {\\f1 code} \\u1031? \\u-10179?\\u-9088? "
        "{\\field{\\*\\fldinst HYPERLINK \"https://example.org\"}{\\fldrslt Link}} "
        "{\\deleted removed text}{\\*\\annotation editor comment}"
        "{\\footnote Footnote body.}\\par"
        "\\trowd\\trhdr\\cellx2000\\cellx4000\\pard\\intbl Col A\\cell Col B\\cell\\row"
        "\\trowd\\cellx2000\\cellx4000\\pard\\intbl Val 1\\cell Val 2\\cell\\row"
        "\\pard{\\*\\shppict{\\pict\\pngblip " +
        png_hex +
        "}}{\\nonshppict{\\pict\\wmetafile8 01020304}}\\par"
        "\\pard{\\pict\\wmetafile8 01020304}\\par"
        "}";

    const docx::ParsedDocumentIrResult res = docx::parse_rtf_bytes(rtf);
    REQUIRE(res.virtual_media.size() == 1);
    CHECK(res.virtual_media.count("media/image1.png") == 1);

    const json ir = json::parse(res.ir_json);
    CHECK(ir["sourceFormat"] == "rtf");
    CHECK(ir["core"]["title"] == "RTF Book");
    CHECK(ir["core"]["creators"][0] == "Lesya Ukrainka");
    CHECK(ir["core"]["keywords"] == "verse, drama");

    // Heading 1 with Cyrillic CP1251 ("Глава 1") and bookmark `ch1`.
    REQUIRE(ir["blocks"].size() >= 4);
    CHECK(ir["blocks"][0]["type"] == "heading");
    CHECK(ir["blocks"][0]["level"] == 1);
    CHECK(ir["blocks"][0]["bookmarks"][0] == "ch1");
    CHECK(ir["blocks"][0]["inlines"][0]["text"] == "\xD0\x93\xD0\xBB\xD0\xB0\xD0\xB2\xD0\xB0 1");

    // Paragraph with inline bold, italic, code, Ukrainian \u1031 ('Ї'), emoji surrogate pair, link, noteRef, no deleted text.
    std::string full_p;
    bool saw_code = false;
    bool saw_link = false;
    bool saw_note = false;
    for (const auto& seg : ir["blocks"][1]["inlines"]) {
        if (seg.value("kind", "") == "text") {
            full_p += seg.value("text", "");
            if (seg.value("code", false)) saw_code = true;
            if (seg.value("linkHref", "") == "https://example.org" &&
                seg.value("linkExternal", false)) {
                saw_link = true;
            }
        } else if (seg.value("kind", "") == "noteRef" && seg.value("noteKey", "") == "fn_1") {
            saw_note = true;
        }
    }
    CHECK(saw_code);
    CHECK(saw_link);
    CHECK(saw_note);
    CHECK(full_p.find("\xD0\x87") != std::string::npos);          // U+0407 Ї
    CHECK(full_p.find("\xF0\x9F\x92\x80") != std::string::npos);  // U+1F480 (0xD83D + 0xDC80)
    CHECK(full_p.find("removed text") == std::string::npos);
    CHECK(full_p.find("editor comment") == std::string::npos);

    // Table with header row.
    CHECK(ir["blocks"][2]["type"] == "table");
    CHECK(ir["blocks"][2]["rows"].size() == 2);
    CHECK(ir["blocks"][2]["rows"][0]["cells"][0]["header"] == true);
    CHECK(ir["blocks"][2]["rows"][1]["cells"][1]["inlines"][0]["text"] == "Val 2");

    // Block image from \shppict (nonshppict skipped).
    CHECK(ir["blocks"][3]["type"] == "image");
    CHECK(ir["blocks"][3]["mediaEntry"] == "media/image1.png");

    // Footnote extracted.
    REQUIRE(ir["notes"].size() == 1);
    CHECK(ir["notes"][0]["blocks"][0]["inlines"][0]["text"] == "Footnote body.");

    // Summary reports deletions, comments, headers, and standalone WMF.
    auto has_summary = [&](const std::string& kind) {
        for (const auto& s : ir["summary"]) {
            if (s.value("kind", "") == kind) return true;
        }
        return false;
    };
    CHECK(has_summary("skippedDeletions"));
    CHECK(has_summary("skippedComments"));
    CHECK(has_summary("droppedHeadersFooters"));
    CHECK(has_summary("droppedUnsupportedDrawings"));

    // RTF disguised with `.doc` extension routes cleanly via `docxImport.begin` -> format "rtf"
    // and transfers its virtual PNG straight into BinaryStore via `docxImport.picture`.
    test::TempDir tmp{"mfbe-rtf-rpc"};
    const fs::path disguised = tmp.path() / "disguised.doc";
    atomic_file::write_atomic(disguised, rtf);
    CHECK(docx::sniff_docx_file(disguised).kind == docx::DocxSniffKind::rtf);

    CoreServerOptions options;
    options.data_dir = platform::utf8_from_path(tmp.path() / "state");
    options.test_hooks = true;
    auto server = CoreServer::start(options);
    test::WsClient ws;
    REQUIRE(ws.open(server->port(), "/rpc?token=" + server->token()) == 101);

    const json begun = ws.call("docxImport.begin", {{"path", platform::utf8_from_path(disguised)}});
    REQUIRE(begun.contains("result"));
    CHECK(begun["result"]["format"] == "rtf");
    const std::string token = begun["result"]["token"];

    const json created = ws.call("doc.new", json::object());
    REQUIRE(created.contains("result"));
    const std::string doc_id = created["result"]["docId"];

    const json pic = ws.call("docxImport.picture", {{"token", token},
                                                    {"docId", doc_id},
                                                    {"entry", "media/image1.png"},
                                                    {"binaryId", "img1.png"}});
    REQUIRE(pic.contains("result"));
    CHECK(pic["result"]["ok"] == true);
    CHECK(pic["result"]["contentType"] == "image/png");
    CHECK(ws.call("docxImport.end", {{"token", token}}).contains("result"));
}
