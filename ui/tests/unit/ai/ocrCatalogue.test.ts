/**
 * Feature 025 (T066): Manual OCR mode AI Assistant catalogue, staging/undo/cancel,
 * privacy boundary, activity summaries, and disabled-mode silence verification
 * (contracts/ai-catalogue.md, FR-009a, FR-029).
 */

import { act, render } from '@testing-library/react';
import i18next from 'i18next';
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AiPanel } from '@/ai/AiPanel';
import { cancelRequest, startAssistant, startRequest, stopAssistant } from '@/ai/assistant';
import {
  createCatalogue,
  HELP_TOOL_NAMES,
  OCR_MODE_TOOL_NAMES,
  PACKAGE_MODE_TOOL_NAMES,
  selectionHolder,
  TOOL_NAMES,
  type Catalogue,
  type CatalogueDeps,
  type ToolErrorEnvelope,
} from '@/ai/catalogue';
import {
  assertChatRequestPrivate,
  buildWorkingContext,
  DATA_BOUNDARY_LINE,
  forbiddenRequestMembers,
  systemPrompt,
} from '@/ai/context';
import { DisabledPanel } from '@/ai/DisabledPanel';
import { registerAiFeature, unregisterAiFeature } from '@/ai/index';
import {
  MAX_OCR_AREA_TEXT_BYTES,
  OcrAreaTextDraft,
  ocrWorkingContextFromState,
  reconcileUncertainWords,
} from '@/ai/ocrAreaDraft';
import { callSummary, resultSummary } from '@/ai/summaries';
import { AppProvider } from '@/app/AppContext';
import { createAppServices } from '@/app/services';
import type { ModelNodeJson } from '@/editor/fromModel';
import { createOcrUiState, type OcrEditorUiState } from '@/features/ocr/ocrSessionModel';
import { changeLanguage, initI18n } from '@/i18n';
import type { Document } from '@/model/document';
import { actions, createAppStore, type AppStore } from '@/model/store';
import type {
  AiOutcome,
  ChatRequest,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  Settings,
} from '@/rpc/types';
import { WorkingCopy } from '@/scripting/workingCopy';

import { fakeDialogs, fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

import { book, fakeFromXml, fakeToXml, inPlaceRegex } from './catalogueHarness';
import { validateDocument } from './sessionUtils';

let activeCatalogue: Catalogue | null = null;
let activeStore: AppStore | null = null;

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

afterEach(async () => {
  if (activeCatalogue) {
    await activeCatalogue.close();
    activeCatalogue = null;
  }
  if (activeStore) {
    stopAssistant(activeStore);
    unregisterAiFeature(activeStore);
    activeStore = null;
  }
});

function makePage(id: string, sourcePage: number, areas: OcrPageArea[]): OcrLogicalPage {
  return {
    id,
    sourcePage,
    split: { kind: 'none', ratio: 0.5 },
    transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
    cleanup: { backgroundNorm: false, despeckle: false, brightness: 0, contrast: 0, invert: false },
    ignored: false,
    hasEmbeddedText: false,
    areas,
  };
}

function makeOcrProject(overrides: Partial<OcrProjectDocument> = {}): OcrProjectDocument {
  return {
    schemaVersion: 1,
    sourceFileName: '/home/secret/private/Scan Book.pdf',
    sourcePageCount: 2,
    pages: [
      makePage('p1', 1, [
        {
          id: 'area-text',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
          order: 1,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'The quik brown foks.\n\nSecond paragraph.',
            source: 'ocr',
            detectedLang: 'eng',
            userEdited: false,
            stale: true,
            uncertainWords: [
              { start: 4, end: 8, conf: 42, box: { x: 0.15, y: 0.12, w: 0.1, h: 0.03 } },
              { start: 15, end: 19, conf: 55, box: { x: 0.35, y: 0.12, w: 0.1, h: 0.03 } },
            ],
          },
        },
        {
          id: 'area-notes',
          type: 'text',
          semanticRole: 'note',
          rect: { x: 0.1, y: 0.55, w: 0.8, h: 0.15 },
          order: 2,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: '1. Footnot text.',
            source: 'ocr',
            detectedLang: 'eng',
            userEdited: false,
            stale: false,
            uncertainWords: [{ start: 3, end: 10, conf: 40 }],
          },
        },
        {
          id: 'area-unrecognized',
          type: 'text',
          rect: { x: 0.1, y: 0.72, w: 0.8, h: 0.1 },
          order: 3,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
        {
          id: 'area-image',
          type: 'image',
          rect: { x: 0.1, y: 0.84, w: 0.3, h: 0.1 },
          order: 4,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
        {
          id: 'area-ignored',
          type: 'ignored',
          rect: { x: 0.0, y: 0.0, w: 1.0, h: 0.05 },
          order: 0,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
      makePage('p2', 2, [
        {
          id: 'area-page2',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
          order: 1,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'SECRET_UNSELECTED_PAGE_TWO_TEXT',
            source: 'ocr',
            detectedLang: 'eng',
            userEdited: false,
            stale: false,
            uncertainWords: [],
          },
        },
      ]),
    ],
    cover: { kind: 'area', pageId: 'p1', areaId: 'area-image', applyPageCleanup: false },
    descriptionXml: '',
    ...overrides,
  };
}

function makeOcrState(
  docId: string,
  selectedAreaId: string | null = 'area-text',
  project: OcrProjectDocument = makeOcrProject(),
): OcrEditorUiState {
  const base = createOcrUiState({
    sessionId: 'ocr-session-secret-1',
    docId,
    project,
    projectPath: '/home/secret/private/my-book.fb2ocr',
    fb2TreeWasVisible: true,
  });
  return {
    ...base,
    selectedAreaId,
  };
}

async function createOcrCatalogueHarness(
  options: {
    doc?: Document;
    selectedAreaId?: string | null;
    project?: OcrProjectDocument;
  } = {},
) {
  const document = options.doc ?? book();
  const ocrState = makeOcrState(
    document.docId,
    options.selectedAreaId === undefined ? 'area-text' : options.selectedAreaId,
    options.project,
  );
  const draft = new OcrAreaTextDraft(ocrState);
  const copy = new WorkingCopy(document);
  let next = 1;
  const ctx = buildWorkingContext({
    document,
    version: '0.0.17-rc',
    activeView: 'page',
    uiLanguage: 'en',
    modified: false,
    selection: null,
    caret: null,
    request: { kind: 'general', source: 'panel' },
    preExistingErrors: 0,
    mode: 'ocr',
    ocr: draft.workingContextData(),
  });
  const deps: CatalogueDeps = {
    copy,
    selection: selectionHolder({
      kind: 'none',
      anchor: { nodeId: 'n13', offset: 0 },
      head: { nodeId: 'n13', offset: 0 },
    }),
    context: () =>
      ({ ...ctx, activeArea: draft.activeAreaSummary() }) as unknown as Record<string, unknown>,
    changesInThisRequest: () => 0,
    startedAt: Date.now() - 1000,
    fragmentToXml: (nodes) => Promise.resolve(fakeToXml(nodes as unknown as ModelNodeJson[])),
    fragmentFromXml: (xml, parent) => {
      try {
        return Promise.resolve(fakeFromXml(xml, parent, copy.document));
      } catch (error) {
        return Promise.reject(error);
      }
    },
    nextNodeId: () => `sc_${next++}`,
    runRegex: inPlaceRegex,
    applyChange: async <T extends object>(
      _key: string,
      change: () => Promise<T>,
    ): Promise<T | ToolErrorEnvelope> => {
      const checkpoint = copy.checkpoint();
      try {
        return await change();
      } catch (error) {
        copy.rollback(checkpoint);
        const body = (error as { body?: ToolErrorEnvelope['error'] }).body;
        return { error: body ?? { code: 'internal', message: String(error) } };
      }
    },
    ocrArea: draft.toCatalogueDeps(),
  };
  const catalogue = await createCatalogue(deps, { mode: 'ocr' });
  activeCatalogue = catalogue;
  return { catalogue, copy, draft, ocrState, ctx };
}

function customAiSettings(mode: Settings['ai']['mode'] = 'custom'): Settings {
  const settings = defaultSettings();
  settings.ai.mode = mode;
  settings.ai.custom = { address: 'http://127.0.0.1:8787/v1', key: '', model: 'ocr-test-model' };
  return settings;
}

function toolCallsOutcome(calls: { name: string; args: Record<string, unknown> }[]): AiOutcome {
  return {
    ok: true,
    status: 200,
    elapsedMs: 4,
    body: {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: calls.map((call, i) => ({
              id: `call_${i + 1}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          },
        },
      ],
    },
  };
}

function textOutcome(content: string): AiOutcome {
  return {
    ok: true,
    status: 200,
    elapsedMs: 4,
    body: {
      choices: [
        {
          finish_reason: 'stop',
          message: { role: 'assistant', content },
        },
      ],
    },
  };
}

describe('Manual OCR mode AI catalogue (FR-009a, contracts/ai-catalogue.md)', () => {
  it('exposes strictly the 8 OCR tools and rejects all 21 FB2/body/table/script tools', async () => {
    const { catalogue } = await createOcrCatalogueHarness();

    const listedNames = catalogue.listed().map((t) => t.name);
    expect(listedNames).toEqual([...OCR_MODE_TOOL_NAMES, ...HELP_TOOL_NAMES, 'enable_tool_group']);
    expect(listedNames).toHaveLength(20);

    const openAiNames = catalogue.tools().map((t) => t.function.name);
    expect(openAiNames).toEqual([...OCR_MODE_TOOL_NAMES, ...HELP_TOOL_NAMES, 'enable_tool_group']);

    // Every one of the 21 excluded FB2/body/table/script/backup tools must be rejected.
    const allowedSet = new Set<string>(OCR_MODE_TOOL_NAMES);
    const excluded = TOOL_NAMES.filter((name) => !allowedSet.has(name));
    expect(excluded).toHaveLength(21);

    for (const toolName of excluded) {
      const outcome = await catalogue.call(toolName, {});
      expect(outcome.isError, `expected excluded tool ${toolName} to fail`).toBe(true);
      expect(outcome.error?.code).toBe('unknownTool');
    }

    // Sanity check: FB2 and Package tool lists remain untouched.
    expect(TOOL_NAMES).toHaveLength(26);
    expect(PACKAGE_MODE_TOOL_NAMES).toHaveLength(5);
  });

  it('allows set_description metadata edits while refusing coverpage mutations', async () => {
    const doc = book();
    doc.description.titleInfo.coverpage = [{ href: '#ocr-cover.jpg' }];
    const { catalogue, copy } = await createOcrCatalogueHarness({ doc });

    // Editing bookTitle, authors, and annotation succeeds and preserves coverpage.
    const okRes = await catalogue.call('set_description', {
      description: {
        titleInfo: {
          bookTitle: 'Proofread OCR Book',
          authors: [{ firstName: 'Jane', lastName: 'Austen' }],
          annotation: { xml: '<p>Clean OCR annotation.</p>' },
        },
      },
    });
    expect(okRes.isError).toBe(false);
    expect(copy.document.description.titleInfo.bookTitle).toBe('Proofread OCR Book');
    expect(copy.document.description.titleInfo.authors).toHaveLength(1);
    expect(copy.document.description.titleInfo.coverpage).toEqual([{ href: '#ocr-cover.jpg' }]);

    // Mutating titleInfo.coverpage is refused cleanly.
    const badTitleCover = await catalogue.call('set_description', {
      description: { titleInfo: { coverpage: [{ href: '#evil.png' }] } },
    });
    expect(badTitleCover.isError).toBe(true);
    expect(badTitleCover.error?.code).toBe('invalidArguments');
    expect(badTitleCover.error?.message).toMatch(/Page view|PDF Pages/i);
    expect(copy.document.description.titleInfo.coverpage).toEqual([{ href: '#ocr-cover.jpg' }]);

    // Mutating srcTitleInfo.coverpage is also refused cleanly.
    const badSrcCover = await catalogue.call('set_description', {
      description: { srcTitleInfo: { coverpage: [{ href: '#evil2.png' }] } },
    });
    expect(badSrcCover.isError).toBe(true);
    expect(badSrcCover.error?.code).toBe('invalidArguments');
  });

  it('reads active Text and Notes areas with plain text and uncertainWords (without image boxes)', async () => {
    const { catalogue } = await createOcrCatalogueHarness({ selectedAreaId: 'area-text' });
    const textRes = await catalogue.call('get_ocr_area_text', {});
    expect(textRes.isError).toBe(false);
    expect(textRes.result).toEqual({
      areaId: 'area-text',
      pageNumber: 1,
      type: 'text',
      language: 'eng',
      detectedLang: 'eng',
      userEdited: false,
      stale: true,
      text: 'The quik brown foks.\n\nSecond paragraph.',
      uncertainWords: [
        { start: 4, end: 8, word: 'quik', conf: 42 },
        { start: 15, end: 19, word: 'foks', conf: 55 },
      ],
    });
    expect(textRes.text).not.toContain('box');
    await catalogue.close();
    activeCatalogue = null;

    // Also works for a selected Notes area.
    const notesHarness = await createOcrCatalogueHarness({ selectedAreaId: 'area-notes' });
    const notesRes = await notesHarness.catalogue.call('get_ocr_area_text', {});
    expect(notesRes.isError).toBe(false);
    expect(notesRes.result).toMatchObject({
      areaId: 'area-notes',
      pageNumber: 1,
      type: 'text',
      text: '1. Footnot text.',
      uncertainWords: [{ start: 3, end: 10, word: 'Footnot', conf: 40 }],
    });
  });

  it('rejects get_ocr_area_text and set_ocr_area_text for unselected, image, ignored, unrecognized, or oversized inputs', async () => {
    // No area selected
    const noneHarness = await createOcrCatalogueHarness({ selectedAreaId: null });
    expect((await noneHarness.catalogue.call('get_ocr_area_text', {})).error?.code).toBe(
      'noActiveOcrTextArea',
    );
    expect(
      (await noneHarness.catalogue.call('set_ocr_area_text', { text: 'hello' })).error?.code,
    ).toBe('noActiveOcrTextArea');
    await noneHarness.catalogue.close();
    activeCatalogue = null;

    // Image area selected
    const imgHarness = await createOcrCatalogueHarness({ selectedAreaId: 'area-image' });
    expect((await imgHarness.catalogue.call('get_ocr_area_text', {})).error?.code).toBe(
      'noActiveOcrTextArea',
    );
    expect(
      (await imgHarness.catalogue.call('set_ocr_area_text', { text: 'hello' })).error?.code,
    ).toBe('noActiveOcrTextArea');
    await imgHarness.catalogue.close();
    activeCatalogue = null;

    // Ignored area selected
    const ignHarness = await createOcrCatalogueHarness({ selectedAreaId: 'area-ignored' });
    expect((await ignHarness.catalogue.call('get_ocr_area_text', {})).error?.code).toBe(
      'noActiveOcrTextArea',
    );
    expect(
      (await ignHarness.catalogue.call('set_ocr_area_text', { text: 'hello' })).error?.code,
    ).toBe('noActiveOcrTextArea');
    await ignHarness.catalogue.close();
    activeCatalogue = null;

    // Unrecognized Text area -> get_ocr_area_text reports areaNotRecognized
    const unrecHarness = await createOcrCatalogueHarness({ selectedAreaId: 'area-unrecognized' });
    expect((await unrecHarness.catalogue.call('get_ocr_area_text', {})).error?.code).toBe(
      'areaNotRecognized',
    );
    await unrecHarness.catalogue.close();
    activeCatalogue = null;

    // Oversized (> 512 KiB) text rejected cleanly
    const textHarness = await createOcrCatalogueHarness({ selectedAreaId: 'area-text' });
    const huge = 'a'.repeat(MAX_OCR_AREA_TEXT_BYTES + 1);
    const bigRes = await textHarness.catalogue.call('set_ocr_area_text', { text: huge });
    expect(bigRes.isError).toBe(true);
    expect(bigRes.error?.code).toBe('tooLarge');
    expect(textHarness.draft.changed).toBe(false);
  });

  it('stages set_ocr_area_text on working copy, preserves newlines, prunes overlapping uncertainWords, and updates get_context/get_ocr_area_text', async () => {
    const { catalogue, draft, ocrState } = await createOcrCatalogueHarness({
      selectedAreaId: 'area-text',
    });

    // Fix only the first uncertain word ("quik" -> "quick"); second ("foks") shifts cleanly by +1.
    const res1 = await catalogue.call('set_ocr_area_text', {
      text: 'The quick brown foks.\r\n\r\nSecond paragraph.',
    });
    expect(res1.isError).toBe(false);
    expect(res1.result).toEqual({
      areaId: 'area-text',
      pageNumber: 1,
      type: 'text',
      charCount: 40,
      userEdited: true,
      stale: false,
      uncertainWordCount: 1,
    });
    expect(draft.changed).toBe(true);

    // Live ocrState was NOT mutated while staged!
    expect(ocrState.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quik brown foks.\n\nSecond paragraph.',
    );

    // Subsequent get_ocr_area_text reads back staged draft with LF newlines and shifted span.
    const readBack = await catalogue.call('get_ocr_area_text', {});
    expect(readBack.isError).toBe(false);
    expect(readBack.result).toMatchObject({
      text: 'The quick brown foks.\n\nSecond paragraph.',
      userEdited: true,
      stale: false,
      uncertainWords: [{ start: 16, end: 20, word: 'foks', conf: 55 }],
    });

    // get_context reflects staged metadata counts without leaking text.
    const ctxRes = await catalogue.call('get_context', {});
    expect(ctxRes.isError).toBe(false);
    expect(ctxRes.result.activeArea).toMatchObject({
      id: 'area-text',
      userEdited: true,
      stale: false,
      charCount: 40,
      uncertainWordCount: 1,
    });

    // Direct helper check: editing both words clears all overlapping uncertainWords.
    expect(
      reconcileUncertainWords('The quik brown foks.', 'The quick brown fox.', [
        { start: 4, end: 8, conf: 42 },
        { start: 15, end: 19, conf: 55 },
      ]),
    ).toEqual([]);
  });

  it('supports list_ocr_page_areas and multi-area read/write across pages without leaking raw text in list output', async () => {
    const { catalogue, draft } = await createOcrCatalogueHarness({ selectedAreaId: 'area-text' });

    const listed = await catalogue.call('list_ocr_page_areas', {});
    expect(listed.isError).toBe(false);
    expect(listed.result).toMatchObject({
      pageNumber: 1,
      totalPages: 2,
      ignored: false,
      isFullPageCover: false,
    });
    const areas = listed.result.areas as Array<Record<string, unknown>>;
    expect(areas.map((a) => a.areaId)).toEqual(['area-text', 'area-notes', 'area-unrecognized']);
    // Metadata only — never raw text or bounding rectangles.
    expect(JSON.stringify(listed.result)).not.toContain('The quik brown foks');
    expect(JSON.stringify(listed.result)).not.toContain('1. Footnot text.');
    expect(JSON.stringify(listed.result)).not.toContain('"rect"');

    // Read an explicit non-selected area by areaId (notes on page 1) and page 2 area.
    const readNotes = await catalogue.call('get_ocr_area_text', { areaId: 'area-notes' });
    expect(readNotes.isError).toBe(false);
    expect(readNotes.result).toMatchObject({
      areaId: 'area-notes',
      pageNumber: 1,
      type: 'text',
      text: '1. Footnot text.',
    });

    const readPage2 = await catalogue.call('get_ocr_area_text', {
      pageNumber: 2,
      areaId: 'area-page2',
    });
    expect(readPage2.isError).toBe(false);
    expect(readPage2.result).toMatchObject({
      areaId: 'area-page2',
      pageNumber: 2,
      text: 'SECRET_UNSELECTED_PAGE_TWO_TEXT',
    });

    // Reject image/ignored targets even when passed by explicit areaId.
    const badImg = await catalogue.call('get_ocr_area_text', { areaId: 'area-image' });
    expect(badImg.isError).toBe(true);
    expect(badImg.error?.code).toBe('noActiveOcrTextArea');

    // Stage edits across two different areas on two pages and verify atomic buildAfterProject.
    const w1 = await catalogue.call('set_ocr_area_text', {
      areaId: 'area-notes',
      text: '1. Footnote text.',
    });
    const w2 = await catalogue.call('set_ocr_area_text', {
      pageNumber: 2,
      areaId: 'area-page2',
      text: 'Clean page two text.',
    });
    expect(w1.isError).toBe(false);
    expect(w2.isError).toBe(false);
    expect(draft.stagedCount).toBe(2);

    const after = draft.buildAfterProject();
    expect(after?.pages[0]!.areas[1]!.recognition?.text).toBe('1. Footnote text.');
    expect(after?.pages[1]!.areas[0]!.recognition?.text).toBe('Clean page two text.');
    // Untouched area on page 1 stays intact.
    expect(after?.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quik brown foks.\n\nSecond paragraph.',
    );
  });
});

describe('Manual OCR AI request loop: commit, one-step undo/redo, syncState, cancel & privacy', () => {
  async function setupOcrLoop(outcomes: AiOutcome[], onComplete?: (body: ChatRequest) => void) {
    const syncCalls: { sessionId: string; project: OcrProjectDocument }[] = [];
    const bodies: ChatRequest[] = [];
    const queue = [...outcomes];
    const rpc = fakeRpc({
      'doc.validate': (params: unknown) =>
        validateDocument((params as { document: Document }).document),
      'ai.complete': (params: unknown) => {
        const body = (params as { body: ChatRequest }).body;
        bodies.push(body);
        onComplete?.(body);
        const next = queue.shift();
        if (!next) throw new Error('no scripted outcome left');
        return next;
      },
      'ocrProject.syncState': (params: unknown) => {
        syncCalls.push(params as { sessionId: string; project: OcrProjectDocument });
        return { ok: true };
      },
      'log.error': {},
      'job.cancel': {},
      'schema.text': { files: [], notice: '' },
    });
    const ctx = await makeContext({ rpc: rpc.client, dialogs: fakeDialogs() });
    const { store } = ctx;
    activeStore = store;
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-1';
    const ocrState = makeOcrState(doc.docId, 'area-text');

    actions.setSettings(store, customAiSettings('custom'));
    actions.setConnection(store, 'connected');
    store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      ocrState,
    });
    actions.setDocument(store, doc);
    startAssistant(store);
    return { ctx, store, rpc, syncCalls, bodies, ocrState };
  }

  it('commits OCR area text edit with one-step undo/redo and ocrProject.syncState, and keeps outbound requests private', async () => {
    const { ctx, store, syncCalls, bodies } = await setupOcrLoop([
      toolCallsOutcome([{ name: 'get_ocr_area_text', args: {} }]),
      toolCallsOutcome([
        {
          name: 'set_ocr_area_text',
          args: { text: 'The quick brown fox.\n\nSecond paragraph.' },
        },
      ]),
      textOutcome('Fixed two OCR typos in the active text area.'),
    ]);

    const outcome = await startRequest(ctx, {
      origin: 'panel',
      instruction: 'Fix OCR typos',
      selection: null,
    });
    expect(outcome.kind).toBe('committed');

    // Committed state in store.ocrState
    const afterArea = store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(afterArea.recognition).toMatchObject({
      text: 'The quick brown fox.\n\nSecond paragraph.',
      userEdited: true,
      stale: false,
      uncertainWords: [],
    });
    expect(store.getState().ocrState!.modified).toBe(true);
    expect(store.getState().modified).toBe(true);

    // Synced to core on commit
    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0]!.sessionId).toBe('ocr-session-secret-1');
    expect(syncCalls[0]!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quick brown fox.\n\nSecond paragraph.',
    );

    // One single undoable step registered under 'page'
    expect(ctx.undo.undoDepth).toBe(1);
    expect(ctx.undo.peekUndo()?.view).toBe('page');

    // Undo restores previous text, flags, uncertainWords, clean modified flag, and syncs to core
    expect(ctx.undo.undo()).toBe(true);
    const undoneArea = store.getState().ocrState!.project.pages[0]!.areas[0]!;
    expect(undoneArea.recognition).toMatchObject({
      text: 'The quik brown foks.\n\nSecond paragraph.',
      userEdited: false,
      stale: true,
    });
    expect(undoneArea.recognition?.uncertainWords).toHaveLength(2);
    expect(store.getState().ocrState!.modified).toBe(false);
    expect(store.getState().modified).toBe(false);
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[1]!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quik brown foks.\n\nSecond paragraph.',
    );

    // Redo reapplies updated text and syncs to core
    expect(ctx.undo.redo()).toBe(true);
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quick brown fox.\n\nSecond paragraph.',
    );
    expect(store.getState().ocrState!.modified).toBe(true);
    expect(syncCalls).toHaveLength(3);

    // Privacy check on EVERY outbound ChatRequest
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) {
      expect(() => assertChatRequestPrivate(body)).not.toThrow();
      expect(forbiddenRequestMembers(body)).toEqual([]);
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('/home/secret');
      expect(serialized).not.toContain('my-book.fb2ocr');
      expect(serialized).not.toContain('ocr-session-secret-1');
      expect(serialized).not.toContain('SECRET_UNSELECTED_PAGE_TWO_TEXT');
      expect(serialized).not.toContain('1. Footnot text.');
      expect(serialized).not.toContain('data:image');
      expect(serialized).not.toContain('%PDF-');
    }
    // Activity log summaries contain page/char counts only, never raw OCR text
    const toolEntries = store
      .getState()
      .ai.conversation.activity.filter((e) => e.kind === 'tool.call');
    const summariesJson = JSON.stringify(toolEntries);
    expect(summariesJson).toContain('Read OCR text of page 1');
    expect(summariesJson).toContain('Updated OCR text of page 1');
    expect(summariesJson).not.toContain('The quick brown fox.');
    expect(summariesJson).not.toContain('/home/secret');
  });

  it('commits combined Description + OCR area edits atomically as one undoable step', async () => {
    const { ctx, store, syncCalls } = await setupOcrLoop([
      toolCallsOutcome([
        {
          name: 'set_description',
          args: { description: { titleInfo: { bookTitle: 'New OCR Title' } } },
        },
        { name: 'set_ocr_area_text', args: { text: 'Corrected text.' } },
      ]),
      textOutcome('Updated both the book title and the OCR area text.'),
    ]);

    const outcome = await startRequest(ctx, {
      origin: 'panel',
      instruction: 'Fix title and area text',
      selection: null,
    });
    expect(outcome.kind).toBe('committed');
    expect(store.getState().document!.description.titleInfo.bookTitle).toBe('New OCR Title');
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'Corrected text.',
    );
    expect(ctx.undo.undoDepth).toBe(1);
    expect(syncCalls).toHaveLength(1);

    // One undo reverts BOTH Description and OCR area text
    expect(ctx.undo.undo()).toBe(true);
    expect(store.getState().document!.description.titleInfo.bookTitle).toBe('Alpha');
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quik brown foks.\n\nSecond paragraph.',
    );
    expect(store.getState().ocrState!.modified).toBe(false);
    expect(syncCalls).toHaveLength(2);

    // One redo reapplies BOTH
    expect(ctx.undo.redo()).toBe(true);
    expect(store.getState().document!.description.titleInfo.bookTitle).toBe('New OCR Title');
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'Corrected text.',
    );
    expect(store.getState().ocrState!.modified).toBe(true);
    expect(syncCalls).toHaveLength(3);
  });

  it('discards staged OCR area edit completely on Cancel without mutating live state or undo stack', async () => {
    let exchangeCount = 0;
    const { ctx, store, syncCalls } = await setupOcrLoop(
      [
        toolCallsOutcome([{ name: 'set_ocr_area_text', args: { text: 'SHOULD_BE_DISCARDED' } }]),
        textOutcome('Should never commit'),
      ],
      () => {
        exchangeCount += 1;
        if (exchangeCount === 2) {
          cancelRequest(store);
        }
      },
    );

    const outcome = await startRequest(ctx, {
      origin: 'panel',
      instruction: 'Proofread and cancel mid-flight',
      selection: null,
    });
    expect(outcome.kind).toBe('cancelled');
    expect(store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'The quik brown foks.\n\nSecond paragraph.',
    );
    expect(store.getState().ocrState!.modified).toBe(false);
    expect(store.getState().modified).toBe(false);
    expect(syncCalls).toHaveLength(0);
    expect(ctx.undo.undoDepth).toBe(0);
  });
});

describe('Manual OCR WorkingContext, systemPrompt & summaries privacy', () => {
  it('strips filesystem paths from WorkingContext and scopes systemPrompt cleanly', () => {
    const doc = fakeDocument();
    const ocrState = makeOcrState(doc.docId, 'area-text');
    const ocrData = ocrWorkingContextFromState(ocrState);

    expect(ocrData.sourceFileName).toBe('Scan Book.pdf');
    expect(ocrData.pageNumber).toBe(1);
    expect(ocrData.totalPages).toBe(2);
    expect(ocrData.activeArea).toEqual({
      id: 'area-text',
      type: 'text',
      language: 'eng',
      sectionTitle: false,
      semanticRole: 'body',
      inlineStyleCount: 0,
      userEdited: false,
      stale: true,
      charCount: 39,
      uncertainWordCount: 2,
    });

    // Windows path sanitization as well
    const winData = ocrWorkingContextFromState({
      ...ocrState,
      sourceFileName: 'C:\\Users\\Alice\\Scans\\Volume 1.pdf',
    });
    expect(winData.sourceFileName).toBe('Volume 1.pdf');

    const ctx = buildWorkingContext({
      document: doc,
      version: '0.0.17-rc',
      activeView: 'page',
      uiLanguage: 'en',
      modified: false,
      selection: null,
      caret: null,
      request: { kind: 'general', source: 'panel' },
      preExistingErrors: 0,
      mode: 'ocr',
      ocr: ocrData,
    });

    expect(ctx.mode).toBe('ocr');
    expect(ctx.sourceFileName).toBe('Scan Book.pdf');
    expect(ctx.outline).toEqual([]);
    expect(ctx.scriptsAvailable).toBe(false);
    expect(ctx.caret).toBeNull();

    const prompt = systemPrompt(ctx);
    expect(prompt).toContain('Manual OCR mode');
    expect(prompt).toContain('Scan Book.pdf');
    expect(prompt).toContain('list_ocr_page_areas');
    expect(prompt).toContain('get_ocr_area_text');
    expect(prompt).toContain('set_ocr_area_text');
    expect(prompt).toContain('coverpage');
    expect(prompt).toContain('no visual access to scan images');
    expect(prompt).toContain(DATA_BOUNDARY_LINE);
    expect(prompt).not.toContain('/home/secret');
    expect(prompt).not.toContain('my-book.fb2ocr');
    expect(prompt).not.toContain('SECRET_UNSELECTED_PAGE_TWO_TEXT');

    const chatBody: ChatRequest = {
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: 'Proofread this area' },
      ],
    };
    expect(() => assertChatRequestPrivate(chatBody)).not.toThrow();
    expect(forbiddenRequestMembers(chatBody)).toEqual([]);
  });

  it('produces localized summaries for OCR tools using page and character counts only', () => {
    const t = i18next.getFixedT('en');
    const doc = fakeDocument();

    expect(
      callSummary(t, { name: 'list_ocr_page_areas', args: { pageNumber: 2 } }, doc, {
        ocrPageNumber: 3,
      }),
    ).toBe('Listed OCR areas on page 2');

    expect(
      resultSummary(
        t,
        { name: 'list_ocr_page_areas', args: { pageNumber: 2 } },
        { pageNumber: 2, areas: [{ areaId: 'a1' }, { areaId: 'a2' }] },
        doc,
      ),
    ).toBe('Listed 2 OCR area(s) on page 2');

    expect(
      callSummary(t, { name: 'get_ocr_area_text', args: {} }, doc, {
        ocrPageNumber: 3,
        ocrCharCount: 420,
      }),
    ).toBe('Read OCR text of page 3 (420 characters)');

    expect(
      callSummary(t, { name: 'set_ocr_area_text', args: { text: 'Confidential body text' } }, doc, {
        ocrPageNumber: 3,
      }),
    ).toBe('Updated OCR text of page 3 (22 characters)');

    expect(
      resultSummary(
        t,
        { name: 'get_ocr_area_text', args: {} },
        { pageNumber: 3, text: 'Secret text' },
        doc,
      ),
    ).toBe('Read OCR text of page 3 (11 characters)');

    expect(
      resultSummary(
        t,
        { name: 'set_ocr_area_text', args: { text: 'Secret replacement' } },
        { pageNumber: 3, charCount: 18 },
        doc,
      ),
    ).toBe('Updated OCR text of page 3 (18 characters)');
  });
});

describe('Manual OCR mode disabled AI silence (FR-009a)', () => {
  it('renders AiPanel and DisabledPanel as null in ocr mode when AI is disabled, and hides ai.toggle without loading chunk', async () => {
    const store = createAppStore();
    activeStore = store;
    const rpc = fakeRpc({
      'app.info': { apiMinor: 23 },
      'ai.services': { services: [], issues: [] },
    });
    const services = createAppServices({ store, platform: 'linux', rpc: rpc.client });
    const doc = fakeDocument();
    doc.docId = 'ocr-disabled-doc';

    const loadAssistant = vi.fn(() => Promise.resolve({} as never));
    unregisterAiFeature(store);
    const feature = registerAiFeature(services, { loadAssistant });

    actions.setSettings(store, customAiSettings('disabled'));
    store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      ocrState: makeOcrState(doc.docId, 'area-text'),
    });
    actions.setDocument(store, doc);
    actions.setAiPanelVisible(store, true);

    // Wait for async app.info version check
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(feature.status).toBe('disabled');
    expect(feature.inert).toBe(false);
    expect(loadAssistant).not.toHaveBeenCalled();

    const ctx = await makeContext({ store, rpc: rpc.client });
    expect(services.commands.isVisible('ai.toggle', ctx)).toBe(false);
    expect(services.commands.isEnabled('ai.toggle', ctx)).toBe(false);

    // Attempting to toggle in OCR disabled mode is a no-op and never loads the chunk.
    await feature.toggle(ctx);
    expect(loadAssistant).not.toHaveBeenCalled();

    // AiPanel renders null when editorMode === 'ocr' and settings.ai.mode === 'disabled'
    const aiRender = render(
      createElement(AppProvider, { services, children: createElement(AiPanel) }),
    );
    expect(aiRender.container.innerHTML).toBe('');
    aiRender.unmount();

    // DisabledPanel also renders null in 'ocr' mode
    const disabledRender = render(
      createElement(AppProvider, { services, children: createElement(DisabledPanel) }),
    );
    expect(disabledRender.container.innerHTML).toBe('');
    disabledRender.unmount();
  });

  it('shows the OCR no-active-area hint in AiPanel when enabled without a recognized text area, and hides it when one is selected', async () => {
    const store = createAppStore();
    activeStore = store;
    const rpc = fakeRpc({
      'app.info': { apiMinor: 23 },
      'ai.services': { services: [], issues: [] },
    });
    const services = createAppServices({ store, platform: 'linux', rpc: rpc.client });
    const doc = fakeDocument();
    doc.docId = 'ocr-enabled-doc';

    actions.setSettings(store, customAiSettings('custom'));
    store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      ocrState: makeOcrState(doc.docId, 'area-image'),
    });
    actions.setDocument(store, doc);
    actions.updateAi(store, { on: true, loaded: true });

    const rendered = render(
      createElement(AppProvider, { services, children: createElement(AiPanel) }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(rendered.queryByTestId('ai-ocr-mode-hint')).not.toBeNull();

    act(() => {
      actions.updateOcrState(store, { selectedAreaId: 'area-text' });
    });
    expect(rendered.queryByTestId('ai-ocr-mode-hint')).toBeNull();
    rendered.unmount();
  });
});
