/**
 * Feature 027 (T028, T029, T030, T034; US1 & US2): Unit tests covering:
 * - Pure helpers (`ocrTrainingLineUrl`, `sanitizeTrainedPackCode`, `validateProjectFontName`,
 *   `computeTrainingHoldoutSplit`)
 * - `OcrFontTrainingDialog`: multi-font creation + unique name validation + `forkTrainingLines`,
 *   `extractTrainingLines` on unrecognized areas, Enter-to-confirm-and-advance, exclude/remove/filter,
 *   manual crop + re-crop via `cropTrainingLine`, readiness counter & unsupported-char warning,
 *   trainable-base validation launching `OcrLanguagePackDialog` and auto-revalidating,
 *   CPU warning + preset + base/previous continuation, modal progress (`Step X / Y (%)`, CER,
 *   `stopTrainFont`), Before-vs-After review (degraded warning + Discard, improved + Set Default +
 *   Keep & Apply)
 * - `OcrTrainedFontsDialog`: rename, set/clear Project Default preserving recognized text,
 *   delete confirmation naming affected area count & reassigning to `baseLanguage` preserving
 *   recognized text, Export `.traineddata`…, Install to OCR Folder with `1137 ocrPackExists`
 *   overwrite confirmation & catalog/settings refresh
 * - Workspace integration: `"Project fonts"` picker group & `Auto (<Font Name>)` badges in
 *   `OcrPageView` and `OcrVerificationPane`, quick Train Font buttons in `OcrToolbar` and
 *   `OcrVerificationPane`, active-training close guard, and `ocrUndoAdapter` Undo/Redo invoking
 *   `ocrProject.restoreFontModel`
 */

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';

import { AppProvider } from '@/app/AppContext';
import { createAppServices } from '@/app/services';
import { createDialogs, DialogHost, DialogService } from '@/dialogs';
import { ocrTrainingLineUrl, registerOcrFeature } from '@/features/ocr';
import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import {
  applyPreservedTrainingEdits,
  combineLanguageTokens,
  computeTrainingHoldoutSplit,
  detectLineScripts,
  findProjectFontForBaseLanguage,
  formatLanguageSpec,
  generateDefaultProjectFontName,
  getDefaultProjectTrainedFonts,
  inferInitialTrainingBaseLanguages,
  isMultiLanguageSpec,
  packScriptForCode,
  parseLanguageTokens,
  pickInitialProjectFontId,
  replaceProjectFontTokenInSpec,
  routeSampleLineToTargets,
  sanitizeTrainedPackCode,
  suggestLanguageForScript,
  suggestLanguageForUnsupportedChars,
  validateProjectFontName,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import {
  applyOcrCatalogReport,
  applyTrainedFontIteration,
  confirmDiscardOcrProject,
  createOcrFontTrainingWorkspaceActions,
  createOcrTrainedFontsWorkspaceActions,
  deleteProjectTrainedFont,
  isFontTrainingActive,
  openFontTrainingCommand,
  openProjectLanguagesCommand,
  openTrainedFontsCommand,
  recognizePages,
  setActiveFontTraining,
  setProjectDefaultLanguage,
  setProjectDefaultTrainedFont,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { changeLanguage, initI18n } from '@/i18n';
import { actions } from '@/model/store';
import { RpcError, type RunJobOptions } from '@/rpc/client';
import {
  RpcErrorCode,
  type JobProgress,
  type OcrCatalogReport,
  type OcrLogicalPage,
  type OcrProjectDocument,
  type OcrProjectTrainedFont,
  type OcrTrainFontResult,
  type OcrTrainingSampleLine,
  type Settings,
} from '@/rpc/types';
import { OcrFontTrainingDialog } from '@/views/ocr/OcrFontTrainingDialog';
import {
  OcrMultiLanguageDialog,
  type OcrMultiLanguageDialogResult,
} from '@/views/ocr/OcrMultiLanguageDialog';
import { OcrPageView } from '@/views/ocr/OcrPageView';
import { OcrToolbar } from '@/views/ocr/OcrToolbar';
import { OcrTrainedFontsDialog } from '@/views/ocr/OcrTrainedFontsDialog';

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

async function setRichTrainingLineText(testId: string, nextText: string): Promise<void> {
  const el = screen.getByTestId(testId);
  await act(async () => {
    const p = el.querySelector('p') ?? el;
    p.textContent = nextText;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makeCatalogReport(overrides: Partial<OcrCatalogReport> = {}): OcrCatalogReport {
  return {
    packs: [
      {
        code: 'rus',
        fb2Lang: 'ru',
        script: 'cyrillic',
        layer: 'user',
        path: '/user/ocr/rus.traineddata',
        sizeBytes: 14 * 1024 * 1024,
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
        path: '/bundled/eng.traineddata',
        sizeBytes: 4 * 1024 * 1024,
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
    activeFolder: '/user/ocr',
    customFolder: '',
    customFolderIssue: null,
    passedOver: [],
    ...overrides,
  };
}

function makeSampleLine(
  id: string,
  text: string,
  status: OcrTrainingSampleLine['status'] = 'confirmed',
  rectY?: number,
): OcrTrainingSampleLine {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) {
    hash = (hash * 31 + id.charCodeAt(i)) % 80;
  }
  const y = rectY ?? 0.05 + hash / 100;
  return {
    id,
    pageId: 'p1',
    areaId: 'a1',
    rect: { x: 0.1, y, w: 0.8, h: 0.04 },
    imageEntry: `fonts/pf_1/lines/${id}.png`,
    text,
    rawOcrText: text,
    status,
    manualCrop: false,
  };
}

function makeTenConfirmedLines(): OcrTrainingSampleLine[] {
  return Array.from({ length: 10 }, (_, idx) =>
    makeSampleLine(`ln_${idx + 1}`, `Sample line ${idx + 1}`, 'confirmed'),
  );
}

function makeTrainedFont(overrides: Partial<OcrProjectTrainedFont> = {}): OcrProjectTrainedFont {
  return {
    id: 'pf_vintage1',
    name: 'Vintage Serif',
    baseLanguage: 'rus',
    modelEntry: 'fonts/pf_vintage1.traineddata',
    hasModel: true,
    iteration: 1,
    baselineCer: 18.4,
    trainedCer: 3.2,
    samples: makeTenConfirmedLines(),
    history: [
      {
        iteration: 1,
        timestamp: '2026-12-20T10:00:00Z',
        startedFrom: 'base',
        preset: 'standard',
        stepsRun: 350,
        trainLines: 8,
        evalLines: 2,
        baselineCer: 18.4,
        trainedCer: 3.2,
      },
    ],
    ...overrides,
  };
}

function makePage(id: string, areas: OcrLogicalPage['areas']): OcrLogicalPage {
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
  overrides: Partial<OcrProjectDocument> = {},
): OcrProjectDocument {
  return {
    schemaVersion: 3,
    sourceFileName: 'vintage-book.pdf',
    sourcePageCount: pages.length,
    pages,
    cover: null,
    descriptionXml: '',
    trainedFonts: [],
    defaultTrainedFontId: '',
    ...overrides,
  };
}

function attachOcrSession(
  store: ReturnType<typeof createAppServices>['store'],
  project: OcrProjectDocument,
  selectedAreaId: string | null = null,
): void {
  const ocrState = createOcrUiState({
    sessionId: 'ocr_train_test',
    docId: 'doc-1',
    project,
    projectPath: '/books/vintage.fb2ocr',
    fb2TreeWasVisible: true,
  });
  ocrState.selectedAreaId = selectedAreaId;
  store.setState({
    editorMode: 'ocr',
    activeView: 'page',
    ocrState,
    document: fakeDocument(),
    modified: false,
  });
}

describe('Font training pure helpers & training-line URL (T028, T034)', () => {
  it('builds authenticated ocrTrainingLineUrl with URI encoding and optional rev', () => {
    const url = ocrTrainingLineUrl('ocr 1', 'pf/a', 'ln#1', 3, '/');
    expect(url).toContain('/ocr-project/ocr%201/training-line/pf%2Fa/ln%231');
    expect(url).toContain('rev=3');
  });

  it('sanitizes ASCII and Cyrillic font names into <= 32 char <base>_* pack codes', () => {
    expect(sanitizeTrainedPackCode('rus', '1920s Book Serif!')).toBe('rus_1920s_book_serif');
    expect(sanitizeTrainedPackCode('rus', 'Книжная антиква 1924')).toBe(
      'rus_knizhnaya_antikva_1924',
    );
    const longCode = sanitizeTrainedPackCode(
      'ukr',
      'Дуже Довга Назва Шрифту Для Старої Книги 1899',
    );
    expect(longCode.length).toBeLessThanOrEqual(32);
    expect(longCode.startsWith('ukr_')).toBe(true);
  });

  it('validates project font name uniqueness case-insensitively and computes holdout splits', () => {
    const existing = [makeTrainedFont({ id: 'pf_1', name: 'Body Serif' })];
    expect(validateProjectFontName('   ', existing)).toBe('empty');
    expect(validateProjectFontName('x'.repeat(65), existing)).toBe('tooLong');
    expect(validateProjectFontName('body serif', existing)).toBe('duplicate');
    expect(validateProjectFontName('body serif', existing, 'pf_1')).toBeNull();
    expect(validateProjectFontName('Italic Heading', existing)).toBeNull();

    expect(computeTrainingHoldoutSplit(9)).toEqual({ trainCount: 0, evalCount: 0 });
    expect(computeTrainingHoldoutSplit(10)).toEqual({ trainCount: 8, evalCount: 2 });
    expect(computeTrainingHoldoutSplit(20)).toEqual({ trainCount: 16, evalCount: 4 });
  });
});

describe('OcrFontTrainingDialog (T028)', () => {
  it('creates fonts with duplicate validation & forkTrainingLines, extracts lines on unrecognized areas, confirms with Enter, filters, and re-crops', async () => {
    const forkCalls: unknown[] = [];
    const extractCalls: unknown[] = [];
    const cropCalls: unknown[] = [];

    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.forkTrainingLines': (params: unknown) => {
        forkCalls.push(params);
        const p = params as { targetFontId: string };
        return {
          lines: [
            {
              ...makeSampleLine('ln_forked_1', 'Forked line text', 'confirmed'),
              imageEntry: `fonts/${p.targetFontId}/lines/ln_forked_1.png`,
            },
          ],
        };
      },
      'ocrProject.extractTrainingLines': (params: unknown) => {
        extractCalls.push(params);
        return {
          lines: [
            makeSampleLine('ln_ext_1', '', 'pending'),
            makeSampleLine('ln_ext_2', 'Second raw line', 'pending'),
          ],
        };
      },
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseLanguage: 'rus',
        baseStatus: 'trainable',
        confirmedCount: 1,
        unsupportedChars: [],
      }),
      'ocrProject.cropTrainingLine': (params: unknown) => {
        cropCalls.push(params);
        const p = params as { lineId: string; pageId: string; rect: OcrTrainingSampleLine['rect'] };
        return {
          line: {
            id: p.lineId,
            pageId: p.pageId,
            areaId: '',
            rect: p.rect,
            imageEntry: `fonts/pf/lines/${p.lineId}.png`,
            text: '',
            rawOcrText: '',
            status: 'pending',
            manualCrop: true,
          },
        };
      },
    });

    const dialogs = fakeDialogs(['yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const existingFont = makeTrainedFont({
      id: 'pf_existing',
      name: 'Body Serif',
      samples: [makeSampleLine('ln_orig', 'Original', 'confirmed')],
    });
    const project = makeProject(
      [
        makePage('p1', [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
            order: 1,
            language: 'auto',
            sectionTitle: false,
            applyPageCleanup: true,
            recognition: null, // completely unrecognized area!
          },
        ]),
      ],
      { trainedFonts: [existingFont] },
    );
    attachOcrSession(ctx.store, project, 'a1');

    const user = userEvent.setup();
    render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        onClose={() => undefined}
      />,
    );

    // Editable combobox preselects existing font; typing a brand-new name enters draft mode
    // (no separate Create button) and offers forking lines from an existing font.
    const fontInput = screen.getByTestId('ocr-training-font-input');
    expect(fontInput).toHaveValue('Body Serif');
    await user.clear(fontInput);
    await user.type(fontInput, 'Italic Titles');
    expect(screen.getByTestId('ocr-training-draft-badge')).toBeInTheDocument();
    await user.selectOptions(screen.getByTestId('ocr-training-fork-select'), 'pf_existing');

    // Searchable language picker filters by ISO code / name
    const langInput = screen.getByTestId('ocr-training-base-lang-input');
    await user.click(langInput);
    await user.type(langInput, 'rus');
    await user.click(screen.getByTestId('ocr-training-base-lang-option-rus'));
    expect(langInput).toHaveAttribute('data-selected-code', 'rus');

    // Validate confirms creating the new project font automatically (with forked lines)
    await user.click(screen.getByTestId('ocr-training-validate-btn'));
    await waitFor(() => expect(forkCalls).toHaveLength(1));
    expect(dialogs.shown[0]?.text).toContain('Project font "Italic Titles" (for Russian (rus))');
    expect(screen.getByTestId('ocr-training-line-ln_forked_1')).toBeInTheDocument();

    // Extract lines from the completely unrecognized area
    await user.click(screen.getByTestId('ocr-training-extract-btn'));
    await waitFor(() => expect(extractCalls).toHaveLength(1));
    expect(screen.getByTestId('ocr-training-line-ln_ext_1')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-line-img-ln_ext_1')).toHaveAttribute(
      'src',
      expect.stringContaining('/training-line/'),
    );

    // Type ground truth into blank unrecognized line and press Enter -> confirms & advances focus
    const firstInput = screen.getByTestId('ocr-training-line-input-ln_ext_1');
    const secondInput = screen.getByTestId('ocr-training-line-input-ln_ext_2');
    await user.click(firstInput);
    await user.type(firstInput, 'Typed ground truth{Enter}');
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-ln_ext_1')).toHaveAttribute(
        'data-status',
        'confirmed',
      ),
    );
    expect(document.activeElement).toBe(secondInput);

    // Useless Up / Down reorder buttons have been removed from training line cards.
    expect(screen.queryByTestId('ocr-training-line-up-ln_forked_1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-line-down-ln_ext_2')).not.toBeInTheDocument();

    // Exclude second line and verify Excluded filter
    await user.click(screen.getByTestId('ocr-training-line-exclude-ln_ext_2'));
    expect(screen.getByTestId('ocr-training-line-ln_ext_2')).toHaveAttribute(
      'data-status',
      'excluded',
    );
    await user.click(screen.getByTestId('ocr-training-filter-excluded'));
    expect(screen.getByTestId('ocr-training-line-ln_ext_2')).toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-line-ln_ext_1')).not.toBeInTheDocument();

    // Add manual line crop and Re-crop
    await user.click(screen.getByTestId('ocr-training-add-manual-btn'));
    await waitFor(() => expect(cropCalls).toHaveLength(1));
    await user.click(screen.getByTestId('ocr-training-line-recrop-ln_manual_1'));
    await waitFor(() => expect(cropCalls).toHaveLength(2));
    expect(screen.getByTestId('ocr-training-line-img-ln_manual_1')).toHaveAttribute(
      'src',
      expect.stringContaining('rev=2'),
    );
  });

  it('validates trainable base pack via OcrLanguagePackDialog, shows unsupported-char warning, streams progress + stopTrainFont, and shows Before/After review', async () => {
    const stopCalls: unknown[] = [];
    const discardCalls: unknown[] = [];
    const applyCalls: unknown[] = [];
    let validateAttempts = 0;
    let resolveTrainJob: ((res: OcrTrainFontResult) => void) | null = null;
    let progressCb: ((p: JobProgress) => void) | undefined;

    const baseFont = makeTrainedFont({
      id: 'pf_v1',
      name: 'Fraktur Book',
      baseLanguage: 'eng',
      hasModel: false,
      iteration: 0,
      modelEntry: '',
      baselineCer: -1,
      trainedCer: -1,
      history: [],
      samples: makeTenConfirmedLines(),
    });

    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
      'dialog.openFile': () => ({ paths: ['/tmp/eng.traineddata'] }),
      'ocr.importPack': () => ({
        code: 'eng',
        installedPath: '/user/ocr/eng.traineddata',
        modelPrecision: 'best',
        trainable: true,
        enabled: true,
        report: makeCatalogReport({
          packs: makeCatalogReport().packs.map((p) =>
            p.code === 'eng' ? { ...p, modelPrecision: 'best', trainable: true } : p,
          ),
        }),
      }),
      'ocrProject.validateTraining': () => {
        validateAttempts += 1;
        if (validateAttempts === 1) {
          return {
            ok: false,
            baseStatus: 'notTrainable',
            baseLanguage: 'eng',
            confirmedCount: 10,
            trainCount: 8,
            evalCount: 2,
            unsupportedChars: [],
          };
        }
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: 'eng',
          confirmedCount: 10,
          trainCount: 8,
          evalCount: 2,
          unsupportedChars: ['ѣ'],
        };
      },
      'ocrProject.stopTrainFont': (params: unknown) => {
        stopCalls.push(params);
        return { accepted: true };
      },
      'ocrProject.discardTrainedFont': (params: unknown) => {
        discardCalls.push(params);
        return { ok: true };
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        applyCalls.push(params);
        const appliedProject = makeProject([makePage('p1', [])], {
          trainedFonts: [
            {
              ...baseFont,
              hasModel: true,
              modelEntry: 'fonts/pf_v1.traineddata',
              iteration: 1,
              baselineCer: 22.0,
              trainedCer: 4.5,
            },
          ],
          defaultTrainedFontId: 'pf_v1',
        });
        return {
          project: appliedProject,
          previousRevisionToken: '__none__',
          currentRevisionToken: 'rev_1',
        };
      },
    });

    // Override runJob so `ocrProject.trainFont` exposes live `onStart` & `onProgress`.
    const origRunJob = rpc.client.runJob.bind(rpc.client);
    (rpc.client as unknown as Record<string, unknown>).runJob = (
      method: string,
      params: unknown,
      options?: RunJobOptions,
    ) => {
      if (method === 'ocrProject.trainFont') {
        rpc.calls.push({ method, params });
        options?.onStart?.('job_train_42');
        progressCb = options?.onProgress;
        return new Promise<OcrTrainFontResult>((resolve) => {
          resolveTrainJob = resolve;
        });
      }
      return (origRunJob as (m: string, p: unknown) => Promise<unknown>)(method, params);
    };

    const dialogService = new DialogService();
    const ctx = await makeContext({ rpc: rpc.client, dialogs: createDialogs(dialogService) });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());
    attachOcrSession(ctx.store, makeProject([makePage('p1', [])], { trainedFonts: [baseFont] }));

    const user = userEvent.setup();
    render(<DialogHost service={dialogService} />);

    // Open Trainer via workspace command
    const openPromise = openFontTrainingCommand(ctx, { initialFontId: 'pf_v1' });
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('ocr-training-cpu-warning')).toBeInTheDocument();

    // Start Training -> triggers validateTraining (`notTrainable`) -> opens OcrLanguagePackDialog
    await user.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-language-pack-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('ocr-language-pack-dialog')).toHaveAttribute(
      'data-mode',
      'notTrainable',
    );

    // Import trainable pack -> automatically re-validates -> surfaces unsupported char warning & confirm
    await user.click(screen.getByTestId('ocr-lang-prompt-import'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-unsupported-confirm')).toBeInTheDocument(),
    );
    expect(screen.getByTestId('ocr-training-unsupported-warning')).toHaveTextContent('ѣ');

    // Confirm continuing despite unsupported char -> enters modal training progress
    await user.click(screen.getByTestId('ocr-training-unsupported-confirm-button-yes'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-font-training-progress')).toBeInTheDocument(),
    );
    expect(isFontTrainingActive(ctx.store)).toBe(true);
    expect(screen.getByTestId('ocr-training-stop-best')).toBeDisabled();

    // Emit live progress with a valid checkpoint (`hasBest: true`)
    act(() => {
      progressCb?.({
        jobId: 'job_train_42',
        phase: 'training',
        done: 120,
        total: 350,
        percent: 34,
        elapsedMs: 28_000,
        etaMs: 53_000,
        trainCer: 11.4,
        evalCer: 13.0,
        bestEvalCer: 12.1,
        hasBest: true,
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-progress-steps')).toHaveTextContent(
        'Step 120 / 350 (34%)',
      ),
    );
    expect(screen.getByTestId('ocr-training-progress-cer')).toHaveTextContent('12.1%');

    // Click Stop & Keep Best So Far -> calls ocrProject.stopTrainFont and disables button
    await user.click(screen.getByTestId('ocr-training-stop-best'));
    await waitFor(() =>
      expect(stopCalls).toEqual([{ sessionId: 'ocr_train_test', jobId: 'job_train_42' }]),
    );
    expect(screen.getByTestId('ocr-training-stop-best')).toBeDisabled();

    // Resolve with a DEGRADED result first to test degradation warning + Discard
    act(() => {
      resolveTrainJob!({
        candidateId: 'cand_bad',
        fontId: 'pf_v1',
        stoppedEarly: true,
        stepsRun: 120,
        trainLines: 8,
        evalLines: 2,
        baselineCer: 15.0,
        trainedCer: 24.5,
        degraded: true,
        evalSamples: [
          { id: 'ln_9', truth: 'Hello world', before: 'Hel1o world', after: 'Hxxxx wxxxd' },
        ],
      });
    });

    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(screen.getByTestId('ocr-training-review-degraded-warning')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-review-stopped-early')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-review-set-default')).not.toBeChecked();

    await user.click(screen.getByTestId('ocr-training-review-discard'));
    await waitFor(() =>
      expect(discardCalls).toEqual([{ sessionId: 'ocr_train_test', candidateId: 'cand_bad' }]),
    );
    expect(screen.getByTestId('ocr-training-start-btn')).toBeInTheDocument();

    // Now run again and apply an improved model as Project Default
    await user.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-unsupported-confirm')).toBeInTheDocument(),
    );
    await user.click(screen.getByTestId('ocr-training-unsupported-confirm-button-yes'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-font-training-progress')).toBeInTheDocument(),
    );

    act(() => {
      resolveTrainJob!({
        candidateId: 'cand_good',
        fontId: 'pf_v1',
        stoppedEarly: false,
        stepsRun: 350,
        trainLines: 8,
        evalLines: 2,
        baselineCer: 22.0,
        trainedCer: 4.5,
        degraded: false,
        evalSamples: [
          { id: 'ln_9', truth: 'Chapter One', before: 'Chapt0r 0ne', after: 'Chapter One' },
        ],
      });
    });

    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(screen.queryByTestId('ocr-training-review-degraded-warning')).not.toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-review-set-default')).toBeChecked();

    await user.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(applyCalls).toHaveLength(1));
    expect(applyCalls[0]).toEqual({
      sessionId: 'ocr_train_test',
      fontId: 'pf_v1',
      candidateId: 'cand_good',
      setAsDefault: true,
    });
    await openPromise;
  });
});

describe('OcrTrainedFontsDialog (T029 & T034)', () => {
  it('supports rename, set/clear default preserving recognized text, export, install with overwrite confirm, and delete reassigning areas', async () => {
    const exportCalls: unknown[] = [];
    const installCalls: unknown[] = [];
    const saveDialogParams: unknown[] = [];

    const installedReport = makeCatalogReport({
      packs: [
        ...makeCatalogReport().packs,
        {
          code: 'rus_vintage_serif',
          fb2Lang: 'ru',
          script: 'cyrillic',
          layer: 'user',
          path: '/user/ocr/rus_vintage_serif.traineddata',
          sizeBytes: 14 * 1024 * 1024,
          overridesBundled: false,
          bundled: false,
          modelPrecision: 'best',
          trainable: true,
        },
      ],
    });

    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
      'dialog.saveFile': (params: unknown) => {
        saveDialogParams.push(params);
        return { path: '/exports/rus_vintage_serif.traineddata' };
      },
      'ocrProject.exportTrainedFont': (params: unknown) => {
        exportCalls.push(params);
        return { path: '/exports/rus_vintage_serif.traineddata', sizeBytes: 12_000_000 };
      },
      'ocrProject.installTrainedFont': (params: unknown) => {
        const p = params as { overwrite?: boolean; packCode: string };
        installCalls.push(p);
        if (!p.overwrite) {
          throw new RpcError(RpcErrorCode.ocrPackExists, 'Exists');
        }
        return {
          code: p.packCode,
          installedPath: `/user/ocr/${p.packCode}.traineddata`,
          report: installedReport,
        };
      },
    });

    const dialogService = new DialogService();
    const ctx = await makeContext({ rpc: rpc.client, dialogs: createDialogs(dialogService) });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const font = makeTrainedFont({ id: 'pf_v1', name: 'Vintage Serif', baseLanguage: 'rus' });
    const project = makeProject(
      [
        makePage('p1', [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
            order: 1,
            language: 'auto',
            sectionTitle: false,
            applyPageCleanup: true,
            recognition: {
              text: 'Already recognized Auto text',
              source: 'ocr',
              detectedLang: 'rus',
              userEdited: false,
              stale: false,
              uncertainWords: [],
            },
          },
          {
            id: 'a2',
            type: 'text',
            rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
            order: 2,
            language: 'project:pf_v1',
            sectionTitle: false,
            applyPageCleanup: true,
            recognition: {
              text: 'Recognized with custom font',
              source: 'ocr',
              detectedLang: 'rus',
              userEdited: true,
              stale: false,
              uncertainWords: [],
            },
          },
        ]),
      ],
      { trainedFonts: [font], defaultTrainedFontId: '' },
    );
    attachOcrSession(ctx.store, project);

    const user = userEvent.setup();
    render(<DialogHost service={dialogService} />);

    const openPromise = openTrainedFontsCommand(ctx);
    await waitFor(() => expect(screen.getByTestId('ocr-trained-fonts-dialog')).toBeInTheDocument());

    // Set as Project Default -> preserves existing recognized text
    await user.click(screen.getByTestId('ocr-trained-fonts-toggle-default'));
    expect(ctx.store.getState().ocrState?.project.defaultTrainedFontId).toBe('pf_v1');
    expect(ctx.store.getState().ocrState?.project.pages[0]?.areas[0]?.recognition?.text).toBe(
      'Already recognized Auto text',
    );
    expect(screen.getByTestId('ocr-trained-font-default-badge-pf_v1')).toBeInTheDocument();

    // Rename font -> updates project name seamlessly
    await user.click(screen.getByTestId('ocr-trained-fonts-rename'));
    const renameDialog = await screen.findByTestId('ocr-trained-font-rename-input');
    const renameField = within(renameDialog).getByRole('textbox');
    await user.clear(renameField);
    await user.type(renameField, 'Book Antiqua');
    await user.click(screen.getByTestId('ocr-trained-font-rename-input-button-ok'));
    await waitFor(() =>
      expect(ctx.store.getState().ocrState?.project.trainedFonts?.[0]?.name).toBe('Book Antiqua'),
    );

    // Export .traineddata -> pre-filled with sanitized <base>_<name>.traineddata
    await user.click(screen.getByTestId('ocr-trained-fonts-export'));
    await waitFor(() => expect(exportCalls).toHaveLength(1));
    expect((saveDialogParams[0] as { defaultPath?: string }).defaultPath).toBe(
      'rus_book_antiqua.traineddata',
    );

    // Install to OCR Folder -> editable code + 1137 overwrite confirmation + catalog & settings update
    await user.click(screen.getByTestId('ocr-trained-fonts-install'));
    const installDialog = await screen.findByTestId('ocr-install-font-code-input');
    const codeInput = within(installDialog).getByRole('textbox');
    await user.clear(codeInput);
    await user.type(codeInput, 'rus_vintage_serif');
    await user.click(screen.getByTestId('ocr-install-font-code-input-button-ok'));

    await waitFor(() =>
      expect(screen.getByTestId('ocr-install-font-overwrite-confirm')).toBeInTheDocument(),
    );
    await user.click(screen.getByTestId('ocr-install-font-overwrite-confirm-button-yes'));

    await waitFor(() => expect(screen.getByTestId('ocr-install-font-success')).toBeInTheDocument());
    await user.click(screen.getByTestId('ocr-install-font-success-button-ok'));
    expect(installCalls).toEqual([
      {
        sessionId: 'ocr_train_test',
        fontId: 'pf_v1',
        packCode: 'rus_vintage_serif',
        overwrite: false,
      },
      {
        sessionId: 'ocr_train_test',
        fontId: 'pf_v1',
        packCode: 'rus_vintage_serif',
        overwrite: true,
      },
    ]);
    expect(ctx.store.getState().settings?.ocr?.enabledLanguages).toContain('rus_vintage_serif');

    // Delete font -> confirmation names affected count, reassigns area a2 to baseLanguage preserving text, clears default
    await user.click(screen.getByTestId('ocr-trained-fonts-delete'));
    const deleteConfirm = await screen.findByTestId('ocr-trained-font-delete-confirm');
    expect(deleteConfirm).toHaveTextContent('1 area');
    await user.click(screen.getByTestId('ocr-trained-font-delete-confirm-button-yes'));

    await waitFor(() => expect(ctx.store.getState().ocrState?.project.trainedFonts).toEqual([]));
    const updatedProject = ctx.store.getState().ocrState!.project;
    expect(updatedProject.defaultTrainedFontId).toBe('');
    expect(updatedProject.pages[0]?.areas[1]?.language).toBe('rus');
    expect(updatedProject.pages[0]?.areas[1]?.recognition?.text).toBe(
      'Recognized with custom font',
    );

    await user.click(screen.getByTestId('ocr-trained-fonts-close'));
    await openPromise;
  });

  it('resolves openInTrainerFontId when clicking Open in Trainer', async () => {
    const rpc = fakeRpc({ 'ocr.report': () => makeCatalogReport() });
    const dialogs = fakeDialogs(['yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    applyOcrCatalogReport(ctx.store, makeCatalogReport());
    attachOcrSession(
      ctx.store,
      makeProject([makePage('p1', [])], { trainedFonts: [makeTrainedFont({ id: 'pf_open' })] }),
    );

    const results: unknown[] = [];
    const user = userEvent.setup();
    render(
      <OcrTrainedFontsDialog
        ctx={ctx}
        workspace={createOcrTrainedFontsWorkspaceActions(ctx)}
        onResolve={(res) => results.push(res)}
      />,
    );

    await user.click(screen.getByTestId('ocr-trained-fonts-open-trainer'));
    expect(results).toEqual([{ openInTrainerFontId: 'pf_open' }]);
  });
});

describe('Workspace badges, Project fonts picker, Toolbar, close guard & Undo restoreFontModel (T030)', () => {
  it('displays Project fonts optgroup, Auto (<Font Name>) badges, custom font badges, and quick Train Font buttons', async () => {
    const rpc = fakeRpc({
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.syncState': { ok: true },
    });
    const services = createAppServices({ rpc: rpc.client });
    registerOcrFeature(
      services.commands,
      { setOcrBridge: () => undefined } as never,
      services.store,
    );
    const baseSettings: Settings = defaultSettings();
    actions.setSettings(services.store, baseSettings);
    applyOcrCatalogReport(services.store, makeCatalogReport());

    const font1 = makeTrainedFont({ id: 'pf_body', name: 'Vintage Body', baseLanguage: 'rus' });
    const font2 = makeTrainedFont({ id: 'pf_ital', name: 'Vintage Italic', baseLanguage: 'rus' });
    const project = makeProject(
      [
        makePage('p1', [
          {
            id: 'a_auto',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
            order: 1,
            language: 'auto',
            sectionTitle: false,
            applyPageCleanup: true,
            recognition: null,
          },
          {
            id: 'a_custom',
            type: 'text',
            rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
            order: 2,
            language: 'project:pf_ital',
            sectionTitle: false,
            applyPageCleanup: true,
            recognition: null,
          },
        ]),
      ],
      {
        trainedFonts: [font1, font2],
        defaultTrainedFontId: 'pf_body',
      },
    );
    attachOcrSession(services.store, project, 'a_auto');

    render(
      <AppProvider services={services}>
        <OcrToolbar />
        <OcrPageView />
      </AppProvider>,
    );

    // Per-area Train Font buttons exist on the area inspector and Verification Pane cards (not page toolbar)
    expect(screen.queryByTestId('ocr-tb-train-font')).not.toBeInTheDocument();
    expect(screen.getByTestId('ocr-tb-area-train-font')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-verify-train-font-a_auto')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-verify-train-font-a_custom')).toBeInTheDocument();

    // Separated "Project fonts" <optgroup> in area inspector picker
    const projectFontsGroup = screen.getByTestId('ocr-lang-group-project-fonts');
    expect(projectFontsGroup).toHaveAttribute('label', 'Project fonts');
    expect(within(projectFontsGroup).getByText(/Vintage Body/)).toBeInTheDocument();
    expect(within(projectFontsGroup).getByText(/Vintage Italic/)).toBeInTheDocument();

    // Selected area displays full badge strip outside above its border; unselected areas show only #order (FR-016).
    expect(screen.getByTestId('ocr-area-lang-a_auto')).toHaveTextContent('Auto (Vintage Body)');
    expect(screen.getByTestId('ocr-area-lang-a_auto')).toHaveAttribute('data-project-font', 'true');
    expect(screen.queryByTestId('ocr-area-lang-a_custom')).not.toBeInTheDocument();
    act(() => {
      services.store.setState({
        ocrState: { ...services.store.getState().ocrState!, selectedAreaId: 'a_custom' },
      });
    });
    expect(screen.getByTestId('ocr-area-lang-a_custom')).toHaveTextContent('Vintage Italic');
    act(() => {
      services.store.setState({
        ocrState: { ...services.store.getState().ocrState!, selectedAreaId: 'a_auto' },
      });
    });
    const verifyLangAuto = screen.getByTestId('ocr-verify-lang-a_auto') as HTMLSelectElement;
    const verifyLangCustom = screen.getByTestId('ocr-verify-lang-a_custom') as HTMLSelectElement;
    expect(verifyLangAuto.tagName).toBe('SELECT');
    expect(verifyLangAuto.value).toBe('auto');
    expect(verifyLangAuto).toHaveTextContent('Auto (Vintage Body)');
    expect(verifyLangCustom.value).toBe('project:pf_ital');
    expect(verifyLangCustom).toHaveTextContent('Vintage Italic');

    // Changing language directly from the Verification Pane dropdown updates the area's language.
    fireEvent.change(verifyLangAuto, { target: { value: 'eng' } });
    await waitFor(() => {
      const updatedArea = services.store
        .getState()
        .ocrState?.project.pages[0]?.areas.find((a) => a.id === 'a_auto');
      expect(updatedArea?.language).toBe('eng');
    });
  });

  it('infers Russian (not alphabetical Belarusian) and auto-extracts additively in area-focus mode', async () => {
    const extractCalls: unknown[] = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': (params: unknown) => {
        extractCalls.push(params);
        return {
          lines: [makeSampleLine('ln_area_1', 'Привет мир', 'pending')],
        };
      },
    });
    const ctx = await makeContext({ rpc: rpc.client });
    actions.setSettings(ctx.store, defaultSettings());
    // Put Belarusian first alphabetically in installed packs to ensure smart inference ignores order.
    applyOcrCatalogReport(
      ctx.store,
      makeCatalogReport({
        packs: [
          {
            code: 'bel',
            fb2Lang: 'be',
            script: 'cyrillic',
            layer: 'bundled',
            path: '/bundled/bel.traineddata',
            sizeBytes: 10_000_000,
            overridesBundled: false,
            bundled: true,
            modelPrecision: 'best',
            trainable: true,
          },
          {
            code: 'rus',
            fb2Lang: 'ru',
            script: 'cyrillic',
            layer: 'bundled',
            path: '/bundled/rus.traineddata',
            sizeBytes: 15_000_000,
            overridesBundled: false,
            bundled: true,
            modelPrecision: 'best',
            trainable: true,
          },
        ],
      }),
    );

    const project = makeProject([
      makePage('p1', [
        {
          id: 'a_ru',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
          order: 1,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'Плохо распознанный текст',
            source: 'ocr',
            detectedLang: 'ru',
            userEdited: false,
            stale: false,
            uncertainWords: [],
          },
        },
      ]),
    ]);
    attachOcrSession(ctx.store, project, 'a_ru');

    render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a_ru"
        mode="area"
        onClose={() => undefined}
      />,
    );

    // Base language inferred as Russian (`rus`), NOT alphabetical Belarusian (`bel`).
    expect(screen.getByTestId('ocr-training-base-lang-input')).toHaveAttribute(
      'data-selected-code',
      'rus',
    );
    // Font name auto-generated and editable on a 0-font project.
    expect((screen.getByTestId('ocr-training-font-input') as HTMLInputElement).value).toMatch(
      /Russian/i,
    );
    // Area-focus banner shown and area lines auto-extracted immediately with allowDraft: true.
    expect(screen.getByTestId('ocr-training-area-focus')).toBeInTheDocument();
    await waitFor(() => expect(extractCalls).toHaveLength(1));
    expect(extractCalls[0]).toMatchObject({
      allowDraft: true,
      prefillLanguage: 'rus',
      targets: [{ pageId: 'p1', areaId: 'a_ru' }],
    });
    expect(screen.getByTestId('ocr-training-line-ln_area_1')).toBeInTheDocument();

    // Start Training is disabled while the single extracted line is still pending.
    expect(screen.getByTestId('ocr-training-start-btn')).toBeDisabled();

    // Editing a single line in area mode auto-confirms it and immediately enables Start Training (>= 1 line)!
    await setRichTrainingLineText('ocr-training-line-input-ln_area_1', 'Привет, мир!');
    expect(screen.getByTestId('ocr-training-line-ln_area_1')).toHaveAttribute(
      'data-status',
      'confirmed',
    );
    expect(screen.getByTestId('ocr-training-start-btn')).toBeEnabled();

    // Switching Base Language in area mode refreshes the auto-generated font name and re-extracts with new pack.
    fireEvent.focus(screen.getByTestId('ocr-training-base-lang-input'));
    fireEvent.mouseDown(screen.getByTestId('ocr-training-base-lang-option-bel'));
    expect(screen.getByTestId('ocr-training-base-lang-input')).toHaveAttribute(
      'data-selected-code',
      'bel',
    );
    expect((screen.getByTestId('ocr-training-font-input') as HTMLInputElement).value).toMatch(
      /Belarusian/i,
    );
    await waitFor(() => expect(extractCalls).toHaveLength(2));
    expect(extractCalls[1]).toMatchObject({
      allowDraft: true,
      prefillLanguage: 'bel',
      targets: [{ pageId: 'p1', areaId: 'a_ru' }],
    });
  });

  it('switches to matching existing project font when changing language even on a trained font and supports Confirm All', async () => {
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({ lines: [] }),
    });
    const ctx = await makeContext({ rpc: rpc.client });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(
      ctx.store,
      makeCatalogReport({
        packs: [
          {
            code: 'eng',
            fb2Lang: 'en',
            script: 'latin',
            layer: 'bundled',
            path: '/bundled/eng.traineddata',
            sizeBytes: 10_000_000,
            overridesBundled: false,
            bundled: true,
            modelPrecision: 'best',
            trainable: true,
          },
          {
            code: 'rus',
            fb2Lang: 'ru',
            script: 'cyrillic',
            layer: 'bundled',
            path: '/bundled/rus.traineddata',
            sizeBytes: 15_000_000,
            overridesBundled: false,
            bundled: true,
            modelPrecision: 'best',
            trainable: true,
          },
        ],
      }),
    );

    const engFont = makeTrainedFont({
      id: 'pf_eng',
      name: 'English Serif',
      baseLanguage: 'eng',
      hasModel: true,
      iteration: 1,
      samples: [makeSampleLine('ln_e1', 'Line one', 'pending')],
    });
    const rusFont = makeTrainedFont({
      id: 'pf_rus',
      name: 'Russian Book',
      baseLanguage: 'rus',
      hasModel: true,
      iteration: 2,
      samples: [
        makeSampleLine('ln_r1', 'Строка 1', 'pending'),
        makeSampleLine('ln_r2', 'Строка 2', 'pending'),
      ],
    });
    const project = makeProject([makePage('p1', [])], {
      trainedFonts: [engFont, rusFont],
      defaultTrainedFontId: 'pf_eng',
    });
    attachOcrSession(ctx.store, project);

    render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        mode="full"
        onClose={() => undefined}
      />,
    );

    // Base language combobox remains visible even when a trained font is selected.
    expect((screen.getByTestId('ocr-training-font-input') as HTMLInputElement).value).toBe(
      'English Serif',
    );
    expect(screen.getByTestId('ocr-training-base-lang-input')).toHaveAttribute(
      'data-selected-code',
      'eng',
    );

    // Changing language to Russian automatically switches to the matching Russian project font!
    fireEvent.focus(screen.getByTestId('ocr-training-base-lang-input'));
    fireEvent.mouseDown(screen.getByTestId('ocr-training-base-lang-option-rus'));
    expect((screen.getByTestId('ocr-training-font-input') as HTMLInputElement).value).toBe(
      'Russian Book',
    );

    // Confirm All confirms all pending non-empty lines at once (still below 10 in full mode).
    fireEvent.click(screen.getByTestId('ocr-training-confirm-all-btn'));
    expect(screen.getByTestId('ocr-training-line-ln_r1')).toHaveAttribute(
      'data-status',
      'confirmed',
    );
    expect(screen.getByTestId('ocr-training-line-ln_r2')).toHaveAttribute(
      'data-status',
      'confirmed',
    );
    expect(screen.getByTestId('ocr-training-start-btn')).toBeDisabled();
  });

  it('blocks Start Training with a clear per-line warning when every confirmed line has unsupported characters', async () => {
    const trainCalls: unknown[] = [];
    let allowUsableSample = false;
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({
        lines: [
          makeSampleLine('ln_ru_ok', 'ШЛЕЗВИГ-ГОЛЬШТЕЙН', 'pending'),
          makeSampleLine('ln_ru_latin', 'ЧАСТЬ ѣ', 'pending'),
        ],
      }),
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'rus',
        confirmedCount: allowUsableSample ? 2 : 1,
        usableConfirmedCount: allowUsableSample ? 1 : 0,
        skippedConfirmedCount: 1,
        trainCount: allowUsableSample ? 2 : 1,
        evalCount: 0,
        unsupportedChars: ['ѣ'],
        unsupportedLines: [{ id: 'ln_ru_latin', chars: ['ѣ'] }],
      }),
      'ocrProject.trainFont': (params: unknown) => {
        trainCalls.push(params);
        return { ok: true };
      },
    });
    const dialogs = fakeDialogs(['no']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const font = makeTrainedFont({
      id: 'pf_ru',
      name: 'Russian Font 1',
      baseLanguage: 'rus',
      hasModel: false,
      modelEntry: '',
      iteration: 0,
      samples: [],
    });
    const project = makeProject(
      [
        makePage('p1', [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
            order: 1,
            language: 'rus',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: null,
          },
        ]),
      ],
      { trainedFonts: [font] },
    );
    attachOcrSession(ctx.store, project, 'a1');

    render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialFontId="pf_ru"
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => undefined}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-confirm-ln_ru_latin')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-line-confirm-ln_ru_latin'));
    await waitFor(() => expect(screen.getByTestId('ocr-training-start-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-error')).toHaveTextContent(
        /every confirmed line contains characters missing from the "rus" base pack/i,
      ),
    );
    // Inline warning appears directly on the offending line and trainFont was never launched.
    expect(screen.getByTestId('ocr-training-line-unsupported-ln_ru_latin')).toHaveTextContent(/ѣ/);
    expect(screen.queryByTestId('ocr-training-line-unsupported-ln_ru_ok')).not.toBeInTheDocument();
    expect(trainCalls).toHaveLength(0);
    expect(dialogs.shown).toHaveLength(0);

    // Confirming remaining lines clears BOTH stale validation warnings AND stale red error banner!
    allowUsableSample = true;
    fireEvent.click(screen.getByTestId('ocr-training-confirm-all-btn'));
    expect(screen.queryByTestId('ocr-training-error')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-unsupported-warning')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('ocr-training-line-unsupported-ln_ru_latin'),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(dialogs.shown).toHaveLength(1));
    expect(dialogs.shown[0].text).toMatch(/1 confirmed line.*skipped.*1 usable line/i);
    expect(trainCalls).toHaveLength(0);

    // Excluding the offending line immediately clears both the top banner and the per-line badge.
    expect(screen.getByTestId('ocr-training-unsupported-warning')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-line-unsupported-ln_ru_latin')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-line-exclude-ln_ru_latin'));
    expect(screen.queryByTestId('ocr-training-unsupported-warning')).not.toBeInTheDocument();
    expect(
      screen.queryByTestId('ocr-training-line-unsupported-ln_ru_latin'),
    ).not.toBeInTheDocument();
  });

  it('blocks full-mode Start Training when skipping unsupported lines leaves fewer than 10 usable lines and maps noUsableSamples fallback', async () => {
    let returnLowUsable = true;
    const trainCalls: unknown[] = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.validateTraining': () =>
        returnLowUsable
          ? {
              ok: true,
              baseStatus: 'trainable',
              baseLanguage: 'rus',
              confirmedCount: 10,
              usableConfirmedCount: 8,
              skippedConfirmedCount: 2,
              trainCount: 8,
              evalCount: 2,
              unsupportedChars: ['I'],
              unsupportedLines: [
                { id: 'ln_1', chars: ['I'] },
                { id: 'ln_2', chars: ['I'] },
              ],
            }
          : {
              ok: true,
              baseStatus: 'trainable',
              baseLanguage: 'rus',
              confirmedCount: 10,
              usableConfirmedCount: 10,
              skippedConfirmedCount: 0,
              trainCount: 8,
              evalCount: 2,
              unsupportedChars: [],
              unsupportedLines: [],
            },
      'ocrProject.trainFont': (params: unknown) => {
        trainCalls.push(params);
        return Promise.reject(
          new RpcError(RpcErrorCode.ocrTrainingInvalid, 'raw engine text', {
            code: 'noUsableSamples',
          }),
        );
      },
    });
    const dialogs = fakeDialogs(['yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const font = makeTrainedFont({
      id: 'pf_ru_full',
      name: 'Russian Full Font',
      baseLanguage: 'rus',
      hasModel: false,
      modelEntry: '',
      iteration: 0,
      samples: Array.from({ length: 10 }, (_, idx) =>
        makeSampleLine(`ln_${idx + 1}`, `Строка ${idx + 1} текст`, 'confirmed'),
      ),
    });
    const project = makeProject([makePage('p1', [])], { trainedFonts: [font] });
    attachOcrSession(ctx.store, project);

    render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialFontId="pf_ru_full"
        onClose={() => undefined}
      />,
    );

    // Full mode requires 10 usable lines -> 8 usable after skipping 2 blocks Start Training cleanly.
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-error')).toHaveTextContent(
        /only 8 usable line.*minimum required: 10/i,
      ),
    );
    expect(dialogs.shown).toHaveLength(0);
    expect(trainCalls).toHaveLength(0);

    // If trainFont still rejects with `noUsableSamples`, show the localized friendly explanation.
    returnLowUsable = false;
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-error')).toHaveTextContent(
        /none of the confirmed lines could be encoded for the "rus" base pack/i,
      ),
    );
    expect(trainCalls).toHaveLength(1);
  });

  it('guards closing an OCR project while font training is active and cancels training on confirm', async () => {
    const rpc = fakeRpc({ 'ocrProject.syncState': { ok: true } });
    const dialogs = fakeDialogs(['no', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    attachOcrSession(ctx.store, makeProject([makePage('p1', [])]));

    let cancelledCount = 0;
    setActiveFontTraining(ctx.store, {
      jobId: 'job_active_1',
      cancel: async () => {
        cancelledCount += 1;
      },
    });

    // User clicks No -> close is blocked and training keeps running
    expect(await confirmDiscardOcrProject(ctx)).toBe(false);
    expect(cancelledCount).toBe(0);
    expect(isFontTrainingActive(ctx.store)).toBe(true);

    // User clicks Yes -> cancels training cleanly and allows closing unmodified project
    expect(await confirmDiscardOcrProject(ctx)).toBe(true);
    expect(cancelledCount).toBe(1);
    expect(isFontTrainingActive(ctx.store)).toBe(false);
  });

  it('calls ocrProject.restoreFontModel on Undo and Redo after applyTrainedFontIteration', async () => {
    const restoreCalls: unknown[] = [];
    const baseFont = makeTrainedFont({
      id: 'pf_undo',
      name: 'Undoable Font',
      hasModel: false,
      modelEntry: '',
      iteration: 0,
      baselineCer: -1,
      trainedCer: -1,
      history: [],
    });
    const appliedFont = makeTrainedFont({
      id: 'pf_undo',
      name: 'Undoable Font',
      hasModel: true,
      modelEntry: 'fonts/pf_undo.traineddata',
      iteration: 1,
      baselineCer: 20.0,
      trainedCer: 4.0,
    });

    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.applyTrainedFont': () => ({
        project: makeProject([makePage('p1', [])], {
          trainedFonts: [appliedFont],
          defaultTrainedFontId: 'pf_undo',
        }),
        previousRevisionToken: '__none__',
        currentRevisionToken: 'rev_iter_1',
      }),
      'ocrProject.restoreFontModel': (params: unknown) => {
        restoreCalls.push(params);
        return { ok: true };
      },
    });

    const dialogs = fakeDialogs(['yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    attachOcrSession(ctx.store, makeProject([makePage('p1', [])], { trainedFonts: [baseFont] }));

    const applied = await applyTrainedFontIteration(ctx, {
      fontId: 'pf_undo',
      candidateId: 'cand_1',
      setAsDefault: true,
    });
    expect(applied).toBe(true);
    expect(ctx.store.getState().ocrState?.project.trainedFonts?.[0]?.hasModel).toBe(true);
    expect(ctx.store.getState().ocrState?.project.defaultTrainedFontId).toBe('pf_undo');

    // Undo -> restores pre-apply metadata & calls restoreFontModel('__none__')
    expect(ctx.undo.undo()).toBe(true);
    expect(ctx.store.getState().ocrState?.project.trainedFonts?.[0]?.hasModel).toBe(false);
    expect(ctx.store.getState().ocrState?.project.defaultTrainedFontId).toBe('');
    await waitFor(() =>
      expect(restoreCalls).toEqual([
        { sessionId: 'ocr_train_test', fontId: 'pf_undo', revisionToken: '__none__' },
      ]),
    );

    // Redo -> restores post-apply metadata & calls restoreFontModel('rev_iter_1')
    expect(ctx.undo.redo()).toBe(true);
    expect(ctx.store.getState().ocrState?.project.trainedFonts?.[0]?.hasModel).toBe(true);
    expect(ctx.store.getState().ocrState?.project.defaultTrainedFontId).toBe('pf_undo');
    await waitFor(() =>
      expect(restoreCalls).toEqual([
        { sessionId: 'ocr_train_test', fontId: 'pf_undo', revisionToken: '__none__' },
        { sessionId: 'ocr_train_test', fontId: 'pf_undo', revisionToken: 'rev_iter_1' },
      ]),
    );
  });
});

describe('Phase 12: Multi-language areas, Project Default OCR Languages & cross-script training handoff (T072-T074)', () => {
  it('normalizes, combines, replaces, and suggests multi-language specs cleanly', () => {
    expect(parseLanguageTokens(' rus + eng + rus + auto + deu + fra + ita ')).toEqual([
      'rus',
      'eng',
      'deu',
      'fra',
    ]);
    expect(formatLanguageSpec(['rus', 'eng', 'rus'])).toBe('rus+eng');
    expect(formatLanguageSpec([], '')).toBe('');
    expect(isMultiLanguageSpec('rus+eng')).toBe(true);
    expect(isMultiLanguageSpec('rus')).toBe(false);

    const pfRu = makeTrainedFont({ id: 'pf_ru', name: 'Russian Book', baseLanguage: 'rus' });
    const project = makeProject([], { trainedFonts: [pfRu] });
    expect(combineLanguageTokens('rus+eng', 'project:pf_ru', project)).toBe('project:pf_ru+eng');
    expect(combineLanguageTokens('rus', 'project:pf_en', project)).toBe('rus+project:pf_en');
    expect(replaceProjectFontTokenInSpec('project:pf_ru+eng', 'pf_ru', 'rus', 'auto')).toBe(
      'rus+eng',
    );

    const catalog = makeCatalogReport();
    expect(
      suggestLanguageForUnsupportedChars(
        ['I', 'V'],
        'rus',
        catalog.packs,
        catalog.knownPacks ?? [],
        ['rus', 'eng'],
      ),
    ).toBe('eng');
    expect(
      suggestLanguageForUnsupportedChars(
        ['Ш', 'Л'],
        'eng',
        catalog.packs,
        catalog.knownPacks ?? [],
        ['rus', 'eng'],
      ),
    ).toBe('rus');

    const extracted = [
      {
        ...makeSampleLine('ex_1', 'SHLEZVIG', 'pending'),
        rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
      },
      { ...makeSampleLine('ex_2', 'I', 'pending'), rect: { x: 0.4, y: 0.5, w: 0.1, h: 0.2 } },
    ];
    const preserved = [
      {
        ...makeSampleLine('old_2', 'I', 'confirmed'),
        rect: { x: 0.4, y: 0.5, w: 0.1, h: 0.2 },
        styles: [{ start: 0, end: 1, style: 'italic' as const }],
      },
    ];
    const merged = applyPreservedTrainingEdits(extracted, preserved, new Set(['old_2']));
    expect(merged[0]?.status).toBe('pending');
    expect(merged[1]?.text).toBe('I');
    expect(merged[1]?.status).toBe('confirmed');
    expect(merged[1]?.styles).toEqual([{ start: 0, end: 1, style: 'italic' }]);
  });

  it('OcrMultiLanguageDialog configures project defaults, area combinations, ordering, and alsoSetProjectDefault', async () => {
    const rpc = fakeRpc({
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.syncState': { ok: true },
    });
    const ctx = await makeContext({ rpc: rpc.client });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const pfRu = makeTrainedFont({ id: 'pf_ru', name: 'Russian Book', baseLanguage: 'rus' });
    attachOcrSession(ctx.store, makeProject([makePage('p1', [])], { trainedFonts: [pfRu] }));

    const projectResults: (OcrMultiLanguageDialogResult | null)[] = [];
    const { unmount } = render(
      <OcrMultiLanguageDialog
        ctx={ctx}
        mode="project"
        initialSpec=""
        onResolve={(res) => projectResults.push(res)}
      />,
    );

    expect(screen.getByTestId('ocr-multilang-mode-auto')).toBeChecked();
    fireEvent.click(screen.getByTestId('ocr-multilang-mode-custom'));
    // Uncheck default pre-checked packs if needed, then ensure rus + eng order.
    const rusBox = screen.getByTestId('ocr-multilang-opt-rus') as HTMLInputElement;
    const engBox = screen.getByTestId('ocr-multilang-opt-eng') as HTMLInputElement;
    if (!rusBox.checked) fireEvent.click(rusBox);
    if (!engBox.checked) fireEvent.click(engBox);
    // Move rus to primary position if eng was checked first.
    const rusUp = screen.getByTestId('ocr-multilang-up-rus') as HTMLButtonElement;
    if (!rusUp.disabled) fireEvent.click(rusUp);
    fireEvent.click(screen.getByTestId('ocr-multilang-ok'));
    expect(projectResults).toEqual([{ languageSpec: 'rus+eng' }]);
    unmount();

    const areaResults: (OcrMultiLanguageDialogResult | null)[] = [];
    render(
      <OcrMultiLanguageDialog
        ctx={ctx}
        mode="area"
        initialSpec="project:pf_ru"
        onResolve={(res) => areaResults.push(res)}
      />,
    );
    fireEvent.click(screen.getByTestId('ocr-multilang-opt-eng'));
    fireEvent.click(screen.getByTestId('ocr-multilang-also-project-default'));
    fireEvent.click(screen.getByTestId('ocr-multilang-ok'));
    expect(areaResults).toEqual([
      { languageSpec: 'project:pf_ru+eng', alsoSetProjectDefault: true },
    ]);
  });

  it('propagates Project Default multi-language badges and falls back cleanly on trained font deletion', async () => {
    const rpc = fakeRpc({
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.syncState': { ok: true },
    });
    const services = createAppServices({ rpc: rpc.client });
    registerOcrFeature(
      services.commands,
      { setOcrBridge: () => undefined } as never,
      services.store,
    );
    actions.setSettings(services.store, defaultSettings());
    applyOcrCatalogReport(services.store, makeCatalogReport());

    const pfRu = makeTrainedFont({ id: 'pf_ru', name: 'Russian Book', baseLanguage: 'rus' });
    const project = makeProject(
      [
        makePage('p1', [
          {
            id: 'a_auto',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
            order: 1,
            language: 'auto',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: null,
          },
          {
            id: 'a_mix',
            type: 'text',
            rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
            order: 2,
            language: 'project:pf_ru+eng',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: {
              text: 'ШЛЕЗВИГ-ГОЛЬШТЕЙН\nI',
              source: 'ocr',
              detectedLang: 'ru',
              userEdited: false,
              stale: false,
              uncertainWords: [],
            },
          },
        ]),
      ],
      { trainedFonts: [pfRu], defaultLanguage: 'project:pf_ru+eng' },
    );
    attachOcrSession(services.store, project, 'a_auto');

    render(
      <AppProvider services={services}>
        <OcrToolbar />
        <OcrPageView />
      </AppProvider>,
    );

    expect(screen.getByTestId('ocr-tb-project-languages')).toHaveAttribute(
      'data-project-default-lang',
      'project:pf_ru+eng',
    );
    expect(screen.getByTestId('ocr-area-lang-a_auto')).toHaveTextContent(
      'Auto (Russian Book + eng)',
    );
    act(() => {
      services.store.setState({
        ocrState: { ...services.store.getState().ocrState!, selectedAreaId: 'a_mix' },
      });
    });
    expect(screen.getByTestId('ocr-area-lang-a_mix')).toHaveTextContent('Russian Book + eng');

    const ctx = await makeContext({ rpc: rpc.client });
    // Operate directly on services.store for project-default and delete fallback assertions.
    const storeCtx = { ...ctx, store: services.store };
    act(() => {
      expect(deleteProjectTrainedFont(storeCtx, 'pf_ru')).toBe(true);
    });
    const afterDel = services.store.getState().ocrState!.project;
    expect(afterDel.defaultLanguage).toBe('rus+eng');
    expect(afterDel.pages[0]?.areas[1]?.language).toBe('rus+eng');
    expect(afterDel.pages[0]?.areas[1]?.recognition?.text).toBe('ШЛЕЗВИГ-ГОЛЬШТЕЙН\nI');

    act(() => {
      expect(setProjectDefaultLanguage(storeCtx, '')).toBe(true);
    });
    expect(services.store.getState().ocrState!.project.defaultLanguage).toBe('');
  });

  it('offers one-click base-language switch preserving edited lines and combines cross-script trained font on Apply', async () => {
    const trainCalls: unknown[] = [];
    const applyCalls: unknown[] = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': (params: unknown) => {
        const p = params as { prefillLanguage?: string };
        if (p.prefillLanguage === 'eng') {
          return {
            lines: [
              {
                ...makeSampleLine('ln_en_1', 'SHLEZVIG', 'pending'),
                rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.15 },
              },
              {
                ...makeSampleLine('ln_en_2', 'I', 'pending'),
                rect: { x: 0.4, y: 0.4, w: 0.1, h: 0.15 },
              },
            ],
          };
        }
        return {
          lines: [
            {
              ...makeSampleLine('ln_ru_1', 'ШЛЕЗВИГ-ГОЛЬШТЕЙН', 'pending'),
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.15 },
            },
            {
              ...makeSampleLine('ln_ru_2', 'Т', 'pending'),
              rect: { x: 0.4, y: 0.4, w: 0.1, h: 0.15 },
            },
          ],
        };
      },
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string };
        const font = ctx.store
          .getState()
          .ocrState?.project.trainedFonts?.find((f) => f.id === p.fontId);
        if (font?.baseLanguage === 'rus') {
          return {
            ok: true,
            baseStatus: 'trainable',
            baseLanguage: 'rus',
            confirmedCount: 1,
            usableConfirmedCount: 0,
            skippedConfirmedCount: 1,
            trainCount: 1,
            evalCount: 0,
            unsupportedChars: ['I'],
            unsupportedLines: [{ id: 'ln_ru_2', chars: ['I'] }],
          };
        }
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: 'eng',
          confirmedCount: 1,
          usableConfirmedCount: 1,
          skippedConfirmedCount: 0,
          trainCount: 1,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        trainCalls.push(params);
        const p = params as { fontId: string };
        const res: OcrTrainFontResult = {
          fontId: p.fontId,
          candidateId: 'cand_en_1',
          baselineCer: 50.0,
          trainedCer: 0.0,
          stepsRun: 20,
          trainLines: 1,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: [{ id: 'ln_en_2', truth: 'I', before: 'T', after: 'I' }],
        };
        return res;
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        applyCalls.push(params);
        const p = params as { fontId: string };
        const cur = ctx.store.getState().ocrState!.project;
        const nextFonts = (cur.trainedFonts ?? []).map((f) =>
          f.id === p.fontId ? { ...f, hasModel: true, iteration: 1 } : f,
        );
        return {
          project: { ...cur, trainedFonts: nextFonts },
          previousRevisionToken: '__none__',
          currentRevisionToken: 'rev_en_1',
        };
      },
    });
    const dialogs = fakeDialogs(['yes', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.5 },
          order: 1,
          language: 'rus',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    attachOcrSession(ctx.store, project, 'a1');

    let closed = false;
    render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => {
          closed = true;
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_ru_2')).toBeInTheDocument(),
    );

    // Edit line 2 from Russian Т -> Latin I (auto-confirms line 2) -> live cross-script banner
    // appears IMMEDIATELY with both "+ Add English (eng)" and "Switch to English (eng)" actions!
    await setRichTrainingLineText('ocr-training-line-input-ln_ru_2', 'I');
    expect(screen.getByTestId('ocr-training-line-ln_ru_2')).toHaveAttribute(
      'data-status',
      'confirmed',
    );
    expect(screen.getByTestId('ocr-training-line-switch-lang-ln_ru_2')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-banner-add-lang')).toHaveTextContent(/English \(eng\)/);
    expect(screen.getByTestId('ocr-training-banner-switch-lang')).toHaveTextContent(
      /English \(eng\)/,
    );

    // Click one-click Switch button -> switches to eng draft, preserves "I" as Confirmed!
    fireEvent.click(screen.getByTestId('ocr-training-line-switch-lang-ln_ru_2'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-base-lang-input')).toHaveAttribute(
        'data-selected-code',
        'eng',
      ),
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-ln_en_2')).toHaveAttribute(
        'data-status',
        'confirmed',
      ),
    );
    expect(screen.getByTestId('ocr-training-line-input-ln_en_2').textContent).toBe('I');
    expect(screen.getByTestId('ocr-training-line-ln_en_1')).toHaveAttribute(
      'data-status',
      'pending',
    );

    // Now Start Training succeeds on English and Review offers combining on the area!
    await waitFor(() => expect(screen.getByTestId('ocr-training-start-btn')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(trainCalls).toHaveLength(1);
    const combineBox = screen.getByTestId('ocr-training-combine-area-checkbox') as HTMLInputElement;
    expect(combineBox).toBeChecked();
    expect(screen.getByTestId('ocr-training-review-set-default')).not.toBeChecked();

    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(closed).toBe(true));
    expect(applyCalls).toHaveLength(1);
    const updatedArea = ctx.store.getState().ocrState!.project.pages[0]?.areas[0];
    expect(updatedArea?.language).toMatch(/^rus\+project:pf_/);
  });

  it('replaces same-base trained fonts without stacking, shows multi-lang default in Manager, removes uninstalled tokens in OcrMultiLanguageDialog, and avoids stale closure on 0-font same-script training (T076-T083)', async () => {
    const pfRu1 = makeTrainedFont({ id: 'pf_ru1', name: 'Russian One', baseLanguage: 'rus' });
    const pfRu2 = makeTrainedFont({ id: 'pf_ru2', name: 'Russian Two', baseLanguage: 'rus' });
    const twoFontProject = makeProject([makePage('p1', [])], {
      trainedFonts: [pfRu1, pfRu2],
      defaultLanguage: 'project:pf_ru1+eng',
    });
    expect(combineLanguageTokens('project:pf_ru1+eng', 'project:pf_ru2', twoFontProject)).toBe(
      'project:pf_ru2+eng',
    );
    expect(combineLanguageTokens('project:pf_ru1', 'project:pf_ru2', twoFontProject)).toBe(
      'project:pf_ru2',
    );

    // OcrTrainedFontsDialog recognizes pf_ru1 as active default via defaultLanguage and clears it back to rus+eng.
    const rpc = fakeRpc({
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.syncState': { ok: true },
    });
    const ctx = await makeContext({ rpc: rpc.client });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());
    attachOcrSession(ctx.store, twoFontProject);

    const { unmount: unmountMgr } = render(
      <OcrTrainedFontsDialog
        ctx={ctx}
        workspace={createOcrTrainedFontsWorkspaceActions(ctx)}
        onResolve={() => undefined}
      />,
    );
    expect(screen.getByTestId('ocr-trained-font-default-badge-pf_ru1')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-trained-fonts-toggle-default')).toHaveTextContent(
      /Clear Project Default/i,
    );
    fireEvent.click(screen.getByTestId('ocr-trained-fonts-toggle-default'));
    expect(ctx.store.getState().ocrState?.project.defaultLanguage).toBe('rus+eng');
    unmountMgr();

    // OcrMultiLanguageDialog: Remove button strips uninstalled `heb`; empty enabledLanguages classifies installed as disabled; knownPacks appear under Not installed.
    actions.setSettings(ctx.store, {
      ...defaultSettings(),
      ocr: { ...defaultSettings().ocr!, enabledLanguages: [] },
    });
    const multiResults: (OcrMultiLanguageDialogResult | null)[] = [];
    const { unmount: unmountMulti } = render(
      <OcrMultiLanguageDialog
        ctx={ctx}
        mode="area"
        initialSpec="rus+heb"
        onResolve={(res) => multiResults.push(res)}
      />,
    );
    expect(screen.getByTestId('ocr-multilang-remove-heb')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-multilang-opt-deu')).toBeInTheDocument();
    expect(screen.getByText(/Installed \(disabled\)/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-multilang-remove-heb'));
    fireEvent.click(screen.getByTestId('ocr-multilang-ok'));
    expect(multiResults).toEqual([{ languageSpec: 'rus', alsoSetProjectDefault: false }]);
    unmountMulti();

    // T076 + T082: 0-font project training same-script Russian in area mode must NOT falsely set
    // willCombineCrossScript (stale closure), must pre-check Set as Project Default, and must
    // re-crop manual lines (`areaId: ''`) via cropTrainingLine on cross-script switch.
    const cropCalls: unknown[] = [];
    const rpcTrain = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({
        lines: [makeSampleLine('ln_same_1', 'Привет', 'pending')],
      }),
      'ocrProject.cropTrainingLine': (params: unknown) => {
        cropCalls.push(params);
        const p = params as {
          lineId: string;
          pageId: string;
          rect: { x: number; y: number; w: number; h: number };
        };
        return {
          line: {
            id: p.lineId,
            pageId: p.pageId,
            areaId: '',
            rect: p.rect,
            imageEntry: `fonts/test/lines/${p.lineId}.png`,
            text: '',
            rawOcrText: '',
            status: 'pending',
            manualCrop: true,
          },
        };
      },
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'rus',
        confirmedCount: 1,
        usableConfirmedCount: 1,
        skippedConfirmedCount: 0,
        trainCount: 1,
        evalCount: 0,
        unsupportedChars: [],
        unsupportedLines: [],
      }),
      'ocrProject.trainFont': (params: unknown) => ({
        fontId: (params as { fontId: string }).fontId,
        candidateId: 'cand_same_1',
        baselineCer: 15.0,
        trainedCer: 2.0,
        stepsRun: 20,
        trainLines: 1,
        evalLines: 0,
        stoppedEarly: false,
        degraded: false,
        evalSamples: [{ id: 'ln_same_1', truth: 'Привет', before: 'Прнвет', after: 'Привет' }],
      }),
    });
    const ctxSame = await makeContext({ rpc: rpcTrain.client, dialogs: fakeDialogs(['yes']) });
    actions.setSettings(ctxSame.store, defaultSettings());
    applyOcrCatalogReport(ctxSame.store, makeCatalogReport());
    attachOcrSession(
      ctxSame.store,
      makeProject([
        makePage('p1', [
          {
            id: 'a_ru',
            type: 'text',
            rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
            order: 1,
            language: 'rus',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: null,
          },
        ]),
      ]),
      'a_ru',
    );
    const { unmount: unmountSame } = render(
      <OcrFontTrainingDialog
        ctx={ctxSame}
        workspace={createOcrFontTrainingWorkspaceActions(ctxSame)}
        initialPageId="p1"
        initialAreaId="a_ru"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_same_1')).toBeInTheDocument(),
    );
    await setRichTrainingLineText('ocr-training-line-input-ln_same_1', 'Привет!');
    await waitFor(() => expect(screen.getByTestId('ocr-training-start-btn')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    // Area-focus mode checks Apply-to-Area by default and keeps Project Default UNCHECKED (A2).
    expect(screen.getByTestId('ocr-training-combine-area-checkbox')).toBeChecked();
    expect(screen.getByTestId('ocr-training-review-set-default')).not.toBeChecked();
    unmountSame();

    // T082: Manual crop (`areaId: ''`) is re-cropped via cropTrainingLine on cross-script switch.
    const rpcManual = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.cropTrainingLine': (params: unknown) => {
        cropCalls.push(params);
        const p = params as {
          lineId: string;
          pageId: string;
          rect: { x: number; y: number; w: number; h: number };
        };
        return {
          line: {
            id: p.lineId,
            pageId: p.pageId,
            areaId: '',
            rect: p.rect,
            imageEntry: `fonts/next/lines/${p.lineId}.png`,
            text: '',
            rawOcrText: '',
            status: 'pending',
            manualCrop: true,
          },
        };
      },
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'rus',
        confirmedCount: 1,
        usableConfirmedCount: 0,
        skippedConfirmedCount: 1,
        trainCount: 1,
        evalCount: 0,
        unsupportedChars: ['I'],
        unsupportedLines: [{ id: 'ln_manual_1', chars: ['I'] }],
      }),
    });
    const ctxManual = await makeContext({ rpc: rpcManual.client, dialogs: fakeDialogs(['yes']) });
    actions.setSettings(ctxManual.store, defaultSettings());
    applyOcrCatalogReport(ctxManual.store, makeCatalogReport());
    const manualFont = makeTrainedFont({
      id: 'pf_man',
      name: 'Russian Manual',
      baseLanguage: 'rus',
      hasModel: false,
      modelEntry: '',
      iteration: 0,
      samples: [
        {
          id: 'ln_manual_1',
          pageId: 'p1',
          areaId: '',
          rect: { x: 0.2, y: 0.2, w: 0.3, h: 0.1 },
          imageEntry: 'fonts/pf_man/lines/ln_manual_1.png',
          text: 'I',
          rawOcrText: '',
          status: 'confirmed',
          manualCrop: true,
        },
      ],
    });
    attachOcrSession(
      ctxManual.store,
      makeProject([makePage('p1', [])], { trainedFonts: [manualFont] }),
    );
    render(
      <OcrFontTrainingDialog
        ctx={ctxManual}
        workspace={createOcrFontTrainingWorkspaceActions(ctxManual)}
        initialFontId="pf_man"
        mode="full"
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByTestId('ocr-training-validate-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-switch-lang-ln_manual_1')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-line-switch-lang-ln_manual_1'));
    await waitFor(() => expect(cropCalls).toHaveLength(1));
    // Global collision avoidance (T099) allocates `ln_manual_2` since `pf_man` already owns `ln_manual_1`.
    const input2 = await screen.findByTestId('ocr-training-line-input-ln_manual_2');
    expect(input2.textContent).toBe('I');
    expect(screen.getByTestId('ocr-training-line-ln_manual_2')).toHaveAttribute(
      'data-status',
      'confirmed',
    );
  });

  it('covers T077 multi-lang review default label, T090 4-token cap replacement, T091 already-combined Iteration 2 guard, T087 extra-source carry-over, T075 recognizePages skip, and T084 untrained project font option (T089-T091)', async () => {
    // T090 + T091 pure helpers: 4-token full replaces last slot; findProjectFontForBaseLanguage sees defaultLanguage.
    const pfRu1 = makeTrainedFont({ id: 'pf_ru1', name: 'Russian Default', baseLanguage: 'rus' });
    const pfRu2 = makeTrainedFont({ id: 'pf_ru2', name: 'Russian Other', baseLanguage: 'rus' });
    const pfUkr = makeTrainedFont({ id: 'pf_ukr', name: 'Ukrainian Font', baseLanguage: 'ukr' });
    const helperProj = makeProject([], {
      trainedFonts: [pfRu1, pfRu2, pfUkr],
      defaultLanguage: 'project:pf_ru1+eng',
    });
    expect(combineLanguageTokens('rus+eng+deu+fra', 'project:pf_ukr', helperProj)).toBe(
      'rus+eng+deu+project:pf_ukr',
    );
    expect(findProjectFontForBaseLanguage(helperProj, 'rus')?.id).toBe('pf_ru1');

    // T077 + T091: Iteration 2 on an already-combined `project:pf_ru1+eng` area with project default `rus+eng`:
    // review does NOT offer redundant combine checkbox, shows `Auto (Russian Default + eng)` label, and starts unchecked.
    const rpcRev = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({
        lines: [makeSampleLine('ln_1', 'Текст', 'pending')],
      }),
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'rus',
        confirmedCount: 1,
        usableConfirmedCount: 1,
        skippedConfirmedCount: 0,
        trainCount: 1,
        evalCount: 0,
        unsupportedChars: [],
        unsupportedLines: [],
      }),
      'ocrProject.trainFont': (params: unknown) => ({
        fontId: (params as { fontId: string }).fontId,
        candidateId: 'cand_iter2',
        baselineCer: 10.0,
        trainedCer: 2.0,
        stepsRun: 20,
        trainLines: 1,
        evalLines: 0,
        stoppedEarly: false,
        degraded: false,
        evalSamples: [{ id: 'ln_1', truth: 'Текст', before: 'Тексг', after: 'Текст' }],
      }),
    });
    const ctxRev = await makeContext({ rpc: rpcRev.client });
    actions.setSettings(ctxRev.store, defaultSettings());
    applyOcrCatalogReport(ctxRev.store, makeCatalogReport());
    const ruWithSample = makeTrainedFont({
      id: 'pf_ru1',
      name: 'Russian Default',
      baseLanguage: 'rus',
      hasModel: true,
      iteration: 1,
      samples: [makeSampleLine('ln_old_other_area', 'Старый текст', 'confirmed')],
    });
    attachOcrSession(
      ctxRev.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a1',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.4 },
              order: 1,
              language: 'project:pf_ru1+eng',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
          ]),
        ],
        { trainedFonts: [ruWithSample], defaultLanguage: 'rus+eng' },
      ),
      'a1',
    );
    const { unmount: unmountRev } = render(
      <OcrFontTrainingDialog
        ctx={ctxRev}
        workspace={createOcrFontTrainingWorkspaceActions(ctxRev)}
        initialFontId="pf_ru1"
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-confirm-ln_1')).toBeInTheDocument(),
    );
    // Area-focus isolation: old sample from another area must NOT appear here.
    expect(screen.queryByTestId('ocr-training-line-ln_old_other_area')).not.toBeInTheDocument();
    // Multi-language `project:pf_ru1+eng` area initializes TWO targets (rus + eng).
    expect(screen.getByTestId('ocr-training-target-row-1')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-line-confirm-ln_1'));
    await waitFor(() => expect(screen.getByTestId('ocr-training-start-btn')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(screen.queryByTestId('ocr-training-combine-area-checkbox')).not.toBeInTheDocument();
    const setDefBox = screen.getByTestId('ocr-training-review-set-default') as HTMLInputElement;
    expect(setDefBox).not.toBeChecked();
    expect(setDefBox.closest('label')).toHaveTextContent('Auto (Russian Default + eng)');
    unmountRev();

    // T087: Area-focus cross-script switch carries extra-source `(pageId, areaId)` edited lines
    // added via "Add lines from another area or page…" without leaking prior stored font lines.
    const extraExtractCalls: unknown[] = [];
    const rpcExtra = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': (params: unknown) => {
        extraExtractCalls.push(params);
        const p = params as { targets?: Array<{ pageId: string; areaId: string }> };
        if (p.targets?.some((t) => t.areaId === 'a_extra')) {
          return {
            lines: [
              {
                ...makeSampleLine('ln_extra_1', 'Т', 'pending'),
                pageId: 'p1',
                areaId: 'a_extra',
              },
            ],
          };
        }
        return { lines: [] };
      },
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'rus',
        confirmedCount: 1,
        usableConfirmedCount: 0,
        skippedConfirmedCount: 1,
        trainCount: 1,
        evalCount: 0,
        unsupportedChars: ['I'],
        unsupportedLines: [{ id: 'ln_extra_1', chars: ['I'] }],
      }),
    });
    const ctxExtra = await makeContext({ rpc: rpcExtra.client });
    actions.setSettings(ctxExtra.store, defaultSettings());
    applyOcrCatalogReport(ctxExtra.store, makeCatalogReport());
    const extraFont = makeTrainedFont({
      id: 'pf_extra',
      name: 'Russian Extra',
      baseLanguage: 'rus',
      hasModel: false,
      modelEntry: '',
      iteration: 0,
      samples: [],
    });
    attachOcrSession(
      ctxExtra.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a1',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
              order: 1,
              language: 'rus',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
            {
              id: 'a_extra',
              type: 'text',
              rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
              order: 2,
              language: 'rus',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
          ]),
        ],
        { trainedFonts: [extraFont] },
      ),
      'a1',
    );
    const { unmount: unmountExtra } = render(
      <OcrFontTrainingDialog
        ctx={ctxExtra}
        workspace={createOcrFontTrainingWorkspaceActions(ctxExtra)}
        initialFontId="pf_extra"
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(extraExtractCalls).toHaveLength(1));
    fireEvent.click(screen.getByTestId('ocr-training-toggle-more-sources'));
    fireEvent.change(screen.getByTestId('ocr-training-source-area'), {
      target: { value: 'a_extra' },
    });
    fireEvent.click(screen.getByTestId('ocr-training-extract-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_extra_1')).toBeInTheDocument(),
    );
    await setRichTrainingLineText('ocr-training-line-input-ln_extra_1', 'I');
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-switch-lang-ln_extra_1')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-line-switch-lang-ln_extra_1'));
    await waitFor(() => expect(extraExtractCalls).toHaveLength(3));
    expect(extraExtractCalls[2]).toMatchObject({
      targets: [
        { pageId: 'p1', areaId: 'a1' },
        { pageId: 'p1', areaId: 'a_extra' },
      ],
    });
    unmountExtra();

    // T075: UI `recognizePages` skips multi-language / defaultLanguage targets when user cancels a component pack prompt (no extra RPC round-trip).
    let scopeCallCount = 0;
    const rpcScope = fakeRpc({
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.syncState': { ok: true },
      'ocrProject.recognizeScope': () => {
        scopeCallCount += 1;
        return {
          recognized: 0,
          failed: 0,
          cancelled: false,
          languageIssue: {
            kind: 'missing',
            source: 'explicit',
            code: 'heb',
            detectedScript: 'hebrew',
            candidateCodes: ['heb'],
            affectedAreas: 1,
          },
        };
      },
    });
    const dialogSvc = new DialogService();
    const ctxScope = await makeContext({
      rpc: rpcScope.client,
      dialogs: createDialogs(dialogSvc),
    });
    actions.setSettings(ctxScope.store, defaultSettings());
    applyOcrCatalogReport(ctxScope.store, makeCatalogReport());
    attachOcrSession(
      ctxScope.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a_auto_heb',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
              order: 1,
              language: 'auto',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
          ]),
        ],
        { defaultLanguage: 'rus+heb' },
      ),
    );
    const { unmount: unmountScope } = render(<DialogHost service={dialogSvc} />);
    const recPromise = recognizePages(ctxScope, ['p1'], true);
    const cancelBtn = await screen.findByTestId('ocr-lang-prompt-cancel');
    fireEvent.click(cancelBtn);
    expect(await recPromise).toBe(0);
    expect(scopeCallCount).toBe(1);
    unmountScope();

    // T084: OcrPageView renders fallback <option> for untrained/dangling `project:<id>` area language.
    const services = createAppServices({ rpc: rpcScope.client });
    registerOcrFeature(
      services.commands,
      { setOcrBridge: () => undefined } as never,
      services.store,
    );
    actions.setSettings(services.store, defaultSettings());
    applyOcrCatalogReport(services.store, makeCatalogReport());
    const untrained = makeTrainedFont({
      id: 'pf_untrained',
      name: 'Draft Font',
      baseLanguage: 'rus',
      hasModel: false,
      modelEntry: '',
      iteration: 0,
    });
    attachOcrSession(
      services.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a_dangling',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
              order: 1,
              language: 'project:pf_untrained',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
          ]),
        ],
        { trainedFonts: [untrained] },
      ),
      'a_dangling',
    );
    render(
      <AppProvider services={services}>
        <OcrPageView />
      </AppProvider>,
    );
    const tbLang = screen.getByTestId('ocr-tb-area-lang') as HTMLSelectElement;
    expect(tbLang.value).toBe('project:pf_untrained');
    expect(tbLang).toHaveTextContent('Draft Font');
  });
});

describe('Multi-font training, area-focus isolation, and per-base Auto defaults (RC-6)', () => {
  it('trains Russian + English in one coordinated run via Train Both, isolates Area #2 from Area #1, blocks mixed-script single lines, and preserves per-base Auto defaults', async () => {
    const trainCalls: Array<{ fontId: string; samples?: OcrTrainingSampleLine[] }> = [];
    const applyCalls: Array<{ fontId: string; candidateId: string; setAsDefault?: boolean }> = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': (params: unknown) => {
        const p = params as { targets?: Array<{ areaId: string }> };
        const areaId = p.targets?.[0]?.areaId ?? '';
        if (areaId === 'a2') {
          return {
            lines: [
              {
                ...makeSampleLine('ln_a2_only', 'Глава вторая', 'pending'),
                areaId: 'a2',
                imageEntry: 'fonts/pf_ru_existing/lines/ln_a2_only.png',
              },
            ],
          };
        }
        return {
          lines: [
            {
              ...makeSampleLine('ln_mix_ru', 'ШЛЕЗВИГ-ГОЛЬШТЕЙН', 'pending'),
              areaId: 'a1',
              imageEntry: 'fonts/pf_shared/lines/ln_mix_ru.png',
            },
            {
              ...makeSampleLine('ln_mix_en', 'Т', 'pending'),
              areaId: 'a1',
              imageEntry: 'fonts/pf_shared/lines/ln_mix_en.png',
            },
          ],
        };
      },
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const liveFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? [];
        const base = liveFonts.find((f) => f.id === p.fontId)?.baseLanguage ?? 'eng';
        const cnt = p.samples?.length ?? 1;
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: base,
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        trainCalls.push(p);
        return {
          fontId: p.fontId,
          candidateId: `cand_${trainCalls.length}`,
          baselineCer: 30.0,
          trainedCer: 2.0,
          stepsRun: 20,
          trainLines: p.samples?.length ?? 1,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: (p.samples ?? []).map((s) => ({
            id: s.id,
            truth: s.text,
            before: 'err',
            after: s.text,
          })),
        };
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        const p = params as { fontId: string; candidateId: string; setAsDefault?: boolean };
        applyCalls.push(p);
        const cur = ctx.store.getState().ocrState!.project;
        const nextFonts = (cur.trainedFonts ?? []).map((f) =>
          f.id === p.fontId ? { ...f, hasModel: true, iteration: f.iteration + 1 } : f,
        );
        return {
          project: { ...cur, trainedFonts: nextFonts },
          previousRevisionToken: '__none__',
          currentRevisionToken: `rev_${applyCalls.length}`,
        };
      },
    });

    // Dialog answers: 1 = "Train Both Fonts" ('yes'), 2 = Create both new fonts ('yes').
    const dialogs = fakeDialogs(['yes', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          order: 1,
          language: 'rus',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
        {
          id: 'a2',
          type: 'text',
          rect: { x: 0.1, y: 0.5, w: 0.8, h: 0.3 },
          order: 2,
          language: 'rus',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    attachOcrSession(ctx.store, project, 'a1');

    let closedA1 = false;
    const { unmount: unmountA1 } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => {
          closedA1 = true;
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_mix_en')).toBeInTheDocument(),
    );

    // 1. Mixed-script single line ("Глава I") shows crop hint and blocks Start Training cleanly.
    await setRichTrainingLineText('ocr-training-line-input-ln_mix_en', 'Глава I');
    expect(screen.getByTestId('ocr-training-line-mixed-ln_mix_en')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    expect(screen.getByTestId('ocr-training-error')).toHaveTextContent(/mix multiple scripts/i);
    expect(trainCalls).toHaveLength(0);

    // 2. Fix line 2 to pure Latin "I" (clears error immediately!) and confirm line 1 ("ШЛЕЗВИГ-ГОЛЬШТЕЙН").
    await setRichTrainingLineText('ocr-training-line-input-ln_mix_en', 'I');
    expect(screen.queryByTestId('ocr-training-error')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-line-confirm-ln_mix_ru'));

    // 3. Click Start Training -> prompts "Train Both Fonts" -> creates both fonts -> runs 2 passes!
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(dialogs.shown[1]?.text).toContain('New project fonts do not exist yet:');
    expect(dialogs.shown[1]?.text).toContain('"Russian Font 1" (Russian (rus))');
    expect(dialogs.shown[1]?.text).toContain('"English Font 1" (English (eng))');
    expect(trainCalls).toHaveLength(2);
    expect(trainCalls[0]?.samples?.map((s) => s.id)).toEqual(['ln_mix_ru']);
    expect(trainCalls[1]?.samples?.map((s) => s.id)).toEqual(['ln_mix_en']);

    // Multi-font review displays both font cards, Area checkbox checked, Project Default UNCHECKED (A2).
    const fontsAfterTrain = ctx.store.getState().ocrState!.project.trainedFonts ?? [];
    expect(fontsAfterTrain).toHaveLength(2);
    const ruFont = fontsAfterTrain.find((f) => f.baseLanguage === 'rus')!;
    const enFont = fontsAfterTrain.find((f) => f.baseLanguage === 'eng')!;
    expect(screen.getByTestId(`ocr-training-review-card-${ruFont.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`ocr-training-review-card-${enFont.id}`)).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-combine-area-checkbox')).toBeChecked();
    expect(screen.getByTestId('ocr-training-review-set-default')).not.toBeChecked();

    // Keep & Apply applies both fonts, merges each font's samples, and assigns both to Area #1!
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(closedA1).toBe(true));
    expect(applyCalls).toHaveLength(2);
    const afterA1Proj = ctx.store.getState().ocrState!.project;
    expect(afterA1Proj.pages[0]?.areas[0]?.language).toBe(
      `project:${ruFont.id}+project:${enFont.id}`,
    );
    expect(afterA1Proj.trainedFonts?.find((f) => f.id === ruFont.id)?.samples).toHaveLength(1);
    expect(afterA1Proj.trainedFonts?.find((f) => f.id === enFont.id)?.samples).toHaveLength(1);
    unmountA1();

    // 4. Open Train Font… on Area #2 -> strict area isolation: Area #1's lines MUST NOT appear!
    const { unmount: unmountA2 } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a2"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-ln_a2_only')).toBeInTheDocument(),
    );
    expect(screen.queryByTestId('ocr-training-line-ln_mix_ru')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-line-ln_mix_en')).not.toBeInTheDocument();
    unmountA2();

    // 5. Per-base-language Project Default (A1): setting Russian default keeps defaultLanguage empty
    //    (so Auto preserves English); then setting English default keeps BOTH default fonts active!
    expect(setProjectDefaultTrainedFont(ctx, ruFont.id)).toBe(true);
    let defProj = ctx.store.getState().ocrState!.project;
    expect(defProj.defaultLanguage).toBe('');
    expect(defProj.defaultTrainedFontIds).toEqual([ruFont.id]);

    expect(setProjectDefaultTrainedFont(ctx, enFont.id)).toBe(true);
    defProj = ctx.store.getState().ocrState!.project;
    expect(defProj.defaultLanguage).toBe('');
    expect(defProj.defaultTrainedFontIds).toEqual([ruFont.id, enFont.id]);

    // OcrTrainedFontsDialog shows Project Default badge on BOTH fonts independently!
    const { unmount: unmountMgr } = render(
      <OcrTrainedFontsDialog
        ctx={ctx}
        workspace={createOcrTrainedFontsWorkspaceActions(ctx)}
        onResolve={() => undefined}
      />,
    );
    expect(screen.getByTestId(`ocr-trained-font-default-badge-${ruFont.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(`ocr-trained-font-default-badge-${enFont.id}`)).toBeInTheDocument();
    unmountMgr();
  });

  it('covers script detection edge cases (×/÷, custom pack stems, routing, initial targets, name reservation) (T098/T103)', () => {
    const report = makeCatalogReport();
    const knownPacks = report.knownPacks ?? [];
    const knownWithCym = [
      ...knownPacks,
      { code: 'cym', fb2Lang: 'cy', script: 'latin', name: 'Welsh', sizeBytes: 1_000_000 },
    ];

    // Multiplication `×` and division `÷` signs must NOT be treated as Latin letters.
    expect(detectLineScripts('10 × 20 ÷ 5 см').scripts).toEqual(['cyrillic']);
    expect(detectLineScripts('12345 — .,-!? × ÷').scripts).toEqual([]);
    expect(detectLineScripts('Глава I').scripts).toEqual(['cyrillic', 'latin']);
    expect(
      suggestLanguageForUnsupportedChars(['×', '÷'], 'rus', report.packs, knownPacks, [
        'rus',
        'eng',
      ]),
    ).toBeNull();

    // Pack stem resolution matches both installed/fallback (`rus_book_1`) and uninstalled `knownPacks` (`cym_book_1`).
    expect(packScriptForCode('rus_book_1', report.packs, knownWithCym)).toBe('cyrillic');
    expect(packScriptForCode('cym_book_1', report.packs, knownWithCym)).toBe('latin');

    // Script suggestion excludes already-selected base codes and prefers enabled packs.
    expect(
      suggestLanguageForScript('latin', ['rus'], report.packs, knownPacks, ['rus', 'eng']),
    ).toBe('eng');
    expect(
      suggestLanguageForScript('latin', ['eng', 'deu', 'fra'], report.packs, knownWithCym, [
        'rus',
        'eng',
      ]),
    ).toBe('cym');

    // Multi-target routing routes pure Cyrillic/Latin lines, neutral digits to index 0, and flags mixed lines.
    expect(
      routeSampleLineToTargets('ШЛЕЗВИГ', ['rus', 'eng'], report.packs, knownPacks, ['rus', 'eng']),
    ).toMatchObject({ kind: 'matched', targetIndex: 0, baseLanguage: 'rus' });
    expect(
      routeSampleLineToTargets('I', ['rus', 'eng'], report.packs, knownPacks, ['rus', 'eng']),
    ).toMatchObject({ kind: 'matched', targetIndex: 1, baseLanguage: 'eng' });
    expect(
      routeSampleLineToTargets('1895', ['rus', 'eng'], report.packs, knownPacks, ['rus', 'eng']),
    ).toMatchObject({ kind: 'matched', targetIndex: 0 });
    expect(
      routeSampleLineToTargets('Глава I', ['rus', 'eng'], report.packs, knownPacks, ['rus', 'eng']),
    ).toMatchObject({ kind: 'mixedLine', scripts: ['cyrillic', 'latin'] });

    // `inferInitialTrainingBaseLanguages` expands `project:pf_ru1+eng` into both targets.
    const ruFont = makeTrainedFont({ id: 'pf_ru1', name: 'Ru1', baseLanguage: 'rus' });
    const proj = makeProject(
      [
        makePage('p1', [
          {
            id: 'a1',
            type: 'text',
            rect: { x: 0, y: 0, w: 1, h: 1 },
            order: 1,
            language: 'project:pf_ru1+eng',
            sectionTitle: false,
            applyPageCleanup: false,
            recognition: null,
          },
        ]),
      ],
      { trainedFonts: [ruFont] },
    );
    expect(
      inferInitialTrainingBaseLanguages({
        targetArea: proj.pages[0]!.areas[0],
        activePage: proj.pages[0],
        project: proj,
        enabledLanguages: ['rus', 'eng'],
        installedPacks: report.packs,
        knownPacks,
      }),
    ).toEqual([
      { baseLanguage: 'rus', preferredFontId: 'pf_ru1' },
      { baseLanguage: 'eng', preferredFontId: null },
    ]);

    // `generateDefaultProjectFontName` skips `extraReservedNames` (case-insensitive).
    expect(
      generateDefaultProjectFontName('English', [], (lang, idx) => `${lang} Font ${idx}`, [
        'english font 1',
      ]),
    ).toBe('English Font 2');
  });

  it('preserves BOTH fonts samples against a Core-mirrored syncState snapshot and supports single atomic Undo/Redo (T096/T103)', async () => {
    let coreSnapshot: OcrProjectDocument | null = null;
    const restoreCalls: Array<{ fontId: string; revisionToken: string }> = [];
    const discardCalls: string[] = [];

    const rpc = fakeRpc({
      'ocrProject.syncState': (params: unknown) => {
        const p = params as { project: OcrProjectDocument };
        coreSnapshot = structuredClone(p.project);
        return { ok: true };
      },
      'ocrProject.extractTrainingLines': () => ({
        lines: [
          {
            ...makeSampleLine('ln_ru', 'ШЛЕЗВИГ-ГОЛЬШТЕЙН', 'pending'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_shared/lines/ln_ru.png',
          },
          {
            ...makeSampleLine('ln_en', 'I', 'pending'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_shared/lines/ln_en.png',
          },
        ],
      }),
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const liveFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? [];
        const base = liveFonts.find((f) => f.id === p.fontId)?.baseLanguage ?? 'eng';
        const cnt = p.samples?.length ?? 1;
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: base,
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const liveFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? [];
        const base = liveFonts.find((f) => f.id === p.fontId)?.baseLanguage ?? 'eng';
        return {
          fontId: p.fontId,
          candidateId: `cand_${p.fontId}`,
          baselineCer: 25.0,
          trainedCer: 3.0,
          stepsRun: 15,
          trainLines: p.samples?.length ?? 1,
          evalLines: 0,
          stoppedEarly: base === 'eng',
          degraded: false,
          evalSamples: [],
        };
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        const p = params as { fontId: string; candidateId: string };
        // Mirror real Core: mutate `coreSnapshot` (NOT UI store!) so any missing syncState flush
        // would overwrite UI store and silently wipe font #1's merged samples!
        expect(coreSnapshot).not.toBeNull();
        const nextSnap = structuredClone(coreSnapshot!);
        nextSnap.trainedFonts = (nextSnap.trainedFonts ?? []).map((f) =>
          f.id === p.fontId ? { ...f, hasModel: true, iteration: f.iteration + 1 } : f,
        );
        coreSnapshot = nextSnap;
        return {
          project: structuredClone(nextSnap),
          previousRevisionToken: '__none__',
          currentRevisionToken: `rev_${p.fontId}`,
        };
      },
      'ocrProject.discardTrainedFont': (params: unknown) => {
        const p = params as { candidateId: string };
        discardCalls.push(p.candidateId);
        return { ok: true };
      },
      'ocrProject.restoreFontModel': (params: unknown) => {
        const p = params as { fontId: string; revisionToken: string };
        restoreCalls.push({ fontId: p.fontId, revisionToken: p.revisionToken });
        return { ok: true };
      },
    });

    const dialogs = fakeDialogs(['yes', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const initProj = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          order: 1,
          language: 'rus',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    coreSnapshot = structuredClone(initProj);
    attachOcrSession(ctx.store, initProj, 'a1');

    let closed = false;
    const { unmount } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => {
          closed = true;
        }}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_en')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-confirm-all-btn'));
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());

    const fonts = ctx.store.getState().ocrState!.project.trainedFonts ?? [];
    const ruFont = fonts.find((f) => f.baseLanguage === 'rus')!;
    const enFont = fonts.find((f) => f.baseLanguage === 'eng')!;

    // Verify stoppedEarly badge renders inside multi-font review card unconditionally (T101).
    expect(
      screen.getByTestId(`ocr-training-review-stopped-early-${enFont.id}`),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(closed).toBe(true));

    // BOTH fonts MUST keep their persisted samples in both UI store AND Core snapshot!
    const afterApply = ctx.store.getState().ocrState!.project;
    expect(afterApply.trainedFonts?.find((f) => f.id === ruFont.id)?.samples).toHaveLength(1);
    expect(afterApply.trainedFonts?.find((f) => f.id === enFont.id)?.samples).toHaveLength(1);
    expect(coreSnapshot!.trainedFonts?.find((f) => f.id === ruFont.id)?.samples).toHaveLength(1);
    expect(coreSnapshot!.trainedFonts?.find((f) => f.id === enFont.id)?.samples).toHaveLength(1);
    expect(afterApply.pages[0]?.areas[0]?.language).toBe(
      `project:${ruFont.id}+project:${enFont.id}`,
    );

    // ONE single Undo reverts BOTH fonts + area language and restores both models sequentially!
    expect(ctx.undo.undo()).toBe(true);
    const afterUndo = ctx.store.getState().ocrState!.project;
    expect(afterUndo.trainedFonts?.find((f) => f.id === ruFont.id)?.hasModel).toBe(false);
    expect(afterUndo.trainedFonts?.find((f) => f.id === enFont.id)?.hasModel).toBe(false);
    expect(afterUndo.pages[0]?.areas[0]?.language).toBe('rus');
    await waitFor(() =>
      expect(restoreCalls).toEqual([
        { fontId: ruFont.id, revisionToken: '__none__' },
        { fontId: enFont.id, revisionToken: '__none__' },
      ]),
    );

    // ONE single Redo restores BOTH fonts + area language sequentially!
    expect(ctx.undo.redo()).toBe(true);
    const afterRedo = ctx.store.getState().ocrState!.project;
    expect(afterRedo.trainedFonts?.find((f) => f.id === ruFont.id)?.hasModel).toBe(true);
    expect(afterRedo.trainedFonts?.find((f) => f.id === enFont.id)?.hasModel).toBe(true);
    expect(afterRedo.pages[0]?.areas[0]?.language).toBe(
      `project:${ruFont.id}+project:${enFont.id}`,
    );
    await waitFor(() =>
      expect(restoreCalls).toEqual([
        { fontId: ruFont.id, revisionToken: '__none__' },
        { fontId: enFont.id, revisionToken: '__none__' },
        { fontId: ruFont.id, revisionToken: `rev_${ruFont.id}` },
        { fontId: enFont.id, revisionToken: `rev_${enFont.id}` },
      ]),
    );
    expect(discardCalls).toEqual([]);
    unmount();
  });

  it('handles unchecked font discard, mid-pass cancel cleanup, + Add language up to 4 / Remove, duplicate & empty validation, Manager single-target isolation, and Auto toolbar/dialog preservation (T097/T099/T103)', async () => {
    const discardCalls: string[] = [];
    let trainPassCounter = 0;
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({
        lines: [
          { ...makeSampleLine('ln_ru', 'ШЛЕЗВИГ', 'confirmed'), areaId: 'a1' },
          { ...makeSampleLine('ln_en', 'I', 'confirmed'), areaId: 'a1' },
        ],
      }),
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as {
          fontId: string;
          baseLanguage?: string;
          samples?: OcrTrainingSampleLine[];
        };
        const cnt = p.samples?.length ?? 1;
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: p.baseLanguage ?? 'rus',
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        trainPassCounter += 1;
        const p = params as { fontId: string };
        if (trainPassCounter === 2) {
          // Simulate user cancelling during Pass 2 -> Pass 1's candidate MUST be discarded!
          throw new RpcError(RpcErrorCode.cancelled, 'Cancelled during pass 2');
        }
        return {
          fontId: p.fontId,
          candidateId: `cand_pass_${trainPassCounter}`,
          baselineCer: 20,
          trainedCer: 5,
          stepsRun: 10,
          trainLines: 1,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: [],
        };
      },
      'ocrProject.discardTrainedFont': (params: unknown) => {
        discardCalls.push((params as { candidateId: string }).candidateId);
        return { ok: true };
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        const p = params as { fontId: string };
        const cur = ctx.store.getState().ocrState!.project;
        return {
          project: {
            ...cur,
            trainedFonts: (cur.trainedFonts ?? []).map((f) =>
              f.id === p.fontId ? { ...f, hasModel: true, iteration: f.iteration + 1 } : f,
            ),
          },
          previousRevisionToken: '__none__',
          currentRevisionToken: 'rev_ok',
        };
      },
    });

    const ctx = await makeContext({ rpc: rpc.client, dialogs: fakeDialogs(['yes', 'yes']) });
    actions.setSettings(ctx.store, defaultSettings());
    const richCatalog = makeCatalogReport({
      packs: [
        ...makeCatalogReport().packs,
        {
          code: 'deu',
          fb2Lang: 'de',
          script: 'latin',
          layer: 'bundled',
          path: '/bundled/deu.traineddata',
          sizeBytes: 10_000_000,
          overridesBundled: false,
          bundled: true,
          modelPrecision: 'best',
          trainable: true,
        },
        {
          code: 'fra',
          fb2Lang: 'fr',
          script: 'latin',
          layer: 'bundled',
          path: '/bundled/fra.traineddata',
          sizeBytes: 10_000_000,
          overridesBundled: false,
          bundled: true,
          modelPrecision: 'best',
          trainable: true,
        },
      ],
    });
    applyOcrCatalogReport(ctx.store, richCatalog);

    const existingRu = makeTrainedFont({ id: 'pf_ru_e', name: 'Ru Existing', baseLanguage: 'rus' });
    const existingEn = makeTrainedFont({ id: 'pf_en_e', name: 'En Existing', baseLanguage: 'eng' });
    attachOcrSession(
      ctx.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a1',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
              order: 1,
              language: 'rus+eng',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
          ]),
        ],
        { trainedFonts: [existingRu, existingEn] },
      ),
      'a1',
    );

    // 1. Mid-pass cancel discards Pass 1 candidate; `+ Add language` caps at 4 and `Remove` works;
    //    duplicate base-lang / font-name rejected; empty font name disables Start Training.
    const { unmount: unmountCancel } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_en')).toBeInTheDocument(),
    );

    // Add languages up to 4 -> button hides at 4, then Remove brings back to 2.
    fireEvent.click(screen.getByTestId('ocr-training-add-lang-btn'));
    expect(screen.getByTestId('ocr-training-target-row-2')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-add-lang-btn'));
    expect(screen.getByTestId('ocr-training-target-row-3')).toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-add-lang-btn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('ocr-training-remove-target-3'));
    fireEvent.click(screen.getByTestId('ocr-training-remove-target-2'));
    expect(screen.getByTestId('ocr-training-add-lang-btn')).toBeInTheDocument();

    // Empty font name disables Start Training.
    fireEvent.change(screen.getByTestId('ocr-training-font-input-1'), { target: { value: '   ' } });
    expect(screen.getByTestId('ocr-training-start-btn')).toBeDisabled();

    // Duplicate font name / base lang shows inline error.
    fireEvent.change(screen.getByTestId('ocr-training-font-input-1'), {
      target: { value: 'Ru Existing' },
    });
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    expect(screen.getByTestId('ocr-training-error')).toBeInTheDocument();

    // Restore valid second font and trigger mid-Pass-2 cancel -> Pass 1 candidate is discarded!
    fireEvent.change(screen.getByTestId('ocr-training-font-input-1'), {
      target: { value: 'En Existing' },
    });
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(discardCalls).toEqual(['cand_pass_1']));
    unmountCancel();

    // 2. Unchecking one font in multi-font Review discards it and applies only the checked font!
    trainPassCounter = 10;
    discardCalls.length = 0;
    let closedReview = false;
    const { unmount: unmountUncheck } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => {
          closedReview = true;
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_en')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ocr-training-review-include-pf_en_e'));
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(closedReview).toBe(true));
    expect(discardCalls).toEqual(['cand_pass_12']);
    expect(ctx.store.getState().ocrState!.project.pages[0]?.areas[0]?.language).toBe(
      'project:pf_ru_e+eng',
    );
    unmountUncheck();

    // 3. Manager -> Open in Trainer… on a multi-lang area opens single-target for ONLY that font
    //    with History/Export/Install visible (T099).
    const { unmount: unmountMgrOpen } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialFontId="pf_ru_e"
        mode="full"
        onClose={() => undefined}
      />,
    );
    expect(screen.queryByTestId('ocr-training-target-row-1')).not.toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-export-btn')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-install-btn')).toBeInTheDocument();
    unmountMgrOpen();

    // 4. Auto mode with `defaultTrainedFontIds`: OcrToolbar displays `Auto (...)`, and
    //    `openProjectLanguagesCommand` opens in Auto mode rather than Fixed Custom mode (T097).
    const dialogSvc = new DialogService();
    const services = createAppServices({ rpc: rpc.client });
    registerOcrFeature(
      services.commands,
      { setOcrBridge: () => undefined } as never,
      services.store,
    );
    actions.setSettings(services.store, defaultSettings());
    applyOcrCatalogReport(services.store, richCatalog);
    attachOcrSession(
      services.store,
      makeProject([makePage('p1', [])], {
        trainedFonts: [existingRu, existingEn],
        defaultLanguage: '',
        defaultTrainedFontId: 'pf_ru_e',
        defaultTrainedFontIds: ['pf_ru_e', 'pf_en_e'],
      }),
    );

    const { unmount: unmountTb } = render(
      <AppProvider services={services}>
        <OcrToolbar />
        <DialogHost service={dialogSvc} />
      </AppProvider>,
    );
    expect(screen.getByTestId('ocr-tb-project-languages')).toHaveTextContent(
      /Auto \(Ru Existing \+ En Existing\)/,
    );

    const langCtx = await makeContext({
      rpc: rpc.client,
      dialogs: createDialogs(dialogSvc),
    });
    const storeLangCtx = { ...langCtx, store: services.store };
    const openLangPromise = openProjectLanguagesCommand(storeLangCtx);
    await waitFor(() => expect(screen.getByTestId('ocr-multilang-dialog')).toBeInTheDocument());
    expect(screen.getByTestId('ocr-multilang-mode-auto')).toBeChecked();
    fireEvent.click(screen.getByTestId('ocr-multilang-ok'));
    await openLangPromise;
    expect(services.store.getState().ocrState!.project.defaultLanguage).toBe('');
    expect(services.store.getState().ocrState!.project.defaultTrainedFontIds).toEqual([
      'pf_ru_e',
      'pf_en_e',
    ]);

    // Deleting one default font keeps the other and clears stale `defaultTrainedFontId` cleanly.
    act(() => {
      expect(deleteProjectTrainedFont(storeLangCtx, 'pf_ru_e')).toBe(true);
    });
    expect(services.store.getState().ocrState!.project.defaultTrainedFontIds).toEqual(['pf_en_e']);
    expect(services.store.getState().ocrState!.project.defaultTrainedFontId).toBe('pf_en_e');

    // Setting/clearing default via `setProjectDefaultTrainedFont` handles empty cleanly.
    act(() => {
      expect(setProjectDefaultTrainedFont(storeLangCtx, '')).toBe(true);
    });
    expect(services.store.getState().ocrState!.project.defaultTrainedFontIds).toEqual([]);
    expect(services.store.getState().ocrState!.project.defaultTrainedFontId).toBe('');
    unmountTb();
  });

  it('covers Phase 17 fixes: partial-failure pruning + retry area language, Font combobox Enter, full-mode multi-target seeding & Remove non-contamination, and authoritative defaultTrainedFontIds (T106-T108)', async () => {
    // 1. `getDefaultProjectTrainedFonts` treats explicit `defaultTrainedFontIds` as authoritative
    //    without resurrecting stale legacy `defaultTrainedFontId` (T106).
    const fRu = makeTrainedFont({
      id: 'pf_ru_auth',
      name: 'Ru Auth',
      baseLanguage: 'rus',
      samples: [makeSampleLine('ln_ru_saved', 'Привет мир', 'confirmed')],
    });
    const fEn = makeTrainedFont({
      id: 'pf_en_auth',
      name: 'En Auth',
      baseLanguage: 'eng',
      samples: [
        {
          ...makeSampleLine('ln_en_saved', 'Hello world', 'confirmed'),
          rect: { x: 0.1, y: 0.3, w: 0.8, h: 0.05 },
        },
      ],
    });
    expect(
      getDefaultProjectTrainedFonts(
        makeProject([], {
          trainedFonts: [fRu, fEn],
          defaultTrainedFontId: 'pf_ru_auth',
          defaultTrainedFontIds: [],
        }),
      ),
    ).toEqual([]);
    expect(
      getDefaultProjectTrainedFonts(
        makeProject([], {
          trainedFonts: [fRu, fEn],
          defaultTrainedFontId: 'pf_ru_auth',
          defaultTrainedFontIds: ['pf_en_auth'],
        }),
      ).map((f) => f.id),
    ).toEqual(['pf_en_auth']);
    expect(
      getDefaultProjectTrainedFonts(
        makeProject([], {
          trainedFonts: [fRu, fEn],
          defaultTrainedFontId: 'pf_ru_auth',
          defaultTrainedFontIds: undefined,
        }),
      ).map((f) => f.id),
    ).toEqual(['pf_ru_auth']);

    // 2. Font combobox Enter preserves typed custom name; ArrowDown + Enter selects trainedFonts[0] (T106).
    const rpcBasic = fakeRpc({ 'ocrProject.syncState': { ok: true } });
    const ctxCombo = await makeContext({ rpc: rpcBasic.client });
    actions.setSettings(ctxCombo.store, defaultSettings());
    applyOcrCatalogReport(ctxCombo.store, makeCatalogReport());
    attachOcrSession(
      ctxCombo.store,
      makeProject([makePage('p1', [])], {
        trainedFonts: [fRu, fEn],
      }),
    );
    const { unmount: unmountCombo } = render(
      <OcrFontTrainingDialog
        ctx={ctxCombo}
        workspace={createOcrFontTrainingWorkspaceActions(ctxCombo)}
        mode="full"
        onClose={() => undefined}
      />,
    );
    const fontInput = screen.getByTestId('ocr-training-font-input') as HTMLInputElement;
    fireEvent.focus(fontInput);
    fireEvent.change(fontInput, { target: { value: 'Italic Serif Custom' } });
    fireEvent.keyDown(fontInput, { key: 'Enter' });
    expect(fontInput.value).toBe('Italic Serif Custom');
    // ArrowDown then Enter explicitly selects `trainedFonts[0]` (`Ru Auth`).
    fireEvent.keyDown(fontInput, { key: 'ArrowDown' });
    fireEvent.keyDown(fontInput, { key: 'Enter' });
    expect(fontInput.value).toBe('Ru Auth');
    unmountCombo();

    // 3. Full-mode multi-target open seeds saved samples from BOTH existing fonts, and `+ Add language`
    //    + `Remove` Row 0 never contaminates `pf_en_auth` with `pf_ru_auth`'s Russian lines (T107).
    const ctxSeed = await makeContext({ rpc: rpcBasic.client });
    actions.setSettings(ctxSeed.store, defaultSettings());
    applyOcrCatalogReport(ctxSeed.store, makeCatalogReport());
    attachOcrSession(
      ctxSeed.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a1',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
              order: 1,
              language: 'project:pf_ru_auth+project:pf_en_auth',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: null,
            },
          ]),
        ],
        { trainedFonts: [fRu, fEn] },
      ),
      'a1',
    );
    const { unmount: unmountSeed } = render(
      <OcrFontTrainingDialog
        ctx={ctxSeed}
        workspace={createOcrFontTrainingWorkspaceActions(ctxSeed)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="full"
        onClose={() => undefined}
      />,
    );
    expect(screen.getByTestId('ocr-training-line-input-ln_ru_saved')).toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-line-input-ln_en_saved')).toBeInTheDocument();
    // Remove Row 0 (`pf_ru_auth`) -> remaining font `pf_en_auth` MUST NOT absorb `ln_ru_saved`!
    fireEvent.click(screen.getByTestId('ocr-training-remove-target-0'));
    const enAfterRemove = ctxSeed.store
      .getState()
      .ocrState!.project.trainedFonts?.find((f) => f.id === 'pf_en_auth');
    expect(enAfterRemove?.samples.map((s) => s.id)).toEqual(['ln_en_saved']);
    unmountSeed();

    // 4. Partial-failure pruning + retry in multi-font `Keep & Apply`: failing 2nd apply once shows
    //    error banner, prunes 1st card, and retrying preserves BOTH fonts' samples AND final combined
    //    area language (`project:<ru>+project:<en>`) plus in-place sample edits (T107/T108).
    let coreSnap: OcrProjectDocument | null = null;
    let applyAttempt = 0;
    const rpcRetry = fakeRpc({
      'ocrProject.syncState': (params: unknown) => {
        coreSnap = structuredClone((params as { project: OcrProjectDocument }).project);
        return { ok: true };
      },
      'ocrProject.extractTrainingLines': () => ({
        lines: [
          {
            ...makeSampleLine('ln_r1', 'ШЛЕЗВИГ', 'confirmed'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_shared/lines/ln_r1.png',
          },
          {
            ...makeSampleLine('ln_e1', 'I', 'confirmed'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_shared/lines/ln_e1.png',
          },
        ],
      }),
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const live = ctxRetry.store.getState().ocrState?.project.trainedFonts ?? [];
        const base = live.find((f) => f.id === p.fontId)?.baseLanguage ?? 'eng';
        const cnt = p.samples?.length ?? 1;
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: base,
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        return {
          fontId: p.fontId,
          candidateId: `cand_retry_${p.fontId}`,
          baselineCer: 20,
          trainedCer: 4,
          stepsRun: 12,
          trainLines: p.samples?.length ?? 1,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: [],
        };
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        const p = params as { fontId: string };
        applyAttempt += 1;
        if (applyAttempt === 2) {
          throw new RpcError(RpcErrorCode.ocrTrainingFailed, 'Transient 2nd font apply failure');
        }
        const nextSnap = structuredClone(coreSnap!);
        nextSnap.trainedFonts = (nextSnap.trainedFonts ?? []).map((f) =>
          f.id === p.fontId ? { ...f, hasModel: true, iteration: f.iteration + 1 } : f,
        );
        coreSnap = nextSnap;
        return {
          project: structuredClone(nextSnap),
          previousRevisionToken: '__none__',
          currentRevisionToken: `rev_${applyAttempt}`,
        };
      },
    });
    const ctxRetry = await makeContext({
      rpc: rpcRetry.client,
      dialogs: fakeDialogs(['yes', 'yes']),
    });
    actions.setSettings(ctxRetry.store, defaultSettings());
    applyOcrCatalogReport(ctxRetry.store, makeCatalogReport());
    const retryProj = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          order: 1,
          language: 'rus',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    coreSnap = structuredClone(retryProj);
    attachOcrSession(ctxRetry.store, retryProj, 'a1');

    let closedRetry = false;
    const { unmount: unmountRetry } = render(
      <OcrFontTrainingDialog
        ctx={ctxRetry}
        workspace={createOcrFontTrainingWorkspaceActions(ctxRetry)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => {
          closedRetry = true;
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_e1')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());

    const retryFonts = ctxRetry.store.getState().ocrState!.project.trainedFonts ?? [];
    const retryRu = retryFonts.find((f) => f.baseLanguage === 'rus')!;
    const retryEn = retryFonts.find((f) => f.baseLanguage === 'eng')!;

    // Attempt 1: font #1 succeeds, font #2 fails -> error shown, font #1 pruned from review cards!
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(screen.getByTestId('ocr-training-error')).toBeInTheDocument());
    expect(closedRetry).toBe(false);
    expect(screen.queryByTestId(`ocr-training-review-card-${retryRu.id}`)).not.toBeInTheDocument();
    expect(screen.getByTestId('ocr-training-review-apply')).toBeEnabled();

    // Attempt 2: retry applies font #2 and updates Area #1 with BOTH `retryRu` and `retryEn`!
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(closedRetry).toBe(true));
    expect(applyAttempt).toBe(3);
    expect(ctxRetry.store.getState().statusMessage).toMatch(/Applied 2 trained fonts/i);
    const finalRetryProj = ctxRetry.store.getState().ocrState!.project;
    expect(finalRetryProj.pages[0]?.areas[0]?.language).toBe(
      `project:${retryRu.id}+project:${retryEn.id}`,
    );
    expect(coreSnap!.trainedFonts?.find((f) => f.id === retryRu.id)?.samples).toHaveLength(1);
    expect(coreSnap!.trainedFonts?.find((f) => f.id === retryEn.id)?.samples).toHaveLength(1);
    unmountRetry();

    // Verify in-place sample text edit on an existing saved line ID is preserved on Apply (T107).
    const existingRuLine = finalRetryProj.trainedFonts?.find((f) => f.id === retryRu.id)
      ?.samples[0];
    expect(existingRuLine).toBeDefined();
    const batchActions = createOcrFontTrainingWorkspaceActions(ctxRetry);
    const editOutcome = await batchActions.applyTrainedFontBatch!({
      items: [
        {
          fontId: retryRu.id,
          candidateId: 'cand_inplace',
          trainedSamples: [{ ...existingRuLine!, text: 'ШЛЕЗВИГ-ИСПРАВЛЕНО' }],
        },
      ],
    });
    expect(editOutcome.error).toBeUndefined();
    expect(
      ctxRetry.store
        .getState()
        .ocrState!.project.trainedFonts?.find((f) => f.id === retryRu.id)
        ?.samples.find((s) => s.id === existingRuLine!.id)?.text,
    ).toBe('ШЛЕЗВИГ-ИСПРАВЛЕНО');
  });

  it('covers Phase 18 fixes: Auto English area ignores unrelated Russian default font, cross-script Start Training seeds existing font lines, 3->2->1 target Remove prunes cleanly + preserves recrop, pickInitialProjectFontId honors defaultTrainedFontIds, and + Add language / typed existing font seeding (T109-T112)', async () => {
    // F4: `pickInitialProjectFontId` honors authoritative `defaultTrainedFontIds` without resurrecting stale `defaultTrainedFontId`.
    const fRuDef = makeTrainedFont({ id: 'pf_ru_d', name: 'Ru Def', baseLanguage: 'rus' });
    const fEnBase = makeTrainedFont({ id: 'pf_en_d', name: 'En Def', baseLanguage: 'eng' });
    const fEnDef: OcrProjectTrainedFont = {
      ...fEnBase,
      history: [{ ...fEnBase.history[0]!, timestamp: '2026-12-21T10:00:00Z' }],
    };
    expect(
      pickInitialProjectFontId({
        project: makeProject([], {
          trainedFonts: [fRuDef, fEnDef],
          defaultTrainedFontId: 'pf_ru_d',
          defaultTrainedFontIds: undefined,
        }),
      }),
    ).toBe('pf_ru_d');
    expect(
      pickInitialProjectFontId({
        project: makeProject([], {
          trainedFonts: [fRuDef, fEnDef],
          defaultTrainedFontId: 'pf_ru_d',
          defaultTrainedFontIds: ['pf_en_d'],
        }),
      }),
    ).toBe('pf_en_d');
    expect(
      pickInitialProjectFontId({
        project: makeProject([], {
          trainedFonts: [fRuDef, fEnDef],
          defaultTrainedFontId: 'pf_ru_d',
          defaultTrainedFontIds: [],
        }),
      }),
    ).toBe('pf_en_d');

    // F1: Pure English Auto area (`detectedLang: "en"`) in a project with Russian Auto default
    //     (`defaultTrainedFontIds: ["pf_ru_d"]`, `defaultLanguage: ""`) MUST apply `project:<pf_en>`
    //     only — NEVER dragging `pf_ru_d` into the English area!
    let f1ApplyCalled = false;
    const rpcF1 = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({
        lines: [{ ...makeSampleLine('ln_f1_en', 'Hello world', 'confirmed'), areaId: 'a_en' }],
      }),
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'eng',
        confirmedCount: 1,
        usableConfirmedCount: 1,
        skippedConfirmedCount: 0,
        trainCount: 1,
        evalCount: 0,
        unsupportedChars: [],
        unsupportedLines: [],
      }),
      'ocrProject.trainFont': (params: unknown) => ({
        fontId: (params as { fontId: string }).fontId,
        candidateId: 'cand_f1_en',
        baselineCer: 15,
        trainedCer: 2,
        stepsRun: 10,
        trainLines: 1,
        evalLines: 0,
        stoppedEarly: false,
        degraded: false,
        evalSamples: [],
      }),
      'ocrProject.applyTrainedFont': (params: unknown) => {
        f1ApplyCalled = true;
        const p = params as { fontId: string };
        const cur = ctxF1.store.getState().ocrState!.project;
        return {
          project: {
            ...cur,
            trainedFonts: (cur.trainedFonts ?? []).map((f) =>
              f.id === p.fontId ? { ...f, hasModel: true, iteration: 1 } : f,
            ),
          },
          previousRevisionToken: '__none__',
          currentRevisionToken: 'rev_f1',
        };
      },
    });
    const ctxF1 = await makeContext({ rpc: rpcF1.client, dialogs: fakeDialogs(['yes']) });
    actions.setSettings(ctxF1.store, defaultSettings());
    applyOcrCatalogReport(ctxF1.store, makeCatalogReport());
    attachOcrSession(
      ctxF1.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a_en',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
              order: 1,
              language: 'auto',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: {
                text: 'Hello world',
                source: 'ocr',
                detectedLang: 'en',
                userEdited: false,
                stale: false,
                uncertainWords: [],
              },
            },
          ]),
        ],
        {
          trainedFonts: [fRuDef],
          defaultLanguage: '',
          defaultTrainedFontId: 'pf_ru_d',
          defaultTrainedFontIds: ['pf_ru_d'],
        },
      ),
      'a_en',
    );
    let f1Closed = false;
    const { unmount: unmountF1 } = render(
      <OcrFontTrainingDialog
        ctx={ctxF1}
        workspace={createOcrFontTrainingWorkspaceActions(ctxF1)}
        initialPageId="p1"
        initialAreaId="a_en"
        mode="area"
        onClose={() => {
          f1Closed = true;
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_f1_en')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(f1Closed).toBe(true));
    expect(f1ApplyCalled).toBe(true);
    const f1AreaLang = ctxF1.store.getState().ocrState!.project.pages[0]?.areas[0]?.language ?? '';
    expect(f1AreaLang).toMatch(/^project:pf_[^+]+$/);
    expect(f1AreaLang).not.toContain('pf_ru_d');
    unmountF1();

    // T109 positive branch: Auto area detected as Russian (`detectedLang: "ru"`) with Russian Auto
    // default (`defaultTrainedFontIds: ["pf_ru_d"]`) training an English font on a Latin Roman
    // numeral upgrades `rus` -> `project:pf_ru_d` and produces `project:pf_ru_d+project:<pf_en>`!
    const rpcF1Pos = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': () => ({
        lines: [{ ...makeSampleLine('ln_f1p_en', 'I', 'confirmed'), areaId: 'a_ru_det' }],
      }),
      'ocrProject.validateTraining': () => ({
        ok: true,
        baseStatus: 'trainable',
        baseLanguage: 'eng',
        confirmedCount: 1,
        usableConfirmedCount: 1,
        skippedConfirmedCount: 0,
        trainCount: 1,
        evalCount: 0,
        unsupportedChars: [],
        unsupportedLines: [],
      }),
      'ocrProject.trainFont': (params: unknown) => ({
        fontId: (params as { fontId: string }).fontId,
        candidateId: 'cand_f1p_en',
        baselineCer: 18,
        trainedCer: 3,
        stepsRun: 10,
        trainLines: 1,
        evalLines: 0,
        stoppedEarly: false,
        degraded: false,
        evalSamples: [],
      }),
      'ocrProject.applyTrainedFont': (params: unknown) => {
        const p = params as { fontId: string };
        const cur = ctxF1Pos.store.getState().ocrState!.project;
        return {
          project: {
            ...cur,
            trainedFonts: (cur.trainedFonts ?? []).map((f) =>
              f.id === p.fontId ? { ...f, hasModel: true, iteration: 1 } : f,
            ),
          },
          previousRevisionToken: '__none__',
          currentRevisionToken: 'rev_f1p',
        };
      },
    });
    // Dialog answers: 1 = "Add English and Train" ('yes'), 2 = Create new English font ('yes').
    const ctxF1Pos = await makeContext({
      rpc: rpcF1Pos.client,
      dialogs: fakeDialogs(['yes', 'yes']),
    });
    actions.setSettings(ctxF1Pos.store, defaultSettings());
    applyOcrCatalogReport(ctxF1Pos.store, makeCatalogReport());
    attachOcrSession(
      ctxF1Pos.store,
      makeProject(
        [
          makePage('p1', [
            {
              id: 'a_ru_det',
              type: 'text',
              rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
              order: 1,
              language: 'auto',
              sectionTitle: false,
              applyPageCleanup: false,
              recognition: {
                text: 'ШЛЕЗВИГ',
                source: 'ocr',
                detectedLang: 'ru',
                userEdited: false,
                stale: false,
                uncertainWords: [],
              },
            },
          ]),
        ],
        {
          trainedFonts: [fRuDef],
          defaultLanguage: '',
          defaultTrainedFontId: 'pf_ru_d',
          defaultTrainedFontIds: ['pf_ru_d'],
        },
      ),
      'a_ru_det',
    );
    let f1PosClosed = false;
    const { unmount: unmountF1Pos } = render(
      <OcrFontTrainingDialog
        ctx={ctxF1Pos}
        workspace={createOcrFontTrainingWorkspaceActions(ctxF1Pos)}
        initialPageId="p1"
        initialAreaId="a_ru_det"
        mode="area"
        onClose={() => {
          f1PosClosed = true;
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_f1p_en')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(f1PosClosed).toBe(true));
    const f1PosAreaLang =
      ctxF1Pos.store.getState().ocrState!.project.pages[0]?.areas[0]?.language ?? '';
    expect(f1PosAreaLang).toMatch(/^project:pf_ru_d\+project:pf_[^+]+$/);
    unmountF1Pos();

    // F2: Full-mode cross-script `Train Both Fonts` merges saved lines from matched existing `fEn10`
    //     (8 saved lines + 2 Latin lines in `fRu10` = 10 English lines, passing full-mode minimum!).
    const fRu10 = makeTrainedFont({
      id: 'pf_ru_10',
      name: 'Ru Ten',
      baseLanguage: 'rus',
      samples: [
        ...Array.from({ length: 10 }, (_, i) => ({
          ...makeSampleLine(`ln_r10_${i}`, `Строка номер ${i}`, 'confirmed'),
          rect: { x: 0.1, y: 0.05 + i * 0.05, w: 0.8, h: 0.04 },
        })),
        {
          ...makeSampleLine('ln_r10_en1', 'Chapter I', 'confirmed'),
          rect: { x: 0.1, y: 0.6, w: 0.8, h: 0.04 },
        },
        {
          ...makeSampleLine('ln_r10_en2', 'Chapter II', 'confirmed'),
          rect: { x: 0.1, y: 0.65, w: 0.8, h: 0.04 },
        },
      ],
    });
    const fEn10 = makeTrainedFont({
      id: 'pf_en_10',
      name: 'En Eight',
      baseLanguage: 'eng',
      samples: Array.from({ length: 8 }, (_, i) => ({
        ...makeSampleLine(`ln_e10_${i}`, `English line ${i}`, 'confirmed'),
        rect: { x: 0.1, y: 0.05 + i * 0.05, w: 0.8, h: 0.04 },
      })),
    });
    const f2TrainCounts: Record<string, number> = {};
    const rpcF2 = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const cnt = p.samples?.length ?? 0;
        return {
          ok: cnt >= 10,
          baseStatus: 'trainable',
          baseLanguage: p.fontId === 'pf_ru_10' ? 'rus' : 'eng',
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        f2TrainCounts[p.fontId] = p.samples?.length ?? 0;
        return {
          fontId: p.fontId,
          candidateId: `cand_${p.fontId}`,
          baselineCer: 10,
          trainedCer: 2,
          stepsRun: 20,
          trainLines: p.samples?.length ?? 0,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: [],
        };
      },
    });
    const ctxF2 = await makeContext({ rpc: rpcF2.client, dialogs: fakeDialogs(['yes']) });
    actions.setSettings(ctxF2.store, defaultSettings());
    applyOcrCatalogReport(ctxF2.store, makeCatalogReport());
    attachOcrSession(
      ctxF2.store,
      makeProject([makePage('p1', [])], { trainedFonts: [fRu10, fEn10] }),
    );
    const { unmount: unmountF2 } = render(
      <OcrFontTrainingDialog
        ctx={ctxF2}
        workspace={createOcrFontTrainingWorkspaceActions(ctxF2)}
        initialFontId="pf_ru_10"
        mode="full"
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(f2TrainCounts).toEqual({ pf_ru_10: 10, pf_en_10: 10 });
    unmountF2();

    // F3 + F5 + F6: Full-mode `+ Add language` seeding, typed existing font name on `Enter` seeding,
    //               3 -> 2 -> 1 target Remove non-contamination, no-op Remove leaving undo/modified
    //               clean, AND recrop geometry preserved on 2 -> 1 Remove!
    const richCatalog = makeCatalogReport({
      packs: [
        ...makeCatalogReport().packs,
        {
          code: 'deu',
          fb2Lang: 'de',
          script: 'latin',
          layer: 'bundled',
          path: '/bundled/deu.traineddata',
          sizeBytes: 10_000_000,
          overridesBundled: false,
          bundled: true,
          modelPrecision: 'best',
          trainable: true,
        },
      ],
    });
    const fEn3 = makeTrainedFont({
      id: 'pf_en_3',
      name: 'En Three',
      baseLanguage: 'eng',
      samples: [
        {
          ...makeSampleLine('ln_en3_1', 'Good morning', 'confirmed'),
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.05 },
        },
      ],
    });
    const fDe3 = makeTrainedFont({
      id: 'pf_de_3',
      name: 'De Three',
      baseLanguage: 'deu',
      samples: [
        {
          ...makeSampleLine('ln_de3_1', 'Guten Tag', 'confirmed'),
          rect: { x: 0.1, y: 0.25, w: 0.8, h: 0.05 },
        },
      ],
    });
    const fDeAlt = makeTrainedFont({
      id: 'pf_de_alt',
      name: 'De Alt',
      baseLanguage: 'deu',
      samples: [
        {
          ...makeSampleLine('ln_de_alt_1', 'Hallo Welt', 'confirmed'),
          rect: { x: 0.1, y: 0.32, w: 0.8, h: 0.05 },
        },
      ],
    });
    const fRu3 = makeTrainedFont({
      id: 'pf_ru_3',
      name: 'Ru Three',
      baseLanguage: 'rus',
      samples: [
        {
          ...makeSampleLine('ln_ru3_1', 'Добрый день', 'confirmed'),
          rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.05 },
        },
      ],
    });
    let recropCalls = 0;
    const rpcF3 = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.cropTrainingLine': (params: unknown) => {
        recropCalls += 1;
        const p = params as {
          lineId: string;
          rect: { x: number; y: number; w: number; h: number };
        };
        return {
          line: {
            ...makeSampleLine(p.lineId, 'Good morning', 'confirmed'),
            rect: p.rect,
            manualCrop: true,
          },
        };
      },
    });
    const ctxF3 = await makeContext({ rpc: rpcF3.client });
    actions.setSettings(ctxF3.store, defaultSettings());
    applyOcrCatalogReport(ctxF3.store, richCatalog);
    attachOcrSession(
      ctxF3.store,
      makeProject([makePage('p1', [])], { trainedFonts: [fEn3, fDeAlt, fDe3, fRu3] }),
    );
    const { unmount: unmountF3 } = render(
      <OcrFontTrainingDialog
        ctx={ctxF3}
        workspace={createOcrFontTrainingWorkspaceActions(ctxF3)}
        initialFontId="pf_en_3"
        mode="full"
        onClose={() => undefined}
      />,
    );

    // `+ Add language` adds Row 1 (`rus` -> matches `Ru Three`) and seeds `ln_ru3_1`!
    fireEvent.click(screen.getByTestId('ocr-training-add-lang-btn'));
    expect(screen.getByTestId('ocr-training-line-input-ln_ru3_1')).toBeInTheDocument();

    // `+ Add language` again adds Row 2 (`deu` -> matches `De Alt`), seeding `ln_de_alt_1`; then
    // typing exact existing name `De Three` + Enter (F5/T113) seeds `ln_de3_1` AND automatically
    // prunes `ln_de_alt_1` (no leak)!
    fireEvent.click(screen.getByTestId('ocr-training-add-lang-btn'));
    expect(screen.getByTestId('ocr-training-line-input-ln_de_alt_1')).toBeInTheDocument();
    const row2Font = screen.getByTestId('ocr-training-font-input-2') as HTMLInputElement;
    fireEvent.focus(row2Font);
    fireEvent.change(row2Font, { target: { value: 'De Three' } });
    fireEvent.keyDown(row2Font, { key: 'Enter' });
    expect(screen.getByTestId('ocr-training-line-input-ln_de3_1')).toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-line-input-ln_de_alt_1')).not.toBeInTheDocument();

    // Switch Row 2 to `De Alt` via dropdown click (`handleSelectExistingFont`) -> seeds `ln_de_alt_1`
    // and automatically prunes `ln_de3_1`!
    fireEvent.focus(row2Font);
    fireEvent.mouseDown(screen.getByTestId('ocr-training-font-option-2-pf_de_alt'));
    expect(screen.getByTestId('ocr-training-line-input-ln_de_alt_1')).toBeInTheDocument();
    expect(screen.queryByTestId('ocr-training-line-input-ln_de3_1')).not.toBeInTheDocument();

    // Type a custom draft name over `De Alt` + blur -> prunes `ln_de_alt_1` cleanly, resetting row to draft!
    fireEvent.focus(row2Font);
    fireEvent.change(row2Font, { target: { value: 'German Draft Temp' } });
    fireEvent.blur(row2Font);
    expect(screen.queryByTestId('ocr-training-line-input-ln_de_alt_1')).not.toBeInTheDocument();

    // Type lowercase `'de three'` into the draft row + blur (T113) -> seeds `ln_de3_1`, canonicalizes
    // font name to `'De Three'`, AND switches `startFromChoice` to `'previous'` on trained font!
    fireEvent.focus(row2Font);
    fireEvent.change(row2Font, { target: { value: 'de three' } });
    fireEvent.blur(row2Font);
    expect(row2Font.value).toBe('De Three');
    expect(screen.getByTestId('ocr-training-line-input-ln_de3_1')).toBeInTheDocument();
    expect(
      (screen.getByTestId('ocr-training-target-start-from-2') as HTMLSelectElement).value,
    ).toBe('previous');

    // Remove `ln_de3_1` manually, then focus+blur AND focus+Enter on unchanged Row 2 -> MUST NOT
    // resurrect the user-removed line (T113)!
    fireEvent.click(screen.getByTestId('ocr-training-line-remove-ln_de3_1'));
    expect(screen.queryByTestId('ocr-training-line-input-ln_de3_1')).not.toBeInTheDocument();
    fireEvent.focus(row2Font);
    fireEvent.blur(row2Font);
    expect(screen.queryByTestId('ocr-training-line-input-ln_de3_1')).not.toBeInTheDocument();
    fireEvent.focus(row2Font);
    fireEvent.keyDown(row2Font, { key: 'Enter' });
    expect(screen.queryByTestId('ocr-training-line-input-ln_de3_1')).not.toBeInTheDocument();

    // Remove Row 2 (`De Three`, 3 -> 2), then Remove Row 1 (`Ru Three`, 2 -> 1) -> zero leaked
    // lines from any replaced/removed font, `En Three` stays strictly `['ln_en3_1']`, and no-op
    // Remove leaves `undo.canUndo === false` and `modified === false` (T113/T114)!
    fireEvent.click(screen.getByTestId('ocr-training-remove-target-2'));
    fireEvent.click(screen.getByTestId('ocr-training-remove-target-1'));
    const enAfterNoop = ctxF3.store
      .getState()
      .ocrState!.project.trainedFonts?.find((f) => f.id === 'pf_en_3');
    expect(enAfterNoop?.samples.map((s) => s.id)).toEqual(['ln_en3_1']);
    expect(ctxF3.undo.canUndo).toBe(false);
    expect(ctxF3.store.getState().ocrState!.modified).toBe(false);

    // Now add Row 1 again, recrop `ln_en3_1` in multi-target mode, and remove Row 1 -> recrop rect
    // MUST persist to `pf_en_3` (F3)!
    fireEvent.click(screen.getByTestId('ocr-training-add-lang-btn'));
    fireEvent.click(screen.getByTestId('ocr-training-line-crop-toggle-ln_en3_1'));
    fireEvent.change(screen.getByTestId('ocr-training-crop-x-ln_en3_1'), {
      target: { value: '15' },
    });
    fireEvent.click(screen.getByTestId('ocr-training-line-recrop-ln_en3_1'));
    await waitFor(() => expect(recropCalls).toBe(1));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-recrop-ln_en3_1')).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-remove-target-1'));
    const enAfterRecrop = ctxF3.store
      .getState()
      .ocrState!.project.trainedFonts?.find((f) => f.id === 'pf_en_3');
    expect(enAfterRecrop?.samples[0]?.rect.x).toBeCloseTo(0.15, 3);
    expect(enAfterRecrop?.samples[0]?.manualCrop).toBe(true);
    unmountF3();
  });

  it('reuses existing Russian Font 1 on Area #2 after Area #1 sets Auto default and clearly identifies only English Font 1 as new in the create confirmation dialog', async () => {
    const trainCalls: Array<{ fontId: string; startFrom?: string }> = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': (params: unknown) => {
        const p = params as { targets?: Array<{ areaId: string }> };
        const areaId = p.targets?.[0]?.areaId ?? '';
        if (areaId === 'a1') {
          return {
            lines: [
              {
                ...makeSampleLine('ln_a1_ru', 'Глава первая', 'pending'),
                areaId: 'a1',
                imageEntry: 'fonts/pf_a1/lines/ln_a1_ru.png',
              },
            ],
          };
        }
        return {
          lines: [
            {
              ...makeSampleLine('ln_a2_ru', 'ШЛЕЗВИГ-ГОЛЬШТЕЙН', 'pending'),
              areaId: 'a2',
              imageEntry: 'fonts/pf_a2/lines/ln_a2_ru.png',
            },
            {
              ...makeSampleLine('ln_a2_en', 'Т', 'pending'),
              areaId: 'a2',
              imageEntry: 'fonts/pf_a2/lines/ln_a2_en.png',
            },
          ],
        };
      },
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const liveFonts = ctx.store.getState().ocrState?.project.trainedFonts ?? [];
        const base = liveFonts.find((f) => f.id === p.fontId)?.baseLanguage ?? 'eng';
        const cnt = p.samples?.length ?? 1;
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: base,
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        const p = params as {
          fontId: string;
          startFrom?: string;
          samples?: OcrTrainingSampleLine[];
        };
        trainCalls.push({ fontId: p.fontId, startFrom: p.startFrom });
        return {
          fontId: p.fontId,
          candidateId: `cand_${trainCalls.length}`,
          baselineCer: 25.0,
          trainedCer: 2.0,
          stepsRun: 20,
          trainLines: p.samples?.length ?? 1,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: [],
        };
      },
      'ocrProject.applyTrainedFont': (params: unknown) => {
        const p = params as { fontId: string; candidateId: string; setAsDefault?: boolean };
        const cur = ctx.store.getState().ocrState!.project;
        const nextFonts = (cur.trainedFonts ?? []).map((f) =>
          f.id === p.fontId
            ? {
                ...f,
                hasModel: true,
                modelEntry: `fonts/${f.id}.traineddata`,
                iteration: f.iteration + 1,
              }
            : f,
        );
        const nextDefaultIds = p.setAsDefault
          ? [...new Set([...(cur.defaultTrainedFontIds ?? []), p.fontId])]
          : (cur.defaultTrainedFontIds ?? []);
        return {
          project: {
            ...cur,
            trainedFonts: nextFonts,
            defaultTrainedFontId: p.setAsDefault ? p.fontId : (cur.defaultTrainedFontId ?? ''),
            defaultTrainedFontIds: nextDefaultIds,
          },
          previousRevisionToken: '__none__',
          currentRevisionToken: `rev_${trainCalls.length}`,
        };
      },
    });

    // Dialog answers: Area #1 create Russian Font 1 -> 'yes'; Area #2 create English Font 1 -> 'yes'.
    const dialogs = fakeDialogs(['yes', 'yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          order: 1,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'Глава первая',
            source: 'ocr',
            detectedLang: 'ru',
            userEdited: false,
            stale: false,
            uncertainWords: [],
          },
        },
        {
          id: 'a2',
          type: 'text',
          rect: { x: 0.1, y: 0.5, w: 0.8, h: 0.3 },
          order: 2,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: {
            text: 'ШЛЕЗВИГ-ГОЛЬШТЕЙН\nТ',
            source: 'ocr',
            detectedLang: 'ru',
            userEdited: false,
            stale: false,
            uncertainWords: [],
          },
        },
      ]),
    ]);
    attachOcrSession(ctx.store, project, 'a1');

    // Step 1: Area #1 creates Russian Font 1 and sets it as Project Default for Auto areas.
    let closedA1 = false;
    const { unmount: unmountA1 } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => {
          closedA1 = true;
        }}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_a1_ru')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-line-confirm-ln_a1_ru'));
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(dialogs.shown).toHaveLength(1);
    expect(dialogs.shown[0]!.text).toContain('Russian Font 1');
    expect(dialogs.shown[0]!.text).toContain('Russian (rus)');
    fireEvent.click(screen.getByTestId('ocr-training-review-set-default'));
    fireEvent.click(screen.getByTestId('ocr-training-review-apply'));
    await waitFor(() => expect(closedA1).toBe(true));
    unmountA1();

    const ruFontId = ctx.store.getState().ocrState!.project.trainedFonts![0]!.id;

    // Step 2: Area #2 opens with Russian Font 1 auto-selected as EXISTING (no draft pill), user
    // fixes `Т` -> `I`, confirms both lines, adds English (`English Font 1` draft), and trains.
    const { unmount: unmountA2 } = render(
      <OcrFontTrainingDialog
        ctx={ctx}
        workspace={createOcrFontTrainingWorkspaceActions(ctx)}
        initialPageId="p1"
        initialAreaId="a2"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_a2_en')).toBeInTheDocument(),
    );
    expect((screen.getByTestId('ocr-training-font-input') as HTMLInputElement).value).toBe(
      'Russian Font 1',
    );
    expect(screen.queryByTestId('ocr-training-draft-badge')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ocr-training-line-confirm-ln_a2_ru'));
    await setRichTrainingLineText('ocr-training-line-input-ln_a2_en', 'I');
    fireEvent.click(screen.getByTestId('ocr-training-add-lang-btn'));
    expect((screen.getByTestId('ocr-training-font-input-1') as HTMLInputElement).value).toBe(
      'English Font 1',
    );
    expect(screen.getByTestId('ocr-training-draft-badge-1')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());

    // Confirmation dialog explicitly states Russian Font 1 is an EXISTING font to update and ONLY
    // English Font 1 (English (eng)) does not exist yet.
    expect(dialogs.shown).toHaveLength(2);
    const secondPrompt = dialogs.shown[1]!.text;
    expect(secondPrompt).toContain('Existing project font(s) to update: "Russian Font 1"');
    expect(secondPrompt).toContain(
      'New project font "English Font 1" (for English (eng)) does not exist yet',
    );

    const finalFonts = ctx.store.getState().ocrState!.project.trainedFonts ?? [];
    expect(finalFonts.map((f) => f.name)).toEqual(['Russian Font 1', 'English Font 1']);
    expect(trainCalls).toHaveLength(3);
    expect(trainCalls[1]).toEqual({ fontId: ruFontId, startFrom: 'previous' });
    expect(trainCalls[2]?.startFrom).toBe('base');
    unmountA2();

    // Step 3: Existing Russian Font 1 + 2 new draft fonts (English + Greek) exercises the
    // multi-draft + existing confirmation wording (`confirmCreateMultiFontsWithExistingText`).
    const multiDialogs = fakeDialogs(['yes']);
    const multiRpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocrProject.extractTrainingLines': {
        lines: [
          {
            ...makeSampleLine('ln_m_ru', 'Глава', 'pending'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_ru_only/lines/ln_m_ru.png',
          },
          {
            ...makeSampleLine('ln_m_en', 'Title', 'pending'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_ru_only/lines/ln_m_en.png',
          },
          {
            ...makeSampleLine('ln_m_el', 'Αλφα', 'pending'),
            areaId: 'a1',
            imageEntry: 'fonts/pf_ru_only/lines/ln_m_el.png',
          },
        ],
      },
      'ocrProject.validateTraining': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        const liveFonts = multiCtx.store.getState().ocrState?.project.trainedFonts ?? [];
        const base = liveFonts.find((f) => f.id === p.fontId)?.baseLanguage ?? 'eng';
        const cnt = p.samples?.length ?? 1;
        return {
          ok: true,
          baseStatus: 'trainable',
          baseLanguage: base,
          confirmedCount: cnt,
          usableConfirmedCount: cnt,
          skippedConfirmedCount: 0,
          trainCount: cnt,
          evalCount: 0,
          unsupportedChars: [],
          unsupportedLines: [],
        };
      },
      'ocrProject.trainFont': (params: unknown) => {
        const p = params as { fontId: string; samples?: OcrTrainingSampleLine[] };
        return {
          fontId: p.fontId,
          candidateId: `cand_multi_${p.fontId}`,
          baselineCer: 20.0,
          trainedCer: 2.0,
          stepsRun: 10,
          trainLines: p.samples?.length ?? 1,
          evalLines: 0,
          stoppedEarly: false,
          degraded: false,
          evalSamples: [],
        };
      },
    });
    const multiCtx = await makeContext({ rpc: multiRpc.client, dialogs: multiDialogs });
    actions.setSettings(multiCtx.store, defaultSettings());
    const baseReport = makeCatalogReport();
    applyOcrCatalogReport(multiCtx.store, {
      ...baseReport,
      packs: [
        ...baseReport.packs,
        {
          code: 'ell',
          fb2Lang: 'el',
          script: 'greek',
          layer: 'user',
          path: '/user/ocr/ell.traineddata',
          sizeBytes: 12 * 1024 * 1024,
          overridesBundled: false,
          bundled: false,
          modelPrecision: 'best',
          trainable: true,
        },
      ],
    });
    const multiProj = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.3 },
          order: 1,
          language: 'project:pf_ru_only+eng+ell',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    multiProj.trainedFonts = [
      {
        id: 'pf_ru_only',
        name: 'Russian Font 1',
        baseLanguage: 'rus',
        modelEntry: 'fonts/pf_ru_only.traineddata',
        hasModel: true,
        iteration: 1,
        baselineCer: 15,
        trainedCer: 3,
        samples: [],
        history: [],
      },
    ];
    attachOcrSession(multiCtx.store, multiProj, 'a1');
    const { unmount: unmountMulti } = render(
      <OcrFontTrainingDialog
        ctx={multiCtx}
        workspace={createOcrFontTrainingWorkspaceActions(multiCtx)}
        initialPageId="p1"
        initialAreaId="a1"
        mode="area"
        onClose={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-line-input-ln_m_el')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByTestId('ocr-training-confirm-all-btn'));
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() => expect(screen.getByTestId('ocr-font-training-review')).toBeInTheDocument());
    expect(multiDialogs.shown).toHaveLength(1);
    expect(multiDialogs.shown[0]!.text).toContain(
      'Existing project font(s) to update: "Russian Font 1" (Russian (rus)).',
    );
    expect(multiDialogs.shown[0]!.text).toContain('New project fonts do not exist yet:');
    expect(multiDialogs.shown[0]!.text).toContain('"English Font 1" (English (eng))');
    expect(multiDialogs.shown[0]!.text).toContain('Greek (ell)');
    unmountMulti();
  });
});
