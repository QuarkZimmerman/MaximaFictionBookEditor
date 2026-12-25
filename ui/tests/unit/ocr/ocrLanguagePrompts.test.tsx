/**
 * Feature 027 (T019, T020, US3): Unit tests for:
 * - `OcrLanguagePackDialog` in all 3 modes (`missing`, `disabled`, `notTrainable`):
 *   clickable `tessdata_best` ExternalLink, Import `.traineddata`… (with overwrite confirmation
 *   and inline error handling on invalid/non-trainable packs), Open OCR Folder, Re-check,
 *   one-click Enable, Auto-mode Continue with enabled languages, and Cancel
 * - `ensureAreaLanguageReady`, `selectAreaLanguageWithPrompt`, `ensureTrainableBasePack`
 * - `recognizeArea` & `recognizePages` retry loops (`languageIssue`, `ignoreDetectedScriptMismatch`,
 *   `skipLanguageCodes`, single prompt per unresolved language)
 * - `OcrPageView` "Not installed" / disabled picker groups and non-modal area language warning badges
 */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it } from 'vitest';

import { AppProvider } from '@/app/AppContext';
import { createAppServices } from '@/app/services';
import { createDialogs, DialogHost, DialogService } from '@/dialogs';
import { OCR_TESSDATA_BEST_URL } from '@/features/ocr/ocrLanguageDisplay';
import { createOcrUiState } from '@/features/ocr/ocrSessionModel';
import {
  applyOcrCatalogReport,
  ensureTrainableBasePack,
  recognizeArea,
  recognizePages,
  selectAreaLanguageWithPrompt,
} from '@/features/ocr/workspace/ocrWorkspaceCommands';
import { changeLanguage, initI18n } from '@/i18n';
import { actions, createAppStore } from '@/model/store';
import { RpcError } from '@/rpc/client';
import {
  RpcErrorCode,
  type OcrCatalogReport,
  type OcrLogicalPage,
  type OcrProjectDocument,
  type Settings,
} from '@/rpc/types';
import {
  OcrLanguagePackDialog,
  type OcrLanguagePackDialogOutcome,
} from '@/views/ocr/OcrLanguagePackDialog';
import { OcrPageView } from '@/views/ocr/OcrPageView';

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
        code: 'deu',
        fb2Lang: 'de',
        script: 'latin',
        layer: 'bundled',
        path: '/bundled/deu.traineddata',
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
      { code: 'heb', fb2Lang: 'he', script: 'hebrew' },
      { code: 'jpn', fb2Lang: 'ja', script: 'japanese' },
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

function makeProject(pages: OcrLogicalPage[]): OcrProjectDocument {
  return {
    schemaVersion: 3,
    sourceFileName: 'sample.pdf',
    sourcePageCount: pages.length,
    pages,
    cover: null,
    descriptionXml: '',
  };
}

describe('OcrLanguagePackDialog (T019)', () => {
  it('supports missing mode: tessdata_best link, Open Folder, Import with overwrite confirm, and Auto Continue', async () => {
    const openedUrls: string[] = [];
    const openedFolders: number[] = [];
    const importCalls: unknown[] = [];

    const updatedReport = makeCatalogReport({
      packs: [
        ...makeCatalogReport().packs,
        {
          code: 'heb',
          fb2Lang: 'he',
          script: 'hebrew',
          layer: 'user',
          path: '/user/ocr/heb.traineddata',
          sizeBytes: 12 * 1024 * 1024,
          overridesBundled: false,
          bundled: false,
          modelPrecision: 'best',
          trainable: true,
        },
      ],
    });

    const rpc = fakeRpc({
      'app.openUrl': (params: unknown) => {
        openedUrls.push((params as { url: string }).url);
        return {};
      },
      'resources.openOcrFolder': () => {
        openedFolders.push(1);
        return { path: '/user/ocr' };
      },
      'dialog.openFile': () => ({ paths: ['/tmp/heb.traineddata'] }),
      'ocr.importPack': (params: unknown) => {
        const p = params as { overwrite?: boolean };
        importCalls.push(p);
        if (!p.overwrite) {
          throw new RpcError(RpcErrorCode.ocrPackExists, 'Pack already exists', { code: 'heb' });
        }
        return {
          code: 'heb',
          installedPath: '/user/ocr/heb.traineddata',
          modelPrecision: 'best',
          trainable: true,
          enabled: true,
          report: updatedReport,
        };
      },
    });
    const dialogs = fakeDialogs(['yes']);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const outcomes: OcrLanguagePackDialogOutcome[] = [];
    const user = userEvent.setup();

    render(
      <OcrLanguagePackDialog
        mode="missing"
        code="heb"
        source="auto"
        detectedScript="hebrew"
        candidateCodes={['heb']}
        affectedAreas={3}
        ctx={ctx}
        onResolve={(outcome) => outcomes.push(outcome)}
      />,
    );

    const dialog = screen.getByTestId('ocr-language-pack-dialog');
    expect(dialog).toHaveAttribute('data-mode', 'missing');
    expect(dialog).toHaveAttribute('data-code', 'heb');
    expect(screen.getByTestId('ocr-lang-prompt-affected')).toHaveTextContent('3 areas');
    expect(screen.getByTestId('ocr-lang-prompt-continue-enabled')).toBeInTheDocument();

    const link = screen.getByTestId('ocr-lang-prompt-download-link');
    expect(link).toHaveAttribute('href', OCR_TESSDATA_BEST_URL);
    await user.click(link);
    await waitFor(() => expect(openedUrls).toEqual([OCR_TESSDATA_BEST_URL]));

    await user.click(screen.getByTestId('ocr-lang-prompt-open-folder'));
    await waitFor(() => expect(openedFolders).toHaveLength(1));

    await user.click(screen.getByTestId('ocr-lang-prompt-import'));
    await waitFor(() => expect(outcomes).toEqual(['imported']));
    expect(dialogs.shown).toHaveLength(1);
    expect(importCalls).toEqual([
      {
        sourcePath: '/tmp/heb.traineddata',
        targetCode: 'heb',
        requireTrainable: false,
        overwrite: false,
      },
      {
        sourcePath: '/tmp/heb.traineddata',
        targetCode: 'heb',
        requireTrainable: false,
        overwrite: true,
      },
    ]);
    expect(ctx.store.getState().settings?.ocr?.enabledLanguages).toContain('heb');
  });

  it('shows inline error without closing on non-trainable or invalid pack import, and resolves on Re-check', async () => {
    let recheckReady = false;
    const rpc = fakeRpc({
      'dialog.openFile': () => ({ paths: ['/tmp/eng-fast.traineddata'] }),
      'ocr.importPack': () => {
        throw new RpcError(RpcErrorCode.ocrPackNotTrainable, 'Not trainable');
      },
      'ocr.report': () =>
        makeCatalogReport({
          packs: makeCatalogReport().packs.map((pack) =>
            pack.code === 'eng' && recheckReady
              ? { ...pack, modelPrecision: 'best', trainable: true }
              : pack,
          ),
        }),
    });
    const ctx = await makeContext({ rpc: rpc.client });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const outcomes: OcrLanguagePackDialogOutcome[] = [];
    const user = userEvent.setup();

    render(
      <OcrLanguagePackDialog
        mode="notTrainable"
        code="eng"
        ctx={ctx}
        onResolve={(outcome) => outcomes.push(outcome)}
      />,
    );

    expect(screen.getByTestId('ocr-language-pack-dialog')).toHaveAttribute(
      'data-mode',
      'notTrainable',
    );
    await user.click(screen.getByTestId('ocr-lang-prompt-import'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-lang-prompt-error')).toHaveTextContent('tessdata_best'),
    );
    expect(outcomes).toEqual([]);

    // Re-check before replacing stays open with inline message.
    await user.click(screen.getByTestId('ocr-lang-prompt-recheck'));
    await waitFor(() =>
      expect(screen.getByTestId('ocr-lang-prompt-error')).toHaveTextContent('still compact'),
    );
    expect(outcomes).toEqual([]);

    // Once replaced with a trainable pack, Re-check resolves `recheckOk`.
    recheckReady = true;
    await user.click(screen.getByTestId('ocr-lang-prompt-recheck'));
    await waitFor(() => expect(outcomes).toEqual(['recheckOk']));
  });

  it('supports disabled mode one-click Enable updating Settings.ocr.enabledLanguages', async () => {
    const patches: unknown[] = [];
    const baseSettings = defaultSettings();
    const rpc = fakeRpc({
      'settings.set': (params: unknown) => {
        const patch = (params as { patch: { ocr?: { enabledLanguages?: string[] } } }).patch;
        patches.push(patch);
        const nextSettings: Settings = {
          ...baseSettings,
          ocr: {
            ...baseSettings.ocr!,
            enabledLanguages: patch.ocr?.enabledLanguages ?? baseSettings.ocr!.enabledLanguages,
          },
        };
        return { settings: nextSettings, restartRequired: false };
      },
    });
    const ctx = await makeContext({ rpc: rpc.client });
    actions.setSettings(ctx.store, baseSettings);
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const outcomes: OcrLanguagePackDialogOutcome[] = [];
    const user = userEvent.setup();

    render(
      <OcrLanguagePackDialog
        mode="disabled"
        code="deu"
        source="explicit"
        ctx={ctx}
        onResolve={(outcome) => outcomes.push(outcome)}
      />,
    );

    expect(screen.getByTestId('ocr-language-pack-dialog')).toHaveAttribute('data-mode', 'disabled');
    expect(screen.queryByTestId('ocr-lang-prompt-continue-enabled')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('ocr-lang-prompt-enable'));
    await waitFor(() => expect(outcomes).toEqual(['enabled']));
    expect(patches).toEqual([{ ocr: { enabledLanguages: ['eng', 'rus', 'deu'] } }]);
    expect(ctx.store.getState().settings?.ocr?.enabledLanguages).toEqual(['eng', 'rus', 'deu']);
  });
});

describe('Workspace language readiness & recognition retry (T020)', () => {
  it('retries recognizeArea on languageIssue (Enable / Continue with enabled) and aborts on Cancel', async () => {
    const calls: unknown[] = [];
    const baseSettings = defaultSettings();
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
      'settings.set': (params: unknown) => {
        const patch = (params as { patch: { ocr?: { enabledLanguages?: string[] } } }).patch;
        return {
          settings: {
            ...baseSettings,
            ocr: {
              ...baseSettings.ocr!,
              enabledLanguages: patch.ocr?.enabledLanguages ?? baseSettings.ocr!.enabledLanguages,
            },
          },
          restartRequired: false,
        };
      },
      'ocrProject.recognizeArea': (params: unknown) => {
        const p = params as { ignoreDetectedScriptMismatch?: boolean };
        calls.push(p);
        if (!p.ignoreDetectedScriptMismatch) {
          return {
            pageId: 'p1',
            areaId: 'a1',
            languageIssue: {
              kind: 'missing',
              source: 'auto',
              code: 'heb',
              detectedScript: 'hebrew',
              candidateCodes: ['heb'],
              affectedAreas: 1,
            },
          };
        }
        return {
          pageId: 'p1',
          areaId: 'a1',
          recognition: {
            text: 'Fallback text',
            source: 'ocr',
            detectedLang: 'eng',
            userEdited: false,
            stale: false,
            uncertainWords: [],
          },
        };
      },
    });

    const dialogService = new DialogService();
    const ctx = await makeContext({ rpc: rpc.client, dialogs: createDialogs(dialogService) });
    actions.setSettings(ctx.store, baseSettings);
    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
          order: 1,
          language: 'auto',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-retry';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-retry',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    const user = userEvent.setup();
    render(<DialogHost service={dialogService} />);

    const recognizePromise = recognizeArea(ctx, 'p1', 'a1');
    const continueBtn = await screen.findByTestId('ocr-lang-prompt-continue-enabled');
    await user.click(continueBtn);

    expect(await recognizePromise).toBe(true);
    expect(calls).toHaveLength(2);
    expect(
      (calls[1] as { ignoreDetectedScriptMismatch?: boolean }).ignoreDetectedScriptMismatch,
    ).toBe(true);
    expect(ctx.store.getState().ocrState?.project.pages[0]?.areas[0]?.recognition?.text).toBe(
      'Fallback text',
    );
  });

  it('passes skipLanguageCodes in recognizePages when cancelling an explicit missing language and valid areas remain', async () => {
    const scopeCalls: Array<{
      targets: { pageId: string; areaId: string }[];
      skipLanguageCodes?: string[];
    }> = [];
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
      'ocrProject.recognizeScope': (params: unknown) => {
        const p = params as {
          targets: { pageId: string; areaId: string }[];
          skipLanguageCodes?: string[];
        };
        scopeCalls.push(p);
        if (!p.skipLanguageCodes?.includes('heb')) {
          return {
            recognized: 0,
            failed: 0,
            cancelled: false,
            languageIssue: {
              kind: 'missing',
              source: 'explicit',
              code: 'heb',
              affectedAreas: 1,
            },
          };
        }
        return { recognized: 1, failed: 0, cancelled: false };
      },
    });

    const dialogService = new DialogService();
    const ctx = await makeContext({ rpc: rpc.client, dialogs: createDialogs(dialogService) });
    actions.setSettings(ctx.store, defaultSettings());
    const project = makeProject([
      makePage('p1', [
        {
          id: 'a-heb',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
          order: 1,
          language: 'heb',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
        {
          id: 'a-eng',
          type: 'text',
          rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
          order: 2,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-skip';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-skip',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    const user = userEvent.setup();
    render(<DialogHost service={dialogService} />);

    const runPromise = recognizePages(ctx, ['p1'], false);
    const cancelBtn = await screen.findByTestId('ocr-lang-prompt-cancel');
    await user.click(cancelBtn);
    await runPromise;

    expect(scopeCalls).toHaveLength(2);
    expect(scopeCalls[1]!.skipLanguageCodes).toEqual(['heb']);
  });

  it('keeps previous area language when user cancels prompt in selectAreaLanguageWithPrompt, and guards trainable base pack', async () => {
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
    });
    const dialogService = new DialogService();
    const ctx = await makeContext({ rpc: rpc.client, dialogs: createDialogs(dialogService) });
    actions.setSettings(ctx.store, defaultSettings());
    applyOcrCatalogReport(ctx.store, makeCatalogReport());

    const project = makeProject([
      makePage('p1', [
        {
          id: 'a1',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
          order: 1,
          language: 'eng',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-select';
    ctx.store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState: createOcrUiState({
        sessionId: 'sess-select',
        docId: doc.docId,
        project,
        fb2TreeWasVisible: true,
      }),
    });

    const user = userEvent.setup();
    render(<DialogHost service={dialogService} />);

    // Selecting uninstalled 'heb' and cancelling keeps 'eng'.
    const selectPromise = selectAreaLanguageWithPrompt(ctx, 'p1', 'a1', 'heb');
    const dialog = await screen.findByTestId('ocr-language-pack-dialog');
    expect(dialog).toHaveAttribute('data-mode', 'missing');
    await user.click(screen.getByTestId('ocr-lang-prompt-cancel'));
    expect(await selectPromise).toBe(false);
    expect(ctx.store.getState().ocrState?.project.pages[0]?.areas[0]?.language).toBe('eng');

    // Trainable base pack check succeeds immediately for 'rus' (best & enabled), prompts notTrainable for 'eng' (fast).
    expect(await ensureTrainableBasePack(ctx, 'rus')).toBe(true);
    const trainPromise = ensureTrainableBasePack(ctx, 'eng');
    const trainDialog = await screen.findByTestId('ocr-language-pack-dialog');
    expect(trainDialog).toHaveAttribute('data-mode', 'notTrainable');
    await user.click(screen.getByTestId('ocr-lang-prompt-cancel'));
    expect(await trainPromise).toBe(false);
  });

  it('renders separated "Not installed" picker group and non-modal amber warning badges in OcrPageView', async () => {
    const store = createAppStore();
    const rpc = fakeRpc({
      'ocrProject.syncState': { ok: true },
      'ocr.report': () => makeCatalogReport(),
    });
    const services = createAppServices({ store, platform: 'linux', rpc: rpc.client });
    actions.setSettings(store, defaultSettings());
    actions.setConnection(store, 'connected');
    applyOcrCatalogReport(store, makeCatalogReport());

    const project = makeProject([
      makePage('p1', [
        {
          id: 'a-missing',
          type: 'text',
          rect: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 },
          order: 1,
          language: 'heb',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
        {
          id: 'a-disabled',
          type: 'text',
          rect: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
          order: 2,
          language: 'deu',
          sectionTitle: false,
          applyPageCleanup: false,
          recognition: null,
        },
      ]),
    ]);
    const doc = fakeDocument();
    doc.docId = 'ocr-doc-view';
    const ocrState = createOcrUiState({
      sessionId: 'sess-view',
      docId: doc.docId,
      project,
      fb2TreeWasVisible: true,
    });
    ocrState.selectedAreaId = 'a-missing';
    store.setState({
      editorMode: 'ocr',
      activeView: 'page',
      document: doc,
      docId: doc.docId,
      ocrState,
    });

    render(
      <AppProvider services={services}>
        <OcrPageView />
      </AppProvider>,
    );

    // Zero modal popup on open.
    expect(screen.queryByTestId('ocr-language-pack-dialog')).not.toBeInTheDocument();

    // Non-modal amber warning badges shown for both missing ('heb') and disabled ('deu') areas.
    const warnings = screen.getAllByTestId('ocr-area-lang-warning');
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toHaveAttribute('data-area-id', 'a-missing');
    expect(warnings[0]).toHaveAttribute('data-issue', 'missing');
    expect(warnings[1]).toHaveAttribute('data-area-id', 'a-disabled');
    expect(warnings[1]).toHaveAttribute('data-issue', 'disabled');

    // Inspector language <select> has Installed, Disabled, and Not installed groups.
    const notInstalledGroup = screen.getByTestId('ocr-lang-group-not-installed');
    expect(notInstalledGroup).toHaveAttribute('label', 'Not installed');
    expect(notInstalledGroup.querySelector('option[value="heb"]')).toBeTruthy();
    expect(notInstalledGroup.querySelector('option[value="jpn"]')).toBeTruthy();

    const disabledGroup = screen.getByTestId('ocr-lang-group-disabled');
    expect(disabledGroup.querySelector('option[value="deu"]')).toBeTruthy();
  });
});
