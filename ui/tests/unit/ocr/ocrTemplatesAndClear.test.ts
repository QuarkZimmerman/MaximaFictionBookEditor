/**
 * Unit tests for Manual OCR fire-and-forget area templates, 1-based page scope math,
 * scoped Clear Areas with edited-text detection & single-step Undo, uncertain-word span editing,
 * and Generate FB2 project summary (feature 025, T056; FR-015, FR-016, FR-017, FR-021, FR-027).
 */

import { describe, expect, it } from 'vitest';

import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import {
  adjustUncertainWordsAfterEdit,
  applyTemplateToPages,
  captureTemplateFromPage,
  clearAreasOnPages,
  resolvePageScope,
  summarizeOcrProjectForGenerate,
} from '@/features/ocr/workspace/ocrTemplatesHelper';
import { ocrUndoControllerFor } from '@/features/ocr/workspace/ocrUndoAdapter';
import { actions, createAppStore } from '@/model/store';
import { UndoCoordinator } from '@/model/undo';
import type {
  OcrAreaRecognition,
  OcrAreaTemplate,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
} from '@/rpc/types';

function makeRecognition(overrides: Partial<OcrAreaRecognition> = {}): OcrAreaRecognition {
  return {
    text: 'Recognized sample paragraph.',
    source: 'ocr',
    detectedLang: 'en',
    userEdited: false,
    stale: false,
    uncertainWords: [{ start: 11, end: 17, conf: 58 }],
    ...overrides,
  };
}

function makeArea(id: string, overrides: Partial<OcrPageArea> = {}): OcrPageArea {
  return {
    id,
    type: 'text',
    rect: { x: 0.1, y: 0.15, w: 0.8, h: 0.7 },
    order: 1,
    language: 'auto',
    sectionTitle: false,
    applyPageCleanup: false,
    recognition: null,
    ...overrides,
  };
}

function makePage(index1Based: number, overrides: Partial<OcrLogicalPage> = {}): OcrLogicalPage {
  return {
    id: `lp_${index1Based}`,
    sourcePage: index1Based,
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
    ...overrides,
  };
}

function makeProject(pageCount: number): OcrProjectDocument {
  const pages: OcrLogicalPage[] = [];
  for (let i = 1; i <= pageCount; i += 1) {
    pages.push(makePage(i));
  }
  return {
    schemaVersion: 1,
    sourceFileName: 'BookScan.pdf',
    sourcePageCount: pageCount,
    pages,
    cover: null,
    descriptionXml: '<description/>',
  };
}

function makeTemplate(overrides: Partial<OcrAreaTemplate> = {}): OcrAreaTemplate {
  return {
    id: 'tpl_odd_body',
    name: 'Odd Body + Header',
    updatedAt: '2026-12-16T12:00:00Z',
    areas: [
      {
        type: 'text',
        rect: { x: 0.12, y: 0.1, w: 0.78, h: 0.75 },
      },
      {
        type: 'text',
        semanticRole: 'note',
        rect: { x: 0.12, y: 0.86, w: 0.78, h: 0.08 },
      },
      {
        type: 'ignored',
        rect: { x: 0.1, y: 0.02, w: 0.8, h: 0.05 },
      },
    ],
    ...overrides,
  };
}

describe('resolvePageScope: 1-based scope math and Ignored / full-page Cover skipping', () => {
  it('resolves current, selected, all, range, odd (all & bounded), and even (all & bounded)', () => {
    const pages = makeProject(10).pages;
    const ids = (list: readonly OcrLogicalPage[]) => list.map((p) => p.id);

    expect(ids(resolvePageScope(pages, { kind: 'current' }, 'lp_4', ['lp_4']))).toEqual(['lp_4']);

    // Selected preserves project order even when selectedPageIds is out of order
    expect(
      ids(resolvePageScope(pages, { kind: 'selected' }, 'lp_5', ['lp_7', 'lp_2', 'lp_5'])),
    ).toEqual(['lp_2', 'lp_5', 'lp_7']);

    expect(ids(resolvePageScope(pages, { kind: 'all' }, 'lp_1', ['lp_1']))).toHaveLength(10);

    expect(
      ids(resolvePageScope(pages, { kind: 'range', fromPage: 3, toPage: 6 }, 'lp_1', ['lp_1'])),
    ).toEqual(['lp_3', 'lp_4', 'lp_5', 'lp_6']);

    // Clamps out-of-range end cleanly, returns [] on inverted range
    expect(
      ids(resolvePageScope(pages, { kind: 'range', fromPage: 8, toPage: 99 }, 'lp_1', ['lp_1'])),
    ).toEqual(['lp_8', 'lp_9', 'lp_10']);
    expect(
      ids(resolvePageScope(pages, { kind: 'range', fromPage: 7, toPage: 3 }, 'lp_1', ['lp_1'])),
    ).toEqual([]);

    // Odd: unbounded and bounded M..N
    expect(ids(resolvePageScope(pages, { kind: 'odd' }, 'lp_1', ['lp_1']))).toEqual([
      'lp_1',
      'lp_3',
      'lp_5',
      'lp_7',
      'lp_9',
    ]);
    expect(
      ids(resolvePageScope(pages, { kind: 'odd', fromPage: 3, toPage: 9 }, 'lp_1', ['lp_1'])),
    ).toEqual(['lp_3', 'lp_5', 'lp_7', 'lp_9']);

    // Even: unbounded and bounded M..N
    expect(ids(resolvePageScope(pages, { kind: 'even' }, 'lp_1', ['lp_1']))).toEqual([
      'lp_2',
      'lp_4',
      'lp_6',
      'lp_8',
      'lp_10',
    ]);
    expect(
      ids(resolvePageScope(pages, { kind: 'even', fromPage: 4, toPage: 8 }, 'lp_1', ['lp_1'])),
    ).toEqual(['lp_4', 'lp_6', 'lp_8']);
  });

  it('skips ignored pages and full-page Cover only when requested', () => {
    const project = makeProject(6);
    project.pages[1]!.ignored = true; // lp_2 ignored
    project.pages[4]!.ignored = true; // lp_5 ignored
    project.cover = { kind: 'page', pageId: 'lp_1', areaId: null, applyPageCleanup: false };

    const skipped = resolvePageScope(project.pages, { kind: 'all' }, 'lp_3', ['lp_3'], {
      skipIgnored: true,
      skipFullCoverPageId: project.cover.pageId,
    });
    expect(skipped.map((p) => p.id)).toEqual(['lp_3', 'lp_4', 'lp_6']);

    const unskipped = resolvePageScope(project.pages, { kind: 'all' }, 'lp_3', ['lp_3']);
    expect(unskipped).toHaveLength(6);
  });
});

describe('applyTemplateToPages: fire-and-forget independence, skipping, Replace vs Add & perf', () => {
  it('instantiates independent areas with fresh IDs, recognition=null, and zero templateId back-refs', () => {
    const project = makeProject(10);
    const tpl = makeTemplate();
    const targetIds = resolvePageScope(
      project.pages,
      { kind: 'odd', fromPage: 3, toPage: 9 },
      'lp_1',
      ['lp_1'],
    ).map((p) => p.id);

    const {
      project: applied,
      affectedPageIds,
      addedAreas,
    } = applyTemplateToPages(project, tpl, targetIds, 'replace');
    expect(affectedPageIds).toEqual(['lp_3', 'lp_5', 'lp_7', 'lp_9']);
    expect(addedAreas).toBe(12);

    // Non-targeted pages remain completely untouched
    for (const num of [1, 2, 4, 6, 8, 10]) {
      expect(applied.pages[num - 1]!.areas).toHaveLength(0);
    }

    // All instantiated area IDs are globally unique and carry zero templateId back-reference
    const seenIds = new Set<string>();
    for (const num of [3, 5, 7, 9]) {
      const page = applied.pages[num - 1]!;
      expect('templateId' in page).toBe(false);
      expect(page.areas).toHaveLength(3);
      expect(
        page.areas.map((a) => ({ type: a.type, semanticRole: a.semanticRole, order: a.order })),
      ).toEqual([
        { type: 'text', semanticRole: 'body', order: 1 },
        { type: 'text', semanticRole: 'note', order: 2 },
        { type: 'ignored', semanticRole: 'body', order: 0 },
      ]);
      for (const area of page.areas) {
        expect('templateId' in area).toBe(false);
        expect(area.recognition).toBeNull();
        expect(seenIds.has(area.id)).toBe(false);
        seenIds.add(area.id);
      }
    }

    // Fire-and-forget independence: mutating page 5's area or mutating the template leaves pages 3, 7, 9 intact.
    // Geometry-only templates always instantiate text/notes areas as `language: 'auto'`.
    applied.pages[4]!.areas[0]!.rect.x = 0.44;
    applied.pages[4]!.areas[0]!.language = 'eng';
    tpl.areas[0]!.rect.x = 0.01;

    expect(applied.pages[2]!.areas[0]!.rect.x).toBeCloseTo(0.12, 6);
    expect(applied.pages[2]!.areas[0]!.language).toBe('auto');
    expect(applied.pages[2]!.areas[1]!.language).toBe('auto');
    expect(applied.pages[2]!.areas[2]!.language).toBe('');
    expect(applied.pages[2]!.areas[0]!.sectionTitle).toBe(false);
    expect(applied.pages[2]!.areas[0]!.applyPageCleanup).toBe(false);
    expect(applied.pages[6]!.areas[0]!.rect.x).toBeCloseTo(0.12, 6);
    expect(applied.pages[8]!.areas[0]!.rect.x).toBeCloseTo(0.12, 6);
  });

  it('ignores legacy language, sectionTitle, and applyPageCleanup fields when applying older templates', () => {
    const project = makeProject(2);
    const legacyTemplate = {
      id: 'tpl_legacy',
      name: 'Legacy Template',
      updatedAt: '2026-12-01T00:00:00Z',
      areas: [
        {
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
          language: 'rus',
          sectionTitle: true,
          applyPageCleanup: false,
        },
        {
          type: 'image',
          rect: { x: 0.1, y: 0.55, w: 0.8, h: 0.35 },
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: true,
        },
      ],
    } as unknown as OcrAreaTemplate;

    const applied = applyTemplateToPages(project, legacyTemplate, ['lp_1'], 'replace');
    const areas = applied.project.pages[0]!.areas;
    expect(areas).toHaveLength(2);
    expect(areas[0]!.type).toBe('text');
    expect(areas[0]!.language).toBe('auto');
    expect(areas[0]!.sectionTitle).toBe(false);
    expect(areas[0]!.applyPageCleanup).toBe(false);
    expect(areas[1]!.type).toBe('image');
    expect(areas[1]!.language).toBe('');
    expect(areas[1]!.applyPageCleanup).toBe(false);
  });

  it('auto-skips Ignored pages and full-page Cover, while handling Replace vs Add and Image-area Cover cleanup', () => {
    const project = makeProject(5);
    project.pages[0]!.areas = [];
    project.pages[1]!.ignored = true;
    project.pages[2]!.areas = [
      makeArea('a_1', {
        type: 'image',
        order: 1,
        language: '',
        rect: { x: 0.1, y: 0.1, w: 0.3, h: 0.3 },
      }),
    ];
    project.pages[3]!.areas = [makeArea('a_2', { type: 'text', order: 1, language: 'eng' })];
    project.cover = { kind: 'page', pageId: 'lp_1', areaId: null, applyPageCleanup: false };

    const tpl = makeTemplate();

    // Even when every page ID is passed directly, lp_1 (full-page Cover) and lp_2 (Ignored) are skipped!
    const allIds = project.pages.map((p) => p.id);
    const added = applyTemplateToPages(project, tpl, allIds, 'add');
    expect(added.affectedPageIds).toEqual(['lp_3', 'lp_4', 'lp_5']);
    expect(added.project.pages[0]!.areas).toHaveLength(0);
    expect(added.project.pages[1]!.areas).toHaveLength(0);
    // Add preserves existing area order 1 and appends new areas as 2, 3 (and ignored as 0)
    expect(
      added.project.pages[3]!.areas.map((a) => ({
        id: a.id,
        type: a.type,
        semanticRole: a.semanticRole,
        order: a.order,
      })),
    ).toEqual([
      { id: 'a_2', type: 'text', semanticRole: undefined, order: 1 },
      { id: added.project.pages[3]!.areas[1]!.id, type: 'text', semanticRole: 'body', order: 2 },
      { id: added.project.pages[3]!.areas[2]!.id, type: 'text', semanticRole: 'note', order: 3 },
      { id: added.project.pages[3]!.areas[3]!.id, type: 'ignored', semanticRole: 'body', order: 0 },
    ]);

    // Image-area Cover on lp_3: page is NOT skipped; Replace mode clears the replaced cover area cleanly!
    const withAreaCover: OcrProjectDocument = {
      ...project,
      cover: { kind: 'area', pageId: 'lp_3', areaId: 'a_1', applyPageCleanup: false },
    };
    const replaced = applyTemplateToPages(withAreaCover, tpl, ['lp_3'], 'replace');
    expect(replaced.affectedPageIds).toEqual(['lp_3']);
    expect(replaced.project.pages[2]!.areas).toHaveLength(3);
    expect(replaced.project.cover).toBeNull();
    expect(replaced.clearedCoverPageId).toBe('lp_3');
  });

  it('captures a page cleanly into a geometry-only OcrAreaTemplate without language, title, cleanup, recognition, or IDs', () => {
    const page = makePage(2, {
      areas: [
        makeArea('a_5', {
          type: 'text',
          order: 2,
          language: 'project:pf_vintage',
          sectionTitle: true,
          recognition: makeRecognition({ userEdited: true }),
        }),
        makeArea('a_4', { type: 'ignored', order: 0, language: '' }),
        makeArea('a_3', { type: 'image', order: 1, language: '', applyPageCleanup: true }),
      ],
    });
    const tpl = captureTemplateFromPage(page, '  Chapter Opener  ', 'tpl_1');
    expect(tpl.id).toBe('tpl_1');
    expect(tpl.name).toBe('Chapter Opener');
    expect(tpl.areas.map((a) => a.type)).toEqual(['image', 'text', 'ignored']);
    for (const area of tpl.areas) {
      expect(Object.keys(area).sort()).toEqual(['rect', 'type']);
      expect('language' in area).toBe(false);
      expect('sectionTitle' in area).toBe(false);
      expect('applyPageCleanup' in area).toBe(false);
      expect('recognition' in area).toBe(false);
      expect('id' in area).toBe(false);
    }
  });

  it('applies a 4-area template across 100 pages well under 200 ms', () => {
    const project = makeProject(100);
    const tpl = makeTemplate({
      areas: [
        ...makeTemplate().areas,
        {
          type: 'image',
          rect: { x: 0.2, y: 0.3, w: 0.4, h: 0.2 },
        },
      ],
    });
    const allIds = project.pages.map((p) => p.id);

    const start = performance.now();
    const res = applyTemplateToPages(project, tpl, allIds, 'replace');
    const elapsed = performance.now() - start;

    expect(res.affectedPageIds).toHaveLength(100);
    expect(res.addedAreas).toBe(400);
    expect(elapsed).toBeLessThan(200);
  });
});

describe('clearAreasOnPages: scoped clear, edited-text detection, and single-step Undo', () => {
  it('clears only targeted pages, reports edited areas accurately, cleans covered image area, and undoes in one step', () => {
    const project = makeProject(6);
    project.pages[1]!.areas = [
      makeArea('a_1', { recognition: makeRecognition({ userEdited: true, text: 'Edited p2' }) }),
    ];
    project.pages[3]!.areas = [
      makeArea('a_2', { recognition: makeRecognition({ userEdited: true, text: 'Edited p4' }) }),
      makeArea('a_3', { type: 'image', order: 2, language: '' }),
    ];
    project.pages[4]!.areas = [
      makeArea('a_4', { recognition: makeRecognition({ userEdited: false }) }),
    ];
    project.pages[5]!.areas = [makeArea('a_5', { recognition: null })];
    project.cover = { kind: 'area', pageId: 'lp_4', areaId: 'a_3', applyPageCleanup: false };

    // Target Even pages (2, 4, 6)
    const evenIds = resolvePageScope(project.pages, { kind: 'even' }, 'lp_1', ['lp_1']).map(
      (p) => p.id,
    );
    expect(evenIds).toEqual(['lp_2', 'lp_4', 'lp_6']);

    const store = createAppStore({
      editorMode: 'ocr',
      activeView: 'page',
      ocrState: createOcrUiState({
        sessionId: 'ocr_1',
        docId: 'doc_1',
        project,
        fb2TreeWasVisible: true,
      }),
    });
    const undo = new UndoCoordinator();
    const ocrUndo = ocrUndoControllerFor(store, undo);

    const before = ocrUndo.capture()!;
    const cleared = clearAreasOnPages(project, evenIds);
    expect(cleared.removedCount).toBe(4);
    expect(cleared.editedAreaCount).toBe(2);
    expect(cleared.hadEditedText).toBe(true);
    expect(cleared.clearedCoverPageId).toBe('lp_4');
    expect(cleared.project.cover).toBeNull();

    // Even pages cleared, odd page 5 untouched
    expect(cleared.project.pages[1]!.areas).toHaveLength(0);
    expect(cleared.project.pages[3]!.areas).toHaveLength(0);
    expect(cleared.project.pages[4]!.areas).toHaveLength(1);
    expect(cleared.project.pages[5]!.areas).toHaveLength(0);

    actions.updateOcrState(store, { project: cleared.project, modified: true });
    const after = ocrUndo.capture()!;
    ocrUndo.record('Clear Areas', before, after, ['lp_4']);

    // Single Undo step restores ALL 3 cleared pages, both edited texts, and the cover!
    expect(undo.undoDepth).toBe(1);
    expect(undo.undo()).toBe(true);
    const restored = store.getState().ocrState!.project;
    expect(restored.pages[1]!.areas[0]!.recognition?.text).toBe('Edited p2');
    expect(restored.pages[3]!.areas[0]!.recognition?.text).toBe('Edited p4');
    expect(restored.cover).toEqual({
      kind: 'area',
      pageId: 'lp_4',
      areaId: 'a_3',
      applyPageCleanup: false,
    });

    // Redo re-clears all 3 pages in one step
    expect(undo.redo()).toBe(true);
    expect(store.getState().ocrState!.project.pages[1]!.areas).toHaveLength(0);
    expect(store.getState().ocrState!.project.pages[3]!.areas).toHaveLength(0);
    expect(store.getState().ocrState!.project.cover).toBeNull();
  });
});

describe('adjustUncertainWordsAfterEdit & summarizeOcrProjectForGenerate', () => {
  it('preserves untouched spans, shifts trailing spans, and removes edited uncertain spans', () => {
    const prevText = 'The quik brown foxx jumps.';
    const words = [
      { start: 4, end: 8, conf: 55 }, // "quik"
      { start: 15, end: 19, conf: 61 }, // "foxx"
    ];

    // Fixing "quik" -> "quick" removes span 1 and shifts span 2 by +1
    const afterFirstFix = adjustUncertainWordsAfterEdit(
      prevText,
      'The quick brown foxx jumps.',
      words,
    );
    expect(afterFirstFix).toEqual([{ start: 16, end: 20, conf: 61 }]);

    // Fixing "foxx" -> "fox" removes the remaining uncertain span
    const afterSecondFix = adjustUncertainWordsAfterEdit(
      'The quick brown foxx jumps.',
      'The quick brown fox jumps.',
      afterFirstFix,
    );
    expect(afterSecondFix).toEqual([]);
  });

  it('computes accurate Generate FB2 summary counts and empty-project guard', () => {
    const empty = makeProject(3);
    expect(summarizeOcrProjectForGenerate(empty)).toEqual({
      includedPages: 3,
      textAreas: 0,
      notesAreas: 0,
      imageAreas: 0,
      unrecognizedAreas: 0,
      hasFullPageCover: false,
      coverPageNumber: null,
      coverKind: null,
      hasAnyContent: false,
    });

    const populated = makeProject(4);
    populated.cover = { kind: 'page', pageId: 'lp_1', areaId: null, applyPageCleanup: false };
    populated.pages[0]!.areas = [makeArea('a_ignored_on_cover', { type: 'text' })];
    populated.pages[1]!.ignored = true;
    populated.pages[1]!.areas = [makeArea('a_on_ignored', { type: 'text' })];
    populated.pages[2]!.areas = [
      makeArea('a_1', { type: 'text', order: 1, recognition: makeRecognition() }),
      makeArea('a_2', { type: 'text', semanticRole: 'note', order: 2, recognition: null }),
      makeArea('a_3', { type: 'image', order: 3, language: '' }),
    ];
    populated.pages[3]!.areas = [makeArea('a_4', { type: 'text', order: 1, recognition: null })];

    expect(summarizeOcrProjectForGenerate(populated)).toEqual({
      includedPages: 3,
      textAreas: 2,
      notesAreas: 1,
      imageAreas: 1,
      unrecognizedAreas: 2,
      hasFullPageCover: true,
      coverPageNumber: 1,
      coverKind: 'page',
      hasAnyContent: true,
    });
  });
});
