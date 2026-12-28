// Feature 025 (T051) + Feature 029 (T037; FR-020, FR-021, contracts/fb2ocr-v4.md):
// Assembles a schema-valid UTF-8 FB2 2.1 document from a Manual OCR project:
// - Continuous cross-page section flow with nested H1/H2/H3 `<section><title>` hierarchy
// - Full 8-role block support: `body`, `heading1`..`heading3`, `subtitle`, `cite`, `epigraph`
//   (with XSD-safe mid-section fallback to `<cite>` + warning), and `poem` (`<stanza><v>`)
// - Schema-valid nested inline formatting (`<strong>`, `<emphasis>`, `<sup>`, `<sub>`) around
//   `<a l:href="#n_k" type="note">` footnote links
// - Style-preserving cross-page de-hyphenation (`rejoinHyphens`) and split-paragraph merging
//   (`mergeParagraphs`) strictly on consecutive `body` paragraphs
// - Notes routed to `<body name="notes">` with unambiguous same-page bracketed `[N]`, symbol
//   (`*`, `**`, `†`), and optional superscript (`<sup>N</sup>` when `link_superscript_notes`) links
// - Clean RGB Image areas & full-page/image-area Cover (`<coverpage>`)
// - Preserves edited `<description>`, `<lang>`, and secondary `xml:lang` attributes.
#include "xml/xml_security.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/binary_store.hpp>
#include <mfbe/fb2_reader.hpp>
#include <mfbe/fb2_writer.hpp>
#include <mfbe/node_ids.hpp>
#include <mfbe/ocr_project.hpp>

#include <algorithm>
#include <cctype>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace mfbe::ocr_project {
namespace {

std::string trim(std::string_view s) {
    std::size_t a = 0;
    std::size_t b = s.size();
    while (a < b && std::isspace(static_cast<unsigned char>(s[a])) != 0) {
        ++a;
    }
    while (b > a && std::isspace(static_cast<unsigned char>(s[b - 1])) != 0) {
        --b;
    }
    return std::string(s.substr(a, b - a));
}

// Maps every UTF-16 code unit index [0..utf16_len] to its UTF-8 byte offset in `s`.
std::vector<std::size_t> build_u16_to_byte_map(std::string_view s) {
    std::vector<std::size_t> map;
    map.reserve(s.size() + 1);
    std::size_t i = 0;
    while (i < s.size()) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        if (c < 0x80u) {
            map.push_back(i);
            ++i;
        } else if ((c & 0xE0u) == 0xC0u && i + 1 < s.size()) {
            map.push_back(i);
            i += 2;
        } else if ((c & 0xF0u) == 0xE0u && i + 2 < s.size()) {
            map.push_back(i);
            i += 3;
        } else if ((c & 0xF8u) == 0xF0u && i + 3 < s.size()) {
            map.push_back(i);
            map.push_back(i);  // surrogate pair shares start byte
            i += 4;
        } else {
            map.push_back(i);
            ++i;
        }
    }
    map.push_back(s.size());
    return map;
}

struct StyledLine {
    std::string text;
    std::vector<OcrInlineStyleSpan> styles;
};

// Slices `styles` to a substring `[sub_byte_start, sub_byte_end)` of `full_text` and shifts
// UTF-16 offsets to start at 0 relative to the sliced substring.
std::vector<OcrInlineStyleSpan> slice_styles_for_byte_range(
    std::string_view full_text, const std::vector<OcrInlineStyleSpan>& styles,
    std::size_t sub_byte_start, std::size_t sub_byte_end) {
    if (styles.empty() || sub_byte_end <= sub_byte_start) {
        return {};
    }
    const int base_u16 = utf16_length(full_text.substr(0, sub_byte_start));
    const int sub_u16_len =
        utf16_length(full_text.substr(sub_byte_start, sub_byte_end - sub_byte_start));
    std::vector<OcrInlineStyleSpan> out;
    for (const auto& sp : styles) {
        const int a = std::max(0, sp.start - base_u16);
        const int b = std::min(sub_u16_len, sp.end - base_u16);
        if (b > a) {
            out.push_back(OcrInlineStyleSpan{a, b, sp.style});
        }
    }
    normalize_inline_styles(out, sub_u16_len);
    return out;
}

std::vector<StyledLine> split_non_empty_styled_paragraphs(
    const std::string& text, const std::vector<OcrInlineStyleSpan>& styles) {
    std::vector<StyledLine> paras;
    std::size_t pos = 0;
    while (pos <= text.size()) {
        const std::size_t nl = text.find('\n', pos);
        const std::size_t raw_end = (nl == std::string::npos) ? text.size() : nl;
        std::size_t a = pos;
        std::size_t b = raw_end;
        while (a < b && std::isspace(static_cast<unsigned char>(text[a])) != 0) {
            ++a;
        }
        while (b > a && std::isspace(static_cast<unsigned char>(text[b - 1])) != 0) {
            --b;
        }
        if (b > a) {
            paras.push_back(StyledLine{
                text.substr(a, b - a),
                slice_styles_for_byte_range(text, styles, a, b),
            });
        }
        if (nl == std::string::npos) {
            break;
        }
        pos = nl + 1;
    }
    return paras;
}

// Splits a `poem` area into stanzas separated by blank lines (`\n\n`), preserving inline styles
// on each non-empty verse line `<v>`.
std::vector<std::vector<StyledLine>> split_styled_poem_stanzas(
    const std::string& text, const std::vector<OcrInlineStyleSpan>& styles) {
    std::vector<std::vector<StyledLine>> stanzas;
    std::vector<StyledLine> current;
    std::size_t pos = 0;
    while (pos <= text.size()) {
        const std::size_t nl = text.find('\n', pos);
        const std::size_t raw_end = (nl == std::string::npos) ? text.size() : nl;
        std::size_t a = pos;
        std::size_t b = raw_end;
        while (a < b && std::isspace(static_cast<unsigned char>(text[a])) != 0) {
            ++a;
        }
        while (b > a && std::isspace(static_cast<unsigned char>(text[b - 1])) != 0) {
            --b;
        }
        if (b > a) {
            current.push_back(StyledLine{
                text.substr(a, b - a),
                slice_styles_for_byte_range(text, styles, a, b),
            });
        } else if (!current.empty()) {
            stanzas.push_back(std::move(current));
            current.clear();
        }
        if (nl == std::string::npos) {
            break;
        }
        pos = nl + 1;
    }
    if (!current.empty()) {
        stanzas.push_back(std::move(current));
    }
    return stanzas;
}

bool ends_with_hyphen_for_rejoin(const std::string& s, std::size_t& strip_bytes) {
    strip_bytes = 0;
    if (s.size() >= 2 && s.back() == '-') {
        const unsigned char prev = static_cast<unsigned char>(s[s.size() - 2]);
        if (prev >= 0x80u || std::isalpha(prev) != 0) {
            strip_bytes = 1;
            return true;
        }
    }
    if (s.size() >= 3 && static_cast<unsigned char>(s[s.size() - 2]) == 0xC2u &&
        static_cast<unsigned char>(s[s.size() - 1]) == 0xADu) {
        strip_bytes = 2;
        return true;
    }
    return false;
}

bool ends_with_terminal_punctuation(const std::string& s) {
    if (s.empty()) {
        return true;
    }
    std::size_t i = s.size();
    while (i > 0) {
        const unsigned char c = static_cast<unsigned char>(s[i - 1]);
        if (c == '"' || c == '\'' || c == ')' || c == ']' || c == ' ') {
            --i;
            continue;
        }
        if (i >= 2 && static_cast<unsigned char>(s[i - 2]) == 0xC2u &&
            static_cast<unsigned char>(s[i - 1]) == 0xBBu) {
            i -= 2;
            continue;
        }
        if (i >= 3 && static_cast<unsigned char>(s[i - 3]) == 0xE2u &&
            static_cast<unsigned char>(s[i - 2]) == 0x80u &&
            static_cast<unsigned char>(s[i - 1]) == 0x9Du) {
            i -= 3;
            continue;
        }
        break;
    }
    if (i == 0) {
        return true;
    }
    const char last = s[i - 1];
    if (last == '.' || last == '!' || last == '?' || last == ':' || last == ';') {
        return true;
    }
    if (i >= 3 && static_cast<unsigned char>(s[i - 3]) == 0xE2u &&
        static_cast<unsigned char>(s[i - 2]) == 0x80u &&
        static_cast<unsigned char>(s[i - 1]) == 0xA6u) {
        return true;
    }
    return false;
}

bool starts_with_lowercase_continuation(const std::string& s) {
    if (s.empty()) {
        return false;
    }
    const unsigned char c = static_cast<unsigned char>(s[0]);
    if (c < 0x80u) {
        return std::islower(c) != 0;
    }
    if (s.size() >= 2) {
        const unsigned char c2 = static_cast<unsigned char>(s[1]);
        if (c == 0xD0u && c2 >= 0xB0u && c2 <= 0xBFu) {
            return true;
        }
        if (c == 0xD1u && c2 >= 0x80u && c2 <= 0x9Fu) {
            return true;
        }
        if (c == 0xC3u && c2 >= 0xA0u && c2 <= 0xBFu) {
            return true;
        }
    }
    return false;
}

struct ParsedNoteEntry {
    std::string id;       // e.g. "n_1"
    std::string marker;   // e.g. "1", "*", "**", "†"
    std::string page_id;  // logical page where the note lives
    std::vector<StyledLine> paragraphs;
    std::string lang;
    bool linked = false;
};

bool split_leading_note_marker(const StyledLine& para_line, std::string& marker_out,
                               StyledLine& body_out) {
    marker_out.clear();
    body_out = {};
    const std::string& para = para_line.text;
    if (para.empty()) {
        return false;
    }
    auto make_body = [&](std::size_t after_marker) -> bool {
        std::size_t a = after_marker;
        std::size_t b = para.size();
        while (a < b && std::isspace(static_cast<unsigned char>(para[a])) != 0) {
            ++a;
        }
        while (b > a && std::isspace(static_cast<unsigned char>(para[b - 1])) != 0) {
            --b;
        }
        if (b <= a) {
            return false;
        }
        body_out.text = para.substr(a, b - a);
        body_out.styles = slice_styles_for_byte_range(para, para_line.styles, a, b);
        return true;
    };

    if (para[0] == '[') {
        std::size_t i = 1;
        while (i < para.size() && std::isdigit(static_cast<unsigned char>(para[i])) != 0) {
            ++i;
        }
        if (i > 1 && i < para.size() && para[i] == ']') {
            marker_out = para.substr(1, i - 1);
            return make_body(i + 1);
        }
    }
    if (std::isdigit(static_cast<unsigned char>(para[0])) != 0) {
        std::size_t i = 0;
        while (i < para.size() && std::isdigit(static_cast<unsigned char>(para[i])) != 0) {
            ++i;
        }
        if (i > 0 && i < para.size() && (para[i] == '.' || para[i] == ')')) {
            if (i + 1 < para.size() && std::isspace(static_cast<unsigned char>(para[i + 1])) != 0) {
                marker_out = para.substr(0, i);
                return make_body(i + 1);
            }
        }
    }
    if (para[0] == '*') {
        std::size_t i = 0;
        while (i < para.size() && i < 3 && para[i] == '*') {
            ++i;
        }
        if (i > 0 && i < para.size() && std::isspace(static_cast<unsigned char>(para[i])) != 0) {
            marker_out = para.substr(0, i);
            return make_body(i);
        }
    }
    if (para.size() >= 4 && static_cast<unsigned char>(para[0]) == 0xE2u &&
        static_cast<unsigned char>(para[1]) == 0x80u &&
        static_cast<unsigned char>(para[2]) == 0xA0u &&
        std::isspace(static_cast<unsigned char>(para[3])) != 0) {
        marker_out = "\xE2\x80\xA0";
        return make_body(3);
    }
    return false;
}

struct NoteLink {
    std::size_t pos = 0;
    std::size_t len = 0;
    std::string note_id;
    std::string display;
    bool wrap_sup = false;
};

struct RichParagraph {
    std::string page_id;
    std::string text;
    std::vector<OcrInlineStyleSpan> styles;
    std::vector<NoteLink> links;
    std::string lang;
};

struct BodyBlock {
    enum class Kind { paragraph, subtitle, cite, poem, image };
    Kind kind = Kind::paragraph;
    std::string page_id;
    RichParagraph para;                            // for paragraph / subtitle
    std::vector<RichParagraph> cite_paras;         // for cite
    std::vector<std::vector<RichParagraph>> poem;  // stanzas -> verses for poem
    std::string image_id;                          // for image
};

struct BodySection {
    int level = 1;  // 1..3
    std::vector<StyledLine> title_lines;
    std::string title_lang;
    std::vector<std::vector<RichParagraph>> epigraphs;
    std::vector<BodyBlock> blocks;
    std::vector<std::unique_ptr<BodySection>> children;
};

// Renders plain text + inline styles (`bold`, `italic`, `sup`, `sub`) + optional `NoteLink`s into
// strictly FB2 2.1 schema-valid inline XML:
//   - `<a l:href="#n_k" type="note">` is emitted outside any inner style tags so `<a>` never nests
//     another `<a>` and cleanly contains `<strong>`/`<emphasis>`/`<sup>`/`<sub>` per `linkType`.
//   - Canonical style nesting order: `<strong>` -> `<emphasis>` -> `<sup>`/`<sub>`.
std::string render_styled_inline_xml(const std::string& text,
                                     const std::vector<OcrInlineStyleSpan>& styles,
                                     const std::vector<NoteLink>& links) {
    if (text.empty()) {
        return {};
    }

    const auto u16_map = build_u16_to_byte_map(text);
    const int u16_total = static_cast<int>(u16_map.size()) - 1;
    struct ByteStyleSpan {
        std::size_t start = 0;
        std::size_t end = 0;
        int bit = 0;  // 1=bold, 2=italic, 4=sup, 8=sub
    };
    std::vector<ByteStyleSpan> bstyles;
    bstyles.reserve(styles.size());
    for (const auto& sp : styles) {
        int bit = 0;
        if (sp.style == "bold")
            bit = 1;
        else if (sp.style == "italic")
            bit = 2;
        else if (sp.style == "sup")
            bit = 4;
        else if (sp.style == "sub")
            bit = 8;
        if (bit == 0)
            continue;
        const int ua = std::clamp(sp.start, 0, u16_total);
        const int ub = std::clamp(sp.end, ua, u16_total);
        const std::size_t ba = u16_map[static_cast<std::size_t>(ua)];
        const std::size_t bb = u16_map[static_cast<std::size_t>(ub)];
        if (bb > ba) {
            bstyles.push_back(ByteStyleSpan{ba, bb, bit});
        }
    }

    auto render_range_styles = [&](std::size_t r0, std::size_t r1, bool force_sup) -> std::string {
        if (r1 <= r0) {
            return {};
        }
        std::vector<std::size_t> cuts = {r0, r1};
        for (const auto& bs : bstyles) {
            if (bs.end <= r0 || bs.start >= r1)
                continue;
            cuts.push_back(std::max(r0, bs.start));
            cuts.push_back(std::min(r1, bs.end));
        }
        std::sort(cuts.begin(), cuts.end());
        cuts.erase(std::unique(cuts.begin(), cuts.end()), cuts.end());

        std::string out;
        for (std::size_t i = 0; i + 1 < cuts.size(); ++i) {
            const std::size_t a = cuts[i];
            const std::size_t b = cuts[i + 1];
            if (b <= a)
                continue;
            int mask = force_sup ? 4 : 0;
            for (const auto& bs : bstyles) {
                if (bs.start <= a && bs.end >= b) {
                    mask |= bs.bit;
                }
            }
            if ((mask & 4) != 0 && (mask & 8) != 0) {
                mask &= ~8;
            }
            if (mask & 1)
                out += "<strong>";
            if (mask & 2)
                out += "<emphasis>";
            if (mask & 4)
                out += "<sup>";
            else if (mask & 8)
                out += "<sub>";
            out += xml::escape_text(std::string_view(text).substr(a, b - a));
            if (mask & 4)
                out += "</sup>";
            else if (mask & 8)
                out += "</sub>";
            if (mask & 2)
                out += "</emphasis>";
            if (mask & 1)
                out += "</strong>";
        }
        return out;
    };

    if (links.empty()) {
        return render_range_styles(0, text.size(), false);
    }

    auto sorted_links = links;
    std::sort(sorted_links.begin(), sorted_links.end(),
              [](const NoteLink& a, const NoteLink& b) { return a.pos < b.pos; });

    std::string inner;
    std::size_t cursor = 0;
    for (const auto& lk : sorted_links) {
        if (lk.pos < cursor || lk.pos + lk.len > text.size()) {
            continue;
        }
        if (lk.pos > cursor) {
            inner += render_range_styles(cursor, lk.pos, false);
        }
        inner += "<a l:href=\"#" + xml::escape_attribute(lk.note_id) + "\" type=\"note\">";
        inner += render_range_styles(lk.pos, lk.pos + lk.len, lk.wrap_sup);
        inner += "</a>";
        cursor = lk.pos + lk.len;
    }
    if (cursor < text.size()) {
        inner += render_range_styles(cursor, text.size(), false);
    }
    return inner;
}

std::string render_p_element(const char* tag, const RichParagraph& rp,
                             const std::string& book_lang) {
    std::string open = std::string("<") + tag;
    if (!rp.lang.empty() && rp.lang != book_lang) {
        open += " xml:lang=\"" + xml::escape_attribute(rp.lang) + "\"";
    }
    open += ">";
    return open + render_styled_inline_xml(rp.text, rp.styles, rp.links) + "</" + tag + ">";
}

struct MarkerMatch {
    RichParagraph* target = nullptr;
    std::size_t pos = 0;
    std::size_t len = 0;
    std::string display;
    bool wrap_sup = false;
};

void scan_paragraph_for_marker(RichParagraph& rp, const std::string& page_id,
                               const std::string& marker, bool numeric, bool link_superscript_notes,
                               std::vector<MarkerMatch>& matches) {
    if (rp.page_id != page_id || rp.text.empty()) {
        return;
    }
    auto overlaps_existing = [&](std::size_t pos, std::size_t len) {
        for (const auto& existing : rp.links) {
            if (pos < existing.pos + existing.len && pos + len > existing.pos) {
                return true;
            }
        }
        return false;
    };

    const std::string needle = numeric ? ("[" + marker + "]") : marker;
    std::size_t search = 0;
    while (!needle.empty() && (search = rp.text.find(needle, search)) != std::string::npos) {
        bool valid = true;
        if (!numeric && needle[0] == '*') {
            if (search > 0 && rp.text[search - 1] == '*')
                valid = false;
            if (search + needle.size() < rp.text.size() && rp.text[search + needle.size()] == '*')
                valid = false;
        }
        if (valid && !overlaps_existing(search, needle.size())) {
            matches.push_back(MarkerMatch{&rp, search, needle.size(), needle, false});
        }
        search += needle.size();
    }

    // Optional unambiguous superscript numeric footnote linking (`<sup>N</sup>`).
    if (numeric && link_superscript_notes && !rp.styles.empty()) {
        const auto u16_map = build_u16_to_byte_map(rp.text);
        const int u16_total = static_cast<int>(u16_map.size()) - 1;
        for (const auto& sp : rp.styles) {
            if (sp.style != "sup") {
                continue;
            }
            const int ua = std::clamp(sp.start, 0, u16_total);
            const int ub = std::clamp(sp.end, ua, u16_total);
            std::size_t ba = u16_map[static_cast<std::size_t>(ua)];
            std::size_t bb = u16_map[static_cast<std::size_t>(ub)];
            while (ba < bb && std::isspace(static_cast<unsigned char>(rp.text[ba])) != 0)
                ++ba;
            while (bb > ba && std::isspace(static_cast<unsigned char>(rp.text[bb - 1])) != 0)
                --bb;
            if (bb <= ba)
                continue;
            if (std::string_view(rp.text).substr(ba, bb - ba) != marker) {
                continue;
            }
            // Reject when immediately preceded by another digit (e.g. mathematical exponent 10^2).
            if (ba > 0 && std::isdigit(static_cast<unsigned char>(rp.text[ba - 1])) != 0) {
                continue;
            }
            if (!overlaps_existing(ba, bb - ba)) {
                matches.push_back(MarkerMatch{&rp, ba, bb - ba, marker, true});
            }
        }
    }
}

void collect_section_marker_matches(BodySection& sec, const std::string& page_id,
                                    const std::string& marker, bool numeric,
                                    bool link_superscript_notes,
                                    std::vector<MarkerMatch>& matches) {
    for (auto& epi : sec.epigraphs) {
        for (auto& p : epi) {
            scan_paragraph_for_marker(p, page_id, marker, numeric, link_superscript_notes, matches);
        }
    }
    for (auto& blk : sec.blocks) {
        if (blk.kind == BodyBlock::Kind::paragraph || blk.kind == BodyBlock::Kind::subtitle) {
            scan_paragraph_for_marker(blk.para, page_id, marker, numeric, link_superscript_notes,
                                      matches);
        } else if (blk.kind == BodyBlock::Kind::cite) {
            for (auto& cp : blk.cite_paras) {
                scan_paragraph_for_marker(cp, page_id, marker, numeric, link_superscript_notes,
                                          matches);
            }
        } else if (blk.kind == BodyBlock::Kind::poem) {
            for (auto& stanza : blk.poem) {
                for (auto& v : stanza) {
                    scan_paragraph_for_marker(v, page_id, marker, numeric, link_superscript_notes,
                                              matches);
                }
            }
        }
    }
    for (auto& child : sec.children) {
        collect_section_marker_matches(*child, page_id, marker, numeric, link_superscript_notes,
                                       matches);
    }
}

void serialize_blocks_xml(std::string& xml, const std::vector<BodyBlock>& blocks,
                          const std::string& book_lang, const std::string& indent) {
    // FB2 2.1 `sectionType` allows at most one leading `<image/>` before the first textual block
    // (`p | poem | subtitle | cite | empty-line | table`). If a section has multiple images before
    // any text, insert `<empty-line/>` before the second image so validation always passes.
    bool saw_text_block = false;
    bool saw_leading_image = false;
    for (const auto& blk : blocks) {
        switch (blk.kind) {
            case BodyBlock::Kind::image:
                if (!saw_text_block && saw_leading_image) {
                    xml += indent + "<empty-line/>\n";
                    saw_text_block = true;
                }
                xml +=
                    indent + "<image l:href=\"#" + xml::escape_attribute(blk.image_id) + "\"/>\n";
                if (!saw_text_block) {
                    saw_leading_image = true;
                }
                break;
            case BodyBlock::Kind::paragraph:
                xml += indent + render_p_element("p", blk.para, book_lang) + "\n";
                saw_text_block = true;
                break;
            case BodyBlock::Kind::subtitle:
                xml += indent + render_p_element("subtitle", blk.para, book_lang) + "\n";
                saw_text_block = true;
                break;
            case BodyBlock::Kind::cite:
                xml += indent + "<cite>\n";
                for (const auto& cp : blk.cite_paras) {
                    xml += indent + "\t" + render_p_element("p", cp, book_lang) + "\n";
                }
                xml += indent + "</cite>\n";
                saw_text_block = true;
                break;
            case BodyBlock::Kind::poem:
                xml += indent + "<poem>\n";
                for (const auto& stanza : blk.poem) {
                    xml += indent + "\t<stanza>\n";
                    for (const auto& v : stanza) {
                        xml += indent + "\t\t" + render_p_element("v", v, book_lang) + "\n";
                    }
                    xml += indent + "\t</stanza>\n";
                }
                xml += indent + "</poem>\n";
                saw_text_block = true;
                break;
        }
    }
}

void serialize_section_xml(std::string& xml, const BodySection& sec, const std::string& book_lang,
                           int depth) {
    const std::string ind(static_cast<std::size_t>(depth), '\t');
    const std::string inner_ind(static_cast<std::size_t>(depth + 1), '\t');
    xml += ind + "<section>\n";
    if (!sec.title_lines.empty()) {
        xml += inner_ind + "<title>\n";
        for (const auto& tl : sec.title_lines) {
            RichParagraph tp;
            tp.text = tl.text;
            tp.styles = tl.styles;
            tp.lang = sec.title_lang;
            xml += inner_ind + "\t" + render_p_element("p", tp, book_lang) + "\n";
        }
        xml += inner_ind + "</title>\n";
    }
    for (const auto& epi : sec.epigraphs) {
        if (epi.empty())
            continue;
        xml += inner_ind + "<epigraph>\n";
        for (const auto& ep : epi) {
            xml += inner_ind + "\t" + render_p_element("p", ep, book_lang) + "\n";
        }
        xml += inner_ind + "</epigraph>\n";
    }
    if (!sec.children.empty()) {
        // FB2 2.1 XSD forbids direct `<p>`/`<cite>`/`<poem>`/`<subtitle>` siblings of child
        // `<section>` elements. Wrap any introductory blocks in a child `<section>` first.
        if (!sec.blocks.empty()) {
            xml += inner_ind + "<section>\n";
            serialize_blocks_xml(xml, sec.blocks, book_lang, inner_ind + "\t");
            xml += inner_ind + "</section>\n";
        }
        for (const auto& child : sec.children) {
            serialize_section_xml(xml, *child, book_lang, depth + 1);
        }
    } else if (sec.blocks.empty()) {
        xml += inner_ind + "<p/>\n";
    } else {
        serialize_blocks_xml(xml, sec.blocks, book_lang, inner_ind);
    }
    xml += ind + "</section>\n";
}

std::string sanitize_lang_code(std::string lang) {
    lang = trim(lang);
    std::transform(lang.begin(), lang.end(), lang.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    if (lang.size() > 16) {
        lang.resize(16);
    }
    return lang;
}

std::string strip_extension(std::string name) {
    const auto dot = name.rfind('.');
    if (dot != std::string::npos && dot > 0) {
        name.resize(dot);
    }
    return name;
}

int heading_level_for_role(const std::string& role) {
    if (role == "heading1")
        return 1;
    if (role == "heading2")
        return 2;
    if (role == "heading3")
        return 3;
    return 0;
}

}  // namespace

OcrFb2AssemblyResult assemble_fb2_from_ocr_project(const OcrFb2AssemblyInput& input) {
    OcrFb2AssemblyResult result;
    OcrProjectDocument project = input.project;
    normalize_project(project);

    result.summary.areas_recognized_on_fly = input.areas_recognized_on_fly;
    result.summary.areas_reused = input.areas_reused;

    // 1. Collect dominant language across recognized areas as fallback for <lang>.
    std::map<std::string, int> lang_counts;
    for (const auto& page : project.pages) {
        if (page.ignored) {
            continue;
        }
        for (const auto& a : page.areas) {
            if ((a.type == "text" || a.type == "notes") && a.recognition.has_value()) {
                const std::string l = sanitize_lang_code(a.recognition->detected_lang);
                if (!l.empty()) {
                    lang_counts[l] += static_cast<int>(a.recognition->text.size());
                }
            }
        }
    }
    std::string dominant_lang = sanitize_lang_code(input.fallback_lang);
    int best_lang_weight = 0;
    for (const auto& [l, w] : lang_counts) {
        if (w > best_lang_weight) {
            best_lang_weight = w;
            dominant_lang = l;
        }
    }
    if (dominant_lang.empty()) {
        dominant_lang = "en";
    }

    // 2. Parse edited <description> into a valid model::Description.
    model::Description desc;
    bool parsed_desc = false;
    if (!project.description_xml.empty()) {
        const std::string probe_xml =
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n"
            "<FictionBook xmlns=\"http://www.gribuser.ru/xml/fictionbook/2.0\" "
            "xmlns:l=\"http://www.w3.org/1999/xlink\">\n" +
            project.description_xml + "\n<body><section><p/></section></body>\n</FictionBook>\n";
        try {
            BinaryStore tmp_store;
            model::NodeIdAllocator tmp_ids;
            fb2::ReadOptions ropts;
            ropts.compute_schema_hint = false;
            ropts.force_encoding = "utf-8";
            auto rr = fb2::read_bytes(probe_xml, tmp_store, tmp_ids, ropts, "description.fb2");
            desc = std::move(rr.document.description);
            parsed_desc = true;
        } catch (...) {
            result.summary.warnings.push_back(
                "Saved description XML was invalid; generated default description metadata.");
        }
    }
    if (!parsed_desc) {
        desc.titleInfo.bookTitle = strip_extension(project.source_file_name);
        if (desc.titleInfo.bookTitle.empty()) {
            desc.titleInfo.bookTitle = "Untitled";
        }
    }
    desc.titleInfo.genres.erase(
        std::remove_if(desc.titleInfo.genres.begin(), desc.titleInfo.genres.end(),
                       [](const model::GenreRef& g) { return trim(g.code).empty(); }),
        desc.titleInfo.genres.end());
    if (desc.titleInfo.genres.empty()) {
        desc.titleInfo.genres.push_back(model::GenreRef{"unrecognised", std::nullopt});
    }
    auto normalize_authors = [](std::vector<model::Person>& authors, const char* fallback_last,
                                bool use_nickname_fallback) {
        authors.erase(std::remove_if(authors.begin(), authors.end(),
                                     [](const model::Person& p) {
                                         return (!p.firstName || trim(*p.firstName).empty()) &&
                                                (!p.middleName || trim(*p.middleName).empty()) &&
                                                (!p.lastName || trim(*p.lastName).empty()) &&
                                                (!p.nickname || trim(*p.nickname).empty());
                                     }),
                      authors.end());
        if (authors.empty()) {
            model::Person a;
            if (use_nickname_fallback) {
                a.nickname = fallback_last;
            } else {
                a.firstName = "";
                a.lastName = fallback_last;
            }
            authors.push_back(std::move(a));
        } else {
            for (auto& a : authors) {
                if (!a.nickname.has_value() || trim(*a.nickname).empty()) {
                    if (!a.firstName.has_value())
                        a.firstName = "";
                    if (!a.lastName.has_value())
                        a.lastName = "";
                }
            }
        }
    };
    normalize_authors(desc.titleInfo.authors, "Unknown", false);
    if (trim(desc.titleInfo.bookTitle).empty()) {
        desc.titleInfo.bookTitle = strip_extension(project.source_file_name);
        if (desc.titleInfo.bookTitle.empty()) {
            desc.titleInfo.bookTitle = "Untitled";
        }
    }
    if (trim(desc.titleInfo.lang).empty()) {
        desc.titleInfo.lang = dominant_lang;
    }
    const std::string book_lang = sanitize_lang_code(desc.titleInfo.lang);

    normalize_authors(desc.documentInfo.authors, "Maxima Fiction Book Editor", true);
    if (!desc.documentInfo.programUsed.has_value() ||
        trim(*desc.documentInfo.programUsed).empty()) {
        desc.documentInfo.programUsed = "Maxima Fiction Book Editor";
    }
    if (trim(desc.documentInfo.date.text).empty()) {
        desc.documentInfo.date.text = "2026";
    }
    if (trim(desc.documentInfo.id).empty()) {
        desc.documentInfo.id = "mfbe-ocr-generated";
    }
    if (trim(desc.documentInfo.version).empty()) {
        desc.documentInfo.version = "1.0";
    }

    desc.titleInfo.coverpage.clear();
    if (input.cover_image.has_value() && !input.cover_image->id.empty()) {
        model::ImageRef ci;
        ci.href = "#" + input.cover_image->id;
        desc.titleInfo.coverpage.push_back(std::move(ci));
        result.binaries.push_back(*input.cover_image);
        result.summary.cover_included = true;
    }

    // 3. Walk pages & areas in reading order building nested H1..H3 sections + typed blocks.
    std::vector<std::unique_ptr<BodySection>> root_sections;
    std::vector<BodySection*> stack;  // active open section path (depth 1..3)
    std::vector<ParsedNoteEntry> notes;
    std::set<std::string> added_binary_ids;
    if (input.cover_image.has_value()) {
        added_binary_ids.insert(input.cover_image->id);
    }

    auto current_section = [&]() -> BodySection& {
        if (stack.empty()) {
            auto sec = std::make_unique<BodySection>();
            sec->level = 1;
            BodySection* raw = sec.get();
            root_sections.push_back(std::move(sec));
            stack.push_back(raw);
        }
        return *stack.back();
    };

    auto open_heading_section = [&](int level, std::vector<StyledLine> title_lines,
                                    const std::string& title_lang) -> BodySection& {
        const int clamped = std::clamp(level, 1, 3);
        // Pop sections at the same or deeper level.
        while (!stack.empty() && stack.back()->level >= clamped) {
            stack.pop_back();
        }
        auto sec = std::make_unique<BodySection>();
        sec->level = clamped;
        sec->title_lines = std::move(title_lines);
        sec->title_lang = title_lang;
        BodySection* raw = sec.get();
        if (stack.empty()) {
            root_sections.push_back(std::move(sec));
        } else {
            stack.back()->children.push_back(std::move(sec));
        }
        stack.push_back(raw);
        return *raw;
    };

    RichParagraph* last_body_para = nullptr;
    std::string last_para_page_id;
    std::string last_para_lang;

    const std::string full_cover_page_id =
        (project.cover.has_value() && project.cover->kind == "page") ? project.cover->page_id : "";
    const std::string cover_area_page_id =
        (project.cover.has_value() && project.cover->kind == "area") ? project.cover->page_id : "";
    const std::string cover_area_id =
        (project.cover.has_value() && project.cover->kind == "area") ? project.cover->area_id : "";

    for (const auto& page : project.pages) {
        if (page.ignored) {
            continue;
        }
        if (!full_cover_page_id.empty() && page.id == full_cover_page_id) {
            continue;
        }

        std::vector<const OcrPageArea*> ordered;
        for (const auto& a : page.areas) {
            if (a.type != "ignored") {
                ordered.push_back(&a);
            }
        }
        if (ordered.empty()) {
            continue;
        }
        std::stable_sort(
            ordered.begin(), ordered.end(),
            [](const OcrPageArea* lhs, const OcrPageArea* rhs) { return lhs->order < rhs->order; });

        result.summary.pages_processed += 1;

        for (const OcrPageArea* area : ordered) {
            if (!cover_area_id.empty() && page.id == cover_area_page_id &&
                area->id == cover_area_id) {
                continue;
            }

            if (area->type == "image") {
                const std::string key = page.id + "/" + area->id;
                const auto it = input.area_images.find(key);
                if (it != input.area_images.end() && !it->second.id.empty()) {
                    BodyBlock blk;
                    blk.kind = BodyBlock::Kind::image;
                    blk.page_id = page.id;
                    blk.image_id = it->second.id;
                    current_section().blocks.push_back(std::move(blk));
                    if (added_binary_ids.insert(it->second.id).second) {
                        result.binaries.push_back(it->second);
                    }
                    result.summary.images_cropped += 1;
                    last_body_para = nullptr;
                }
                continue;
            }

            if (!area->recognition.has_value()) {
                continue;
            }
            const auto& rec = *area->recognition;
            const std::string area_lang = sanitize_lang_code(rec.detected_lang);

            if (area->type == "notes" || (area->type == "text" && area->semantic_role == "note")) {
                const auto paras = split_non_empty_styled_paragraphs(rec.text, rec.styles);
                if (paras.empty()) {
                    continue;
                }
                std::vector<ParsedNoteEntry> local_notes;
                for (const auto& p : paras) {
                    std::string marker;
                    StyledLine body;
                    if (split_leading_note_marker(p, marker, body)) {
                        ParsedNoteEntry entry;
                        entry.id = "n_" + std::to_string(notes.size() + local_notes.size() + 1);
                        entry.marker = std::move(marker);
                        entry.page_id = page.id;
                        entry.paragraphs.push_back(std::move(body));
                        entry.lang = area_lang;
                        local_notes.push_back(std::move(entry));
                    } else if (!local_notes.empty()) {
                        local_notes.back().paragraphs.push_back(p);
                    } else {
                        ParsedNoteEntry entry;
                        entry.id = "n_" + std::to_string(notes.size() + local_notes.size() + 1);
                        entry.page_id = page.id;
                        entry.paragraphs.push_back(p);
                        entry.lang = area_lang;
                        local_notes.push_back(std::move(entry));
                    }
                }
                for (auto& ln : local_notes) {
                    notes.push_back(std::move(ln));
                }
                // Notes NEVER break cross-page body paragraph continuation.
                continue;
            }

            // Text area: resolve effective semantic role (honoring legacy `section_title`).
            std::string role = area->semantic_role;
            if ((role.empty() || role == "body") && area->section_title) {
                role = "heading1";
            }

            if (role == "poem") {
                const auto stanzas = split_styled_poem_stanzas(rec.text, rec.styles);
                if (stanzas.empty()) {
                    continue;
                }
                BodyBlock blk;
                blk.kind = BodyBlock::Kind::poem;
                blk.page_id = page.id;
                for (const auto& st : stanzas) {
                    std::vector<RichParagraph> verses;
                    verses.reserve(st.size());
                    for (const auto& v : st) {
                        verses.push_back(RichParagraph{page.id, v.text, v.styles, {}, area_lang});
                    }
                    blk.poem.push_back(std::move(verses));
                }
                current_section().blocks.push_back(std::move(blk));
                last_body_para = nullptr;
                continue;
            }

            const auto paras = split_non_empty_styled_paragraphs(rec.text, rec.styles);
            if (paras.empty()) {
                continue;
            }

            // Headings H1..H3 open nested `<section><title>`.
            if (const int h_level = heading_level_for_role(role); h_level > 0) {
                open_heading_section(h_level, paras, area_lang);
                last_body_para = nullptr;
                continue;
            }

            if (role == "subtitle") {
                BodySection& sec = current_section();
                for (const auto& p : paras) {
                    BodyBlock blk;
                    blk.kind = BodyBlock::Kind::subtitle;
                    blk.page_id = page.id;
                    blk.para = RichParagraph{page.id, p.text, p.styles, {}, area_lang};
                    sec.blocks.push_back(std::move(blk));
                }
                last_body_para = nullptr;
                continue;
            }

            if (role == "epigraph") {
                BodySection& sec = current_section();
                std::vector<RichParagraph> epi_paras;
                epi_paras.reserve(paras.size());
                for (const auto& p : paras) {
                    epi_paras.push_back(RichParagraph{page.id, p.text, p.styles, {}, area_lang});
                }
                // FB2 2.1 XSD allows `<epigraph>` strictly before any body blocks or child
                // `<section>` elements. Fall back to `<cite>` mid-section with a warning.
                if (sec.blocks.empty() && sec.children.empty()) {
                    sec.epigraphs.push_back(std::move(epi_paras));
                } else {
                    BodyBlock blk;
                    blk.kind = BodyBlock::Kind::cite;
                    blk.page_id = page.id;
                    blk.cite_paras = std::move(epi_paras);
                    sec.blocks.push_back(std::move(blk));
                    result.summary.warnings.push_back(
                        "Mid-section epigraph area was emitted as <cite> to preserve FB2 2.1 "
                        "schema validity.");
                }
                last_body_para = nullptr;
                continue;
            }

            if (role == "cite") {
                BodyBlock blk;
                blk.kind = BodyBlock::Kind::cite;
                blk.page_id = page.id;
                blk.cite_paras.reserve(paras.size());
                for (const auto& p : paras) {
                    blk.cite_paras.push_back(
                        RichParagraph{page.id, p.text, p.styles, {}, area_lang});
                }
                current_section().blocks.push_back(std::move(blk));
                last_body_para = nullptr;
                continue;
            }

            // Regular flowing `body` paragraphs with style-preserving cross-page merges.
            BodySection& sec = current_section();
            for (std::size_t pi = 0; pi < paras.size(); ++pi) {
                const auto& p = paras[pi];
                bool merged_into_prev = false;
                if (pi == 0 && last_body_para != nullptr && last_para_page_id != page.id &&
                    (last_para_lang.empty() || area_lang.empty() || last_para_lang == area_lang)) {
                    std::size_t strip_bytes = 0;
                    if (input.rejoin_hyphens &&
                        ends_with_hyphen_for_rejoin(last_body_para->text, strip_bytes) &&
                        starts_with_lowercase_continuation(p.text)) {
                        const int removed_u16 =
                            utf16_length(std::string_view(last_body_para->text)
                                             .substr(last_body_para->text.size() - strip_bytes));
                        last_body_para->text.erase(last_body_para->text.size() - strip_bytes);
                        const int base_u16 = utf16_length(last_body_para->text);
                        (void)removed_u16;
                        for (auto& sp : last_body_para->styles) {
                            if (sp.end > base_u16)
                                sp.end = base_u16;
                        }
                        for (const auto& sp : p.styles) {
                            last_body_para->styles.push_back(OcrInlineStyleSpan{
                                sp.start + base_u16, sp.end + base_u16, sp.style});
                        }
                        last_body_para->text += p.text;
                        normalize_inline_styles(last_body_para->styles,
                                                utf16_length(last_body_para->text));
                        merged_into_prev = true;
                    } else if (input.merge_paragraphs &&
                               !ends_with_terminal_punctuation(last_body_para->text) &&
                               starts_with_lowercase_continuation(p.text)) {
                        last_body_para->text.push_back(' ');
                        const int base_u16 = utf16_length(last_body_para->text);
                        for (const auto& sp : p.styles) {
                            last_body_para->styles.push_back(OcrInlineStyleSpan{
                                sp.start + base_u16, sp.end + base_u16, sp.style});
                        }
                        last_body_para->text += p.text;
                        normalize_inline_styles(last_body_para->styles,
                                                utf16_length(last_body_para->text));
                        merged_into_prev = true;
                    }
                }
                if (!merged_into_prev) {
                    BodyBlock blk;
                    blk.kind = BodyBlock::Kind::paragraph;
                    blk.page_id = page.id;
                    blk.para = RichParagraph{page.id, p.text, p.styles, {}, area_lang};
                    sec.blocks.push_back(std::move(blk));
                    last_body_para = &sec.blocks.back().para;
                }
                last_para_page_id = page.id;
                last_para_lang = area_lang;
            }
        }
    }

    // 4. Link unambiguous same-page notes (`[N]`, `*`, `**`, `†`, and optional `<sup>N</sup>`).
    for (auto& note : notes) {
        if (note.marker.empty()) {
            continue;
        }
        const bool numeric = std::all_of(note.marker.begin(), note.marker.end(),
                                         [](unsigned char c) { return std::isdigit(c) != 0; });
        std::vector<MarkerMatch> matches;
        for (auto& root : root_sections) {
            collect_section_marker_matches(*root, note.page_id, note.marker, numeric,
                                           input.link_superscript_notes, matches);
        }
        if (matches.size() == 1 && matches.front().target != nullptr) {
            const auto& m = matches.front();
            m.target->links.push_back(NoteLink{m.pos, m.len, note.id, m.display, m.wrap_sup});
            note.linked = true;
            result.summary.notes_linked += 1;
        }
    }
    result.summary.notes_count = static_cast<int>(notes.size());

    // 5. Serialize <description> cleanly through fb2::write_document on a shell Document.
    model::Document desc_shell;
    desc_shell.description = desc;
    const auto desc_written = fb2::write_document(desc_shell, nullptr);
    const auto d_start = desc_written.text.find("<description>");
    const auto d_end = desc_written.text.find("</description>");
    std::string desc_fragment;
    if (d_start != std::string::npos && d_end != std::string::npos && d_end > d_start) {
        desc_fragment = desc_written.text.substr(d_start, d_end - d_start + 14);
    } else {
        desc_fragment =
            "<description><title-info><genre>unrecognised</genre>"
            "<author><last-name>Unknown</last-name></author>"
            "<book-title>Untitled</book-title><lang>" +
            xml::escape_text(book_lang) +
            "</lang></title-info>"
            "<document-info><author><nickname>MFBE</nickname></author>"
            "<date>2026</date><id>mfbe-ocr</id><version>1.0</version>"
            "</document-info></description>";
    }

    // 6. Emit final UTF-8 FB2 2.1 XML body + notes body.
    std::string xml;
    xml.reserve(4096 + root_sections.size() * 1024);
    xml += "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n";
    xml +=
        "<FictionBook xmlns=\"http://www.gribuser.ru/xml/fictionbook/2.0\" "
        "xmlns:l=\"http://www.w3.org/1999/xlink\">\n";
    xml += desc_fragment;
    xml += "\n<body>\n";

    if (root_sections.empty()) {
        xml += "\t<section>\n\t\t<p/>\n\t</section>\n";
    } else {
        for (const auto& sec : root_sections) {
            serialize_section_xml(xml, *sec, book_lang, 1);
        }
    }
    xml += "</body>\n";

    if (!notes.empty()) {
        xml += "<body name=\"notes\">\n";
        for (const auto& note : notes) {
            xml += "\t<section id=\"" + xml::escape_attribute(note.id) + "\">\n";
            if (!note.marker.empty()) {
                xml += "\t\t<title><p>" + xml::escape_text(note.marker) + "</p></title>\n";
            }
            for (const auto& np : note.paragraphs) {
                RichParagraph nrp;
                nrp.text = np.text;
                nrp.styles = np.styles;
                nrp.lang = note.lang;
                xml += "\t\t" + render_p_element("p", nrp, book_lang) + "\n";
            }
            xml += "\t</section>\n";
        }
        xml += "</body>\n";
    }

    xml += "</FictionBook>\n";

    result.ok = true;
    result.fb2_xml = std::move(xml);
    return result;
}

}  // namespace mfbe::ocr_project
