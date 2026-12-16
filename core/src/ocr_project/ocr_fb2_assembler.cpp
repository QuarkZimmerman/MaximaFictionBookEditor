// Feature 025 (T051; FR-027, research.md §2.2, data-model.md):
// Assembles a schema-valid UTF-8 FB2 2.1 document from a Manual OCR project:
// - Continuous cross-page section flow (NEVER one section per page)
// - New <section><title> strictly on user-flagged `sectionTitle: true` Text areas
// - Cross-page de-hyphenation (`rejoinHyphens`) and split-paragraph merging (`mergeParagraphs`),
//   unbroken by interleaved Notes or Ignored areas
// - Notes areas routed to `<body name="notes">` with marker splitting (`1.`, `[1]`, `1)`, `*`,
//   `**`, `†`) and unambiguous same-page `<a l:href="#n_k" type="note">` linking + safe unlinked
//   fallback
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

std::vector<std::string> split_non_empty_paragraphs(const std::string& text) {
    std::vector<std::string> paras;
    std::size_t pos = 0;
    while (pos <= text.size()) {
        const std::size_t nl = text.find('\n', pos);
        const std::string line =
            trim(text.substr(pos, nl == std::string::npos ? std::string::npos : nl - pos));
        if (!line.empty()) {
            paras.push_back(line);
        }
        if (nl == std::string::npos) {
            break;
        }
        pos = nl + 1;
    }
    return paras;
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
    // Strip trailing closing quotes/brackets before inspecting terminal punctuation.
    std::size_t i = s.size();
    while (i > 0) {
        const unsigned char c = static_cast<unsigned char>(s[i - 1]);
        if (c == '"' || c == '\'' || c == ')' || c == ']' || c == ' ') {
            --i;
            continue;
        }
        // UTF-8 » (0xC2 0xBB) or ” (0xE2 0x80 0x9D)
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
    // UTF-8 ellipsis … (0xE2 0x80 0xA6)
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
    // UTF-8 Cyrillic lowercase: U+0430..U+044F (0xD0 0xB0..0xBF, 0xD1 0x80..0x8F) and
    // U+0450..U+045F
    if (s.size() >= 2) {
        const unsigned char c2 = static_cast<unsigned char>(s[1]);
        if (c == 0xD0u && c2 >= 0xB0u && c2 <= 0xBFu) {
            return true;
        }
        if (c == 0xD1u && c2 >= 0x80u && c2 <= 0x9Fu) {
            return true;
        }
        // Latin-1 Supplement lowercase U+00E0..U+00FF (0xC3 0xA0..0xBF)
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
    std::vector<std::string> paragraphs;
    std::string lang;
    bool linked = false;
};

// Detects a leading footnote marker at the start of a Notes paragraph:
//   `[1] text`, `1. text`, `1) text`, `* text`, `** text`, `† text`.
bool split_leading_note_marker(const std::string& para, std::string& marker_out,
                               std::string& body_out) {
    marker_out.clear();
    body_out.clear();
    if (para.empty()) {
        return false;
    }
    // [digits]
    if (para[0] == '[') {
        std::size_t i = 1;
        while (i < para.size() && std::isdigit(static_cast<unsigned char>(para[i])) != 0) {
            ++i;
        }
        if (i > 1 && i < para.size() && para[i] == ']') {
            marker_out = para.substr(1, i - 1);
            body_out = trim(para.substr(i + 1));
            return !body_out.empty();
        }
    }
    // digits followed by '.' or ')' and whitespace
    if (std::isdigit(static_cast<unsigned char>(para[0])) != 0) {
        std::size_t i = 0;
        while (i < para.size() && std::isdigit(static_cast<unsigned char>(para[i])) != 0) {
            ++i;
        }
        if (i > 0 && i < para.size() && (para[i] == '.' || para[i] == ')')) {
            if (i + 1 < para.size() && std::isspace(static_cast<unsigned char>(para[i + 1])) != 0) {
                marker_out = para.substr(0, i);
                body_out = trim(para.substr(i + 1));
                return !body_out.empty();
            }
        }
    }
    // '*' or '**' or '***'
    if (para[0] == '*') {
        std::size_t i = 0;
        while (i < para.size() && i < 3 && para[i] == '*') {
            ++i;
        }
        if (i > 0 && i < para.size() && std::isspace(static_cast<unsigned char>(para[i])) != 0) {
            marker_out = para.substr(0, i);
            body_out = trim(para.substr(i));
            return !body_out.empty();
        }
    }
    // UTF-8 dagger † (0xE2 0x80 0xA0)
    if (para.size() >= 4 && static_cast<unsigned char>(para[0]) == 0xE2u &&
        static_cast<unsigned char>(para[1]) == 0x80u &&
        static_cast<unsigned char>(para[2]) == 0xA0u &&
        std::isspace(static_cast<unsigned char>(para[3])) != 0) {
        marker_out = "\xE2\x80\xA0";
        body_out = trim(para.substr(3));
        return !body_out.empty();
    }
    return false;
}

struct BodyBlock {
    enum class Kind { paragraph, image };
    Kind kind = Kind::paragraph;
    std::string page_id;
    std::string text;      // plain text for paragraph
    std::string lang;      // optional secondary xml:lang
    std::string image_id;  // binary id for image
    // Linked note anchors resolved inside `text`: (byte_start, byte_len, note_id, display_text)
    struct NoteLink {
        std::size_t pos = 0;
        std::size_t len = 0;
        std::string note_id;
        std::string display;
    };
    std::vector<NoteLink> links;
};

struct BodySection {
    std::vector<std::string> title_lines;
    std::string title_lang;
    std::vector<BodyBlock> blocks;
};

// Finds all exact unambiguous occurrences of a marker token on a page's body paragraphs:
// - Numeric markers match `[N]` (bracketed) cleanly.
// - Symbol markers (`*`, `**`, `†`) match when preceded by word/punctuation and not part of a
// longer
//   asterisk run.
struct MarkerMatch {
    std::size_t section_idx = 0;
    std::size_t block_idx = 0;
    std::size_t pos = 0;
    std::size_t len = 0;
    std::string display;
};

std::vector<MarkerMatch> find_page_marker_matches(const std::vector<BodySection>& sections,
                                                  const std::string& page_id,
                                                  const std::string& marker) {
    std::vector<MarkerMatch> matches;
    const bool numeric =
        !marker.empty() && std::all_of(marker.begin(), marker.end(),
                                       [](unsigned char c) { return std::isdigit(c) != 0; });
    const std::string needle = numeric ? ("[" + marker + "]") : marker;
    if (needle.empty()) {
        return matches;
    }

    for (std::size_t si = 0; si < sections.size(); ++si) {
        for (std::size_t bi = 0; bi < sections[si].blocks.size(); ++bi) {
            const auto& blk = sections[si].blocks[bi];
            if (blk.kind != BodyBlock::Kind::paragraph || blk.page_id != page_id) {
                continue;
            }
            std::size_t search = 0;
            while ((search = blk.text.find(needle, search)) != std::string::npos) {
                bool valid = true;
                if (!numeric && needle[0] == '*') {
                    // Reject partial matches inside longer asterisk runs (e.g. `*` inside `**`).
                    if (search > 0 && blk.text[search - 1] == '*') {
                        valid = false;
                    }
                    if (search + needle.size() < blk.text.size() &&
                        blk.text[search + needle.size()] == '*') {
                        valid = false;
                    }
                }
                if (valid) {
                    // Skip if overlapping an already-attached link on this block.
                    for (const auto& existing : blk.links) {
                        if (search < existing.pos + existing.len &&
                            search + needle.size() > existing.pos) {
                            valid = false;
                            break;
                        }
                    }
                }
                if (valid) {
                    matches.push_back(MarkerMatch{si, bi, search, needle.size(), needle});
                }
                search += needle.size();
            }
        }
    }
    return matches;
}

std::string render_paragraph_xml(const BodyBlock& blk, const std::string& book_lang) {
    std::string open = "<p";
    if (!blk.lang.empty() && blk.lang != book_lang) {
        open += " xml:lang=\"" + xml::escape_attribute(blk.lang) + "\"";
    }
    open += ">";

    if (blk.links.empty()) {
        return open + xml::escape_text(blk.text) + "</p>";
    }

    auto sorted_links = blk.links;
    std::sort(
        sorted_links.begin(), sorted_links.end(),
        [](const BodyBlock::NoteLink& a, const BodyBlock::NoteLink& b) { return a.pos < b.pos; });

    std::string inner;
    std::size_t cursor = 0;
    for (const auto& lk : sorted_links) {
        if (lk.pos < cursor || lk.pos + lk.len > blk.text.size()) {
            continue;
        }
        if (lk.pos > cursor) {
            inner += xml::escape_text(std::string_view(blk.text).substr(cursor, lk.pos - cursor));
        }
        inner += "<a l:href=\"#" + xml::escape_attribute(lk.note_id) + "\" type=\"note\">" +
                 xml::escape_text(lk.display) + "</a>";
        cursor = lk.pos + lk.len;
    }
    if (cursor < blk.text.size()) {
        inner += xml::escape_text(std::string_view(blk.text).substr(cursor));
    }
    return open + inner + "</p>";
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

    // 2. Parse edited <description> (if present) into a valid model::Description so required
    //    FB2 2.1 fields and <coverpage> are emitted cleanly and schema-validly.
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
            // FB2 2.1 XSD requires each <author> to carry either (first-name, last-name) or
            // <nickname>. Ensure first-name & last-name exist when nickname is absent.
            for (auto& a : authors) {
                if (!a.nickname.has_value() || trim(*a.nickname).empty()) {
                    if (!a.firstName.has_value()) {
                        a.firstName = "";
                    }
                    if (!a.lastName.has_value()) {
                        a.lastName = "";
                    }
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

    // Cover image -> <title-info><coverpage>
    desc.titleInfo.coverpage.clear();
    if (input.cover_image.has_value() && !input.cover_image->id.empty()) {
        model::ImageRef ci;
        ci.href = "#" + input.cover_image->id;
        desc.titleInfo.coverpage.push_back(std::move(ci));
        result.binaries.push_back(*input.cover_image);
        result.summary.cover_included = true;
    }

    // 3. Walk pages & areas in reading order to build continuous body sections and notes.
    std::vector<BodySection> sections;
    std::vector<ParsedNoteEntry> notes;
    std::set<std::string> added_binary_ids;
    if (input.cover_image.has_value()) {
        added_binary_ids.insert(input.cover_image->id);
    }

    auto ensure_section = [&]() -> BodySection& {
        if (sections.empty()) {
            sections.emplace_back();
        }
        return sections.back();
    };

    // Track last body paragraph across pages (unbroken by Notes or Ignored areas) for cross-page
    // de-hyphenation and split-paragraph merging.
    bool last_block_was_body_para = false;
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
        // Full-page cover emits ONLY into <coverpage> and never into <body> (FR-027).
        if (!full_cover_page_id.empty() && page.id == full_cover_page_id) {
            continue;
        }

        // Order non-ignored areas by ascending reading order `order`.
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
            // Cover Image area goes strictly into <coverpage>, not duplicated into <body>.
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
                    ensure_section().blocks.push_back(std::move(blk));
                    if (added_binary_ids.insert(it->second.id).second) {
                        result.binaries.push_back(it->second);
                    }
                    result.summary.images_cropped += 1;
                    last_block_was_body_para = false;
                }
                continue;
            }

            if (!area->recognition.has_value()) {
                continue;
            }
            const auto paras = split_non_empty_paragraphs(area->recognition->text);
            if (paras.empty()) {
                continue;
            }
            const std::string area_lang = sanitize_lang_code(area->recognition->detected_lang);

            if (area->type == "notes") {
                // Split multi-note blocks by leading markers (`1.`, `[1]`, `1)`, `*`, `**`, `†`).
                std::vector<ParsedNoteEntry> local_notes;
                for (const std::string& p : paras) {
                    std::string marker;
                    std::string body;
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
                // Notes NEVER break cross-page body paragraph continuation!
                continue;
            }

            // Text area with explicit `sectionTitle: true` starts a new <section><title>.
            if (area->type == "text" && area->section_title) {
                BodySection sec;
                sec.title_lines = paras;
                sec.title_lang = area_lang;
                sections.push_back(std::move(sec));
                last_block_was_body_para = false;
                continue;
            }

            // Regular flowing Text area paragraphs.
            for (std::size_t pi = 0; pi < paras.size(); ++pi) {
                const std::string& p = paras[pi];
                bool merged_into_prev = false;
                if (pi == 0 && last_block_was_body_para && !sections.empty() &&
                    !sections.back().blocks.empty() &&
                    sections.back().blocks.back().kind == BodyBlock::Kind::paragraph &&
                    last_para_page_id != page.id &&
                    (last_para_lang.empty() || area_lang.empty() || last_para_lang == area_lang)) {
                    std::string& prev_text = sections.back().blocks.back().text;
                    std::size_t strip_bytes = 0;
                    if (input.rejoin_hyphens &&
                        ends_with_hyphen_for_rejoin(prev_text, strip_bytes) &&
                        starts_with_lowercase_continuation(p)) {
                        prev_text.erase(prev_text.size() - strip_bytes);
                        prev_text += p;
                        merged_into_prev = true;
                    } else if (input.merge_paragraphs &&
                               !ends_with_terminal_punctuation(prev_text) &&
                               starts_with_lowercase_continuation(p)) {
                        prev_text.push_back(' ');
                        prev_text += p;
                        merged_into_prev = true;
                    }
                }
                if (!merged_into_prev) {
                    BodyBlock blk;
                    blk.kind = BodyBlock::Kind::paragraph;
                    blk.page_id = page.id;
                    blk.text = p;
                    blk.lang = area_lang;
                    ensure_section().blocks.push_back(std::move(blk));
                }
                last_block_was_body_para = true;
                last_para_page_id = page.id;
                last_para_lang = area_lang;
            }
        }
    }

    // 4. Link same-page notes unambiguously where exactly one body occurrence of the marker exists.
    for (auto& note : notes) {
        if (note.marker.empty()) {
            continue;
        }
        const auto matches = find_page_marker_matches(sections, note.page_id, note.marker);
        if (matches.size() == 1) {
            const auto& m = matches.front();
            sections[m.section_idx].blocks[m.block_idx].links.push_back(
                BodyBlock::NoteLink{m.pos, m.len, note.id, m.display});
            note.linked = true;
            result.summary.notes_linked += 1;
        }
    }
    result.summary.notes_count = static_cast<int>(notes.size());

    // 5. Serialize <description> cleanly through fb2::write_document on a shell Document so every
    //    FB2 2.1 <description> ordering & escaping rule is guaranteed identical to the editor.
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

    // 6. Emit final UTF-8 FB2 2.1 XML body + notes body (without <binary> base64 inlined here;
    //    caller loads binaries into BinaryStore directly or re-serializes via fb2::write_document).
    std::string xml;
    xml.reserve(4096 + sections.size() * 1024);
    xml += "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n";
    xml +=
        "<FictionBook xmlns=\"http://www.gribuser.ru/xml/fictionbook/2.0\" "
        "xmlns:l=\"http://www.w3.org/1999/xlink\">\n";
    xml += desc_fragment;
    xml += "\n<body>\n";

    if (sections.empty()) {
        xml += "\t<section>\n\t\t<p/>\n\t</section>\n";
    } else {
        for (const auto& sec : sections) {
            xml += "\t<section>\n";
            if (!sec.title_lines.empty()) {
                xml += "\t\t<title>\n";
                for (const auto& tl : sec.title_lines) {
                    xml += "\t\t\t<p";
                    if (!sec.title_lang.empty() && sec.title_lang != book_lang) {
                        xml += " xml:lang=\"" + xml::escape_attribute(sec.title_lang) + "\"";
                    }
                    xml += ">" + xml::escape_text(tl) + "</p>\n";
                }
                xml += "\t\t</title>\n";
            }
            if (sec.blocks.empty()) {
                // FB2 2.1 requires a section with a title to contain at least one body element or
                // leave valid empty paragraph.
                xml += "\t\t<p/>\n";
            } else {
                for (const auto& blk : sec.blocks) {
                    if (blk.kind == BodyBlock::Kind::image) {
                        xml += "\t\t<image l:href=\"#" + xml::escape_attribute(blk.image_id) +
                               "\"/>\n";
                    } else {
                        xml += "\t\t" + render_paragraph_xml(blk, book_lang) + "\n";
                    }
                }
            }
            xml += "\t</section>\n";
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
                xml += "\t\t<p";
                if (!note.lang.empty() && note.lang != book_lang) {
                    xml += " xml:lang=\"" + xml::escape_attribute(note.lang) + "\"";
                }
                xml += ">" + xml::escape_text(np) + "</p>\n";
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
