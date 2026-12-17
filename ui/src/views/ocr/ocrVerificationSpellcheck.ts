/**
 * Hunspell spellcheck integration for the Manual OCR Verification Pane (feature 025).
 *
 * Reuses the application's singleton `SpellFeature` (`spell.check`, `spell.suggest`,
 * `spell.addWord`, and session `Ignore all`) while resolving per-area OCR language hints
 * (`eng`, `rus`, `ukr`, ...) onto installed Hunspell dictionaries and producing exact
 * non-overlapping highlight segments that combine amber OCR low-confidence spans with red
 * wavy spelling underlines inside the aligned textarea backdrop.
 */

import { useEffect, useMemo, useState } from 'react';

import { getSpellFeature, type SpellFeature } from '@/features/spell';
import {
  resolveDictionaryTag,
  type SpellChecker,
  type SpellDictionaryInfo,
} from '@/features/spell/checker';
import { tokenAt, tokenizeWords, type WordToken } from '@/features/spell/tokenizer';
import { useAppState, type AppStore } from '@/model/store';
import type { RpcClient } from '@/rpc/client';
import type { OcrUncertainWord } from '@/rpc/types';

/** Common Tesseract 3-letter language codes mapped to ISO 639-1 codes for Hunspell resolution. */
const TESSERACT_TO_ISO639_1: Readonly<Record<string, string>> = {
  ara: 'ar',
  bel: 'be',
  bul: 'bg',
  cat: 'ca',
  ces: 'cs',
  dan: 'da',
  deu: 'de',
  ell: 'el',
  eng: 'en',
  est: 'et',
  eus: 'eu',
  fin: 'fi',
  fra: 'fr',
  glg: 'gl',
  heb: 'he',
  hrv: 'hr',
  hun: 'hu',
  ita: 'it',
  lat: 'la',
  lav: 'lv',
  lit: 'lt',
  nld: 'nl',
  nor: 'nb',
  pol: 'pl',
  por: 'pt',
  ron: 'ro',
  rus: 'ru',
  slk: 'sk',
  slv: 'sl',
  spa: 'es',
  srp: 'sr',
  swe: 'sv',
  tur: 'tr',
  ukr: 'uk',
};

/** Maps a Tesseract area language (e.g. `eng`, `ukr+eng`, `rus`) to candidate Hunspell tags. */
export function tesseractToSpellTags(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto' || trimmed === 'osd') return [];
  const out: string[] = [];
  for (const part of trimmed.split(/[+,;\s]+/)) {
    const code = part.trim();
    if (!code || code === 'auto') continue;
    const base = code.split(/[_-]/)[0] ?? code;
    const mapped = TESSERACT_TO_ISO639_1[base] ?? code;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

/**
 * Resolves the effective Hunspell dictionary tags for a single OCR area: prioritizes installed
 * dictionaries matching the area's configured or detected OCR language, then merges the active
 * book/extra dictionaries so bilingual lines never produce false positives.
 */
export function resolveOcrAreaSpellLangs(
  checker: SpellChecker,
  areaLanguage: string,
  detectedLang: string,
  dictionaries: readonly SpellDictionaryInfo[] | null = checker.dictionaries,
): string[] {
  const candidates = [...tesseractToSpellTags(areaLanguage), ...tesseractToSpellTags(detectedLang)];
  const resolved: string[] = [];
  const addUnique = (tag: string | null | undefined) => {
    if (tag && !resolved.includes(tag)) resolved.push(tag);
  };

  for (const candidate of candidates) {
    if (dictionaries) {
      addUnique(resolveDictionaryTag(candidate, dictionaries));
    } else {
      addUnique(candidate);
    }
  }
  for (const active of checker.activeLangs()) {
    addUnique(active);
  }
  return resolved;
}

export interface VerificationHighlightSegment {
  start: number;
  end: number;
  uncertain: OcrUncertainWord | null;
  misspelled: WordToken | null;
}

/**
 * Splits `text` into contiguous non-overlapping segments carrying both low-confidence OCR spans
 * and Hunspell misspelled word spans so backdrop metrics stay byte-for-byte identical to the
 * transparent `<textarea>` above it.
 */
export function buildVerificationHighlights(
  text: string,
  uncertainWords: readonly OcrUncertainWord[],
  misspelledTokens: readonly WordToken[],
): VerificationHighlightSegment[] {
  if (!text) return [];
  const validUncertain = uncertainWords
    .filter((w) => w.start >= 0 && w.end > w.start && w.start < text.length)
    .map((w) => ({ ...w, start: Math.max(0, w.start), end: Math.min(text.length, w.end) }))
    .sort((a, b) => a.start - b.start);

  const validMisspelled = misspelledTokens
    .filter((tok) => tok.from >= 0 && tok.to > tok.from && tok.from < text.length)
    .map((tok) => ({ ...tok, from: Math.max(0, tok.from), to: Math.min(text.length, tok.to) }))
    .sort((a, b) => a.from - b.from);

  if (validUncertain.length === 0 && validMisspelled.length === 0) {
    return [{ start: 0, end: text.length, uncertain: null, misspelled: null }];
  }

  const cuts = new Set<number>([0, text.length]);
  for (const u of validUncertain) {
    cuts.add(u.start);
    cuts.add(u.end);
  }
  for (const m of validMisspelled) {
    cuts.add(m.from);
    cuts.add(m.to);
  }
  const points = [...cuts].sort((a, b) => a - b);

  const segments: VerificationHighlightSegment[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const start = points[i]!;
    const end = points[i + 1]!;
    if (end <= start) continue;
    const uncertain = validUncertain.find((u) => u.start <= start && u.end >= end) ?? null;
    const misspelled = validMisspelled.find((m) => m.from <= start && m.to >= end) ?? null;
    segments.push({ start, end, uncertain, misspelled });
  }
  return segments;
}

/**
 * Resolves the misspelled `WordToken` under a right-click over a `<textarea>`.
 *
 * Browsers do not always advance `textarea.selectionStart` before `contextmenu` fires, so we first
 * hit-test the aligned backdrop's `[data-spell-from]` spans at `(clientX, clientY)` (temporarily
 * toggling `pointer-events` in a single synchronous check) and fall back to the caret offset.
 */
export function findMisspelledTokenAtPointer(
  clientX: number,
  clientY: number,
  textarea: HTMLTextAreaElement,
  backdrop: HTMLDivElement | null,
  misspelledTokens: readonly WordToken[],
): WordToken | null {
  if (misspelledTokens.length === 0) return null;

  if (
    backdrop &&
    typeof document !== 'undefined' &&
    typeof document.elementsFromPoint === 'function'
  ) {
    const prevTextareaPe = textarea.style.pointerEvents;
    const prevBackdropPe = backdrop.style.pointerEvents;
    try {
      backdrop.scrollTop = textarea.scrollTop;
      backdrop.scrollLeft = textarea.scrollLeft;
      textarea.style.pointerEvents = 'none';
      backdrop.style.pointerEvents = 'auto';
      const elements = document.elementsFromPoint(clientX, clientY);
      for (const el of elements) {
        if (!(el instanceof HTMLElement)) continue;
        const fromAttr = el.dataset.spellFrom;
        const toAttr = el.dataset.spellTo;
        if (fromAttr !== undefined && toAttr !== undefined) {
          const from = Number(fromAttr);
          const to = Number(toAttr);
          const hit = misspelledTokens.find((tok) => tok.from === from && tok.to === to);
          if (hit) return hit;
        }
      }
    } finally {
      textarea.style.pointerEvents = prevTextareaPe;
      backdrop.style.pointerEvents = prevBackdropPe;
    }
  }

  const caret = textarea.selectionStart ?? 0;
  return tokenAt(misspelledTokens, caret);
}

export interface OcrAreaSpellcheckResult {
  enabled: boolean;
  langs: string[];
  tokens: WordToken[];
  misspelledTokens: WordToken[];
  feature: SpellFeature | null;
}

/** Live Hunspell checking hook for a single Verification Pane area card. */
export function useOcrAreaSpellcheck(
  store: AppStore,
  rpc: RpcClient | null,
  text: string,
  areaLanguage: string,
  detectedLang: string,
): OcrAreaSpellcheckResult {
  const spellFeature = getSpellFeature(store) ?? null;
  const spellEnabled = useAppState((s) => s.settings?.view.spellEnabled ?? true, store);
  const spellHighlight = useAppState((s) => s.settings?.view.spellHighlight ?? true, store);
  const connection = useAppState((s) => s.connection, store);
  const bookLang = useAppState((s) => s.document?.description.titleInfo.lang ?? '', store);
  const extraDicts = useAppState((s) => s.settings?.view.spellExtraDictionaries, store);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!spellFeature || !rpc) return;
    spellFeature.attachRpc(rpc);
  }, [rpc, spellFeature]);

  useEffect(() => {
    if (!spellFeature) return;
    return spellFeature.checker.subscribe((event) => {
      if (event !== 'report') {
        setRevision((v) => v + 1);
      }
    });
  }, [spellFeature]);

  const active = Boolean(
    spellFeature && spellEnabled && spellHighlight && rpc && connection === 'connected',
  );

  const langs = useMemo(() => {
    void revision;
    void bookLang;
    void extraDicts;
    if (!active || !spellFeature) return [];
    return resolveOcrAreaSpellLangs(spellFeature.checker, areaLanguage, detectedLang);
  }, [active, areaLanguage, bookLang, detectedLang, extraDicts, revision, spellFeature]);

  const langsKey = langs.join(',');

  const tokens = useMemo(() => (active && text ? tokenizeWords(text) : []), [active, text]);

  useEffect(() => {
    if (!active || !spellFeature || !langsKey || tokens.length === 0) return;
    const missing = spellFeature.checker.unknown(
      tokens.map((tok) => tok.check),
      langs,
    );
    if (missing.length === 0) return;
    const timer = window.setTimeout(() => {
      void spellFeature.checker.check(missing, langs).catch(() => undefined);
    }, 80);
    return () => window.clearTimeout(timer);
    // `langsKey` captures `langs` structurally so identical tag lists do not re-trigger checks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, langsKey, revision, spellFeature, tokens]);

  const misspelledTokens = useMemo(() => {
    void revision;
    if (!active || !spellFeature || !langsKey || tokens.length === 0) return [];
    return tokens.filter((tok) => spellFeature.checker.lookup(tok.check, langs) === true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, langsKey, revision, spellFeature, tokens]);

  return {
    enabled: active,
    langs,
    tokens,
    misspelledTokens,
    feature: spellFeature,
  };
}
