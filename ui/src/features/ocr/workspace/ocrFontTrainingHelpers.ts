/**
 * Pure domain helpers for Manual OCR project trained fonts and font-training datasets
 * (feature 027, US1 & US2; FR-004, FR-009, FR-012, FR-013).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`).
 */

import type { TFunction } from 'i18next';

import type {
  KnownLanguagePack,
  OcrLanguagePack,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrProjectTrainedFont,
  OcrTrainingSampleLine,
} from '@/rpc/types';

export const PROJECT_FONT_LANG_PREFIX = 'project:';
export const MULTI_LANGUAGE_PICKER_VALUE = '__multi__';
export const MAX_MULTI_LANGUAGE_TOKENS = 4;
export const MIN_TRAINING_CONFIRMED_LINES = 10;
export const MIN_AREA_TRAINING_CONFIRMED_LINES = 1;
export const RECOMMENDED_TRAINING_CONFIRMED_LINES = 30;
export const MAX_PROJECT_FONT_NAME_LENGTH = 64;
export const MAX_PACK_CODE_LENGTH = 32;

const PACK_CODE_RE = /^[A-Za-z0-9_.-]{2,32}$/;

const CYRILLIC_TRANSLIT: Readonly<Record<string, string>> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  ґ: 'g',
  д: 'd',
  е: 'e',
  є: 'ye',
  ё: 'yo',
  ж: 'zh',
  з: 'z',
  и: 'i',
  і: 'i',
  ї: 'yi',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
};

export function projectFontLanguageCode(fontId: string): string {
  return `${PROJECT_FONT_LANG_PREFIX}${fontId}`;
}

export function parseProjectFontId(language: string | undefined | null): string | null {
  if (!language || !language.startsWith(PROJECT_FONT_LANG_PREFIX)) return null;
  if (language.includes('+')) return null;
  const id = language.slice(PROJECT_FONT_LANG_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

/** Splits a single or `+`-separated multi-language spec into deduplicated tokens (capped at 4). */
export function parseLanguageTokens(language: string | undefined | null): string[] {
  if (!language) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of language.split('+')) {
    const tok = part.trim();
    if (!tok || tok === 'auto' || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
    if (out.length >= MAX_MULTI_LANGUAGE_TOKENS) break;
  }
  return out;
}

/** Joins deduplicated language/project-font tokens into a canonical `+`-separated spec. */
export function formatLanguageSpec(tokens: readonly string[], emptyFallback = 'auto'): string {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of tokens) {
    const tok = raw.trim();
    if (!tok || tok === 'auto' || seen.has(tok)) continue;
    seen.add(tok);
    normalized.push(tok);
    if (normalized.length >= MAX_MULTI_LANGUAGE_TOKENS) break;
  }
  return normalized.length > 0 ? normalized.join('+') : emptyFallback;
}

export function isMultiLanguageSpec(language: string | undefined | null): boolean {
  return parseLanguageTokens(language).length > 1;
}

/**
 * Resolves the effective project default language spec inherited by `Auto` areas:
 * explicit `project.defaultLanguage` takes precedence over legacy `project.defaultTrainedFontId`.
 */
export function resolveProjectDefaultLanguageSpec(
  project: OcrProjectDocument | null | undefined,
): string {
  const explicit = formatLanguageSpec(parseLanguageTokens(project?.defaultLanguage), '');
  if (explicit) return explicit;
  const defaultFonts = getDefaultProjectTrainedFonts(project);
  if (defaultFonts.length > 0) {
    return formatLanguageSpec(
      defaultFonts.map((f) => projectFontLanguageCode(f.id)),
      '',
    );
  }
  return '';
}

/** Replaces every occurrence of `project:<fontId>` inside a single or multi-language spec. */
export function replaceProjectFontTokenInSpec(
  spec: string | undefined | null,
  fontId: string,
  replacement: string | null,
  emptyFallback: string,
): string {
  const targetRef = projectFontLanguageCode(fontId);
  const tokens = parseLanguageTokens(spec);
  if (tokens.length === 0) return emptyFallback;
  const next: string[] = [];
  for (const tok of tokens) {
    if (tok === targetRef) {
      if (replacement) next.push(replacement);
    } else {
      next.push(tok);
    }
  }
  return formatLanguageSpec(next, emptyFallback);
}

/**
 * Combines `addedToken` (e.g. `project:pf_en1` or `eng`) with an existing area/project language
 * spec (e.g. `rus` or `project:pf_ru1`), replacing an existing base-language token if `addedToken`
 * is a trained font built from that base language.
 */
export function combineLanguageTokens(
  existingSpec: string | undefined | null,
  addedToken: string,
  project: OcrProjectDocument | null | undefined,
): string {
  const existing = parseLanguageTokens(existingSpec);
  const added = addedToken.trim();
  if (!added || added === 'auto') {
    return formatLanguageSpec(existing, 'auto');
  }
  const addedFontId = parseProjectFontId(added);
  const addedFontBase = addedFontId
    ? (findProjectTrainedFont(project, addedFontId)?.baseLanguage?.trim() ?? '')
    : '';
  const next: string[] = [];
  let replaced = false;
  for (const tok of existing) {
    if (tok === added) {
      if (!replaced) {
        next.push(tok);
        replaced = true;
      }
      continue;
    }
    const tokFontId = parseProjectFontId(tok);
    const tokFontBase = tokFontId
      ? (findProjectTrainedFont(project, tokFontId)?.baseLanguage?.trim() ?? '')
      : '';
    const sameBaseAsAdded =
      Boolean(addedFontBase) && (tok === addedFontBase || tokFontBase === addedFontBase);
    if (sameBaseAsAdded) {
      if (!replaced) {
        next.push(added);
        replaced = true;
      }
    } else {
      next.push(tok);
    }
  }
  if (!replaced) {
    if (next.length >= MAX_MULTI_LANGUAGE_TOKENS) {
      next[MAX_MULTI_LANGUAGE_TOKENS - 1] = added;
    } else {
      next.push(added);
    }
  }
  return formatLanguageSpec(next, added);
}

/**
 * Returns `true` when `fontId` is active as a project default font — via `defaultLanguage` when an
 * explicit project language override is set, or via `defaultTrainedFontIds` / `defaultTrainedFontId`
 * when standard `Auto` mode is active.
 */
export function isProjectFontInDefault(
  project: OcrProjectDocument | null | undefined,
  fontId: string,
): boolean {
  const font = findProjectTrainedFont(project, fontId);
  if (!font || !font.hasModel) return false;
  const explicit = formatLanguageSpec(parseLanguageTokens(project?.defaultLanguage), '');
  if (explicit) {
    return parseLanguageTokens(explicit).includes(projectFontLanguageCode(fontId));
  }
  return getDefaultProjectTrainedFonts(project).some((f) => f.id === fontId);
}

export type TrainingLineScript = 'latin' | 'cyrillic' | 'greek' | 'hebrew' | 'arabic';

const SCRIPT_PREFERRED_PACK: Readonly<Record<TrainingLineScript, string>> = {
  latin: 'eng',
  cyrillic: 'rus',
  greek: 'ell',
  hebrew: 'heb',
  arabic: 'ara',
};

const FALLBACK_SCRIPT_BY_PACK: Readonly<Record<string, TrainingLineScript>> = {
  eng: 'latin',
  deu: 'latin',
  fra: 'latin',
  spa: 'latin',
  ita: 'latin',
  por: 'latin',
  pol: 'latin',
  nld: 'latin',
  ces: 'latin',
  slk: 'latin',
  ron: 'latin',
  hun: 'latin',
  tur: 'latin',
  fin: 'latin',
  swe: 'latin',
  nor: 'latin',
  dan: 'latin',
  isl: 'latin',
  lav: 'latin',
  lit: 'latin',
  est: 'latin',
  hrv: 'latin',
  slv: 'latin',
  vie: 'latin',
  lat: 'latin',
  rus: 'cyrillic',
  ukr: 'cyrillic',
  bel: 'cyrillic',
  bul: 'cyrillic',
  srp: 'cyrillic',
  mkd: 'cyrillic',
  kaz: 'cyrillic',
  ell: 'greek',
  grc: 'greek',
  heb: 'hebrew',
  ara: 'arabic',
  fas: 'arabic',
  urd: 'arabic',
};

/** Detects alphabetic scripts present in a single training line (ignoring digits/punctuation). */
export function detectLineScripts(text: string): {
  scripts: TrainingLineScript[];
  charsByScript: Partial<Record<TrainingLineScript, string[]>>;
} {
  const charsByScript: Partial<Record<TrainingLineScript, string[]>> = {};
  const seenByScript = new Map<TrainingLineScript, Set<string>>();
  const scripts: TrainingLineScript[] = [];
  const pushChar = (script: TrainingLineScript, ch: string) => {
    let seen = seenByScript.get(script);
    if (!seen) {
      seen = new Set<string>();
      seenByScript.set(script, seen);
      scripts.push(script);
      charsByScript[script] = [];
    }
    if (!seen.has(ch)) {
      seen.add(ch);
      charsByScript[script]!.push(ch);
    }
  };
  for (const ch of text) {
    // Exclude multiplication (`\u00D7`) and division (`\u00F7`) signs inside Latin-1 Supplement
    // so numeric expressions in Cyrillic/Greek lines (e.g., "10 × 20 см") are not flagged mixed.
    if (/[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/.test(ch)) {
      pushChar('latin', ch);
    } else if (/[\u0400-\u04FF]/.test(ch)) pushChar('cyrillic', ch);
    else if (/[\u0370-\u03FF\u1F00-\u1FFF]/.test(ch)) pushChar('greek', ch);
    else if (/[\u0590-\u05FF]/.test(ch)) pushChar('hebrew', ch);
    else if (/[\u0600-\u06FF]/.test(ch)) pushChar('arabic', ch);
  }
  return { scripts, charsByScript };
}

/** Resolves the primary script of an OCR language pack code using catalog metadata + fallback map. */
export function packScriptForCode(
  code: string | null | undefined,
  installedPacks: readonly OcrLanguagePack[],
  knownPacks: readonly KnownLanguagePack[],
): TrainingLineScript | null {
  const raw = code?.trim().toLowerCase() ?? '';
  if (!raw) return null;
  const normalizeScript = (s: string | undefined): TrainingLineScript | null => {
    if (s === 'latin' || s === 'cyrillic' || s === 'greek' || s === 'hebrew' || s === 'arabic') {
      return s;
    }
    return null;
  };
  const installed = installedPacks.find((p) => p.code.toLowerCase() === raw);
  const fromInstalled = normalizeScript(installed?.script);
  if (fromInstalled) return fromInstalled;
  const known = knownPacks.find((p) => p.code.toLowerCase() === raw);
  const fromKnown = normalizeScript(known?.script);
  if (fromKnown) return fromKnown;
  const stem = raw.split(/[_.-]/)[0] ?? raw;
  if (stem !== raw) {
    const installedStem = installedPacks.find((p) => p.code.toLowerCase() === stem);
    const fromInstalledStem = normalizeScript(installedStem?.script);
    if (fromInstalledStem) return fromInstalledStem;
    const knownStem = knownPacks.find((p) => p.code.toLowerCase() === stem);
    const fromKnownStem = normalizeScript(knownStem?.script);
    if (fromKnownStem) return fromKnownStem;
  }
  return FALLBACK_SCRIPT_BY_PACK[raw] ?? FALLBACK_SCRIPT_BY_PACK[stem] ?? null;
}

/** Picks the best pack code for `script`, excluding `excludeCodes` and preferring enabled packs. */
export function suggestLanguageForScript(
  script: TrainingLineScript,
  excludeCodes: readonly string[],
  installedPacks: readonly OcrLanguagePack[],
  knownPacks: readonly KnownLanguagePack[],
  enabledLanguages?: readonly string[],
): string | null {
  const excluded = new Set(excludeCodes.map((c) => c.trim().toLowerCase()).filter(Boolean));
  const preferred = SCRIPT_PREFERRED_PACK[script];
  const enabledSet = new Set((enabledLanguages ?? []).map((c) => c.toLowerCase()));
  const installedMatching = installedPacks.filter(
    (p) =>
      packScriptForCode(p.code, installedPacks, knownPacks) === script &&
      !excluded.has(p.code.toLowerCase()),
  );
  const preferredEnabled = installedMatching.find(
    (p) => p.code === preferred && enabledSet.has(p.code.toLowerCase()),
  );
  if (preferredEnabled) return preferredEnabled.code;
  const anyEnabled = installedMatching.find((p) => enabledSet.has(p.code.toLowerCase()));
  if (anyEnabled) return anyEnabled.code;
  const preferredInstalled = installedMatching.find((p) => p.code === preferred);
  if (preferredInstalled) return preferredInstalled.code;
  if (installedMatching.length > 0) return installedMatching[0]!.code;
  const knownPreferred = knownPacks.find(
    (p) => p.code === preferred && !excluded.has(p.code.toLowerCase()),
  );
  if (knownPreferred) return knownPreferred.code;
  const anyKnown = knownPacks.find(
    (p) =>
      packScriptForCode(p.code, installedPacks, knownPacks) === script &&
      !excluded.has(p.code.toLowerCase()),
  );
  if (anyKnown) return anyKnown.code;
  return !excluded.has(preferred) ? preferred : null;
}

export type SampleLineRouteResult =
  | { kind: 'matched'; targetIndex: number; baseLanguage: string }
  | { kind: 'mixedLine'; scripts: TrainingLineScript[] }
  | {
      kind: 'unmatchedScript';
      script: TrainingLineScript;
      offendingChars: string[];
      suggestedCode: string | null;
    };

/**
 * Routes a training sample line to one of the active training target base languages by script.
 * Digits/punctuation-only lines match the primary target; lines mixing 2+ scripts inside one line
 * report `'mixedLine'`; lines whose script is absent from `targetBaseLanguages` report
 * `'unmatchedScript'` with a suggested language pack.
 */
export function routeSampleLineToTargets(
  text: string,
  targetBaseLanguages: readonly string[],
  installedPacks: readonly OcrLanguagePack[],
  knownPacks: readonly KnownLanguagePack[],
  enabledLanguages?: readonly string[],
): SampleLineRouteResult {
  const { scripts, charsByScript } = detectLineScripts(text);
  const primary = targetBaseLanguages[0] ?? 'eng';
  if (scripts.length === 0) {
    return { kind: 'matched', targetIndex: 0, baseLanguage: primary };
  }
  if (scripts.length > 1) {
    return { kind: 'mixedLine', scripts };
  }
  const lineScript = scripts[0]!;
  let unknownFallbackIdx = -1;
  for (let i = 0; i < targetBaseLanguages.length; i += 1) {
    const code = targetBaseLanguages[i]!;
    const targetScript = packScriptForCode(code, installedPacks, knownPacks);
    if (targetScript === lineScript) {
      return { kind: 'matched', targetIndex: i, baseLanguage: code };
    }
    if (targetScript === null && unknownFallbackIdx < 0) {
      unknownFallbackIdx = i;
    }
  }
  if (unknownFallbackIdx >= 0) {
    return {
      kind: 'matched',
      targetIndex: unknownFallbackIdx,
      baseLanguage: targetBaseLanguages[unknownFallbackIdx]!,
    };
  }
  return {
    kind: 'unmatchedScript',
    script: lineScript,
    offendingChars: charsByScript[lineScript] ?? [],
    suggestedCode: suggestLanguageForScript(
      lineScript,
      targetBaseLanguages,
      installedPacks,
      knownPacks,
      enabledLanguages,
    ),
  };
}

export interface InitialTrainingTargetSpec {
  baseLanguage: string;
  preferredFontId: string | null;
}

/**
 * Resolves 1..4 initial `(baseLanguage, preferredFontId)` training targets from a target area's
 * full single- or multi-language spec (e.g. `rus+eng` or `project:pf_ru1+eng`), falling back to
 * explicit `project.defaultLanguage`, then `inferDefaultTrainingBaseLanguage`.
 */
export function inferInitialTrainingBaseLanguages(params: {
  targetArea: OcrPageArea | null | undefined;
  activePage: OcrLogicalPage | null | undefined;
  project: OcrProjectDocument | null | undefined;
  enabledLanguages: readonly string[] | undefined;
  installedPacks: readonly OcrLanguagePack[];
  knownPacks: readonly KnownLanguagePack[];
}): InitialTrainingTargetSpec[] {
  const { targetArea, project, installedPacks, knownPacks } = params;

  const parseSpecTargets = (spec: string | undefined | null): InitialTrainingTargetSpec[] => {
    const tokens = parseLanguageTokens(spec);
    if (tokens.length === 0) return [];
    const out: InitialTrainingTargetSpec[] = [];
    const seenBase = new Set<string>();
    for (const tok of tokens) {
      const pfId = parseProjectFontId(tok);
      if (pfId) {
        const font = findProjectTrainedFont(project, pfId);
        const base = font?.baseLanguage?.trim() ?? '';
        if (base && !seenBase.has(base.toLowerCase())) {
          seenBase.add(base.toLowerCase());
          out.push({ baseLanguage: base, preferredFontId: font!.id });
        }
        continue;
      }
      const code = resolvePackCodeFromLanguage(tok, installedPacks, knownPacks);
      if (code && !seenBase.has(code.toLowerCase())) {
        seenBase.add(code.toLowerCase());
        out.push({ baseLanguage: code, preferredFontId: null });
      }
    }
    return out.slice(0, MAX_MULTI_LANGUAGE_TOKENS);
  };

  if (targetArea && targetArea.language && targetArea.language !== 'auto') {
    const fromArea = parseSpecTargets(targetArea.language);
    if (fromArea.length > 0) return fromArea;
  }

  const explicitProjDef = formatLanguageSpec(parseLanguageTokens(project?.defaultLanguage), '');
  if (explicitProjDef) {
    const fromProj = parseSpecTargets(explicitProjDef);
    if (fromProj.length > 0) return fromProj;
  }

  const singleBase = inferDefaultTrainingBaseLanguage(params);
  const matchingDefaultFont = getDefaultProjectTrainedFonts(project).find(
    (f) => f.baseLanguage.toLowerCase() === singleBase.toLowerCase(),
  );
  return [
    {
      baseLanguage: singleBase,
      preferredFontId: matchingDefaultFont?.id ?? null,
    },
  ];
}

/**
 * Infers an installed/known OCR pack code that covers unsupported characters reported during font
 * training (e.g., Latin `I`/`V`/`X` on `rus` -> `eng`), preferring enabled installed packs first.
 */
export function suggestLanguageForUnsupportedChars(
  unsupportedChars: readonly string[],
  currentBaseLang: string,
  installedPacks: readonly OcrLanguagePack[],
  knownPacks: readonly KnownLanguagePack[],
  enabledLanguages?: readonly string[],
): string | null {
  if (unsupportedChars.length === 0) return null;
  let latinCount = 0;
  let cyrillicCount = 0;
  let greekCount = 0;
  let hebrewCount = 0;
  let arabicCount = 0;
  for (const ch of unsupportedChars) {
    if (/[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF]/.test(ch)) latinCount += 1;
    else if (/[\u0400-\u04FF]/.test(ch)) cyrillicCount += 1;
    else if (/[\u0370-\u03FF]/.test(ch)) greekCount += 1;
    else if (/[\u0590-\u05FF]/.test(ch)) hebrewCount += 1;
    else if (/[\u0600-\u06FF]/.test(ch)) arabicCount += 1;
  }
  const scriptCandidates: { script: string; count: number; preferred: string }[] = [
    { script: 'latin', count: latinCount, preferred: 'eng' },
    { script: 'cyrillic', count: cyrillicCount, preferred: 'rus' },
    { script: 'greek', count: greekCount, preferred: 'ell' },
    { script: 'hebrew', count: hebrewCount, preferred: 'heb' },
    { script: 'arabic', count: arabicCount, preferred: 'ara' },
  ].sort((a, b) => b.count - a.count);
  const top = scriptCandidates[0];
  if (!top || top.count === 0) return null;

  const cur = currentBaseLang.trim().toLowerCase();
  const enabledSet = new Set((enabledLanguages ?? []).map((c) => c.toLowerCase()));
  const installedMatching = installedPacks.filter(
    (p) => p.script === top.script && p.code.toLowerCase() !== cur,
  );
  const preferredEnabled = installedMatching.find(
    (p) => p.code === top.preferred && enabledSet.has(p.code.toLowerCase()),
  );
  if (preferredEnabled) return preferredEnabled.code;
  const anyEnabled = installedMatching.find((p) => enabledSet.has(p.code.toLowerCase()));
  if (anyEnabled) return anyEnabled.code;
  const preferredInstalled = installedMatching.find((p) => p.code === top.preferred);
  if (preferredInstalled) return preferredInstalled.code;
  if (installedMatching.length > 0) return installedMatching[0]!.code;
  const knownPreferred = knownPacks.find(
    (p) => p.code === top.preferred && p.code.toLowerCase() !== cur,
  );
  if (knownPreferred) return knownPreferred.code;
  const anyKnown = knownPacks.find((p) => p.script === top.script && p.code.toLowerCase() !== cur);
  return anyKnown?.code ?? null;
}

/** Formats a single or `+`-separated language spec for compact badges and dropdown labels. */
export function formatLanguageSpecDisplay(
  project: OcrProjectDocument | null | undefined,
  spec: string,
  formatPackCode?: (code: string) => string,
): { label: string; hasProjectFont: boolean; primaryBaseLanguage: string } {
  const tokens = parseLanguageTokens(spec);
  if (tokens.length === 0) {
    return { label: '', hasProjectFont: false, primaryBaseLanguage: 'auto' };
  }
  let hasProjectFont = false;
  let primaryBaseLanguage = 'auto';
  const parts = tokens.map((tok, idx) => {
    const pfId = parseProjectFontId(tok);
    if (pfId) {
      hasProjectFont = true;
      const font = findProjectTrainedFont(project, pfId);
      if (idx === 0) primaryBaseLanguage = font?.baseLanguage ?? 'auto';
      return font ? font.name : tok;
    }
    if (idx === 0) primaryBaseLanguage = tok;
    return formatPackCode ? formatPackCode(tok) : tok;
  });
  return {
    label: parts.join(' + '),
    hasProjectFont,
    primaryBaseLanguage,
  };
}

export function findProjectTrainedFont(
  project: OcrProjectDocument | null | undefined,
  fontId: string | null | undefined,
): OcrProjectTrainedFont | null {
  if (!project?.trainedFonts || !fontId) return null;
  return project.trainedFonts.find((f) => f.id === fontId) ?? null;
}

/**
 * Returns all active per-base-language Project Default trained fonts with valid trained models
 * (`hasModel === true`), deduplicated by ID and base language.
 */
export function getDefaultProjectTrainedFonts(
  project: OcrProjectDocument | null | undefined,
): OcrProjectTrainedFont[] {
  if (!project) return [];
  const rawIds: string[] = [];
  if (Array.isArray(project.defaultTrainedFontIds)) {
    for (const id of project.defaultTrainedFontIds) {
      const trimmed = id.trim();
      if (trimmed && !rawIds.includes(trimmed)) rawIds.push(trimmed);
    }
  } else {
    const legacy = project.defaultTrainedFontId?.trim() ?? '';
    if (legacy) {
      rawIds.push(legacy);
    }
  }
  const out: OcrProjectTrainedFont[] = [];
  const seenBases = new Set<string>();
  for (const id of rawIds) {
    const font = findProjectTrainedFont(project, id);
    if (!font || !font.hasModel) continue;
    const baseKey = font.baseLanguage.trim().toLowerCase();
    if (baseKey && seenBases.has(baseKey)) continue;
    if (baseKey) seenBases.add(baseKey);
    out.push(font);
  }
  return out;
}

/**
 * Returns the primary active Project Default trained font only when it exists and has a trained
 * model (`hasModel === true`), matching `normalize_project` in core (`data-model.md` §3).
 */
export function getDefaultProjectTrainedFont(
  project: OcrProjectDocument | null | undefined,
): OcrProjectTrainedFont | null {
  const defaults = getDefaultProjectTrainedFonts(project);
  if (defaults.length === 0) return null;
  if (project?.defaultTrainedFontId) {
    const exact = defaults.find((f) => f.id === project.defaultTrainedFontId);
    if (exact) return exact;
  }
  return defaults[0] ?? null;
}

export type ProjectFontNameError = 'empty' | 'tooLong' | 'duplicate' | null;

export function validateProjectFontName(
  rawName: string,
  existingFonts: readonly OcrProjectTrainedFont[],
  excludeFontId?: string,
): ProjectFontNameError {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.length > MAX_PROJECT_FONT_NAME_LENGTH) return 'tooLong';
  const lowered = trimmed.toLocaleLowerCase();
  const duplicate = existingFonts.some(
    (font) => font.id !== excludeFontId && font.name.trim().toLocaleLowerCase() === lowered,
  );
  if (duplicate) return 'duplicate';
  return null;
}

export function generateProjectFontId(existingFonts: readonly OcrProjectTrainedFont[]): string {
  const used = new Set(existingFonts.map((f) => f.id));
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const raw =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '').slice(0, 8)
        : Math.floor(Math.random() * 0xffffffff)
            .toString(16)
            .padStart(8, '0');
    const candidate = `pf_${raw}`;
    if (!used.has(candidate)) return candidate;
  }
  let idx = existingFonts.length + 1;
  while (used.has(`pf_${idx}`)) idx += 1;
  return `pf_${idx}`;
}

export function generateManualLineId(existingSamples: readonly OcrTrainingSampleLine[]): string {
  const used = new Set(existingSamples.map((s) => s.id));
  let maxNum = 0;
  for (const s of existingSamples) {
    const match = /^ln_manual_(\d+)$/.exec(s.id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  let cursor = maxNum + 1;
  while (used.has(`ln_manual_${cursor}`)) cursor += 1;
  return `ln_manual_${cursor}`;
}

function transliterateToAsciiSlug(input: string): string {
  let out = '';
  for (const ch of input.toLowerCase()) {
    if (ch in CYRILLIC_TRANSLIT) {
      out += CYRILLIC_TRANSLIT[ch];
    } else if (/^[a-z0-9]$/.test(ch)) {
      out += ch;
    } else {
      out += '_';
    }
  }
  return out.replace(/_+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Generates a valid, sanitized `<base>_<name>` Tesseract pack stem (`<= 32` ASCII chars)
 * for Export `.traineddata` and Install to OCR Folder (`FR-013`, `data-model.md` §1).
 */
export function sanitizeTrainedPackCode(baseLanguage: string, fontName: string): string {
  // Strip any existing `<base>_*` suffix if training started from a custom pack so the stem stays
  // compact while preserving base-language FB2/script inheritance.
  const cleanBase =
    baseLanguage
      .trim()
      .replace(/[^A-Za-z0-9_.-]/g, '')
      .slice(0, 16) || 'custom';
  const slug = transliterateToAsciiSlug(fontName) || 'font';
  const combined = `${cleanBase}_${slug}`;
  if (combined.length <= MAX_PACK_CODE_LENGTH) return combined;
  const trimmed = combined.slice(0, MAX_PACK_CODE_LENGTH).replace(/[_.-]+$/, '');
  return trimmed.length >= 2 ? trimmed : `${cleanBase}_1`;
}

export function isValidPackCode(rawCode: string): boolean {
  const trimmed = rawCode.trim();
  if (!PACK_CODE_RE.test(trimmed)) return false;
  return trimmed.toLowerCase() !== 'osd';
}

export function countAreasUsingProjectFont(project: OcrProjectDocument, fontId: string): number {
  const target = projectFontLanguageCode(fontId);
  let count = 0;
  for (const page of project.pages) {
    for (const area of page.areas) {
      if (
        (area.type === 'text' || area.type === 'notes') &&
        parseLanguageTokens(area.language).includes(target)
      ) {
        count += 1;
      }
    }
  }
  return count;
}

export function countConfirmedTrainingLines(samples: readonly OcrTrainingSampleLine[]): number {
  let count = 0;
  for (const line of samples) {
    if (line.status === 'confirmed' && line.text.trim().length > 0) {
      count += 1;
    }
  }
  return count;
}

/**
 * Mirrors core's deterministic train/eval holdout split (`FR-004`):
 * - `< minLines` confirmed lines: not ready (`0 / 0`)
 * - `1..2` confirmed lines (per-area mode): `0` held-out lines (eval falls back to train lines)
 * - `3..7` confirmed lines (per-area mode): `1` held-out validation line
 * - `8..14` confirmed lines: `2` held-out validation lines
 * - `>= 15` confirmed lines: ~18–20% held-out validation lines (at least 2)
 */
export function computeTrainingHoldoutSplit(
  confirmedCount: number,
  minLines = MIN_TRAINING_CONFIRMED_LINES,
): {
  trainCount: number;
  evalCount: number;
} {
  if (confirmedCount < minLines) {
    return { trainCount: 0, evalCount: 0 };
  }
  if (confirmedCount < 3) {
    return { trainCount: confirmedCount, evalCount: 0 };
  }
  const evalCount =
    confirmedCount <= 7
      ? 1
      : confirmedCount <= 14
        ? 2
        : Math.max(2, Math.min(confirmedCount - 8, Math.round(confirmedCount * 0.2)));
  return {
    trainCount: confirmedCount - evalCount,
    evalCount,
  };
}

export function formatCerPercent(cer: number | undefined | null): string {
  if (cer === undefined || cer === null || !Number.isFinite(cer) || cer < 0) return '—';
  return `${cer.toFixed(1)}%`;
}

export function formatTrainingDuration(ms: number | undefined | null): string {
  if (ms === undefined || ms === null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

export interface AreaLanguageBadgeInfo {
  label: string;
  isProjectFont: boolean;
  /** Resolved base language code for spellchecking when a project font is active. */
  spellBaseLanguage: string;
}

/**
 * Resolves the display label, project-font styling flag, and spellcheck base language for any
 * Manual OCR text/notes area across canvas badges and the Verification Pane (`FR-009`, `FR-012`).
 */
export function resolveAreaLanguageBadge(
  t: TFunction,
  project: OcrProjectDocument | null | undefined,
  areaLanguage: string,
  langIssue: 'missing' | 'disabled' | null,
  includeIssueSuffix: boolean,
): AreaLanguageBadgeInfo {
  const projectDefaultSpec = resolveProjectDefaultLanguageSpec(project);
  if (!areaLanguage || areaLanguage === 'auto') {
    if (projectDefaultSpec) {
      const formatted = formatLanguageSpecDisplay(project, projectDefaultSpec);
      return {
        label: t('ocrTraining.area.languageAutoDefaultFont', { name: formatted.label }),
        isProjectFont: formatted.hasProjectFont,
        spellBaseLanguage: formatted.primaryBaseLanguage,
      };
    }
    return {
      label: t('ocrEditor.area.languageAuto'),
      isProjectFont: false,
      spellBaseLanguage: 'auto',
    };
  }
  if (isMultiLanguageSpec(areaLanguage)) {
    const formatted = formatLanguageSpecDisplay(project, areaLanguage);
    const label =
      includeIssueSuffix && langIssue === 'missing'
        ? t('ocrEditor.area.languageMissing', { code: formatted.label })
        : includeIssueSuffix && langIssue === 'disabled'
          ? t('ocrTraining.area.languageDisabled', { code: formatted.label })
          : formatted.label;
    return {
      label,
      isProjectFont: formatted.hasProjectFont,
      spellBaseLanguage: formatted.primaryBaseLanguage,
    };
  }
  const projectFontId = parseProjectFontId(areaLanguage);
  if (projectFontId) {
    const font = findProjectTrainedFont(project, projectFontId);
    return {
      label: font ? font.name : areaLanguage,
      isProjectFont: true,
      spellBaseLanguage: font?.baseLanguage ?? 'auto',
    };
  }
  const label =
    includeIssueSuffix && langIssue === 'missing'
      ? t('ocrEditor.area.languageMissing', { code: areaLanguage })
      : includeIssueSuffix && langIssue === 'disabled'
        ? t('ocrTraining.area.languageDisabled', { code: areaLanguage })
        : areaLanguage;
  return {
    label,
    isProjectFont: false,
    spellBaseLanguage: areaLanguage,
  };
}

/**
 * Resolves a language tag (either a 3-letter Tesseract pack code like `rus` or a 2-letter
 * FB2/ISO-639-1 detected code like `ru`) into a Tesseract pack code using the installed/known
 * pack catalogs.
 */
export function resolvePackCodeFromLanguage(
  rawLang: string | null | undefined,
  installedPacks: readonly OcrLanguagePack[],
  knownPacks: readonly KnownLanguagePack[],
): string | null {
  const trimmed = rawLang?.trim().toLowerCase() ?? '';
  if (!trimmed || trimmed === 'auto' || trimmed.startsWith(PROJECT_FONT_LANG_PREFIX)) {
    return null;
  }
  const exactInstalled = installedPacks.find((p) => p.code.toLowerCase() === trimmed);
  if (exactInstalled) return exactInstalled.code;
  const exactKnown = knownPacks.find((p) => p.code.toLowerCase() === trimmed);
  if (exactKnown) return exactKnown.code;

  const base2 = trimmed.split(/[-_]/)[0] ?? trimmed;
  const byInstalledFb2 = installedPacks.find((p) => p.fb2Lang?.toLowerCase() === base2);
  if (byInstalledFb2) return byInstalledFb2.code;
  const byKnownFb2 = knownPacks.find((p) => p.fb2Lang?.toLowerCase() === base2);
  if (byKnownFb2) return byKnownFb2.code;
  return trimmed;
}

/**
 * Infers the smartest default base language for Font Training so users never get an arbitrary
 * alphabetical language like Belarusian (`bel`) on a Russian or English book:
 * 1. Target area's explicit language (or its referenced project font's `baseLanguage`).
 * 2. Target area's `recognition.detectedLang` (mapped e.g. `ru` -> `rus`).
 * 3. Active project default trained font's `baseLanguage`.
 * 4. Most frequent explicit/detected language across the active page, then across the whole project.
 * 5. First enabled language in `Settings -> OCR` (preferring trainable packs).
 * 6. First installed trainable pack (preferring `eng` when available), else `'eng'`.
 */
export function inferDefaultTrainingBaseLanguage(params: {
  targetArea: OcrPageArea | null | undefined;
  activePage: OcrLogicalPage | null | undefined;
  project: OcrProjectDocument | null | undefined;
  enabledLanguages: readonly string[] | undefined;
  installedPacks: readonly OcrLanguagePack[];
  knownPacks: readonly KnownLanguagePack[];
}): string {
  const { targetArea, activePage, project, enabledLanguages, installedPacks, knownPacks } = params;

  const langForArea = (area: OcrPageArea): string | null => {
    const primaryTok = parseLanguageTokens(area.language)[0];
    if (primaryTok) {
      const pfId = parseProjectFontId(primaryTok);
      if (pfId) {
        const pf = findProjectTrainedFont(project, pfId);
        if (pf?.baseLanguage) return pf.baseLanguage;
      }
      const explicit = resolvePackCodeFromLanguage(primaryTok, installedPacks, knownPacks);
      if (explicit) return explicit;
    }
    return resolvePackCodeFromLanguage(area.recognition?.detectedLang, installedPacks, knownPacks);
  };

  if (targetArea) {
    const inferred = langForArea(targetArea);
    if (inferred) return inferred;
  }

  const defaultSpec = resolveProjectDefaultLanguageSpec(project);
  const defaultPrimaryTok = parseLanguageTokens(defaultSpec)[0];
  if (defaultPrimaryTok) {
    const pfId = parseProjectFontId(defaultPrimaryTok);
    if (pfId) {
      const pf = findProjectTrainedFont(project, pfId);
      if (pf?.baseLanguage) return pf.baseLanguage;
    }
    const resolved = resolvePackCodeFromLanguage(defaultPrimaryTok, installedPacks, knownPacks);
    if (resolved) return resolved;
  }

  const dominantFromPages = (pages: readonly OcrLogicalPage[]): string | null => {
    const counts = new Map<string, number>();
    for (const page of pages) {
      for (const area of page.areas) {
        if (area.type !== 'text' && area.type !== 'notes') continue;
        const code = langForArea(area);
        if (!code) continue;
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
    }
    let bestCode: string | null = null;
    let bestCount = 0;
    for (const [code, count] of counts) {
      if (count > bestCount) {
        bestCode = code;
        bestCount = count;
      }
    }
    return bestCode;
  };

  if (activePage) {
    const pageLang = dominantFromPages([activePage]);
    if (pageLang) return pageLang;
  }
  if (project?.pages && project.pages.length > 0) {
    const bookLang = dominantFromPages(project.pages);
    if (bookLang) return bookLang;
  }

  const trainableSet = new Set(
    installedPacks
      .filter((p) => p.trainable === true || p.modelPrecision === 'best')
      .map((p) => p.code),
  );
  const installedSet = new Set(installedPacks.map((p) => p.code));
  if (enabledLanguages && enabledLanguages.length > 0) {
    const trainableEnabled = enabledLanguages.find((c) => trainableSet.has(c));
    if (trainableEnabled) return trainableEnabled;
    const installedEnabled = enabledLanguages.find((c) => installedSet.has(c));
    if (installedEnabled) return installedEnabled;
  }

  if (trainableSet.has('eng')) return 'eng';
  const firstTrainable = installedPacks.find(
    (p) => p.trainable === true || p.modelPrecision === 'best',
  );
  if (firstTrainable) return firstTrainable.code;
  if (installedSet.has('eng')) return 'eng';
  return installedPacks[0]?.code ?? 'eng';
}

/**
 * Picks the initial project font to preselect in the Font Training combobox:
 * explicit `initialFontId` -> target area's `project:<id>` -> project default font ->
 * most recently trained or last created project font -> `null` (new auto-named draft).
 */
export function pickInitialProjectFontId(params: {
  initialFontId?: string;
  targetArea?: OcrPageArea | null;
  project: OcrProjectDocument | null | undefined;
}): string | null {
  const { initialFontId, targetArea, project } = params;
  const fonts = project?.trainedFonts ?? [];
  if (fonts.length === 0) return null;
  if (initialFontId && fonts.some((f) => f.id === initialFontId)) return initialFontId;
  const areaFontTok = parseLanguageTokens(targetArea?.language).find((tok) =>
    tok.startsWith(PROJECT_FONT_LANG_PREFIX),
  );
  const areaFontId = parseProjectFontId(areaFontTok);
  if (areaFontId && fonts.some((f) => f.id === areaFontId)) return areaFontId;
  const defSpecFontTok = parseLanguageTokens(project?.defaultLanguage).find((tok) =>
    tok.startsWith(PROJECT_FONT_LANG_PREFIX),
  );
  const defSpecFontId = parseProjectFontId(defSpecFontTok);
  if (defSpecFontId && fonts.some((f) => f.id === defSpecFontId)) return defSpecFontId;
  const defFont = getDefaultProjectTrainedFont(project);
  if (defFont) {
    return defFont.id;
  }
  let latestTrained: OcrProjectTrainedFont | null = null;
  let latestTimestamp = '';
  for (const font of fonts) {
    const ts =
      font.history.length > 0 ? (font.history[font.history.length - 1]?.timestamp ?? '') : '';
    if (ts && ts > latestTimestamp) {
      latestTrained = font;
      latestTimestamp = ts;
    }
  }
  return (latestTrained ?? fonts[fonts.length - 1]!).id;
}

/**
 * Finds the best matching existing project font for `baseLanguage` (preferring Project Default,
 * then the most recently trained or last created font with that base language).
 */
export function findProjectFontForBaseLanguage(
  project: OcrProjectDocument | null | undefined,
  baseLanguage: string,
): OcrProjectTrainedFont | null {
  const target = baseLanguage.trim().toLowerCase();
  if (!target) return null;
  const matching = (project?.trainedFonts ?? []).filter(
    (font) => font.baseLanguage.trim().toLowerCase() === target,
  );
  if (matching.length === 0) return null;
  const def = matching.find((f) => isProjectFontInDefault(project, f.id));
  if (def) return def;
  let latestTrained: OcrProjectTrainedFont | null = null;
  let latestTimestamp = '';
  for (const font of matching) {
    const ts =
      font.history.length > 0 ? (font.history[font.history.length - 1]?.timestamp ?? '') : '';
    if (ts && ts > latestTimestamp) {
      latestTrained = font;
      latestTimestamp = ts;
    }
  }
  return latestTrained ?? matching[matching.length - 1]!;
}

/** Auto-generates a unique editable project font name like `"Russian Font 1"` (localized). */
export function generateDefaultProjectFontName(
  languageDisplayName: string,
  existingFonts: readonly OcrProjectTrainedFont[],
  formatPattern: (language: string, index: number) => string,
  extraReservedNames?: readonly string[],
): string {
  const cleanLang = languageDisplayName.trim() || 'Book';
  const reserved = new Set(
    (extraReservedNames ?? []).map((n) => n.trim().toLocaleLowerCase()).filter(Boolean),
  );
  for (let i = 1; i <= 999; i += 1) {
    const candidate = formatPattern(cleanLang, i).slice(0, MAX_PROJECT_FONT_NAME_LENGTH);
    if (
      validateProjectFontName(candidate, existingFonts) === null &&
      !reserved.has(candidate.trim().toLocaleLowerCase())
    ) {
      return candidate;
    }
  }
  return formatPattern(cleanLang, existingFonts.length + 1).slice(0, MAX_PROJECT_FONT_NAME_LENGTH);
}

export function rectIoU(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const iw = Math.max(0, x2 - x1);
  const ih = Math.max(0, y2 - y1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Transfers user-edited/confirmed ground truth from `preserved` lines onto freshly extracted lines
 * (for example after switching base language from `rus` to `eng`), matching by `(pageId, areaId)`
 * and spatial IoU (falling back to within-area line order when counts match). Lines whose original
 * ID is in `preferConfirmedIds` keep `'confirmed'`; other edited lines keep their text as `'pending'`
 * when `preferConfirmedIds` is supplied so prior-script lines do not block training on the new script.
 */
export function applyPreservedTrainingEdits(
  extracted: readonly OcrTrainingSampleLine[],
  preserved: readonly OcrTrainingSampleLine[],
  preferConfirmedIds?: ReadonlySet<string>,
): OcrTrainingSampleLine[] {
  if (preserved.length === 0 || extracted.length === 0) return [...extracted];
  const usedPreserved = new Set<string>();
  const matchedByIdx = new Map<number, OcrTrainingSampleLine>();

  // Pass 1: Match by exact spatial overlap (IoU >= 0.5) within the same (pageId, areaId) so a
  // single preserved line (e.g., line #2) never attaches to an earlier extracted line (#1).
  extracted.forEach((line, idx) => {
    let best: OcrTrainingSampleLine | null = null;
    let bestIoU = 0;
    for (const prev of preserved) {
      if (usedPreserved.has(prev.id)) continue;
      if (prev.pageId !== line.pageId || prev.areaId !== line.areaId) continue;
      const iou = rectIoU(prev.rect, line.rect);
      if (iou >= 0.5 && iou > bestIoU) {
        best = prev;
        bestIoU = iou;
      }
    }
    if (best) {
      usedPreserved.add(best.id);
      matchedByIdx.set(idx, best);
    }
  });

  // Pass 2: Same-count order fallback when geometries shifted uniformly or had identical stubs.
  if (preserved.length === extracted.length) {
    extracted.forEach((line, idx) => {
      if (matchedByIdx.has(idx)) return;
      const candidate = preserved[idx]!;
      if (
        !usedPreserved.has(candidate.id) &&
        candidate.pageId === line.pageId &&
        candidate.areaId === line.areaId
      ) {
        usedPreserved.add(candidate.id);
        matchedByIdx.set(idx, candidate);
      }
    });
  }

  return extracted.map((line, idx) => {
    const matched = matchedByIdx.get(idx);
    if (!matched) return line;
    const keepConfirmed = preferConfirmedIds
      ? preferConfirmedIds.has(matched.id)
      : matched.status === 'confirmed';
    return {
      ...line,
      text: matched.text,
      ...(matched.styles && matched.styles.length > 0
        ? { styles: matched.styles.map((s) => ({ ...s })) }
        : {}),
      status: keepConfirmed && matched.text.trim().length > 0 ? 'confirmed' : 'pending',
    };
  });
}

/**
 * Merges newly extracted lines additively into an existing sample list while skipping lines that
 * already exist from the same page/area with near-identical coordinates (`IoU >= 0.75`).
 */
export function mergeAdditiveTrainingLines(
  existing: readonly OcrTrainingSampleLine[],
  extracted: readonly OcrTrainingSampleLine[],
): { merged: OcrTrainingSampleLine[]; addedCount: number; firstAddedId: string | null } {
  const seenIds = new Set(existing.map((l) => l.id));
  const merged = [...existing];
  let addedCount = 0;
  let firstAddedId: string | null = null;
  for (const line of extracted) {
    if (seenIds.has(line.id)) continue;
    const duplicateSpatial = existing.some(
      (prev) =>
        prev.pageId === line.pageId &&
        prev.areaId === line.areaId &&
        rectIoU(prev.rect, line.rect) >= 0.75,
    );
    if (duplicateSpatial) continue;
    seenIds.add(line.id);
    merged.push(line);
    addedCount += 1;
    if (!firstAddedId) firstAddedId = line.id;
  }
  return { merged, addedCount, firstAddedId };
}
