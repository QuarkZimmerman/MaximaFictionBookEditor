/**
 * Feature 029 (T046; US5): Unit tests covering:
 * - `OcrVerificationRichEditor` Word-style `B`/`I`/`x²`/`x₂` toggling, `sup`/`sub` mutual
 *   exclusion, uncertain-word & Hunspell spellcheck ProseMirror decorations, training-mode
 *   whole-line toggle when selection is empty, and `Enter` confirm callback.
 * - `OcrVerificationPane` style-only toggles setting `userEdited = true` + full Undo/Redo, and
 *   8-role semantic selector updating `semanticRole`, `roleUserEdited`, and `sectionTitle`.
 * - OCR AI `manage_ocr_areas` (`set_semantic_role` + backward-compatible `set_section_title`) and
 *   `list_ocr_page_areas` returning `semanticRole` and `inlineStyleCount`.
 */

import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AppProvider } from '@/app/AppContext';
import { createAppServices } from '@/app/services';
import { OcrAreaTextDraft, remapInlineStylesForPlainEdit } from '@/ai/ocrAreaDraft';
import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import { createOcrAiBridges } from '@/features/ocr/workspace/ocrAiBridge';
import {
  analyzePagesDirect,
  applyOcrCatalogReport,
  generateFb2FromOcrProject,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { changeLanguage, initI18n } from '@/i18n';
import { createAppStore } from '@/model/store';
import type { OcrCatalogReport, OcrInlineStyleSpan, OcrProjectDocument } from '@/rpc/types';
import { OcrVerificationPane } from '@/views/ocr/OcrVerificationPane';
import {
  OcrVerificationRichEditor,
  type OcrVerificationRichEditorHandle,
} from '@/views/ocr/OcrVerificationRichEditor';

import { fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

beforeAll(async () => {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }),
  });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  });
  document.elementFromPoint = () => null;
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

function makeCatalog(): OcrCatalogReport {
  return {
    packs: [
      {
        code: 'eng',
        fb2Lang: 'en',
        script: 'latin',
        layer: 'bundled',
        path: '/ocr/eng.traineddata',
        sizeBytes: 12_000_000,
        overridesBundled: false,
        bundled: true,
        modelPrecision: 'best',
        trainable: true,
      },
    ],
    knownPacks: [{ code: 'eng', fb2Lang: 'en', script: 'latin' }],
    osdAvailable: true,
    osdLayer: 'bundled',
    activeFolder: '/ocr',
    customFolder: '',
    customFolderIssue: null,
    passedOver: [],
  };
}

function makeProject(): OcrProjectDocument {
  return {
    schemaVersion: 4,
    sourceFileName: 'book.pdf',
    sourcePageCount: 1,
    defaultLanguage: 'eng',
    cover: null,
    descriptionXml: '',
    pages: [
      {
        id: 'p1',
        sourcePage: 1,
        imageEntry: 'pages/p1.png',
        widthPx: 800,
        heightPx: 1200,
        dpi: 300,
        hasEmbeddedText: false,
        ignored: false,
        split: { kind: 'none', ratio: 0.5 },
        transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
          adaptiveBinarize: false,
          binarizeThreshold: 0,
          strokeWeight: 0,
        },
        areas: [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
            order: 1,
            language: 'eng',
            semanticRole: 'body',
            roleUserEdited: false,
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: {
              text: 'Plain Strong Slant 12',
              styles: [],
              source: 'ocr',
              detectedLang: 'en',
              userEdited: false,
              stale: false,
              uncertainWords: [{ start: 6, end: 12, conf: 42 }],
            },
          },
        ],
      },
    ],
  };
}

describe('OcrVerificationRichEditor (T039, T046)', () => {
  it('toggles B/I/x²/x₂ marks with sup/sub mutual exclusion and renders uncertain & spell decorations', async () => {
    const user = userEvent.setup();
    const ref = createRef<OcrVerificationRichEditorHandle>();
    const emitted: { text: string; styles: OcrInlineStyleSpan[]; styleOnly: boolean }[] = [];

    render(
      <OcrVerificationRichEditor
        ref={ref}
        mode="area"
        text="Hello world 2"
        styles={[]}
        testId="rich-test"
        toolbarTestIdPrefix="rich-btn"
        areaIdForMarkers="a1"
        uncertainWords={[{ start: 0, end: 5, conf: 50 }]}
        misspelledTokens={[{ from: 6, to: 11, text: 'world', check: 'world' }]}
        onChange={(nextText, nextStyles, meta) =>
          emitted.push({ text: nextText, styles: nextStyles, styleOnly: meta.styleOnly })
        }
      />,
    );

    expect(screen.getByTestId('ocr-uncertain-mark-a1-0')).toHaveTextContent('Hello');
    expect(screen.getByTestId('ocr-spell-error-a1-0')).toHaveTextContent('world');

    // Select "Hello" [0..5] and toggle Bold + Italic
    act(() => ref.current!.setSelectionOffsets(0, 5));
    await user.click(screen.getByTestId('rich-btn-bold'));
    await user.click(screen.getByTestId('rich-btn-italic'));
    expect(emitted.at(-1)?.styleOnly).toBe(true);
    expect(emitted.at(-1)?.styles).toEqual([
      { start: 0, end: 5, style: 'bold' },
      { start: 0, end: 5, style: 'italic' },
    ]);

    // Select "2" [12..13], toggle Sup, then toggle Sub -> sup must be excluded by sub!
    act(() => ref.current!.setSelectionOffsets(12, 13));
    await user.click(screen.getByTestId('rich-btn-sup'));
    expect(emitted.at(-1)?.styles).toContainEqual({ start: 12, end: 13, style: 'sup' });
    await user.click(screen.getByTestId('rich-btn-sub'));
    expect(emitted.at(-1)?.styles).not.toContainEqual({ start: 12, end: 13, style: 'sup' });
    expect(emitted.at(-1)?.styles).toContainEqual({ start: 12, end: 13, style: 'sub' });
  });

  it('toggles whole line in training mode when selection is empty and confirms on Enter', async () => {
    const user = userEvent.setup();
    const onEnterConfirm = vi.fn();
    let latestStyles: OcrInlineStyleSpan[] = [];

    render(
      <OcrVerificationRichEditor
        mode="training"
        text="Italic training line"
        styles={[]}
        testId="train-rich"
        toolbarTestIdPrefix="train-btn"
        onChange={(_, nextStyles) => {
          latestStyles = nextStyles;
        }}
        onEnterConfirm={onEnterConfirm}
      />,
    );

    await user.click(screen.getByTestId('train-btn-italic'));
    expect(latestStyles).toEqual([{ start: 0, end: 20, style: 'italic' }]);

    await user.click(screen.getByTestId('train-rich'));
    await user.keyboard('{Enter}');
    expect(onEnterConfirm).toHaveBeenCalledTimes(1);
  });

  it('supports Enter paragraph split, Backspace join, and uppercase CapsLock Mod-B / Mod-I in area mode (T062)', async () => {
    const user = userEvent.setup();
    const ref = createRef<OcrVerificationRichEditorHandle>();
    const emitted: { text: string; styles: OcrInlineStyleSpan[] }[] = [];

    render(
      <OcrVerificationRichEditor
        ref={ref}
        mode="area"
        text="Alpha Beta"
        styles={[]}
        testId="area-keymap-rich"
        toolbarTestIdPrefix="area-keymap-btn"
        onChange={(nextText, nextStyles) => emitted.push({ text: nextText, styles: nextStyles })}
      />,
    );

    const editor = screen.getByTestId('area-keymap-rich');
    await user.click(editor);
    // Split between "Alpha" and " Beta" via Enter (index 5) -> "Alpha\n Beta"
    act(() => ref.current!.setSelectionOffsets(5, 5));
    await user.keyboard('{Enter}');
    expect(emitted.at(-1)?.text).toBe('Alpha\n Beta');

    // Join lines back with Backspace at start of second paragraph (index 6) -> "Alpha Beta"
    act(() => ref.current!.setSelectionOffsets(6, 6));
    await user.keyboard('{Backspace}');
    expect(emitted.at(-1)?.text).toBe('Alpha Beta');

    // Uppercase Mod-B and Mod-I (CapsLock) toggle bold and italic cleanly
    act(() => ref.current!.setSelectionOffsets(0, 5));
    await user.keyboard('{Control>}B{/Control}');
    expect(emitted.at(-1)?.styles).toContainEqual({ start: 0, end: 5, style: 'bold' });
    await user.keyboard('{Control>}I{/Control}');
    expect(emitted.at(-1)?.styles).toContainEqual({ start: 0, end: 5, style: 'italic' });
  });

  it('reactively updates data-placeholder on prop changes and distinguishes empty OCR results in Verification Pane', async () => {
    const { rerender } = render(
      <OcrVerificationRichEditor
        mode="area"
        text=""
        styles={[]}
        placeholder="Not recognized yet."
        testId="reactive-placeholder-rich"
        toolbarTestIdPrefix="reactive-placeholder-btn"
        onChange={() => {}}
      />,
    );
    const rich = screen.getByTestId('reactive-placeholder-rich');
    expect(rich).toHaveAttribute('data-placeholder', 'Not recognized yet.');

    rerender(
      <OcrVerificationRichEditor
        mode="area"
        text=""
        styles={[]}
        placeholder="No text detected."
        testId="reactive-placeholder-rich"
        toolbarTestIdPrefix="reactive-placeholder-btn"
        onChange={() => {}}
      />,
    );
    expect(rich).toHaveAttribute('data-placeholder', 'No text detected.');

    // End-to-end Verification Pane transition: unrecognized -> empty OCR result -> user-cleared.
    const store = createAppStore();
    const doc = fakeDocument();
    const project = makeProject();
    project.pages[0]!.areas[0]!.recognition = null;
    const { client: rpc } = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalog(),
      'spell.dictionaries': () => [],
    });
    const services = createAppServices({ store, rpc });
    applyOcrCatalogReport(store, makeCatalog());
    store.setState({
      document: doc,
      settings: defaultSettings(),
      editorMode: 'ocr',
      ocrState: createOcrUiState({
        sessionId: 'sess-empty-rec',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    render(
      <AppProvider services={services}>
        <OcrVerificationPane />
      </AppProvider>,
    );

    const cardEditor = screen.getByTestId('ocr-verify-textarea-a1');
    expect(cardEditor).toHaveAttribute('data-placeholder', 'Not recognized yet.');

    // OCR ran on the area (e.g. decorative stars) and returned empty text.
    const withEmptyOcr = structuredClone(project);
    withEmptyOcr.pages[0]!.areas[0]!.recognition = {
      text: '',
      styles: [],
      source: 'ocr',
      detectedLang: '',
      userEdited: false,
      stale: false,
      uncertainWords: [],
    };
    act(() => {
      store.setState((prev) => ({
        ...prev,
        ocrState: prev.ocrState ? { ...prev.ocrState, project: withEmptyOcr } : prev.ocrState,
      }));
    });
    expect(cardEditor).toHaveAttribute(
      'data-placeholder',
      'No text detected. Type text here or change the area type (e.g. to Image).',
    );
  });
});

describe('OcrVerificationPane roles, style-only userEdited + Undo/Redo, and AI parity (T040, T041, T043)', () => {
  it('sets userEdited on style-only toggle with Undo/Redo and updates semanticRole via UI and AI bridge', async () => {
    const user = userEvent.setup();
    const store = createAppStore();
    const doc = fakeDocument();
    const project = makeProject();
    const { client: rpc } = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalog(),
      'spell.dictionaries': () => [],
    });
    const services = createAppServices({ store, rpc });
    applyOcrCatalogReport(store, makeCatalog());
    store.setState({
      document: doc,
      settings: defaultSettings(),
      editorMode: 'ocr',
      ocrState: createOcrUiState({
        sessionId: 'sess-1',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    render(
      <AppProvider services={services}>
        <OcrVerificationPane />
      </AppProvider>,
    );

    // 1. Change semantic role in Verification Pane card to 'subtitle' -> sets roleUserEdited & Undo works
    const roleSelect = screen.getByTestId('ocr-verify-role-a1') as HTMLSelectElement;
    await user.selectOptions(roleSelect, 'subtitle');
    let area = store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(area.semanticRole).toBe('subtitle');
    expect(area.roleUserEdited).toBe(true);
    expect(area.sectionTitle).toBe(false);

    // 2. Click "Next Uncertain" to select "Strong" [6..12], then toggle Bold -> sets userEdited = true
    await user.click(screen.getByTestId('ocr-next-uncertain'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    await user.click(screen.getByTestId('ocr-verify-style-a1-bold'));

    area = store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(area.recognition?.userEdited).toBe(true);
    expect(area.recognition?.styles).toEqual([{ start: 6, end: 12, style: 'bold' }]);

    act(() => {
      expect(services.undo.undo()).toBe(true);
    });
    area = store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(area.recognition?.styles).toEqual([]);
    expect(area.recognition?.userEdited).toBe(false);

    act(() => {
      expect(services.undo.redo()).toBe(true);
    });
    area = store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(area.recognition?.styles).toEqual([{ start: 6, end: 12, style: 'bold' }]);

    // 3. OCR AI bridge: list_ocr_page_areas reports semanticRole & inlineStyleCount; set_semantic_role works
    const draft = new OcrAreaTextDraft(
      store.getState().ocrState,
      () => store.getState().ocrState?.project ?? null,
    );
    const listed = draft.listPageAreas(1);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.areas[0]?.semanticRole).toBe('subtitle');
      expect(listed.value.areas[0]?.inlineStyleCount).toBe(1);
    }

    const { ocrWorkflow } = createOcrAiBridges({
      ctx: {
        store,
        rpc,
        undo: services.undo,
        dialogs: services.dialogs,
        hotkeys: services.hotkeys,
        version: '0.0.19-rc',
        t: ((key: string) => key) as unknown as typeof import('i18next').t,
      },
      requestId: 'req-1',
      isCancelled: () => false,
      requestProposal: async () => 'approve',
    });

    const roleRes = await ocrWorkflow.manageAreas({
      action: 'set_semantic_role',
      pageNumber: 1,
      areaId: 'a1',
      semanticRole: 'epigraph',
    });
    expect(roleRes).toMatchObject({ ok: true, semanticRole: 'epigraph', sectionTitle: false });
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.semanticRole).toBe('epigraph');

    // Backward-compatible set_section_title maps true -> heading1, false -> body
    const titleRes = await ocrWorkflow.manageAreas({
      action: 'set_section_title',
      pageNumber: 1,
      areaId: 'a1',
      sectionTitle: true,
    });
    expect(titleRes).toMatchObject({ ok: true, semanticRole: 'heading1', sectionTitle: true });
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.semanticRole).toBe('heading1');
  });

  it('preserves user-edited semanticRole across analyzePagesDirect (T061), remaps styles in AI stageWrite (T067), and surfaces generateFb2 warnings (T066)', async () => {
    const doc = fakeDocument();
    const project = makeProject();
    const area0 = project.pages[0]!.areas[0]!;
    area0.semanticRole = 'epigraph';
    area0.roleUserEdited = true;
    area0.recognition!.styles = [
      { start: 6, end: 12, style: 'bold' },
      { start: 13, end: 18, style: 'italic' },
    ];

    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.analyzeLayout': () => ({
        pages: [
          {
            pageId: 'p1',
            areas: [
              {
                id: 'new_1',
                type: 'text',
                rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
                order: 1,
                language: 'eng',
                semanticRole: 'body',
                roleUserEdited: false,
                sectionTitle: false,
                applyPageCleanup: false,
                recognition: null,
              },
            ],
          },
        ],
      }),
      'ocrProject.generateFb2': () => ({
        docId: doc.docId,
        document: doc,
        summary: {
          pagesProcessed: 1,
          areasRecognizedOnFly: 0,
          areasReused: 1,
          notesCount: 0,
          notesLinked: 0,
          imagesCropped: 0,
          coverIncluded: false,
          warnings: [
            'Page 1, Area 1: epigraph appeared after body content; emitted as <cite> for FB2 validity.',
          ],
        },
      }),
    });
    const ctx = await makeContext({ rpc: rpc.client });
    ctx.store.setState({
      document: doc,
      settings: defaultSettings(),
      editorMode: 'ocr',
      ocrState: createOcrUiState({
        sessionId: 'sess-conv',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    // T067: OcrAreaTextDraft.stageWrite remaps inline styles instead of wiping them.
    const draft = new OcrAreaTextDraft(
      ctx.store.getState().ocrState,
      () => ctx.store.getState().ocrState?.project ?? null,
    );
    // Replace "Plain" (5 chars) -> "Updated" (7 chars, delta = +2): "Strong" shifts 6..12 -> 8..14
    const writeRes = draft.stageWrite('Updated Strong Slant 12', { pageNumber: 1, areaId: 'a1' });
    expect(writeRes.ok).toBe(true);
    const afterDraft = draft.buildAfterProject();
    expect(afterDraft?.pages[0]?.areas[0]?.recognition?.styles).toEqual([
      { start: 8, end: 14, style: 'bold' },
      { start: 15, end: 20, style: 'italic' },
    ]);

    // T072: Non-BMP UTF-16 surrogate pairs are never split, and sup/sub mutual exclusion holds.
    expect(
      remapInlineStylesForPlainEdit('😀', '😁', [{ start: 0, end: 2, style: 'bold' }]),
    ).toEqual([]);
    expect(
      remapInlineStylesForPlainEdit('A 😀 B', 'A 😁 B', [
        { start: 0, end: 1, style: 'bold' },
        { start: 5, end: 6, style: 'italic' },
        { start: 5, end: 6, style: 'sup' },
        { start: 5, end: 6, style: 'sub' },
      ]),
    ).toEqual([
      { start: 0, end: 1, style: 'bold' },
      { start: 5, end: 6, style: 'italic' },
      { start: 5, end: 6, style: 'sub' },
    ]);

    // T061: analyzePagesDirect preserves roleUserEdited === true on overlapping areas (IoU >= 0.5).
    const analyzed = await analyzePagesDirect(ctx, [project.pages[0]!.id], true);
    expect(analyzed).toBe(true);
    const updatedArea = ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(updatedArea.semanticRole).toBe('epigraph');
    expect(updatedArea.roleUserEdited).toBe(true);

    // T066: generateFb2FromOcrProject returns warnings and includes them in statusMessage.
    const genSummary = await generateFb2FromOcrProject(ctx, {
      rejoinHyphens: true,
      mergeParagraphs: true,
      linkSuperscriptNotes: true,
    });
    expect(genSummary?.warnings).toEqual([
      'Page 1, Area 1: epigraph appeared after body content; emitted as <cite> for FB2 validity.',
    ]);
    expect(ctx.store.getState().statusMessage).toContain('emitted as <cite>');
  });
});
