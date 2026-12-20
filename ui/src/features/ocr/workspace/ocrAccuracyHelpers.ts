/**
 * Pure helpers for Manual OCR Word Lists and Post-OCR Substitution Rules
 * (feature 027, T044 & T045; FR-022, FR-023; data-model.md §4).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`). Mirrors
 * `core/src/ocr_project/ocr_accuracy_engine.cpp` override precedence so the UI preview,
 * "Overridden by project" indicators, and Copy-to-Global merge stay consistent with core.
 */

import type { OcrProjectAccuracyConfig, OcrSubstitutionRule, OcrWordEntry } from '@/rpc/types';

export function normalizeLanguageScope(language: string | undefined | null): string {
  const trimmed = (language ?? '').trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : 'all';
}

export function normalizeProjectAccuracy(
  accuracy: OcrProjectAccuracyConfig | undefined | null,
): OcrProjectAccuracyConfig {
  return {
    includeGlobalWords: accuracy?.includeGlobalWords ?? true,
    applyGlobalRules: accuracy?.applyGlobalRules ?? true,
    suppressedGlobalRuleIds: [...(accuracy?.suppressedGlobalRuleIds ?? [])],
    words: [...(accuracy?.words ?? [])],
    rules: (accuracy?.rules ?? []).map((rule) => ({
      id: rule.id,
      find: rule.find,
      replace: rule.replace,
      matchCase: Boolean(rule.matchCase),
      regex: Boolean(rule.regex),
      enabled: Boolean(rule.enabled),
    })),
  };
}

export function projectAccuracyEquals(
  a: OcrProjectAccuracyConfig,
  b: OcrProjectAccuracyConfig,
): boolean {
  if (
    a.includeGlobalWords !== b.includeGlobalWords ||
    a.applyGlobalRules !== b.applyGlobalRules ||
    a.words.length !== b.words.length ||
    a.suppressedGlobalRuleIds.length !== b.suppressedGlobalRuleIds.length ||
    a.rules.length !== b.rules.length
  ) {
    return false;
  }
  for (let i = 0; i < a.words.length; i += 1) {
    if (a.words[i] !== b.words[i]) return false;
  }
  for (let i = 0; i < a.suppressedGlobalRuleIds.length; i += 1) {
    if (a.suppressedGlobalRuleIds[i] !== b.suppressedGlobalRuleIds[i]) return false;
  }
  for (let i = 0; i < a.rules.length; i += 1) {
    const ra = a.rules[i]!;
    const rb = b.rules[i]!;
    if (
      ra.id !== rb.id ||
      ra.find !== rb.find ||
      ra.replace !== rb.replace ||
      ra.matchCase !== rb.matchCase ||
      ra.regex !== rb.regex ||
      ra.enabled !== rb.enabled
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Identity key matching `resolve_effective_accuracy` in `core/src/ocr_project/ocr_accuracy_engine.cpp`:
 * two rules conflict when `(find, matchCase, regex)` are identical.
 */
export function substitutionRuleOverrideKey(
  rule: Pick<OcrSubstitutionRule, 'find' | 'matchCase' | 'regex'>,
): string {
  return `${rule.matchCase ? '1' : '0'}:${rule.regex ? '1' : '0'}:${rule.find}`;
}

/** Returns true when an enabled Project rule overrides `globalRule`. */
export function isGlobalRuleOverriddenByProject(
  globalRule: Pick<OcrSubstitutionRule, 'find' | 'matchCase' | 'regex'>,
  projectRules: readonly OcrSubstitutionRule[],
): boolean {
  if (!globalRule.find) return false;
  const key = substitutionRuleOverrideKey(globalRule);
  return projectRules.some(
    (rule) => rule.enabled && rule.find.length > 0 && substitutionRuleOverrideKey(rule) === key,
  );
}

/**
 * Builds the effective ordered substitution rule list passed to `ocrAccuracy.testRules`
 * (Project rules first, then non-overridden non-suppressed active Global rules in `'project'` mode;
 * or Global rules in `'global'` mode).
 */
export function buildEffectivePreviewRules(
  mode: 'project' | 'global',
  projectConfig: Pick<
    OcrProjectAccuracyConfig,
    'applyGlobalRules' | 'suppressedGlobalRuleIds' | 'rules'
  >,
  globalRules: readonly OcrSubstitutionRule[],
): OcrSubstitutionRule[] {
  if (mode === 'global') {
    return globalRules.map((rule) => ({
      ...rule,
      language: normalizeLanguageScope(rule.language),
    }));
  }

  const effective: OcrSubstitutionRule[] = [];
  const overriddenKeys = new Set<string>();

  for (const rule of projectConfig.rules) {
    if (!rule.enabled) continue;
    if (rule.find.length > 0) {
      overriddenKeys.add(substitutionRuleOverrideKey(rule));
    }
    effective.push({
      ...rule,
      language: 'all',
    });
  }

  if (projectConfig.applyGlobalRules) {
    const suppressed = new Set(projectConfig.suppressedGlobalRuleIds);
    for (const rule of globalRules) {
      if (!rule.enabled || rule.find.length === 0) continue;
      if (rule.id && suppressed.has(rule.id)) continue;
      if (overriddenKeys.has(substitutionRuleOverrideKey(rule))) continue;
      effective.push({
        ...rule,
        language: normalizeLanguageScope(rule.language),
      });
    }
  }

  return effective;
}

/** Parses a newline-separated word list into unique non-empty trimmed words preserving order. */
export function parseWordListText(text: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    words.push(trimmed);
  }
  return words;
}

/** Appends a trimmed word to `existing` if non-empty and not already present; returns `null` if unchanged. */
export function appendUniqueProjectWord(
  existing: readonly string[],
  rawWord: string,
): string[] | null {
  const trimmed = rawWord.trim();
  if (!trimmed) return null;
  if (existing.some((w) => w.trim() === trimmed)) return null;
  return [...existing, trimmed];
}

/** Merges trimmed project words into Global word entries deduplicated by `(word, language)`. */
export function mergeProjectWordsIntoGlobal(
  globalWords: readonly OcrWordEntry[],
  projectWords: readonly string[],
  language = 'all',
): { words: OcrWordEntry[]; addedCount: number } {
  const scope = normalizeLanguageScope(language);
  const existingKeys = new Set<string>();
  const merged: OcrWordEntry[] = [];
  for (const entry of globalWords) {
    const word = entry.word.trim();
    if (!word) continue;
    const entryScope = normalizeLanguageScope(entry.language);
    const key = `${entryScope}\u0000${word}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    merged.push({ word, language: entryScope });
  }

  let addedCount = 0;
  for (const raw of projectWords) {
    const word = raw.trim();
    if (!word) continue;
    const key = `${scope}\u0000${word}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    merged.push({ word, language: scope });
    addedCount += 1;
  }

  return { words: merged, addedCount };
}

/** Allocates a unique rule ID (`psr_N` for project, `gsr_N` for global). */
export function generateSubstitutionRuleId(
  prefix: 'psr' | 'gsr',
  existing: readonly Pick<OcrSubstitutionRule, 'id'>[],
): string {
  const used = new Set(existing.map((r) => r.id));
  let maxNum = 0;
  const re = new RegExp(`^${prefix}_(\\d+)$`);
  for (const rule of existing) {
    const m = re.exec(rule.id);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  let cursor = maxNum + 1;
  let candidate = `${prefix}_${cursor++}`;
  while (used.has(candidate)) {
    candidate = `${prefix}_${cursor++}`;
  }
  return candidate;
}

/**
 * Promotes a project substitution rule into the Global rules list, updating an existing Global rule
 * with matching `(find, matchCase, regex, language)` in place or appending a new rule otherwise.
 */
export function copyProjectRuleToGlobal(
  globalRules: readonly OcrSubstitutionRule[],
  rule: OcrSubstitutionRule,
  language = 'all',
): { rules: OcrSubstitutionRule[]; action: 'added' | 'updated' } {
  const scope = normalizeLanguageScope(language);
  const key = substitutionRuleOverrideKey(rule);
  const idx = globalRules.findIndex(
    (g) => substitutionRuleOverrideKey(g) === key && normalizeLanguageScope(g.language) === scope,
  );
  if (idx >= 0) {
    const next = globalRules.map((g, i) =>
      i === idx
        ? {
            ...g,
            replace: rule.replace,
            enabled: rule.enabled,
            language: scope,
          }
        : g,
    );
    return { rules: next, action: 'updated' };
  }

  const appended: OcrSubstitutionRule = {
    id: generateSubstitutionRuleId('gsr', globalRules),
    find: rule.find,
    replace: rule.replace,
    matchCase: rule.matchCase,
    regex: rule.regex,
    enabled: rule.enabled,
    language: scope,
  };
  return { rules: [...globalRules, appended], action: 'added' };
}

const WORD_CHAR_RE = /[\p{L}\p{N}\u2019'-]/u;
const EDGE_PUNCT_RE = /^['\u2019-]+|['\u2019-]+$/g;

/**
 * Resolves the word and rule `Find` text at the current textarea selection / caret (or right-clicked
 * misspelled token) for Verification Pane context-menu shortcuts (`FR-023`).
 */
export function extractVerificationWordTarget(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  token?: { from: number; to: number } | null,
): { word: string; findText: string } {
  if (selectionEnd > selectionStart) {
    const raw = text.slice(selectionStart, selectionEnd);
    const trimmed = raw.trim();
    return {
      word: trimmed.includes('\n') ? '' : trimmed,
      findText: raw,
    };
  }
  if (token && token.to > token.from && token.from >= 0 && token.to <= text.length) {
    const slice = text.slice(token.from, token.to).trim();
    return { word: slice, findText: slice };
  }
  const len = text.length;
  if (len === 0) return { word: '', findText: '' };
  let pos = Math.max(0, Math.min(len, selectionStart));
  if (pos === len || !WORD_CHAR_RE.test(text[pos]!)) {
    if (pos > 0 && WORD_CHAR_RE.test(text[pos - 1]!)) {
      pos -= 1;
    } else {
      return { word: '', findText: '' };
    }
  }
  let start = pos;
  let end = pos + 1;
  while (start > 0 && WORD_CHAR_RE.test(text[start - 1]!)) start -= 1;
  while (end < len && WORD_CHAR_RE.test(text[end]!)) end += 1;
  const extracted = text.slice(start, end).replace(EDGE_PUNCT_RE, '').trim();
  return { word: extracted, findText: extracted };
}
