/**
 * Pure domain helpers for Manual OCR project trained fonts and font-training datasets
 * (feature 027, US1 & US2; FR-004, FR-009, FR-012, FR-013).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`).
 */

import type { TFunction } from 'i18next';

import type { OcrProjectDocument, OcrProjectTrainedFont, OcrTrainingSampleLine } from '@/rpc/types';

export const PROJECT_FONT_LANG_PREFIX = 'project:';
export const MIN_TRAINING_CONFIRMED_LINES = 10;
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
 * - `< 10` confirmed lines: not ready (`0 / 0`)
 * - `10..14` confirmed lines: `2` held-out validation lines
 * - `>= 15` confirmed lines: ~18% held-out validation lines (at least 2)
 */
export function computeTrainingHoldoutSplit(confirmedCount: number): {
  trainCount: number;
  evalCount: number;
} {
  if (confirmedCount < MIN_TRAINING_CONFIRMED_LINES) {
    return { trainCount: 0, evalCount: 0 };
  }
  const evalCount =
    confirmedCount <= 14
      ? 2
      : Math.max(2, Math.min(confirmedCount - 8, Math.round(confirmedCount * 0.18)));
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
