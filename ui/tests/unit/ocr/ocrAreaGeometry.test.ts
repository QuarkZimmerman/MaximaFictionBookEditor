/**
 * Unit tests for Manual OCR normalized area geometry, overlap selection cycling, reading-order
 * numbering, type-transition & cover invariants, transform remapping (T031), preview URLs (T025),
 * and OCR undo/redo interleaving with Description view (T033).
 */

import { describe, expect, it } from 'vitest';

import { ocrRenderUrl } from '@/features/ocr/ocrPreviewUrls';
import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import {
  MIN_AREA_SIZE,
  areasAtPoint,
  changeAreaType,
  clampDrawRectAgainstObstacles,
  clampMoveRectAgainstObstacles,
  clampRect,
  clampResizeRectAgainstObstacles,
  createArea,
  cropAreas,
  deleteArea,
  hitTestAreas,
  moveAreaOrder,
  moveRect,
  pointInsideRect,
  rectFromPoints,
  rectsOverlap,
  reindexReadingOrder,
  resizeRect,
  rotateArea180,
  rotateArea90Ccw,
  rotateArea90Cw,
  splitAreas,
  unsplitAreas,
} from '@/features/ocr/workspace/ocrAreaGeometry';
import { ocrUndoControllerFor } from '@/features/ocr/workspace/ocrUndoAdapter';
import { actions, createAppStore } from '@/model/store';
import { UndoCoordinator } from '@/model/undo';
import type {
  OcrAreaRecognition,
  OcrCoverTarget,
  OcrPageArea,
  OcrProjectDocument,
  ViewId,
} from '@/rpc/types';

function makeRecognition(overrides: Partial<OcrAreaRecognition> = {}): OcrAreaRecognition {
  return {
    text: 'Recognized paragraph text.',
    source: 'ocr',
    detectedLang: 'en',
    userEdited: true,
    stale: false,
    uncertainWords: [{ start: 0, end: 10, conf: 62 }],
    ...overrides,
  };
}

function makeArea(overrides: Partial<OcrPageArea> = {}): OcrPageArea {
  return {
    id: 'a_1',
    type: 'text',
    rect: { x: 0.1, y: 0.2, w: 0.4, h: 0.3 },
    order: 1,
    language: 'auto',
    sectionTitle: false,
    applyPageCleanup: false,
    recognition: null,
    ...overrides,
  };
}

function makeProject(areas: OcrPageArea[] = []): OcrProjectDocument {
  return {
    schemaVersion: 1,
    sourceFileName: 'Scan.pdf',
    sourcePageCount: 2,
    pages: [
      {
        id: 'lp_1',
        sourcePage: 1,
        split: { kind: 'none', ratio: 0.5 },
        transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
        },
        ignored: false,
        hasEmbeddedText: false,
        areas,
      },
      {
        id: 'lp_2',
        sourcePage: 2,
        split: { kind: 'none', ratio: 0.5 },
        transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
        },
        ignored: false,
        hasEmbeddedText: false,
        areas: [],
      },
    ],
    cover: null,
    descriptionXml: '<description/>',
  };
}

describe('ocrAreaGeometry: clamping, drawing, moving, and resizing', () => {
  it('clamps rects inside [0..1] while enforcing minimum width/height >= 0.005', () => {
    expect(clampRect({ x: -0.2, y: -0.5, w: 0.001, h: 0.002 })).toEqual({
      x: 0,
      y: 0,
      w: MIN_AREA_SIZE,
      h: MIN_AREA_SIZE,
    });

    const pushed = clampRect({ x: 0.9, y: 0.85, w: 0.4, h: 0.5 });
    expect(pushed.x).toBeCloseTo(0.6, 6);
    expect(pushed.y).toBeCloseTo(0.5, 6);
    expect(pushed.x + pushed.w).toBeLessThanOrEqual(1 + 1e-9);
    expect(pushed.y + pushed.h).toBeLessThanOrEqual(1 + 1e-9);

    const oversize = clampRect({ x: 0.3, y: 0.3, w: 2, h: 3 });
    expect(oversize).toEqual({ x: 0, y: 0, w: 1, h: 1 });
  });

  it('builds rects from drag points in any direction and rejects drags smaller than minSize', () => {
    expect(rectFromPoints(0.2, 0.2, 0.201, 0.201)).toBeNull();
    const reversed = rectFromPoints(0.7, 0.8, 0.2, 0.3);
    expect(reversed).not.toBeNull();
    expect(reversed!.x).toBeCloseTo(0.2, 6);
    expect(reversed!.y).toBeCloseTo(0.3, 6);
    expect(reversed!.w).toBeCloseTo(0.5, 6);
    expect(reversed!.h).toBeCloseTo(0.5, 6);
  });

  it('moves rects without changing dimensions and clamps against canvas edges', () => {
    const moved = moveRect({ x: 0.7, y: 0.7, w: 0.25, h: 0.2 }, 0.5, -1.0);
    expect(moved.x).toBeCloseTo(0.75, 6);
    expect(moved.y).toBeCloseTo(0, 6);
    expect(moved.w).toBeCloseTo(0.25, 6);
    expect(moved.h).toBeCloseTo(0.2, 6);
  });

  it('resizes across all 8 handles while respecting bounds and MIN_AREA_SIZE', () => {
    const base = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
    const nw = resizeRect(base, 'nw', 0.1, 0.1);
    expect(nw.x).toBeCloseTo(0.3, 6);
    expect(nw.y).toBeCloseTo(0.3, 6);
    expect(nw.w).toBeCloseTo(0.3, 6);
    expect(nw.h).toBeCloseTo(0.3, 6);

    // Dragging west handle past east edge clamps cleanly at MIN_AREA_SIZE
    const collapsed = resizeRect(base, 'w', 0.9, 0);
    expect(collapsed.w).toBeCloseTo(MIN_AREA_SIZE, 6);
    expect(collapsed.x + collapsed.w).toBeCloseTo(0.6, 6);

    const se = resizeRect(base, 'se', 1.0, 1.0);
    expect(se.x).toBeCloseTo(0.2, 6);
    expect(se.y).toBeCloseTo(0.2, 6);
    expect(se.w).toBeCloseTo(0.8, 6);
    expect(se.h).toBeCloseTo(0.8, 6);
  });

  it('prevents overlapping content areas during draw, move, and resize while allowing flush edges', () => {
    const neighbor = { x: 0.1, y: 0.5, w: 0.8, h: 0.3 };

    // Starting a draw strictly inside a content area is rejected; starting on its edge is allowed.
    expect(pointInsideRect(0.5, 0.6, neighbor)).toBe(true);
    expect(pointInsideRect(0.5, 0.5, neighbor)).toBe(false);
    expect(clampDrawRectAgainstObstacles(0.5, 0.6, 0.9, 0.9, [neighbor])).toBeNull();

    // Drawing downward across neighbor stops flush at neighbor.y (0.5).
    const drawn = clampDrawRectAgainstObstacles(0.2, 0.1, 0.7, 0.7, [neighbor]);
    expect(drawn).not.toBeNull();
    expect(drawn!.y + drawn!.h).toBeCloseTo(0.5, 6);
    expect(rectsOverlap(drawn!, neighbor)).toBe(false);

    // Drawing with empty obstacles (Ignored area) freely overlaps neighbor.
    const ignoredMask = clampDrawRectAgainstObstacles(0.2, 0.55, 0.4, 0.65, []);
    expect(ignoredMask).not.toBeNull();
    expect(rectsOverlap(ignoredMask!, neighbor)).toBe(true);

    // Resizing bottom edge of an area above neighbor stops flush at neighbor.y.
    const upper = { x: 0.1, y: 0.1, w: 0.8, h: 0.3 };
    const resizedS = clampResizeRectAgainstObstacles(upper, 's', 0, 0.25, [neighbor]);
    expect(resizedS.y + resizedS.h).toBeCloseTo(0.5, 6);
    expect(rectsOverlap(resizedS, neighbor)).toBe(false);

    // Resizing corner handle stops flush against a diagonal obstacle without penetrating it.
    const diagObs = { x: 0.5, y: 0.45, w: 0.3, h: 0.3 };
    const small = { x: 0.1, y: 0.1, w: 0.3, h: 0.3 };
    const resizedSe = clampResizeRectAgainstObstacles(small, 'se', 0.3, 0.1, [diagObs]);
    expect(rectsOverlap(resizedSe, diagObs)).toBe(false);
    expect(resizedSe.y + resizedSe.h).toBeCloseTo(0.45, 6);

    // Moving upper downward stops flush on top of neighbor while still sliding horizontally.
    const targetMove = moveRect(upper, 0.05, 0.2);
    const clampedMove = clampMoveRectAgainstObstacles(upper, targetMove, [neighbor]);
    expect(clampedMove.x).toBeCloseTo(0.15, 6);
    expect(clampedMove.y + clampedMove.h).toBeCloseTo(0.5, 6);
    expect(rectsOverlap(clampedMove, neighbor)).toBe(false);

    // Moving a small box directly to open space past an obstacle lands cleanly without overlap.
    const smallBox = { x: 0.1, y: 0.1, w: 0.15, h: 0.1 };
    const clearTarget = { x: 0.1, y: 0.85, w: 0.15, h: 0.1 };
    expect(clampMoveRectAgainstObstacles(smallBox, clearTarget, [neighbor])).toEqual(clearTarget);
  });
});

describe('ocrAreaGeometry: hit testing and overlap selection cycling', () => {
  it('prefers smaller nested boxes first and cycles deterministically through overlapping hits', () => {
    const outer = makeArea({ id: 'outer', rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, order: 1 });
    const middle = makeArea({ id: 'middle', rect: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 }, order: 2 });
    const inner = makeArea({
      id: 'inner',
      type: 'ignored',
      rect: { x: 0.25, y: 0.25, w: 0.1, h: 0.1 },
      order: 0,
    });
    const list = [outer, middle, inner];

    expect(areasAtPoint(list, 0.3, 0.3).map((a) => a.id)).toEqual(['inner', 'middle', 'outer']);
    expect(hitTestAreas(list, 0.01, 0.01)).toBeNull();
    expect(hitTestAreas(list, 0.3, 0.3, null)?.id).toBe('inner');
    expect(hitTestAreas(list, 0.3, 0.3, 'inner')?.id).toBe('middle');
    expect(hitTestAreas(list, 0.3, 0.3, 'middle')?.id).toBe('outer');
    expect(hitTestAreas(list, 0.3, 0.3, 'outer')?.id).toBe('inner');
  });
});

describe('ocrAreaGeometry: reading order, type invariants, and cover cleanup', () => {
  it('maintains contiguous reading order 1..K for non-ignored areas and 0 for ignored', () => {
    const a1 = makeArea({ id: 'a_1', type: 'text', order: 5 });
    const a2 = makeArea({ id: 'a_2', type: 'ignored', order: 99 });
    const a3 = makeArea({ id: 'a_3', type: 'notes', order: 2 });
    const a4 = makeArea({ id: 'a_4', type: 'image', order: 0 });

    const reindexed = reindexReadingOrder([a1, a2, a3, a4]);
    expect(reindexed.map((a) => ({ id: a.id, order: a.order }))).toEqual([
      { id: 'a_3', order: 1 },
      { id: 'a_1', order: 2 },
      { id: 'a_4', order: 3 },
      { id: 'a_2', order: 0 },
    ]);

    const movedUp = moveAreaOrder(reindexed, 'a_4', 'up');
    expect(movedUp.map((a) => ({ id: a.id, order: a.order }))).toEqual([
      { id: 'a_3', order: 1 },
      { id: 'a_4', order: 2 },
      { id: 'a_1', order: 3 },
      { id: 'a_2', order: 0 },
    ]);

    const movedDown = moveAreaOrder(movedUp, 'a_3', 'down');
    expect(movedDown.map((a) => ({ id: a.id, order: a.order }))).toEqual([
      { id: 'a_4', order: 1 },
      { id: 'a_3', order: 2 },
      { id: 'a_1', order: 3 },
      { id: 'a_2', order: 0 },
    ]);
  });

  it('enforces all data-model.md type-change invariants and single-cover cleanup', () => {
    const rec = makeRecognition();
    const textArea = makeArea({
      id: 'a_1',
      type: 'text',
      order: 1,
      language: 'rus',
      sectionTitle: true,
      recognition: rec,
    });
    const imgArea = makeArea({
      id: 'a_2',
      type: 'image',
      order: 2,
      language: '',
      applyPageCleanup: true,
    });
    const cover: OcrCoverTarget = {
      kind: 'area',
      pageId: 'lp_1',
      areaId: 'a_2',
      applyPageCleanup: true,
    };

    // Text -> Notes: clears sectionTitle, preserves language & recognition
    const toNotes = changeAreaType([textArea, imgArea], 'a_1', 'notes', cover, 'lp_1');
    const notesArea = toNotes.areas.find((a) => a.id === 'a_1')!;
    expect(notesArea.type).toBe('notes');
    expect(notesArea.sectionTitle).toBe(false);
    expect(notesArea.language).toBe('rus');
    expect(notesArea.recognition).toBe(rec);
    expect(toNotes.cover).toEqual(cover);

    // Notes -> Ignored: clears language & recognition, sets order = 0, collapses remaining order to 1
    const toIgnored = changeAreaType(toNotes.areas, 'a_1', 'ignored', toNotes.cover, 'lp_1');
    const ignoredArea = toIgnored.areas.find((a) => a.id === 'a_1')!;
    expect(ignoredArea.order).toBe(0);
    expect(ignoredArea.language).toBe('');
    expect(ignoredArea.recognition).toBeNull();
    expect(toIgnored.areas.find((a) => a.id === 'a_2')!.order).toBe(1);

    // Covered Image -> Text: clears applyPageCleanup, restores language='auto', clears project cover!
    const coverToText = changeAreaType(toIgnored.areas, 'a_2', 'text', toIgnored.cover, 'lp_1');
    const converted = coverToText.areas.find((a) => a.id === 'a_2')!;
    expect(converted.type).toBe('text');
    expect(converted.applyPageCleanup).toBe(false);
    expect(converted.language).toBe('auto');
    expect(coverToText.cover).toBeNull();

    // Deleting a covered image area clears cover and reindexes remaining areas
    const del = deleteArea([textArea, imgArea], 'a_2', cover, 'lp_1');
    expect(del.areas.map((a) => a.id)).toEqual(['a_1']);
    expect(del.cover).toBeNull();

    // createArea sets sane defaults
    const createdImg = createArea({
      id: 'a_9',
      type: 'image',
      rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      existingAreas: [textArea],
    });
    expect(createdImg.order).toBe(2);
    expect(createdImg.language).toBe('');
    expect(createdImg.applyPageCleanup).toBe(false);
  });

  it('inserts un-ignored areas at their spatial reading-order slot rather than appending at the end', () => {
    const header = makeArea({
      id: 'header',
      type: 'ignored',
      rect: { x: 0.2, y: 0.04, w: 0.6, h: 0.03 },
      order: 0,
      language: '',
    });
    const body1 = makeArea({
      id: 'body1',
      type: 'text',
      rect: { x: 0.1, y: 0.12, w: 0.8, h: 0.3 },
      order: 1,
    });
    const middle = makeArea({
      id: 'middle',
      type: 'ignored',
      rect: { x: 0.1, y: 0.46, w: 0.8, h: 0.08 },
      order: 0,
      language: '',
    });
    const body2 = makeArea({
      id: 'body2',
      type: 'text',
      rect: { x: 0.1, y: 0.58, w: 0.8, h: 0.28 },
      order: 2,
    });
    const footer = makeArea({
      id: 'footer',
      type: 'ignored',
      rect: { x: 0.4, y: 0.92, w: 0.2, h: 0.03 },
      order: 0,
      language: '',
    });

    // Un-ignoring top-of-page header gives it #1 and shifts body1 -> #2, body2 -> #3.
    const afterHeader = changeAreaType(
      [body1, body2, header, middle, footer],
      'header',
      'text',
      null,
      'lp_1',
    );
    expect(
      afterHeader.areas
        .filter((a) => a.type !== 'ignored')
        .map((a) => ({ id: a.id, order: a.order })),
    ).toEqual([
      { id: 'header', order: 1 },
      { id: 'body1', order: 2 },
      { id: 'body2', order: 3 },
    ]);

    // Un-ignoring middle inserts between body1 and body2.
    const afterMiddle = changeAreaType(afterHeader.areas, 'middle', 'text', null, 'lp_1');
    expect(
      afterMiddle.areas
        .filter((a) => a.type !== 'ignored')
        .map((a) => ({ id: a.id, order: a.order })),
    ).toEqual([
      { id: 'header', order: 1 },
      { id: 'body1', order: 2 },
      { id: 'middle', order: 3 },
      { id: 'body2', order: 4 },
    ]);

    // Un-ignoring bottom footer places it last (#5).
    const afterFooter = changeAreaType(afterMiddle.areas, 'footer', 'notes', null, 'lp_1');
    expect(
      afterFooter.areas
        .filter((a) => a.type !== 'ignored')
        .map((a) => ({ id: a.id, order: a.order })),
    ).toEqual([
      { id: 'header', order: 1 },
      { id: 'body1', order: 2 },
      { id: 'middle', order: 3 },
      { id: 'body2', order: 4 },
      { id: 'footer', order: 5 },
    ]);
  });
});

describe('ocrAreaGeometry: rotation, crop, split, and unsplit remapping', () => {
  it('rotates rects accurately by 90° CW, 90° CCW, and 180° and marks recognition stale without erasing edits', () => {
    const area = makeArea({
      rect: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
      recognition: makeRecognition({ stale: false, userEdited: true }),
    });

    const cw = rotateArea90Cw(area);
    expect(cw.rect.x).toBeCloseTo(1 - (0.2 + 0.4), 6);
    expect(cw.rect.y).toBeCloseTo(0.1, 6);
    expect(cw.rect.w).toBeCloseTo(0.4, 6);
    expect(cw.rect.h).toBeCloseTo(0.3, 6);
    expect(cw.recognition?.stale).toBe(true);
    expect(cw.recognition?.text).toBe('Recognized paragraph text.');
    expect(cw.recognition?.userEdited).toBe(true);

    // 4 × 90° CW returns to original rect
    const roundTrip = rotateArea90Cw(rotateArea90Cw(rotateArea90Cw(cw)));
    expect(roundTrip.rect.x).toBeCloseTo(area.rect.x, 6);
    expect(roundTrip.rect.y).toBeCloseTo(area.rect.y, 6);
    expect(roundTrip.rect.w).toBeCloseTo(area.rect.w, 6);
    expect(roundTrip.rect.h).toBeCloseTo(area.rect.h, 6);

    const ccw = rotateArea90Ccw(cw);
    expect(ccw.rect.x).toBeCloseTo(area.rect.x, 6);
    expect(ccw.rect.y).toBeCloseTo(area.rect.y, 6);

    const r180 = rotateArea180(area);
    expect(r180.rect.x).toBeCloseTo(1 - (0.1 + 0.3), 6);
    expect(r180.rect.y).toBeCloseTo(1 - (0.2 + 0.4), 6);
    expect(r180.rect.w).toBeCloseTo(0.3, 6);
    expect(r180.rect.h).toBeCloseTo(0.4, 6);
  });

  it('crops areas, drops outside boxes (clearing cover), and marks only clipped recognitions stale', () => {
    const inside = makeArea({
      id: 'inside',
      rect: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 },
      order: 1,
      recognition: makeRecognition({ stale: false }),
    });
    const clipped = makeArea({
      id: 'clipped',
      rect: { x: 0.05, y: 0.3, w: 0.3, h: 0.2 },
      order: 2,
      recognition: makeRecognition({ stale: false }),
    });
    const outsideCover = makeArea({
      id: 'outside',
      type: 'image',
      rect: { x: 0.0, y: 0.0, w: 0.08, h: 0.08 },
      order: 3,
      language: '',
    });
    const cover: OcrCoverTarget = {
      kind: 'area',
      pageId: 'lp_1',
      areaId: 'outside',
      applyPageCleanup: false,
    };

    const res = cropAreas(
      [inside, clipped, outsideCover],
      { left: 0.1, top: 0.1, right: 0.1, bottom: 0.1 },
      cover,
      'lp_1',
    );
    expect(res.areas.map((a) => a.id)).toEqual(['inside', 'clipped']);
    expect(res.cover).toBeNull();

    const insideOut = res.areas.find((a) => a.id === 'inside')!;
    expect(insideOut.rect.x).toBeCloseTo(0.1 / 0.8, 6);
    expect(insideOut.rect.w).toBeCloseTo(0.4 / 0.8, 6);
    expect(insideOut.recognition?.stale).toBe(false);

    const clippedOut = res.areas.find((a) => a.id === 'clipped')!;
    expect(clippedOut.rect.x).toBeCloseTo(0, 6);
    expect(clippedOut.rect.w).toBeCloseTo(0.25 / 0.8, 6);
    expect(clippedOut.recognition?.stale).toBe(true);
    expect(clippedOut.recognition?.text).toBe('Recognized paragraph text.');
  });

  it('splits straddling areas into both halves with unique IDs and unsplit remaps them cleanly', () => {
    const straddling = makeArea({
      id: 'a_1',
      rect: { x: 0.3, y: 0.1, w: 0.4, h: 0.5 },
      order: 1,
      recognition: makeRecognition({ stale: false }),
    });
    let seq = 10;
    const { first, second } = splitAreas([straddling], 'vertical', 0.5, () => `a_${seq++}`);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]!.id).toBe('a_1');
    expect(second[0]!.id).toBe('a_10');
    expect(first[0]!.rect.x).toBeCloseTo(0.6, 6);
    expect(first[0]!.rect.w).toBeCloseTo(0.4, 6);
    expect(second[0]!.rect.x).toBeCloseTo(0, 6);
    expect(second[0]!.rect.w).toBeCloseTo(0.4, 6);
    expect(first[0]!.recognition?.stale).toBe(true);
    expect(second[0]!.recognition?.stale).toBe(true);

    const merged = unsplitAreas(first, 'verticalLeft', second, 'verticalRight', 0.5);
    expect(merged).toHaveLength(2);
    expect(merged[0]!.rect.x).toBeCloseTo(0.3, 6);
    expect(merged[0]!.rect.w).toBeCloseTo(0.2, 6);
    expect(merged[1]!.rect.x).toBeCloseTo(0.5, 6);
    expect(merged[1]!.rect.w).toBeCloseTo(0.2, 6);
  });
});

describe('ocrPreviewUrls & ocrUndoAdapter', () => {
  it('builds authenticated /ocr-project/:sessionId/render URLs with rev, dpi, and cleanup', () => {
    const thumb = ocrRenderUrl('ocr_1', 'lp_5a', 'thumb', 3, { baseUrl: './' });
    expect(thumb).toContain('./ocr-project/ocr_1/render?');
    expect(thumb).toContain('pageId=lp_5a');
    expect(thumb).toContain('kind=thumb');
    expect(thumb).toContain('rev=3');

    const page = ocrRenderUrl('ocr_1', 'lp_1', 'page', 7, {
      dpi: 200,
      cleanup: false,
      baseUrl: '/',
    });
    expect(page).toContain('/ocr-project/ocr_1/render?');
    expect(page).toContain('dpi=200');
    expect(page).toContain('cleanup=0');
    expect(page).toContain('rev=7');
  });

  it('records and replays OCR snapshots interleaved with Description edits via UndoCoordinator', () => {
    const project = makeProject();
    const uiState = createOcrUiState({
      sessionId: 'ocr_1',
      docId: 'doc_1',
      project,
      fb2TreeWasVisible: true,
    });
    const store = createAppStore({
      editorMode: 'ocr',
      activeView: 'page',
      ocrState: uiState,
    });
    const undo = new UndoCoordinator({
      activateView: (view) => {
        if (view === 'page' || view === 'description') {
          store.setState({ activeView: view as ViewId });
        }
      },
    });
    const ocrUndo = ocrUndoControllerFor(store, undo);

    // Record a Description mock adapter to test cross-view interleaving
    let descValue = 'Before';
    undo.registerView('description', {
      undo: () => {
        descValue = 'Before';
        return true;
      },
      redo: () => {
        descValue = 'After';
        return true;
      },
      canUndo: true,
      canRedo: false,
    });

    // Step 1: OCR page edit
    const before = ocrUndo.capture()!;
    const added = makeArea({ id: 'a_1' });
    const nextProject: OcrProjectDocument = {
      ...project,
      pages: [{ ...project.pages[0]!, areas: [added] }, project.pages[1]!],
    };
    actions.updateOcrState(store, {
      project: nextProject,
      selectedAreaId: 'a_1',
      modified: true,
    });
    const after = ocrUndo.capture()!;
    ocrUndo.record('Add Text Area', before, after, ['lp_1']);

    // Step 2: Description edit
    expect(descValue).toBe('Before');
    store.setState({ activeView: 'description' });
    undo.boundary('description');
    descValue = 'After';
    undo.record('description', 'Edit Book Title');

    // Undo #1 restores Description
    expect(undo.undo()).toBe(true);
    expect(descValue).toBe('Before');
    expect(store.getState().activeView).toBe('description');
    expect(store.getState().ocrState?.project.pages[0]!.areas).toHaveLength(1);

    // Undo #2 switches back to 'page' and restores OCR snapshot (and bumps render rev)
    expect(undo.undo()).toBe(true);
    expect(store.getState().activeView).toBe('page');
    expect(store.getState().ocrState?.project.pages[0]!.areas).toHaveLength(0);
    expect(store.getState().ocrState?.renderRevisionByPage.lp_1).toBe(1);

    // Redo #1 re-applies OCR snapshot
    expect(undo.redo()).toBe(true);
    expect(store.getState().ocrState?.project.pages[0]!.areas).toHaveLength(1);
    expect(store.getState().ocrState?.selectedAreaId).toBe('a_1');
  });
});
