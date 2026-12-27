/**
 * Feature 028 (US3, T037; FR-015..FR-021, Clarify Q4): unit & contract tests for all 9 Manual OCR
 * workflow MCP tools (`get_ocr_project_status`, `list_ocr_pages`, `find_ocr_uncertain_words`,
 * `prepare_ocr_pages`, `manage_ocr_areas`, `run_ocr_action`, `get_ocr_accuracy_rules`,
 * `update_ocr_accuracy_rules`, `propose_ocr_generate_fb2`) covering non-geometry boundaries,
 * recognized-text preservation, missing/disabled pack diagnostics, proposal gating, regex
 * validation, Undo grouping, and strict privacy invariants.
 */

import { afterEach, describe, expect, it } from 'vitest';

import type { AiBridgeRuntime, ActionProposalSpec } from '@/ai/assistant';
import { createCatalogue, type Catalogue } from '@/ai/catalogue';
import {
  containsRawOsPath,
  MAX_TOOL_RESPONSE_BYTES,
  utf8ByteLength,
} from '@/ai/tools/payloadLimits';
import { createOcrUiState, type OcrEditorUiState } from '@/features/ocr/ocrSessionModel';
import { createOcrAiBridges } from '@/features/ocr/workspace/ocrAiBridge';
import { actions } from '@/model/store';
import type {
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrSubstitutionRule,
} from '@/rpc/types';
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

function makePage(id: string, sourcePage: number, areas: OcrPageArea[]): OcrLogicalPage {
  return {
    id,
    sourcePage,
    split: { kind: 'none', ratio: 0.5 },
    transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
    cleanup: { backgroundNorm: false, despeckle: false, brightness: 0, contrast: 0, invert: false },
    ignored: false,
    hasEmbeddedText: true,
    areas,
  };
}

function makeProject(): OcrProjectDocument {
  return {
    schemaVersion: 3,
    sourceFileName: '/home/secret/books/OldScan.pdf',
    sourcePageCount: 2,
    defaultLanguage: 'eng',
    pages: [
      makePage('p1', 1, [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.35 },
          order: 1,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'The quik brown fox jumps over the lazy dog.',
            source: 'ocr',
            detectedLang: 'eng',
            userEdited: false,
            stale: false,
            uncertainWords: [
              { start: 4, end: 8, conf: 41.2, box: { x: 0.2, y: 0.12, w: 0.08, h: 0.03 } },
            ],
          },
        },
        {
          id: 'a2',
          type: 'text',
          semanticRole: 'note',
          rect: { x: 0.1, y: 0.5, w: 0.8, h: 0.2 },
          order: 2,
          language: 'fra',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
      makePage('p2', 2, [
        {
          id: 'a3',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.6 },
          order: 1,
          language: 'deu',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ],
    cover: null,
    descriptionXml: '',
    trainedFonts: [],
  };
}

async function setupWorkflowHarness(
  opts: {
    proposalDecision?: 'approve' | 'decline';
    enabledLanguages?: string[];
    globalRules?: OcrSubstitutionRule[];
  } = {},
) {
  const globalState = {
    version: 1,
    words: [{ word: 'GlobalWord', language: '' }],
    rules: opts.globalRules ?? [
      {
        id: 'g1',
        find: 'rn',
        replace: 'm',
        matchCase: false,
        regex: false,
        enabled: true,
      },
    ],
  };
  let recognizeCalls = 0;
  let analyzeCalls = 0;
  let generateCalls = 0;

  const rpc = fakeRpc({
    'ocr.report': {
      packs: [
        {
          code: 'eng',
          fb2Lang: 'en',
          script: 'Latin',
          layer: 'bundled',
          path: '/opt/mfbe/resources/ocr/eng.traineddata',
          sizeBytes: 12_000_000,
          overridesBundled: false,
          bundled: true,
          modelPrecision: 'best',
          trainable: true,
        },
        {
          code: 'deu',
          fb2Lang: 'de',
          script: 'Latin',
          layer: 'bundled',
          path: '/opt/mfbe/resources/ocr/deu.traineddata',
          sizeBytes: 12_000_000,
          overridesBundled: false,
          bundled: true,
          modelPrecision: 'best',
          trainable: true,
        },
      ],
      osdAvailable: true,
      osdLayer: 'bundled',
      activeFolder: '/opt/mfbe/resources/ocr',
      customFolder: '',
      customFolderIssue: null,
      passedOver: [],
    },
    'ocrTemplates.list': {
      templates: [
        {
          id: 'tpl-1',
          name: 'Two Columns',
          areas: [{ type: 'text', rect: { x: 0.05, y: 0.1, w: 0.4, h: 0.8 } }],
        },
      ],
    },
    'ocrProject.syncState': { ok: true },
    'ocrProject.recognizeArea': (params: unknown) => {
      recognizeCalls += 1;
      const p = params as { areaId: string };
      return {
        areaId: p.areaId,
        recognition: {
          text: 'Recognized fresh text',
          source: 'ocr',
          detectedLang: 'eng',
          userEdited: false,
          stale: false,
          uncertainWords: [],
        },
      };
    },
    'ocrProject.recognizePages': () => {
      recognizeCalls += 1;
      return {
        results: [
          {
            pageId: 'p1',
            areaId: 'a1',
            recognition: {
              text: 'Re-recognized',
              source: 'ocr',
              detectedLang: 'eng',
              userEdited: false,
              stale: false,
              uncertainWords: [],
            },
          },
        ],
      };
    },
    'ocrProject.analyzeLayout': () => {
      analyzeCalls += 1;
      return {
        pages: [
          {
            pageId: 'p2',
            areas: [{ type: 'text', rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.7 } }],
          },
        ],
      };
    },
    'ocrProject.autoDeskew': { results: [{ pageId: 'p1', skewDeg: 1.5 }] },
    'ocrProject.autoRotate': { results: [{ pageId: 'p1', rotationCw: 90, changed: true }] },
    'ocrProject.generateFb2': () => {
      generateCalls += 1;
      return {
        document: fakeDocument(),
        summary: {
          pagesProcessed: 2,
          areasReused: 1,
          areasRecognizedOnFly: 0,
          imagesCropped: 0,
          notesCount: 0,
        },
      };
    },
    'ocrAccuracy.getGlobal': () => structuredClone(globalState),
    'ocrAccuracy.saveGlobal': (params: unknown) => {
      const p = params as typeof globalState;
      globalState.words = [...p.words];
      globalState.rules = [...p.rules];
      return { ok: true };
    },
    'ocrProject.applySubstitutionRules': () => ({
      updatedAreas: 0,
      updatedPages: 0,
      project: makeProject(),
    }),
    'ocrAccuracy.testRules': (params: unknown) => {
      const { sampleText, rules } = params as { sampleText: string; rules: OcrSubstitutionRule[] };
      const ruleErrors: { ruleId: string; message: string }[] = [];
      let outputText = sampleText;
      let appliedCount = 0;
      for (const r of rules) {
        if (r.regex) {
          try {
            const re = new RegExp(r.find, r.matchCase ? 'g' : 'gi');
            const replaced = outputText.replace(re, r.replace);
            if (replaced !== outputText) {
              outputText = replaced;
              appliedCount += 1;
            }
          } catch (e) {
            ruleErrors.push({ ruleId: r.id, message: String(e) });
          }
        } else if (r.enabled && r.find && outputText.includes(r.find)) {
          outputText = outputText.split(r.find).join(r.replace);
          appliedCount += 1;
        }
      }
      return { outputText, appliedCount, ruleErrors };
    },
  });

  const ctx = await makeContext({ rpc: rpc.client, dialogs: fakeDialogs() });
  const settings = defaultSettings();
  settings.ocr = {
    folder: '',
    autoDetect: true,
    ...settings.ocr,
    enabledLanguages: opts.enabledLanguages ?? ['eng'],
  };
  actions.setSettings(ctx.store, settings);

  const doc = fakeDocument();
  const project = makeProject();
  const ocrState: OcrEditorUiState = {
    ...createOcrUiState({
      sessionId: 'sess-secret-1',
      docId: doc.docId,
      project,
      projectPath: '/home/secret/books/OldScan.fb2ocr',
      fb2TreeWasVisible: true,
    }),
    selectedAreaId: 'a1',
  };
  ctx.store.setState({
    editorMode: 'ocr',
    activeView: 'page',
    ocrState,
  });
  actions.setDocument(ctx.store, doc);

  const proposals: ActionProposalSpec[] = [];
  let transitionFlag = false;
  const runtime: AiBridgeRuntime = {
    ctx,
    requestId: 'req-ocr-wf',
    isCancelled: () => false,
    requestProposal: async (spec) => {
      proposals.push(spec);
      return opts.proposalDecision ?? 'approve';
    },
    runWithDocumentTransition: async (fn) => {
      transitionFlag = true;
      return fn();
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

  return {
    ctx,
    catalogue,
    proposals,
    getRecognizeCalls: () => recognizeCalls,
    getAnalyzeCalls: () => analyzeCalls,
    getGenerateCalls: () => generateCalls,
    didUseTransition: () => transitionFlag,
  };
}

describe('Feature 028 US3 — Manual OCR Workflow MCP tools', () => {
  it('returns privacy-safe project status, paginated pages, and uncertain words without raw paths or boxes', async () => {
    const { catalogue } = await setupWorkflowHarness();

    const status = await catalogue.call('get_ocr_project_status', {});
    expect(status.isError).toBe(false);
    expect(status.result.sourceFileName).toBe('OldScan.pdf');
    expect(status.result.totalPages).toBe(2);
    expect(status.result.totalUncertainWords).toBe(1);
    expect(status.result.areaCounts).toMatchObject({
      total: 3,
      text: 2,
      notes: 1,
      unrecognized: 2,
      stale: 0,
      userEdited: 0,
    });
    expect(
      (status.result.installedPacksSummary as Array<{ code: string; enabled: boolean }>).find(
        (p) => p.code === 'deu',
      )?.enabled,
    ).toBe(false);
    expect(
      (status.result.fb2Readiness as { warnings: string[] }).warnings.some((w) =>
        w.includes('uncertain word'),
      ),
    ).toBe(true);
    expect(status.result.savedTemplateNames).toEqual(['Two Columns']);
    expect(containsRawOsPath(status.result)).toBe(false);
    expect(JSON.stringify(status.result)).not.toContain('/home/secret');
    expect(JSON.stringify(status.result)).not.toContain('/opt/mfbe');

    const pages = await catalogue.call('list_ocr_pages', { filter: 'uncertain', limit: 10 });
    expect(pages.isError).toBe(false);
    const pageList = pages.result.pages as Array<Record<string, unknown>>;
    expect(pageList).toHaveLength(1);
    expect(pageList[0]).toHaveProperty('rotationDeg', 0);
    expect(pageList[0]).not.toHaveProperty('rotationCw');
    expect(containsRawOsPath(pages.result)).toBe(false);

    const words = await catalogue.call('find_ocr_uncertain_words', { maxConfidence: 60 });
    expect(words.isError).toBe(false);
    expect(words.result.total).toBe(1);
    const firstWord = (words.result.items as Array<Record<string, unknown>>)[0]!;
    expect(firstWord).toMatchObject({
      pageNumber: 1,
      areaId: 'a1',
      word: 'quik',
      conf: 41.2,
    });
    expect((firstWord.contextSnippet as string).length).toBeLessThanOrEqual(80);
    expect(JSON.stringify(words.result)).not.toContain('"box"');
    expect(utf8ByteLength(JSON.stringify(words.result))).toBeLessThanOrEqual(
      MAX_TOOL_RESPONSE_BYTES,
    );
  });

  it('enforces non-geometry boundary, preserves recognized text on set_language/apply_template, and groups edits under Undo', async () => {
    const { ctx, catalogue } = await setupWorkflowHarness();

    // Non-geometry boundary: invalid geometry action / unknown rect properties must be rejected.
    const badAction = await catalogue.call('manage_ocr_areas', {
      action: 'move_area',
      pageNumber: 1,
      areaId: 'a1',
      rect: { x: 0, y: 0, w: 1, h: 1 },
    });
    expect(badAction.isError).toBe(true);
    expect(badAction.error?.code).toBe('invalidArguments');

    ctx.undo.beginGroup('AI: prep and tag area');
    try {
      const rot = await catalogue.call('prepare_ocr_pages', {
        pageNumbers: [1],
        action: 'rotate_cw',
      });
      expect(rot.isError).toBe(false);

      const clean = await catalogue.call('prepare_ocr_pages', {
        pageNumbers: [1],
        action: 'set_cleanup',
        cleanup: { despeckle: true, normalizeBackground: true, brightness: 10 },
      });
      expect(clean.isError).toBe(false);

      const setLang = await catalogue.call('manage_ocr_areas', {
        action: 'set_language',
        pageNumber: 1,
        areaId: 'a1',
        language: 'eng+deu',
      });
      expect(setLang.isError).toBe(false);
      expect(setLang.result.recognizedTextPreserved).toBe(true);
      // Disabled pack 'deu' triggers structured languageIssues + warnings without failing.
      expect(setLang.result.languageIssues).toEqual([{ code: 'deu', kind: 'disabled' }]);
      expect((setLang.result.warnings as string[]).length).toBeGreaterThan(0);

      // Malformed language token or unknown project font rejects cleanly.
      const badLang = await catalogue.call('manage_ocr_areas', {
        action: 'set_language',
        pageNumber: 1,
        areaId: 'a1',
        language: 'project:does_not_exist',
      });
      expect(badLang.isError).toBe(true);
      expect(badLang.error?.code).toBe('invalidArguments');
    } finally {
      ctx.undo.endGroup();
    }

    const p1After = ctx.store.getState().ocrState!.project.pages[0]!;
    expect(p1After.transform.rotationCw).toBe(90);
    expect(p1After.cleanup.despeckle).toBe(true);
    expect(p1After.cleanup.backgroundNorm).toBe(true);
    expect(p1After.areas[0]!.language).toBe('eng+deu');
    // Existing recognized text MUST remain untouched after set_language.
    expect(p1After.areas[0]!.recognition?.text).toBe('The quik brown fox jumps over the lazy dog.');

    // One Undo step reverts all grouped workflow edits cleanly.
    expect(ctx.undo.undo()).toBe(true);
    const p1Undone = ctx.store.getState().ocrState!.project.pages[0]!;
    expect(p1Undone.transform.rotationCw).toBe(0);
    expect(p1Undone.cleanup.despeckle).toBe(false);
    expect(p1Undone.areas[0]!.language).toBe('eng');

    // Applying a saved template applies STRICTLY to page 1 (never leaking onto page 2) and keeps recognized text intact.
    const page2AreasBefore = ctx.store.getState().ocrState!.project.pages[1]!.areas.length;
    const tplRes = await catalogue.call('manage_ocr_areas', {
      action: 'apply_template',
      pageNumber: 1,
      templateName: 'Two Columns',
    });
    expect(tplRes.isError).toBe(false);
    expect(tplRes.result.pagesAffected).toBe(1);
    const afterTplP1 = ctx.store.getState().ocrState!.project.pages[0]!;
    const afterTplP2 = ctx.store.getState().ocrState!.project.pages[1]!;
    expect(afterTplP1.areas.find((a) => a.id === 'a1')?.recognition?.text).toBe(
      'The quik brown fox jumps over the lazy dog.',
    );
    expect(afterTplP2.areas.length).toBe(page2AreasBefore);
  });

  it('reports missing/disabled language packs and gates multi-page recognition behind ActionProposalCard', async () => {
    const { catalogue, proposals, getRecognizeCalls } = await setupWorkflowHarness({
      proposalDecision: 'decline',
      enabledLanguages: ['eng'],
    });

    // Area a2 uses uninstalled pack 'fra' -> missingPacks reported before running OCR.
    const missing = await catalogue.call('run_ocr_action', {
      action: 'recognize_area',
      pageNumber: 1,
      areaId: 'a2',
    });
    expect(missing.isError).toBe(false);
    expect(missing.result.ok).toBe(false);
    expect(missing.result.languageIssues).toEqual([{ code: 'fra', kind: 'missing' }]);
    expect(missing.result.missingPacks).toEqual(['fra']);
    expect(getRecognizeCalls()).toBe(0);

    // Page 2 area a3 uses installed-but-disabled pack 'deu' -> disabledPacks + languageIssues reported.
    const disabled = await catalogue.call('run_ocr_action', {
      action: 'recognize_area',
      pageNumber: 2,
      areaId: 'a3',
    });
    expect(disabled.isError).toBe(false);
    expect(disabled.result.ok).toBe(false);
    expect(disabled.result.languageIssues).toEqual([{ code: 'deu', kind: 'disabled' }]);
    expect(disabled.result.disabledPacks).toEqual(['deu']);
    expect(getRecognizeCalls()).toBe(0);

    // Multi-page layout analysis requires proposal card; decline cancels without executing.
    const declined = await catalogue.call('run_ocr_action', {
      action: 'analyze_layout',
      pageNumbers: [1, 2],
      conflictPolicy: 'skip',
    });
    expect(declined.isError).toBe(false);
    expect(declined.result).toEqual({ approved: false, declined: true });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.kind).toBe('ocr_recognize_scope');
  });

  it('validates regex substitution rules, runs project rules directly, and gates global rules + FB2 assembly', async () => {
    const { ctx, catalogue, proposals, getGenerateCalls, didUseTransition } =
      await setupWorkflowHarness({ proposalDecision: 'approve' });

    // Invalid regex rejected cleanly before persisting.
    const badRegex = await catalogue.call('update_ocr_accuracy_rules', {
      action: 'upsert_rule',
      scope: 'project',
      rule: { find: '[unclosed', replace: 'x', regex: true },
    });
    expect(badRegex.isError).toBe(true);
    expect(badRegex.error?.code).toBe('invalidArguments');

    // Valid per-project rule saves directly without proposal card.
    const goodProj = await catalogue.call('update_ocr_accuracy_rules', {
      action: 'upsert_rule',
      scope: 'project',
      rule: { find: 'quik', replace: 'quick', regex: false },
    });
    expect(goodProj.isError).toBe(false);
    expect(proposals).toHaveLength(0);
    expect(ctx.store.getState().ocrState!.project.accuracy?.rules).toHaveLength(1);

    // Global rule update gates behind ActionProposalCard.
    const globalUpd = await catalogue.call('update_ocr_accuracy_rules', {
      action: 'add_words',
      scope: 'global',
      words: ['CustomTerm'],
    });
    expect(globalUpd.isError).toBe(false);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.kind).toBe('ocr_update_global_accuracy');

    // Reading effective rules shows both project and global rules without raw paths.
    const eff = await catalogue.call('get_ocr_accuracy_rules', { scope: 'effective' });
    expect(eff.isError).toBe(false);
    expect((eff.result.rules as unknown[]).length).toBe(2);
    expect(containsRawOsPath(eff.result)).toBe(false);

    // apply_substitutions honors includeUserEdited: true on manually edited areas.
    actions.updateOcrState(ctx.store, (prev) => ({
      ...prev,
      project: {
        ...prev.project,
        pages: prev.project.pages.map((p, idx) =>
          idx !== 0
            ? p
            : {
                ...p,
                areas: p.areas.map((a) =>
                  a.id !== 'a1' || !a.recognition
                    ? a
                    : { ...a, recognition: { ...a.recognition, userEdited: true } },
                ),
              },
        ),
      },
    }));
    const appliedEdited = await catalogue.call('update_ocr_accuracy_rules', {
      action: 'apply_substitutions',
      includeUserEdited: true,
    });
    expect(appliedEdited.isError).toBe(false);
    expect(appliedEdited.result.updatedAreas).toBe(1);
    expect(ctx.store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toContain(
      'quick',
    );

    // FB2 assembly gates behind proposal card (with uncertain/metadata warnings) and runs via document transition guard.
    const gen = await catalogue.call('propose_ocr_generate_fb2', {
      rejoinHyphens: true,
      mergeParagraphs: true,
    });
    expect(gen.isError).toBe(false);
    expect(gen.result.approved).toBe(true);
    expect(gen.result.generated).toBe(true);
    expect(proposals).toHaveLength(2);
    expect(proposals[1]!.kind).toBe('ocr_generate_fb2');
    expect(proposals[1]!.warnings.some((w) => w.includes('uncertain word'))).toBe(true);
    expect(getGenerateCalls()).toBe(1);
    expect(didUseTransition()).toBe(true);
  });
});
