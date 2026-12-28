/**
 * Unit tests for post-RC.3 Manual OCR enhancements (feature 025):
 * - Mark Entire Page as Image with confirmation & single-step Undo
 * - Set Page as Cover clearing existing areas after confirmation + draw-on-cover guard
 * - Verification Pane Recognize All targeting unrecognized + stale non-edited areas only
 * - Hunspell spellcheck language mapping and non-overlapping backdrop highlight merging
 * - NewSplitButton OCR option with id_file_new_ocr icon and zero effect on Startup mode
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AppProvider } from '@/app/AppContext';
import { NewSplitButton } from '@/app/NewSplitButton';
import { createAppServices } from '@/app/services';
import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import {
  addAreaWithCoverGuard,
  countPendingRecognitionAreas,
  markPageAsImage,
  recognizePendingOnPage,
  setPageAsCover,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { changeLanguage, initI18n } from '@/i18n';
import { actions, createAppStore } from '@/model/store';
import type { OcrLogicalPage, OcrProjectDocument } from '@/rpc/types';
import {
  buildVerificationHighlights,
  tesseractToSpellTags,
} from '@/views/ocr/ocrVerificationSpellcheck';

import { fakeDialogs, fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

function makePage(id: string, areas: OcrLogicalPage['areas'] = []): OcrLogicalPage {
  return {
    id,
    sourcePage: 1,
    split: { kind: 'none', ratio: 0.5 },
    transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
    cleanup: { backgroundNorm: false, despeckle: false, brightness: 0, contrast: 0, invert: false },
    ignored: false,
    hasEmbeddedText: false,
    areas,
  };
}

function makeProject(
  pages: OcrLogicalPage[],
  cover: OcrProjectDocument['cover'] = null,
): OcrProjectDocument {
  return {
    schemaVersion: 1,
    sourceFileName: 'sample.pdf',
    sourcePageCount: pages.length,
    pages,
    cover,
    descriptionXml: '',
  };
}

describe('Manual OCR full-page Image and Cover mutual-exclusion guards', () => {
  it('marks an empty page as a full-page Image without prompting, and undoes cleanly', async () => {
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
    });
    const dialogs = fakeDialogs(['no']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    const project = makeProject([makePage('p1')]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-1';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-1',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    const createdId = await markPageAsImage(ctx, 'p1');
    expect(createdId).toBeTruthy();
    expect(dialogs.shown).toHaveLength(0);

    const areas = ctx.store.getState().ocrState!.project.pages[0]!.areas;
    expect(areas).toHaveLength(1);
    expect(areas[0]!.type).toBe('image');
    expect(areas[0]!.rect).toEqual({ x: 0, y: 0, w: 1, h: 1 });

    expect(ctx.undo.undo()).toBe(true);
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas).toHaveLength(0);
  });

  it('confirms before clearing existing edited areas on markPageAsImage and restores all on 1 Undo', async () => {
    const rpc = fakeRpc({ 'ocrProject.syncState': { ok: true } });
    const dialogs = fakeDialogs(['no', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          order: 1,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'Manually edited text',
            source: 'ocr',
            detectedLang: 'eng',
            userEdited: true,
            stale: false,
            uncertainWords: [],
          },
        },
      ]),
    ]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-2';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-2',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    // Answering No keeps original area intact.
    expect(await markPageAsImage(ctx, 'p1')).toBeNull();
    expect(dialogs.shown).toHaveLength(1);
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!.id).toBe('a1');

    // Answering Yes replaces areas with a full-page Image in one atomic Undo step.
    const createdId = await markPageAsImage(ctx, 'p1');
    expect(createdId).toBeTruthy();
    const after = ctx.store.getState().ocrState!.project.pages[0]!.areas;
    expect(after).toHaveLength(1);
    expect(after[0]!.type).toBe('image');
    expect(after[0]!.rect).toEqual({ x: 0, y: 0, w: 1, h: 1 });

    expect(ctx.undo.undo()).toBe(true);
    const restored = ctx.store.getState().ocrState!.project.pages[0]!.areas;
    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).toBe('a1');
    expect(restored[0]!.recognition?.text).toBe('Manually edited text');
  });

  it('confirms before clearing areas when setting page as Cover and guards drawing on a full-page Cover', async () => {
    const rpc = fakeRpc({ 'ocrProject.syncState': { ok: true } });
    const dialogs = fakeDialogs(['no', 'yes', 'no', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
          order: 1,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-3';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-3',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    // 1. Set Page as Cover declined -> areas stay, cover stays null.
    expect(await setPageAsCover(ctx, 'p1')).toBe(false);
    expect(ctx.store.getState().ocrState!.project.cover).toBeNull();
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas).toHaveLength(1);

    // 2. Set Page as Cover confirmed -> replaces areas with a full-page Cover image area in 1 Undo step.
    expect(await setPageAsCover(ctx, 'p1')).toBe(true);
    const coverAreas = ctx.store.getState().ocrState!.project.pages[0]!.areas;
    expect(coverAreas).toHaveLength(1);
    expect(coverAreas[0]!.type).toBe('image');
    expect(coverAreas[0]!.rect).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    expect(ctx.store.getState().ocrState!.project.cover).toEqual({
      kind: 'area',
      pageId: 'p1',
      areaId: coverAreas[0]!.id,
      applyPageCleanup: false,
    });

    // 3. Drawing an area on full-page Cover declined -> cover stays, no new area added.
    expect(
      await addAreaWithCoverGuard(ctx, 'p1', 'text', { x: 0.2, y: 0.2, w: 0.5, h: 0.3 }),
    ).toBeNull();
    expect(ctx.store.getState().ocrState!.project.cover?.kind).toBe('area');
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas).toHaveLength(1);

    // 4. Drawing an area on full-page Cover confirmed -> unsets cover and adds area atomically.
    const drawnId = await addAreaWithCoverGuard(ctx, 'p1', 'text', {
      x: 0.2,
      y: 0.2,
      w: 0.5,
      h: 0.3,
    });
    expect(drawnId).toBeTruthy();
    expect(ctx.store.getState().ocrState!.project.cover).toBeNull();
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas).toHaveLength(1);
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!.type).toBe('text');

    // Undo restores full-page Cover image area; second Undo restores the original area a1.
    expect(ctx.undo.undo()).toBe(true);
    expect(ctx.store.getState().ocrState!.project.cover?.kind).toBe('area');
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas).toHaveLength(1);
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!.type).toBe('image');
    expect(ctx.undo.undo()).toBe(true);
    expect(ctx.store.getState().ocrState!.project.cover).toBeNull();
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!.id).toBe('a1');
  });
});

describe('Verification Pane Recognize All (pending & stale non-edited)', () => {
  it('counts and targets only unrecognized and stale non-edited Text/Notes areas', async () => {
    const scopeCalls: { targets: { pageId: string; areaId: string }[] }[] = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.listLanguages': { packs: [{ code: 'eng', name: 'English', installed: true }] },
      'ocrProject.recognizeScope': (params: unknown) => {
        const p = params as { targets: { pageId: string; areaId: string }[] };
        scopeCalls.push({ targets: p.targets });
        return { recognized: p.targets.length, failed: 0, cancelled: false };
      },
    });
    const ctx = await makeContext({ rpc: rpc.client, dialogs: fakeDialogs() });
    const page = makePage('p1', [
      {
        id: 'a-unrec',
        type: 'text',
        rect: { x: 0.1, y: 0.05, w: 0.8, h: 0.15 },
        order: 1,
        language: 'auto',
        sectionTitle: false,
        applyPageCleanup: false,
        recognition: null,
      },
      {
        id: 'a-stale',
        type: 'text',
        semanticRole: 'note',
        rect: { x: 0.1, y: 0.25, w: 0.8, h: 0.15 },
        order: 2,
        language: 'auto',
        sectionTitle: false,
        applyPageCleanup: false,
        recognition: {
          text: 'Old OCR',
          source: 'ocr',
          detectedLang: 'eng',
          userEdited: false,
          stale: true,
          uncertainWords: [],
        },
      },
      {
        id: 'a-stale-edited',
        type: 'text',
        rect: { x: 0.1, y: 0.45, w: 0.8, h: 0.15 },
        order: 3,
        language: 'auto',
        sectionTitle: false,
        applyPageCleanup: false,
        recognition: {
          text: 'Keep my manual edit',
          source: 'ocr',
          detectedLang: 'eng',
          userEdited: true,
          stale: true,
          uncertainWords: [],
        },
      },
      {
        id: 'a-fresh',
        type: 'text',
        rect: { x: 0.1, y: 0.65, w: 0.8, h: 0.15 },
        order: 4,
        language: 'auto',
        sectionTitle: false,
        applyPageCleanup: false,
        recognition: {
          text: 'Fresh OCR',
          source: 'ocr',
          detectedLang: 'eng',
          userEdited: false,
          stale: false,
          uncertainWords: [],
        },
      },
      {
        id: 'a-img',
        type: 'image',
        rect: { x: 0.1, y: 0.85, w: 0.3, h: 0.1 },
        order: 5,
        language: 'auto',
        sectionTitle: false,
        applyPageCleanup: false,
        recognition: null,
      },
    ]);
    const project = makeProject([page]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-4';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-4',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    expect(countPendingRecognitionAreas(page, null)).toBe(2);
    expect(countPendingRecognitionAreas(page, 'p1')).toBe(0);

    await recognizePendingOnPage(ctx, 'p1');
    expect(scopeCalls).toHaveLength(1);
    expect(scopeCalls[0]!.targets).toEqual([
      { pageId: 'p1', areaId: 'a-unrec' },
      { pageId: 'p1', areaId: 'a-stale' },
    ]);
  });
});

describe('Verification Pane spellcheck helpers', () => {
  it('maps Tesseract language codes to Hunspell tags and merges overlapping highlights cleanly', () => {
    expect(tesseractToSpellTags('eng')).toEqual(['en']);
    expect(tesseractToSpellTags('ukr+rus')).toEqual(['uk', 'ru']);
    expect(tesseractToSpellTags('auto')).toEqual([]);

    const text = 'The quik brown foks.';
    const segments = buildVerificationHighlights(
      text,
      [{ start: 4, end: 8, conf: 42 }],
      [
        { from: 4, to: 8, text: 'quik', check: 'quik' },
        { from: 15, to: 19, text: 'foks', check: 'foks' },
      ],
    );

    // Concatenating all segment slices reproduces the exact original text with zero drift.
    expect(segments.map((s) => text.slice(s.start, s.end)).join('')).toBe(text);
    const quikSeg = segments.find((s) => text.slice(s.start, s.end) === 'quik');
    expect(quikSeg?.uncertain?.conf).toBe(42);
    expect(quikSeg?.misspelled?.check).toBe('quik');
    const foksSeg = segments.find((s) => text.slice(s.start, s.end) === 'foks');
    expect(foksSeg?.uncertain).toBeNull();
    expect(foksSeg?.misspelled?.check).toBe('foks');
  });
});

describe('NewSplitButton Manual OCR mode option', () => {
  it('switches to OCR mode icon and executes file.newOcrProject without changing Startup mode', () => {
    const store = createAppStore();
    const rpc = fakeRpc({});
    const services = createAppServices({ store, platform: 'linux', rpc: rpc.client });
    const settings = defaultSettings();
    settings.other.startupMode = 'fb2';
    actions.setSettings(store, settings);
    actions.setConnection(store, 'connected');

    const runSpy = vi.fn();
    services.commands.replace({
      id: 'file.newOcrProject',
      group: 'file',
      labelKey: 'menu.file.newOcrProject',
      tooltipKey: 'cmd.file.newOcrProject.tooltip',
      descriptionKey: 'cmd.file.newOcrProject.description',
      icon: 'id_file_new_ocr',
      enabled: () => true,
      run: runSpy,
    });

    const rendered = render(
      <AppProvider services={services}>
        <NewSplitButton />
      </AppProvider>,
    );

    const primary = screen.getByTestId('toolbar-file.new');
    expect(primary).toHaveAttribute('data-active-action', 'fb2');

    fireEvent.click(screen.getByTestId('toolbar-file.new-dropdown'));
    expect(screen.getByTestId('toolbar-file.new-menu')).toBeInTheDocument();
    const ocrOption = screen.getByTestId('toolbar-file.new-menu-ocr');
    expect(ocrOption).toBeInTheDocument();

    act(() => {
      fireEvent.click(ocrOption);
    });

    expect(primary).toHaveAttribute('data-active-action', 'ocr');
    expect(primary.querySelector('img')?.getAttribute('src')).toContain('id_file_new_ocr.png');
    expect(store.getState().settings?.other?.startupMode).toBe('fb2');

    fireEvent.click(primary);
    expect(runSpy).toHaveBeenCalledTimes(1);

    rendered.unmount();
  });
});
