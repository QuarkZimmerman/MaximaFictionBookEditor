/**
 * Shared OCR language display helpers and official `tessdata_best` repository URL
 * (feature 027, US3; FR-015..FR-020).
 *
 * Lives in the static OCR seam (`src/features/ocr/`, outside `workspace/`) so both
 * `Settings > OCR` (main bundle) and the lazy `ocr-editor` chunk share one URL and
 * localized language name resolution without coupling chunks.
 */

import type { TFunction } from 'i18next';

export const OCR_TESSDATA_BEST_URL = 'https://github.com/tesseract-ocr/tessdata_best';

const BCP47_LANG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]+)*$/;
const displayNamesCache = new Map<string, Intl.DisplayNames | null>();

function displayNamesFor(locale: string): Intl.DisplayNames | null {
  const key = locale || 'en';
  if (displayNamesCache.has(key)) return displayNamesCache.get(key) ?? null;
  let resolved: Intl.DisplayNames | null = null;
  if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    try {
      resolved = new Intl.DisplayNames([key], { type: 'language' });
    } catch {
      resolved = null;
    }
  }
  displayNamesCache.set(key, resolved);
  return resolved;
}

export interface OcrLanguageI18nLookup {
  language: string;
  exists: (key: string) => boolean;
}

/**
 * Resolves a human-readable localized language name for a Tesseract pack code, preferring the
 * explicit `ocr.languages.<code>` catalogue entry and falling back to `Intl.DisplayNames` on the
 * pack's ISO `fb2Lang` (or the upper-cased pack code if unknown). Checks `i18n.exists` first so
 * unknown codes never trigger missing-key failures in strict test mode.
 */
export function ocrLanguageDisplayName(
  t: TFunction,
  i18n: OcrLanguageI18nLookup,
  code: string,
  fb2Lang?: string,
): string {
  const key = `ocr.languages.${code}`;
  if (i18n.exists(key)) {
    return t(key);
  }
  const tag = fb2Lang?.trim();
  if (tag && BCP47_LANG_RE.test(tag)) {
    const names = displayNamesFor(i18n.language);
    if (names) {
      try {
        const resolved = names.of(tag);
        if (resolved && resolved.toLowerCase() !== tag.toLowerCase()) {
          return resolved.charAt(0).toUpperCase() + resolved.slice(1);
        }
      } catch {
        // Invalid tag for Intl.DisplayNames: fall through to code fallback.
      }
    }
  }
  return code.toUpperCase();
}

/** Formats `"English (eng)"`, or bare `code` when no distinct human name is available. */
export function formatOcrLanguageLabel(
  t: TFunction,
  i18n: OcrLanguageI18nLookup,
  code: string,
  fb2Lang?: string,
): string {
  const trimmed = code.trim();
  if (!trimmed) return '';
  const name = ocrLanguageDisplayName(t, i18n, trimmed, fb2Lang);
  if (name.toLowerCase() === trimmed.toLowerCase()) {
    return trimmed;
  }
  return `${name} (${trimmed})`;
}
