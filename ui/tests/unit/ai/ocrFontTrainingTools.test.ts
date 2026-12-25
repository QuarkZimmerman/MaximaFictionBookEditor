/**
 * Feature 028 (US4, T042; FR-022..FR-025): unit & contract tests for the 5 deferred OCR Font
 * Training MCP tools (`get_ocr_font_training_state`, `list_ocr_training_lines`,
 * `edit_ocr_training_dataset`, `propose_ocr_font_training_run`, `manage_ocr_trained_font`)
 * covering deferred activation via `enable_tool_group`, `best`-vs-`fast` pack diagnostics,
 * unsupported-character detection (e.g., Latin `I` in `rus`), proposal gating, and strict
 * privacy (zero line-crop PNGs, `.traineddata` bytes, or raw OS paths).
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { ActionProposalSpec, AiBridgeRuntime } from '@/ai/assistant';
import { createCatalogue, OCR_FONT_TRAINING_TOOL_NAMES, type Catalogue } from '@/ai/catalogue';
import { containsRawOsPath } from '@/ai/tools/payloadLimits';
import { createOcrUiState, type OcrEditorUiState } from '@/features/ocr/ocrSessionModel';
import { createOcrAiBridges } from '@/features/ocr/workspace/ocrAiBridge';
import { actions } from '@/model/store';
import type { OcrProjectDocument, OcrTrainingSampleLine } from '@/rpc/types';
import { WorkingCopy } from '@/scripting/workingCopy';

import { fakeDialogs, fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';
import { book, fakeFromXml, fakeToXml, inPlaceRegex } from './catalogueHarness';

let activeCatalogue: Catalogue | null = null;

afterEach(async () => {
  if (activeCatalogue) {
    await activeCatalogue.close();
    activeCatalogue = null;
  }
});

function makeTrainingSample(
  id: string,
  text: string,
  status: 'pending' | 'confirmed' | 'excluded' = 'confirmed',
  y = 0.1,
): OcrTrainingSampleLine {
  return {
    id,
    pageId: 'p1',
    areaId: 'a1',
    rect: { x: 0.1, y, w: 0.8, h: 0.05 },
    imageEntry: `fonts/pf_ru1/lines/${id}.png`,
    rawOcrText: 'RAW',
    text,
    status,
    manualCrop: false,
  };
}

function makeProjectWithFont(): OcrProjectDocument {
  return {
    schemaVersion: 3,
    sourceFileName: '/home/secret/Book.pdf',
    sourcePageCount: 1,
    defaultLanguage: 'rus',
    pages: [
      {
        id: 'p1',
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
        areas: [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 },
            order: 1,
            language: 'project:pf_ru1',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: {
              text: 'Шлезвиг-Гольштейн',
              source: 'ocr',
              detectedLang: 'rus',
              userEdited: false,
              stale: false,
              uncertainWords: [],
            },
          },
        ],
      },
    ],
    cover: null,
    descriptionXml: '',
    trainedFonts: [
      {
        id: 'pf_ru1',
        name: 'Russian Font 1',
        baseLanguage: 'rus',
        modelEntry: 'fonts/pf_ru1/model.traineddata',
        hasModel: true,
        iteration: 1,
        baselineCer: 0.08,
        trainedCer: 0.02,
        samples: [
          makeTrainingSample('l1', 'Шлезвиг-Гольштейн', 'confirmed', 0.1),
          makeTrainingSample('l2', 'I', 'confirmed', 0.2),
        ],
        history: [
          {
            iteration: 1,
            timestamp: '2026-12-24T12:00:00Z',
            preset: 'quick',
            startedFrom: 'base',
            stepsRun: 60,
            trainLines: 2,
            evalLines: 0,
            baselineCer: 0.08,
            trainedCer: 0.02,
          },
        ],
      },
    ],
  };
}

async function setupFontTrainingHarness(opts: { proposalDecision?: 'approve' | 'decline' } = {}) {
  const rpc = fakeRpc({
    'ocr.report': {
      packs: [
        {
          code: 'rus',
          fb2Lang: 'ru',
          script: 'Cyrillic',
          layer: 'bundled',
          path: '/opt/mfbe/ocr/rus.traineddata',
          sizeBytes: 15_000_000,
          overridesBundled: false,
          bundled: true,
          modelPrecision: 'best',
          trainable: true,
        },
        {
          code: 'eng',
          fb2Lang: 'en',
          script: 'Latin',
          layer: 'user',
          path: '/home/secret/ocr/eng.traineddata',
          sizeBytes: 3_000_000,
          overridesBundled: true,
          bundled: false,
          modelPrecision: 'fast',
          trainable: false,
        },
      ],
      osdAvailable: true,
      osdLayer: 'bundled',
      activeFolder: '/opt/mfbe/ocr',
      customFolder: '',
      customFolderIssue: null,
      passedOver: [],
    },
    'ocrProject.syncState': { ok: true },
    'ocrProject.extractTrainingLines': () => ({
      lines: [makeTrainingSample('l3', 'Новая строка', 'pending', 0.35)],
    }),
    'ocrProject.validateTraining': (params: unknown) => {
      const p = params as { baseLanguage: string; samples: OcrTrainingSampleLine[] };
      const confirmed = p.samples.filter((s) => s.status === 'confirmed' && s.text.trim());
      const unsupportedLines = confirmed
        .filter((s) => p.baseLanguage === 'rus' && /[A-Za-z]/.test(s.text))
        .map((s) => ({
          id: s.id,
          chars: [...new Set(s.text.match(/[A-Za-z]/g) ?? [])],
        }));
      return {
        ok: p.baseLanguage === 'rus' && confirmed.length > unsupportedLines.length,
        baseLanguage: p.baseLanguage,
        baseStatus: p.baseLanguage === 'rus' ? 'trainable' : 'nonTrainable',
        confirmedCount: confirmed.length,
        usableConfirmedCount: confirmed.length - unsupportedLines.length,
        skippedConfirmedCount: unsupportedLines.length,
        unsupportedChars: [...new Set(unsupportedLines.flatMap((u) => u.chars))],
        unsupportedLines,
      };
    },
  });

  const ctx = await makeContext({ rpc: rpc.client, dialogs: fakeDialogs() });
  actions.setSettings(ctx.store, defaultSettings());

  const doc = fakeDocument();
  const ocrState: OcrEditorUiState = {
    ...createOcrUiState({
      sessionId: 'sess-ft-1',
      docId: doc.docId,
      project: makeProjectWithFont(),
      projectPath: '/home/secret/Book.fb2ocr',
      fb2TreeWasVisible: true,
    }),
    selectedAreaId: 'a1',
  };
  ctx.store.setState({ editorMode: 'ocr', activeView: 'page', ocrState });
  actions.setDocument(ctx.store, doc);

  const proposals: ActionProposalSpec[] = [];
  const runtime: AiBridgeRuntime = {
    ctx,
    requestId: 'req-ft',
    isCancelled: () => false,
    requestProposal: async (spec) => {
      proposals.push(spec);
      return opts.proposalDecision ?? 'approve';
    },
  };
  const bridges = createOcrAiBridges(runtime);
  const copy = new WorkingCopy(book());
  const catalogue = await createCatalogue(
    {
      copy,
      selection: {
        get: () => ({
          kind: 'none',
          anchor: { nodeId: '', offset: 0 },
          head: { nodeId: '', offset: 0 },
        }),
        set: () => {},
      },
      context: () => ({}),
      changesInThisRequest: () => 0,
      startedAt: Date.now(),
      fragmentToXml: (nodes) => Promise.resolve(fakeToXml(nodes as never)),
      fragmentFromXml: (xml, parent) => Promise.resolve(fakeFromXml(xml, parent, copy.document)),
      nextNodeId: () => 'sc_1',
      runRegex: inPlaceRegex,
      ocrWorkflow: bridges.ocrWorkflow,
      ocrFontTraining: bridges.ocrFontTraining,
    },
    { mode: 'ocr' },
  );
  activeCatalogue = catalogue;
  return { ctx, catalogue, proposals };
}

describe('Feature 028 US4 — Deferred OCR Font Training MCP tools', () => {
  it('hides font training tools until enable_tool_group(font_training) activates them', async () => {
    const { catalogue } = await setupFontTrainingHarness();

    const initial = catalogue.tools().map((t) => t.function.name);
    for (const name of OCR_FONT_TRAINING_TOOL_NAMES) {
      expect(initial).not.toContain(name);
    }

    const enabled = await catalogue.call('enable_tool_group', { group: 'font_training' });
    expect(enabled.isError).toBe(false);
    expect(enabled.result.activated).toBe('font_training');

    const after = catalogue.tools().map((t) => t.function.name);
    for (const name of OCR_FONT_TRAINING_TOOL_NAMES) {
      expect(after).toContain(name);
    }
  });

  it('inspects font state, detects unsupported chars (Latin I in rus), edits dataset, and blocks fast-only packs', async () => {
    const { catalogue } = await setupFontTrainingHarness();
    await catalogue.call('enable_tool_group', { group: 'font_training' });

    const state = await catalogue.call('get_ocr_font_training_state', {});
    expect(state.isError).toBe(false);
    expect(containsRawOsPath(state.result)).toBe(false);
    expect(JSON.stringify(state.result)).not.toContain('model.traineddata');
    expect(state.result.projectDefaultLanguage).toBe('rus');
    const fonts = state.result.fonts as Array<{
      id: string;
      iterations: Array<{ sampleComparisons: unknown[] }>;
    }>;
    expect(fonts).toHaveLength(1);
    expect(fonts[0]!.iterations[0]!.sampleComparisons).toEqual([]);
    const packs = state.result.basePacks as Array<{
      code: string;
      name: string;
      enabled: boolean;
      trainable: boolean;
      modelPrecision: string;
    }>;
    expect(packs.find((p) => p.code === 'rus')).toMatchObject({
      code: 'rus',
      trainable: true,
      modelPrecision: 'best',
    });
    expect(packs.find((p) => p.code === 'eng')).toMatchObject({
      code: 'eng',
      trainable: false,
      modelPrecision: 'fast',
    });

    // list_ocr_training_lines flags Latin 'I' as unsupported under 'rus' with full counts and zero image paths.
    const lines = await catalogue.call('list_ocr_training_lines', {
      fontId: 'pf_ru1',
      status: 'unsupported',
    });
    expect(lines.isError).toBe(false);
    expect(lines.result.baseLanguage).toBe('rus');
    expect(lines.result.counts).toMatchObject({
      total: 2,
      confirmed: 2,
      pending: 0,
      excluded: 0,
      unsupported: 1,
    });
    expect(lines.result.total).toBe(1);
    expect((lines.result.lines as Array<Record<string, unknown>>)[0]).toMatchObject({
      lineId: 'l2',
      groundTruth: 'I',
      unsupportedChars: ['I'],
    });
    expect(JSON.stringify(lines.result)).not.toContain('.png');
    expect(JSON.stringify(lines.result)).not.toContain('imageEntry');

    // Collect + update + validate dataset.
    const collected = await catalogue.call('edit_ocr_training_dataset', {
      fontId: 'pf_ru1',
      action: 'collect_lines',
      targets: [{ pageNumber: 1, areaId: 'a1' }],
    });
    expect(collected.isError).toBe(false);
    expect(collected.result.addedCount).toBe(1);

    const updated = await catalogue.call('edit_ocr_training_dataset', {
      fontId: 'pf_ru1',
      action: 'update_lines',
      updates: [{ lineId: 'l2', status: 'excluded' }],
    });
    expect(updated.isError).toBe(false);
    expect(updated.result.updatedCount).toBe(1);

    const valArea = await catalogue.call('edit_ocr_training_dataset', {
      fontId: 'pf_ru1',
      action: 'validate_dataset',
      mode: 'area',
    });
    expect(valArea.isError).toBe(false);
    expect(valArea.result.ok).toBe(true);
    expect(valArea.result.modelPrecision).toBe('best');
    expect(valArea.result.unsupportedChars).toEqual([]);
    expect(valArea.result.advice).toEqual([]);

    // Trained font refuses switching to another base language ('eng') before showing proposal.
    const mismatchRefused = await catalogue.call('propose_ocr_font_training_run', {
      fontId: 'pf_ru1',
      baseLanguage: 'eng',
      mode: 'area',
    });
    expect(mismatchRefused.isError).toBe(false);
    expect(mismatchRefused.result.ok).toBe(false);

    // Excluding the only Cyrillic line leaves 0 usable confirmed lines -> pre-validation refuses without proposal.
    await catalogue.call('edit_ocr_training_dataset', {
      fontId: 'pf_ru1',
      action: 'update_lines',
      updates: [
        { lineId: 'l1', status: 'excluded' },
        { lineId: 'l2', status: 'confirmed' },
      ],
    });
    const allUnsupported = await catalogue.call('propose_ocr_font_training_run', {
      fontId: 'pf_ru1',
      baseLanguage: 'rus',
      mode: 'area',
    });
    expect(allUnsupported.isError).toBe(false);
    expect(allUnsupported.result.ok).toBe(false);
    expect(allUnsupported.result.usableConfirmedCount).toBe(0);
    expect(allUnsupported.result.unsupportedChars).toEqual(['I']);

    // Restore l1 confirmed and exclude l2 so project mode fails strictly on 10-line threshold.
    await catalogue.call('edit_ocr_training_dataset', {
      fontId: 'pf_ru1',
      action: 'update_lines',
      updates: [
        { lineId: 'l1', status: 'confirmed' },
        { lineId: 'l2', status: 'excluded' },
      ],
    });

    // Project mode requires 10 confirmed lines (only 1 confirmed -> refused before proposal).
    const tooFew = await catalogue.call('propose_ocr_font_training_run', {
      fontId: 'pf_ru1',
      baseLanguage: 'rus',
      mode: 'project',
    });
    expect(tooFew.isError).toBe(false);
    expect(tooFew.result.ok).toBe(false);
    expect(tooFew.result.minRequiredLines).toBe(10);
  });

  it('gates propose_ocr_font_training_run and deleting referenced fonts behind ActionProposalCard, and preserves recognized text on assign', async () => {
    const { ctx, catalogue, proposals } = await setupFontTrainingHarness({
      proposalDecision: 'decline',
    });
    await catalogue.call('enable_tool_group', { group: 'font_training' });

    // Area mode with 2 confirmed lines shows CPU-only proposal card; decline cancels cleanly.
    const declinedRun = await catalogue.call('propose_ocr_font_training_run', {
      fontId: 'pf_ru1',
      baseLanguage: 'rus',
      preset: 'quick',
      mode: 'area',
    });
    expect(declinedRun.isError).toBe(false);
    expect(declinedRun.result).toEqual({ approved: false, declined: true });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.kind).toBe('ocr_start_font_training');

    // Declining or failing validation on an untrained font with a different baseLanguage MUST NOT mutate font.baseLanguage (`T080`).
    actions.updateOcrState(ctx.store, (prev) => ({
      ...prev,
      project: {
        ...prev.project,
        trainedFonts: [
          ...(prev.project.trainedFonts ?? []),
          {
            id: 'pf_draft',
            name: 'Untrained Font',
            baseLanguage: 'rus',
            modelEntry: '',
            hasModel: false,
            iteration: 0,
            baselineCer: -1,
            trainedCer: -1,
            samples: [makeTrainingSample('ld1', 'Привет', 'confirmed', 0.1)],
            history: [],
          },
        ],
      },
    }));
    const refusedFastBase = await catalogue.call('propose_ocr_font_training_run', {
      fontId: 'pf_draft',
      baseLanguage: 'eng',
      mode: 'area',
    });
    expect(refusedFastBase.isError).toBe(false);
    expect(refusedFastBase.result.ok).toBe(false);
    expect(
      ctx.store.getState().ocrState!.project.trainedFonts?.find((f) => f.id === 'pf_draft')
        ?.baseLanguage,
    ).toBe('rus');

    // Rename & assign_to_areas work directly and preserve existing recognized text.
    const renamed = await catalogue.call('manage_ocr_trained_font', {
      fontId: 'pf_ru1',
      action: 'rename',
      newName: 'Book Serif Ru',
    });
    expect(renamed.isError).toBe(false);
    expect(ctx.store.getState().ocrState!.project.trainedFonts![0]!.name).toBe('Book Serif Ru');

    const assigned = await catalogue.call('manage_ocr_trained_font', {
      fontId: 'pf_ru1',
      action: 'assign_to_areas',
      targets: [{ pageNumber: 1, areaId: 'a1' }],
    });
    expect(assigned.isError).toBe(false);
    expect(assigned.result.recognizedTextPreserved).toBe(true);
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'Шлезвиг-Гольштейн',
    );

    // Deleting a referenced font gates behind ActionProposalCard.
    const declinedDel = await catalogue.call('manage_ocr_trained_font', {
      fontId: 'pf_ru1',
      action: 'delete',
    });
    expect(declinedDel.isError).toBe(false);
    expect(declinedDel.result).toEqual({ approved: false, declined: true });
    expect(proposals).toHaveLength(2);
    expect(proposals[1]!.kind).toBe('ocr_delete_referenced_font');
    expect(
      ctx.store.getState().ocrState!.project.trainedFonts?.some((f) => f.id === 'pf_ru1'),
    ).toBe(true);
  });
});
