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
  const id = language.slice(PROJECT_FONT_LANG_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

export function findProjectTrainedFont(
  project: OcrProjectDocument | null | undefined,
  fontId: string | null | undefined,
): OcrProjectTrainedFont | null {
  if (!project?.trainedFonts || !fontId) return null;
  return project.trainedFonts.find((f) => f.id === fontId) ?? null;
}

/**
 * Returns the active Project Default trained font only when it exists and has a trained model
 * (`hasModel === true`), matching `normalize_project` in core (`data-model.md` §3).
 */
export function getDefaultProjectTrainedFont(
  project: OcrProjectDocument | null | undefined,
): OcrProjectTrainedFont | null {
  if (!project?.defaultTrainedFontId) return null;
  const font = findProjectTrainedFont(project, project.defaultTrainedFontId);
  return font && font.hasModel ? font : null;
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
      if ((area.type === 'text' || area.type === 'notes') && area.language === target) {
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
  const defaultFont = getDefaultProjectTrainedFont(project);
  if (!areaLanguage || areaLanguage === 'auto') {
    if (defaultFont) {
      return {
        label: t('ocrTraining.area.languageAutoDefaultFont', { name: defaultFont.name }),
        isProjectFont: true,
        spellBaseLanguage: defaultFont.baseLanguage,
      };
    }
    return {
      label: t('ocrEditor.area.languageAuto'),
      isProjectFont: false,
      spellBaseLanguage: 'auto',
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
    const pfId = parseProjectFontId(area.language);
    if (pfId) {
      const pf = findProjectTrainedFont(project, pfId);
      if (pf?.baseLanguage) return pf.baseLanguage;
    }
    const explicit = resolvePackCodeFromLanguage(area.language, installedPacks, knownPacks);
    if (explicit) return explicit;
    return resolvePackCodeFromLanguage(area.recognition?.detectedLang, installedPacks, knownPacks);
  };

  if (targetArea) {
    const inferred = langForArea(targetArea);
    if (inferred) return inferred;
  }

  const defaultFont = getDefaultProjectTrainedFont(project);
  if (defaultFont?.baseLanguage) return defaultFont.baseLanguage;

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
  const areaFontId = parseProjectFontId(targetArea?.language);
  if (areaFontId && fonts.some((f) => f.id === areaFontId)) return areaFontId;
  if (project?.defaultTrainedFontId && fonts.some((f) => f.id === project.defaultTrainedFontId)) {
    return project.defaultTrainedFontId;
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
  if (project?.defaultTrainedFontId) {
    const def = matching.find((f) => f.id === project.defaultTrainedFontId);
    if (def) return def;
  }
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
): string {
  const cleanLang = languageDisplayName.trim() || 'Book';
  for (let i = 1; i <= 999; i += 1) {
    const candidate = formatPattern(cleanLang, i).slice(0, MAX_PROJECT_FONT_NAME_LENGTH);
    if (validateProjectFontName(candidate, existingFonts) === null) {
      return candidate;
    }
  }
  return formatPattern(cleanLang, existingFonts.length + 1).slice(0, MAX_PROJECT_FONT_NAME_LENGTH);
}

function rectIoU(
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
