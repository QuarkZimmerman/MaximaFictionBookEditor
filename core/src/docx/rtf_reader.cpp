// Feature 024 (T019): clean-room RTF 1.x parser with depth-capped group stack (256), `\ansicpg` +
// `\fonttbl`/`\fcharset` legacy codepage decoding via `single_byte.hpp`, `\uN` signed-16 +
// surrogate pairs + `\ucN`, `\stylesheet`/`\outlinelevelN` explicit headings only, inline marks,
// tables (header rows, spans, nested table flattening), footnotes/endnotes, bookmarks, HYPERLINK
// fields, `\info` metadata, tracked deletions/comments, and `\shppict`/`\pict` image extraction.
#include "docx/rtf_reader.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/docx.hpp>
#include <mfbe/single_byte.hpp>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <vector>

namespace mfbe::docx {
namespace {

using json = nlohmann::json;

constexpr std::uint64_t kMaxRtfFileBytes = 256ull << 20;
constexpr std::size_t kMaxGroupDepth = 256;
constexpr std::size_t kMaxPictureBytes = 64ull << 20;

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

std::uint32_t codepage_from_charset(int fcharset, std::uint32_t fallback) {
    switch (fcharset) {
        case 0:
            return 1252;
        case 161:
            return 1253;
        case 162:
            return 1254;
        case 163:
            return 1258;
        case 177:
            return 1255;
        case 178:
            return 1256;
        case 186:
            return 1257;
        case 204:
            return 1251;
        case 222:
            return 874;
        case 238:
            return 1250;
        case 77:
            return 10000;
        default:
            return fallback;
    }
}

std::string enc_name_for_codepage(std::uint32_t cp) {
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

std::string decode_cp_bytes(std::string_view raw, std::uint32_t cp) {
    if (raw.empty()) {
        return {};
    }
    if (cp == 65001u) {
        return std::string(raw);
    }
    if (auto dec = text::decode_single_byte(raw, enc_name_for_codepage(cp))) {
        return *dec;
    }
    return std::string(raw);
}

int hex_nibble(char c) {
    if (c >= '0' && c <= '9')
        return c - '0';
    if (c >= 'a' && c <= 'f')
        return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F')
        return 10 + (c - 'A');
    return -1;
}

std::uint16_t read_u16_le(const std::uint8_t* p) {
    return static_cast<std::uint16_t>(static_cast<unsigned>(p[0]) |
                                      (static_cast<unsigned>(p[1]) << 8));
}

std::uint32_t read_u32_le(const std::uint8_t* p) {
    return static_cast<std::uint32_t>(p[0]) | (static_cast<std::uint32_t>(p[1]) << 8) |
           (static_cast<std::uint32_t>(p[2]) << 16) | (static_cast<std::uint32_t>(p[3]) << 24);
}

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
    std::uint32_t pal = clr_used;
    if (pal == 0 && bpp <= 8 && bpp > 0) {
        pal = 1u << bpp;
    }
    const std::uint32_t px_off = 14u + bi_size + pal * 4u;
    const std::uint32_t file_sz = static_cast<std::uint32_t>(14 + dib.size());
    std::string bmp;
    bmp.reserve(file_sz);
    bmp.push_back('B');
    bmp.push_back('M');
    auto push32 = [&](std::uint32_t v) {
        bmp.push_back(static_cast<char>(v & 0xFFu));
        bmp.push_back(static_cast<char>((v >> 8) & 0xFFu));
        bmp.push_back(static_cast<char>((v >> 16) & 0xFFu));
        bmp.push_back(static_cast<char>((v >> 24) & 0xFFu));
    };
    push32(file_sz);
    push32(0u);
    push32(px_off);
    bmp.append(dib);
    return bmp;
}

enum class Dest {
    body,
    skip,
    fonttbl,
    font_entry,
    stylesheet,
    style_entry,
    info,
    info_title,
    info_author,
    info_subject,
    info_keywords,
    info_doccomm,
    fldinst,
    fldrslt,
    bkmkstart,
    pict,
    footnote,
    annotation,
    deleted,
};

struct FontDef {
    int id = 0;
    std::optional<std::uint32_t> codepage;
    bool monospace = false;
    std::string name;
};

struct RtfStyleDef {
    int id = 0;
    int outline_level = -1;  // 0..8 explicit heading
    int heading_level = 0;   // 1..6
    bool is_title = false;
    bool is_subtitle = false;
    bool is_quote = false;
    bool is_code = false;
    std::string name;
};

struct LinkInfo {
    std::string href;
    bool external = false;
};

struct RtfGroupState {
    Dest dest = Dest::body;
    bool star_ignorable = false;
    bool bold = false;
    bool italic = false;
    bool strike = false;
    bool sub = false;
    bool sup = false;
    int font_id = -1;
    int uc = 1;
    bool deleted = false;
    bool in_nonshppict = false;

    // Paragraph-level state (not restored on group pop unless inside footnote, handled separately).
    std::optional<LinkInfo> active_link;

    // Destination-specific scratchpad owned by this group.
    FontDef font_def;
    RtfStyleDef style_def;
    std::string text_capture;
    std::string pict_kind;  // "jpg", "png", "dib", "vec"
    std::string pict_bytes;
    int pict_high_nibble = -1;
    bool footnote_is_endnote = false;
    bool field_group = false;
    std::optional<LinkInfo> pending_field_link;
};

struct ParaState {
    int style_id = -1;
    int outline_level = -1;  // 0..8 -> heading 1..6; -1 = unset
    bool in_table = false;
    int itap = 0;
    std::string align;
    bool trhdr = false;
    std::vector<std::string> bookmarks;
    json inlines = json::array();
};

struct CellDef {
    bool merge_first = false;
    bool merge_cont = false;
    bool vmerge_first = false;
    bool vmerge_cont = false;
};

struct BlockTarget {
    json blocks = json::array();
    ParaState para;

    // Table builder state.
    bool building_table = false;
    json rows = json::array();
    json current_row_cells = json::array();
    std::vector<CellDef> row_cell_defs;
    CellDef next_cell_def;
    bool row_is_header = false;
    json current_cell_inlines = json::array();
};

std::optional<LinkInfo> parse_rtf_field_link(std::string_view instr) {
    const std::string t = trim_ws(instr);
    const std::string low = lower_ascii(t);
    if (low.rfind("hyperlink", 0) == 0) {
        std::string rest = trim_ws(t.substr(9));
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
            return LinkInfo{"#" + target, false};
        }
        const std::string tlow = lower_ascii(target);
        if (tlow.rfind("http://", 0) == 0 || tlow.rfind("https://", 0) == 0 ||
            tlow.rfind("mailto:", 0) == 0) {
            return LinkInfo{target, true};
        }
        return LinkInfo{"#" + target, false};
    }
    return std::nullopt;
}

int heading_level_from_name(std::string_view name) {
    std::string s = trim_ws(name);
    if (!s.empty() && s.back() == ';') {
        s.pop_back();
    }
    const std::string low = lower_ascii(trim_ws(s));
    if (low.rfind("heading ", 0) == 0 && low.size() == 9 && low[8] >= '1' && low[8] <= '9') {
        return std::min(6, low[8] - '0');
    }
    if (low.rfind("heading", 0) == 0 && low.size() == 8 && low[7] >= '1' && low[7] <= '9') {
        return std::min(6, low[7] - '0');
    }
    return 0;
}

bool font_name_is_monospace(std::string_view name) {
    const std::string low = lower_ascii(name);
    return low.find("courier") != std::string::npos || low.find("consolas") != std::string::npos ||
           low.find("mono") != std::string::npos || low.find("fixed") != std::string::npos;
}

class RtfParser {
public:
    explicit RtfParser(const std::string& input) : src_(input) {}

    ParsedDocumentIrResult parse() {
        // Strip leading UTF-8 BOM & ASCII whitespace before verifying `{\rtf`.
        std::size_t pos = 0;
        if (src_.size() >= 3 && static_cast<unsigned char>(src_[0]) == 0xEF &&
            static_cast<unsigned char>(src_[1]) == 0xBB &&
            static_cast<unsigned char>(src_[2]) == 0xBF) {
            pos = 3;
        }
        while (pos < src_.size() && std::isspace(static_cast<unsigned char>(src_[pos])) != 0) {
            ++pos;
        }
        if (pos + 5 > src_.size() || src_[pos] != '{' || src_[pos + 1] != '\\' ||
            lower_ascii(std::string_view(src_.data() + pos + 2, 3)) != "rtf") {
            throw DocxRefused(DocxRefusal::not_docx, "not an RTF document");
        }

        targets_.emplace_back();  // main body target
        int skip_uc_chars = 0;
        std::uint16_t pending_high_surrogate = 0;
        std::string pending_hex_bytes;

        auto active_codepage = [&]() -> std::uint32_t {
            if (!stack_.empty()) {
                const int fid = stack_.back().font_id >= 0 ? stack_.back().font_id : def_font_;
                if (auto it = fonts_.find(fid); it != fonts_.end() && it->second.codepage) {
                    return *it->second.codepage;
                }
            }
            return doc_codepage_;
        };

        auto flush_hex = [&]() {
            if (pending_hex_bytes.empty()) {
                return;
            }
            const std::string decoded = decode_cp_bytes(pending_hex_bytes, active_codepage());
            pending_hex_bytes.clear();
            emit_text(decoded);
        };

        auto flush_surrogate = [&]() {
            if (pending_high_surrogate != 0) {
                pending_high_surrogate = 0;
            }
        };

        const std::size_t n = src_.size();
        while (pos < n) {
            const char c = src_[pos];

            if (c == '{') {
                flush_hex();
                flush_surrogate();
                skip_uc_chars = 0;
                if (stack_.size() >= kMaxGroupDepth) {
                    throw DocxRefused(DocxRefusal::damaged, "RTF group nesting exceeds safe limit");
                }
                RtfGroupState next = stack_.empty() ? RtfGroupState{} : stack_.back();
                next.star_ignorable = false;
                next.text_capture.clear();
                next.pict_kind.clear();
                next.pict_bytes.clear();
                next.pict_high_nibble = -1;
                next.footnote_is_endnote = false;
                next.field_group = false;
                next.pending_field_link.reset();
                // Inherit sub-entry destination when entering child group of fonttbl/stylesheet.
                if (!stack_.empty()) {
                    if (stack_.back().dest == Dest::fonttbl) {
                        next.dest = Dest::font_entry;
                        next.font_def = FontDef{};
                    } else if (stack_.back().dest == Dest::stylesheet) {
                        next.dest = Dest::style_entry;
                        next.style_def = RtfStyleDef{};
                    }
                }
                stack_.push_back(std::move(next));
                ++pos;
                continue;
            }

            if (c == '}') {
                flush_hex();
                flush_surrogate();
                skip_uc_chars = 0;
                if (!stack_.empty()) {
                    finish_group(stack_.back());
                    stack_.pop_back();
                }
                ++pos;
                if (stack_.empty()) {
                    break;
                }
                continue;
            }

            if (stack_.empty()) {
                ++pos;
                continue;
            }

            RtfGroupState& st = stack_.back();

            // Picture hex data mode (`\pict` without `\bin`).
            if (st.dest == Dest::pict && c != '\\') {
                if (!st.in_nonshppict && st.pict_kind != "vec") {
                    const int nib = hex_nibble(c);
                    if (nib >= 0) {
                        if (st.pict_high_nibble < 0) {
                            st.pict_high_nibble = nib;
                        } else {
                            if (st.pict_bytes.size() < kMaxPictureBytes) {
                                st.pict_bytes.push_back(
                                    static_cast<char>((st.pict_high_nibble << 4) | nib));
                            }
                            st.pict_high_nibble = -1;
                        }
                    }
                }
                ++pos;
                continue;
            }

            if (c == '\r' || c == '\n') {
                ++pos;
                continue;
            }

            if (c == '\\') {
                ++pos;
                if (pos >= n) {
                    break;
                }
                const char next_ch = src_[pos];

                // Hex escape `\'hh`.
                if (next_ch == '\'') {
                    ++pos;
                    if (pos + 2 <= n) {
                        const int hi = hex_nibble(src_[pos]);
                        const int lo = hex_nibble(src_[pos + 1]);
                        pos += 2;
                        if (skip_uc_chars > 0) {
                            --skip_uc_chars;
                            continue;
                        }
                        if (hi >= 0 && lo >= 0 && st.dest != Dest::skip &&
                            st.dest != Dest::annotation && st.dest != Dest::deleted &&
                            !st.deleted) {
                            flush_surrogate();
                            pending_hex_bytes.push_back(static_cast<char>((hi << 4) | lo));
                        }
                    }
                    continue;
                }

                flush_hex();

                // Control symbols (single non-ASCII-alpha character).
                if (!std::isalpha(static_cast<unsigned char>(next_ch))) {
                    ++pos;
                    if (next_ch == '*') {
                        st.star_ignorable = true;
                        continue;
                    }
                    skip_uc_chars = 0;
                    flush_surrogate();
                    if (st.dest == Dest::skip || st.dest == Dest::annotation) {
                        continue;
                    }
                    if (st.dest == Dest::deleted || st.deleted) {
                        ++skipped_deletions_;
                        continue;
                    }
                    if (next_ch == '\\' || next_ch == '{' || next_ch == '}') {
                        emit_text(std::string(1, next_ch));
                    } else if (next_ch == '~') {
                        emit_text("\xC2\xA0");  // NBSP
                    } else if (next_ch == '_') {
                        emit_text("\xE2\x80\x91");  // non-breaking hyphen
                    } else if (next_ch == '\r' || next_ch == '\n') {
                        handle_par();
                    }
                    continue;
                }

                // Control word: `[a-zA-Z]+` followed by optional signed integer parameter and
                // optional single space delimiter.
                const std::size_t word_start = pos;
                while (pos < n && std::isalpha(static_cast<unsigned char>(src_[pos])) != 0) {
                    ++pos;
                }
                const std::string word = src_.substr(word_start, pos - word_start);

                bool has_param = false;
                long param = 0;
                if (pos < n && (src_[pos] == '-' ||
                                std::isdigit(static_cast<unsigned char>(src_[pos])) != 0)) {
                    has_param = true;
                    const bool neg = (src_[pos] == '-');
                    if (neg) {
                        ++pos;
                    }
                    long acc = 0;
                    while (pos < n && std::isdigit(static_cast<unsigned char>(src_[pos])) != 0) {
                        if (acc < 100000000L) {
                            acc = acc * 10 + (src_[pos] - '0');
                        }
                        ++pos;
                    }
                    param = neg ? -acc : acc;
                }
                if (pos < n && src_[pos] == ' ') {
                    ++pos;
                }

                // Binary run `\binN`.
                if (word == "bin" && has_param && param > 0) {
                    const std::size_t count =
                        std::min<std::size_t>(static_cast<std::size_t>(param), n - pos);
                    if (st.dest == Dest::pict && !st.in_nonshppict && st.pict_kind != "vec") {
                        const std::size_t room = st.pict_bytes.size() < kMaxPictureBytes
                                                     ? kMaxPictureBytes - st.pict_bytes.size()
                                                     : 0;
                        st.pict_bytes.append(src_.data() + pos, std::min(count, room));
                    }
                    pos += count;
                    continue;
                }

                // Unicode escape `\uN` with surrogate pair support.
                if (word == "u" && has_param) {
                    const std::uint16_t u16 =
                        static_cast<std::uint16_t>(param < 0 ? (param + 65536L) : param);
                    skip_uc_chars = std::max(0, st.uc);
                    if (st.dest != Dest::skip && st.dest != Dest::annotation &&
                        st.dest != Dest::deleted && !st.deleted) {
                        if (u16 >= 0xD800u && u16 <= 0xDBFFu) {
                            pending_high_surrogate = u16;
                        } else if (u16 >= 0xDC00u && u16 <= 0xDFFFu &&
                                   pending_high_surrogate != 0) {
                            const char32_t cp =
                                0x10000u +
                                ((static_cast<char32_t>(pending_high_surrogate - 0xD800u) << 10) |
                                 static_cast<char32_t>(u16 - 0xDC00u));
                            pending_high_surrogate = 0;
                            std::string u8;
                            append_utf8(u8, cp);
                            emit_text(u8);
                        } else {
                            pending_high_surrogate = 0;
                            std::string u8;
                            append_utf8(u8, u16);
                            emit_text(u8);
                        }
                    }
                    continue;
                }

                skip_uc_chars = 0;
                flush_surrogate();
                handle_control_word(word, has_param, param);
                continue;
            }

            // Literal character.
            if (skip_uc_chars > 0) {
                --skip_uc_chars;
                ++pos;
                continue;
            }
            flush_hex();
            flush_surrogate();
            if (st.dest == Dest::skip || st.dest == Dest::annotation) {
                ++pos;
                continue;
            }
            if (st.dest == Dest::deleted || st.deleted) {
                ++skipped_deletions_;
                ++pos;
                continue;
            }
            if (static_cast<unsigned char>(c) >= 0x80u) {
                pending_hex_bytes.push_back(c);
            } else {
                emit_text(std::string(1, c));
            }
            ++pos;
        }

        flush_hex();
        flush_paragraph(targets_.front(), /*in_note=*/false);
        flush_table(targets_.front());

        bool has_content = false;
        for (const auto& blk : targets_.front().blocks) {
            if (blk.value("type", "") != "empty-line") {
                has_content = true;
                break;
            }
        }
        if (!has_content) {
            throw DocxRefused(DocxRefusal::empty,
                              "RTF contains no importable text, tables, or images");
        }

        json summary = json::array();
        if (skipped_deletions_ > 0) {
            summary.push_back(json{{"kind", "skippedDeletions"},
                                   {"detail", std::to_string(skipped_deletions_)},
                                   {"count", skipped_deletions_}});
        }
        if (skipped_comments_ > 0) {
            summary.push_back(json{{"kind", "skippedComments"},
                                   {"detail", std::to_string(skipped_comments_)},
                                   {"count", skipped_comments_}});
        }
        if (dropped_unsupported_drawings_ > 0) {
            summary.push_back(json{{"kind", "droppedUnsupportedDrawings"},
                                   {"detail", std::to_string(dropped_unsupported_drawings_)},
                                   {"count", dropped_unsupported_drawings_}});
        }
        if (dropped_headers_footers_ > 0) {
            summary.push_back(json{{"kind", "droppedHeadersFooters"},
                                   {"detail", std::to_string(dropped_headers_footers_)},
                                   {"count", dropped_headers_footers_}});
        }
        if (flattened_nested_tables_ > 0) {
            summary.push_back(json{{"kind", "flattenedNestedTables"},
                                   {"detail", std::to_string(flattened_nested_tables_)},
                                   {"count", flattened_nested_tables_}});
        }

        json creators = json::array();
        if (!info_author_.empty()) {
            creators.push_back(info_author_);
        }
        json subjects = json::array();
        if (!info_subject_.empty()) {
            subjects.push_back(info_subject_);
        }

        json ir = {
            {"version", 1},
            {"sourceFormat", "rtf"},
            {"core",
             {
                 {"title", info_title_},
                 {"creators", std::move(creators)},
                 {"description", info_doccomm_},
                 {"subjects", std::move(subjects)},
                 {"keywords", info_keywords_},
                 {"language", ""},
                 {"created", ""},
             }},
            {"titleFallback", title_fallback_},
            {"blocks", std::move(targets_.front().blocks)},
            {"notes", std::move(notes_)},
            {"neededImages", std::move(needed_images_)},
            {"coverMediaEntry", ""},
            {"summary", std::move(summary)},
        };
        result_.ir_json = ir.dump();
        return std::move(result_);
    }

private:
    void handle_control_word(const std::string& word, bool has_param, long param) {
        RtfGroupState& st = stack_.back();

        // Handle `{\* \dest ...}` destinations right after `\*`.
        if (st.star_ignorable) {
            st.star_ignorable = false;
            if (word == "fldinst") {
                st.dest = Dest::fldinst;
                return;
            }
            if (word == "bkmkstart") {
                st.dest = Dest::bkmkstart;
                return;
            }
            if (word == "shppict") {
                st.dest = Dest::body;
                return;
            }
            if (word == "stylesheet") {
                st.dest = Dest::stylesheet;
                return;
            }
            if (word == "info") {
                st.dest = Dest::info;
                return;
            }
            if (word == "atnauthor" || word == "atnid") {
                st.dest = Dest::skip;
                return;
            }
            if (word == "annotation") {
                st.dest = Dest::annotation;
                ++skipped_comments_;
                return;
            }
            st.dest = Dest::skip;
            return;
        }

        // Group destination transitions.
        if (st.dest == Dest::skip || st.dest == Dest::annotation) {
            return;
        }

        if (word == "fonttbl") {
            st.dest = Dest::fonttbl;
            return;
        }
        if (word == "stylesheet") {
            st.dest = Dest::stylesheet;
            return;
        }
        if (word == "info") {
            st.dest = Dest::info;
            return;
        }
        if (word == "colortbl" || word == "listtable" || word == "listoverridetable" ||
            word == "revtbl" || word == "rsidtbl" || word == "generator" || word == "object" ||
            word == "objdata" || word == "bkmkend" || word == "xe" || word == "tc" ||
            word == "rxe" || word == "pntext" || word == "listtext") {
            st.dest = Dest::skip;
            return;
        }
        if (word == "header" || word == "headerl" || word == "headerr" || word == "headerf" ||
            word == "footer" || word == "footerl" || word == "footerr" || word == "footerf") {
            st.dest = Dest::skip;
            ++dropped_headers_footers_;
            return;
        }
        if (word == "nonshppict") {
            st.in_nonshppict = true;
            return;
        }
        if (word == "shppict") {
            st.in_nonshppict = false;
            return;
        }
        if (word == "pict") {
            st.dest = Dest::pict;
            return;
        }
        if (word == "field") {
            st.field_group = true;
            return;
        }
        if (word == "fldinst") {
            st.dest = Dest::fldinst;
            return;
        }
        if (word == "fldrslt") {
            st.dest = Dest::fldrslt;
            // Inherit parsed hyperlink from sibling `\fldinst` stored on parent `\field` group.
            if (stack_.size() >= 2 && stack_[stack_.size() - 2].pending_field_link) {
                st.active_link = stack_[stack_.size() - 2].pending_field_link;
            }
            return;
        }
        if (word == "footnote") {
            st.dest = Dest::footnote;
            targets_.emplace_back();  // isolated block target for footnote body
            return;
        }
        if (word == "annotation") {
            st.dest = Dest::annotation;
            ++skipped_comments_;
            return;
        }

        // Info sub-destinations.
        if (st.dest == Dest::info) {
            if (word == "title") {
                st.dest = Dest::info_title;
                return;
            }
            if (word == "author") {
                st.dest = Dest::info_author;
                return;
            }
            if (word == "subject") {
                st.dest = Dest::info_subject;
                return;
            }
            if (word == "keywords") {
                st.dest = Dest::info_keywords;
                return;
            }
            if (word == "doccomm") {
                st.dest = Dest::info_doccomm;
                return;
            }
            return;
        }

        // Font entry handling inside `\fonttbl`.
        if (st.dest == Dest::font_entry || st.dest == Dest::fonttbl) {
            if (word == "f" && has_param) {
                st.font_def.id = static_cast<int>(param);
            } else if (word == "fcharset" && has_param) {
                st.font_def.codepage =
                    codepage_from_charset(static_cast<int>(param), doc_codepage_);
            } else if (word == "cpg" && has_param) {
                st.font_def.codepage = static_cast<std::uint32_t>(param);
            } else if (word == "fmodern") {
                st.font_def.monospace = true;
            }
            return;
        }

        // Stylesheet entry handling inside `\stylesheet`.
        if (st.dest == Dest::style_entry || st.dest == Dest::stylesheet) {
            if (word == "s" && has_param) {
                st.style_def.id = static_cast<int>(param);
            } else if (word == "outlinelevel" && has_param && param >= 0 && param < 9) {
                st.style_def.outline_level = static_cast<int>(param);
            }
            return;
        }

        // Picture header controls.
        if (st.dest == Dest::pict) {
            if (word == "jpegblip")
                st.pict_kind = "jpg";
            else if (word == "pngblip")
                st.pict_kind = "png";
            else if (word == "dibitmap" || word == "wbitmap")
                st.pict_kind = "dib";
            else if (word == "wmetafile" || word == "emfblip" || word == "macpict") {
                st.pict_kind = "vec";
            }
            return;
        }

        // Document header / codepage controls.
        if (word == "ansicpg" && has_param && param > 0) {
            doc_codepage_ = static_cast<std::uint32_t>(param);
            return;
        }
        if (word == "mac") {
            doc_codepage_ = 10000;
            return;
        }
        if (word == "pc") {
            doc_codepage_ = 866;
            return;
        }
        if (word == "deff" && has_param) {
            def_font_ = static_cast<int>(param);
            return;
        }
        if (word == "uc" && has_param) {
            st.uc = static_cast<int>(std::clamp<long>(param, 0, 16));
            return;
        }
        if (word == "ftnalt") {
            st.footnote_is_endnote = true;
            return;
        }

        // Tracked deletions.
        if (word == "deleted") {
            st.deleted = (!has_param || param != 0);
            return;
        }

        // Character formatting.
        if (word == "plain") {
            st.bold = false;
            st.italic = false;
            st.strike = false;
            st.sub = false;
            st.sup = false;
            st.deleted = false;
            st.font_id = def_font_;
            return;
        }
        if (word == "b") {
            st.bold = (!has_param || param != 0);
            return;
        }
        if (word == "i") {
            st.italic = (!has_param || param != 0);
            return;
        }
        if (word == "strike" || word == "striked") {
            st.strike = (!has_param || param != 0);
            return;
        }
        if (word == "super") {
            st.sup = true;
            st.sub = false;
            return;
        }
        if (word == "sub") {
            st.sub = true;
            st.sup = false;
            return;
        }
        if (word == "nosupersub") {
            st.sub = false;
            st.sup = false;
            return;
        }
        if (word == "f" && has_param) {
            st.font_id = static_cast<int>(param);
            return;
        }

        // Special character symbols.
        if (word == "tab") {
            emit_text(" ");
            return;
        }
        if (word == "line") {
            emit_text("\n");
            return;
        }
        if (word == "emdash") {
            emit_text("\xE2\x80\x94");
            return;
        }
        if (word == "endash") {
            emit_text("\xE2\x80\x93");
            return;
        }
        if (word == "lquote") {
            emit_text("\xE2\x80\x98");
            return;
        }
        if (word == "rquote") {
            emit_text("\xE2\x80\x99");
            return;
        }
        if (word == "ldblquote") {
            emit_text("\xE2\x80\x9C");
            return;
        }
        if (word == "rdblquote") {
            emit_text("\xE2\x80\x9D");
            return;
        }
        if (word == "bullet") {
            emit_text("\xE2\x80\xA2");
            return;
        }
        if (word == "chftn") {
            return;
        }  // footnote auto-number marker (handled by noteRef)

        // Paragraph & table controls.
        BlockTarget& tgt = targets_.back();
        if (word == "pard") {
            tgt.para.style_id = -1;
            tgt.para.outline_level = -1;
            tgt.para.in_table = false;
            tgt.para.itap = 0;
            tgt.para.align.clear();
            return;
        }
        if (word == "s" && has_param) {
            tgt.para.style_id = static_cast<int>(param);
            return;
        }
        if (word == "outlinelevel" && has_param && param >= 0 && param < 9) {
            tgt.para.outline_level = static_cast<int>(param);
            return;
        }
        if (word == "ql") {
            tgt.para.align = "left";
            return;
        }
        if (word == "qc") {
            tgt.para.align = "center";
            return;
        }
        if (word == "qr") {
            tgt.para.align = "right";
            return;
        }
        if (word == "intbl") {
            tgt.para.in_table = true;
            if (tgt.para.itap == 0)
                tgt.para.itap = 1;
            return;
        }
        if (word == "itap" && has_param) {
            tgt.para.itap = static_cast<int>(param);
            if (param > 0)
                tgt.para.in_table = true;
            return;
        }
        if (word == "trowd") {
            tgt.row_cell_defs.clear();
            tgt.next_cell_def = CellDef{};
            tgt.row_is_header = false;
            return;
        }
        if (word == "trhdr") {
            tgt.row_is_header = true;
            return;
        }
        if (word == "clmgf") {
            tgt.next_cell_def.merge_first = true;
            return;
        }
        if (word == "clmrg") {
            tgt.next_cell_def.merge_cont = true;
            return;
        }
        if (word == "clvmgf") {
            tgt.next_cell_def.vmerge_first = true;
            return;
        }
        if (word == "clvmrg") {
            tgt.next_cell_def.vmerge_cont = true;
            return;
        }
        if (word == "cellx") {
            tgt.row_cell_defs.push_back(tgt.next_cell_def);
            tgt.next_cell_def = CellDef{};
            return;
        }
        if (word == "cell" || word == "nestcell") {
            handle_cell(word == "nestcell" || tgt.para.itap > 1);
            return;
        }
        if (word == "row" || word == "nestrow") {
            handle_row(word == "nestrow" || tgt.para.itap > 1);
            return;
        }
        if (word == "par" || word == "sect" || word == "page") {
            handle_par();
            return;
        }
    }

    void emit_text(const std::string& utf8) {
        if (utf8.empty() || stack_.empty()) {
            return;
        }
        RtfGroupState& st = stack_.back();
        switch (st.dest) {
            case Dest::font_entry:
                st.font_def.name += utf8;
                return;
            case Dest::style_entry:
                st.style_def.name += utf8;
                return;
            case Dest::info_title:
            case Dest::info_author:
            case Dest::info_subject:
            case Dest::info_keywords:
            case Dest::info_doccomm:
            case Dest::fldinst:
            case Dest::bkmkstart:
                st.text_capture += utf8;
                return;
            case Dest::body:
            case Dest::fldrslt:
            case Dest::footnote:
                break;
            default:
                return;
        }

        const int fid = st.font_id >= 0 ? st.font_id : def_font_;
        bool is_code = false;
        if (auto it = fonts_.find(fid); it != fonts_.end()) {
            is_code = it->second.monospace;
        }
        BlockTarget& tgt = targets_.back();
        if (auto sit = styles_.find(tgt.para.style_id);
            sit != styles_.end() && sit->second.is_code) {
            is_code = true;
        }

        // Coalesce adjacent text runs with identical marks & link.
        if (!tgt.para.inlines.empty()) {
            json& last = tgt.para.inlines.back();
            if (last.value("kind", "") == "text" && last.value("bold", false) == st.bold &&
                last.value("italic", false) == st.italic &&
                last.value("strike", false) == st.strike && last.value("sub", false) == st.sub &&
                last.value("sup", false) == st.sup && last.value("code", false) == is_code &&
                last.value("linkHref", std::string{}) ==
                    (st.active_link ? st.active_link->href : std::string{}) &&
                last.value("linkExternal", false) ==
                    (st.active_link ? st.active_link->external : false)) {
                last["text"] = last["text"].get<std::string>() + utf8;
                return;
            }
        }

        json seg = {{"kind", "text"}, {"text", utf8}};
        if (st.bold)
            seg["bold"] = true;
        if (st.italic)
            seg["italic"] = true;
        if (st.strike)
            seg["strike"] = true;
        if (st.sub)
            seg["sub"] = true;
        if (st.sup)
            seg["sup"] = true;
        if (is_code)
            seg["code"] = true;
        if (st.active_link) {
            seg["linkHref"] = st.active_link->href;
            seg["linkExternal"] = st.active_link->external;
        }
        tgt.para.inlines.push_back(std::move(seg));
    }

    void handle_cell(bool nested) {
        BlockTarget& tgt = targets_.back();
        if (nested) {
            ++flattened_nested_tables_;
            if (!tgt.current_cell_inlines.empty() && !tgt.para.inlines.empty()) {
                tgt.current_cell_inlines.push_back(json{{"kind", "text"}, {"text", " "}});
            }
            for (auto& seg : tgt.para.inlines) {
                tgt.current_cell_inlines.push_back(std::move(seg));
            }
            tgt.para.inlines = json::array();
            return;
        }
        tgt.building_table = true;
        if (!tgt.current_cell_inlines.empty() && !tgt.para.inlines.empty()) {
            tgt.current_cell_inlines.push_back(json{{"kind", "text"}, {"text", " "}});
        }
        for (auto& seg : tgt.para.inlines) {
            tgt.current_cell_inlines.push_back(std::move(seg));
        }
        tgt.para.inlines = json::array();

        const std::size_t cidx = tgt.current_row_cells.size();
        const CellDef def = cidx < tgt.row_cell_defs.size() ? tgt.row_cell_defs[cidx] : CellDef{};
        if (def.merge_cont && !tgt.current_row_cells.empty()) {
            // Horizontal merge continuation -> bump previous cell's colspan.
            auto& prev = tgt.current_row_cells.back();
            prev["colspan"] = prev.value("colspan", 1) + 1;
            tgt.current_cell_inlines = json::array();
            return;
        }
        json cell_obj = {
            {"header", tgt.row_is_header},
            {"colspan", 1},
            {"rowspan", 1},
            {"inlines", std::move(tgt.current_cell_inlines)},
        };
        if (!tgt.para.align.empty()) {
            cell_obj["align"] = tgt.para.align;
        }
        tgt.current_row_cells.push_back(std::move(cell_obj));
        tgt.current_cell_inlines = json::array();
    }

    void handle_row(bool nested) {
        BlockTarget& tgt = targets_.back();
        if (nested) {
            return;
        }
        tgt.building_table = true;
        if (!tgt.current_row_cells.empty()) {
            if (tgt.row_is_header) {
                for (auto& cell : tgt.current_row_cells) {
                    cell["header"] = true;
                }
            }
            tgt.rows.push_back(json{{"cells", std::move(tgt.current_row_cells)}});
            tgt.current_row_cells = json::array();
        }
    }

    void flush_table(BlockTarget& tgt) {
        if (!tgt.building_table) {
            return;
        }
        if (!tgt.current_row_cells.empty()) {
            tgt.rows.push_back(json{{"cells", std::move(tgt.current_row_cells)}});
            tgt.current_row_cells = json::array();
        }
        if (!tgt.rows.empty()) {
            tgt.blocks.push_back(json{
                {"type", "table"},
                {"bookmarks", json::array()},
                {"rows", std::move(tgt.rows)},
            });
            tgt.rows = json::array();
        }
        tgt.building_table = false;
    }

    void handle_par() {
        BlockTarget& tgt = targets_.back();
        if (tgt.para.in_table) {
            if (!tgt.current_cell_inlines.empty() && !tgt.para.inlines.empty()) {
                tgt.current_cell_inlines.push_back(json{{"kind", "text"}, {"text", " "}});
            }
            for (auto& seg : tgt.para.inlines) {
                tgt.current_cell_inlines.push_back(std::move(seg));
            }
            tgt.para.inlines = json::array();
            return;
        }
        flush_table(tgt);
        flush_paragraph(tgt, targets_.size() > 1);
    }

    void flush_paragraph(BlockTarget& tgt, bool in_note) {
        ParaState& p = tgt.para;
        if (p.inlines.empty() && p.bookmarks.empty()) {
            if (!tgt.blocks.empty() && tgt.blocks.back().value("type", "") != "empty-line") {
                tgt.blocks.push_back(json{{"type", "empty-line"}, {"bookmarks", json::array()}});
            }
            return;
        }

        const RtfStyleDef* sdef = nullptr;
        if (auto it = styles_.find(p.style_id); it != styles_.end()) {
            sdef = &it->second;
        }

        // Explicit heading level ONLY from `\outlinelevelN` or `\stylesheet` Heading 1..9 (Clarify
        // Q3).
        int heading_level = 0;
        if (p.outline_level >= 0 && p.outline_level < 9) {
            heading_level = std::min(6, p.outline_level + 1);
        } else if (sdef) {
            if (sdef->outline_level >= 0 && sdef->outline_level < 9) {
                heading_level = std::min(6, sdef->outline_level + 1);
            } else if (sdef->heading_level > 0) {
                heading_level = sdef->heading_level;
            }
        }

        if (sdef && sdef->is_title && title_fallback_.empty() && !in_note) {
            std::string plain;
            for (const auto& seg : p.inlines) {
                if (seg.value("kind", "") == "text") {
                    plain += seg.value("text", "");
                }
            }
            plain = trim_ws(plain);
            if (!plain.empty()) {
                title_fallback_ = plain;
            }
        }

        json bms = json::array();
        for (auto& bm : p.bookmarks) {
            bms.push_back(std::move(bm));
        }
        p.bookmarks.clear();

        if (p.inlines.size() == 1 && p.inlines[0].value("kind", "") == "image" &&
            heading_level == 0) {
            tgt.blocks.push_back(json{
                {"type", "image"},
                {"mediaEntry", p.inlines[0]["mediaEntry"]},
                {"bookmarks", std::move(bms)},
            });
        } else if (p.inlines.empty()) {
            if (!bms.empty()) {
                tgt.blocks.push_back(json{{"type", "empty-line"}, {"bookmarks", std::move(bms)}});
            }
        } else if (heading_level > 0 && !in_note) {
            tgt.blocks.push_back(json{
                {"type", "heading"},
                {"level", heading_level},
                {"bookmarks", std::move(bms)},
                {"inlines", std::move(p.inlines)},
            });
        } else {
            json blk = {
                {"type", "paragraph"},
                {"bookmarks", std::move(bms)},
                {"inlines", std::move(p.inlines)},
            };
            if (sdef && sdef->is_quote) {
                blk["semanticKind"] = "cite";
            } else if (sdef && sdef->is_subtitle) {
                blk["semanticKind"] = "subtitle";
            }
            tgt.blocks.push_back(std::move(blk));
        }
        p.inlines = json::array();
    }

    void finish_group(RtfGroupState& st) {
        switch (st.dest) {
            case Dest::font_entry: {
                if (!st.font_def.name.empty() && st.font_def.name.back() == ';') {
                    st.font_def.name.pop_back();
                }
                st.font_def.name = trim_ws(st.font_def.name);
                if (font_name_is_monospace(st.font_def.name)) {
                    st.font_def.monospace = true;
                }
                fonts_[st.font_def.id] = st.font_def;
                break;
            }
            case Dest::style_entry: {
                std::string sname = trim_ws(st.style_def.name);
                if (!sname.empty() && sname.back() == ';') {
                    sname.pop_back();
                }
                sname = trim_ws(sname);
                st.style_def.name = sname;
                st.style_def.heading_level = heading_level_from_name(sname);
                const std::string low = lower_ascii(sname);
                if (low == "title")
                    st.style_def.is_title = true;
                else if (low == "subtitle")
                    st.style_def.is_subtitle = true;
                else if (low == "quote" || low == "intense quote" || low == "block text") {
                    st.style_def.is_quote = true;
                } else if (low == "code" || low == "html preformatted") {
                    st.style_def.is_code = true;
                }
                styles_[st.style_def.id] = st.style_def;
                break;
            }
            case Dest::info_title:
                info_title_ = trim_ws(st.text_capture);
                break;
            case Dest::info_author:
                info_author_ = trim_ws(st.text_capture);
                break;
            case Dest::info_subject:
                info_subject_ = trim_ws(st.text_capture);
                break;
            case Dest::info_keywords:
                info_keywords_ = trim_ws(st.text_capture);
                break;
            case Dest::info_doccomm:
                info_doccomm_ = trim_ws(st.text_capture);
                break;
            case Dest::bkmkstart: {
                const std::string bm = trim_ws(st.text_capture);
                if (!bm.empty() && bm.front() != '_') {
                    targets_.back().para.bookmarks.push_back(bm);
                }
                break;
            }
            case Dest::fldinst: {
                if (auto link = parse_rtf_field_link(st.text_capture)) {
                    for (auto it = stack_.rbegin(); it != stack_.rend(); ++it) {
                        if (it->field_group) {
                            it->pending_field_link = link;
                            break;
                        }
                    }
                }
                break;
            }
            case Dest::pict: {
                if (st.in_nonshppict) {
                    break;
                }
                if (st.pict_kind == "vec") {
                    ++dropped_unsupported_drawings_;
                    break;
                }
                if (st.pict_bytes.empty()) {
                    break;
                }
                std::string bytes = std::move(st.pict_bytes);
                std::string ext;
                if (st.pict_kind == "jpg") {
                    ext = ".jpg";
                } else if (st.pict_kind == "png") {
                    ext = ".png";
                } else if (st.pict_kind == "dib") {
                    bytes = wrap_dib_as_bmp(bytes);
                    ext = ".bmp";
                } else {
                    // Sniff raw JPEG/PNG signatures when blip word was omitted.
                    if (bytes.size() >= 4 && static_cast<unsigned char>(bytes[0]) == 0x89u &&
                        bytes[1] == 'P' && bytes[2] == 'N' && bytes[3] == 'G') {
                        ext = ".png";
                    } else if (bytes.size() >= 3 && static_cast<unsigned char>(bytes[0]) == 0xFFu &&
                               static_cast<unsigned char>(bytes[1]) == 0xD8u) {
                        ext = ".jpg";
                    } else {
                        ++dropped_unsupported_drawings_;
                        break;
                    }
                }
                if (!bytes.empty() && !ext.empty()) {
                    ++pic_seq_;
                    const std::string entry = "media/image" + std::to_string(pic_seq_) + ext;
                    result_.virtual_media[entry] = std::move(bytes);
                    needed_images_.push_back(json{
                        {"mediaEntry", entry},
                        {"isSvg", false},
                        {"suggestedBinaryId", "image" + std::to_string(pic_seq_) + ext},
                    });
                    targets_.back().para.inlines.push_back(
                        json{{"kind", "image"}, {"mediaEntry", entry}});
                }
                break;
            }
            case Dest::footnote: {
                if (targets_.size() > 1) {
                    BlockTarget note_tgt = std::move(targets_.back());
                    targets_.pop_back();
                    flush_paragraph(note_tgt, /*in_note=*/true);
                    flush_table(note_tgt);
                    const bool is_end = st.footnote_is_endnote;
                    const int num = is_end ? ++en_seq_ : ++fn_seq_;
                    const std::string key = (is_end ? "en_" : "fn_") + std::to_string(num);
                    notes_.push_back(json{
                        {"key", key},
                        {"source", is_end ? "endnote" : "footnote"},
                        {"label", std::to_string(num)},
                        {"blocks", std::move(note_tgt.blocks)},
                    });
                    targets_.back().para.inlines.push_back(
                        json{{"kind", "noteRef"}, {"noteKey", key}});
                }
                break;
            }
            default:
                break;
        }
    }

    const std::string& src_;
    std::uint32_t doc_codepage_ = 1252;
    int def_font_ = 0;
    std::vector<RtfGroupState> stack_;
    std::vector<BlockTarget> targets_;
    std::unordered_map<int, FontDef> fonts_;
    std::unordered_map<int, RtfStyleDef> styles_;
    std::string info_title_;
    std::string info_author_;
    std::string info_subject_;
    std::string info_keywords_;
    std::string info_doccomm_;
    std::string title_fallback_;
    json notes_ = json::array();
    json needed_images_ = json::array();
    int fn_seq_ = 0;
    int en_seq_ = 0;
    int pic_seq_ = 0;
    int skipped_deletions_ = 0;
    int skipped_comments_ = 0;
    int dropped_unsupported_drawings_ = 0;
    int dropped_headers_footers_ = 0;
    int flattened_nested_tables_ = 0;
    ParsedDocumentIrResult result_;
};

}  // namespace

ParsedDocumentIrResult parse_rtf_file(const std::filesystem::path& path) {
    std::error_code ec;
    if (!std::filesystem::is_regular_file(path, ec)) {
        throw DocxRefused(DocxRefusal::not_docx, "RTF file does not exist");
    }
    const std::uint64_t fsize = std::filesystem::file_size(path, ec);
    if (ec || fsize == 0) {
        throw DocxRefused(DocxRefusal::empty, "RTF file is empty");
    }
    if (fsize > kMaxRtfFileBytes) {
        throw DocxRefused(DocxRefusal::too_large, "RTF file exceeds 256 MiB limit");
    }
    const std::string bytes = atomic_file::read_file(path);
    return parse_rtf_bytes(bytes);
}

ParsedDocumentIrResult parse_rtf_bytes(const std::string& bytes) {
    if (bytes.size() > kMaxRtfFileBytes) {
        throw DocxRefused(DocxRefusal::too_large, "RTF file exceeds 256 MiB limit");
    }
    RtfParser parser(bytes);
    return parser.parse();
}

}  // namespace mfbe::docx
