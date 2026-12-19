import { beforeEach, describe, expect, it } from 'vitest';

import type { OcrImportCandidate } from '@/rpc/types';
import {
  compareNaturalPath,
  getOcrAddPagesSessionPrefs,
  resetOcrAddPagesSessionPrefs,
  resolveOcrInsertIndex,
  saveOcrAddPagesSessionPrefs,
  sortImportCandidates,
} from '@/views/ocr/ocrAddPagesOrdering';

function makeCandidate(
  relativePath: string,
  mtimeMs: number | null = 1_720_000_000_000,
): OcrImportCandidate {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return {
    id: `file:/tmp/${relativePath}`,
    kind: 'image',
    sourceKind: 'file',
    path: `/tmp/${relativePath}`,
    entry: null,
    name,
    relativePath,
    extension: 'PNG',
    mtimeMs,
    sizeBytes: 1024,
    pageCount: null,
    pdfMetadata: null,
    needsPassword: false,
    wrongPassword: false,
    ownerPassword: false,
  };
}

describe('ocrAddPagesOrdering (feature 026)', () => {
  beforeEach(() => {
    resetOcrAddPagesSessionPrefs();
  });

  it('sorts flat filenames in natural alphanumeric order (asc and desc)', () => {
    const items = [
      makeCandidate('page_10.png'),
      makeCandidate('page_2.png'),
      makeCandidate('page_1.png'),
      makeCandidate('page_100.png'),
      makeCandidate('page_003.png'),
    ];
    expect(sortImportCandidates(items, 'name', 'asc').map((i) => i.name)).toEqual([
      'page_1.png',
      'page_2.png',
      'page_003.png',
      'page_10.png',
      'page_100.png',
    ]);
    expect(sortImportCandidates(items, 'name', 'desc').map((i) => i.name)).toEqual([
      'page_100.png',
      'page_10.png',
      'page_003.png',
      'page_2.png',
      'page_1.png',
    ]);
  });

  it('compares nested subfolder paths segment-by-segment naturally', () => {
    const items = [
      makeCandidate('ch10/page_1.png'),
      makeCandidate('ch2/page_10.png'),
      makeCandidate('ch2/page_2.png'),
      makeCandidate('ch1/page_2.png'),
      makeCandidate('ch1/page_1.png'),
    ];
    expect(sortImportCandidates(items, 'name', 'asc').map((i) => i.relativePath)).toEqual([
      'ch1/page_1.png',
      'ch1/page_2.png',
      'ch2/page_2.png',
      'ch2/page_10.png',
      'ch10/page_1.png',
    ]);
  });

  it('handles huge numeric timestamps without IEEE-754 precision loss and Cyrillic names cleanly', () => {
    expect(
      compareNaturalPath('scan_20261219153000000001.png', 'scan_20261219153000000002.png'),
    ).toBeLessThan(0);
    const items = [
      makeCandidate('Сторінка_10.png'),
      makeCandidate('Сторінка_2.png'),
      makeCandidate('Сторінка_1.png'),
    ];
    expect(sortImportCandidates(items, 'name', 'asc').map((i) => i.name)).toEqual([
      'Сторінка_1.png',
      'Сторінка_2.png',
      'Сторінка_10.png',
    ]);
  });

  it('sorts by Date (asc and desc), breaks ties by Name, and keeps null timestamps last', () => {
    const items = [
      makeCandidate('b_unknown.png', null),
      makeCandidate('page_10.png', 2000),
      makeCandidate('page_2.png', 2000),
      makeCandidate('oldest.png', 1000),
      makeCandidate('a_unknown.png', null),
      makeCandidate('newest.png', 3000),
    ];
    expect(sortImportCandidates(items, 'date', 'asc').map((i) => i.name)).toEqual([
      'oldest.png',
      'page_2.png',
      'page_10.png',
      'newest.png',
      'a_unknown.png',
      'b_unknown.png',
    ]);
    expect(sortImportCandidates(items, 'date', 'desc').map((i) => i.name)).toEqual([
      'newest.png',
      'page_2.png',
      'page_10.png',
      'oldest.png',
      'a_unknown.png',
      'b_unknown.png',
    ]);
  });

  it('remembers session-sticky preferences on save and resets cleanly', () => {
    expect(getOcrAddPagesSessionPrefs()).toEqual({
      sortKey: 'name',
      sortDirection: 'asc',
      includeSubfolders: false,
    });
    saveOcrAddPagesSessionPrefs({
      sortKey: 'date',
      sortDirection: 'desc',
      includeSubfolders: true,
    });
    expect(getOcrAddPagesSessionPrefs()).toEqual({
      sortKey: 'date',
      sortDirection: 'desc',
      includeSubfolders: true,
    });
    resetOcrAddPagesSessionPrefs();
    expect(getOcrAddPagesSessionPrefs()).toEqual({
      sortKey: 'name',
      sortDirection: 'asc',
      includeSubfolders: false,
    });
  });

  it('clamps insertion placement indices accurately', () => {
    expect(resolveOcrInsertIndex({ kind: 'start' }, 5)).toBe(0);
    expect(resolveOcrInsertIndex({ kind: 'end' }, 5)).toBe(5);
    expect(resolveOcrInsertIndex({ kind: 'before', pageNumber: 1 }, 5)).toBe(0);
    expect(resolveOcrInsertIndex({ kind: 'before', pageNumber: 3 }, 5)).toBe(2);
    expect(resolveOcrInsertIndex({ kind: 'after', pageNumber: 2 }, 5)).toBe(2);
    expect(resolveOcrInsertIndex({ kind: 'after', pageNumber: 99 }, 5)).toBe(5);
    expect(resolveOcrInsertIndex({ kind: 'before', pageNumber: 2 }, 0)).toBe(0);
  });
});
