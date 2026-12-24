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
  computeTrainingHoldoutSplit,
  sanitizeTrainedPackCode,
  validateProjectFontName,
} from '@/features/ocr/workspace/ocrFontTrainingHelpers';
import {
  applyOcrCatalogReport,
  applyTrainedFontIteration,
  confirmDiscardOcrProject,
  createOcrFontTrainingWorkspaceActions,
  createOcrTrainedFontsWorkspaceActions,
  isFontTrainingActive,
  openFontTrainingCommand,
  openTrainedFontsCommand,
  setActiveFontTraining,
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
import { OcrPageView } from '@/views/ocr/OcrPageView';
import { OcrToolbar } from '@/views/ocr/OcrToolbar';
import { OcrTrainedFontsDialog } from '@/views/ocr/OcrTrainedFontsDialog';

import { fakeDialogs, fakeDocument, fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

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

    // Reorder training lines with Up / Down buttons (FR-003 / T057)
    expect(screen.getByTestId('ocr-training-line-up-ln_forked_1')).toBeDisabled();
    expect(screen.getByTestId('ocr-training-line-down-ln_ext_2')).toBeDisabled();
    await user.click(screen.getByTestId('ocr-training-line-up-ln_ext_1'));
    expect(
      ctx.store.getState().ocrState!.project.trainedFonts?.[1]?.samples.map((s) => s.id),
    ).toEqual(['ln_ext_1', 'ln_forked_1', 'ln_ext_2']);
    await user.click(screen.getByTestId('ocr-training-line-down-ln_ext_1'));
    expect(
      ctx.store.getState().ocrState!.project.trainedFonts?.[1]?.samples.map((s) => s.id),
    ).toEqual(['ln_forked_1', 'ln_ext_1', 'ln_ext_2']);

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

    // Auto (<Font Name>) badge on Auto area and custom font name badge on project:<fontId> area
    expect(screen.getByTestId('ocr-area-lang-a_auto')).toHaveTextContent('Auto (Vintage Body)');
    expect(screen.getByTestId('ocr-area-lang-a_auto')).toHaveAttribute('data-project-font', 'true');
    expect(screen.getByTestId('ocr-area-lang-a_custom')).toHaveTextContent('Vintage Italic');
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
    fireEvent.change(screen.getByTestId('ocr-training-line-input-ln_area_1'), {
      target: { value: 'Привет, мир!' },
    });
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
          makeSampleLine('ln_ru_latin', 'ЧАСТЬ I', 'pending'),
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
        unsupportedChars: ['I'],
        unsupportedLines: [{ id: 'ln_ru_latin', chars: ['I'] }],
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
      samples: [
        makeSampleLine('ln_ru_ok', 'ШЛЕЗВИГ-ГОЛЬШТЕЙН', 'pending'),
        makeSampleLine('ln_ru_latin', 'ЧАСТЬ I', 'confirmed'),
      ],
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

    await waitFor(() => expect(screen.getByTestId('ocr-training-start-btn')).toBeEnabled());
    fireEvent.click(screen.getByTestId('ocr-training-start-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-training-error')).toHaveTextContent(
        /every confirmed line contains characters missing from the "rus" base pack/i,
      ),
    );
    // Inline warning appears directly on the offending line and trainFont was never launched.
    expect(screen.getByTestId('ocr-training-line-unsupported-ln_ru_latin')).toHaveTextContent(/I/);
    expect(screen.queryByTestId('ocr-training-line-unsupported-ln_ru_ok')).not.toBeInTheDocument();
    expect(trainCalls).toHaveLength(0);
    expect(dialogs.shown).toHaveLength(0);

    // Once a usable line is also confirmed, Start Training asks with explicit skipped vs usable counts.
    allowUsableSample = true;
    fireEvent.click(screen.getByTestId('ocr-training-confirm-all-btn'));
    // Confirming clears stale validation warnings until validation runs again.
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
      samples: makeTenConfirmedLines(),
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
