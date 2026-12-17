/**
 * Manual OCR Editor workspace lifecycle, state-sync barrier, area/cover/page mutations,
 * single-area & scoped recognition, Verification Pane editing & uncertain-word navigation,
 * fire-and-forget templates, scoped clear, non-destructive preprocessing, Auto-Analyze Layout,
 * Scan Cleanup, `.fb2ocr` persistence, and Generate FB2 orchestration
 * (feature 025, T030, T035, T041, T047, T054, T059, T064, T069).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`).
 * Every core/worker RPC and cache-invalidating render awaits `flushSyncState()` first per
 * `contracts/rpc-api.md` §3.3 so the core session never observes stale areas or transforms.
 */

import { useEffect, useSyncExternalStore } from 'react';

import type { CommandContext } from '@/app/commands';
import { startModalJob } from '@/app/modalJob';
import { ocrProjectFileTypes } from '@/dialogs/fileTypes';
import { getOcrFilesFeature, type StartOcrFromPdfParams } from '@/features/ocr';
import {
  activeOcrPage,
  createOcrUiState,
  proposedOcrProjectSavePath,
  pruneOcrAiAreaRefs,
  reconcileOcrActiveTool,
  selectedOcrArea,
  type OcrTool,
  type OcrVerificationDock,
  type OcrZoomMode,
} from '@/features/ocr/ocrSessionModel';
import { actions, documentFileName, emptyConversation, type AppStore } from '@/model/store';
import { RpcError, type RpcClient } from '@/rpc/client';
import { loadedDocument } from '@/rpc/loaded';
import {
  RpcErrorCode,
  type Document,
  type NormalizedRect,
  type OcrAreaRecognition,
  type OcrAreaTemplate,
  type OcrCoverTarget,
  type OcrCropMargins,
  type OcrLanguagePack,
  type OcrLogicalPage,
  type OcrPageArea,
  type OcrPageAreaType,
  type OcrPageRotationCw,
  type OcrPageSplitKind,
  type OcrProjectCreateFromPdfResult,
  type OcrProjectDocument,
  type OcrProjectOpenResult,
  type OcrScanCleanup,
} from '@/rpc/types';
import {
  openOcrScanCleanupPopover,
  showOcrAutoAnalyzeConflictDialog,
  showOcrEmptyProjectDialog,
  showOcrGenerateFb2Dialog,
  showOcrScopeDialog,
  showOcrTemplatesDialog,
} from '@/views/ocr/ocrDialogLaunchers';
import { resetSourceSession } from '@/views/source/sourceSession';

import {
  changeAreaType,
  clampRect,
  createArea,
  cropAreas,
  deleteArea,
  markAreaRecognitionStale,
  markPageRecognitionsStale,
  moveAreaOrder,
  reindexReadingOrder,
  rotateArea180,
  rotateArea90Ccw,
  rotateArea90Cw,
  splitAreas,
  unsplitAreas,
} from './ocrAreaGeometry';
import {
  adjustUncertainWordsAfterEdit,
  applyTemplateToPages,
  captureTemplateFromPage,
  clearAreasOnPages,
  resolvePageScope,
  summarizeOcrProjectForGenerate,
  type OcrPageScope,
  type TemplateApplyMode,
} from './ocrTemplatesHelper';
import { ocrUndoControllerFor } from './ocrUndoAdapter';

const SYNC_DEBOUNCE_MS = 200;
const SLIDER_BUMP_DEBOUNCE_MS = 120;

const DEFAULT_CLEANUP: OcrScanCleanup = {
  backgroundNorm: false,
  despeckle: false,
  brightness: 0,
  contrast: 0,
  invert: false,
};

/* ------------------------------------------------------------------------ */
/* Helpers                                                                  */
/* ------------------------------------------------------------------------ */

function baseName(filePath: string): string {
  return filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
}

function errorMessage(error: unknown): string {
  if (error instanceof RpcError) {
    const data = error.data as { detail?: unknown; reason?: unknown } | undefined;
    if (typeof data?.detail === 'string' && data.detail) return data.detail;
    if (typeof data?.reason === 'string' && data.reason) return data.reason;
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function createProjectAreaIdGenerator(project: OcrProjectDocument): () => string {
  let maxNum = 0;
  const used = new Set<string>();
  for (const page of project.pages) {
    for (const area of page.areas) {
      used.add(area.id);
      const m = /^a_(\d+)$/.exec(area.id);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > maxNum) maxNum = n;
      }
    }
  }
  let cursor = maxNum + 1;
  return () => {
    let candidate = `a_${cursor++}`;
    while (used.has(candidate)) {
      candidate = `a_${cursor++}`;
    }
    used.add(candidate);
    return candidate;
  };
}

function nextAreaId(project: OcrProjectDocument): string {
  return createProjectAreaIdGenerator(project)();
}

function nextSplitPageIds(used: Set<string>, baseId: string): [string, string] {
  const pick = (suffix: string): string => {
    let candidate = `${baseId}${suffix}`;
    let n = 2;
    while (used.has(candidate)) {
      candidate = `${baseId}${suffix}_${n++}`;
    }
    used.add(candidate);
    return candidate;
  };
  return [pick('a'), pick('b')];
}

function bumpRenderRevisions(store: AppStore, pageIds: readonly string[]): void {
  if (pageIds.length === 0) return;
  actions.updateOcrState(store, (prev) => {
    const nextRev = { ...prev.renderRevisionByPage };
    for (const pageId of pageIds) {
      nextRev[pageId] = (nextRev[pageId] ?? 0) + 1;
    }
    return { ...prev, renderRevisionByPage: nextRev };
  });
}

function fullCoverPageIdOf(project: OcrProjectDocument): string | null {
  return project.cover?.kind === 'page' ? project.cover.pageId : null;
}

function activePageNumberOf(project: OcrProjectDocument, activePageId: string): number {
  const idx = project.pages.findIndex((p) => p.id === activePageId);
  return idx >= 0 ? idx + 1 : 1;
}

/* ------------------------------------------------------------------------ */
/* Debounced `ocrProject.syncState` & mandatory flush barrier               */
/* ------------------------------------------------------------------------ */

interface SyncChannel {
  timer: ReturnType<typeof setTimeout> | null;
  bumpTimer: ReturnType<typeof setTimeout> | null;
  pendingBumpPages: Set<string>;
  inFlight: Promise<void> | null;
  lastSyncedSessionId: string | null;
  lastSyncedProject: OcrProjectDocument | null;
  lastSyncedDocument: Document | null;
}

const syncChannels = new WeakMap<AppStore, SyncChannel>();

function syncChannelFor(store: AppStore): SyncChannel {
  let ch = syncChannels.get(store);
  if (!ch) {
    ch = {
      timer: null,
      bumpTimer: null,
      pendingBumpPages: new Set(),
      inFlight: null,
      lastSyncedSessionId: null,
      lastSyncedProject: null,
      lastSyncedDocument: null,
    };
    syncChannels.set(store, ch);
  }
  return ch;
}

function resetSyncChannel(
  store: AppStore,
  sessionId: string | null = null,
  project: OcrProjectDocument | null = null,
  doc: Document | null = null,
): void {
  const ch = syncChannelFor(store);
  if (ch.timer !== null) {
    clearTimeout(ch.timer);
    ch.timer = null;
  }
  if (ch.bumpTimer !== null) {
    clearTimeout(ch.bumpTimer);
    ch.bumpTimer = null;
  }
  ch.pendingBumpPages.clear();
  ch.lastSyncedSessionId = sessionId;
  ch.lastSyncedProject = project;
  ch.lastSyncedDocument = doc;
}

/** Schedules a debounced background `ocrProject.syncState` push. */
export function scheduleSyncState(ctx: Pick<CommandContext, 'store' | 'rpc'>): void {
  if (!ctx.rpc) return;
  const ch = syncChannelFor(ctx.store);
  if (ch.timer !== null) clearTimeout(ch.timer);
  ch.timer = setTimeout(() => {
    ch.timer = null;
    void flushSyncState(ctx).catch(() => undefined);
  }, SYNC_DEBOUNCE_MS);
}

/**
 * Mandatory flush-before-call barrier (`contracts/rpc-api.md` §3.3): awaits any in-flight sync and
 * pushes the latest `ocrState.project` and synthetic `document` (Description edits) to the core
 * session before worker/render/save/generate RPCs.
 */
export async function flushSyncState(ctx: Pick<CommandContext, 'store' | 'rpc'>): Promise<void> {
  const rpc = ctx.rpc;
  const ch = syncChannelFor(ctx.store);
  if (ch.timer !== null) {
    clearTimeout(ch.timer);
    ch.timer = null;
  }
  if (!rpc) return;
  if (ch.inFlight) {
    await ch.inFlight.catch(() => undefined);
  }
  const state = ctx.store.getState();
  const ocr = state.ocrState;
  const doc = state.document;
  if (!ocr) return;
  if (
    ch.lastSyncedSessionId === ocr.sessionId &&
    ch.lastSyncedProject === ocr.project &&
    ch.lastSyncedDocument === doc
  ) {
    return;
  }
  const sessionId = ocr.sessionId;
  const project = ocr.project;
  const task = rpc
    .call('ocrProject.syncState', {
      sessionId,
      project,
      ...(doc ? { document: doc } : {}),
    })
    .then(() => {
      if (ctx.store.getState().ocrState?.sessionId === sessionId) {
        ch.lastSyncedSessionId = sessionId;
        ch.lastSyncedProject = project;
        ch.lastSyncedDocument = doc;
      }
    })
    .finally(() => {
      if (ch.inFlight === task) ch.inFlight = null;
    });
  ch.inFlight = task;
  await task;
  // Re-check once in case edits landed while the previous sync was in flight.
  const latest = ctx.store.getState();
  if (
    latest.ocrState &&
    latest.ocrState.sessionId === sessionId &&
    (latest.ocrState.project !== ch.lastSyncedProject || latest.document !== ch.lastSyncedDocument)
  ) {
    await flushSyncState(ctx);
  }
}

async function flushAndBumpPages(
  ctx: Pick<CommandContext, 'store' | 'rpc'>,
  pageIds: readonly string[],
): Promise<void> {
  const ch = syncChannelFor(ctx.store);
  if (ch.bumpTimer !== null) {
    clearTimeout(ch.bumpTimer);
    ch.bumpTimer = null;
  }
  for (const id of pageIds) ch.pendingBumpPages.add(id);
  const toBump = [...ch.pendingBumpPages];
  ch.pendingBumpPages.clear();
  await flushSyncState(ctx);
  bumpRenderRevisions(ctx.store, toBump);
}

function scheduleFlushAndBumpPages(
  ctx: Pick<CommandContext, 'store' | 'rpc'>,
  pageIds: readonly string[],
): void {
  const ch = syncChannelFor(ctx.store);
  for (const id of pageIds) ch.pendingBumpPages.add(id);
  if (ch.bumpTimer !== null) clearTimeout(ch.bumpTimer);
  ch.bumpTimer = setTimeout(() => {
    ch.bumpTimer = null;
    const toBump = [...ch.pendingBumpPages];
    ch.pendingBumpPages.clear();
    void flushAndBumpPages(ctx, toBump).catch(() => undefined);
  }, SLIDER_BUMP_DEBOUNCE_MS);
}

/* ------------------------------------------------------------------------ */
/* Modeless Scan Cleanup popover singleton tracker                          */
/* ------------------------------------------------------------------------ */

const activeCleanupCloseByStore = new WeakMap<AppStore, () => void>();

function closeActiveCleanupPopover(store: AppStore): void {
  const close = activeCleanupCloseByStore.get(store);
  if (close) {
    activeCleanupCloseByStore.delete(store);
    close();
  }
}

/* ------------------------------------------------------------------------ */
/* Verification Pane uncertain-word focus channel (T040 / T041)             */
/* ------------------------------------------------------------------------ */

export interface OcrUncertainFocusTarget {
  pageId: string;
  areaId: string;
  start: number;
  end: number;
  seq: number;
}

interface UncertainFocusChannel {
  last: OcrUncertainFocusTarget | null;
  seq: number;
  listeners: Set<(target: OcrUncertainFocusTarget) => void>;
}

const uncertainFocusByStore = new WeakMap<AppStore, UncertainFocusChannel>();

function uncertainFocusChannelFor(store: AppStore): UncertainFocusChannel {
  let ch = uncertainFocusByStore.get(store);
  if (!ch) {
    ch = { last: null, seq: 0, listeners: new Set() };
    uncertainFocusByStore.set(store, ch);
  }
  return ch;
}

export function subscribeUncertainFocus(
  store: AppStore,
  listener: (target: OcrUncertainFocusTarget) => void,
): () => void {
  const ch = uncertainFocusChannelFor(store);
  ch.listeners.add(listener);
  return () => {
    ch.listeners.delete(listener);
  };
}

export function getLastUncertainFocus(store: AppStore): OcrUncertainFocusTarget | null {
  return uncertainFocusChannelFor(store).last;
}

function resetUncertainFocus(store: AppStore): void {
  uncertainFocusChannelFor(store).last = null;
}

function emitUncertainFocus(
  store: AppStore,
  pageId: string,
  areaId: string,
  start: number,
  end: number,
): void {
  const ch = uncertainFocusChannelFor(store);
  ch.seq += 1;
  const target: OcrUncertainFocusTarget = { pageId, areaId, start, end, seq: ch.seq };
  ch.last = target;
  for (const listener of [...ch.listeners]) listener(target);
}

/* ------------------------------------------------------------------------ */
/* Installed OCR language pack cache (refreshed live on `settings.changed`) */
/* ------------------------------------------------------------------------ */

interface OcrPacksStore {
  packs: readonly OcrLanguagePack[];
  loaded: boolean;
  rpc: RpcClient | null;
  listeners: Set<() => void>;
  unsubStore: () => void;
  lastOcrSettingsRef: unknown;
}

const EMPTY_PACKS: readonly OcrLanguagePack[] = [];
const packsByStore = new WeakMap<AppStore, OcrPacksStore>();

function packsStoreFor(store: AppStore): OcrPacksStore {
  let entry = packsByStore.get(store);
  if (!entry) {
    const created: OcrPacksStore = {
      packs: EMPTY_PACKS,
      loaded: false,
      rpc: null,
      listeners: new Set(),
      lastOcrSettingsRef: store.getState().settings?.ocr,
      unsubStore: () => undefined,
    };
    created.unsubStore = store.subscribe((state) => {
      const nextOcrSettings = state.settings?.ocr;
      if (nextOcrSettings !== created.lastOcrSettingsRef) {
        created.lastOcrSettingsRef = nextOcrSettings;
        if (created.rpc && state.editorMode === 'ocr') {
          void refreshInstalledOcrPacks(created.rpc, store);
        }
      }
    });
    packsByStore.set(store, created);
    entry = created;
  }
  return entry;
}

export function getInstalledOcrPacks(store: AppStore): readonly OcrLanguagePack[] {
  return packsStoreFor(store).packs;
}

export async function refreshInstalledOcrPacks(
  rpc: RpcClient | null,
  store: AppStore,
): Promise<readonly OcrLanguagePack[]> {
  const entry = packsStoreFor(store);
  entry.rpc = rpc;
  if (!rpc) return entry.packs;
  try {
    const report = await rpc.call('ocr.report');
    entry.packs = report.packs ?? EMPTY_PACKS;
    entry.loaded = true;
    for (const listener of [...entry.listeners]) listener();
  } catch {
    // Keep last known packs if `ocr.report` is temporarily unavailable.
  }
  return entry.packs;
}

async function ensureInstalledPacksLoaded(
  rpc: RpcClient | null,
  store: AppStore,
): Promise<OcrPacksStore> {
  const entry = packsStoreFor(store);
  if (rpc && !entry.loaded) {
    await refreshInstalledOcrPacks(rpc, store);
  }
  return entry;
}

function attachOcrPacksRpc(store: AppStore, rpc: RpcClient | null): void {
  const entry = packsStoreFor(store);
  entry.rpc = rpc;
  if (rpc && !entry.loaded) {
    void refreshInstalledOcrPacks(rpc, store);
  }
}

/** React hook providing the live installed OCR packs, refreshing automatically on `settings.changed`. */
export function useInstalledOcrPacks(
  rpc: RpcClient | null,
  store: AppStore,
): readonly OcrLanguagePack[] {
  useEffect(() => {
    attachOcrPacksRpc(store, rpc);
  }, [rpc, store]);

  return useSyncExternalStore(
    (listener) => {
      const entry = packsStoreFor(store);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    () => packsStoreFor(store).packs,
    () => EMPTY_PACKS,
  );
}

/* ------------------------------------------------------------------------ */
/* Project edit transaction helper (records Undo + sync)                    */
/* ------------------------------------------------------------------------ */

interface EditProjectOptions {
  label: string;
  /** Page IDs whose rendered preview/thumbnail must be cache-busted after `syncState`. */
  bumpedPages?: readonly string[];
  /** Optional selection update applied alongside the new project. */
  activePageId?: string;
  selectedPageIds?: string[];
  selectedAreaId?: string | null;
  /** Optional burst coalescing key (for typing or continuous slider drags). */
  coalesceKey?: string;
}

function wireUndoReplay(ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc'>): void {
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  undoCtrl.setReplayHandler((bumpedPages) => {
    if (bumpedPages.length > 0 && ctx.rpc) {
      void flushAndBumpPages(ctx, bumpedPages).catch(() => undefined);
    } else {
      if (bumpedPages.length > 0) {
        bumpRenderRevisions(ctx.store, bumpedPages);
      }
      scheduleSyncState(ctx);
    }
  });
}

function commitProjectEdit(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc'>,
  updater: (project: OcrProjectDocument) => OcrProjectDocument | null,
  options: EditProjectOptions,
): boolean {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  wireUndoReplay(ctx);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  const before = undoCtrl.capture();
  if (!before) return false;

  const nextProject = updater(ocr.project);
  if (!nextProject || nextProject === ocr.project) return false;

  const bumpedPages = options.bumpedPages ?? [];
  actions.updateOcrState(ctx.store, (prev) => {
    const nextRev = { ...prev.renderRevisionByPage };
    for (const page of nextProject.pages) {
      if (nextRev[page.id] === undefined) nextRev[page.id] = 0;
    }
    const nextActivePageId = options.activePageId ?? prev.activePageId;
    const nextActivePage = nextProject.pages.find((page) => page.id === nextActivePageId) ?? null;
    return {
      ...prev,
      project: nextProject,
      modified: true,
      activePageId: nextActivePageId,
      selectedPageIds: options.selectedPageIds ?? prev.selectedPageIds,
      selectedAreaId:
        options.selectedAreaId !== undefined ? options.selectedAreaId : prev.selectedAreaId,
      activeTool: reconcileOcrActiveTool(prev.activeTool, nextActivePage),
      renderRevisionByPage: nextRev,
      aiReferencedAreas: pruneOcrAiAreaRefs(nextProject, prev.aiReferencedAreas),
    };
  });

  const after = undoCtrl.capture();
  if (after) {
    undoCtrl.record(options.label, before, after, bumpedPages, options.coalesceKey);
  }
  if (bumpedPages.length === 0) {
    scheduleSyncState(ctx);
  }
  return true;
}

/* ------------------------------------------------------------------------ */
/* Mode entry, open, save, unsaved prompt & exit                            */
/* ------------------------------------------------------------------------ */

async function closePriorSessionBeforeOcrEntry(ctx: CommandContext): Promise<void> {
  closeActiveCleanupPopover(ctx.store);
  resetUncertainFocus(ctx.store);
  const state = ctx.store.getState();
  if (state.editorMode === 'ocr' && state.ocrState) {
    const oldSession = state.ocrState.sessionId;
    resetSyncChannel(ctx.store);
    await ctx.rpc?.call('ocrProject.close', { sessionId: oldSession }).catch(() => undefined);
    resetSourceSession(ctx.store);
    ctx.undo.clear();
    return;
  }
  const files = getOcrFilesFeature(ctx.store);
  if (files && (state.editorMode === 'package' || state.docId)) {
    await files.closeCurrentDocument(ctx);
  } else if (state.docId && ctx.rpc) {
    await ctx.rpc.call('doc.close', { docId: state.docId }).catch(() => undefined);
    resetSourceSession(ctx.store);
    ctx.undo.clear();
  }
}

function captureFb2TreeVisibility(store: AppStore): boolean {
  const state = store.getState();
  if (state.editorMode === 'ocr') return state.ocrState?.fb2TreeWasVisible ?? true;
  if (state.editorMode === 'package') return state.packageState?.fb2TreeWasVisible ?? true;
  return state.treeVisible;
}

async function enterOcrSession(
  ctx: CommandContext,
  opened: {
    sessionId: string;
    docId: string;
    document: OcrProjectCreateFromPdfResult extends infer R
      ? R extends { opened: true; document: infer D }
        ? D
        : never
      : never;
    project: OcrProjectDocument;
  },
  projectPath: string | null,
  fb2TreeWasVisible: boolean,
): Promise<void> {
  await closePriorSessionBeforeOcrEntry(ctx);
  resetSourceSession(ctx.store);
  ctx.undo.clear();

  const ocrState = createOcrUiState({
    sessionId: opened.sessionId,
    docId: opened.docId,
    project: opened.project,
    projectPath,
    fb2TreeWasVisible,
  });

  ctx.store.setState({
    startup: 'ready',
    editorMode: 'ocr',
    packageState: null,
    ocrState,
    treeVisible: true,
    activeView: 'page',
    validation: null,
    statusMessage: null,
    ai: {
      ...ctx.store.getState().ai,
      conversation: emptyConversation(),
    },
  });
  const loaded = loadedDocument(opened.document);
  actions.setDocument(ctx.store, loaded);

  resetSyncChannel(ctx.store, opened.sessionId, opened.project, loaded);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  undoCtrl.clear();
  wireUndoReplay(ctx);
  ctx.undo.boundary('page');

  void refreshInstalledOcrPacks(ctx.rpc, ctx.store);
}

async function promptPdfPassword(
  ctx: CommandContext,
  displayName: string,
  wrongPassword: boolean,
  ownerPassword: boolean,
): Promise<string | null> {
  const answer = await ctx.dialogs.showInput({
    caption: ctx.t('pdfImport.passwordCaption'),
    prompt: wrongPassword
      ? ctx.t('pdfImport.wrongPassword')
      : ctx.t(ownerPassword ? 'pdfImport.ownerPasswordPrompt' : 'pdfImport.passwordPrompt', {
          name: displayName,
        }),
    buttons: 'okCancel',
    password: true,
    testId: 'dialog-ocr-pdf-password',
  });
  if (answer.button === 'cancel' || !answer.value) return null;
  return answer.value;
}

/** Enters Manual OCR mode from a bare PDF, a `.zip` PDF entry, or an interactive `pdfImport` hand-off token. */
export async function startFromPdf(
  ctx: CommandContext,
  params: StartOcrFromPdfParams,
): Promise<boolean> {
  const rpc = ctx.rpc;
  if (!rpc) return false;
  const fb2TreeWasVisible = captureFb2TreeVisibility(ctx.store);
  const displayName = baseName(params.entry ?? params.path ?? 'document.pdf');
  let password: string | undefined;

  for (;;) {
    let jobId: string | null = null;
    let cancelled = false;
    const modal = startModalJob(ctx.t('ocrEditor.progress.opening'), () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    });
    let result: OcrProjectCreateFromPdfResult;
    try {
      result = await rpc.runJob(
        'ocrProject.createFromPdf',
        {
          ...(params.path ? { path: params.path } : {}),
          ...(params.entry ? { entry: params.entry } : {}),
          ...(params.fromPdfImportToken ? { fromPdfImportToken: params.fromPdfImportToken } : {}),
          ...(params.fbdPath ? { fbdPath: params.fbdPath } : {}),
          ...(password !== undefined ? { password } : {}),
        },
        {
          onStart: (id) => {
            jobId = id;
          },
          onProgress: (progress) => {
            if (progress.total > 0) modal.progress(progress.done, progress.total);
          },
        },
      );
    } catch (error) {
      modal.end();
      if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
        return false;
      }
      await ctx.dialogs.showMessage({
        text: ctx.t('ocrEditor.errors.openFailed', {
          path: params.path ?? displayName,
          reason: errorMessage(error),
        }),
        caption: ctx.t('dialog.error.caption'),
        icon: 'error',
        testId: 'ocr-open-failed',
      });
      return false;
    } finally {
      modal.end();
    }

    if (!result.opened) {
      const entered = await promptPdfPassword(
        ctx,
        displayName,
        result.wrongPassword,
        result.ownerPassword,
      );
      if (entered === null) return false;
      password = entered;
      continue;
    }

    await enterOcrSession(ctx, result, null, fb2TreeWasVisible);
    return true;
  }
}

/** Opens an existing self-contained `.fb2ocr` project into Manual OCR mode. */
export async function openProject(ctx: CommandContext, path: string): Promise<boolean> {
  const rpc = ctx.rpc;
  if (!rpc) return false;
  const fb2TreeWasVisible = captureFb2TreeVisibility(ctx.store);
  const displayName = baseName(path);
  let password: string | undefined;

  for (;;) {
    let jobId: string | null = null;
    let cancelled = false;
    const modal = startModalJob(ctx.t('ocrEditor.progress.opening'), () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    });
    let result: OcrProjectOpenResult;
    try {
      result = await rpc.runJob(
        'ocrProject.open',
        password !== undefined ? { path, password } : { path },
        {
          onStart: (id) => {
            jobId = id;
          },
          onProgress: (progress) => {
            if (progress.total > 0) modal.progress(progress.done, progress.total);
          },
        },
      );
    } catch (error) {
      modal.end();
      if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
        return false;
      }
      await ctx.dialogs.showMessage({
        text: ctx.t('ocrEditor.errors.openFailed', {
          path,
          reason: errorMessage(error),
        }),
        caption: ctx.t('dialog.error.caption'),
        icon: 'error',
        testId: 'ocr-open-failed',
      });
      return false;
    } finally {
      modal.end();
    }

    if (!result.opened) {
      const entered = await promptPdfPassword(
        ctx,
        displayName,
        result.wrongPassword,
        result.ownerPassword,
      );
      if (entered === null) return false;
      password = entered;
      continue;
    }

    await enterOcrSession(ctx, result, result.projectPath || path, fb2TreeWasVisible);
    void getOcrFilesFeature(ctx.store)?.recent.refresh(rpc);
    return true;
  }
}

/** Saves the active `.fb2ocr` project atomically via `ocrProject.save` (T047). */
export async function saveProject(ctx: CommandContext, saveAs = false): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;

  let targetPath: string;
  if (!saveAs && ocr.projectPath) {
    targetPath = ocr.projectPath;
  } else {
    const chosen = await rpc.call('dialog.saveFile', {
      title: ctx.t('ocrEditor.dialogs.saveTitle'),
      filters: ocrProjectFileTypes(ctx.t, false),
      defaultPath: proposedOcrProjectSavePath(ocr),
      selectedFilter: 0,
      role: 'document',
    });
    if (!chosen.path) return false;
    targetPath = /\.fb2ocr$/i.test(chosen.path) ? chosen.path : `${chosen.path}.fb2ocr`;
  }

  await flushSyncState(ctx);
  const latestState = ctx.store.getState();
  const latest = latestState.ocrState;
  const latestDoc = latestState.document;
  if (!latest) return false;

  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(ctx.t('ocrEditor.progress.saving'), () => {
    cancelled = true;
    if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
  });
  try {
    const saved = await rpc.runJob(
      'ocrProject.save',
      {
        sessionId: latest.sessionId,
        path: targetPath,
        project: latest.project,
        ...(latestDoc ? { document: latestDoc } : {}),
      },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          if (progress.total > 0) modal.progress(progress.done, progress.total);
        },
      },
    );
    actions.updateOcrState(ctx.store, {
      projectPath: saved.path,
      modified: false,
    });
    actions.setModified(ctx.store, false);
    void getOcrFilesFeature(ctx.store)?.recent.refresh(rpc);
    return true;
  } catch (error) {
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return false;
    }
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.saveFailed', {
        path: targetPath,
        reason: errorMessage(error),
      }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-save-failed',
    });
    return false;
  } finally {
    modal.end();
  }
}

/** Prompts Save / Don't Save / Cancel when leaving a modified Manual OCR project. */
export async function confirmDiscardOcrProject(
  ctx: CommandContext,
  promptKey:
    | 'ocrEditor.dialogs.unsavedPrompt'
    | 'ocrEditor.dialogs.unsavedGeneratePrompt' = 'ocrEditor.dialogs.unsavedPrompt',
  testId = 'ocr-save-changes-prompt',
): Promise<boolean> {
  const state = ctx.store.getState();
  const ocr = state.ocrState;
  if (!ocr || (!ocr.modified && !state.modified)) return true;
  const name =
    documentFileName({ path: ocr.projectPath }) ?? (ocr.sourceFileName || ctx.t('app.untitled'));
  const answer = await ctx.dialogs.showMessage({
    text: ctx.t(promptKey, { name }),
    caption: ctx.t('ocrEditor.dialogs.unsavedCaption'),
    buttons: 'yesNoCancel',
    icon: 'question',
    testId,
  });
  if (answer === 'cancel') return false;
  if (answer === 'yes') return saveProject(ctx, false);
  return true;
}

/** Closes the active OCR session on core and restores FB2 workspace state (`treeVisible`, `editorMode`). */
export async function closeOcrToFb2(ctx: CommandContext): Promise<void> {
  closeActiveCleanupPopover(ctx.store);
  resetUncertainFocus(ctx.store);
  const ocr = ctx.store.getState().ocrState;
  resetSyncChannel(ctx.store);
  if (ocr && ctx.rpc) {
    await ctx.rpc.call('ocrProject.close', { sessionId: ocr.sessionId }).catch(() => undefined);
  }
  resetSourceSession(ctx.store);
  ctx.undo.clear();
  ocrUndoControllerFor(ctx.store, ctx.undo).clear();
  actions.exitOcrMode(ctx.store, 'fb2');
  actions.closeDocument(ctx.store);
  ctx.store.setState((s) => ({
    statusMessage: null,
    ai: { ...s.ai, conversation: emptyConversation() },
  }));
}

/* ------------------------------------------------------------------------ */
/* Navigation, zoom, tool & dock UI actions                                 */
/* ------------------------------------------------------------------------ */

export function selectPage(
  store: AppStore,
  pageId: string,
  opts: { toggle?: boolean; range?: boolean } = {},
): void {
  actions.updateOcrState(store, (prev) => {
    const pages = prev.project.pages;
    const targetIdx = pages.findIndex((p) => p.id === pageId);
    if (targetIdx < 0) return prev;

    let nextSelected: string[];
    if (opts.range && prev.activePageId) {
      const anchorIdx = pages.findIndex((p) => p.id === prev.activePageId);
      const from = anchorIdx >= 0 ? Math.min(anchorIdx, targetIdx) : targetIdx;
      const to = anchorIdx >= 0 ? Math.max(anchorIdx, targetIdx) : targetIdx;
      nextSelected = pages.slice(from, to + 1).map((p) => p.id);
    } else if (opts.toggle) {
      const exists = prev.selectedPageIds.includes(pageId);
      if (exists) {
        nextSelected =
          prev.selectedPageIds.length > 1
            ? prev.selectedPageIds.filter((id) => id !== pageId)
            : prev.selectedPageIds;
      } else {
        nextSelected = [...prev.selectedPageIds, pageId];
      }
    } else {
      nextSelected = [pageId];
    }

    const pageChanged = prev.activePageId !== pageId;
    const targetPage = pages[targetIdx] ?? null;
    return {
      ...prev,
      activePageId: pageId,
      selectedPageIds: nextSelected,
      selectedAreaId: pageChanged ? null : prev.selectedAreaId,
      activeTool: reconcileOcrActiveTool(prev.activeTool, targetPage),
    };
  });
}

export function stepPage(store: AppStore, delta: -1 | 1): void {
  const ocr = store.getState().ocrState;
  if (!ocr || ocr.project.pages.length === 0) return;
  const idx = ocr.project.pages.findIndex((p) => p.id === ocr.activePageId);
  const nextIdx = Math.max(0, Math.min(ocr.project.pages.length - 1, (idx < 0 ? 0 : idx) + delta));
  const nextPage = ocr.project.pages[nextIdx];
  if (nextPage) selectPage(store, nextPage.id);
}

export function selectArea(store: AppStore, areaId: string | null): void {
  actions.updateOcrState(store, (prev) =>
    prev.selectedAreaId === areaId ? prev : { ...prev, selectedAreaId: areaId },
  );
}

export function setActiveTool(store: AppStore, activeTool: OcrTool): void {
  actions.updateOcrState(store, (prev) => {
    const resolved = reconcileOcrActiveTool(activeTool, activeOcrPage(prev));
    return prev.activeTool === resolved ? prev : { ...prev, activeTool: resolved };
  });
}

export function setZoom(store: AppStore, zoomMode: OcrZoomMode, zoomPercent?: number): void {
  actions.updateOcrState(store, (prev) => {
    const nextPercent =
      zoomPercent !== undefined
        ? Math.max(25, Math.min(400, Math.round(zoomPercent)))
        : prev.zoomPercent;
    if (prev.zoomMode === zoomMode && prev.zoomPercent === nextPercent) return prev;
    return { ...prev, zoomMode, zoomPercent: nextPercent };
  });
}

export function zoomBy(store: AppStore, deltaPercent: number): void {
  const ocr = store.getState().ocrState;
  if (!ocr) return;
  setZoom(store, 'custom', ocr.zoomPercent + deltaPercent);
}

export function toggleVerificationDock(store: AppStore, dock?: OcrVerificationDock): void {
  actions.updateOcrState(store, (prev) => {
    const nextDock: OcrVerificationDock =
      dock ?? (prev.verificationDock === 'hidden' ? 'side' : 'hidden');
    return prev.verificationDock === nextDock ? prev : { ...prev, verificationDock: nextDock };
  });
}

/* ------------------------------------------------------------------------ */
/* Area CRUD, property updates & reading-order mutations (US2)              */
/* ------------------------------------------------------------------------ */

export function addArea(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  type: OcrPageAreaType,
  rect: NormalizedRect,
): string | null {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return null;
  const createdId = nextAreaId(ocr.project);
  const ok = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const area = createArea({
        id: createdId,
        type,
        rect,
        existingAreas: page.areas,
      });
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas: reindexReadingOrder([...page.areas, area]) };
      return { ...project, pages };
    },
    {
      label: ctx.t(`ocrEditor.area.types.${type}`),
      selectedAreaId: createdId,
    },
  );
  return ok ? createdId : null;
}

/**
 * Adds a drawn area, prompting to unset full-page Cover first if the page is currently marked
 * as a full-page cover so full-page covers and areas never coexist.
 */
export async function addAreaWithCoverGuard(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't' | 'dialogs'>,
  pageId: string,
  type: OcrPageAreaType,
  rect: NormalizedRect,
): Promise<string | null> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return null;
  const isFullCover = ocr.project.cover?.kind === 'page' && ocr.project.cover.pageId === pageId;
  if (!isFullCover) {
    return addArea(ctx, pageId, type, rect);
  }
  const answer = await ctx.dialogs.showMessage({
    text: ctx.t('ocrEditor.dialogs.drawOnCoverConfirm'),
    caption: ctx.t('ocrEditor.pages.context.unsetCover'),
    icon: 'warning',
    buttons: 'yesNo',
    defaultButton: 'no',
    testId: 'ocr-draw-on-cover-confirm',
  });
  if (answer !== 'yes') return null;

  const latest = ctx.store.getState().ocrState;
  if (!latest) return null;
  const createdId = nextAreaId(latest.project);
  const ok = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const area = createArea({
        id: createdId,
        type,
        rect,
        existingAreas: page.areas,
      });
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas: reindexReadingOrder([...page.areas, area]) };
      const nextCover =
        project.cover?.kind === 'page' && project.cover.pageId === pageId ? null : project.cover;
      return { ...project, pages, cover: nextCover };
    },
    {
      label: ctx.t(`ocrEditor.area.types.${type}`),
      selectedAreaId: createdId,
      bumpedPages: [pageId],
    },
  );
  if (ok) {
    await flushAndBumpPages(ctx, [pageId]);
  }
  return ok ? createdId : null;
}

function isAlreadySingleFullPageImage(page: OcrLogicalPage): boolean {
  if (page.areas.length !== 1) return false;
  const only = page.areas[0]!;
  return (
    only.type === 'image' &&
    only.rect.x <= 0.001 &&
    only.rect.y <= 0.001 &&
    only.rect.w >= 0.999 &&
    only.rect.h >= 0.999
  );
}

/**
 * Replaces the page's layout with a single full-page `Image` area (`0, 0, 1, 1`).
 * Confirms first whenever existing areas or a full-page cover would be cleared, and applies
 * the replacement in one atomic Undo step.
 */
export async function markPageAsImage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't' | 'dialogs'>,
  pageId: string,
): Promise<string | null> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return null;
  const page = ocr.project.pages.find((p) => p.id === pageId);
  if (!page) return null;

  const isFullPageCover = ocr.project.cover?.kind === 'page' && ocr.project.cover.pageId === pageId;
  if (!isFullPageCover && isAlreadySingleFullPageImage(page)) {
    if (ocr.activePageId === pageId) {
      selectArea(ctx.store, page.areas[0]!.id);
    }
    return page.areas[0]!.id;
  }

  if (page.areas.length > 0 || isFullPageCover) {
    const hasEdited = page.areas.some((a) => a.recognition?.userEdited === true);
    const text =
      page.areas.length > 0
        ? ctx.t(
            hasEdited
              ? 'ocrEditor.dialogs.markPageImageClearEdited'
              : 'ocrEditor.dialogs.markPageImageClear',
            { count: page.areas.length },
          )
        : ctx.t('ocrEditor.dialogs.markPageImageUnsetCover');
    const answer = await ctx.dialogs.showMessage({
      text,
      caption: ctx.t('ocrEditor.pages.context.markAsImage'),
      icon: 'warning',
      buttons: 'yesNo',
      defaultButton: 'no',
      testId: 'ocr-page-image-confirm',
    });
    if (answer !== 'yes') return null;
  }

  const latest = ctx.store.getState().ocrState;
  if (!latest) return null;
  const createdId = nextAreaId(latest.project);
  const hadCoverOnPage = latest.project.cover?.pageId === pageId;

  const ok = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const target = project.pages[idx]!;
      const area = createArea({
        id: createdId,
        type: 'image',
        rect: { x: 0, y: 0, w: 1, h: 1 },
        existingAreas: [],
      });
      const pages = project.pages.slice();
      pages[idx] = { ...target, areas: [area] };
      const nextCover = project.cover?.pageId === pageId ? null : project.cover;
      return { ...project, pages, cover: nextCover };
    },
    {
      label: ctx.t('ocrEditor.pages.context.markAsImage'),
      selectedAreaId: latest.activePageId === pageId ? createdId : undefined,
      bumpedPages: hadCoverOnPage ? [pageId] : [],
    },
  );
  if (ok && hadCoverOnPage) {
    await flushAndBumpPages(ctx, [pageId]);
  }
  return ok ? createdId : null;
}

export function updateAreaRect(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  rect: NormalizedRect,
): void {
  const clamped = clampRect(rect);
  const ocr = ctx.store.getState().ocrState;
  const isCoverArea =
    ocr?.project.cover?.kind === 'area' &&
    ocr.project.cover.pageId === pageId &&
    ocr.project.cover.areaId === areaId;

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      let modified = false;
      const areas = page.areas.map((area) => {
        if (area.id !== areaId) return area;
        if (
          Math.abs(area.rect.x - clamped.x) < 1e-6 &&
          Math.abs(area.rect.y - clamped.y) < 1e-6 &&
          Math.abs(area.rect.w - clamped.w) < 1e-6 &&
          Math.abs(area.rect.h - clamped.h) < 1e-6
        ) {
          return area;
        }
        modified = true;
        return markAreaRecognitionStale({ ...area, rect: clamped });
      });
      if (!modified) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages };
    },
    {
      label: ctx.t('ocrEditor.toolbar.select'),
      bumpedPages: isCoverArea ? [pageId] : [],
    },
  );

  if (changed && isCoverArea) {
    void flushAndBumpPages(ctx, [pageId]).catch(() => undefined);
  }
}

export function removeArea(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
): void {
  const ocr = ctx.store.getState().ocrState;
  const wasCover =
    ocr?.project.cover?.kind === 'area' &&
    ocr.project.cover.pageId === pageId &&
    ocr.project.cover.areaId === areaId;

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      if (!page.areas.some((a) => a.id === areaId)) return null;
      const { areas, cover } = deleteArea(page.areas, areaId, project.cover, pageId);
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages, cover };
    },
    {
      label: ctx.t('ocrEditor.area.context.delete'),
      selectedAreaId: ctx.store.getState().ocrState?.selectedAreaId === areaId ? null : undefined,
      bumpedPages: wasCover ? [pageId] : [],
    },
  );

  if (changed && wasCover) {
    void flushAndBumpPages(ctx, [pageId]).catch(() => undefined);
  }
}

export function setAreaType(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  newType: OcrPageAreaType,
): void {
  const ocr = ctx.store.getState().ocrState;
  const wasCover =
    ocr?.project.cover?.kind === 'area' &&
    ocr.project.cover.pageId === pageId &&
    ocr.project.cover.areaId === areaId &&
    newType !== 'image';

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const existing = page.areas.find((a) => a.id === areaId);
      if (!existing || existing.type === newType) return null;
      const { areas, cover } = changeAreaType(page.areas, areaId, newType, project.cover, pageId);
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages, cover };
    },
    {
      label: ctx.t(`ocrEditor.area.types.${newType}`),
      bumpedPages: wasCover ? [pageId] : [],
    },
  );

  if (changed && wasCover) {
    void flushAndBumpPages(ctx, [pageId]).catch(() => undefined);
  }
}

export function setAreaLanguage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  language: string,
): void {
  const normalized = language.trim() || 'auto';
  commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      let changed = false;
      const areas = page.areas.map((area) => {
        if (area.id !== areaId) return area;
        if (area.type !== 'text' && area.type !== 'notes') return area;
        if (area.language === normalized) return area;
        changed = true;
        return markAreaRecognitionStale({ ...area, language: normalized });
      });
      if (!changed) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages };
    },
    { label: ctx.t('ocrEditor.area.context.languageSubmenu') },
  );
}

export function toggleAreaSectionTitle(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
): void {
  commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      let changed = false;
      const areas = page.areas.map((area) => {
        if (area.id !== areaId || area.type !== 'text') return area;
        changed = true;
        return { ...area, sectionTitle: !area.sectionTitle };
      });
      if (!changed) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages };
    },
    { label: ctx.t('ocrEditor.toolbar.sectionTitle') },
  );
}

export async function toggleAreaApplyCleanup(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  const isCoverArea =
    ocr?.project.cover?.kind === 'area' &&
    ocr.project.cover.pageId === pageId &&
    ocr.project.cover.areaId === areaId;

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      let modified = false;
      const areas = page.areas.map((area) => {
        if (area.id !== areaId || area.type !== 'image') return area;
        modified = true;
        return { ...area, applyPageCleanup: !area.applyPageCleanup };
      });
      if (!modified) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages };
    },
    {
      label: ctx.t('ocrEditor.area.context.toggleApplyCleanup'),
      bumpedPages: isCoverArea ? [pageId] : [],
    },
  );
  if (changed && isCoverArea) {
    await flushAndBumpPages(ctx, [pageId]);
  }
}

export function reorderArea(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  direction: 'up' | 'down',
): void {
  commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const nextAreas = moveAreaOrder(page.areas, areaId, direction);
      if (nextAreas.every((a, i) => a === page.areas[i])) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas: nextAreas };
      return { ...project, pages };
    },
    {
      label: ctx.t(
        direction === 'up' ? 'ocrEditor.area.context.moveUp' : 'ocrEditor.area.context.moveDown',
      ),
    },
  );
}

/** Updates a Text/Notes area's recognized plain text from the Verification Pane (T040/T041). */
export function editAreaRecognitionText(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  nextText: string,
  options?: { coalesce?: boolean; label?: string },
): void {
  commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      let changed = false;
      const areas = page.areas.map((area) => {
        if (area.id !== areaId) return area;
        if (area.type !== 'text' && area.type !== 'notes') return area;
        const prevRec = area.recognition;
        if (prevRec && prevRec.text === nextText && prevRec.userEdited && !prevRec.stale) {
          return area;
        }
        changed = true;
        const nextRec: OcrAreaRecognition = prevRec
          ? {
              ...prevRec,
              text: nextText,
              userEdited: true,
              stale: false,
              uncertainWords: adjustUncertainWordsAfterEdit(
                prevRec.text,
                nextText,
                prevRec.uncertainWords,
              ),
            }
          : {
              text: nextText,
              source: 'manual',
              detectedLang: '',
              userEdited: true,
              stale: false,
              uncertainWords: [],
            };
        return { ...area, recognition: nextRec };
      });
      if (!changed) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages };
    },
    {
      label: options?.label ?? ctx.t('ocrEditor.verification.title'),
      ...(options?.coalesce === false ? {} : { coalesceKey: `text:${pageId}:${areaId}` }),
    },
  );
}

/* ------------------------------------------------------------------------ */
/* Single-cover management (US2, FR-014)                                    */
/* ------------------------------------------------------------------------ */

async function applyCoverTarget(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  nextCover: OcrCoverTarget | null,
  label: string,
): Promise<void> {
  const prevCover = ctx.store.getState().ocrState?.project.cover ?? null;
  const affectedPages = new Set<string>();
  if (prevCover?.pageId) affectedPages.add(prevCover.pageId);
  if (nextCover?.pageId) affectedPages.add(nextCover.pageId);
  const bumped = [...affectedPages];

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      if (
        project.cover?.kind === nextCover?.kind &&
        project.cover?.pageId === nextCover?.pageId &&
        project.cover?.areaId === nextCover?.areaId &&
        project.cover?.applyPageCleanup === nextCover?.applyPageCleanup
      ) {
        return null;
      }
      return { ...project, cover: nextCover };
    },
    { label, bumpedPages: bumped },
  );
  if (changed && bumped.length > 0) {
    await flushAndBumpPages(ctx, bumped);
  }
}

export async function setAreaAsCover(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
): Promise<void> {
  const page = ctx.store.getState().ocrState?.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!area || area.type !== 'image') return;
  await applyCoverTarget(
    ctx,
    { kind: 'area', pageId, areaId, applyPageCleanup: area.applyPageCleanup },
    ctx.t('ocrEditor.area.context.setCover'),
  );
}

export async function setPageAsCover(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't' | 'dialogs'>,
  pageId: string,
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  const page = ocr?.project.pages.find((p) => p.id === pageId);
  if (!ocr || !page) return false;
  if (
    ocr.project.cover?.kind === 'page' &&
    ocr.project.cover.pageId === pageId &&
    page.areas.length === 0
  ) {
    return true;
  }

  if (page.areas.length > 0) {
    const hasEdited = page.areas.some((a) => a.recognition?.userEdited === true);
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t(
        hasEdited ? 'ocrEditor.dialogs.setCoverClearEdited' : 'ocrEditor.dialogs.setCoverClear',
        { count: page.areas.length },
      ),
      caption: ctx.t('ocrEditor.pages.context.setCover'),
      icon: 'warning',
      buttons: 'yesNo',
      defaultButton: 'no',
      testId: 'ocr-cover-clear-confirm',
    });
    if (answer !== 'yes') return false;
  }

  const latest = ctx.store.getState().ocrState;
  if (!latest) return false;
  const prevCover = latest.project.cover;
  const affectedPages = new Set<string>([pageId]);
  if (prevCover?.pageId) affectedPages.add(prevCover.pageId);
  const bumped = [...affectedPages];

  const nextCover: OcrCoverTarget = {
    kind: 'page',
    pageId,
    areaId: null,
    applyPageCleanup: false,
  };
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const target = project.pages[idx]!;
      const sameCover =
        project.cover?.kind === nextCover.kind &&
        project.cover?.pageId === nextCover.pageId &&
        project.cover?.areaId === nextCover.areaId &&
        project.cover?.applyPageCleanup === nextCover.applyPageCleanup;
      if (sameCover && target.areas.length === 0) return null;
      const pages =
        target.areas.length > 0
          ? project.pages.map((p, i) => (i === idx ? { ...p, areas: [] } : p))
          : project.pages;
      return { ...project, pages, cover: nextCover };
    },
    {
      label: ctx.t('ocrEditor.pages.context.setCover'),
      selectedAreaId: latest.activePageId === pageId ? null : undefined,
      bumpedPages: bumped,
    },
  );
  if (changed && bumped.length > 0) {
    await flushAndBumpPages(ctx, bumped);
  }
  return changed;
}

export async function unsetCover(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
): Promise<void> {
  await applyCoverTarget(ctx, null, ctx.t('ocrEditor.area.context.unsetCover'));
}

export async function toggleCoverForSelection(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't' | 'dialogs'>,
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || !ocr.activePageId) return;
  const area = selectedOcrArea(ocr);
  if (area && area.type === 'image') {
    const isSame =
      ocr.project.cover?.kind === 'area' &&
      ocr.project.cover.pageId === ocr.activePageId &&
      ocr.project.cover.areaId === area.id;
    if (isSame) await unsetCover(ctx);
    else await setAreaAsCover(ctx, ocr.activePageId, area.id);
    return;
  }
  const isSamePage =
    ocr.project.cover?.kind === 'page' && ocr.project.cover.pageId === ocr.activePageId;
  if (isSamePage) await unsetCover(ctx);
  else await setPageAsCover(ctx, ocr.activePageId);
}

export async function toggleFullPageCoverCleanup(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
): Promise<void> {
  const cover = ctx.store.getState().ocrState?.project.cover;
  if (!cover || cover.kind !== 'page' || cover.pageId !== pageId) return;
  await applyCoverTarget(
    ctx,
    { ...cover, applyPageCleanup: !cover.applyPageCleanup },
    ctx.t('ocrEditor.pages.context.toggleCoverCleanup'),
  );
}

/* ------------------------------------------------------------------------ */
/* Page ignore, scoped clear & non-destructive preprocessing (US6/US7/US8)  */
/* ------------------------------------------------------------------------ */

export function toggleIgnorePages(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageIds: readonly string[],
  forceIgnored?: boolean,
): void {
  if (pageIds.length === 0) return;
  const targetSet = new Set(pageIds);
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const targetPages = ocr.project.pages.filter((p) => targetSet.has(p.id));
  if (targetPages.length === 0) return;
  const nextIgnored =
    forceIgnored !== undefined ? forceIgnored : !targetPages.every((p) => p.ignored);

  commitProjectEdit(
    ctx,
    (project) => {
      let changed = false;
      const pages = project.pages.map((page) => {
        if (!targetSet.has(page.id) || page.ignored === nextIgnored) return page;
        changed = true;
        return { ...page, ignored: nextIgnored };
      });
      return changed ? { ...project, pages } : null;
    },
    {
      label: ctx.t(
        nextIgnored ? 'ocrEditor.pages.context.ignore' : 'ocrEditor.pages.context.unignore',
      ),
    },
  );
}

/** Clears areas across `pageIds` in one undo step, prompting when user-edited text would be lost. */
export async function clearAreasForPageIds(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageIds: readonly string[],
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || pageIds.length === 0) return false;
  const preview = clearAreasOnPages(ocr.project, pageIds);
  if (preview.removedCount === 0) return false;

  if (preview.hadEditedText) {
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.clearEditedConfirmText', { count: preview.editedAreaCount }),
      caption: ctx.t('ocrEditor.dialogs.clearEditedConfirmCaption'),
      buttons: 'yesNo',
      icon: 'warning',
      defaultButton: 'no',
      testId: 'ocr-clear-edited-confirm',
    });
    if (answer !== 'yes') return false;
  }

  const targetSet = new Set(pageIds);
  let bumpedCoverPage: string | null = null;
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const cleared = clearAreasOnPages(project, pageIds);
      if (cleared.removedCount === 0) return null;
      bumpedCoverPage = cleared.clearedCoverPageId;
      return cleared.project;
    },
    {
      label: ctx.t('ocrEditor.toolbar.clear'),
      selectedAreaId: targetSet.has(ocr.activePageId) ? null : undefined,
      bumpedPages: preview.clearedCoverPageId ? [preview.clearedCoverPageId] : [],
    },
  );
  if (changed && bumpedCoverPage) {
    await flushAndBumpPages(ctx, [bumpedCoverPage]);
  }
  return changed;
}

export async function clearPageAreas(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
): Promise<void> {
  await clearAreasForPageIds(ctx, [pageId]);
}

export async function rotatePages(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageIds: readonly string[],
  deltaCw: 90 | 180 | 270,
): Promise<void> {
  if (pageIds.length === 0) return;
  const targetSet = new Set(pageIds);
  const changedIds: string[] = [];
  const remap = deltaCw === 90 ? rotateArea90Cw : deltaCw === 270 ? rotateArea90Ccw : rotateArea180;

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      let modified = false;
      const pages = project.pages.map((page) => {
        if (!targetSet.has(page.id)) return page;
        modified = true;
        changedIds.push(page.id);
        const nextRot = ((page.transform.rotationCw + deltaCw) % 360) as OcrPageRotationCw;
        return {
          ...page,
          transform: { ...page.transform, rotationCw: nextRot },
          areas: page.areas.map(remap),
        };
      });
      return modified ? { ...project, pages } : null;
    },
    {
      label: ctx.t(
        deltaCw === 90
          ? 'menu.ocr.rotateCw'
          : deltaCw === 270
            ? 'menu.ocr.rotateCcw'
            : 'menu.ocr.rotate180',
      ),
      bumpedPages: pageIds,
    },
  );
  if (changed && changedIds.length > 0) {
    await flushAndBumpPages(ctx, changedIds);
  }
}

export async function rotatePage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  deltaCw: 90 | 180 | 270,
): Promise<void> {
  await rotatePages(ctx, [pageId], deltaCw);
}

/** Manual straighten angle update (`-15°..+15°`, non-destructive, marks recognitions stale). */
export function setPageSkewDeg(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  rawDeg: number,
  immediate = false,
): void {
  const clamped = Math.round(clampNumber(rawDeg, -15, 15) * 10) / 10;
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      if (Math.abs(page.transform.skewDeg - clamped) < 0.05) return null;
      const pages = project.pages.slice();
      pages[idx] = {
        ...page,
        transform: { ...page.transform, skewDeg: clamped },
        areas: markPageRecognitionsStale(page.areas),
      };
      return { ...project, pages };
    },
    {
      label: ctx.t('ocrEditor.toolbar.deskew'),
      bumpedPages: [pageId],
      coalesceKey: `skew:${pageId}`,
    },
  );
  if (!changed) return;
  if (immediate) {
    void flushAndBumpPages(ctx, [pageId]).catch(() => undefined);
  } else {
    scheduleFlushAndBumpPages(ctx, [pageId]);
  }
}

/** Non-destructively crops one edge across `pageIds` at relative cut position `cutRatio`, remapping areas. */
export async function cropPagesAtCut(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageIds: readonly string[],
  edge: 'left' | 'right' | 'top' | 'bottom',
  cutRatio: number,
): Promise<void> {
  if (pageIds.length === 0) return;
  const ratio = clampNumber(cutRatio, 0.02, 0.98);
  const targetSet = new Set(pageIds);
  const changedIds: string[] = [];

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      let modified = false;
      let nextCover = project.cover;
      const pages = project.pages.map((page) => {
        if (!targetSet.has(page.id)) return page;
        const c = page.transform.crop;
        const w0 = Math.max(0.15, 1 - c.left - c.right);
        const h0 = Math.max(0.15, 1 - c.top - c.bottom);
        const nextCrop: OcrCropMargins = { ...c };
        const deltaCrop: OcrCropMargins = { left: 0, top: 0, right: 0, bottom: 0 };

        if (edge === 'left') {
          const targetLeft = clampNumber(
            c.left + ratio * w0,
            c.left,
            Math.min(0.8, 0.849 - c.right),
          );
          const delta = (targetLeft - c.left) / w0;
          if (delta < 0.005) return page;
          nextCrop.left = targetLeft;
          deltaCrop.left = delta;
        } else if (edge === 'right') {
          const trim = 1 - ratio;
          const targetRight = clampNumber(
            c.right + trim * w0,
            c.right,
            Math.min(0.8, 0.849 - c.left),
          );
          const delta = (targetRight - c.right) / w0;
          if (delta < 0.005) return page;
          nextCrop.right = targetRight;
          deltaCrop.right = delta;
        } else if (edge === 'top') {
          const targetTop = clampNumber(c.top + ratio * h0, c.top, Math.min(0.8, 0.849 - c.bottom));
          const delta = (targetTop - c.top) / h0;
          if (delta < 0.005) return page;
          nextCrop.top = targetTop;
          deltaCrop.top = delta;
        } else {
          const trim = 1 - ratio;
          const targetBottom = clampNumber(
            c.bottom + trim * h0,
            c.bottom,
            Math.min(0.8, 0.849 - c.top),
          );
          const delta = (targetBottom - c.bottom) / h0;
          if (delta < 0.005) return page;
          nextCrop.bottom = targetBottom;
          deltaCrop.bottom = delta;
        }

        const remapped = cropAreas(page.areas, deltaCrop, nextCover, page.id);
        nextCover = remapped.cover;
        modified = true;
        changedIds.push(page.id);
        return {
          ...page,
          transform: { ...page.transform, crop: nextCrop },
          areas: remapped.areas,
        };
      });
      return modified ? { ...project, pages, cover: nextCover } : null;
    },
    {
      label: ctx.t(
        edge === 'left'
          ? 'ocrEditor.cutBar.cropLeft'
          : edge === 'right'
            ? 'ocrEditor.cutBar.cropRight'
            : edge === 'top'
              ? 'ocrEditor.cutBar.cropTop'
              : 'ocrEditor.cutBar.cropBottom',
      ),
      bumpedPages: pageIds,
    },
  );
  if (changed && changedIds.length > 0) {
    await flushAndBumpPages(ctx, changedIds);
  }
}

export async function resetPagesTransforms(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageIds: readonly string[],
): Promise<void> {
  if (pageIds.length === 0) return;
  const targetSet = new Set(pageIds);
  const changedIds: string[] = [];
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      let modified = false;
      const pages = project.pages.map((page) => {
        if (!targetSet.has(page.id)) return page;
        modified = true;
        changedIds.push(page.id);
        return {
          ...page,
          transform: {
            rotationCw: 0 as OcrPageRotationCw,
            skewDeg: 0,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
          cleanup: { ...DEFAULT_CLEANUP },
          areas: markPageRecognitionsStale(page.areas),
        };
      });
      return modified ? { ...project, pages } : null;
    },
    {
      label: ctx.t('menu.ocr.resetPageTransforms'),
      bumpedPages: pageIds,
    },
  );
  if (changed && changedIds.length > 0) {
    await flushAndBumpPages(ctx, changedIds);
  }
}

export async function resetPageTransforms(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
): Promise<void> {
  await resetPagesTransforms(ctx, [pageId]);
}

export async function splitPages(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageRatios: ReadonlyMap<string, number>,
  mode: 'verticalLr' | 'verticalRl' | 'horizontal',
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || pageRatios.size === 0) return;

  const orientation = mode === 'horizontal' ? 'horizontal' : 'vertical';
  const firstKind: OcrPageSplitKind =
    mode === 'verticalLr'
      ? 'verticalLeft'
      : mode === 'verticalRl'
        ? 'verticalRight'
        : 'horizontalTop';
  const secondKind: OcrPageSplitKind =
    mode === 'verticalLr'
      ? 'verticalRight'
      : mode === 'verticalRl'
        ? 'verticalLeft'
        : 'horizontalBottom';

  const newHalfIds: string[] = [];
  let nextActiveId = ocr.activePageId;
  let nextSelectedIds = ocr.selectedPageIds;

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const usedPageIds = new Set(project.pages.map((p) => p.id));
      const nextAreaIdGen = createProjectAreaIdGenerator(project);
      let nextCover = project.cover;
      let modified = false;
      const nextPages: OcrLogicalPage[] = [];

      for (const page of project.pages) {
        const requestedRatio = pageRatios.get(page.id);
        if (requestedRatio === undefined || page.split.kind !== 'none') {
          nextPages.push(page);
          continue;
        }
        const splitRatio = clampNumber(requestedRatio, 0.15, 0.85);
        const [idA, idB] = nextSplitPageIds(usedPageIds, page.id);
        const { first, second } = splitAreas(page.areas, orientation, splitRatio, nextAreaIdGen);
        const firstAreas = mode === 'verticalRl' ? second : first;
        const secondAreas = mode === 'verticalRl' ? first : second;

        const makeHalf = (
          id: string,
          kind: OcrPageSplitKind,
          areas: OcrPageArea[],
        ): OcrLogicalPage => ({
          ...page,
          id,
          split: { kind, ratio: splitRatio },
          transform: {
            rotationCw: page.transform.rotationCw,
            skewDeg: 0,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
          areas,
        });

        const halfA = makeHalf(idA, firstKind, firstAreas);
        const halfB = makeHalf(idB, secondKind, secondAreas);
        nextPages.push(halfA, halfB);
        newHalfIds.push(idA, idB);
        modified = true;

        if (page.id === ocr.activePageId) {
          nextActiveId = idA;
          nextSelectedIds = [idA];
        }

        if (nextCover && nextCover.pageId === page.id) {
          if (nextCover.kind === 'page') {
            nextCover = { ...nextCover, pageId: idA };
          } else if (nextCover.areaId) {
            if (halfA.areas.some((a) => a.id === nextCover!.areaId)) {
              nextCover = { ...nextCover, pageId: idA };
            } else if (halfB.areas.some((a) => a.id === nextCover!.areaId)) {
              nextCover = { ...nextCover, pageId: idB };
            } else {
              nextCover = null;
            }
          }
        }
      }

      return modified ? { ...project, pages: nextPages, cover: nextCover } : null;
    },
    {
      label: ctx.t('menu.ocr.splitPage'),
      activePageId: nextActiveId,
      selectedPageIds: nextSelectedIds,
      selectedAreaId: null,
      bumpedPages: newHalfIds,
    },
  );
  if (changed && newHalfIds.length > 0) {
    await flushAndBumpPages(ctx, newHalfIds);
  }
}

export async function splitPage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  mode: 'verticalLr' | 'verticalRl' | 'horizontal',
  ratio = 0.5,
): Promise<void> {
  await splitPages(ctx, new Map([[pageId, ratio]]), mode);
}

function complementarySplitKind(kind: OcrPageSplitKind): OcrPageSplitKind | null {
  switch (kind) {
    case 'verticalLeft':
      return 'verticalRight';
    case 'verticalRight':
      return 'verticalLeft';
    case 'horizontalTop':
      return 'horizontalBottom';
    case 'horizontalBottom':
      return 'horizontalTop';
    default:
      return null;
  }
}

export async function unsplitPage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const idx = ocr.project.pages.findIndex((p) => p.id === pageId);
  if (idx < 0) return;
  const page = ocr.project.pages[idx]!;
  const complement = complementarySplitKind(page.split.kind);
  if (!complement) return;

  const nextSib = ocr.project.pages[idx + 1];
  const prevSib = ocr.project.pages[idx - 1];
  const sameSource = (other: OcrLogicalPage | undefined): boolean =>
    Boolean(
      other &&
      (other.sourceId ?? '') === (page.sourceId ?? '') &&
      other.sourcePage === page.sourcePage &&
      other.split.kind === complement,
    );
  const pairStart = sameSource(nextSib) ? idx : sameSource(prevSib) ? idx - 1 : -1;
  if (pairStart < 0) return;

  const first = ocr.project.pages[pairStart]!;
  const mergedId = first.id.replace(/[ab]$/, '') || `lp_${first.sourcePage}`;
  const finalId = ocr.project.pages.some(
    (p, i) => i !== pairStart && i !== pairStart + 1 && p.id === mergedId,
  )
    ? first.id
    : mergedId;

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const a = project.pages[pairStart];
      const b = project.pages[pairStart + 1];
      if (!a || !b || a.split.kind === 'none' || b.split.kind === 'none') return null;

      const mergedAreas = unsplitAreas(a.areas, a.split.kind, b.areas, b.split.kind, a.split.ratio);
      const merged: OcrLogicalPage = {
        ...a,
        id: finalId,
        split: { kind: 'none', ratio: 0.5 },
        transform: {
          rotationCw: a.transform.rotationCw,
          skewDeg: 0,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        areas: mergedAreas,
      };
      const pages = [
        ...project.pages.slice(0, pairStart),
        merged,
        ...project.pages.slice(pairStart + 2),
      ];
      let cover = project.cover;
      if (cover && (cover.pageId === a.id || cover.pageId === b.id)) {
        cover = { ...cover, pageId: finalId };
      }
      return { ...project, pages, cover };
    },
    {
      label: ctx.t('menu.ocr.unsplitPage'),
      activePageId: finalId,
      selectedPageIds: [finalId],
      selectedAreaId: null,
      bumpedPages: [finalId],
    },
  );
  if (changed) {
    await flushAndBumpPages(ctx, [finalId]);
  }
}

/** Applies a Manual Cut tool's current relative line across a user-chosen page scope (T063/T064). */
export async function runCutScopeAction(
  ctx: CommandContext,
  orientation: 'vertical' | 'horizontal',
  ratio: number,
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  const options =
    orientation === 'vertical'
      ? [
          {
            value: 'splitLr',
            label: ctx.t('ocrEditor.cutBar.splitLr'),
            testId: 'ocr-cut-scope-split-lr',
          },
          {
            value: 'splitRl',
            label: ctx.t('ocrEditor.cutBar.splitRl'),
            testId: 'ocr-cut-scope-split-rl',
          },
          {
            value: 'cropLeft',
            label: ctx.t('ocrEditor.cutBar.cropLeft'),
            testId: 'ocr-cut-scope-crop-left',
          },
          {
            value: 'cropRight',
            label: ctx.t('ocrEditor.cutBar.cropRight'),
            testId: 'ocr-cut-scope-crop-right',
          },
        ]
      : [
          {
            value: 'splitTb',
            label: ctx.t('ocrEditor.cutBar.splitTb'),
            testId: 'ocr-cut-scope-split-tb',
          },
          {
            value: 'cropTop',
            label: ctx.t('ocrEditor.cutBar.cropTop'),
            testId: 'ocr-cut-scope-crop-top',
          },
          {
            value: 'cropBottom',
            label: ctx.t('ocrEditor.cutBar.cropBottom'),
            testId: 'ocr-cut-scope-crop-bottom',
          },
        ];

  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.cutBar.applyScope'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'all',
    radioGroup: {
      id: 'cutAction',
      defaultValue: options[0]!.value,
      options,
    },
  });
  if (!choice) return false;

  const targetPages = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
  );
  if (targetPages.length === 0) return false;
  const ids = targetPages.map((p) => p.id);

  switch (choice.radioValue) {
    case 'splitLr':
    case 'splitRl':
    case 'splitTb': {
      const ratios = new Map<string, number>();
      for (const page of targetPages) {
        if (page.split.kind === 'none') ratios.set(page.id, ratio);
      }
      if (ratios.size === 0) return false;
      const mode =
        choice.radioValue === 'splitLr'
          ? 'verticalLr'
          : choice.radioValue === 'splitRl'
            ? 'verticalRl'
            : 'horizontal';
      await splitPages(ctx, ratios, mode);
      return true;
    }
    case 'cropLeft':
      await cropPagesAtCut(ctx, ids, 'left', ratio);
      return true;
    case 'cropRight':
      await cropPagesAtCut(ctx, ids, 'right', ratio);
      return true;
    case 'cropTop':
      await cropPagesAtCut(ctx, ids, 'top', ratio);
      return true;
    case 'cropBottom':
      await cropPagesAtCut(ctx, ids, 'bottom', ratio);
      return true;
    default:
      return false;
  }
}

/* ------------------------------------------------------------------------ */
/* Scan Cleanup filters (US8, T068 & T069)                                  */
/* ------------------------------------------------------------------------ */

export function updatePageCleanup(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  patch: Partial<OcrScanCleanup>,
  immediate = true,
): void {
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const nextCleanup: OcrScanCleanup = {
        backgroundNorm: patch.backgroundNorm ?? page.cleanup.backgroundNorm,
        despeckle: patch.despeckle ?? page.cleanup.despeckle,
        brightness: Math.round(clampNumber(patch.brightness ?? page.cleanup.brightness, -50, 50)),
        contrast: Math.round(clampNumber(patch.contrast ?? page.cleanup.contrast, -50, 50)),
        invert: patch.invert ?? page.cleanup.invert,
      };
      if (
        nextCleanup.backgroundNorm === page.cleanup.backgroundNorm &&
        nextCleanup.despeckle === page.cleanup.despeckle &&
        nextCleanup.brightness === page.cleanup.brightness &&
        nextCleanup.contrast === page.cleanup.contrast &&
        nextCleanup.invert === page.cleanup.invert
      ) {
        return null;
      }
      const pages = project.pages.slice();
      pages[idx] = {
        ...page,
        cleanup: nextCleanup,
        areas: markPageRecognitionsStale(page.areas),
      };
      return { ...project, pages };
    },
    {
      label: ctx.t('ocrEditor.cleanupPopover.title'),
      bumpedPages: [pageId],
      coalesceKey: immediate ? undefined : `cleanup:${pageId}`,
    },
  );
  if (!changed) return;
  if (immediate) {
    void flushAndBumpPages(ctx, [pageId]).catch(() => undefined);
  } else {
    scheduleFlushAndBumpPages(ctx, [pageId]);
  }
}

export async function applyCleanupToPages(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageIds: readonly string[],
  cleanup: OcrScanCleanup,
): Promise<void> {
  if (pageIds.length === 0) return;
  const targetSet = new Set(pageIds);
  const changedIds: string[] = [];
  const normalized: OcrScanCleanup = {
    backgroundNorm: Boolean(cleanup.backgroundNorm),
    despeckle: Boolean(cleanup.despeckle),
    brightness: Math.round(clampNumber(cleanup.brightness, -50, 50)),
    contrast: Math.round(clampNumber(cleanup.contrast, -50, 50)),
    invert: Boolean(cleanup.invert),
  };

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      let modified = false;
      const pages = project.pages.map((page) => {
        if (!targetSet.has(page.id)) return page;
        modified = true;
        changedIds.push(page.id);
        return {
          ...page,
          cleanup: { ...normalized },
          areas: markPageRecognitionsStale(page.areas),
        };
      });
      return modified ? { ...project, pages } : null;
    },
    {
      label: ctx.t('ocrEditor.cleanupPopover.title'),
      bumpedPages: pageIds,
    },
  );
  if (changed && changedIds.length > 0) {
    await flushAndBumpPages(ctx, changedIds);
  }
}

export async function resetPageCleanup(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
): Promise<void> {
  await applyCleanupToPages(ctx, [pageId], DEFAULT_CLEANUP);
}

/* ------------------------------------------------------------------------ */
/* Single-area & scoped recognition, embedded text & uncertain navigation   */
/* ------------------------------------------------------------------------ */

async function ensureLanguagesInstalled(
  ctx: CommandContext,
  languages: readonly string[],
): Promise<boolean> {
  const explicit = [...new Set(languages.filter((lang) => lang && lang !== 'auto'))];
  if (explicit.length === 0) return true;
  const packsStore = await ensureInstalledPacksLoaded(ctx.rpc, ctx.store);
  if (!packsStore.loaded) return true;
  const installed = new Set(packsStore.packs.map((p) => p.code));
  const missing = explicit.find((code) => !installed.has(code));
  if (!missing) return true;
  await ctx.dialogs.showMessage({
    text: ctx.t('ocrEditor.errors.missingLanguagePack', { code: missing }),
    caption: ctx.t('dialog.error.caption'),
    icon: 'warning',
    testId: 'ocr-missing-language-pack',
  });
  return false;
}

async function confirmOverwriteEditedText(ctx: CommandContext): Promise<boolean> {
  const answer = await ctx.dialogs.showMessage({
    text: ctx.t('ocrEditor.dialogs.reRecognizeConfirmText'),
    caption: ctx.t('ocrEditor.dialogs.reRecognizeConfirmCaption'),
    buttons: 'yesNo',
    icon: 'warning',
    defaultButton: 'no',
    testId: 'ocr-rerecognize-confirm',
  });
  return answer === 'yes';
}

export async function recognizeArea(
  ctx: CommandContext,
  pageId: string,
  areaId: string,
  opts: { reRecognize?: boolean } = {},
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;
  const page = ocr.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!page || !area || (area.type !== 'text' && area.type !== 'notes')) return false;

  // Never silently overwrite manually edited text (FR-023, T041).
  if (area.recognition?.userEdited) {
    if (!(await confirmOverwriteEditedText(ctx))) return false;
  }

  if (!(await ensureLanguagesInstalled(ctx, [area.language]))) return false;

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(
    ctx.t('ocrEditor.progress.recognizing', { done: 0, total: 1 }),
    () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    },
  );
  try {
    const result = await rpc.runJob(
      'ocrProject.recognizeArea',
      { sessionId: ocr.sessionId, pageId, areaId },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          if (progress.total > 0) modal.progress(progress.done, progress.total);
        },
      },
    );
    commitProjectEdit(
      ctx,
      (project) => {
        const idx = project.pages.findIndex((p) => p.id === pageId);
        if (idx < 0) return null;
        const p = project.pages[idx]!;
        const areas = p.areas.map((a) =>
          a.id === areaId ? { ...a, recognition: result.recognition } : a,
        );
        const pages = project.pages.slice();
        pages[idx] = { ...p, areas };
        return { ...project, pages };
      },
      {
        label: ctx.t(
          opts.reRecognize
            ? 'ocrEditor.area.context.reRecognize'
            : 'ocrEditor.area.context.recognize',
        ),
      },
    );
    return true;
  } catch (error) {
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return false;
    }
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.recognizeFailed', { reason: errorMessage(error) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-recognize-failed',
    });
    return false;
  } finally {
    modal.end();
  }
}

/**
 * Counts Text/Notes areas on `page` that are either unrecognized or stale without manual user edits
 * (the exact set recognized by the Verification Pane's "Recognize All" action).
 */
export function countPendingRecognitionAreas(
  page: OcrLogicalPage | null,
  fullCoverPageId: string | null,
): number {
  if (!page || page.ignored || (fullCoverPageId && page.id === fullCoverPageId)) return 0;
  let count = 0;
  for (const area of page.areas) {
    if (area.type !== 'text' && area.type !== 'notes') continue;
    if (area.recognition === null || (area.recognition.stale && !area.recognition.userEdited)) {
      count += 1;
    }
  }
  return count;
}

export async function recognizePendingOnPage(ctx: CommandContext, pageId: string): Promise<number> {
  return recognizePages(ctx, [pageId], false, { includeStale: true });
}

export async function recognizePages(
  ctx: CommandContext,
  pageIds: readonly string[],
  overwriteExisting = false,
  options?: { includeStale?: boolean },
): Promise<number> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || pageIds.length === 0) return 0;

  const includeStale = options?.includeStale === true;
  const targetPageSet = new Set(pageIds);
  const fullCoverId = fullCoverPageIdOf(ocr.project);
  const targets: { pageId: string; areaId: string }[] = [];
  const languages: string[] = [];
  let hasEditedTarget = false;

  for (const page of ocr.project.pages) {
    if (!targetPageSet.has(page.id) || page.ignored || (fullCoverId && page.id === fullCoverId)) {
      continue;
    }
    const orderedTextual = page.areas
      .filter((a) => a.type === 'text' || a.type === 'notes')
      .sort((a, b) => a.order - b.order);
    for (const area of orderedTextual) {
      if (!overwriteExisting) {
        if (area.recognition !== null) {
          if (!(includeStale && area.recognition.stale && !area.recognition.userEdited)) {
            continue;
          }
        }
      }
      if (area.recognition?.userEdited) hasEditedTarget = true;
      targets.push({ pageId: page.id, areaId: area.id });
      languages.push(area.language);
    }
  }

  if (targets.length === 0) return 0;

  if (hasEditedTarget) {
    if (!(await confirmOverwriteEditedText(ctx))) return 0;
  }

  if (!(await ensureLanguagesInstalled(ctx, languages))) return 0;

  await flushSyncState(ctx);
  wireUndoReplay(ctx);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  const before = undoCtrl.capture();

  let jobId: string | null = null;
  let cancelled = false;
  let completedCount = 0;

  const applyCompleted = (pageId: string, areaId: string, recognition: OcrAreaRecognition) => {
    completedCount += 1;
    actions.updateOcrState(ctx.store, (prev) => {
      const idx = prev.project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return prev;
      const page = prev.project.pages[idx]!;
      const areas = page.areas.map((a) => {
        if (a.id !== areaId) return a;
        if (!overwriteExisting && a.recognition?.userEdited) return a;
        return { ...a, recognition };
      });
      const pages = prev.project.pages.slice();
      pages[idx] = { ...page, areas };
      return {
        ...prev,
        modified: true,
        project: { ...prev.project, pages },
      };
    });
  };

  const modal = startModalJob(
    ctx.t('ocrEditor.progress.recognizing', { done: 0, total: targets.length }),
    () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    },
  );

  try {
    await rpc.runJob(
      'ocrProject.recognizeScope',
      {
        sessionId: ocr.sessionId,
        targets,
        overwriteExisting,
      },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          const total = progress.total > 0 ? progress.total : targets.length;
          modal.progress(
            progress.done,
            total,
            ctx.t('ocrEditor.progress.recognizing', { done: progress.done, total }),
          );
          if (progress.completed) {
            applyCompleted(
              progress.completed.pageId,
              progress.completed.areaId,
              progress.completed.recognition,
            );
          }
        },
      },
    );
  } catch (error) {
    if (!cancelled && !(error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      await ctx.dialogs.showMessage({
        text: ctx.t('ocrEditor.errors.recognizeFailed', { reason: errorMessage(error) }),
        caption: ctx.t('dialog.error.caption'),
        icon: 'error',
        testId: 'ocr-recognize-failed',
      });
    }
  } finally {
    modal.end();
    if (completedCount > 0 && before) {
      const after = undoCtrl.capture();
      if (after) {
        undoCtrl.record(ctx.t('ocrEditor.toolbar.recognize'), before, after, []);
      }
      scheduleSyncState(ctx);
    }
  }

  return completedCount;
}

/**
 * Fetches the PDF's embedded text layer for a single area strictly for read-only inspection
 * without mutating either the UI store or the core session snapshot.
 */
export async function previewEmbeddedText(
  ctx: Pick<CommandContext, 'store' | 'rpc'>,
  pageId: string,
  areaId: string,
): Promise<{ available: boolean; recognition: OcrAreaRecognition | null }> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return { available: false, recognition: null };
  const page = ocr.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!page || !area || !page.hasEmbeddedText) {
    return { available: false, recognition: null };
  }
  await flushSyncState(ctx);
  const result = await rpc.runJob('ocrProject.extractEmbeddedText', {
    sessionId: ocr.sessionId,
    pageId,
    areaId,
    previewOnly: true,
  });
  if (!result.available || !result.recognition) {
    return { available: false, recognition: null };
  }
  return { available: true, recognition: result.recognition };
}

/**
 * Copies embedded PDF text into the editable recognition buffer for an area (confirming first if
 * manually edited text would be overwritten), recorded as one atomic Undo step.
 */
export async function applyEmbeddedTextToArea(
  ctx: CommandContext,
  pageId: string,
  areaId: string,
  preloaded?: OcrAreaRecognition | null,
): Promise<boolean> {
  if (!preloaded) {
    return extractEmbeddedText(ctx, pageId, areaId);
  }
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  const page = ocr.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!page || !area || (area.type !== 'text' && area.type !== 'notes')) return false;
  if (area.recognition?.userEdited) {
    if (!(await confirmOverwriteEditedText(ctx))) return false;
  }
  commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const p = project.pages[idx]!;
      const areas = p.areas.map((a) => (a.id === areaId ? { ...a, recognition: preloaded } : a));
      const pages = project.pages.slice();
      pages[idx] = { ...p, areas };
      return { ...project, pages };
    },
    { label: ctx.t('ocrEditor.verification.copyEmbedded') },
  );
  return true;
}

export async function extractEmbeddedText(
  ctx: CommandContext,
  pageId: string,
  areaId: string,
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;
  const page = ocr.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!page || !area || (area.type !== 'text' && area.type !== 'notes')) return false;
  if (!page.hasEmbeddedText) {
    actions.setStatusMessage(ctx.store, ctx.t('ocrEditor.errors.noEmbeddedText'));
    return false;
  }

  if (area.recognition?.userEdited) {
    if (!(await confirmOverwriteEditedText(ctx))) return false;
  }

  await flushSyncState(ctx);
  try {
    const result = await rpc.runJob('ocrProject.extractEmbeddedText', {
      sessionId: ocr.sessionId,
      pageId,
      areaId,
    });
    if (!result.available || !result.recognition) {
      actions.setStatusMessage(ctx.store, ctx.t('ocrEditor.errors.noEmbeddedText'));
      return false;
    }
    const recognition = result.recognition;
    commitProjectEdit(
      ctx,
      (project) => {
        const idx = project.pages.findIndex((p) => p.id === pageId);
        if (idx < 0) return null;
        const p = project.pages[idx]!;
        const areas = p.areas.map((a) => (a.id === areaId ? { ...a, recognition } : a));
        const pages = project.pages.slice();
        pages[idx] = { ...p, areas };
        return { ...project, pages };
      },
      { label: ctx.t('ocrEditor.area.context.extractEmbedded') },
    );
    return true;
  } catch (error) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.recognizeFailed', { reason: errorMessage(error) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-extract-failed',
    });
    return false;
  }
}

/**
 * Steps to the next low-confidence word (`conf < 75`) across Text/Notes areas in reading order
 * on the current page and then subsequent non-ignored pages (wrapping around cleanly), opening
 * the Verification Pane and emitting focus+selection coordinates (T040/T041).
 */
export function jumpToNextUncertainWord(ctx: Pick<CommandContext, 'store' | 't'>): boolean {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  const pages = ocr.project.pages;
  const fullCoverId = fullCoverPageIdOf(ocr.project);

  interface UncertainEntry {
    pageIndex: number;
    pageId: string;
    areaId: string;
    areaOrder: number;
    start: number;
    end: number;
  }

  const all: UncertainEntry[] = [];
  for (let pIdx = 0; pIdx < pages.length; pIdx += 1) {
    const page = pages[pIdx]!;
    if (page.ignored || (fullCoverId && page.id === fullCoverId)) continue;
    const textual = page.areas
      .filter((a) => a.type === 'text' || a.type === 'notes')
      .sort((a, b) => a.order - b.order);
    for (const area of textual) {
      const words = area.recognition?.uncertainWords;
      if (!words || words.length === 0) continue;
      for (const word of words) {
        if (word.end > word.start) {
          all.push({
            pageIndex: pIdx,
            pageId: page.id,
            areaId: area.id,
            areaOrder: area.order,
            start: word.start,
            end: word.end,
          });
        }
      }
    }
  }

  if (all.length === 0) {
    actions.setStatusMessage(ctx.store, ctx.t('ocrEditor.verification.noUncertainLeft'));
    return false;
  }

  const last = getLastUncertainFocus(ctx.store);
  const activePageIdx = Math.max(
    0,
    pages.findIndex((p) => p.id === ocr.activePageId),
  );
  const activeArea = selectedOcrArea(ocr);

  let chosen: UncertainEntry | undefined;
  if (last && last.pageId === ocr.activePageId && last.areaId === ocr.selectedAreaId) {
    const lastIdx = all.findIndex(
      (item) =>
        item.pageId === last.pageId &&
        item.areaId === last.areaId &&
        item.start === last.start &&
        item.end === last.end,
    );
    if (lastIdx >= 0) {
      chosen = all[(lastIdx + 1) % all.length];
    } else {
      chosen =
        all.find(
          (item) =>
            item.pageIndex > activePageIdx ||
            (item.pageIndex === activePageIdx &&
              (item.areaOrder > (activeArea?.order ?? 0) ||
                (item.areaId === last.areaId && item.start > last.start))),
        ) ?? all[0];
    }
  } else {
    chosen =
      all.find(
        (item) =>
          item.pageIndex > activePageIdx ||
          (item.pageIndex === activePageIdx && item.areaOrder >= (activeArea?.order ?? 1)),
      ) ?? all[0];
  }

  if (!chosen) return false;
  if (ocr.verificationDock === 'hidden') {
    toggleVerificationDock(ctx.store, 'side');
  }
  if (ocr.activePageId !== chosen.pageId) {
    selectPage(ctx.store, chosen.pageId);
  }
  selectArea(ctx.store, chosen.areaId);
  emitUncertainFocus(ctx.store, chosen.pageId, chosen.areaId, chosen.start, chosen.end);
  return true;
}

/* ------------------------------------------------------------------------ */
/* Auto-Analyze Layout helpers (US8, T068 & T069)                           */
/* ------------------------------------------------------------------------ */

async function analyzePagesDirect(
  ctx: CommandContext,
  pageIds: readonly string[],
  markHeadersFootersIgnored: boolean,
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || pageIds.length === 0) return false;

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(
    ctx.t('ocrEditor.progress.analyzing', { done: 0, total: pageIds.length }),
    () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    },
  );

  try {
    const result = await rpc.runJob(
      'ocrProject.analyzeLayout',
      {
        sessionId: ocr.sessionId,
        pageIds: [...pageIds],
        markHeadersFootersIgnored,
      },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          const total = progress.total > 0 ? progress.total : pageIds.length;
          modal.progress(
            progress.done,
            total,
            ctx.t('ocrEditor.progress.analyzing', { done: progress.done, total }),
          );
        },
      },
    );

    const byPage = new Map<string, OcrPageArea[]>();
    for (const item of result.pages) {
      byPage.set(item.pageId, item.areas);
    }
    if (byPage.size === 0) return false;

    let clearedCoverPage: string | null = null;
    const changed = commitProjectEdit(
      ctx,
      (project) => {
        const nextId = createProjectAreaIdGenerator(project);
        let nextCover = project.cover;
        let modified = false;

        const pages = project.pages.map((page) => {
          const detected = byPage.get(page.id);
          if (!detected) return page;
          modified = true;
          // Strictly enforce FR-013a: Auto-Analyze NEVER auto-tags Section Title.
          const sanitized: OcrPageArea[] = detected.map((area) => {
            const isTextual = area.type === 'text' || area.type === 'notes';
            return {
              ...area,
              id: nextId(),
              rect: clampRect(area.rect),
              sectionTitle: false,
              language: isTextual ? area.language.trim() || 'auto' : '',
              applyPageCleanup: area.type === 'image' ? Boolean(area.applyPageCleanup) : false,
              recognition: null,
            };
          });
          if (nextCover?.kind === 'area' && nextCover.pageId === page.id) {
            clearedCoverPage = page.id;
            nextCover = null;
          }
          return {
            ...page,
            areas: reindexReadingOrder(sanitized),
          };
        });
        return modified ? { ...project, pages, cover: nextCover } : null;
      },
      {
        label: ctx.t('menu.ocr.analyzeLayout'),
        selectedAreaId: byPage.has(ocr.activePageId) ? null : undefined,
      },
    );
    if (changed) {
      if (byPage.has(ocr.activePageId)) {
        const refreshedPage = activeOcrPage(ctx.store.getState().ocrState);
        if (refreshedPage && refreshedPage.areas.length > 0) {
          setActiveTool(ctx.store, 'select');
        }
      }
      await flushSyncState(ctx);
      if (clearedCoverPage) {
        bumpRenderRevisions(ctx.store, [clearedCoverPage]);
      }
    }
    return true;
  } catch (error) {
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return false;
    }
    actions.setStatusMessage(ctx.store, errorMessage(error));
    return false;
  } finally {
    modal.end();
  }
}

export async function analyzePagesWithConflictCheck(
  ctx: CommandContext,
  targetPages: readonly OcrLogicalPage[],
  markHeadersFootersIgnored = true,
): Promise<boolean> {
  if (targetPages.length === 0) return false;
  let finalPages = [...targetPages];
  const conflictPages = finalPages.filter((p) => p.areas.length > 0);
  if (conflictPages.length > 0) {
    const choice = await showOcrAutoAnalyzeConflictDialog(ctx.dialogs, conflictPages.length);
    if (choice === 'cancel') return false;
    if (choice === 'skip') {
      finalPages = finalPages.filter((p) => p.areas.length === 0);
    }
  }
  if (finalPages.length === 0) return false;
  return analyzePagesDirect(
    ctx,
    finalPages.map((p) => p.id),
    markHeadersFootersIgnored,
  );
}

/* ------------------------------------------------------------------------ */
/* Templates helpers (US6, T058 & T059)                                     */
/* ------------------------------------------------------------------------ */

export async function saveCurrentPageAsTemplate(
  ctx: CommandContext,
): Promise<OcrAreaTemplate | null> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  const page = activeOcrPage(ocr);
  if (!rpc || !ocr || !page || page.areas.length === 0) return null;

  const answer = await ctx.dialogs.showInput({
    caption: ctx.t('ocrEditor.templatesDialog.saveCurrentCaption'),
    prompt: ctx.t('ocrEditor.templatesDialog.saveCurrentPrompt'),
    buttons: 'okCancel',
    validate: (value) =>
      value.trim().length === 0 ? ctx.t('ocrEditor.templatesDialog.nameRequired') : null,
    testId: 'ocr-save-template-input',
  });
  if (answer.button !== 'ok') return null;
  const trimmedName = answer.value.trim();
  if (!trimmedName) return null;

  try {
    const listed = await rpc.call('ocrTemplates.list', {});
    const existing = (listed.templates ?? []).find(
      (tpl) => tpl.name.trim().toLowerCase() === trimmedName.toLowerCase(),
    );
    const id = existing?.id ?? `tpl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const template = captureTemplateFromPage(page, trimmedName, id);
    const saved = await rpc.call('ocrTemplates.save', { template });
    return saved.template;
  } catch (error) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.templateError', { reason: errorMessage(error) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-template-error',
    });
    return null;
  }
}

export function applyTemplateWithScope(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  template: OcrAreaTemplate,
  scope: OcrPageScope,
  mode: TemplateApplyMode,
): void {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const resolved = resolvePageScope(
    ocr.project.pages,
    scope,
    ocr.activePageId,
    ocr.selectedPageIds,
    {
      skipIgnored: true,
      skipFullCoverPageId: fullCoverPageIdOf(ocr.project),
    },
  );
  if (resolved.length === 0) return;

  const pageIds = resolved.map((p) => p.id);
  let bumpedCoverPage: string | null = null;
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const applied = applyTemplateToPages(project, template, pageIds, mode);
      if (applied.affectedPageIds.length === 0) return null;
      bumpedCoverPage = applied.clearedCoverPageId;
      return applied.project;
    },
    {
      label: ctx.t('ocrEditor.toolbar.templates'),
      selectedAreaId: pageIds.includes(ocr.activePageId) && mode === 'replace' ? null : undefined,
    },
  );
  if (changed && bumpedCoverPage) {
    void flushAndBumpPages(ctx, [bumpedCoverPage]).catch(() => undefined);
  }
}

/* ------------------------------------------------------------------------ */
/* Scoped preprocessing commands (US7, T064)                                */
/* ------------------------------------------------------------------------ */

export async function autoDeskewPages(
  ctx: CommandContext,
  pageIds: readonly string[],
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || pageIds.length === 0) return false;

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(
    ctx.t('ocrEditor.progress.preprocessing', { done: 0, total: pageIds.length }),
    () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    },
  );

  try {
    const res = await rpc.runJob(
      'ocrProject.autoDeskew',
      { sessionId: ocr.sessionId, pageIds: [...pageIds] },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          const total = progress.total > 0 ? progress.total : pageIds.length;
          modal.progress(
            progress.done,
            total,
            ctx.t('ocrEditor.progress.preprocessing', { done: progress.done, total }),
          );
        },
      },
    );
    const skewByPage = new Map<string, number>();
    for (const item of res.results) {
      skewByPage.set(item.pageId, Math.round(clampNumber(item.skewDeg, -15, 15) * 10) / 10);
    }
    if (skewByPage.size === 0) return false;
    const changedIds: string[] = [];
    const changed = commitProjectEdit(
      ctx,
      (project) => {
        let modified = false;
        const pages = project.pages.map((page) => {
          const nextSkew = skewByPage.get(page.id);
          if (nextSkew === undefined) return page;
          modified = true;
          changedIds.push(page.id);
          return {
            ...page,
            transform: { ...page.transform, skewDeg: nextSkew },
            areas: markPageRecognitionsStale(page.areas),
          };
        });
        return modified ? { ...project, pages } : null;
      },
      { label: ctx.t('menu.ocr.autoDeskew'), bumpedPages: [...skewByPage.keys()] },
    );
    if (changed && changedIds.length > 0) {
      await flushAndBumpPages(ctx, changedIds);
    }
    return changed;
  } catch (error) {
    if (!cancelled && !(error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      actions.setStatusMessage(ctx.store, errorMessage(error));
    }
    return false;
  } finally {
    modal.end();
  }
}

/* ------------------------------------------------------------------------ */
/* Top-level command entry points (wired from `features/ocr/index.ts`)      */
/* ------------------------------------------------------------------------ */

export async function runClearAreasCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.clear'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'current',
  });
  if (!choice) return;
  const resolved = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
  );
  await clearAreasForPageIds(
    ctx,
    resolved.map((p) => p.id),
  );
}

export async function runAnalyzeLayoutCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.analyze'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'current',
    checkboxes: [
      {
        id: 'markHeadersFooters',
        label: ctx.t('ocrEditor.scopeDialog.markHeadersFooters'),
        defaultChecked: true,
        testId: 'ocr-scope-mark-headers-footers',
      },
    ],
  });
  if (!choice) return;
  const resolved = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
    {
      skipIgnored: true,
      skipFullCoverPageId: fullCoverPageIdOf(ocr.project),
    },
  );
  await analyzePagesWithConflictCheck(ctx, resolved, Boolean(choice.checkboxes.markHeadersFooters));
}

export async function runRecognizeScopeCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.recognize'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'all',
    checkboxes: [
      {
        id: 'overwriteExisting',
        label: ctx.t('ocrEditor.scopeDialog.overwriteExisting'),
        defaultChecked: false,
        testId: 'ocr-scope-overwrite-existing',
      },
    ],
  });
  if (!choice) return;
  const resolved = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
    {
      skipIgnored: true,
      skipFullCoverPageId: fullCoverPageIdOf(ocr.project),
    },
  );
  await recognizePages(
    ctx,
    resolved.map((p) => p.id),
    Boolean(choice.checkboxes.overwriteExisting),
  );
}

export async function runSaveTemplateCommand(ctx: CommandContext): Promise<void> {
  await saveCurrentPageAsTemplate(ctx);
}

export async function runManageTemplatesCommand(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return;
  const packsStore = await ensureInstalledPacksLoaded(rpc, ctx.store);
  await showOcrTemplatesDialog(ctx.dialogs, {
    rpc,
    dialogs: ctx.dialogs,
    installedPacks: packsStore.packs,
    activePage: activeOcrPage(ocr),
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    totalPages: ocr.project.pages.length,
    selectedPageCount: ocr.selectedPageIds.length,
    onSaveCurrentPage: () => saveCurrentPageAsTemplate(ctx),
    onApplyTemplate: (template, scope, mode) => applyTemplateWithScope(ctx, template, scope, mode),
    onLoadToCurrentPage: (template) =>
      applyTemplateWithScope(ctx, template, { kind: 'current' }, 'replace'),
  });
}

export async function runAutoRotateCommand(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.rotateCw'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'current',
  });
  if (!choice) return;
  const resolved = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
  );
  if (resolved.length === 0) return;

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(
    ctx.t('ocrEditor.progress.preprocessing', { done: 0, total: resolved.length }),
    () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    },
  );

  try {
    const res = await rpc.runJob(
      'ocrProject.autoRotate',
      { sessionId: ocr.sessionId, pageIds: resolved.map((p) => p.id) },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          const total = progress.total > 0 ? progress.total : resolved.length;
          modal.progress(
            progress.done,
            total,
            ctx.t('ocrEditor.progress.preprocessing', { done: progress.done, total }),
          );
        },
      },
    );
    const deltaByPage = new Map<string, 90 | 180 | 270>();
    for (const item of res.results) {
      if (item.deltaCw === 90 || item.deltaCw === 180 || item.deltaCw === 270) {
        deltaByPage.set(item.pageId, item.deltaCw);
      }
    }
    if (deltaByPage.size === 0) return;

    const changedIds: string[] = [];
    const changed = commitProjectEdit(
      ctx,
      (project) => {
        let modified = false;
        const pages = project.pages.map((page) => {
          const delta = deltaByPage.get(page.id);
          if (!delta) return page;
          modified = true;
          changedIds.push(page.id);
          const nextRot = ((page.transform.rotationCw + delta) % 360) as OcrPageRotationCw;
          const remap =
            delta === 90 ? rotateArea90Cw : delta === 270 ? rotateArea90Ccw : rotateArea180;
          return {
            ...page,
            transform: { ...page.transform, rotationCw: nextRot },
            areas: page.areas.map(remap),
          };
        });
        return modified ? { ...project, pages } : null;
      },
      { label: ctx.t('menu.ocr.autoRotate'), bumpedPages: [...deltaByPage.keys()] },
    );
    if (changed && changedIds.length > 0) {
      await flushAndBumpPages(ctx, changedIds);
    }
  } catch (error) {
    if (!cancelled && !(error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      actions.setStatusMessage(ctx.store, errorMessage(error));
    }
  } finally {
    modal.end();
  }
}

export async function runAutoDeskewCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.deskew'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'current',
  });
  if (!choice) return;
  const resolved = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
  );
  await autoDeskewPages(
    ctx,
    resolved.map((p) => p.id),
  );
}

export async function runSplitPagesCommand(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.split'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: ocr.selectedPageIds.length > 1 ? 'selected' : 'current',
    radioGroup: {
      id: 'splitDirection',
      label: ctx.t('ocrEditor.scopeDialog.splitDirection'),
      defaultValue: 'verticalLr',
      options: [
        {
          value: 'verticalLr',
          label: ctx.t('ocrEditor.scopeDialog.splitVerticalLr'),
          testId: 'ocr-split-vertical-lr',
        },
        {
          value: 'verticalRl',
          label: ctx.t('ocrEditor.scopeDialog.splitVerticalRl'),
          testId: 'ocr-split-vertical-rl',
        },
        {
          value: 'horizontal',
          label: ctx.t('ocrEditor.scopeDialog.splitHorizontal'),
          testId: 'ocr-split-horizontal',
        },
      ],
    },
    checkboxes: [
      {
        id: 'autoGutter',
        label: ctx.t('ocrEditor.scopeDialog.splitAutoGutter'),
        defaultChecked: true,
        testId: 'ocr-split-auto-gutter',
      },
    ],
  });
  if (!choice) return;

  const resolved = resolvePageScope(
    ocr.project.pages,
    choice.scope,
    ocr.activePageId,
    ocr.selectedPageIds,
  ).filter((p) => p.split.kind === 'none');
  if (resolved.length === 0) return;

  const mode = (choice.radioValue ?? 'verticalLr') as 'verticalLr' | 'verticalRl' | 'horizontal';
  const ratios = new Map<string, number>();

  if (choice.checkboxes.autoGutter) {
    await flushSyncState(ctx);
    let jobId: string | null = null;
    let cancelled = false;
    const modal = startModalJob(
      ctx.t('ocrEditor.progress.preprocessing', { done: 0, total: resolved.length }),
      () => {
        cancelled = true;
        if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
      },
    );
    try {
      const res = await rpc.runJob(
        'ocrProject.autoSplit',
        {
          sessionId: ocr.sessionId,
          pageIds: resolved.map((p) => p.id),
          orientation: mode === 'horizontal' ? 'horizontal' : 'vertical',
        },
        {
          onStart: (id) => {
            jobId = id;
          },
          onProgress: (progress) => {
            const total = progress.total > 0 ? progress.total : resolved.length;
            modal.progress(
              progress.done,
              total,
              ctx.t('ocrEditor.progress.preprocessing', { done: progress.done, total }),
            );
          },
        },
      );
      for (const item of res.results) {
        ratios.set(item.pageId, item.ratio);
      }
      for (const page of resolved) {
        if (!ratios.has(page.id)) ratios.set(page.id, 0.5);
      }
    } catch (error) {
      if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
        return;
      }
      actions.setStatusMessage(ctx.store, errorMessage(error));
      return;
    } finally {
      modal.end();
    }
  } else {
    for (const page of resolved) ratios.set(page.id, 0.5);
  }

  await splitPages(ctx, ratios, mode);
}

export async function runScanCleanupCommand(ctx: CommandContext): Promise<void> {
  if (!ctx.store.getState().ocrState) return;
  // Toggle if already open for this store.
  if (activeCleanupCloseByStore.has(ctx.store)) {
    closeActiveCleanupPopover(ctx.store);
    return;
  }

  const handle = openOcrScanCleanupPopover(ctx.dialogs, {
    onChangeCleanup: (pageId, patch, immediate) => updatePageCleanup(ctx, pageId, patch, immediate),
    onResetCleanup: (pageId) => void resetPageCleanup(ctx, pageId),
    onApplyToScope: (cleanup) => {
      void (async () => {
        const latest = ctx.store.getState().ocrState;
        if (!latest) return;
        const choice = await showOcrScopeDialog(ctx.dialogs, {
          caption: ctx.t('ocrEditor.cleanupPopover.applyScope'),
          totalPages: latest.project.pages.length,
          activePageNumber: activePageNumberOf(latest.project, latest.activePageId),
          selectedPageCount: latest.selectedPageIds.length,
          defaultKind: latest.selectedPageIds.length > 1 ? 'selected' : 'all',
        });
        if (!choice) return;
        const resolved = resolvePageScope(
          latest.project.pages,
          choice.scope,
          latest.activePageId,
          latest.selectedPageIds,
        );
        await applyCleanupToPages(
          ctx,
          resolved.map((p) => p.id),
          cleanup,
        );
      })();
    },
  });
  activeCleanupCloseByStore.set(ctx.store, handle.close);
  await handle.closed;
  if (activeCleanupCloseByStore.get(ctx.store) === handle.close) {
    activeCleanupCloseByStore.delete(ctx.store);
  }
}

/**
 * Full **Generate FB2** orchestration (T054; FR-026, FR-027, FR-028):
 * 1. Flush pending `syncState`.
 * 2. Prompt Save / Don't Save / Cancel if OCR project is modified.
 * 3. Empty-project guard offering *Auto-analyze & recognize all pages* or *Cancel*.
 * 4. Compact `OcrGenerateFb2Dialog` with persistent `rejoinHyphens` & `mergeParagraphs`.
 * 5. Run `ocrProject.generateFb2` with modal progress & Cancel.
 * 6. Close OCR session, restore FB2 workspace & Binary Objects, load unsaved FB2, show summary.
 */
export async function runGenerateFb2Command(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  if (!rpc || !ctx.store.getState().ocrState) return;

  await flushSyncState(ctx);
  const initialOcr = ctx.store.getState().ocrState;
  if (!initialOcr) return;

  // Step 2: Unsaved changes prompt
  if (initialOcr.modified || ctx.store.getState().modified) {
    const proceed = await confirmDiscardOcrProject(
      ctx,
      'ocrEditor.dialogs.unsavedGeneratePrompt',
      'ocr-generate-unsaved-prompt',
    );
    if (!proceed) return;
  }

  // Step 3: Empty-project guard
  let currentOcr = ctx.store.getState().ocrState;
  if (!currentOcr) return;
  const preSummary = summarizeOcrProjectForGenerate(currentOcr.project);
  if (!preSummary.hasAnyContent) {
    const emptyChoice = await showOcrEmptyProjectDialog(ctx.dialogs);
    if (emptyChoice !== 'autoAnalyze') return;
    const includedIds = currentOcr.project.pages.filter((p) => !p.ignored).map((p) => p.id);
    if (includedIds.length === 0) return;
    const analyzed = await analyzePagesDirect(ctx, includedIds, true);
    if (!analyzed) return;
    await flushSyncState(ctx);
    currentOcr = ctx.store.getState().ocrState;
    if (!currentOcr) return;
  }

  // Step 4: Generate FB2 summary & options dialog
  const defaultRejoin = ctx.store.getState().settings?.ocrEditor?.rejoinHyphens ?? true;
  const defaultMerge = ctx.store.getState().settings?.ocrEditor?.mergeParagraphs ?? true;
  const dialogChoice = await showOcrGenerateFb2Dialog(ctx.dialogs, currentOcr.project, {
    rejoinHyphens: defaultRejoin,
    mergeParagraphs: defaultMerge,
  });
  if (!dialogChoice) return;

  if (
    dialogChoice.rejoinHyphens !== defaultRejoin ||
    dialogChoice.mergeParagraphs !== defaultMerge
  ) {
    await rpc
      .call('settings.set', {
        patch: {
          ocrEditor: {
            rejoinHyphens: dialogChoice.rejoinHyphens,
            mergeParagraphs: dialogChoice.mergeParagraphs,
          },
        },
      })
      .catch(() => undefined);
  }

  // Step 5: Flush state and run `ocrProject.generateFb2` with modal progress & Cancel
  await flushSyncState(ctx);
  const latestOcr = ctx.store.getState().ocrState;
  if (!latestOcr) return;

  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(ctx.t('ocrEditor.progress.generating', { done: 0, total: 1 }), () => {
    cancelled = true;
    if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
  });

  try {
    const result = await rpc.runJob(
      'ocrProject.generateFb2',
      {
        sessionId: latestOcr.sessionId,
        rejoinHyphens: dialogChoice.rejoinHyphens,
        mergeParagraphs: dialogChoice.mergeParagraphs,
      },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          const total = progress.total > 0 ? progress.total : 1;
          modal.progress(
            progress.done,
            total,
            ctx.t('ocrEditor.progress.generating', { done: progress.done, total }),
          );
        },
      },
    );
    modal.end();

    // Step 6: Switch cleanly back to normal FB2 mode with the generated unsaved document
    const files = getOcrFilesFeature(ctx.store);
    if (files) {
      await files.loadImported(ctx, result.document);
    } else {
      await closeOcrToFb2(ctx);
      actions.setDocument(ctx.store, loadedDocument(result.document));
      actions.setModified(ctx.store, true);
    }

    actions.setStatusMessage(
      ctx.store,
      ctx.t('ocrEditor.generateDialog.doneSummary', {
        pages: result.summary.pagesProcessed,
        reused: result.summary.areasReused,
        recognized: result.summary.areasRecognizedOnFly,
        images: result.summary.imagesCropped,
        notes: result.summary.notesCount,
      }),
    );
  } catch (error) {
    modal.end();
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return;
    }
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.generateFailed', { reason: errorMessage(error) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-generate-failed',
    });
  }
}
