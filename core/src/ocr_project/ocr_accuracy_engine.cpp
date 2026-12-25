// Feature 027 (T038; FR-022, FR-023; data-model.md §4):
// PCRE2-backed post-OCR substitution rule compiler, validator, bounded executor, and deterministic
// Global + Project word-list & substitution rule merger.
#include <mfbe/ocr_accuracy.hpp>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <memory>
#include <pcre2.h>
#include <set>
#include <string>
#include <string_view>
#include <tuple>
#include <vector>

namespace mfbe::ocr_project {
namespace {

constexpr std::uint32_t kPcre2MatchLimit = 50000;
constexpr std::uint32_t kPcre2DepthLimit = 250;
constexpr std::uint32_t kPcre2HeapLimitKib = 4096;
constexpr int kMaxReplacementsPerRule = 100000;

std::string lower_ascii(std::string_view s) {
    std::string out(s);
    std::transform(out.begin(), out.end(), out.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return out;
}

std::string trim_copy(std::string_view s) {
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

bool code_matches_scope(std::string_view code, std::string_view scope) {
    if (code == scope) {
        return true;
    }
    if (code.size() > scope.size() && code.rfind(scope, 0) == 0) {
        const char sep = code[scope.size()];
        return sep == '_' || sep == '-' || sep == '.';
    }
    return false;
}

bool spec_matches_scope(std::string_view spec, std::string_view scope) {
    std::size_t start = 0;
    while (start <= spec.size()) {
        const std::size_t plus = spec.find('+', start);
        const std::string_view part =
            plus == std::string_view::npos ? spec.substr(start) : spec.substr(start, plus - start);
        const std::string tok = lower_ascii(trim_copy(part));
        if (!tok.empty() && code_matches_scope(tok, scope)) {
            return true;
        }
        if (plus == std::string_view::npos) {
            break;
        }
        start = plus + 1;
    }
    return false;
}

bool language_matches_scope(std::string_view scope, std::string_view active_language,
                            std::string_view base_language) {
    const std::string sc = lower_ascii(trim_copy(scope));
    if (sc.empty() || sc == "all") {
        return true;
    }
    const std::string act = lower_ascii(trim_copy(active_language));
    const std::string base = lower_ascii(trim_copy(base_language));
    if (act.empty() && base.empty()) {
        return true;
    }
    if (!act.empty() && spec_matches_scope(act, sc)) {
        return true;
    }
    if (!base.empty() && spec_matches_scope(base, sc)) {
        return true;
    }
    return false;
}

std::string escape_literal_for_pcre2(std::string_view literal) {
    std::string out;
    out.reserve(literal.size() + 8);
    out += "\\Q";
    for (std::size_t i = 0; i < literal.size(); ++i) {
        if (literal[i] == '\\' && i + 1 < literal.size() && literal[i + 1] == 'E') {
            out += "\\E\\\\E\\Q";
            ++i;
        } else {
            out.push_back(literal[i]);
        }
    }
    out += "\\E";
    return out;
}

std::size_t utf8_next_codepoint(std::string_view s, std::size_t pos) {
    if (pos >= s.size()) {
        return s.size();
    }
    const unsigned char c = static_cast<unsigned char>(s[pos]);
    std::size_t step = 1;
    if ((c & 0xE0u) == 0xC0u) {
        step = 2;
    } else if ((c & 0xF0u) == 0xE0u) {
        step = 3;
    } else if ((c & 0xF8u) == 0xF0u) {
        step = 4;
    }
    return std::min(s.size(), pos + step);
}

std::string pcre2_error_text(int error_code) {
    PCRE2_UCHAR buf[256] = {};
    const int n = pcre2_get_error_message(error_code, buf, sizeof(buf));
    if (n <= 0) {
        return "regular expression error";
    }
    return std::string(reinterpret_cast<const char*>(buf), static_cast<std::size_t>(n));
}

using Pcre2CodePtr = std::unique_ptr<pcre2_code, decltype(&pcre2_code_free)>;
using Pcre2MatchDataPtr = std::unique_ptr<pcre2_match_data, decltype(&pcre2_match_data_free)>;
using Pcre2MatchCtxPtr = std::unique_ptr<pcre2_match_context, decltype(&pcre2_match_context_free)>;

Pcre2CodePtr compile_rule_pattern(const OcrSubstitutionRule& rule, std::string& error_out) {
    if (rule.find.empty()) {
        error_out = "find pattern must not be empty";
        return Pcre2CodePtr(nullptr, &pcre2_code_free);
    }
    const std::string pattern = rule.regex ? rule.find : escape_literal_for_pcre2(rule.find);
    std::uint32_t options = PCRE2_UTF | PCRE2_UCP;
    if (!rule.match_case) {
        options |= PCRE2_CASELESS;
    }
    int err_code = 0;
    PCRE2_SIZE err_offset = 0;
    pcre2_code* compiled = pcre2_compile(reinterpret_cast<PCRE2_SPTR>(pattern.data()),
                                         static_cast<PCRE2_SIZE>(pattern.size()), options,
                                         &err_code, &err_offset, nullptr);
    if (compiled == nullptr) {
        error_out = pcre2_error_text(err_code) + " (at byte " + std::to_string(err_offset) + ")";
        return Pcre2CodePtr(nullptr, &pcre2_code_free);
    }
    return Pcre2CodePtr(compiled, &pcre2_code_free);
}

void append_expanded_replacement(std::string& out, std::string_view replacement,
                                 std::string_view subject, const PCRE2_SIZE* ovector, int rc,
                                 bool is_regex) {
    if (!is_regex) {
        out.append(replacement.data(), replacement.size());
        return;
    }
    for (std::size_t i = 0; i < replacement.size(); ++i) {
        if (replacement[i] == '$' && i + 1 < replacement.size()) {
            const char next = replacement[i + 1];
            if (next == '$') {
                out.push_back('$');
                ++i;
                continue;
            }
            if (next == '&') {
                if (rc > 0 && ovector[0] != PCRE2_UNSET && ovector[1] != PCRE2_UNSET &&
                    ovector[1] >= ovector[0]) {
                    out.append(subject.data() + ovector[0], ovector[1] - ovector[0]);
                }
                ++i;
                continue;
            }
            if (next >= '0' && next <= '9') {
                const int group = next - '0';
                if (group < rc) {
                    const PCRE2_SIZE gs = ovector[static_cast<std::size_t>(group) * 2];
                    const PCRE2_SIZE ge = ovector[static_cast<std::size_t>(group) * 2 + 1];
                    if (gs != PCRE2_UNSET && ge != PCRE2_UNSET && ge >= gs) {
                        out.append(subject.data() + gs, ge - gs);
                    }
                }
                ++i;
                continue;
            }
        }
        out.push_back(replacement[i]);
    }
}

}  // namespace

bool validate_substitution_rule(const OcrSubstitutionRule& rule, std::string& error_out) {
    error_out.clear();
    if (rule.find.empty()) {
        error_out = "find pattern must not be empty";
        return false;
    }
    if (!rule.regex) {
        return true;
    }
    auto compiled = compile_rule_pattern(rule, error_out);
    return compiled != nullptr;
}

std::vector<OcrRuleValidationError> validate_substitution_rules(
    const std::vector<OcrSubstitutionRule>& rules) {
    std::vector<OcrRuleValidationError> errors;
    for (std::size_t i = 0; i < rules.size(); ++i) {
        std::string err;
        if (!validate_substitution_rule(rules[i], err)) {
            errors.push_back(OcrRuleValidationError{rules[i].id, static_cast<int>(i), err});
        }
    }
    return errors;
}

OcrEffectiveAccuracy resolve_effective_accuracy(const OcrGlobalAccuracyConfig& global_cfg,
                                                const OcrProjectAccuracyConfig& project_cfg,
                                                std::string_view active_language,
                                                std::string_view base_language) {
    OcrEffectiveAccuracy effective;

    // 1. Effective word list: project words first, then language-matching global words.
    std::set<std::string> seen_words;
    for (const auto& w : project_cfg.words) {
        const std::string trimmed = trim_copy(w);
        if (!trimmed.empty() && seen_words.insert(trimmed).second) {
            effective.words.push_back(trimmed);
        }
    }
    if (project_cfg.include_global_words) {
        for (const auto& entry : global_cfg.words) {
            if (!language_matches_scope(entry.language, active_language, base_language)) {
                continue;
            }
            const std::string trimmed = trim_copy(entry.word);
            if (!trimmed.empty() && seen_words.insert(trimmed).second) {
                effective.words.push_back(trimmed);
            }
        }
    }

    // 2. Effective substitution rules: Project rules run first; Project overrides Global on
    // identical (find, matchCase, regex); suppressed global rule IDs are skipped.
    using OverrideKey = std::tuple<std::string, bool, bool>;
    std::set<OverrideKey> project_overrides;
    for (const auto& rule : project_cfg.rules) {
        if (!rule.enabled || rule.find.empty()) {
            continue;
        }
        project_overrides.emplace(rule.find, rule.match_case, rule.regex);
        OcrSubstitutionRule copy = rule;
        copy.language = "all";
        effective.rules.push_back(std::move(copy));
    }

    if (project_cfg.apply_global_rules) {
        std::set<std::string> suppressed(project_cfg.suppressed_global_rule_ids.begin(),
                                         project_cfg.suppressed_global_rule_ids.end());
        for (const auto& rule : global_cfg.rules) {
            if (!rule.enabled || rule.find.empty()) {
                continue;
            }
            if (!rule.id.empty() && suppressed.count(rule.id) > 0) {
                continue;
            }
            if (!language_matches_scope(rule.language, active_language, base_language)) {
                continue;
            }
            if (project_overrides.count(OverrideKey{rule.find, rule.match_case, rule.regex}) > 0) {
                continue;
            }
            effective.rules.push_back(rule);
        }
    }

    return effective;
}

OcrSubstitutionResult apply_substitution_rules(std::string_view input,
                                               const std::vector<OcrSubstitutionRule>& rules,
                                               std::string_view filter_language,
                                               std::string_view filter_base_language) {
    OcrSubstitutionResult result;
    result.text.assign(input.data(), input.size());
    if (rules.empty()) {
        return result;
    }

    Pcre2MatchCtxPtr mctx(pcre2_match_context_create(nullptr), &pcre2_match_context_free);
    if (mctx) {
        pcre2_set_match_limit(mctx.get(), kPcre2MatchLimit);
        pcre2_set_depth_limit(mctx.get(), kPcre2DepthLimit);
        pcre2_set_heap_limit(mctx.get(), kPcre2HeapLimitKib);
    }

    for (std::size_t idx = 0; idx < rules.size(); ++idx) {
        const auto& rule = rules[idx];
        if (!rule.enabled) {
            continue;
        }
        if (!filter_language.empty() || !filter_base_language.empty()) {
            if (!language_matches_scope(rule.language, filter_language, filter_base_language)) {
                continue;
            }
        }
        std::string compile_err;
        auto code = compile_rule_pattern(rule, compile_err);
        if (!code) {
            result.rule_errors.push_back(
                OcrRuleValidationError{rule.id, static_cast<int>(idx), compile_err});
            continue;
        }
        Pcre2MatchDataPtr match_data(pcre2_match_data_create_from_pattern(code.get(), nullptr),
                                     &pcre2_match_data_free);
        if (!match_data) {
            continue;
        }

        std::string next_text;
        next_text.reserve(result.text.size());
        std::size_t pos = 0;
        int rule_matches = 0;
        bool limit_exceeded = false;

        while (pos <= result.text.size() && rule_matches < kMaxReplacementsPerRule) {
            const int rc =
                pcre2_match(code.get(), reinterpret_cast<PCRE2_SPTR>(result.text.data()),
                            static_cast<PCRE2_SIZE>(result.text.size()),
                            static_cast<PCRE2_SIZE>(pos), 0, match_data.get(), mctx.get());
            if (rc == PCRE2_ERROR_NOMATCH) {
                break;
            }
            if (rc < 0) {
                if (rc == PCRE2_ERROR_MATCHLIMIT || rc == PCRE2_ERROR_DEPTHLIMIT ||
                    rc == PCRE2_ERROR_HEAPLIMIT) {
                    result.rule_errors.push_back(
                        OcrRuleValidationError{rule.id, static_cast<int>(idx),
                                               "Regular expression execution limit exceeded (" +
                                                   pcre2_error_text(rc) + ")"});
                    limit_exceeded = true;
                } else {
                    result.rule_errors.push_back(OcrRuleValidationError{
                        rule.id, static_cast<int>(idx), pcre2_error_text(rc)});
                    limit_exceeded = true;
                }
                break;
            }

            const PCRE2_SIZE* ovector = pcre2_get_ovector_pointer(match_data.get());
            const std::size_t match_start = static_cast<std::size_t>(ovector[0]);
            const std::size_t match_end = static_cast<std::size_t>(ovector[1]);
            if (match_start > pos) {
                next_text.append(result.text.data() + pos, match_start - pos);
            }
            append_expanded_replacement(next_text, rule.replace, result.text, ovector, rc,
                                        rule.regex);
            ++rule_matches;

            if (match_end == match_start) {
                if (match_start >= result.text.size()) {
                    pos = result.text.size() + 1;
                    break;
                }
                const std::size_t next_cp = utf8_next_codepoint(result.text, match_start);
                next_text.append(result.text.data() + match_start, next_cp - match_start);
                pos = next_cp;
            } else {
                pos = match_end;
            }
        }

        if (!limit_exceeded && rule_matches > 0) {
            if (pos < result.text.size()) {
                next_text.append(result.text.data() + pos, result.text.size() - pos);
            }
            result.text = std::move(next_text);
            result.applied_count += rule_matches;
        }
    }

    return result;
}

}  // namespace mfbe::ocr_project
