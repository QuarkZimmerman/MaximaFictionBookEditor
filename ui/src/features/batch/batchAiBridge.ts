/**
 * Feature 028 (US5, T050; FR-026..FR-031, Clarify Q2): privacy-safe AI bridge for Batch
 * Conversion. Lives inside the lazy `batch-converter` chunk and is imported dynamically by
 * `ui/src/ai/assistant.ts` only during Batch context requests.
 *
 * Security & privacy guarantees:
 * - Never returns raw OS paths (`sourceDir`, `destinationDir`, `sourcePath`, `targetPath`) to the
 *   AI model — only sanitized leaf folder names (`sanitizeFolderLabel`) and relative display paths
 *   (`sanitizeRelativeDisplayPath`).
 * - Never allows AI to inject filesystem paths; folder selection always goes through native
 *   `dialog.openFolder`.
 * - Approving `propose_batch_run` launches the strictly modal, non-interactive
 *   `BatchConverterDialog` (`openBatchConverterDialog(..., { autoStart: true })`).
 */

import type { AiBridgeRuntime } from '@/ai/assistant';
import type { BatchCatalogueDeps, BatchConfigPatchArgs } from '@/ai/tools/batch';
import type { CommandContext } from '@/app/commands';
import { actions } from '@/model/store';
import type {
  BatchPersistedExportSettings,
  BatchPersistedSettings,
  OcrCatalogReport,
  Settings,
} from '@/rpc/types';

import { hasForbiddenPatternChars } from './engine/batchFilenameTemplate';
import {
  applyBatchExportSettingsPatch,
  canRunParallel,
  cloneExportSettingsOverrides,
  computeMaxWorkers,
  createInitialBatchConfig,
  extractExportSettingsFromGlobal,
  isBatchPdfOcrLanguagesEnabled,
  reduceBatchConfig,
  selectedImportFormats,
  validateBatchConfig,
  zipOverrideKey,
} from './engine/configState';
import type {
  BatchExportSettingsOverrides,
  BatchJobConfig,
  BatchReport,
  BatchReportEntry,
  BatchSessionMemory,
} from './engine/types';
import { openBatchConverterDialog } from './openDialog';
import {
  getBatchSessionMemory,
  getLatestBatchReport,
  isBatchRunActive,
  saveBatchSessionMemory,
} from './sessionState';

/** Returns only the leaf folder name (or null if unconfigured) so raw OS paths never leave the batch chunk. */
function sanitizeFolderLabel(rawPath: string | null | undefined): string | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return null;
  if (/^[A-Za-z]:$/.test(trimmed)) return 'root';
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  const leaf = parts[parts.length - 1];
  if (!leaf || /^[A-Za-z]:$/.test(leaf)) return 'root';
  return leaf;
}

/** Strips absolute OS prefixes to a safe relative/leaf display path. */
function sanitizeRelativeDisplayPath(rawPath: string): string {
  const withoutScheme = rawPath.trim().replace(/^file:\/\/\/+/i, '/');
  const normalized = withoutScheme.replace(/\\/g, '/');
  if (!normalized) return '';
  if (
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.startsWith('//') ||
    normalized.startsWith('/')
  ) {
    const parts = normalized.split('/').filter(Boolean);
    return parts[parts.length - 1] ?? '';
  }
  return normalized.replace(/^(?:\.\.\/)+/, '').replace(/^\.\//, '');
}

/** Removes accidental OS drive, UNC, file://, and home/root paths from free-form error strings. */
function scrubReasonPaths(reason: string): string {
  const scrubbed = reason
    .replace(/\bfile:\/\/\/[^\s"'`<>|]+/gi, (match) => sanitizeRelativeDisplayPath(match))
    .replace(/\\\\[^\\\s"'<>|]+\\[^\s"'<>|]+/g, (match) => sanitizeRelativeDisplayPath(match))
    .replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, (match) => sanitizeRelativeDisplayPath(match))
    .replace(
      /\/(?:Users|home|root|var|tmp|mnt|Volumes|opt|etc|private|Applications|Library)\/[^\s"'<>|]+/g,
      (match) => sanitizeRelativeDisplayPath(match),
    );
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 237)}...` : scrubbed;
}

const VALID_NAMING_PLACEHOLDER_RE = /^%(?:sn|st|t|a|s|l)%$/i;

function diagnoseNamingPattern(pattern: string): string | null {
  if (hasForbiddenPatternChars(pattern)) {
    return 'Custom filename pattern contains forbidden OS characters (\\ / : * ? " < > |).';
  }
  const unknownPercent = [...pattern.matchAll(/%[^%\s]+%/g)]
    .map((m) => m[0])
    .filter((tok) => !VALID_NAMING_PLACEHOLDER_RE.test(tok));
  const braceTokens = [...pattern.matchAll(/\{[A-Za-z0-9_-]+\}/g)].map((m) => m[0]);
  const bad = [...new Set([...unknownPercent, ...braceTokens])];
  if (bad.length > 0) {
    return `Unsupported filename placeholder(s): ${bad.join(', ')}. Supported placeholders: %t%, %a%, %s%, %sn%, %l%, %st%.`;
  }
  return null;
}

function diagnoseBatchOcrPacks(state: LoadedBatchState): {
  issues: { code: string; kind: 'missing' | 'disabled' }[];
  error: string | null;
} {
  const cfg = state.config;
  const pdfOcrActive = cfg.direction === 'importToFb2' && cfg.importFormats.pdf && cfg.pdfUseOcr;
  if (!pdfOcrActive || !state.ocrReport) return { issues: [], error: null };

  const installedSet = new Set(state.ocrReport.packs.map((p) => p.code));
  const enabledList = state.settings?.ocr?.enabledLanguages ?? [];
  const enabledSet = new Set(enabledList);
  const issues: { code: string; kind: 'missing' | 'disabled' }[] = [];

  if (isBatchPdfOcrLanguagesEnabled(cfg)) {
    for (const code of cfg.ocrLanguages) {
      if (!installedSet.has(code)) {
        issues.push({ code, kind: 'missing' });
      } else if (enabledSet.size > 0 && !enabledSet.has(code)) {
        issues.push({ code, kind: 'disabled' });
      }
    }
  } else if (cfg.ocrAutoDetect) {
    const anyUsable = state.ocrReport.packs.some(
      (p) => enabledSet.size === 0 || enabledSet.has(p.code),
    );
    if (!anyUsable) {
      return {
        issues: [],
        error:
          'No enabled OCR language packs are available for PDF OCR. Install or enable a pack in Settings -> OCR.',
      };
    }
  }

  if (issues.length === 0) return { issues: [], error: null };
  const missing = issues.filter((i) => i.kind === 'missing').map((i) => i.code);
  const disabled = issues.filter((i) => i.kind === 'disabled').map((i) => i.code);
  const parts: string[] = [];
  if (missing.length > 0) parts.push(`Missing OCR language pack(s): ${missing.join(', ')}`);
  if (disabled.length > 0) parts.push(`Disabled OCR language pack(s): ${disabled.join(', ')}`);
  return {
    issues,
    error: `${parts.join('; ')}. Install or enable them in Settings -> OCR.`,
  };
}

interface LoadedBatchState {
  cpuCores: number;
  settings: Settings | null;
  ocrReport: OcrCatalogReport | null;
  config: BatchJobConfig;
  zipOverrides: Partial<Record<string, boolean>>;
  exportSettings: BatchPersistedExportSettings;
  extraFields: Record<string, unknown>;
}

const KNOWN_PERSISTED_KEYS = new Set([
  'schemaVersion',
  'direction',
  'exportFormat',
  'importAll',
  'importFormats',
  'sourceDir',
  'destinationDir',
  'includeSubfolders',
  'keepTree',
  'inPlace',
  'fixBroken',
  'overwrite',
  'parallel',
  'workerCount',
  'pdfUseOcr',
  'ocrAutoDetect',
  'ocrLanguages',
  'namingMode',
  'namingPattern',
  'namingTransliteration',
  'zipOverrides',
  'exportSettings',
]);

async function loadBatchState(ctx: CommandContext): Promise<LoadedBatchState> {
  const { rpc, store } = ctx;
  const [info, loadedSettings, batchPersisted, ocrReport] = await Promise.all([
    rpc ? rpc.call('app.info').catch(() => null) : Promise.resolve(null),
    store.getState().settings
      ? Promise.resolve(store.getState().settings)
      : rpc
        ? rpc
            .call('settings.get')
            .then((s) => {
              actions.setSettings(store, s);
              return s;
            })
            .catch(() => null)
        : Promise.resolve(null),
    rpc ? rpc.call('batch.settings.get', {}).catch(() => null) : Promise.resolve(null),
    rpc ? rpc.call('ocr.report').catch(() => null) : Promise.resolve(null),
  ]);

  const cpuCores = info?.cpuCores ?? 1;
  const persisted = batchPersisted?.settings ?? null;
  const mem = getBatchSessionMemory();

  const extraFields: Record<string, unknown> = {};
  if (persisted) {
    for (const [k, v] of Object.entries(persisted as unknown as Record<string, unknown>)) {
      if (!KNOWN_PERSISTED_KEYS.has(k)) extraFields[k] = v;
    }
  }

  const effectiveMemory: BatchSessionMemory | null = persisted
    ? {
        direction: persisted.direction,
        exportFormat: persisted.exportFormat,
        importAll: persisted.importAll,
        importFormats: { ...persisted.importFormats },
        sourceDir: persisted.sourceDir,
        destinationDir: persisted.destinationDir,
        includeSubfolders: persisted.includeSubfolders,
        keepTree: persisted.keepTree,
        inPlace: persisted.inPlace,
        fixBroken: persisted.fixBroken,
        overwrite: persisted.overwrite,
        ...(persisted.parallel !== undefined ? { parallel: persisted.parallel } : {}),
        ...(persisted.workerCount !== undefined ? { workerCount: persisted.workerCount } : {}),
        ...(persisted.pdfUseOcr !== undefined ? { pdfUseOcr: persisted.pdfUseOcr } : {}),
        ...(persisted.ocrAutoDetect !== undefined
          ? { ocrAutoDetect: persisted.ocrAutoDetect }
          : {}),
        ...(persisted.ocrLanguages !== undefined
          ? { ocrLanguages: [...persisted.ocrLanguages] }
          : {}),
        ...(persisted.namingMode !== undefined ? { namingMode: persisted.namingMode } : {}),
        ...(persisted.namingPattern !== undefined
          ? { namingPattern: persisted.namingPattern }
          : {}),
        ...(persisted.namingTransliteration !== undefined
          ? { namingTransliteration: persisted.namingTransliteration }
          : {}),
        zipOverrides: { ...persisted.zipOverrides },
      }
    : mem;

  const config = createInitialBatchConfig(cpuCores, loadedSettings, effectiveMemory);
  const zipOverrides: Partial<Record<string, boolean>> = {
    ...(effectiveMemory?.zipOverrides ?? {}),
  };
  const globalDefaults = extractExportSettingsFromGlobal(loadedSettings);
  const rawOverrides = persisted?.exportSettings ?? mem?.exportSettingsOverrides;
  const exportSettings = rawOverrides
    ? applyBatchExportSettingsPatch(globalDefaults, rawOverrides)
    : globalDefaults;

  return {
    cpuCores,
    settings: loadedSettings,
    ocrReport,
    config,
    zipOverrides,
    exportSettings,
    extraFields,
  };
}

async function persistBatchState(ctx: CommandContext, state: LoadedBatchState): Promise<void> {
  saveBatchSessionMemory(state.config, state.zipOverrides, state.exportSettings);
  if (!ctx.rpc) return;
  const zipOverrides: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(state.zipOverrides)) {
    if (typeof v === 'boolean') zipOverrides[k] = v;
  }
  const payload: BatchPersistedSettings = {
    ...state.extraFields,
    schemaVersion: 1,
    direction: state.config.direction,
    exportFormat: state.config.exportFormat,
    importAll: state.config.importAll,
    importFormats: { ...state.config.importFormats },
    sourceDir: state.config.sourceDir,
    destinationDir: state.config.destinationDir,
    includeSubfolders: state.config.includeSubfolders,
    keepTree: state.config.keepTree,
    inPlace: state.config.inPlace,
    fixBroken: state.config.fixBroken,
    overwrite: state.config.overwrite,
    pdfUseOcr: state.config.pdfUseOcr,
    ocrAutoDetect: state.config.ocrAutoDetect,
    ocrLanguages: [...state.config.ocrLanguages],
    namingMode: state.config.namingMode,
    namingPattern: state.config.namingPattern,
    namingTransliteration: state.config.namingTransliteration,
    zipOverrides,
    exportSettings: cloneExportSettingsOverrides(
      state.exportSettings,
    ) as BatchPersistedExportSettings,
  };
  if (canRunParallel(state.cpuCores)) {
    payload.parallel = state.config.parallel;
    payload.workerCount = state.config.workerCount;
  }
  await ctx.rpc.call('batch.settings.save', { settings: payload }).catch(() => {});
}

function buildConfigView(ctx: CommandContext, state: LoadedBatchState): Record<string, unknown> {
  const installedOcrCodes = state.ocrReport ? state.ocrReport.packs.map((pack) => pack.code) : null;
  const enabledOcrSet = new Set(state.settings?.ocr?.enabledLanguages ?? []);
  const errorKey = validateBatchConfig(state.config, installedOcrCodes);
  const patternDiag =
    state.config.namingMode === 'custom' ? diagnoseNamingPattern(state.config.namingPattern) : null;
  const ocrDiag = diagnoseBatchOcrPacks(state);
  const validationError =
    (errorKey ? ctx.t(errorKey) : null) ?? patternDiag ?? ocrDiag.error ?? null;
  const availableOcrPacks = (state.ocrReport?.packs ?? []).map((pack) => ({
    code: pack.code,
    enabled: enabledOcrSet.size === 0 || enabledOcrSet.has(pack.code),
    fb2Lang: pack.fb2Lang,
    script: pack.script,
    bundled: pack.bundled,
    modelPrecision: pack.modelPrecision ?? 'unknown',
    trainable: Boolean(pack.trainable),
  }));

  return {
    direction: state.config.direction,
    exportFormat: state.config.exportFormat,
    importAll: state.config.importAll,
    importFormats: { ...state.config.importFormats },
    sourceConfigured: state.config.sourceDir.trim().length > 0,
    sourceFolderLabel: sanitizeFolderLabel(state.config.sourceDir),
    destinationConfigured: state.config.destinationDir.trim().length > 0,
    destinationFolderLabel: sanitizeFolderLabel(state.config.destinationDir),
    includeSubfolders: state.config.includeSubfolders,
    inPlace: state.config.inPlace,
    keepTree: state.config.keepTree,
    overwrite: state.config.overwrite,
    zipOutput: state.config.zipOutput,
    fixBroken: state.config.fixBroken,
    parallel: state.config.parallel,
    workerCount: state.config.workerCount,
    maxWorkers: computeMaxWorkers(state.cpuCores),
    pdfUseOcr: state.config.pdfUseOcr,
    ocrAutoDetect: state.config.ocrAutoDetect,
    ocrLanguages: [...state.config.ocrLanguages],
    namingMode: state.config.namingMode,
    namingPattern: state.config.namingPattern,
    namingTransliteration: state.config.namingTransliteration,
    exportSettingsOverrides: cloneExportSettingsOverrides(state.exportSettings),
    availableOcrPacks,
    ...(ocrDiag.issues.length > 0 ? { ocrPackIssues: ocrDiag.issues } : {}),
    validationError,
    isRunning: isBatchRunActive(),
  };
}

function groupByReason(entries: readonly BatchReportEntry[]) {
  const map = new Map<string, { reason: string; count: number; sampleItems: string[] }>();
  for (const entry of entries) {
    const cleanReason = scrubReasonPaths(entry.reason || 'Unknown error');
    const cleanItem = sanitizeRelativeDisplayPath(entry.displayPath || entry.sourcePath);
    const existing = map.get(cleanReason);
    if (existing) {
      existing.count += 1;
      if (existing.sampleItems.length < 5 && cleanItem) existing.sampleItems.push(cleanItem);
    } else {
      map.set(cleanReason, {
        reason: cleanReason,
        count: 1,
        sampleItems: cleanItem ? [cleanItem] : [],
      });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count);
}

export function buildBatchReportSummary(
  report: BatchReport | null,
  filter: 'summary' | 'failed' | 'skipped' | 'fixed' | 'ocr',
  offset: number,
  limit: number,
): Record<string, unknown> {
  if (!report) {
    return {
      hasReport: false,
      message: 'No Batch Conversion run has finished in this session yet.',
    };
  }

  let pool: {
    displayPath: string;
    status: string;
    reason?: string;
    ocrPages?: number;
    languages?: string[];
  }[] = [];
  if (filter === 'failed') {
    pool = report.failed.map((e) => ({
      displayPath: sanitizeRelativeDisplayPath(e.displayPath || e.sourcePath),
      status: 'failed',
      reason: scrubReasonPaths(e.reason),
    }));
  } else if (filter === 'skipped') {
    pool = report.skipped.map((e) => ({
      displayPath: sanitizeRelativeDisplayPath(e.displayPath || e.sourcePath),
      status: 'skipped',
      reason: scrubReasonPaths(e.reason),
    }));
  } else if (filter === 'fixed') {
    pool = report.fixed.map((e) => ({
      displayPath: sanitizeRelativeDisplayPath(e.displayPath || e.sourcePath),
      status: 'fixed',
      reason: scrubReasonPaths(e.reason),
    }));
  } else if (filter === 'ocr') {
    pool = (report.ocr ?? []).map((e) => ({
      displayPath: sanitizeRelativeDisplayPath(e.displayPath || e.sourcePath),
      status: 'ocr',
      reason: scrubReasonPaths(e.reason),
      ocrPages: e.ocrPages,
      languages: [...e.languages],
    }));
  }

  const ocrPagesTotal = (report.ocr ?? []).reduce((sum, entry) => sum + (entry.ocrPages ?? 0), 0);
  const slice = pool.slice(offset, offset + limit);
  return {
    hasReport: true,
    direction: report.config.direction,
    finishedAtIso: report.finishedAtIso,
    cancelled: report.cancelled,
    elapsedMs: report.durationMs,
    totals: {
      total: report.counts.total,
      converted: report.counts.converted,
      fixed: report.counts.fixed,
      ocr: report.counts.ocr ?? 0,
      ocrPagesTotal,
      skipped: report.counts.skipped,
      failed: report.counts.failed,
      cancelled: report.counts.cancelled,
    },
    groupedFailures: groupByReason(report.failed).slice(0, 15),
    groupedSkips: groupByReason(report.skipped).slice(0, 15),
    items: slice,
    pagination: {
      offset,
      limit,
      total: pool.length,
      hasMore: offset + slice.length < pool.length,
    },
  };
}

export interface BatchAiBridgeHooks {
  openModalBatchDialog?: typeof openBatchConverterDialog;
}

export function createBatchAiBridge(
  runtime: AiBridgeRuntime,
  hooks: BatchAiBridgeHooks = {},
): BatchCatalogueDeps {
  const { ctx } = runtime;
  const openModal = hooks.openModalBatchDialog ?? openBatchConverterDialog;

  return {
    async getConfig() {
      const state = await loadBatchState(ctx);
      return buildConfigView(ctx, state);
    },

    async updateConfig(patch: BatchConfigPatchArgs) {
      const state = await loadBatchState(ctx);
      let cfg = state.config;
      const zipOverrides = { ...state.zipOverrides };
      const dispatch = (action: Parameters<typeof reduceBatchConfig>[1]) => {
        cfg = reduceBatchConfig(cfg, action, state.cpuCores, state.settings, zipOverrides);
      };

      // Reject forbidden filename characters or unsupported placeholders explicitly instead of
      // letting `reduceBatchConfig` silently strip characters (`FR-028`, `T069`).
      if (patch.namingPattern !== undefined) {
        const patternDiag = diagnoseNamingPattern(patch.namingPattern);
        if (patternDiag) {
          return {
            saved: false,
            validationError: patternDiag,
            config: buildConfigView(ctx, state),
          };
        }
      }

      if (patch.direction !== undefined)
        dispatch({ type: 'setDirection', direction: patch.direction });
      if (patch.exportFormat !== undefined) {
        dispatch({ type: 'setExportFormat', format: patch.exportFormat });
      }
      if (patch.importAll !== undefined)
        dispatch({ type: 'setImportAll', checked: patch.importAll });
      if (patch.importFormats !== undefined) {
        for (const [fmt, checked] of Object.entries(patch.importFormats)) {
          if (typeof checked === 'boolean') {
            dispatch({
              type: 'setImportFormat',
              format: fmt as keyof BatchJobConfig['importFormats'],
              checked,
            });
          }
        }
      }
      if (patch.includeSubfolders !== undefined) {
        dispatch({ type: 'setIncludeSubfolders', checked: patch.includeSubfolders });
      }
      if (patch.inPlace !== undefined) dispatch({ type: 'setInPlace', checked: patch.inPlace });
      if (patch.keepTree !== undefined) dispatch({ type: 'setKeepTree', checked: patch.keepTree });
      if (patch.overwrite !== undefined)
        dispatch({ type: 'setOverwrite', checked: patch.overwrite });
      if (patch.zipOutput !== undefined) {
        dispatch({ type: 'setZipOutput', checked: patch.zipOutput });
        zipOverrides[zipOverrideKey(cfg.direction, cfg.exportFormat)] = cfg.zipOutput;
      }
      if (patch.fixBroken !== undefined)
        dispatch({ type: 'setFixBroken', checked: patch.fixBroken });
      if (patch.parallel !== undefined) dispatch({ type: 'setParallel', checked: patch.parallel });
      if (patch.workerCount !== undefined) {
        dispatch({ type: 'setWorkerCount', count: patch.workerCount });
      }
      if (patch.pdfUseOcr !== undefined)
        dispatch({ type: 'setPdfUseOcr', checked: patch.pdfUseOcr });
      if (patch.ocrAutoDetect !== undefined) {
        dispatch({ type: 'setOcrAutoDetect', checked: patch.ocrAutoDetect });
      }
      if (patch.ocrLanguages !== undefined) {
        dispatch({ type: 'setOcrLanguages', languages: patch.ocrLanguages });
      }
      if (patch.namingMode !== undefined)
        dispatch({ type: 'setNamingMode', mode: patch.namingMode });
      if (patch.namingPattern !== undefined) {
        dispatch({ type: 'setNamingPattern', pattern: patch.namingPattern });
      }
      if (patch.namingTransliteration !== undefined) {
        dispatch({ type: 'setNamingTransliteration', mode: patch.namingTransliteration });
      }

      let nextExportSettings = state.exportSettings;
      if (patch.exportSettingsOverrides) {
        nextExportSettings = applyBatchExportSettingsPatch(
          nextExportSettings,
          patch.exportSettingsOverrides as BatchExportSettingsOverrides,
        );
      }

      const nextState: LoadedBatchState = {
        ...state,
        config: cfg,
        zipOverrides,
        exportSettings: nextExportSettings,
      };
      await persistBatchState(ctx, nextState);
      return {
        saved: true,
        config: buildConfigView(ctx, nextState),
      };
    },

    async requestFolderSelection(target: 'source' | 'destination') {
      if (!ctx.rpc) {
        return { selected: false, target, error: 'RPC connection is not available.' };
      }
      const state = await loadBatchState(ctx);
      const currentPath =
        target === 'source' ? state.config.sourceDir : state.config.destinationDir;
      const title =
        target === 'source'
          ? ctx.t('batch.folder.pickSourceTitle', { defaultValue: 'Select source folder' })
          : ctx.t('batch.folder.pickDestTitle', { defaultValue: 'Select destination folder' });
      const chosen = await ctx.rpc.call('dialog.pickFolder', {
        title,
        ...(currentPath ? { folder: currentPath } : {}),
      });
      if (!chosen?.path) {
        return {
          selected: false,
          target,
          configured: currentPath.trim().length > 0,
          cancelled: true,
          folderLabel: sanitizeFolderLabel(currentPath),
        };
      }
      const nextConfig: BatchJobConfig =
        target === 'source'
          ? { ...state.config, sourceDir: chosen.path }
          : { ...state.config, destinationDir: chosen.path, inPlace: false };
      const nextState: LoadedBatchState = { ...state, config: nextConfig };
      await persistBatchState(ctx, nextState);
      const nextView = buildConfigView(ctx, nextState);
      return {
        selected: true,
        target,
        configured: true,
        folderLabel: sanitizeFolderLabel(chosen.path),
        inPlace: nextConfig.inPlace,
        validationError: nextView.validationError,
      };
    },

    async proposeRun() {
      const state = await loadBatchState(ctx);
      const view = buildConfigView(ctx, state);
      if (isBatchRunActive()) {
        return {
          approved: false,
          started: false,
          reason: 'A Batch Conversion run is already in progress.',
        };
      }
      if (view.validationError) {
        return {
          approved: false,
          started: false,
          validationError: view.validationError,
          config: view,
        };
      }

      const directionLabel =
        state.config.direction === 'fb2ToExport' ? 'FB2 -> Export' : 'Import -> FB2';
      const formatsLabel =
        state.config.direction === 'fb2ToExport'
          ? state.config.exportFormat.toUpperCase()
          : selectedImportFormats(state.config)
              .map((f) => f.toUpperCase())
              .join(', ');
      const destLabel = state.config.inPlace
        ? ctx.t('aiContext.proposal.inPlace')
        : sanitizeFolderLabel(state.config.destinationDir) ||
          ctx.t('aiContext.proposal.folderNotSelected');

      const pdfOcrActive =
        state.config.direction === 'importToFb2' &&
        state.config.importFormats.pdf &&
        state.config.pdfUseOcr;
      const warnings: string[] = [ctx.t('aiContext.proposal.warnings.batchNonInteractive')];
      if (state.config.overwrite) {
        warnings.push(ctx.t('aiContext.proposal.warnings.batchOverwrite'));
      }
      if (pdfOcrActive) {
        warnings.push(
          state.config.ocrAutoDetect
            ? 'PDF OCR is enabled (auto-detect language on CPU); scanned PDFs may take longer.'
            : `PDF OCR is enabled (${state.config.ocrLanguages.join(', ')} on CPU); scanned PDFs may take longer.`,
        );
      }

      const optionsParts: string[] = [];
      if (state.config.includeSubfolders) optionsParts.push('subfolders');
      if (state.config.keepTree && !state.config.inPlace) optionsParts.push('keep tree');
      if (state.config.overwrite) optionsParts.push('overwrite');
      if (state.config.zipOutput) optionsParts.push('ZIP');
      if (pdfOcrActive) {
        optionsParts.push(
          state.config.ocrAutoDetect
            ? 'PDF OCR: auto'
            : `PDF OCR: ${state.config.ocrLanguages.join('+')}`,
        );
      }
      if (state.config.namingMode === 'custom') {
        optionsParts.push(`pattern: ${state.config.namingPattern}`);
      }

      const decision = await runtime.requestProposal({
        kind: 'batch_start_run',
        titleKey: 'aiContext.proposal.titles.batch_start_run',
        summary: `${directionLabel} (${formatsLabel}) from "${sanitizeFolderLabel(state.config.sourceDir)}"`,
        details: [
          { labelKey: 'aiContext.proposal.labels.direction', value: directionLabel },
          { labelKey: 'aiContext.proposal.labels.formats', value: formatsLabel },
          {
            labelKey: 'aiContext.proposal.labels.sourceFolder',
            value:
              sanitizeFolderLabel(state.config.sourceDir) ??
              ctx.t('aiContext.proposal.folderNotSelected'),
          },
          { labelKey: 'aiContext.proposal.labels.destinationFolder', value: destLabel },
          ...(optionsParts.length > 0
            ? [{ labelKey: 'aiContext.proposal.labels.options', value: optionsParts.join(', ') }]
            : []),
        ],
        warnings,
        approveLabelKey: 'aiContext.proposal.approve',
        declineLabelKey: 'aiContext.proposal.decline',
      });

      if (decision !== 'approve' || runtime.isCancelled()) {
        return { approved: false, declined: true };
      }

      let capturedReport: BatchReport | null = null;
      await openModal(ctx, {
        autoStart: true,
        onReportReady: (report) => {
          capturedReport = report;
        },
      });

      if (!capturedReport) {
        return {
          approved: true,
          started: false,
          cancelled: true,
          report: {
            hasReport: false,
            cancelled: true,
            message: 'Batch Conversion was cancelled or closed before producing a report.',
          },
        };
      }
      return {
        approved: true,
        started: true,
        report: buildBatchReportSummary(capturedReport, 'summary', 0, 20),
      };
    },

    async getReport({ filter, offset, limit }) {
      return buildBatchReportSummary(getLatestBatchReport(), filter, offset, limit);
    },
  };
}
