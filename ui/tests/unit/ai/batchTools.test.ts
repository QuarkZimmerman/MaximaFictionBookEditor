// @vitest-environment node
/**
 * Feature 028 (US5, T047; FR-026..FR-031, Clarify Q2): unit and contract tests for all 5 Batch
 * Conversion MCP tools (`get_batch_config`, `update_batch_config`,
 * `request_batch_folder_selection`, `propose_batch_run`, `get_batch_report`) covering strict
 * path-injection refusal, leaf-only folder labels, zero raw OS paths, confirmation-card modal
 * launch, and bounded grouped report summaries (`<= 16 KB`).
 */

import type { AiBridgeRuntime } from '@/ai/assistant';
import {
  containsRawOsPath,
  MAX_TOOL_RESPONSE_BYTES,
  utf8ByteLength,
} from '@/ai/tools/payloadLimits';
import { createCommandRegistry, type CommandContext } from '@/app/commands';
import { createBatchAiBridge } from '@/features/batch/batchAiBridge';
import type { BatchReport } from '@/features/batch/engine/types';
import { clearBatchSessionMemory, saveLatestBatchReport } from '@/features/batch/sessionState';
import { createAppStore } from '@/model/store';
import { UndoCoordinator } from '@/model/undo';
import type { BatchPersistedSettings } from '@/rpc/types';

import { fakeRpc } from '../features/testUtils';
import { defaultSettings } from '../settings/fixtures';
import { harness } from './catalogueHarness';

function makePersisted(overrides: Partial<BatchPersistedSettings> = {}): BatchPersistedSettings {
  return {
    schemaVersion: 1,
    direction: 'fb2ToExport',
    exportFormat: 'epub',
    importAll: true,
    importFormats: {
      epub: true,
      mobi: true,
      pdf: true,
      txt: true,
      markdown: true,
      docx: true,
    },
    sourceDir: '/home/alice/secret/MyBooks',
    destinationDir: '/home/alice/secret/OutEpub',
    includeSubfolders: true,
    keepTree: true,
    inPlace: false,
    fixBroken: true,
    overwrite: false,
    parallel: true,
    workerCount: 2,
    pdfUseOcr: true,
    ocrAutoDetect: true,
    ocrLanguages: ['eng', 'rus'],
    namingMode: 'source',
    namingPattern: '%a% - %t%',
    namingTransliteration: 'auto',
    zipOverrides: {},
    exportSettings: {},
    ...overrides,
  };
}

describe('Feature 028 US5 — Batch Conversion MCP tools & privacy bridge', () => {
  beforeEach(() => {
    clearBatchSessionMemory();
  });

  function createRuntime(
    persistedInit: BatchPersistedSettings,
    opts: {
      folderPick?: string | null;
      proposalDecision?: 'approve' | 'decline';
      onModalOpen?: (options: {
        autoStart?: boolean;
        onReportReady?: (r: BatchReport | null) => void;
      }) => void;
    } = {},
  ) {
    let saved: BatchPersistedSettings = structuredClone(persistedInit);
    const store = createAppStore();
    const rpc = fakeRpc({
      'app.info': { cpuCores: 4 },
      'settings.get': defaultSettings(),
      'batch.settings.get': () => ({ settings: saved }),
      'batch.settings.save': (params: unknown) => {
        saved = structuredClone((params as { settings: BatchPersistedSettings }).settings);
        return { ok: true };
      },
      'ocr.report': {
        packs: [
          {
            code: 'eng',
            fb2Lang: 'en',
            script: 'Latin',
            layer: 'bundled',
            path: '/app/resources/ocr/eng.traineddata',
            sizeBytes: 1000,
            overridesBundled: false,
            bundled: true,
            modelPrecision: 'best',
            trainable: true,
          },
          {
            code: 'rus',
            fb2Lang: 'ru',
            script: 'Cyrillic',
            layer: 'bundled',
            path: '/app/resources/ocr/rus.traineddata',
            sizeBytes: 1000,
            overridesBundled: false,
            bundled: true,
            modelPrecision: 'best',
            trainable: true,
          },
        ],
        osdAvailable: true,
        osdLayer: 'bundled',
        activeFolder: '/app/resources/ocr',
        customFolder: '',
        customFolderIssue: null,
        passedOver: [],
      },
      'dialog.pickFolder': () => ({ path: opts.folderPick ?? undefined }),
    });
    const ctx = {
      store,
      rpc: rpc.client,
      commands: createCommandRegistry(),
      undo: new UndoCoordinator(),
      dialogs: {} as CommandContext['dialogs'],
      t: ((key: string) => key) as unknown as CommandContext['t'],
      version: '0.0.18-rc',
    } as unknown as CommandContext;

    const proposals: unknown[] = [];
    const runtime: AiBridgeRuntime = {
      ctx,
      requestId: 'r-batch',
      isCancelled: () => false,
      requestProposal: async (spec) => {
        proposals.push(spec);
        return opts.proposalDecision ?? 'approve';
      },
    };
    const bridge = createBatchAiBridge(runtime, {
      openModalBatchDialog: async (_ctx, options) => {
        opts.onModalOpen?.(options ?? {});
      },
    });
    return { bridge, proposals, getSaved: () => saved };
  }

  it('returns privacy-safe leaf folder labels and never transmits raw OS paths on get_batch_config / update_batch_config', async () => {
    const { bridge, getSaved } = createRuntime(makePersisted());
    const h = await harness({ mode: 'batch', batch: bridge });
    try {
      const cfg = await h.catalogue.call('get_batch_config', {});
      expect(cfg.isError).toBe(false);
      expect(cfg.result.sourceConfigured).toBe(true);
      expect(cfg.result.sourceFolderLabel).toBe('MyBooks');
      expect(cfg.result.destinationFolderLabel).toBe('OutEpub');
      expect(containsRawOsPath(cfg.result)).toBe(false);

      // Update options and valid custom naming pattern.
      const upd = await h.catalogue.call('update_batch_config', {
        direction: 'fb2ToExport',
        exportFormat: 'mobi',
        overwrite: true,
        namingMode: 'custom',
        namingPattern: '%a% - %t%',
        namingTransliteration: 'transliterate',
      });
      expect(upd.isError).toBe(false);
      expect(upd.result.saved).toBe(true);
      expect(getSaved().exportFormat).toBe('mobi');
      expect(getSaved().overwrite).toBe(true);
      expect(getSaved().namingMode).toBe('custom');
      expect(containsRawOsPath(upd.result)).toBe(false);

      // Forbidden filename characters and unsupported placeholders return explicit validationError.
      const badChars = await h.catalogue.call('update_batch_config', {
        namingMode: 'custom',
        namingPattern: '%a%/%t%',
      });
      expect(badChars.isError).toBe(false);
      expect(badChars.result.saved).toBe(false);
      expect(String(badChars.result.validationError)).toContain('forbidden');

      const badPlaceholder = await h.catalogue.call('update_batch_config', {
        namingMode: 'custom',
        namingPattern: '{author} - {title}',
      });
      expect(badPlaceholder.isError).toBe(false);
      expect(badPlaceholder.result.saved).toBe(false);
      expect(String(badPlaceholder.result.validationError)).toContain('{author}');

      // Missing OCR language pack is diagnosed even when another installed pack is present.
      const badOcr = await h.catalogue.call('update_batch_config', {
        direction: 'importToFb2',
        importFormats: { pdf: true },
        pdfUseOcr: true,
        ocrAutoDetect: false,
        ocrLanguages: ['eng', 'deu'],
      });
      expect(badOcr.isError).toBe(false);
      expect((badOcr.result.config as Record<string, unknown>).ocrPackIssues).toEqual([
        { code: 'deu', kind: 'missing' },
      ]);
      expect(String((badOcr.result.config as Record<string, unknown>).validationError)).toContain(
        'deu',
      );

      // Strict schema refuses AI-injected filesystem paths.
      const injected = await h.catalogue.call('update_batch_config', {
        sourceDir: '/etc/passwd',
      });
      expect(injected.isError).toBe(true);
      expect(injected.error?.code).toBe('invalidArguments');
    } finally {
      await h.catalogue.close();
    }
  });

  it('selects folders via native picker and returns only leaf folder label (never full path)', async () => {
    const { bridge, getSaved } = createRuntime(makePersisted({ sourceDir: '' }), {
      folderPick: 'C:\\Users\\Alice\\PrivateBooks\\SciFi',
    });
    const h = await harness({ mode: 'batch', batch: bridge });
    try {
      const res = await h.catalogue.call('request_batch_folder_selection', { target: 'source' });
      expect(res.isError).toBe(false);
      expect(res.result.selected).toBe(true);
      expect(res.result.configured).toBe(true);
      expect(res.result.folderLabel).toBe('SciFi');
      expect(getSaved().sourceDir).toBe('C:\\Users\\Alice\\PrivateBooks\\SciFi');
      expect(containsRawOsPath(res.result)).toBe(false);
    } finally {
      await h.catalogue.close();
    }
  });

  it('gates propose_batch_run behind an ActionProposalCard and launches strictly modal BatchConverterDialog on approval', async () => {
    let modalAutoStart = false;
    const sampleReport: BatchReport = {
      startedAtIso: '2026-12-25T10:00:00Z',
      finishedAtIso: '2026-12-25T10:00:05Z',
      durationMs: 5000,
      cancelled: false,
      config: makePersisted() as unknown as BatchReport['config'],
      counts: { total: 3, converted: 2, fixed: 0, skipped: 0, failed: 1, cancelled: 0 },
      fixed: [],
      skipped: [],
      failed: [
        {
          displayPath: 'sub/broken.fb2',
          sourcePath: '/home/alice/secret/MyBooks/sub/broken.fb2',
          reason:
            'Malformed XML at /private/var/secret/broken.fb2 and \\\\nas\\books\\a.fb2 and file:///C:/Users/Alice/a.fb2',
        },
      ],
      warnings: [],
    };
    const { bridge, proposals } = createRuntime(makePersisted({ overwrite: true }), {
      proposalDecision: 'approve',
      onModalOpen: (options) => {
        modalAutoStart = Boolean(options.autoStart);
        saveLatestBatchReport(sampleReport);
        options.onReportReady?.(sampleReport);
      },
    });
    const h = await harness({ mode: 'batch', batch: bridge });
    try {
      const runOut = await h.catalogue.call('propose_batch_run', {});
      expect(runOut.isError).toBe(false);
      expect(proposals).toHaveLength(1);
      expect(modalAutoStart).toBe(true);
      expect(runOut.result.approved).toBe(true);
      expect(containsRawOsPath(runOut.result)).toBe(false);

      // get_batch_report groups failures, scrubs raw OS paths (incl. UNC, file://, /private, C:/), and bounds payloads <= 16 KB.
      const reportOut = await h.catalogue.call('get_batch_report', { filter: 'failed' });
      expect(reportOut.isError).toBe(false);
      expect(containsRawOsPath(reportOut.result)).toBe(false);
      expect(utf8ByteLength(JSON.stringify(reportOut.result))).toBeLessThanOrEqual(
        MAX_TOOL_RESPONSE_BYTES,
      );
      expect(reportOut.result.totals).toMatchObject({
        total: 3,
        converted: 2,
        failed: 1,
        ocrPagesTotal: 0,
      });
      expect((reportOut.result.items as Array<Record<string, unknown>>)[0]).toMatchObject({
        displayPath: 'sub/broken.fb2',
        status: 'failed',
      });
    } finally {
      await h.catalogue.close();
    }
  });

  it('does not return a stale report when an approved batch dialog is cancelled before producing a report', async () => {
    const staleReport: BatchReport = {
      startedAtIso: '2026-12-25T09:00:00Z',
      finishedAtIso: '2026-12-25T09:00:02Z',
      durationMs: 2000,
      cancelled: false,
      config: makePersisted() as unknown as BatchReport['config'],
      counts: { total: 1, converted: 1, fixed: 0, skipped: 0, failed: 0, cancelled: 0 },
      fixed: [],
      skipped: [],
      failed: [],
      warnings: [],
    };
    saveLatestBatchReport(staleReport);
    const { bridge } = createRuntime(makePersisted(), {
      proposalDecision: 'approve',
      onModalOpen: () => {
        // Simulates closing/cancelling before onReportReady fires.
      },
    });
    const h = await harness({ mode: 'batch', batch: bridge });
    try {
      const runOut = await h.catalogue.call('propose_batch_run', {});
      expect(runOut.isError).toBe(false);
      expect(runOut.result.cancelled).toBe(true);
      expect((runOut.result.report as { hasReport: boolean }).hasReport).toBe(false);
    } finally {
      await h.catalogue.close();
    }
  });
});
