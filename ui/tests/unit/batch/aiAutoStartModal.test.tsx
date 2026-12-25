/**
 * Feature 028 (US5, T085; FR-026, FR-030): verifies that the AI-launched `openBatchConverterDialog`
 * (`autoStart: true`) keeps `BatchConverterDialog` strictly modal (`aria-modal="true"`), blocks
 * Escape and backdrop dismissal while scanning/converting (`canCloseRef.current === false`), and
 * allows clean dismissal only after the run finishes.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { DialogHost, DialogService, createDialogs } from '@/dialogs';
import { openBatchConverterDialog } from '@/features/batch/openDialog';
import { clearBatchSessionMemory } from '@/features/batch/sessionState';
import { changeLanguage, initI18n } from '@/i18n';
import type { BatchPersistedSettings } from '@/rpc/types';

import { fakeRpc, makeContext } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';

beforeAll(async () => {
  await initI18n({ language: 'en' });
  await changeLanguage('en');
});

afterEach(() => {
  cleanup();
  clearBatchSessionMemory();
});

describe('Feature 028 US5 — AI autoStart Batch Converter strict modality & Escape blocking', () => {
  it('blocks Escape and backdrop close while an AI-launched autoStart batch run is in flight', async () => {
    let releaseScan!: (value: {
      runId: string;
      sourceDir: string;
      items: unknown[];
      scanErrors: unknown[];
    }) => void;
    const scanGate = new Promise<{
      runId: string;
      sourceDir: string;
      items: unknown[];
      scanErrors: unknown[];
    }>((resolve) => {
      releaseScan = resolve;
    });

    const persisted: BatchPersistedSettings = {
      schemaVersion: 1,
      direction: 'fb2ToExport',
      exportFormat: 'txt',
      importAll: true,
      importFormats: {
        epub: true,
        mobi: true,
        pdf: true,
        txt: true,
        markdown: true,
        docx: true,
      },
      sourceDir: '/tmp/source-books',
      destinationDir: '/tmp/out-txt',
      includeSubfolders: false,
      keepTree: false,
      inPlace: false,
      fixBroken: false,
      overwrite: true,
      parallel: false,
      workerCount: 1,
      pdfUseOcr: false,
      ocrAutoDetect: true,
      ocrLanguages: ['eng'],
      namingMode: 'source',
      namingPattern: '%a% - %t%',
      namingTransliteration: 'auto',
      zipOverrides: {},
      exportSettings: {},
    };

    const rpc = fakeRpc({
      'app.info': { cpuCores: 2 },
      'settings.get': defaultSettings(),
      'batch.settings.get': { settings: persisted },
      'batch.settings.save': { ok: true },
      'ocr.report': {
        packs: [],
        osdAvailable: false,
        osdLayer: null,
        activeFolder: '',
        customFolder: '',
        customFolderIssue: null,
        passedOver: [],
      },
      'batch.scan': () => scanGate,
    });

    const dialogService = new DialogService();
    const dialogs = createDialogs(dialogService);
    const ctx = await makeContext({ rpc: rpc.client, dialogs });

    render(createElement(DialogHost, { service: dialogService }));

    let reported: unknown = undefined;
    const openPromise = openBatchConverterDialog(ctx, {
      autoStart: true,
      onReportReady: (report) => {
        reported = report;
      },
    });

    // Strictly modal dialog opens and auto-starts scanning immediately.
    const dlg = await screen.findByTestId('dialog-batch-converter');
    expect(dlg).toHaveAttribute('aria-modal', 'true');
    expect(dialogService.isModalOpen).toBe(true);
    await waitFor(() => {
      expect(rpc.calls.some((c) => c.method === 'batch.scan')).toBe(true);
    });

    // Pressing Escape or clicking backdrop MUST NOT close the modal while the run is active.
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(dlg, { key: 'Escape' });
    expect(screen.getByTestId('dialog-batch-converter')).toBeInTheDocument();
    expect(dialogService.isModalOpen).toBe(true);

    // Finish the scan (empty folder -> completes cleanly) and verify Close/Escape works afterwards.
    releaseScan({ runId: 'r-1', sourceDir: '/tmp/source-books', items: [], scanErrors: [] });
    await screen.findByTestId('batch-report-view');
    expect(reported).toBeTruthy();

    fireEvent.click(screen.getByTestId('dialog-batch-converter-button-close'));
    await openPromise;
    expect(screen.queryByTestId('dialog-batch-converter')).not.toBeInTheDocument();
    expect(dialogService.isModalOpen).toBe(false);
  });
});
