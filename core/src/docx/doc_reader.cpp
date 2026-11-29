// Feature 024 (T018): clean-room MS-DOC parser (Word 97-2003 FIB/Clx/STSH/FKP/PICF/OLEPS +
// best-effort Word 6.0/95) emitting `ParsedDocumentIr` JSON (`data-model.md` §5) and virtual
// extracted media bytes. Zero external dependencies, zero macro execution.
#include "docx/doc_reader.hpp"

#include "docx/ole2_reader.hpp"

#include <mfbe/docx.hpp>
#include <mfbe/single_byte.hpp>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <cctype>
#include <cstdint>
#include <cstring>
#include <map>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace mfbe::docx {
namespace {

using json = nlohmann::json;

constexpr std::size_t kMaxPieces = 100000;
constexpr std::size_t kMaxChars = 32ull << 20;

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

std::string trim_ws(std::string_view s) {
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front())) != 0) {
        s.remove_prefix(1);
    }
    while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back())) != 0) {
        s.remove_suffix(1);
    }
    return std::string(s);
}

void append_utf8(std::string& out, char32_t cp) {
    if (cp == 0 || cp > 0x10FFFFu || (cp >= 0xD800u && cp <= 0xDFFFu)) {
        return;
    }
    if (cp < 0x80u) {
        out.push_back(static_cast<char>(cp));
    } else if (cp < 0x800u) {
        out.push_back(static_cast<char>(0xC0u | (cp >> 6)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else if (cp < 0x10000u) {
        out.push_back(static_cast<char>(0xE0u | (cp >> 12)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    } else {
        out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
        out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
    }
}

std::string codepage_name_from_win_cp(std::uint32_t cp) {
    switch (cp) {
        case 866:
            return "ibm866";
        case 874:
            return "windows-874";
        case 1250:
            return "windows-1250";
        case 1251:
            return "windows-1251";
        case 1252:
            return "windows-1252";
        case 1253:
            return "windows-1253";
        case 1254:
            return "windows-1254";
        case 1255:
            return "windows-1255";
        case 1256:
            return "windows-1256";
        case 1257:
            return "windows-1257";
        case 1258:
            return "windows-1258";
        case 10000:
            return "macintosh";
        case 10007:
            return "x-mac-cyrillic";
        case 20866:
            return "koi8-r";
        case 21866:
            return "koi8-u";
        case 28591:
            return "iso-8859-1";
        case 28592:
            return "iso-8859-2";
        case 28595:
            return "iso-8859-5";
        default:
            return "windows-1252";
    }
}

std::string codepage_from_lid(std::uint16_t lid) {
    const std::uint16_t primary = lid & 0x03FFu;
    switch (primary) {
        case 0x19:  // Russian
        case 0x22:  // Ukrainian
        case 0x23:  // Belarusian
        case 0x02:  // Bulgarian
        case 0x2F:  // Macedonian
            return "windows-1251";
        case 0x15:  // Polish
        case 0x05:  // Czech
        case 0x1B:  // Slovak
        case 0x0E:  // Hungarian
        case 0x18:  // Romanian
        case 0x1A:  // Croatian/Serbian
        case 0x24:  // Slovenian
            return "windows-1250";
        case 0x08:  // Greek
            return "windows-1253";
        case 0x1F:  // Turkish
            return "windows-1254";
        case 0x0D:  // Hebrew
            return "windows-1255";
        case 0x01:  // Arabic
            return "windows-1256";
        case 0x25:  // Estonian
        case 0x26:  // Latvian
        case 0x27:  // Lithuanian
            return "windows-1257";
        case 0x2A:  // Vietnamese
            return "windows-1258";
        case 0x1E:  // Thai
            return "windows-874";
        default:
            return "windows-1252";
    }
}

std::string language_from_lid(std::uint16_t lid) {
    const std::uint16_t primary = lid & 0x03FFu;
    switch (primary) {
        case 0x09:
            return "en";
        case 0x19:
            return "ru";
        case 0x22:
            return "uk";
        case 0x07:
            return "de";
        case 0x0C:
            return "fr";
        case 0x0A:
            return "es";
        case 0x10:
            return "it";
        case 0x15:
            return "pl";
        case 0x16:
            return "pt";
        default:
            return "";
    }
}

std::string decode_legacy_bytes(std::string_view raw, std::uint32_t cp) {
    if (cp == 65001u) {
        return std::string(raw);
    }
    const std::string enc = codepage_name_from_win_cp(cp);
    if (auto dec = text::decode_single_byte(raw, enc)) {
        return *dec;
    }
    return std::string(raw);
}

std::string decode_utf16le_str(const std::uint8_t* p, std::size_t units) {
    std::string out;
    out.reserve(units);
    for (std::size_t i = 0; i < units; ++i) {
        const std::uint16_t u = read_u16_le(p + i * 2);
        if (u == 0) {
            break;
        }
        if (u >= 0xD800u && u <= 0xDBFFu && i + 1 < units) {
            const std::uint16_t u2 = read_u16_le(p + (i + 1) * 2);
            if (u2 >= 0xDC00u && u2 <= 0xDFFFu) {
                const char32_t cp =
                    0x10000u + ((static_cast<char32_t>(u - 0xD800u) << 10) | (u2 - 0xDC00u));
                append_utf8(out, cp);
                ++i;
                continue;
            }
        }
        append_utf8(out, u);
    }
    return out;
}

struct OleCoreProps {
    std::string title;
    std::vector<std::string> creators;
    std::string description;
    std::vector<std::string> subjects;
    std::string keywords;
    std::string language;
};

void parse_summary_information(const std::string& bytes, OleCoreProps& out) {
    if (bytes.size() < 48) {
        return;
    }
    const auto* p = reinterpret_cast<const std::uint8_t*>(bytes.data());
    if (read_u16_le(p) != 0xFFFEu || read_u16_le(p + 2) != 0) {
        return;
    }
    const std::uint32_t section_count = read_u32_le(p + 24);
    if (section_count == 0) {
        return;
    }
    const std::uint32_t sec_off = read_u32_le(p + 44);
    if (sec_off + 8 > bytes.size()) {
        return;
    }
    const std::uint32_t num_props = read_u32_le(p + sec_off + 4);
    if (num_props == 0 || num_props > 256 || sec_off + 8ull + num_props * 8ull > bytes.size()) {
        return;
    }

    std::uint32_t codepage = 1252;
    std::vector<std::pair<std::uint32_t, std::uint32_t>> props;
    props.reserve(num_props);
    for (std::uint32_t i = 0; i < num_props; ++i) {
        const std::uint32_t id = read_u32_le(p + sec_off + 8 + i * 8);
        const std::uint32_t rel = read_u32_le(p + sec_off + 12 + i * 8);
        props.emplace_back(id, rel);
        if (id == 1u && static_cast<std::uint64_t>(sec_off) + rel + 6 <= bytes.size()) {
            const std::uint32_t vt = read_u32_le(p + sec_off + rel);
            if (vt == 2u) {
                codepage = read_u16_le(p + sec_off + rel + 4);
            }
        }
    }

    auto read_prop_string = [&](std::uint32_t rel) -> std::string {
        const std::uint64_t off = static_cast<std::uint64_t>(sec_off) + rel;
        if (off + 8 > bytes.size()) {
            return {};
        }
        const std::uint32_t vt = read_u32_le(p + off);
        const std::uint32_t len = read_u32_le(p + off + 4);
        if (vt == 30u && len > 0 && len <= 65536u && off + 8 + len <= bytes.size()) {
            std::string_view sv(reinterpret_cast<const char*>(p + off + 8), len);
            while (!sv.empty() && sv.back() == '\0') {
                sv.remove_suffix(1);
            }
            return trim_ws(decode_legacy_bytes(sv, codepage));
        }
        if (vt == 31u && len > 0 && len <= 32768u &&
            off + 8 + static_cast<std::uint64_t>(len) * 2 <= bytes.size()) {
            return trim_ws(decode_utf16le_str(p + off + 8, len));
        }
        return {};
    };

    for (const auto& [id, rel] : props) {
        const std::string val = read_prop_string(rel);
        if (val.empty()) {
            continue;
        }
        if (id == 2u) {
            out.title = val;
        } else if (id == 3u) {
            out.subjects.push_back(val);
        } else if (id == 4u) {
            out.creators.push_back(val);
        } else if (id == 5u) {
            out.keywords = val;
        } else if (id == 6u) {
            out.description = val;
        }
    }
}

struct StyleInfo {
    std::string name;
    std::uint16_t sti = 0x0FFFu;
    std::uint16_t base_istd = 0x0FFFu;
    int heading_level = 0;  // 1..6 for explicit headings, 0 otherwise
    bool is_title = false;
    bool is_subtitle = false;
    bool is_quote = false;
    bool is_code = false;
};

int heading_level_from_style_name(std::string_view name) {
    const std::string low = lower_ascii(trim_ws(name));
    if (low.rfind("heading ", 0) == 0 && low.size() == 9 && low[8] >= '1' && low[8] <= '9') {
        return std::min(6, low[8] - '0');
    }
    if (low.rfind("heading", 0) == 0 && low.size() == 8 && low[7] >= '1' && low[7] <= '9') {
        return std::min(6, low[7] - '0');
    }
    if (low.rfind("заголовок ", 0) == 0 && low.size() > 19) {
        const char d = low.back();
        if (d >= '1' && d <= '9') {
            return std::min(6, d - '0');
        }
    }
    return 0;
}

std::unordered_map<std::uint16_t, StyleInfo> parse_stsh(const std::string& table_stream,
                                                        std::uint32_t fc, std::uint32_t lcb) {
    std::unordered_map<std::uint16_t, StyleInfo> styles;
    if (lcb < 6 || static_cast<std::uint64_t>(fc) + lcb > table_stream.size()) {
        return styles;
    }
    const auto* p = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc);
    const std::size_t end = lcb;
    const std::uint16_t cb_stshi = read_u16_le(p);
    if (2u + cb_stshi > end || cb_stshi < 4) {
        return styles;
    }
    const std::uint16_t cstd = read_u16_le(p + 2);
    const std::uint16_t cb_std_base = read_u16_le(p + 4);
    std::size_t pos = 2 + cb_stshi;

    for (std::uint16_t istd = 0; istd < cstd && pos + 2 <= end && istd < 4096; ++istd) {
        const std::uint16_t cb_std = read_u16_le(p + pos);
        pos += 2;
        if (pos + cb_std > end) {
            break;
        }
        if (cb_std >= cb_std_base && cb_std_base >= 4) {
            StyleInfo info;
            const std::uint16_t w0 = read_u16_le(p + pos);
            const std::uint16_t w1 = read_u16_le(p + pos + 2);
            info.sti = w0 & 0x0FFFu;
            info.base_istd = (w1 >> 4) & 0x0FFFu;
            if (info.sti >= 1 && info.sti <= 9) {
                info.heading_level = std::min<int>(6, info.sti);
            } else if (info.sti == 63) {
                info.is_title = true;
            } else if (info.sti == 75) {
                info.is_subtitle = true;
            } else if (info.sti == 28 || info.sti == 181 || info.sti == 182) {
                info.is_quote = true;
            }

            // Style name (`Xstz`) follows `cb_std_base` bytes inside `STD`.
            if (cb_std_base + 2 <= cb_std) {
                const std::uint16_t cch = read_u16_le(p + pos + cb_std_base);
                if (cb_std_base + 2 + static_cast<std::size_t>(cch) * 2 <= cb_std) {
                    info.name = decode_utf16le_str(p + pos + cb_std_base + 2, cch);
                    const std::string low = lower_ascii(trim_ws(info.name));
                    if (info.heading_level == 0) {
                        info.heading_level = heading_level_from_style_name(info.name);
                    }
                    if (low == "title") {
                        info.is_title = true;
                    } else if (low == "subtitle") {
                        info.is_subtitle = true;
                    } else if (low == "quote" || low == "intense quote" || low == "block text") {
                        info.is_quote = true;
                    } else if (low == "code" || low == "html preformatted") {
                        info.is_code = true;
                    }
                }
            }
            styles.emplace(istd, std::move(info));
        }
        pos += cb_std;
    }
    return styles;
}

std::size_t sprm_operand_size(std::uint16_t sprm, const std::uint8_t* data, std::size_t rem) {
    const unsigned spra = (sprm >> 13) & 0x7u;
    switch (spra) {
        case 0:
        case 1:
            return 1;
        case 2:
        case 4:
        case 5:
            return 2;
        case 3:
            return 4;
        case 7:
            return 3;
        case 6: {
            if (rem < 1) {
                return rem;
            }
            if (sprm == 0xD608u) {  // sprmTDefTable: 2-byte size + 1
                if (rem < 2) {
                    return rem;
                }
                return static_cast<std::size_t>(read_u16_le(data)) + 1;
            }
            if (sprm == 0xC615u && data[0] == 255u) {  // sprmPChgTabs overflow
                if (rem < 2) {
                    return rem;
                }
                const std::size_t del = data[1];
                const std::size_t del_off = 2 + del * 4;
                if (del_off >= rem) {
                    return rem;
                }
                const std::size_t add = data[del_off];
                return del_off + 1 + add * 3;
            }
            return static_cast<std::size_t>(data[0]) + 1;
        }
        default:
            return rem;
    }
}

struct CharProps {
    bool bold = false;
    bool italic = false;
    bool strike = false;
    bool sub = false;
    bool sup = false;
    bool deleted = false;
    bool special = false;
    std::optional<std::uint32_t> pic_location;
};

struct ParaProps {
    std::uint16_t istd = 0;
    int outline_level = 9;  // 0..8 explicit heading; 9 = body text
    bool in_table = false;
    bool ttp = false;
    bool table_header = false;
    int itap = 0;
    int list_level = -1;
    std::string align;  // left | center | right
};

struct FcRangeChpx {
    std::uint32_t fc_start = 0;
    std::uint32_t fc_end = 0;
    CharProps props;
};

struct FcRangePapx {
    std::uint32_t fc_start = 0;
    std::uint32_t fc_end = 0;
    ParaProps props;
};

void apply_chpx_grpprl(const std::uint8_t* p, std::size_t len, CharProps& props) {
    std::size_t pos = 0;
    while (pos + 2 <= len) {
        const std::uint16_t sprm = read_u16_le(p + pos);
        pos += 2;
        const std::size_t op_sz = sprm_operand_size(sprm, p + pos, len - pos);
        if (pos + op_sz > len) {
            break;
        }
        switch (sprm) {
            case 0x0835u:  // sprmCFBold
                props.bold = (p[pos] != 0 && p[pos] != 0x80u);
                break;
            case 0x0836u:  // sprmCFItalic
                props.italic = (p[pos] != 0 && p[pos] != 0x80u);
                break;
            case 0x0837u:  // sprmCFStrike
            case 0x2A53u:  // sprmCFDStrike
                props.strike = (p[pos] != 0 && p[pos] != 0x80u);
                break;
            case 0x2A48u:  // sprmCIss (1 = sup, 2 = sub)
                props.sup = (p[pos] == 1);
                props.sub = (p[pos] == 2);
                break;
            case 0x0800u:  // sprmCFRMarkDel
                props.deleted = (p[pos] != 0);
                break;
            case 0x0855u:  // sprmCFSpec
                props.special = (p[pos] != 0);
                break;
            case 0x6A03u:  // sprmCPicLocation
                if (op_sz == 4) {
                    props.pic_location = read_u32_le(p + pos);
                }
                break;
            default:
                break;
        }
        pos += op_sz;
    }
}

void apply_papx_grpprl(const std::uint8_t* p, std::size_t len, ParaProps& props) {
    std::size_t pos = 0;
    while (pos + 2 <= len) {
        const std::uint16_t sprm = read_u16_le(p + pos);
        pos += 2;
        const std::size_t op_sz = sprm_operand_size(sprm, p + pos, len - pos);
        if (pos + op_sz > len) {
            break;
        }
        switch (sprm) {
            case 0x2640u:  // sprmPOutLvl
                props.outline_level = p[pos];
                break;
            case 0x2416u:  // sprmPFInTable
                props.in_table = (p[pos] != 0);
                break;
            case 0x2417u:  // sprmPFTtp
                props.ttp = (p[pos] != 0);
                break;
            case 0x6649u:  // sprmPItap
                if (op_sz == 4) {
                    props.itap = static_cast<int>(read_u32_le(p + pos));
                }
                break;
            case 0x3404u:  // sprmTTableHeader
                props.table_header = (p[pos] != 0);
                break;
            case 0x260Au:  // sprmPIlvl
                props.list_level = p[pos];
                break;
            case 0x2403u:  // sprmPJc80
            case 0x2461u:  // sprmPJc
                if (p[pos] == 1) {
                    props.align = "center";
                } else if (p[pos] == 2) {
                    props.align = "right";
                } else if (p[pos] == 0) {
                    props.align = "left";
                }
                break;
            default:
                break;
        }
        pos += op_sz;
    }
}

std::vector<FcRangeChpx> parse_chpx_fkps(const std::string& word_doc,
                                         const std::string& table_stream, std::uint32_t fc,
                                         std::uint32_t lcb) {
    std::vector<FcRangeChpx> out;
    if (lcb < 12 || static_cast<std::uint64_t>(fc) + lcb > table_stream.size()) {
        return out;
    }
    const std::size_t n = (lcb - 4) / 8;
    const auto* tp = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc);
    const std::size_t pn_base = (n + 1) * 4;
    for (std::size_t i = 0; i < n && i < 65536; ++i) {
        const std::uint32_t pn = read_u32_le(tp + pn_base + i * 4) & 0x003FFFFFu;
        const std::uint64_t page_off = static_cast<std::uint64_t>(pn) * 512ull;
        if (page_off + 512 > word_doc.size()) {
            continue;
        }
        const auto* page = reinterpret_cast<const std::uint8_t*>(word_doc.data() + page_off);
        const std::uint8_t crun = page[511];
        if (crun == 0 || static_cast<std::size_t>(crun + 1) * 4 + crun > 511) {
            continue;
        }
        const std::size_t rgb_off = static_cast<std::size_t>(crun + 1) * 4;
        for (std::uint8_t r = 0; r < crun; ++r) {
            const std::uint32_t r_start = read_u32_le(page + r * 4);
            const std::uint32_t r_end = read_u32_le(page + (r + 1) * 4);
            const std::uint8_t boff = page[rgb_off + r];
            if (boff == 0) {
                continue;
            }
            const std::size_t chpx_off = static_cast<std::size_t>(boff) * 2;
            if (chpx_off + 1 >= 511) {
                continue;
            }
            const std::size_t cb = page[chpx_off];
            if (chpx_off + 1 + cb > 511) {
                continue;
            }
            CharProps cp;
            apply_chpx_grpprl(page + chpx_off + 1, cb, cp);
            out.push_back(FcRangeChpx{r_start, r_end, cp});
        }
    }
    std::sort(out.begin(), out.end(),
              [](const FcRangeChpx& a, const FcRangeChpx& b) { return a.fc_start < b.fc_start; });
    return out;
}

std::vector<FcRangePapx> parse_papx_fkps(const std::string& word_doc,
                                         const std::string& table_stream, std::uint32_t fc,
                                         std::uint32_t lcb) {
    std::vector<FcRangePapx> out;
    if (lcb < 12 || static_cast<std::uint64_t>(fc) + lcb > table_stream.size()) {
        return out;
    }
    const std::size_t n = (lcb - 4) / 8;
    const auto* tp = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc);
    const std::size_t pn_base = (n + 1) * 4;
    for (std::size_t i = 0; i < n && i < 65536; ++i) {
        const std::uint32_t pn = read_u32_le(tp + pn_base + i * 4) & 0x003FFFFFu;
        const std::uint64_t page_off = static_cast<std::uint64_t>(pn) * 512ull;
        if (page_off + 512 > word_doc.size()) {
            continue;
        }
        const auto* page = reinterpret_cast<const std::uint8_t*>(word_doc.data() + page_off);
        const std::uint8_t crun = page[511];
        if (crun == 0 ||
            static_cast<std::size_t>(crun + 1) * 4 + static_cast<std::size_t>(crun) * 13 > 511) {
            continue;
        }
        const std::size_t bx_off = static_cast<std::size_t>(crun + 1) * 4;
        for (std::uint8_t r = 0; r < crun; ++r) {
            const std::uint32_t r_start = read_u32_le(page + r * 4);
            const std::uint32_t r_end = read_u32_le(page + (r + 1) * 4);
            const std::uint8_t boff = page[bx_off + r * 13];
            ParaProps pp;
            if (boff != 0) {
                const std::size_t papx_off = static_cast<std::size_t>(boff) * 2;
                if (papx_off + 2 < 511) {
                    const std::uint8_t cb = page[papx_off];
                    std::size_t grp_off = 0;
                    std::size_t grp_len = 0;
                    if (cb == 0) {
                        const std::uint8_t cb2 = page[papx_off + 1];
                        grp_off = papx_off + 2;
                        grp_len = static_cast<std::size_t>(cb2) * 2;
                    } else {
                        grp_off = papx_off + 1;
                        grp_len = static_cast<std::size_t>(cb) * 2 - 1;
                    }
                    if (grp_len >= 2 && grp_off + grp_len <= 511) {
                        pp.istd = read_u16_le(page + grp_off);
                        apply_papx_grpprl(page + grp_off + 2, grp_len - 2, pp);
                    }
                }
            }
            out.push_back(FcRangePapx{r_start, r_end, pp});
        }
    }
    std::sort(out.begin(), out.end(),
              [](const FcRangePapx& a, const FcRangePapx& b) { return a.fc_start < b.fc_start; });
    return out;
}

const CharProps* find_chpx(const std::vector<FcRangeChpx>& list, std::uint32_t fc) {
    auto it =
        std::upper_bound(list.begin(), list.end(), fc,
                         [](std::uint32_t val, const FcRangeChpx& r) { return val < r.fc_start; });
    if (it != list.begin()) {
        --it;
        if (fc >= it->fc_start && fc < it->fc_end) {
            return &it->props;
        }
    }
    return nullptr;
}

const ParaProps* find_papx(const std::vector<FcRangePapx>& list, std::uint32_t fc) {
    auto it =
        std::upper_bound(list.begin(), list.end(), fc,
                         [](std::uint32_t val, const FcRangePapx& r) { return val < r.fc_start; });
    if (it != list.begin()) {
        --it;
        if (fc >= it->fc_start && fc < it->fc_end) {
            return &it->props;
        }
    }
    return nullptr;
}

// Wraps raw DIB bytes (`BITMAPINFOHEADER` + pixels) in a 14-byte BMP file header so `images::probe`
// and `images::convert` can decode it cleanly.
std::string wrap_dib_as_bmp(std::string_view dib) {
    if (dib.size() < 40) {
        return {};
    }
    const auto* p = reinterpret_cast<const std::uint8_t*>(dib.data());
    const std::uint32_t bi_size = read_u32_le(p);
    if (bi_size < 40 || bi_size > dib.size()) {
        return {};
    }
    const std::uint16_t bpp = read_u16_le(p + 14);
    const std::uint32_t clr_used = read_u32_le(p + 32);
    std::uint32_t palette_entries = clr_used;
    if (palette_entries == 0 && bpp <= 8 && bpp > 0) {
        palette_entries = 1u << bpp;
    }
    const std::uint32_t pixel_offset = 14u + bi_size + palette_entries * 4u;
    const std::uint32_t file_size = static_cast<std::uint32_t>(14 + dib.size());

    std::string bmp;
    bmp.reserve(file_size);
    bmp.push_back('B');
    bmp.push_back('M');
    auto push_u32 = [&](std::uint32_t v) {
        bmp.push_back(static_cast<char>(v & 0xFFu));
        bmp.push_back(static_cast<char>((v >> 8) & 0xFFu));
        bmp.push_back(static_cast<char>((v >> 16) & 0xFFu));
        bmp.push_back(static_cast<char>((v >> 24) & 0xFFu));
    };
    push_u32(file_size);
    push_u32(0u);
    push_u32(pixel_offset);
    bmp.append(dib);
    return bmp;
}

struct ExtractedPicture {
    std::string bytes;
    std::string ext;  // ".jpg", ".png", ".bmp"
    bool unsupported_vector = false;
};

// Scans a `PICF` record at `pic_offset` inside the `Data` stream for OfficeArt BLIPs or embedded
// JPEG/PNG streams.
std::optional<ExtractedPicture> extract_picf_picture(const std::string& data_stream,
                                                     std::uint32_t pic_offset) {
    if (static_cast<std::uint64_t>(pic_offset) + 68 > data_stream.size()) {
        return std::nullopt;
    }
    const auto* base = reinterpret_cast<const std::uint8_t*>(data_stream.data());
    const std::uint32_t lcb = read_u32_le(base + pic_offset);
    const std::uint16_t cb_header = read_u16_le(base + pic_offset + 4);
    if (lcb < cb_header || cb_header < 6 ||
        static_cast<std::uint64_t>(pic_offset) + lcb > data_stream.size()) {
        return std::nullopt;
    }
    const std::size_t scan_start = pic_offset + cb_header;
    const std::size_t scan_end = pic_offset + lcb;

    // 1. Scan for OfficeArt BLIP record headers (`0xF01A`..`0xF01F`, `0xF029`).
    for (std::size_t pos = scan_start; pos + 8 <= scan_end; ++pos) {
        const std::uint16_t ver_inst = read_u16_le(base + pos);
        const std::uint16_t rec_type = read_u16_le(base + pos + 2);
        const std::uint32_t rec_len = read_u32_le(base + pos + 4);
        if (rec_type < 0xF01Au || rec_type > 0xF02Au) {
            continue;
        }
        if (rec_len == 0 || pos + 8 + rec_len > scan_end) {
            continue;
        }
        const std::uint16_t inst = ver_inst >> 4;
        if (rec_type == 0xF01Au || rec_type == 0xF01Bu || rec_type == 0xF01Cu) {
            return ExtractedPicture{{}, {}, /*unsupported_vector=*/true};
        }
        if (rec_type == 0xF01Du || rec_type == 0xF01Eu || rec_type == 0xF01Fu) {
            const bool two_uids = (rec_type == 0xF01Du && (inst == 0x46Bu || inst == 0x6E3u)) ||
                                  (rec_type == 0xF01Eu && inst == 0x6E1u) ||
                                  (rec_type == 0xF01Fu && inst == 0x7A9u);
            const std::size_t hdr = (two_uids ? 32u : 16u) + 1u;
            if (rec_len <= hdr) {
                continue;
            }
            const char* payload_ptr = reinterpret_cast<const char*>(base + pos + 8 + hdr);
            const std::size_t payload_len = rec_len - hdr;
            if (rec_type == 0xF01Du) {
                return ExtractedPicture{std::string(payload_ptr, payload_len), ".jpg", false};
            }
            if (rec_type == 0xF01Eu) {
                return ExtractedPicture{std::string(payload_ptr, payload_len), ".png", false};
            }
            std::string bmp = wrap_dib_as_bmp(std::string_view(payload_ptr, payload_len));
            if (!bmp.empty()) {
                return ExtractedPicture{std::move(bmp), ".bmp", false};
            }
        }
    }

    // 2. Fallback: look for raw PNG or JPEG signature inside the PICF payload.
    for (std::size_t pos = scan_start; pos + 8 <= scan_end; ++pos) {
        if (base[pos] == 0x89u && base[pos + 1] == 0x50u && base[pos + 2] == 0x4Eu &&
            base[pos + 3] == 0x47u) {
            return ExtractedPicture{
                std::string(reinterpret_cast<const char*>(base + pos), scan_end - pos), ".png",
                false};
        }
        if (base[pos] == 0xFFu && base[pos + 1] == 0xD8u && base[pos + 2] == 0xFFu) {
            return ExtractedPicture{
                std::string(reinterpret_cast<const char*>(base + pos), scan_end - pos), ".jpg",
                false};
        }
    }

    // Legacy WMF metafile (`mm` field at `pic_offset + 6` == 8 or 7).
    const std::uint16_t mm = read_u16_le(base + pic_offset + 6);
    if (mm == 8u || mm == 7u || mm == 99u) {
        return ExtractedPicture{{}, {}, true};
    }
    return std::nullopt;
}

struct PieceChar {
    char32_t ch = 0;
    std::uint32_t fc = 0;
};

// Extracts the CP character stream and per-CP FC offsets from the MS-DOC Piece Table (`Clx`).
std::vector<PieceChar> extract_piece_table(const std::string& word_doc,
                                           const std::string& table_stream, std::uint32_t fc_clx,
                                           std::uint32_t lcb_clx, std::string_view ansi_enc) {
    std::vector<PieceChar> out;
    if (lcb_clx < 5 || static_cast<std::uint64_t>(fc_clx) + lcb_clx > table_stream.size()) {
        return out;
    }
    const auto* p = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc_clx);
    std::size_t pos = 0;
    while (pos < lcb_clx && p[pos] == 0x01u) {
        if (pos + 3 > lcb_clx) {
            return out;
        }
        const std::uint16_t cb_grp = read_u16_le(p + pos + 1);
        pos += 3 + cb_grp;
    }
    if (pos + 5 > lcb_clx || p[pos] != 0x02u) {
        return out;
    }
    const std::uint32_t pcdt_lcb = read_u32_le(p + pos + 1);
    pos += 5;
    if (pcdt_lcb < 16 || pos + pcdt_lcb > lcb_clx) {
        return out;
    }
    const std::size_t n_pieces = (pcdt_lcb - 4) / 12;
    const auto* cp_arr = p + pos;
    const auto* pcd_arr = cp_arr + (n_pieces + 1) * 4;

    const std::uint16_t* high_tbl = text::single_byte_high(ansi_enc);
    if (!high_tbl) {
        high_tbl = text::single_byte_high("windows-1252");
    }

    for (std::size_t i = 0; i < n_pieces && i < kMaxPieces; ++i) {
        const std::uint32_t cp_start = read_u32_le(cp_arr + i * 4);
        const std::uint32_t cp_end = read_u32_le(cp_arr + (i + 1) * 4);
        if (cp_end <= cp_start) {
            continue;
        }
        const std::uint32_t count = cp_end - cp_start;
        if (out.size() + count > kMaxChars) {
            break;
        }
        const std::uint32_t fc_comp = read_u32_le(pcd_arr + i * 8 + 2);
        const bool compressed = (fc_comp & 0x40000000u) != 0;
        if (compressed) {
            const std::uint32_t byte_off = (fc_comp & 0x3FFFFFFFu) / 2;
            const std::uint32_t fc_base = fc_comp & 0x3FFFFFFFu;
            for (std::uint32_t k = 0; k < count; ++k) {
                if (static_cast<std::uint64_t>(byte_off) + k >= word_doc.size()) {
                    break;
                }
                const std::uint8_t b = static_cast<std::uint8_t>(word_doc[byte_off + k]);
                char32_t ch = b;
                if (b >= 0x80u && high_tbl != nullptr) {
                    const std::uint16_t mapped = high_tbl[b - 0x80u];
                    ch = mapped != 0 ? mapped : 0xFFFDu;
                }
                // FKP FC coordinates for compressed pieces advance by 1 byte in Word 97+.
                out.push_back(PieceChar{ch, byte_off + k});
                (void)fc_base;
            }
        } else {
            const std::uint32_t byte_off = fc_comp;
            for (std::uint32_t k = 0; k < count; ++k) {
                const std::uint64_t off = static_cast<std::uint64_t>(byte_off) + k * 2ull;
                if (off + 2 > word_doc.size()) {
                    break;
                }
                const auto* up = reinterpret_cast<const std::uint8_t*>(word_doc.data() + off);
                const std::uint16_t u = read_u16_le(up);
                out.push_back(PieceChar{static_cast<char32_t>(u), static_cast<std::uint32_t>(off)});
            }
        }
    }
    return out;
}

// Reads bookmarks from `SttbfBkmk` + `Plcfbkf` -> map of `cp -> list of bookmark names`.
std::unordered_map<std::uint32_t, std::vector<std::string>> parse_bookmarks(
    const std::string& table_stream, std::uint32_t fc_sttbf, std::uint32_t lcb_sttbf,
    std::uint32_t fc_bkf, std::uint32_t lcb_bkf) {
    std::unordered_map<std::uint32_t, std::vector<std::string>> out;
    if (lcb_sttbf < 6 || lcb_bkf < 8 ||
        static_cast<std::uint64_t>(fc_sttbf) + lcb_sttbf > table_stream.size() ||
        static_cast<std::uint64_t>(fc_bkf) + lcb_bkf > table_stream.size()) {
        return out;
    }
    const auto* sp = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc_sttbf);
    const bool extended = read_u16_le(sp) == 0xFFFFu;
    if (!extended) {
        return out;
    }
    const std::uint16_t cdata = read_u16_le(sp + 2);
    const std::uint16_t cb_extra = read_u16_le(sp + 4);
    std::vector<std::string> names;
    names.reserve(cdata);
    std::size_t pos = 6;
    for (std::uint16_t i = 0; i < cdata && pos + 2 <= lcb_sttbf; ++i) {
        const std::uint16_t cch = read_u16_le(sp + pos);
        pos += 2;
        if (pos + static_cast<std::size_t>(cch) * 2 + cb_extra > lcb_sttbf) {
            break;
        }
        names.push_back(decode_utf16le_str(sp + pos, cch));
        pos += static_cast<std::size_t>(cch) * 2 + cb_extra;
    }

    // Plcfbkf: (n+1) CPs (4 bytes each) + n BKF structs (4 bytes each) -> lcb = 4 + 8*n.
    const std::size_t n = (lcb_bkf - 4) / 8;
    const auto* bp = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc_bkf);
    for (std::size_t i = 0; i < n && i < names.size(); ++i) {
        if (names[i].empty() || names[i].front() == '_') {
            continue;  // skip internal Word `_Toc`/`_Hlk` bookmarks
        }
        const std::uint32_t cp = read_u32_le(bp + i * 4);
        out[cp].push_back(names[i]);
    }
    return out;
}

struct NoteSpan {
    std::uint32_t ref_cp = 0;
    std::uint32_t txt_start = 0;
    std::uint32_t txt_end = 0;
};

std::vector<NoteSpan> parse_note_plcs(const std::string& table_stream, std::uint32_t fc_ref,
                                      std::uint32_t lcb_ref, std::size_t ref_struct_size,
                                      std::uint32_t fc_txt, std::uint32_t lcb_txt) {
    std::vector<NoteSpan> out;
    if (lcb_ref < 4 + ref_struct_size || lcb_txt < 8 ||
        static_cast<std::uint64_t>(fc_ref) + lcb_ref > table_stream.size() ||
        static_cast<std::uint64_t>(fc_txt) + lcb_txt > table_stream.size()) {
        return out;
    }
    const std::size_t n_ref = (lcb_ref - 4) / (4 + ref_struct_size);
    const std::size_t n_txt = (lcb_txt / 4) - 1;
    const std::size_t n = std::min(n_ref, n_txt);
    const auto* rp = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc_ref);
    const auto* tp = reinterpret_cast<const std::uint8_t*>(table_stream.data() + fc_txt);
    for (std::size_t i = 0; i < n && i < 10000; ++i) {
        const std::uint32_t ref_cp = read_u32_le(rp + i * 4);
        const std::uint32_t t0 = read_u32_le(tp + i * 4);
        const std::uint32_t t1 = read_u32_le(tp + (i + 1) * 4);
        if (t1 > t0) {
            out.push_back(NoteSpan{ref_cp, t0, t1});
        }
    }
    return out;
}

struct ParsedFieldLink {
    std::string href;
    bool external = false;
};

std::optional<ParsedFieldLink> parse_field_instruction(std::string_view instr) {
    const std::string trimmed = trim_ws(instr);
    const std::string low = lower_ascii(trimmed);
    if (low.rfind("hyperlink", 0) == 0) {
        std::string rest = trim_ws(trimmed.substr(9));
        bool internal = false;
        if (rest.size() >= 2 && (rest.rfind("\\l", 0) == 0 || rest.rfind("\\L", 0) == 0)) {
            internal = true;
            rest = trim_ws(rest.substr(2));
        }
        std::string target;
        if (!rest.empty() && rest.front() == '"') {
            const std::size_t q2 = rest.find('"', 1);
            if (q2 != std::string::npos) {
                target = rest.substr(1, q2 - 1);
            }
        } else {
            const std::size_t sp = rest.find_first_of(" \t");
            target = rest.substr(0, sp);
        }
        if (target.empty()) {
            return std::nullopt;
        }
        if (internal) {
            return ParsedFieldLink{"#" + target, false};
        }
        if (lower_ascii(target).rfind("http://", 0) == 0 ||
            lower_ascii(target).rfind("https://", 0) == 0 ||
            lower_ascii(target).rfind("mailto:", 0) == 0) {
            return ParsedFieldLink{target, true};
        }
        return ParsedFieldLink{"#" + target, false};
    }
    if (low.rfind("ref ", 0) == 0) {
        std::string rest = trim_ws(trimmed.substr(4));
        const std::size_t sp = rest.find_first_of(" \t\\");
        const std::string target = rest.substr(0, sp);
        if (!target.empty()) {
            return ParsedFieldLink{"#" + target, false};
        }
    }
    return std::nullopt;
}

struct IrBuilder {
    const std::vector<PieceChar>& chars;
    const std::vector<FcRangeChpx>& chpxs;
    const std::vector<FcRangePapx>& papxs;
    const std::unordered_map<std::uint16_t, StyleInfo>& styles;
    const std::unordered_map<std::uint32_t, std::vector<std::string>>& bookmarks;
    const std::unordered_map<std::uint32_t, std::string>& note_key_by_ref_cp;
    const std::string& data_stream;

    std::unordered_map<std::string, std::string>& virtual_media;
    json needed_images = json::array();
    int pic_seq = 0;
    int skipped_deletions = 0;
    int dropped_unsupported_drawings = 0;
    int flattened_nested_tables = 0;
    std::string title_fallback;

    std::string stage_picture(const ExtractedPicture& pic) {
        ++pic_seq;
        const std::string name = "media/image" + std::to_string(pic_seq) + pic.ext;
        virtual_media[name] = pic.bytes;
        needed_images.push_back(json{
            {"mediaEntry", name},
            {"isSvg", false},
            {"suggestedBinaryId", "image" + std::to_string(pic_seq) + pic.ext},
        });
        return name;
    }

    // Parses CPs `[cp_begin, cp_end)` into a JSON array of `ParsedDocumentIr.blocks`.
    json parse_range(std::uint32_t cp_begin, std::uint32_t cp_end, bool in_note) {
        json blocks = json::array();
        if (cp_begin >= chars.size()) {
            return blocks;
        }
        cp_end = std::min<std::uint32_t>(cp_end, static_cast<std::uint32_t>(chars.size()));

        // Table accumulator state.
        bool building_table = false;
        json current_rows = json::array();
        json current_row_cells = json::array();
        bool current_row_header = false;
        json current_cell_inlines = json::array();

        auto flush_table = [&]() {
            if (!building_table) {
                return;
            }
            if (!current_row_cells.empty()) {
                current_rows.push_back(json{{"cells", std::move(current_row_cells)}});
                current_row_cells = json::array();
            }
            if (!current_rows.empty()) {
                blocks.push_back(json{
                    {"type", "table"},
                    {"bookmarks", json::array()},
                    {"rows", std::move(current_rows)},
                });
                current_rows = json::array();
            }
            building_table = false;
            current_row_header = false;
        };

        // Field nesting state (0x13 = begin, 0x14 = sep, 0x15 = end).
        struct FieldFrame {
            bool in_result = false;
            std::string instr;
            std::optional<ParsedFieldLink> link;
        };
        std::vector<FieldFrame> field_stack;

        std::uint32_t para_start = cp_begin;
        for (std::uint32_t cp = cp_begin; cp < cp_end; ++cp) {
            const char32_t c = chars[cp].ch;
            const bool is_para_end = (c == 0x0Du || c == 0x07u || c == 0x0Cu || cp + 1 == cp_end);
            if (!is_para_end) {
                continue;
            }
            const std::uint32_t para_end = (c == 0x0Du || c == 0x07u || c == 0x0Cu) ? cp : cp + 1;
            const ParaProps* pp = find_papx(papxs, chars[cp].fc);
            const ParaProps pprops = pp ? *pp : ParaProps{};
            const StyleInfo* st = nullptr;
            if (auto sit = styles.find(pprops.istd); sit != styles.end()) {
                st = &sit->second;
            }

            // Collect bookmarks anchored anywhere within this paragraph.
            json para_bms = json::array();
            for (std::uint32_t k = para_start; k <= cp && k < cp_end; ++k) {
                if (auto bit = bookmarks.find(k); bit != bookmarks.end()) {
                    for (const auto& bm : bit->second) {
                        para_bms.push_back(bm);
                    }
                }
            }

            // Parse inline runs inside `[para_start, para_end)`.
            json inlines = json::array();
            std::string cur_text;
            CharProps cur_style;
            std::optional<ParsedFieldLink> cur_link;
            bool has_run = false;

            auto flush_text_run = [&]() {
                if (!has_run || cur_text.empty()) {
                    cur_text.clear();
                    return;
                }
                json seg = {
                    {"kind", "text"},
                    {"text", cur_text},
                };
                if (cur_style.bold)
                    seg["bold"] = true;
                if (cur_style.italic)
                    seg["italic"] = true;
                if (cur_style.strike)
                    seg["strike"] = true;
                if (cur_style.sub)
                    seg["sub"] = true;
                if (cur_style.sup)
                    seg["sup"] = true;
                if (st && st->is_code)
                    seg["code"] = true;
                if (cur_link) {
                    seg["linkHref"] = cur_link->href;
                    seg["linkExternal"] = cur_link->external;
                }
                inlines.push_back(std::move(seg));
                cur_text.clear();
            };

            auto active_link = [&]() -> std::optional<ParsedFieldLink> {
                for (auto it = field_stack.rbegin(); it != field_stack.rend(); ++it) {
                    if (it->in_result && it->link.has_value()) {
                        return it->link;
                    }
                }
                return std::nullopt;
            };

            auto in_field_instruction = [&]() -> bool {
                for (const auto& f : field_stack) {
                    if (!f.in_result) {
                        return true;
                    }
                }
                return false;
            };

            for (std::uint32_t k = para_start; k < para_end; ++k) {
                const char32_t ch = chars[k].ch;
                if (ch == 0x13u) {
                    flush_text_run();
                    field_stack.push_back(FieldFrame{});
                    continue;
                }
                if (ch == 0x14u) {
                    flush_text_run();
                    if (!field_stack.empty()) {
                        field_stack.back().in_result = true;
                        field_stack.back().link = parse_field_instruction(field_stack.back().instr);
                    }
                    continue;
                }
                if (ch == 0x15u) {
                    flush_text_run();
                    if (!field_stack.empty()) {
                        field_stack.pop_back();
                    }
                    continue;
                }

                if (in_field_instruction()) {
                    if (!field_stack.empty() && ch >= 0x20u && ch < 0x10000u) {
                        append_utf8(field_stack.back().instr, ch);
                    }
                    continue;
                }

                const CharProps* cp_ptr = find_chpx(chpxs, chars[k].fc);
                CharProps rp = cp_ptr ? *cp_ptr : CharProps{};

                if (rp.deleted) {
                    ++skipped_deletions;
                    continue;
                }

                // Inline footnote/endnote reference (`0x02`).
                if (ch == 0x02u) {
                    if (!in_note) {
                        if (auto nit = note_key_by_ref_cp.find(k);
                            nit != note_key_by_ref_cp.end()) {
                            flush_text_run();
                            inlines.push_back(json{{"kind", "noteRef"}, {"noteKey", nit->second}});
                        }
                    }
                    continue;
                }

                // Inline picture (`0x01`) or floating drawing anchor (`0x08`).
                if (ch == 0x01u && rp.special && rp.pic_location.has_value()) {
                    flush_text_run();
                    if (auto pic = extract_picf_picture(data_stream, *rp.pic_location)) {
                        if (pic->unsupported_vector) {
                            ++dropped_unsupported_drawings;
                        } else if (!pic->bytes.empty()) {
                            const std::string entry = stage_picture(*pic);
                            inlines.push_back(json{{"kind", "image"}, {"mediaEntry", entry}});
                        }
                    }
                    continue;
                }
                if (ch == 0x08u) {
                    ++dropped_unsupported_drawings;
                    continue;
                }

                // Skip Word comment markers (`0x05`) and other low non-text control codes.
                if (ch == 0x0Bu) {
                    // Vertical tab / soft line break inside paragraph -> space.
                } else if (ch < 0x20u && ch != 0x09u) {
                    continue;
                }

                const auto link_now = active_link();
                const bool same_style =
                    has_run && cur_style.bold == rp.bold && cur_style.italic == rp.italic &&
                    cur_style.strike == rp.strike && cur_style.sub == rp.sub &&
                    cur_style.sup == rp.sup && (cur_link.has_value() == link_now.has_value()) &&
                    (!cur_link || (cur_link->href == link_now->href &&
                                   cur_link->external == link_now->external));
                if (!same_style) {
                    flush_text_run();
                    cur_style = rp;
                    cur_link = link_now;
                    has_run = true;
                }
                if (ch == 0x09u || ch == 0x0Bu) {
                    cur_text.push_back(' ');
                } else {
                    append_utf8(cur_text, ch);
                }
            }
            flush_text_run();

            // List item prefix if paragraph carries a Word list level.
            if (pprops.list_level >= 0 && !inlines.empty()) {
                const std::string prefix(
                    static_cast<std::size_t>(std::min(pprops.list_level, 4)) * 2, ' ');
                inlines.insert(inlines.begin(), json{{"kind", "text"}, {"text", prefix + "• "}});
            }

            // Table handling: cell mark (`0x07`) and `in_table`.
            const bool is_table_para = pprops.in_table || c == 0x07u;
            if (is_table_para && !in_note) {
                if (pprops.itap > 1) {
                    ++flattened_nested_tables;
                }
                building_table = true;
                if (pprops.ttp && c == 0x07u) {
                    // Row terminator (`\x07` with `sprmPFTtp`).
                    if (pprops.table_header) {
                        current_row_header = true;
                    }
                    if (!current_cell_inlines.empty()) {
                        current_row_cells.push_back(json{
                            {"header", current_row_header},
                            {"colspan", 1},
                            {"rowspan", 1},
                            {"inlines", std::move(current_cell_inlines)},
                        });
                        current_cell_inlines = json::array();
                    }
                    if (current_row_header) {
                        for (auto& cell : current_row_cells) {
                            cell["header"] = true;
                        }
                    }
                    if (!current_row_cells.empty()) {
                        current_rows.push_back(json{{"cells", std::move(current_row_cells)}});
                        current_row_cells = json::array();
                    }
                    current_row_header = false;
                } else {
                    if (!current_cell_inlines.empty() && !inlines.empty()) {
                        current_cell_inlines.push_back(json{{"kind", "text"}, {"text", " "}});
                    }
                    for (auto& seg : inlines) {
                        current_cell_inlines.push_back(std::move(seg));
                    }
                    if (c == 0x07u && pprops.itap <= 1) {
                        json cell_obj = {
                            {"header", pprops.table_header},
                            {"colspan", 1},
                            {"rowspan", 1},
                            {"inlines", std::move(current_cell_inlines)},
                        };
                        if (!pprops.align.empty()) {
                            cell_obj["align"] = pprops.align;
                        }
                        current_row_cells.push_back(std::move(cell_obj));
                        current_cell_inlines = json::array();
                    }
                }
                para_start = cp + 1;
                continue;
            }

            flush_table();

            // Determine explicit heading level ONLY from `STSH` built-in headings or `sprmPOutLvl`
            // (Clarify Q3: zero heuristic font-size/centering guessing).
            int heading_level = 0;
            if (pprops.outline_level >= 0 && pprops.outline_level < 9) {
                heading_level = std::min(6, pprops.outline_level + 1);
            } else if (st && st->heading_level > 0) {
                heading_level = st->heading_level;
            }

            // Capture leading `Title`-styled paragraph as title fallback when OLE Title is empty.
            if (st && st->is_title && title_fallback.empty() && !in_note) {
                std::string plain;
                for (const auto& seg : inlines) {
                    if (seg.value("kind", "") == "text") {
                        plain += seg.value("text", "");
                    }
                }
                plain = trim_ws(plain);
                if (!plain.empty()) {
                    title_fallback = plain;
                }
            }

            // Single standalone image paragraph -> block `image`.
            if (inlines.size() == 1 && inlines[0].value("kind", "") == "image" &&
                heading_level == 0) {
                blocks.push_back(json{
                    {"type", "image"},
                    {"mediaEntry", inlines[0]["mediaEntry"]},
                    {"bookmarks", std::move(para_bms)},
                });
            } else if (inlines.empty()) {
                if (!blocks.empty() && blocks.back().value("type", "") != "empty-line") {
                    blocks.push_back(json{
                        {"type", "empty-line"},
                        {"bookmarks", std::move(para_bms)},
                    });
                }
            } else if (heading_level > 0 && !in_note) {
                blocks.push_back(json{
                    {"type", "heading"},
                    {"level", heading_level},
                    {"bookmarks", std::move(para_bms)},
                    {"inlines", std::move(inlines)},
                });
            } else {
                json blk = {
                    {"type", "paragraph"},
                    {"bookmarks", std::move(para_bms)},
                    {"inlines", std::move(inlines)},
                };
                if (st && st->is_quote) {
                    blk["semanticKind"] = "cite";
                } else if (st && st->is_subtitle) {
                    blk["semanticKind"] = "subtitle";
                }
                blocks.push_back(std::move(blk));
            }

            para_start = cp + 1;
        }
        flush_table();
        return blocks;
    }
};

ParsedDocumentIrResult parse_doc_ole2(const Ole2Reader& ole) {
    if (ole.has_stream("EncryptedPackage") || ole.has_stream("EncryptionInfo")) {
        throw DocxRefused(DocxRefusal::encrypted, "encrypted OLE2 document");
    }
    const auto wd_opt = ole.read_stream("WordDocument");
    if (!wd_opt || wd_opt->size() < 68) {
        throw DocxRefused(DocxRefusal::damaged, "DOC is missing valid WordDocument stream");
    }
    const std::string& wd = *wd_opt;
    const auto* wdp = reinterpret_cast<const std::uint8_t*>(wd.data());

    const std::uint16_t w_ident = read_u16_le(wdp);
    const std::uint16_t n_fib = read_u16_le(wdp + 2);
    const std::uint16_t lid = read_u16_le(wdp + 6);
    const std::uint16_t flags = read_u16_le(wdp + 10);

    if (w_ident == 0xA59Bu || w_ident == 0xA5DBu ||
        (w_ident != 0 && n_fib > 0 && n_fib < 0x0065u)) {
        throw DocxRefused(DocxRefusal::unsupported_old_doc, "pre-Word-6 binary .doc");
    }
    if ((w_ident == 0xA5ECu || w_ident == 0xA5DCu) && (flags & 0x0100u) != 0) {
        throw DocxRefused(DocxRefusal::encrypted, "password-protected legacy Word .doc");
    }

    OleCoreProps core;
    core.language = language_from_lid(lid);
    if (const auto sum_opt = ole.read_stream("\x05SummaryInformation")) {
        parse_summary_information(*sum_opt, core);
    }

    ParsedDocumentIrResult result;
    result.stray_macros = ole.macro_entries();

    const bool is_word97 = (w_ident == 0xA5ECu && n_fib >= 0x00C0u);
    std::vector<PieceChar> chars;
    std::vector<FcRangeChpx> chpxs;
    std::vector<FcRangePapx> papxs;
    std::unordered_map<std::uint16_t, StyleInfo> styles;
    std::unordered_map<std::uint32_t, std::vector<std::string>> bookmarks;
    std::vector<NoteSpan> fn_spans;
    std::vector<NoteSpan> en_spans;
    std::uint32_t ccp_text = 0;
    std::uint32_t ccp_ftn = 0;
    std::uint32_t ccp_hdd = 0;
    std::uint32_t ccp_mcr = 0;
    std::uint32_t ccp_atn = 0;
    int skipped_comments = 0;

    const std::string data_stream = ole.read_stream("Data").value_or(std::string{});

    if (is_word97) {
        const bool use_1table = (flags & 0x0200u) != 0;
        const auto tbl_opt = ole.read_stream(use_1table ? "1Table" : "0Table");
        const std::string table_stream = tbl_opt.value_or(std::string{});

        // Navigate variable-length Word 97-2003 FIB sections safely.
        std::size_t off = 32;
        if (off + 2 > wd.size()) {
            throw DocxRefused(DocxRefusal::damaged, "truncated Word 97 FIB");
        }
        const std::uint16_t csw = read_u16_le(wdp + off);
        off += 2 + static_cast<std::size_t>(csw) * 2;
        if (off + 2 > wd.size()) {
            throw DocxRefused(DocxRefusal::damaged, "truncated Word 97 FibRgW");
        }
        const std::uint16_t cslw = read_u16_le(wdp + off);
        off += 2;
        const std::size_t lw_off = off;
        if (lw_off + static_cast<std::size_t>(cslw) * 4 + 2 > wd.size() || cslw < 9) {
            throw DocxRefused(DocxRefusal::damaged, "truncated Word 97 FibRgLw");
        }
        ccp_text = read_u32_le(wdp + lw_off + 3 * 4);
        ccp_ftn = read_u32_le(wdp + lw_off + 4 * 4);
        ccp_hdd = read_u32_le(wdp + lw_off + 5 * 4);
        ccp_mcr = read_u32_le(wdp + lw_off + 6 * 4);
        ccp_atn = read_u32_le(wdp + lw_off + 7 * 4);

        off = lw_off + static_cast<std::size_t>(cslw) * 4;
        const std::uint16_t cb_rg_fc_lcb = read_u16_le(wdp + off);
        off += 2;
        auto get_fc_lcb = [&](std::size_t idx) -> std::pair<std::uint32_t, std::uint32_t> {
            if (idx >= cb_rg_fc_lcb || off + (idx + 1) * 8 > wd.size()) {
                return {0, 0};
            }
            return {read_u32_le(wdp + off + idx * 8), read_u32_le(wdp + off + idx * 8 + 4)};
        };

        const auto [fc_stsh, lcb_stsh] = get_fc_lcb(1);
        const auto [fc_fnd_ref, lcb_fnd_ref] = get_fc_lcb(2);
        const auto [fc_fnd_txt, lcb_fnd_txt] = get_fc_lcb(3);
        const auto [fc_and_ref, lcb_and_ref] = get_fc_lcb(4);
        const auto [fc_chpx, lcb_chpx] = get_fc_lcb(12);
        const auto [fc_papx, lcb_papx] = get_fc_lcb(13);
        const auto [fc_bkmk, lcb_bkmk] = get_fc_lcb(21);
        const auto [fc_bkf, lcb_bkf] = get_fc_lcb(22);
        const auto [fc_clx, lcb_clx] = get_fc_lcb(33);
        const auto [fc_end_ref, lcb_end_ref] = get_fc_lcb(46);
        const auto [fc_end_txt, lcb_end_txt] = get_fc_lcb(47);

        if (lcb_and_ref > 4) {
            skipped_comments = static_cast<int>((lcb_and_ref - 4) / 34);
        }

        if (!table_stream.empty()) {
            styles = parse_stsh(table_stream, fc_stsh, lcb_stsh);
            chars = extract_piece_table(wd, table_stream, fc_clx, lcb_clx, "windows-1252");
            chpxs = parse_chpx_fkps(wd, table_stream, fc_chpx, lcb_chpx);
            papxs = parse_papx_fkps(wd, table_stream, fc_papx, lcb_papx);
            bookmarks = parse_bookmarks(table_stream, fc_bkmk, lcb_bkmk, fc_bkf, lcb_bkf);
            fn_spans =
                parse_note_plcs(table_stream, fc_fnd_ref, lcb_fnd_ref, 2, fc_fnd_txt, lcb_fnd_txt);
            en_spans =
                parse_note_plcs(table_stream, fc_end_ref, lcb_end_ref, 2, fc_end_txt, lcb_end_txt);
        }
    } else {
        // Best-effort Word 6.0 / Word 95 (`0xA5DC` or `101 <= nFib < 192`).
        const std::uint32_t fc_min = read_u32_le(wdp + 24);
        const std::uint32_t fc_mac = read_u32_le(wdp + 28);
        ccp_text = read_u32_le(wdp + 52);
        const std::string enc = codepage_from_lid(lid);

        // Try complex piece table (`fcClx` at offset 0x0160) if present in WordDocument.
        if (wd.size() >= 0x0168) {
            const std::uint32_t fc_clx = read_u32_le(wdp + 0x0160);
            const std::uint32_t lcb_clx = read_u32_le(wdp + 0x0164);
            if (lcb_clx >= 16 && static_cast<std::uint64_t>(fc_clx) + lcb_clx <= wd.size()) {
                chars = extract_piece_table(wd, wd, fc_clx, lcb_clx, enc);
            }
        }
        if (chars.empty() && fc_min < wd.size()) {
            const std::uint32_t len =
                ccp_text > 0 ? std::min<std::uint32_t>(
                                   ccp_text, static_cast<std::uint32_t>(wd.size() - fc_min))
                             : (fc_mac > fc_min && fc_mac <= wd.size() ? fc_mac - fc_min : 0u);
            const std::uint16_t* high_tbl = text::single_byte_high(enc);
            chars.reserve(len);
            for (std::uint32_t k = 0; k < len; ++k) {
                const std::uint8_t b = wdp[fc_min + k];
                char32_t ch = b;
                if (b >= 0x80u && high_tbl != nullptr) {
                    const std::uint16_t mapped = high_tbl[b - 0x80u];
                    ch = mapped != 0 ? mapped : 0xFFFDu;
                }
                chars.push_back(PieceChar{ch, fc_min + k});
            }
            ccp_text = static_cast<std::uint32_t>(chars.size());
        }
    }

    if (chars.empty()) {
        throw DocxRefused(DocxRefusal::empty, "DOC contains no extractable text");
    }
    const std::uint32_t main_end =
        ccp_text > 0 ? std::min<std::uint32_t>(ccp_text, static_cast<std::uint32_t>(chars.size()))
                     : static_cast<std::uint32_t>(chars.size());

    // Map footnote & endnote reference CPs in main text to unique keys (`fn_1`, `en_1`, ...).
    std::unordered_map<std::uint32_t, std::string> note_key_by_cp;
    for (std::size_t i = 0; i < fn_spans.size(); ++i) {
        note_key_by_cp[fn_spans[i].ref_cp] = "fn_" + std::to_string(i + 1);
    }
    for (std::size_t i = 0; i < en_spans.size(); ++i) {
        note_key_by_cp[en_spans[i].ref_cp] = "en_" + std::to_string(i + 1);
    }

    IrBuilder builder{chars,
                      chpxs,
                      papxs,
                      styles,
                      bookmarks,
                      note_key_by_cp,
                      data_stream,
                      result.virtual_media,
                      json::array(),
                      0,
                      0,
                      0,
                      0,
                      {}};

    json main_blocks = builder.parse_range(0, main_end, /*in_note=*/false);

    // Parse footnote and endnote subdocuments.
    json notes_json = json::array();
    const std::uint32_t ftn_base = ccp_text;
    for (std::size_t i = 0; i < fn_spans.size(); ++i) {
        const auto& sp = fn_spans[i];
        const std::uint32_t s0 = ftn_base + sp.txt_start;
        const std::uint32_t s1 = ftn_base + sp.txt_end;
        if (s0 < chars.size()) {
            json nb = builder.parse_range(s0, s1, /*in_note=*/true);
            notes_json.push_back(json{
                {"key", "fn_" + std::to_string(i + 1)},
                {"source", "footnote"},
                {"label", std::to_string(i + 1)},
                {"blocks", std::move(nb)},
            });
        }
    }

    const std::uint32_t edn_base = ccp_text + ccp_ftn + ccp_hdd + ccp_mcr + ccp_atn;
    for (std::size_t i = 0; i < en_spans.size(); ++i) {
        const auto& sp = en_spans[i];
        const std::uint32_t s0 = edn_base + sp.txt_start;
        const std::uint32_t s1 = edn_base + sp.txt_end;
        if (s0 < chars.size()) {
            json nb = builder.parse_range(s0, s1, /*in_note=*/true);
            notes_json.push_back(json{
                {"key", "en_" + std::to_string(i + 1)},
                {"source", "endnote"},
                {"label", std::to_string(i + 1)},
                {"blocks", std::move(nb)},
            });
        }
    }

    // Check if anything importable was extracted.
    bool has_content = false;
    for (const auto& blk : main_blocks) {
        if (blk.value("type", "") != "empty-line") {
            has_content = true;
            break;
        }
    }
    if (!has_content) {
        throw DocxRefused(DocxRefusal::empty, "DOC contains no importable text, tables, or images");
    }

    json summary = json::array();
    if (builder.skipped_deletions > 0) {
        summary.push_back(json{{"kind", "skippedDeletions"},
                               {"detail", std::to_string(builder.skipped_deletions)},
                               {"count", builder.skipped_deletions}});
    }
    if (skipped_comments > 0) {
        summary.push_back(json{{"kind", "skippedComments"},
                               {"detail", std::to_string(skipped_comments)},
                               {"count", skipped_comments}});
    }
    if (builder.dropped_unsupported_drawings > 0) {
        summary.push_back(json{{"kind", "droppedUnsupportedDrawings"},
                               {"detail", std::to_string(builder.dropped_unsupported_drawings)},
                               {"count", builder.dropped_unsupported_drawings}});
    }
    if (builder.flattened_nested_tables > 0) {
        summary.push_back(json{{"kind", "flattenedNestedTables"},
                               {"detail", std::to_string(builder.flattened_nested_tables)},
                               {"count", builder.flattened_nested_tables}});
    }
    if (ccp_hdd > 0) {
        summary.push_back(json{{"kind", "droppedHeadersFooters"}, {"detail", "1"}, {"count", 1}});
    }

    json ir = {
        {"version", 1},
        {"sourceFormat", "doc"},
        {"core",
         {
             {"title", core.title},
             {"creators", core.creators},
             {"description", core.description},
             {"subjects", core.subjects},
             {"keywords", core.keywords},
             {"language", core.language},
             {"created", ""},
         }},
        {"titleFallback", builder.title_fallback},
        {"blocks", std::move(main_blocks)},
        {"notes", std::move(notes_json)},
        {"neededImages", std::move(builder.needed_images)},
        {"coverMediaEntry", ""},
        {"summary", std::move(summary)},
    };
    result.ir_json = ir.dump();
    return result;
}

}  // namespace

ParsedDocumentIrResult parse_doc_file(const std::filesystem::path& path) {
    const Ole2Reader ole = Ole2Reader::open_file(path);
    return parse_doc_ole2(ole);
}

ParsedDocumentIrResult parse_doc_bytes(std::string bytes) {
    const Ole2Reader ole = Ole2Reader::open_bytes(std::move(bytes));
    return parse_doc_ole2(ole);
}

}  // namespace mfbe::docx
