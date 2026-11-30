/**
 * Batch Converter custom output filename template formatting, transliteration, and OS-safe
 * filename stem sanitization.
 *
 * Supported placeholder tokens (case-insensitive):
 *   %t%  - book title (<title-info>/<book-title>)
 *   %a%  - authors (<title-info>/<author>, "First Last" or nickname, comma-separated)
 *   %s%  - series name (<title-info>/<sequence name> or <publish-info>/<sequence name>)
 *   %sn% - series number (<sequence number>)
 *   %l%  - language code (<title-info>/<lang>)
 *   %st% - book subtitle (<custom-info info-type="subtitle">, or leading <subtitle> in main body)
 */

import { cutStem } from '@/features/file/proposedName';
import type { BodyNode, Description, Person } from '@/model/document';

import type { BatchFilenameTransliteration } from './types';

export const DEFAULT_BATCH_NAMING_PATTERN = '%a% - %t%';

export interface BatchFilenameMetadata {
  title: string;
  authors: string;
  series: string;
  seriesNumber: string;
  language: string;
  subtitle: string;
}

/** Private-use sentinel marking an empty substituted token so only adjacent wrappers/separators collapse. */
const EMPTY_TOKEN_SENTINEL = '\uE000';

/** Control characters, line/paragraph separators, and OS-forbidden filename characters. */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001F\u007F-\u009F\u0085\u2028\u2029]/g;

/** Removes characters that are forbidden in cross-platform filenames from a user-entered pattern. */
export function stripForbiddenPatternChars(raw: string): string {
  return raw.replace(FORBIDDEN_FILENAME_CHARS, '');
}

/** True when `raw` contains any character disallowed in cross-platform filenames or control chars. */
export function hasForbiddenPatternChars(raw: string): boolean {
  FORBIDDEN_FILENAME_CHARS.lastIndex = 0;
  return FORBIDDEN_FILENAME_CHARS.test(raw);
}

/** Windows reserved device names (case-insensitive; superscript digits count like digits). */
const WINDOWS_DEVICE_NAME = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])$/i;

const TOKEN_PATTERN = /%(sn|st|t|a|s|l)%/gi;

const NON_DECOMPOSABLE_LATIN: Readonly<Record<string, string>> = {
  ß: 'ss',
  ẞ: 'Ss',
  æ: 'ae',
  Æ: 'Ae',
  œ: 'oe',
  Œ: 'Oe',
  ø: 'o',
  Ø: 'O',
  ł: 'l',
  Ł: 'L',
  đ: 'd',
  Đ: 'D',
  ð: 'd',
  Ð: 'D',
  þ: 'th',
  Þ: 'Th',
  ı: 'i',
  İ: 'I',
};

const CYRILLIC_BASE: Readonly<Record<string, string>> = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'yo',
  ж: 'zh',
  з: 'z',
  и: 'i',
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
  є: 'ye',
  і: 'i',
  ї: 'yi',
  ґ: 'g',
  ў: 'u',
  ђ: 'dj',
  ј: 'j',
  љ: 'lj',
  њ: 'nj',
  ћ: 'c',
  џ: 'dz',
  ѓ: 'g',
  ќ: 'k',
  ѕ: 'dz',
};

const GREEK_BASE: Readonly<Record<string, string>> = {
  α: 'a',
  β: 'v',
  γ: 'g',
  δ: 'd',
  ε: 'e',
  ζ: 'z',
  η: 'i',
  θ: 'th',
  ι: 'i',
  κ: 'k',
  λ: 'l',
  μ: 'm',
  ν: 'n',
  ξ: 'x',
  ο: 'o',
  π: 'p',
  ρ: 'r',
  σ: 's',
  ς: 's',
  τ: 't',
  υ: 'y',
  φ: 'f',
  χ: 'ch',
  ψ: 'ps',
  ω: 'o',
};

function collapseInlineWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function collectNodeText(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const rec = node as { type?: string; text?: string; content?: unknown[] };
  if (rec.type === 'text') {
    return typeof rec.text === 'string' ? rec.text : '';
  }
  if (!Array.isArray(rec.content)) return '';
  let out = '';
  for (const child of rec.content) {
    out += collectNodeText(child);
  }
  return out;
}

/**
 * Extracts a book-level leading `<subtitle>` from the main body's opening `<section>` before any
 * body prose or nested section starts, ignoring ornament dividers such as `* * *`.
 */
export function extractLeadingBookSubtitle(bodies: readonly BodyNode[] | undefined): string {
  if (!bodies || bodies.length === 0) return '';
  const mainBody = bodies.find((body) => !body.attrs?.name) ?? bodies[0];
  if (!mainBody || !Array.isArray(mainBody.content)) return '';
  const firstSection = mainBody.content.find((child) => child.type === 'section');
  if (!firstSection || !Array.isArray(firstSection.content)) return '';

  for (const child of firstSection.content) {
    if (
      child.type === 'title' ||
      child.type === 'epigraph' ||
      child.type === 'image' ||
      child.type === 'empty-line' ||
      child.type === 'annotation'
    ) {
      continue;
    }
    if (child.type === 'subtitle') {
      const text = collapseInlineWhitespace(collectNodeText(child));
      if (text && /[\p{L}\p{N}]/u.test(text)) {
        return text;
      }
      continue;
    }
    break;
  }
  return '';
}

function formatAuthorPerson(person: Person): string {
  const first = collapseInlineWhitespace(person.firstName ?? '');
  const last = collapseInlineWhitespace(person.lastName ?? '');
  const combined = [first, last].filter((part) => part.length > 0).join(' ');
  if (combined) return combined;
  return collapseInlineWhitespace(person.nickname ?? '');
}

/** Extracts normalized template metadata fields from an FB2 `Description` and optional body subtitle. */
export function extractBatchFilenameMetadata(
  description: Description,
  leadingBodySubtitle?: string,
): BatchFilenameMetadata {
  const titleInfo = description.titleInfo;
  const title = collapseInlineWhitespace(titleInfo.bookTitle ?? '');
  const authors = (titleInfo.authors ?? [])
    .map(formatAuthorPerson)
    .filter((name) => name.length > 0)
    .join(', ');

  const primarySequence = titleInfo.sequences?.[0] ?? description.publishInfo?.sequences?.[0];
  const series = collapseInlineWhitespace(primarySequence?.name ?? '');
  const seriesNumber =
    primarySequence?.number !== undefined && Number.isFinite(primarySequence.number)
      ? String(primarySequence.number)
      : '';
  const language = collapseInlineWhitespace(titleInfo.lang ?? '');

  const customSubtitle = (description.customInfo ?? []).find(
    (entry) => entry.infoType.trim().toLowerCase() === 'subtitle' && entry.text.trim(),
  )?.text;
  const subtitle = collapseInlineWhitespace(customSubtitle ?? leadingBodySubtitle ?? '');

  return {
    title,
    authors,
    series,
    seriesNumber,
    language,
    subtitle,
  };
}

function isUpperLetter(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch !== ch.toLowerCase() && ch === ch.toUpperCase();
}

function isLowerLetter(ch: string | undefined): boolean {
  if (!ch) return false;
  return ch !== ch.toUpperCase() && ch === ch.toLowerCase();
}

function isLetterChar(ch: string | undefined): boolean {
  return Boolean(ch && /\p{L}/u.test(ch));
}

function applyDigraphCase(
  mapped: string,
  isUpper: boolean,
  prev: string | undefined,
  next: string | undefined,
): string {
  if (!isUpper || mapped.length === 0) return mapped;
  if (mapped.length === 1) return mapped.toUpperCase();
  // Use ALL-CAPS digraph only inside an all-caps word (e.g. "ШАХ" -> "SHAKH"), Title case otherwise.
  const inAllCapsWord = isUpperLetter(next) || (isUpperLetter(prev) && !isLowerLetter(next));
  return inAllCapsWord ? mapped.toUpperCase() : mapped[0]!.toUpperCase() + mapped.slice(1);
}

/**
 * Transliterates Cyrillic, Greek, and Latin-diacritic text into ASCII Latin while leaving
 * already-Latin ASCII characters untouched.
 */
export function transliterateBatchFilenameText(text: string, lang?: string): string {
  if (!text) return '';
  const isUkrainian = (lang ?? '').trim().toLowerCase().startsWith('uk') || /[єіїґЄІЇҐ]/.test(text);

  const chars = Array.from(text);
  let mapped = '';

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const prev = i > 0 ? chars[i - 1] : undefined;
    const next = i + 1 < chars.length ? chars[i + 1] : undefined;

    if (ch in NON_DECOMPOSABLE_LATIN) {
      mapped += NON_DECOMPOSABLE_LATIN[ch];
      continue;
    }

    if (ch === '—' || ch === '–' || ch === '−') {
      mapped += '-';
      continue;
    }
    if (ch === '’' || ch === '‘' || ch === 'ʼ') {
      mapped += "'";
      continue;
    }
    if (ch === '«' || ch === '»' || ch === '“' || ch === '”') {
      continue;
    }
    if (ch === '…') {
      mapped += '...';
      continue;
    }

    const lower = ch.toLowerCase();
    const upper = isUpperLetter(ch);

    if (lower in CYRILLIC_BASE) {
      let replacement = CYRILLIC_BASE[lower]!;
      if (isUkrainian) {
        if (lower === 'г') replacement = 'h';
        else if (lower === 'и') replacement = 'y';
        else if (lower === 'ї') replacement = isLetterChar(prev) ? 'i' : 'yi';
      }
      mapped += applyDigraphCase(replacement, upper, prev, next);
      continue;
    }

    // Strip combining marks (Greek tonoi, Latin accents) before Greek lookup and ASCII cleanup.
    const decomposed = ch.normalize('NFKD').replace(/\p{M}+/gu, '');
    if (decomposed.length === 1) {
      const decLower = decomposed.toLowerCase();
      if (decLower in GREEK_BASE) {
        mapped += applyDigraphCase(GREEK_BASE[decLower]!, isUpperLetter(decomposed), prev, next);
        continue;
      }
    }

    mapped += decomposed;
  }

  return mapped;
}

function trimFilenameEdges(stem: string): string {
  return stem.replace(/^[ .]+/, '').replace(/[ .]+$/, '');
}

function guardWindowsDeviceName(stem: string): string {
  if (!stem) return '';
  const dot = stem.indexOf('.');
  const head = dot < 0 ? stem : stem.slice(0, dot);
  if (!WINDOWS_DEVICE_NAME.test(head)) return stem;
  return `${head}_${dot < 0 ? '' : stem.slice(dot)}`;
}

/**
 * Sanitizes a candidate filename stem so it is legal on Windows, macOS, and Linux: removes
 * newlines, control chars, and forbidden path/filename characters, collapses whitespace, guards
 * Windows reserved device names, and caps length to 120 code points / 200 UTF-8 bytes.
 */
export function sanitizeBatchFilenameStem(raw: string): string {
  const cleaned = trimFilenameEdges(
    raw.replace(FORBIDDEN_FILENAME_CHARS, ' ').replace(/\s+/g, ' '),
  );
  if (!cleaned || cleaned === '.' || cleaned === '..') return '';
  const cut = trimFilenameEdges(cutStem(cleaned));
  if (!cut || cut === '.' || cut === '..') return '';
  return guardWindowsDeviceName(cut);
}

/**
 * Cleans up bracket wrappers and dangling punctuation separators that became empty because one or
 * more placeholder tokens resolved to empty strings (marked by `EMPTY_TOKEN_SENTINEL`).
 */
function collapseMissingTokenArtifacts(raw: string): string {
  let text = raw;
  const s = EMPTY_TOKEN_SENTINEL;

  // Iteratively drop bracketed groups whose only non-punctuation content was missing tokens.
  const emptyWrapperRe = new RegExp(
    `\\([\\s\\-_.,;:${s}]*${s}[\\s\\-_.,;:${s}]*\\)|` +
      `\\[[\\s\\-_.,;:${s}]*${s}[\\s\\-_.,;:${s}]*\\]|` +
      `\\{[\\s\\-_.,;:${s}]*${s}[\\s\\-_.,;:${s}]*\\}|` +
      `«[\\s\\-_.,;:${s}]*${s}[\\s\\-_.,;:${s}]*»`,
    'g',
  );
  let prev = '';
  while (prev !== text) {
    prev = text;
    text = text.replace(emptyWrapperRe, s);
  }

  // Collapse adjacent sentinels separated only by whitespace.
  text = text.replace(new RegExp(`${s}(?:\\s*${s})+`, 'g'), s);

  // Drop dangling separators inside brackets adjacent to a missing token, e.g. "(Series, \uE000)".
  text = text.replace(new RegExp(`([(\\[{«])\\s*${s}\\s*[-–—,_.;:]+\\s*`, 'g'), '$1');
  text = text.replace(new RegExp(`\\s*[-–—,_.;:]+\\s*${s}\\s*([)\\]}»])`, 'g'), '$1');

  // Collapse double separators that sandwiched a missing token (e.g. "Author - \uE000 - Title").
  text = text.replace(new RegExp(`(\\s*[-–—,_.;:]+\\s*)${s}(?:\\s*[-–—,_.;:]+\\s*)+`, 'g'), '$1');

  // Trim dangling leading/trailing separators next to a missing token at string boundaries.
  text = text.replace(new RegExp(`^[\\s\\-–—,_.;:${s}]*${s}[\\s\\-–—,_.;:${s}]*`, 'g'), '');
  text = text.replace(new RegExp(`[\\s\\-–—,_.;:${s}]*${s}[\\s\\-–—,_.;:${s}]*$`, 'g'), '');

  return text.split(s).join('').replace(/\s+/g, ' ').trim();
}

/**
 * Formats a custom output filename stem from `pattern` and `metadata`, applying optional Latin
 * transliteration and full cross-OS filename sanitization. Falls back to `fallbackStem` (or
 * `"book"`) when every token is empty or nothing OS-safe remains.
 */
export function formatBatchFilenameStem(
  pattern: string,
  metadata: BatchFilenameMetadata,
  fallbackStem: string,
  transliteration: BatchFilenameTransliteration,
): string {
  const tokenValues: Record<string, string> = {
    t: metadata.title,
    a: metadata.authors,
    s: metadata.series,
    sn: metadata.seriesNumber,
    l: metadata.language,
    st: metadata.subtitle,
  };

  const substituted = pattern.replace(TOKEN_PATTERN, (_match, rawKey: string) => {
    const value = tokenValues[rawKey.toLowerCase()] ?? '';
    return value.length > 0 ? value : EMPTY_TOKEN_SENTINEL;
  });

  const collapsed = collapseMissingTokenArtifacts(substituted);
  const maybeTransliterated =
    transliteration === 'transliterate'
      ? transliterateBatchFilenameText(collapsed, metadata.language)
      : collapsed;
  const sanitized = sanitizeBatchFilenameStem(maybeTransliterated);
  if (sanitized) return sanitized;

  const fallbackCandidate =
    transliteration === 'transliterate'
      ? transliterateBatchFilenameText(fallbackStem, metadata.language)
      : fallbackStem;
  return sanitizeBatchFilenameStem(fallbackCandidate) || 'book';
}
