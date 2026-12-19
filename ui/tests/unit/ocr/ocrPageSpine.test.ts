import { describe, expect, it } from 'vitest';

import {
  computeDeletedOcrPages,
  computeRelativeMoveSlot,
  computeReorderedOcrPages,
  formatOcrPageNumbers,
} from '@/features/ocr/workspace/ocrPageSpine';
import type { OcrLogicalPage, OcrPageTransform } from '@/rpc/types';

function defaultTransform(): OcrPageTransform {
  return {
    rotationCw: 0,
    skewDeg: 0,
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
  };
}

function makePage(id: string, editedAreas = 0): OcrLogicalPage {
  return {
    id,
    imageEntry: `pages/${id}.png`,
    widthPx: 1000,
    heightPx: 1400,
    dpi: 300,
    sourcePage: 1,
    split: { kind: 'none', ratio: 0.5 },
    hasEmbeddedText: false,
    ignored: false,
    transform: defaultTransform(),
    cleanup: {
      backgroundNorm: false,
      despeckle: false,
      invert: false,
      brightness: 0,
      contrast: 0,
    },
    areas: Array.from({ length: editedAreas }, (_, i) => ({
      id: `${id}_a${i + 1}`,
      type: 'text',
      rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
      order: i + 1,
      language: 'auto',
      sectionTitle: false,
      applyPageCleanup: false,
      recognition: {
        text: 'Edited',
        source: 'ocr',
        detectedLang: 'eng',
        stale: false,
        userEdited: true,
        uncertainWords: [],
      },
    })),
  };
}

describe('ocrPageSpine pure helpers', () => {
  it('formats contiguous and non-contiguous 1-based page numbers compactly', () => {
    expect(formatOcrPageNumbers([])).toBe('');
    expect(formatOcrPageNumbers([3])).toBe('3');
    expect(formatOcrPageNumbers([4, 2])).toBe('2, 4');
    expect(formatOcrPageNumbers([2, 3, 4])).toBe('2–4');
    expect(formatOcrPageNumbers([5, 1, 2, 3, 7, 8])).toBe('1–3, 5, 7–8');
  });

  it('reorders single and multi-selected pages preserving relative order and computing afterPageNumber', () => {
    const pages = [makePage('p1'), makePage('p2'), makePage('p3'), makePage('p4'), makePage('p5')];

    // Move p2 & p4 after p5 (slot 5) -> [p1, p3, p5, p2, p4], afterPageNumber = 5
    const moveToEnd = computeReorderedOcrPages(pages, ['p4', 'p2'], 5);
    expect(moveToEnd.changed).toBe(true);
    expect(moveToEnd.pages.map((p) => p.id)).toEqual(['p1', 'p3', 'p5', 'p2', 'p4']);
    expect(moveToEnd.movingPageNumbers).toEqual([2, 4]);
    expect(moveToEnd.afterPageNumber).toBe(5);

    // Move p3 to beginning (slot 0) -> [p3, p1, p2, p4, p5], afterPageNumber = 0
    const moveToStart = computeReorderedOcrPages(pages, ['p3'], 0);
    expect(moveToStart.changed).toBe(true);
    expect(moveToStart.pages.map((p) => p.id)).toEqual(['p3', 'p1', 'p2', 'p4', 'p5']);
    expect(moveToStart.afterPageNumber).toBe(0);

    // No-op move (moving p2 before index 1 or 2)
    expect(computeReorderedOcrPages(pages, ['p2'], 1).changed).toBe(false);
    expect(computeReorderedOcrPages(pages, ['p2'], 2).changed).toBe(false);
  });

  it('computes relative move slots for up/down/first/last', () => {
    const pages = [makePage('p1'), makePage('p2'), makePage('p3'), makePage('p4')];
    expect(computeRelativeMoveSlot(pages, ['p1'], 'up')).toBeNull();
    expect(computeRelativeMoveSlot(pages, ['p1'], 'first')).toBeNull();
    expect(computeRelativeMoveSlot(pages, ['p4'], 'down')).toBeNull();
    expect(computeRelativeMoveSlot(pages, ['p4'], 'last')).toBeNull();

    expect(computeRelativeMoveSlot(pages, ['p2', 'p3'], 'up')).toBe(0);
    expect(computeRelativeMoveSlot(pages, ['p2', 'p3'], 'down')).toBe(4);
    expect(computeRelativeMoveSlot(pages, ['p3'], 'first')).toBe(0);
    expect(computeRelativeMoveSlot(pages, ['p2'], 'last')).toBe(4);
  });

  it('deletes selected pages safely, refuses deleting all pages, clears cover, and counts edits', () => {
    const pages = [makePage('p1', 0), makePage('p2', 2), makePage('p3', 1)];

    // Deleting all pages is disallowed
    const allBlocked = computeDeletedOcrPages(pages, ['p1', 'p2', 'p3'], 'p1', null);
    expect(allBlocked.allowed).toBe(false);

    // Deleting p2 (active + cover with 2 edited areas) selects p3 and clears cover
    const delMid = computeDeletedOcrPages(pages, ['p2'], 'p2', {
      kind: 'page',
      pageId: 'p2',
      areaId: null,
      applyPageCleanup: false,
    });
    expect(delMid.allowed).toBe(true);
    expect(delMid.pages.map((p) => p.id)).toEqual(['p1', 'p3']);
    expect(delMid.nextActivePageId).toBe('p3');
    expect(delMid.nextCover).toBeNull();
    expect(delMid.deletedPageNumbers).toEqual([2]);
    expect(delMid.editedAreaCount).toBe(2);

    // Deleting last page falls back to preceding surviving page
    const delLast = computeDeletedOcrPages(pages, ['p3'], 'p3', {
      kind: 'page',
      pageId: 'p1',
      areaId: null,
      applyPageCleanup: false,
    });
    expect(delLast.allowed).toBe(true);
    expect(delLast.nextActivePageId).toBe('p2');
    expect(delLast.nextCover?.pageId).toBe('p1');
  });
});
