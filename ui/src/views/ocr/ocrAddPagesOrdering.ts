/**
 * Pure deterministic Name (natural alphanumeric) and Date comparators plus session-sticky
 * (non-persistent) preferences for the unified Manual OCR **Add Pages** dialog
 * (feature 026, T014; data-model.md §2.2, §3.2, §3.3; FR-005, FR-006).
 */

import type { OcrImportCandidate } from '@/rpc/types';

export type OcrAddPagesSortKey = 'name' | 'date';
export type OcrAddPagesSortDirection = 'asc' | 'desc';

export type OcrInsertPlacement =
  | { kind: 'end' }
  | { kind: 'start' }
  | { kind: 'before'; pageNumber: number }
  | { kind: 'after'; pageNumber: number };

export interface OcrAddPagesSessionPrefs {
  sortKey: OcrAddPagesSortKey;
  sortDirection: OcrAddPagesSortDirection;
  includeSubfolders: boolean;
}

const DEFAULT_SESSION_PREFS: Readonly<OcrAddPagesSessionPrefs> = {
  sortKey: 'name',
  sortDirection: 'asc',
  includeSubfolders: false,
};

let sessionPrefs: OcrAddPagesSessionPrefs = { ...DEFAULT_SESSION_PREFS };

/** Returns a snapshot of the session-sticky Add Pages dialog preferences (FR-005, FR-006). */
export function getOcrAddPagesSessionPrefs(): OcrAddPagesSessionPrefs {
  return { ...sessionPrefs };
}

/** Updates session-sticky preferences — called ONLY when the user confirms Add Pages. */
export function saveOcrAddPagesSessionPrefs(next: OcrAddPagesSessionPrefs): void {
  sessionPrefs = {
    sortKey: next.sortKey === 'date' ? 'date' : 'name',
    sortDirection: next.sortDirection === 'desc' ? 'desc' : 'asc',
    includeSubfolders: Boolean(next.includeSubfolders),
  };
}

/** Test-only helper to reset in-memory session preferences back to startup defaults. */
export function resetOcrAddPagesSessionPrefs(): void {
  sessionPrefs = { ...DEFAULT_SESSION_PREFS };
}

/** Computes a clamped 0-based insertion index from a user placement choice (data-model.md §3.3). */
export function resolveOcrInsertIndex(
  placement: OcrInsertPlacement,
  existingPageCount: number,
): number {
  const count = Math.max(0, Math.floor(existingPageCount));
  if (count === 0) return 0;
  switch (placement.kind) {
    case 'start':
      return 0;
    case 'end':
      return count;
    case 'before':
      return Math.max(0, Math.min(count, Math.floor(placement.pageNumber) - 1));
    case 'after':
      return Math.max(0, Math.min(count, Math.floor(placement.pageNumber)));
  }
}

type NaturalToken = { digits: true; raw: string; trimmed: string } | { digits: false; raw: string };

const textCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

function tokenizeNaturalSegment(segment: string): NaturalToken[] {
  const tokens: NaturalToken[] = [];
  let i = 0;
  while (i < segment.length) {
    const code = segment.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    let j = i + 1;
    while (j < segment.length) {
      const c = segment.charCodeAt(j);
      if ((c >= 48 && c <= 57) !== isDigit) break;
      j += 1;
    }
    const raw = segment.slice(i, j);
    if (isDigit) {
      const trimmed = raw.replace(/^0+/, '') || '0';
      tokens.push({ digits: true, raw, trimmed });
    } else {
      tokens.push({ digits: false, raw });
    }
    i = j;
  }
  return tokens;
}

function compareNaturalSegment(a: string, b: string): number {
  if (a === b) return 0;
  const ta = tokenizeNaturalSegment(a);
  const tb = tokenizeNaturalSegment(b);
  const len = Math.min(ta.length, tb.length);
  for (let i = 0; i < len; i += 1) {
    const xa = ta[i]!;
    const xb = tb[i]!;
    if (xa.digits && xb.digits) {
      // Arbitrary-length numeric compare without IEEE-754 integer overflow.
      if (xa.trimmed.length !== xb.trimmed.length) {
        return xa.trimmed.length - xb.trimmed.length;
      }
      if (xa.trimmed !== xb.trimmed) {
        return xa.trimmed < xb.trimmed ? -1 : 1;
      }
      if (xa.raw.length !== xb.raw.length) {
        return xa.raw.length - xb.raw.length;
      }
      continue;
    }
    if (xa.digits !== xb.digits) {
      return xa.digits ? -1 : 1;
    }
    const ci = textCollator.compare(xa.raw, xb.raw);
    if (ci !== 0) return ci;
    if (xa.raw !== xb.raw) {
      return xa.raw < xb.raw ? -1 : 1;
    }
  }
  return ta.length - tb.length;
}

/**
 * Compares two candidate relative paths segment-by-segment using natural alphanumeric ordering
 * so `ch1/page_2.png` < `ch1/page_10.png` < `ch2/page_1.png` (data-model.md §3.2).
 */
export function compareNaturalPath(aPath: string, bPath: string): number {
  if (aPath === bPath) return 0;
  const sa = aPath.replace(/\\/g, '/').split('/');
  const sb = bPath.replace(/\\/g, '/').split('/');
  const len = Math.min(sa.length, sb.length);
  for (let i = 0; i < len; i += 1) {
    const cmp = compareNaturalSegment(sa[i]!, sb[i]!);
    if (cmp !== 0) return cmp;
  }
  return sa.length - sb.length;
}

export function compareImportCandidatesByName(
  a: Pick<OcrImportCandidate, 'id' | 'relativePath' | 'name'>,
  b: Pick<OcrImportCandidate, 'id' | 'relativePath' | 'name'>,
  direction: OcrAddPagesSortDirection = 'asc',
): number {
  const pathCmp = compareNaturalPath(a.relativePath || a.name, b.relativePath || b.name);
  if (pathCmp !== 0) {
    return direction === 'desc' ? -pathCmp : pathCmp;
  }
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

export function compareImportCandidatesByDate(
  a: Pick<OcrImportCandidate, 'id' | 'relativePath' | 'name' | 'mtimeMs'>,
  b: Pick<OcrImportCandidate, 'id' | 'relativePath' | 'name' | 'mtimeMs'>,
  direction: OcrAddPagesSortDirection = 'asc',
): number {
  const aHas = typeof a.mtimeMs === 'number' && Number.isFinite(a.mtimeMs);
  const bHas = typeof b.mtimeMs === 'number' && Number.isFinite(b.mtimeMs);
  // Entries without a valid timestamp always sort last (in both Asc and Desc) ordered by Name.
  if (aHas !== bHas) {
    return aHas ? -1 : 1;
  }
  if (aHas && bHas && a.mtimeMs !== b.mtimeMs) {
    const diff = (a.mtimeMs as number) - (b.mtimeMs as number);
    return direction === 'desc' ? -diff : diff;
  }
  return compareImportCandidatesByName(a, b, 'asc');
}

export function sortImportCandidates<T extends OcrImportCandidate>(
  items: readonly T[],
  sortKey: OcrAddPagesSortKey,
  direction: OcrAddPagesSortDirection,
): T[] {
  const copy = [...items];
  if (sortKey === 'date') {
    copy.sort((a, b) => compareImportCandidatesByDate(a, b, direction));
  } else {
    copy.sort((a, b) => compareImportCandidatesByName(a, b, direction));
  }
  return copy;
}
