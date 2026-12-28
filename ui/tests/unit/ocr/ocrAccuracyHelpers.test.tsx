/**
 * Feature 027 (T043, T044, T045, T046, T048; US4): Unit tests covering:
 * - `hasActiveOcrCleanup` for `adaptiveBinarize`, `binarizeThreshold`, and `strokeWeight`
 * - Pure accuracy helpers (`isGlobalRuleOverriddenByProject`, `buildEffectivePreviewRules`,
 *   `mergeProjectWordsIntoGlobal`, `copyProjectRuleToGlobal`, `extractVerificationWordTarget`)
 * - `OcrScanCleanupPopover` extended controls (Adaptive Binarization, gated Threshold slider,
 *   Stroke Weight `-2..+2` with Thin/Normal/Thicken cues, Reset all 8 fields, Apply to Scope)
 * - `OcrTemplatesDialog` geometry-only table (no Language/Title/Cleanup columns, Move Up/Down)
 * - `OcrAccuracyDialog` in both Project and Global modes (word lists, language scopes, Copy to
 *   Global, "Overridden by project" badge, Suppress global rule toggle, live `testRules` preview,
 *   empty Find + `1142 ocrRuleInvalid` validation, Apply to Unedited Areas, `prefillFind`)
 * - `OcrVerificationPane` right-click quick actions (`ocr-verify-ctx-add-word` with deduplication
 *   & Undo, `ocr-verify-ctx-add-rule` opening Project Accuracy dialog pre-filled on Rules tab)
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { AppProvider } from '@/app/AppContext';
import { createAppServices } from '@/app/services';
import { DialogHost } from '@/dialogs';
import { createOcrUiState, hasActiveOcrCleanup } from '@/features/ocr/ocrSessionModel';
import {
  buildEffectivePreviewRules,
  copyProjectRuleToGlobal,
  extractVerificationWordTarget,
  isGlobalRuleOverriddenByProject,
  mergeProjectWordsIntoGlobal,
  parseWordListText,
} from '@/features/ocr/workspace/ocrAccuracyHelpers';
import {
  applyCleanupToPages,
  applyOcrCatalogReport,
  applySubstitutionRulesCommand,
  createOcrAccuracyWorkspaceActions,
  resetPageCleanup,
  updatePageCleanup,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { changeLanguage, initI18n } from '@/i18n';
import { createAppStore } from '@/model/store';
import { RpcError } from '@/rpc/client';
import {
  RpcErrorCode,
  type OcrAreaTemplate,
  type OcrCatalogReport,
  type OcrGlobalAccuracyConfig,
  type OcrLogicalPage,
  type OcrProjectDocument,
  type OcrScanCleanup,
  type OcrSubstitutionRule,
} from '@/rpc/types';
import { OcrAccuracyDialog } from '@/views/ocr/OcrAccuracyDialog';
import { OcrScanCleanupPopover } from '@/views/ocr/OcrScanCleanupPopover';
import { OcrTemplatesDialog } from '@/views/ocr/OcrTemplatesDialog';
import { OcrVerificationPane } from '@/views/ocr/OcrVerificationPane';

import { fakeDialogs, fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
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

function makeCleanup(overrides: Partial<OcrScanCleanup> = {}): OcrScanCleanup {
  return {
    backgroundNorm: false,
    despeckle: false,
    brightness: 0,
    contrast: 0,
    invert: false,
    adaptiveBinarize: false,
    binarizeThreshold: 0,
    strokeWeight: 0,
    ...overrides,
  };
}

function makeCatalog(): OcrCatalogReport {
  return {
    packs: [
      {
        code: 'rus',
        fb2Lang: 'ru',
        script: 'cyrillic',
        layer: 'user',
        path: '/ocr/rus.traineddata',
        sizeBytes: 12_000_000,
        overridesBundled: true,
        bundled: true,
        modelPrecision: 'best',
        trainable: true,
      },
      {
        code: 'eng',
        fb2Lang: 'en',
        script: 'latin',
        layer: 'bundled',
        path: '/ocr/eng.traineddata',
        sizeBytes: 4_000_000,
        overridesBundled: false,
        bundled: true,
        modelPrecision: 'fast',
        trainable: false,
      },
    ],
    knownPacks: [
      { code: 'deu', fb2Lang: 'de', script: 'latin' },
      { code: 'eng', fb2Lang: 'en', script: 'latin' },
      { code: 'rus', fb2Lang: 'ru', script: 'cyrillic' },
    ],
    osdAvailable: true,
    osdLayer: 'bundled',
    activeFolder: '/ocr',
    customFolder: '',
    customFolderIssue: null,
    passedOver: [],
  };
}

function makePage(id: string, overrides: Partial<OcrLogicalPage> = {}): OcrLogicalPage {
  return {
    id,
    sourcePage: 1,
    split: { kind: 'none', ratio: 0.5 },
    transform: { rotationCw: 0, skewDeg: 0, crop: { left: 0, top: 0, right: 0, bottom: 0 } },
    cleanup: makeCleanup(),
    ignored: false,
    hasEmbeddedText: false,
    areas: [],
    ...overrides,
  };
}

function makeProject(
  pages: OcrLogicalPage[],
  overrides: Partial<OcrProjectDocument> = {},
): OcrProjectDocument {
  return {
    schemaVersion: 3,
    sourceFileName: 'vintage.pdf',
    sourcePageCount: pages.length,
    pages,
    cover: null,
    descriptionXml: '',
    trainedFonts: [],
    defaultTrainedFontId: '',
    accuracy: {
      includeGlobalWords: true,
      applyGlobalRules: true,
      suppressedGlobalRuleIds: [],
      words: [],
      rules: [],
    },
    ...overrides,
  };
}

async function setupOcrServices(
  project: OcrProjectDocument,
  rpcHandlers: Parameters<typeof fakeRpc>[0] = {},
) {
  const rpc = fakeRpc({
    'ocr.report': () => makeCatalog(),
    'ocrProject.syncState': () => ({ ok: true }),
    ...rpcHandlers,
  });
  const services = createAppServices({ store: createAppStore(), rpc: rpc.client });
  services.store.setState({
    connection: 'connected',
    startup: 'ready',
    editorMode: 'ocr',
    activeView: 'page',
    document: fakeDocument(),
    docId: 'doc_1',
    settings: defaultSettings(),
    ocrState: createOcrUiState({
      sessionId: 'ocr_1',
      docId: 'doc_1',
      project,
      fb2TreeWasVisible: true,
    }),
  });
  services.undo.boundary('page');
  applyOcrCatalogReport(services.store, makeCatalog());
  const ctx = await makeContext({
    store: services.store,
    rpc: rpc.client,
    dialogs: services.dialogs,
    undo: services.undo,
  });
  return {
    services,
    rpc,
    dialogService: services.dialogs.service,
    dialogs: services.dialogs,
    ctx,
  };
}

describe('hasActiveOcrCleanup & pure OCR accuracy helpers', () => {
  it('detects adaptiveBinarize and non-zero strokeWeight while ignoring binarizeThreshold alone', () => {
    expect(hasActiveOcrCleanup(makeCleanup())).toBe(false);
    expect(hasActiveOcrCleanup(makeCleanup({ binarizeThreshold: 25 }))).toBe(false);
    expect(hasActiveOcrCleanup(makeCleanup({ adaptiveBinarize: true }))).toBe(true);
    expect(hasActiveOcrCleanup(makeCleanup({ strokeWeight: -1 }))).toBe(true);
    expect(hasActiveOcrCleanup(makeCleanup({ strokeWeight: 2 }))).toBe(true);
  });

  it('enforces Project-first, Project-overrides-Global, and suppressed Global precedence', () => {
    const globalRules: OcrSubstitutionRule[] = [
      {
        id: 'gsr_1',
        find: 'rn',
        replace: 'm',
        matchCase: false,
        regex: false,
        enabled: true,
        language: 'eng',
      },
      {
        id: 'gsr_2',
        find: ',,',
        replace: '„',
        matchCase: false,
        regex: false,
        enabled: true,
        language: 'all',
      },
      {
        id: 'gsr_3',
        find: '0',
        replace: 'O',
        matchCase: true,
        regex: false,
        enabled: true,
        language: 'all',
      },
    ];
    const projectRules: OcrSubstitutionRule[] = [
      {
        id: 'psr_1',
        find: 'rn',
        replace: 'n',
        matchCase: false,
        regex: false,
        enabled: true,
      },
      {
        id: 'psr_2',
        find: '0',
        replace: 'o',
        matchCase: false, // differs in matchCase -> does NOT override gsr_3
        regex: false,
        enabled: true,
      },
    ];

    expect(isGlobalRuleOverriddenByProject(globalRules[0]!, projectRules)).toBe(true);
    expect(isGlobalRuleOverriddenByProject(globalRules[1]!, projectRules)).toBe(false);
    expect(isGlobalRuleOverriddenByProject(globalRules[2]!, projectRules)).toBe(false);

    const effective = buildEffectivePreviewRules(
      'project',
      {
        applyGlobalRules: true,
        suppressedGlobalRuleIds: ['gsr_2'],
        rules: projectRules,
      },
      globalRules,
    );
    expect(effective.map((r) => r.id)).toEqual(['psr_1', 'psr_2', 'gsr_3']);

    const disabledGlobal = buildEffectivePreviewRules(
      'project',
      { applyGlobalRules: false, suppressedGlobalRuleIds: [], rules: projectRules },
      globalRules,
    );
    expect(disabledGlobal.map((r) => r.id)).toEqual(['psr_1', 'psr_2']);
  });

  it('merges words, copies rules, parses lines, and extracts selection / cursor word targets', () => {
    expect(parseWordListText('  Раскольников \n\n Соня\nРаскольников ')).toEqual([
      'Раскольников',
      'Соня',
    ]);

    const mergedWords = mergeProjectWordsIntoGlobal(
      [{ word: 'Соня', language: 'all' }],
      ['Соня', 'Мармеладов'],
      'all',
    );
    expect(mergedWords.addedCount).toBe(1);
    expect(mergedWords.words).toEqual([
      { word: 'Соня', language: 'all' },
      { word: 'Мармеладов', language: 'all' },
    ]);

    const addedRule = copyProjectRuleToGlobal(
      [],
      {
        id: 'psr_1',
        find: 'Глаеа',
        replace: 'Глава',
        matchCase: true,
        regex: false,
        enabled: true,
      },
      'all',
    );
    expect(addedRule.action).toBe('added');
    expect(addedRule.rules).toHaveLength(1);
    expect(addedRule.rules[0]!.id).toBe('gsr_1');

    const updatedRule = copyProjectRuleToGlobal(
      addedRule.rules,
      {
        id: 'psr_1',
        find: 'Глаеа',
        replace: 'ГЛАВА',
        matchCase: true,
        regex: false,
        enabled: true,
      },
      'all',
    );
    expect(updatedRule.action).toBe('updated');
    expect(updatedRule.rules[0]!.replace).toBe('ГЛАВА');

    // Selection takes priority; otherwise word under caret is extracted (including Cyrillic).
    expect(extractVerificationWordTarget('Привет Мир', 0, 6)).toEqual({
      word: 'Привет',
      findText: 'Привет',
    });
    expect(extractVerificationWordTarget('Привет Мир', 8, 8)).toEqual({
      word: 'Мир',
      findText: 'Мир',
    });
    expect(extractVerificationWordTarget('Привет   Мир', 7, 7)).toEqual({
      word: '',
      findText: '',
    });
  });
});

describe('T043 — OcrScanCleanupPopover extended controls, Reset & Apply to Scope', () => {
  it('gates Threshold on Adaptive Binarization, shows Thin/Normal/Thicken cues, resets and applies all 8 fields', async () => {
    const user = userEvent.setup();
    const project = makeProject([makePage('p1'), makePage('p2')]);
    const { services, ctx } = await setupOcrServices(project);

    render(
      <AppProvider services={services}>
        <OcrScanCleanupPopover
          onChangeCleanup={(pageId, patch, immediate) =>
            updatePageCleanup(ctx, pageId, patch, immediate)
          }
          onResetCleanup={(pageId) => void resetPageCleanup(ctx, pageId)}
          onApplyToScope={(cleanup) => void applyCleanupToPages(ctx, ['p1', 'p2'], cleanup)}
          onClose={() => undefined}
        />
      </AppProvider>,
    );

    const binarizeToggle = screen.getByTestId('ocr-cleanup-adaptive-binarize') as HTMLInputElement;
    const thresholdSlider = screen.getByTestId(
      'ocr-cleanup-binarize-threshold',
    ) as HTMLInputElement;
    const strokeSlider = screen.getByTestId('ocr-cleanup-stroke-weight') as HTMLInputElement;

    expect(binarizeToggle.checked).toBe(false);
    expect(thresholdSlider.disabled).toBe(true);
    expect(screen.getByTestId('ocr-cleanup-stroke-weight-val').textContent).toContain('Normal');

    // Enable Adaptive Binarization -> unlocks Threshold slider
    await user.click(binarizeToggle);
    expect(binarizeToggle.checked).toBe(true);
    expect(thresholdSlider.disabled).toBe(false);

    fireEvent.change(thresholdSlider, { target: { value: '20' } });
    expect(screen.getByTestId('ocr-cleanup-binarize-threshold-val').textContent).toBe('20');

    fireEvent.change(strokeSlider, { target: { value: '2' } });
    expect(screen.getByTestId('ocr-cleanup-stroke-weight-val').textContent).toContain('Thicken');
    fireEvent.change(strokeSlider, { target: { value: '-1' } });
    expect(screen.getByTestId('ocr-cleanup-stroke-weight-val').textContent).toContain('Thin');

    // Apply to Scope copies all 8 fields cleanly onto p2
    await user.click(screen.getByTestId('ocr-cleanup-apply-scope'));
    await waitFor(() => {
      const p2Cleanup = services.store.getState().ocrState!.project.pages[1]!.cleanup;
      expect(p2Cleanup).toEqual({
        backgroundNorm: false,
        despeckle: false,
        brightness: 0,
        contrast: 0,
        invert: false,
        adaptiveBinarize: true,
        binarizeThreshold: 20,
        strokeWeight: -1,
      });
    });

    // Reset Cleanup resets all 8 fields back to neutral defaults
    await user.click(screen.getByTestId('ocr-cleanup-reset'));
    await waitFor(() => {
      const p1Cleanup = services.store.getState().ocrState!.project.pages[0]!.cleanup;
      expect(p1Cleanup).toEqual(makeCleanup());
      expect(thresholdSlider.disabled).toBe(true);
      expect(screen.getByTestId('ocr-cleanup-stroke-weight-val').textContent).toContain('Normal');
    });
  });
});

describe('T046 — OcrTemplatesDialog geometry-only editor', () => {
  it('omits Language/Title/Cleanup columns, supports Move Up/Down, and saves geometry-only areas', async () => {
    const user = userEvent.setup();
    let savedTemplate: OcrAreaTemplate | null = null;
    const initialTemplate: OcrAreaTemplate = {
      id: 'tpl_1',
      name: 'Two Columns',
      updatedAt: '2026-12-20T00:00:00Z',
      areas: [
        { type: 'text', rect: { x: 0.05, y: 0.1, w: 0.4, h: 0.8 } },
        { type: 'text', semanticRole: 'note', rect: { x: 0.55, y: 0.1, w: 0.4, h: 0.8 } },
      ],
    };

    const rpc = fakeRpc({
      'ocrTemplates.list': () => ({ templates: [initialTemplate] }),
      'ocrTemplates.save': (params: unknown) => {
        const p = params as { template: OcrAreaTemplate };
        savedTemplate = p.template;
        return { template: p.template, templates: [p.template] };
      },
    });

    render(
      <OcrTemplatesDialog
        rpc={rpc.client}
        dialogs={fakeDialogs()}
        activePage={makePage('p1')}
        activePageNumber={1}
        totalPages={2}
        selectedPageCount={1}
        onSaveCurrentPage={async () => null}
        onApplyTemplate={() => undefined}
        onLoadToCurrentPage={() => undefined}
        onClose={() => undefined}
      />,
    );

    await screen.findByTestId('ocr-tpl-area-row-0');
    expect(screen.queryByTestId('ocr-tpl-area-lang-0')).toBeNull();
    expect(screen.queryByTestId('ocr-tpl-area-title-0')).toBeNull();
    expect(screen.queryByTestId('ocr-tpl-area-cleanup-0')).toBeNull();

    // Move row 1 (notes) up above row 0 (text) and save
    await user.click(screen.getByTestId('ocr-tpl-area-up-1'));
    await user.click(screen.getByTestId('ocr-tpl-save-changes'));

    await waitFor(() => expect(savedTemplate).not.toBeNull());
    expect(
      savedTemplate!.areas.map((a) => ({ type: a.type, semanticRole: a.semanticRole })),
    ).toEqual([
      { type: 'text', semanticRole: 'note' },
      { type: 'text', semanticRole: undefined },
    ]);
    for (const area of savedTemplate!.areas) {
      expect('language' in area).toBe(false);
      expect('sectionTitle' in area).toBe(false);
      expect('applyPageCleanup' in area).toBe(false);
    }
  });
});

describe('T044 & T045 — OcrAccuracyDialog (Global & Project modes) and Verification Pane shortcuts', () => {
  it('manages Global words & language-scoped rules, validates empty Find and 1142 errors, and runs live test preview', async () => {
    const user = userEvent.setup();
    let globalCfg: OcrGlobalAccuracyConfig = {
      version: 1,
      words: [{ word: 'Дормидонт', language: 'rus' }],
      rules: [],
    };
    const saveCalls: Array<{ words: unknown; rules: unknown }> = [];
    const onClose = vi.fn();

    const { ctx } = await setupOcrServices(makeProject([makePage('p1')]), {
      'ocrAccuracy.getGlobal': () => globalCfg,
      'ocrAccuracy.saveGlobal': (params: unknown) => {
        const p = params as {
          words: OcrGlobalAccuracyConfig['words'];
          rules: OcrSubstitutionRule[];
        };
        const badIdx = p.rules.findIndex((r) => r.regex && r.find === '[bad');
        if (badIdx >= 0) {
          throw new RpcError(RpcErrorCode.ocrRuleInvalid, 'missing terminating ]', {
            ruleId: p.rules[badIdx]!.id,
            index: badIdx,
            detail: 'missing terminating ]',
          });
        }
        saveCalls.push(p);
        globalCfg = { version: 1, words: p.words, rules: p.rules };
        return globalCfg;
      },
      'ocrAccuracy.testRules': (params: unknown) => {
        const p = params as { sampleText: string; rules: OcrSubstitutionRule[] };
        let out = p.sampleText;
        let count = 0;
        for (const r of p.rules) {
          if (r.enabled && r.find && out.includes(r.find)) {
            out = out.split(r.find).join(r.replace);
            count += 1;
          }
        }
        return { outputText: out, appliedCount: count, ruleErrors: [] };
      },
    });

    render(<OcrAccuracyDialog mode="global" ctx={ctx} onClose={onClose} />);

    const dialog = screen.getByTestId('ocr-accuracy-dialog');
    expect(dialog.getAttribute('data-mode')).toBe('global');

    await screen.findByTestId('ocr-accuracy-global-word-0');
    expect((screen.getByTestId('ocr-accuracy-global-word-0') as HTMLInputElement).value).toBe(
      'Дормидонт',
    );

    // Add a global word with language scope
    await user.click(screen.getByTestId('ocr-accuracy-add-word'));
    await user.type(screen.getByTestId('ocr-accuracy-global-word-1'), 'Sherlock');
    await user.selectOptions(screen.getByTestId('ocr-accuracy-global-word-lang-1'), 'eng');

    // Switch to Rules tab and verify empty Find validation
    await user.click(screen.getByTestId('ocr-accuracy-tab-rules'));
    await user.click(screen.getByTestId('ocr-accuracy-add-rule'));
    await user.click(screen.getByTestId('ocr-accuracy-save'));
    expect(screen.getByTestId('ocr-accuracy-error').textContent).toMatch(/empty/i);
    expect(onClose).not.toHaveBeenCalled();

    // Enter invalid PCRE2 regex -> server throws 1142 -> displayed inline
    fireEvent.change(screen.getByTestId('ocr-accuracy-rule-find-0'), {
      target: { value: '[bad' },
    });
    await user.click(screen.getByTestId('ocr-accuracy-rule-regex-0'));
    await user.click(screen.getByTestId('ocr-accuracy-save'));
    await waitFor(() => {
      expect(screen.getByTestId('ocr-accuracy-error').textContent).toContain(
        'missing terminating ]',
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    // Fix rule to plain text, run live test preview, then save cleanly
    await user.click(screen.getByTestId('ocr-accuracy-rule-regex-0'));
    const findInput = screen.getByTestId('ocr-accuracy-rule-find-0');
    await user.clear(findInput);
    await user.type(findInput, 'Глаеа');
    await user.type(screen.getByTestId('ocr-accuracy-rule-replace-0'), 'Глава');
    await user.selectOptions(screen.getByTestId('ocr-accuracy-rule-lang-0'), 'rus');

    await user.type(screen.getByTestId('ocr-accuracy-test-input'), 'Глаеа 1');
    await user.click(screen.getByTestId('ocr-accuracy-test-run'));
    await waitFor(() => {
      expect(screen.getByTestId('ocr-accuracy-test-output').textContent).toBe('Глава 1');
    });

    await user.click(screen.getByTestId('ocr-accuracy-save'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(saveCalls).toHaveLength(1);
    expect(globalCfg.words).toHaveLength(2);
    expect(globalCfg.rules[0]).toMatchObject({
      find: 'Глаеа',
      replace: 'Глава',
      language: 'rus',
    });
  });

  it('handles Project mode override badge, suppress toggle, Copy to Global, live preview, and Apply to Unedited Areas', async () => {
    const user = userEvent.setup();
    let globalCfg: OcrGlobalAccuracyConfig = {
      version: 1,
      words: [{ word: 'Глобальное', language: 'all' }],
      rules: [
        {
          id: 'gsr_conflict',
          find: 'rn',
          replace: 'm',
          matchCase: true,
          regex: false,
          enabled: true,
          language: 'all',
        },
        {
          id: 'gsr_keep',
          find: ',,',
          replace: '„',
          matchCase: true,
          regex: false,
          enabled: true,
          language: 'all',
        },
      ],
    };

    const project = makeProject([
      makePage('p1', {
        areas: [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
            order: 1,
            language: 'eng',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: {
              text: 'rn,,',
              source: 'ocr',
              detectedLang: 'en',
              userEdited: false,
              stale: false,
              uncertainWords: [],
            },
          },
        ],
      }),
    ]);

    const testedRuleIds: string[][] = [];
    const { services, ctx } = await setupOcrServices(project, {
      'ocrAccuracy.getGlobal': () => globalCfg,
      'ocrAccuracy.saveGlobal': (params: unknown) => {
        const p = params as {
          words: OcrGlobalAccuracyConfig['words'];
          rules: OcrSubstitutionRule[];
        };
        globalCfg = { version: 1, words: p.words, rules: p.rules };
        return globalCfg;
      },
      'ocrAccuracy.testRules': (params: unknown) => {
        const p = params as { sampleText: string; rules: OcrSubstitutionRule[] };
        testedRuleIds.push(p.rules.map((r) => r.id));
        let out = p.sampleText;
        let count = 0;
        for (const r of p.rules) {
          if (r.enabled && r.find && out.includes(r.find)) {
            out = out.split(r.find).join(r.replace);
            count += 1;
          }
        }
        return { outputText: out, appliedCount: count, ruleErrors: [] };
      },
      'ocrProject.applySubstitutionRules': () => {
        const updated = makeProject([
          makePage('p1', {
            areas: [
              {
                ...project.pages[0]!.areas[0]!,
                recognition: {
                  ...project.pages[0]!.areas[0]!.recognition!,
                  text: 'n,,',
                },
              },
            ],
          }),
        ]);
        return { updatedAreas: 1, updatedPages: 1, project: updated };
      },
    });

    const onClose = vi.fn();
    render(
      <OcrAccuracyDialog
        mode="project"
        ctx={ctx}
        workspace={createOcrAccuracyWorkspaceActions(ctx)}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByTestId('ocr-accuracy-dialog');
    expect(dialog.getAttribute('data-mode')).toBe('project');

    // Wait for global data load -> inherited global word appears
    await waitFor(() => {
      expect(screen.getByTestId('ocr-accuracy-inherited-words').textContent).toContain(
        'Глобальное',
      );
    });

    // Add project words and click Copy to Global
    await user.type(screen.getByTestId('ocr-accuracy-project-words-input'), 'Книжное\nРедкое');
    await user.click(screen.getByTestId('ocr-accuracy-copy-words-global'));
    await waitFor(() => {
      expect(globalCfg.words.map((w) => w.word)).toEqual(['Глобальное', 'Книжное', 'Редкое']);
    });

    // Switch to Substitution Rules tab
    await user.click(screen.getByTestId('ocr-accuracy-tab-rules'));

    // Initially neither global rule is overridden
    expect(
      screen
        .getByTestId('ocr-accuracy-global-inherited-row-gsr_conflict')
        .getAttribute('data-overridden'),
    ).toBe('false');

    // Add a project rule with default matchCase=true (find="rn", regex=false) -> overrides gsr_conflict!
    await user.click(screen.getByTestId('ocr-accuracy-add-rule'));
    expect(screen.getByTestId('ocr-accuracy-rule-case-0')).toBeChecked();
    await user.type(screen.getByTestId('ocr-accuracy-rule-find-0'), 'rn');
    await user.type(screen.getByTestId('ocr-accuracy-rule-replace-0'), 'n');

    const conflictRow = screen.getByTestId('ocr-accuracy-global-inherited-row-gsr_conflict');
    expect(conflictRow.getAttribute('data-overridden')).toBe('true');
    const overrideBadge = screen.getByTestId('ocr-accuracy-overridden-badge-gsr_conflict');
    expect(overrideBadge.getAttribute('data-overridden')).toBe('true');

    // Suppress the second global rule (`gsr_keep`) in this project
    await user.click(screen.getByTestId('ocr-accuracy-suppress-global-gsr_keep'));
    expect(
      screen
        .getByTestId('ocr-accuracy-global-inherited-row-gsr_keep')
        .getAttribute('data-suppressed'),
    ).toBe('true');

    // Run Live Test Rules -> only Project rule `psr_1` runs (gsr_conflict overridden, gsr_keep suppressed)
    await user.type(screen.getByTestId('ocr-accuracy-test-input'), 'rn,,');
    await user.click(screen.getByTestId('ocr-accuracy-test-run'));
    await waitFor(() => {
      expect(screen.getByTestId('ocr-accuracy-test-output').textContent).toBe('n,,');
    });
    expect(testedRuleIds.at(-1)).toEqual(['psr_1']);

    // Copy project rule to Global updates matching global rule in place
    const ruleRow = screen.getByTestId('ocr-accuracy-rule-row-0');
    await user.click(within(ruleRow).getByTestId('ocr-accuracy-copy-rule-global'));
    await waitFor(() => {
      expect(globalCfg.rules.find((r) => r.id === 'gsr_conflict')?.replace).toBe('n');
    });

    // Apply to Unedited Areas syncs & updates project area text with Undo support
    await user.click(screen.getByTestId('ocr-accuracy-apply-unedited'));
    await waitFor(() => {
      expect(screen.getByTestId('ocr-accuracy-status').textContent).toContain('1');
      expect(
        services.store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text,
      ).toBe('n,,');
    });

    // Undo reverts the applied substitution cleanly
    expect(services.undo.undo()).toBe(true);
    expect(services.store.getState().ocrState!.project.pages[0]!.areas[0]!.recognition?.text).toBe(
      'rn,,',
    );
  });

  it('supports Verification Pane right-click Add to Book Word List and Add Substitution Rule… pre-filling Find', async () => {
    const user = userEvent.setup();
    const project = makeProject([
      makePage('p1', {
        areas: [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
            order: 1,
            language: 'rus',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: {
              text: 'Глаеа первая Раскольников',
              source: 'ocr',
              detectedLang: 'ru',
              userEdited: false,
              stale: false,
              uncertainWords: [],
            },
          },
        ],
      }),
    ]);

    const { services, dialogService, ctx } = await setupOcrServices(project, {
      'ocrAccuracy.getGlobal': () => ({ version: 1, words: [], rules: [] }),
      'ocrProject.applySubstitutionRules': () => ({
        updatedAreas: 0,
        updatedPages: 0,
        project,
      }),
    });

    render(
      <AppProvider services={services}>
        <OcrVerificationPane />
        <DialogHost service={dialogService} />
      </AppProvider>,
    );

    const editorEl = screen.getByTestId('ocr-verify-textarea-a1');
    const selectRichRange = (start: number, end: number) => {
      const p = editorEl.querySelector('p')!;
      const textNode = p.firstChild as Text;
      const range = document.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, end);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    };

    // 1. Select "Раскольников" and right-click -> Add to Book Word List
    selectRichRange(13, 25);
    fireEvent.contextMenu(editorEl, { clientX: 40, clientY: 40 });
    const addWordItem = await screen.findByTestId('ocr-verify-ctx-add-word');
    await user.click(addWordItem);

    expect(services.store.getState().ocrState!.project.accuracy?.words).toEqual(['Раскольников']);

    // Undo removes the added word cleanly
    act(() => {
      expect(services.undo.undo()).toBe(true);
    });
    expect(services.store.getState().ocrState!.project.accuracy?.words).toEqual([]);
    act(() => {
      expect(services.undo.redo()).toBe(true);
    });
    expect(services.store.getState().ocrState!.project.accuracy?.words).toEqual(['Раскольников']);

    // 2. Select "Глаеа" and right-click -> Add Substitution Rule… opens Project Accuracy dialog pre-filled!
    selectRichRange(0, 5);
    fireEvent.contextMenu(editorEl, { clientX: 40, clientY: 40 });
    const addRuleItem = await screen.findByTestId('ocr-verify-ctx-add-rule');
    await user.click(addRuleItem);

    const accuracyDialog = await screen.findByTestId('ocr-accuracy-dialog');
    expect(accuracyDialog.getAttribute('data-mode')).toBe('project');
    expect((screen.getByTestId('ocr-accuracy-rule-find-0') as HTMLInputElement).value).toBe(
      'Глаеа',
    );

    // Close dialog & verify menu command `applySubstitutionRulesCommand` sets no-changes status cleanly
    await user.click(screen.getByTestId('ocr-accuracy-cancel'));
    await applySubstitutionRulesCommand(ctx);
    expect(services.store.getState().statusMessage).toMatch(/No unedited recognized areas/i);
  });
});
