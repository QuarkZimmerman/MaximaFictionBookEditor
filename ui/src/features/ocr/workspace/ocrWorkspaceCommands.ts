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
import { getOcrFilesFeature, ocrRenderUrl, type StartOcrFromPdfParams } from '@/features/ocr';
import {
  activeOcrPage,
  createOcrUiState,
  hasNonEmptyOcrDescription,
  proposedOcrProjectSavePath,
  pruneOcrAiAreaRefs,
  reconcileOcrActiveTool,
  selectedOcrArea,
  snapshotOcrViewState,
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
  type OcrBatchInsertItem,
  type OcrCompanionFbdCandidate,
  type OcrCoverTarget,
  type OcrCropMargins,
  type OcrImportPdfMetadata,
  type OcrLanguagePack,
  type OcrLogicalPage,
  type OcrPageArea,
  type OcrPageAreaType,
  type OcrPageRotationCw,
  type OcrProjectCreateFromPdfResult,
  type OcrProjectDocument,
  type OcrProjectOpenResult,
  type OcrProjectViewState,
  type OcrScanCleanup,
} from '@/rpc/types';
import {
  resolveOcrInsertIndex,
  saveOcrAddPagesSessionPrefs,
  type OcrInsertPlacement,
} from '@/views/ocr/ocrAddPagesOrdering';
import {
  openOcrScanCleanupPopover,
  showOcrAddPagesDialog,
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
} from './ocrAreaGeometry';
import {
  computeDeletedOcrPages,
  computeRelativeMoveSlot,
  computeReorderedOcrPages,
  formatOcrPageNumbers,
} from './ocrPageSpine';
import {
  adjustUncertainWordsAfterEdit,
  applyTemplateToPages,
  captureTemplateFromPage,
  clearAreasOnPages,
  resolvePageScope,
  summarizeOcrProjectForGenerate,
  type OcrPageScope,
  type OcrPageScopeKind,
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
      sourceFileName: nextProject.sourceFileName,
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

interface OcrViewStateChannel {
  rpc: RpcClient | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const viewStateChannelByStore = new WeakMap<AppStore, OcrViewStateChannel>();

function resetViewStateChannel(store: AppStore, rpc: RpcClient | null = null): void {
  const existing = viewStateChannelByStore.get(store);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  if (rpc) {
    viewStateChannelByStore.set(store, { rpc, timer: null });
  } else {
    viewStateChannelByStore.delete(store);
  }
}

/**
 * Debounces saving the active page / zoom / dock outside `.fb2ocr` (`ocr-project-views.json`) so
 * navigating or changing zoom on a saved project never dirties the project file.
 */
function scheduleViewStateSave(store: AppStore): void {
  const ch = viewStateChannelByStore.get(store);
  if (!ch?.rpc) return;
  const ocr = store.getState().ocrState;
  if (!ocr || !ocr.projectPath) return;
  if (ch.timer) clearTimeout(ch.timer);
  ch.timer = setTimeout(() => {
    ch.timer = null;
    const latest = store.getState().ocrState;
    if (!latest || !latest.projectPath || !ch.rpc) return;
    void ch.rpc
      .call('ocrProject.saveViewState', {
        sessionId: latest.sessionId,
        viewState: snapshotOcrViewState(latest),
      })
      .catch(() => undefined);
  }, 250);
}

async function closePriorSessionBeforeOcrEntry(ctx: CommandContext): Promise<void> {
  closeActiveCleanupPopover(ctx.store);
  resetUncertainFocus(ctx.store);
  const state = ctx.store.getState();
  if (state.editorMode === 'ocr' && state.ocrState) {
    const oldOcr = state.ocrState;
    resetSyncChannel(ctx.store);
    resetViewStateChannel(ctx.store);
    await ctx.rpc
      ?.call('ocrProject.close', {
        sessionId: oldOcr.sessionId,
        ...(oldOcr.projectPath ? { viewState: snapshotOcrViewState(oldOcr) } : {}),
      })
      .catch(() => undefined);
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
    viewState?: OcrProjectViewState | null;
  },
  projectPath: string | null,
  fb2TreeWasVisible: boolean,
): Promise<void> {
  await closePriorSessionBeforeOcrEntry(ctx);
  resetSourceSession(ctx.store);
  ctx.undo.clear();

  const loaded = loadedDocument(opened.document);
  const ocrState = createOcrUiState({
    sessionId: opened.sessionId,
    docId: opened.docId,
    project: opened.project,
    projectPath,
    fb2TreeWasVisible,
    defaultPageView: ctx.store.getState().settings?.ocr?.defaultPageView,
    restoredViewState: projectPath ? (opened.viewState ?? null) : null,
    descriptionUserEdited: Boolean(projectPath) && hasNonEmptyOcrDescription(loaded),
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
  actions.setDocument(ctx.store, loaded);
  actions.setModified(ctx.store, false);

  resetSyncChannel(ctx.store, opened.sessionId, opened.project, loaded);
  resetViewStateChannel(ctx.store, ctx.rpc);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  undoCtrl.clear();
  wireUndoReplay(ctx);
  ctx.undo.boundary('page');

  void refreshInstalledOcrPacks(ctx.rpc, ctx.store);
}

async function promptPdfPassword(
  ctx: Pick<CommandContext, 'dialogs' | 't'>,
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

/**
 * Starts a brand-new empty 0-page Manual OCR project and immediately opens the unified Add Pages
 * dialog (feature 026, FR-003). If the user cancels Add Pages, the editor remains in the empty
 * Manual OCR workspace with Description editable and Save/Generate/page tools disabled.
 */
export async function createNewOcrProject(ctx: CommandContext): Promise<boolean> {
  const rpc = ctx.rpc;
  if (!rpc) return false;
  const fb2TreeWasVisible = captureFb2TreeVisibility(ctx.store);

  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(ctx.t('ocrEditor.progress.opening'), () => {
    cancelled = true;
    if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
  });
  try {
    const created = await rpc.runJob('ocrProject.createEmpty', undefined, {
      onStart: (id) => {
        jobId = id;
      },
    });
    modal.end();
    if (cancelled) return false;
    await enterOcrSession(ctx, created, null, fb2TreeWasVisible);
  } catch (error) {
    modal.end();
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return false;
    }
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.openFailed', {
        path: ctx.t('ocrEditor.emptyState.title'),
        reason: errorMessage(error),
      }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-open-failed',
    });
    return false;
  }

  await openAddPagesDialog(ctx, { kind: 'end' });
  return true;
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
        viewState: snapshotOcrViewState(latest),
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

/** Prompts Save / Don't Save / Cancel (or Discard / Cancel at 0 pages) when leaving a modified Manual OCR project. */
export async function confirmDiscardOcrProject(
  ctx: CommandContext,
  promptKey:
    | 'ocrEditor.dialogs.unsavedPrompt'
    | 'ocrEditor.dialogs.unsavedGeneratePrompt' = 'ocrEditor.dialogs.unsavedPrompt',
  testId = 'ocr-save-changes-prompt',
): Promise<boolean> {
  const state = ctx.store.getState();
  const ocr = state.ocrState;
  if (!ocr) return true;
  // Feature 026 (FR-003): empty 0-page OCR projects cannot be saved; untouched ones leave silently,
  // while ones with edited Description prompt Discard / Cancel.
  if (ocr.project.pages.length === 0) {
    if (!ocr.descriptionUserEdited && !state.modified) return true;
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.emptyDiscardPrompt'),
      caption: ctx.t('ocrEditor.dialogs.unsavedCaption'),
      buttons: 'okCancel',
      defaultButton: 'cancel',
      labels: { ok: ctx.t('ocrEditor.dialogs.discardButton') },
      icon: 'warning',
      testId: 'ocr-empty-discard-confirm',
    });
    return answer === 'ok';
  }
  if (!ocr.modified && !state.modified) return true;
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
  resetViewStateChannel(ctx.store);
  if (ocr && ctx.rpc) {
    await ctx.rpc
      .call('ocrProject.close', {
        sessionId: ocr.sessionId,
        ...(ocr.projectPath ? { viewState: snapshotOcrViewState(ocr) } : {}),
      })
      .catch(() => undefined);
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
  scheduleViewStateSave(store);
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
        ? Math.max(10, Math.min(400, Math.round(zoomPercent)))
        : prev.zoomPercent;
    if (prev.zoomMode === zoomMode && prev.zoomPercent === nextPercent) return prev;
    return { ...prev, zoomMode, zoomPercent: nextPercent };
  });
  scheduleViewStateSave(store);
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
  scheduleViewStateSave(store);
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
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageRatios: ReadonlyMap<string, number>,
  mode: 'verticalLr' | 'verticalRl' | 'horizontal',
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || pageRatios.size === 0) return false;

  const axis: 'vertical' | 'horizontal' = mode === 'horizontal' ? 'horizontal' : 'vertical';
  const eligible: { pageId: string; axis: 'vertical' | 'horizontal'; ratio: number }[] = [];
  const blockedPageNumbers: number[] = [];

  ocr.project.pages.forEach((page, idx) => {
    const requestedRatio = pageRatios.get(page.id);
    if (requestedRatio === undefined) return;
    if (page.areas.length > 0) {
      blockedPageNumbers.push(idx + 1);
      return;
    }
    eligible.push({
      pageId: page.id,
      axis,
      ratio: clampNumber(requestedRatio, 0.15, 0.85),
    });
  });

  if (eligible.length === 0) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.splitBlockedAreas'),
      caption: ctx.t('ocrEditor.toolbar.split'),
      icon: 'warning',
      testId: 'ocr-split-blocked-areas',
    });
    return false;
  }

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(
    ctx.t('ocrEditor.progress.preprocessing', { done: 0, total: eligible.length }),
    () => {
      cancelled = true;
      if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
    },
  );

  try {
    const res = await rpc.runJob(
      'ocrProject.splitPages',
      { sessionId: ocr.sessionId, splits: eligible },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          const total = progress.total > 0 ? progress.total : eligible.length;
          modal.progress(
            progress.done,
            total,
            ctx.t('ocrEditor.progress.preprocessing', { done: progress.done, total }),
          );
        },
      },
    );
    if (cancelled || res.splitCount === 0) return false;

    const nextPages = [...res.project.pages];
    const newHalfIds: string[] = [];
    let nextActiveId = ocr.activePageId;
    let nextSelectedIds = ocr.selectedPageIds;
    let nextCover = res.project.cover;

    for (const rep of res.replacedPages) {
      const [idA, idB] = rep.newPageIds;
      if (mode === 'verticalRl') {
        const idxA = nextPages.findIndex((p) => p.id === idA);
        const idxB = nextPages.findIndex((p) => p.id === idB);
        if (idxA >= 0 && idxB === idxA + 1) {
          const left = nextPages[idxA]!;
          nextPages[idxA] = nextPages[idxB]!;
          nextPages[idxB] = left;
        }
        if (nextCover?.kind === 'page' && nextCover.pageId === idA) {
          nextCover = { ...nextCover, pageId: idB };
        }
      }
      const firstShownId = mode === 'verticalRl' ? idB : idA;
      newHalfIds.push(idA, idB);
      if (rep.originalPageId === ocr.activePageId) {
        nextActiveId = firstShownId;
        nextSelectedIds = [firstShownId];
      }
    }

    const finalProject: OcrProjectDocument = {
      ...res.project,
      pages: nextPages,
      cover: nextCover,
      sourcePageCount: nextPages.length,
    };

    commitProjectEdit(ctx, () => finalProject, {
      label: ctx.t('menu.ocr.splitPage'),
      activePageId: nextActiveId,
      selectedPageIds: nextSelectedIds,
      selectedAreaId: null,
      bumpedPages: newHalfIds,
    });
    await flushAndBumpPages(ctx, newHalfIds);

    if (blockedPageNumbers.length > 0) {
      actions.setStatusMessage(
        ctx.store,
        ctx.t('ocrEditor.status.splitSkippedAreas', {
          count: blockedPageNumbers.length,
          pages: formatOcrPageNumbers(blockedPageNumbers),
        }),
      );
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

export async function splitPage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
  mode: 'verticalLr' | 'verticalRl' | 'horizontal',
  ratio = 0.5,
): Promise<boolean> {
  return splitPages(ctx, new Map([[pageId, ratio]]), mode);
}

/* ------------------------------------------------------------------------ */
/* Page spine management & OS clipboard / PNG export (schema v2)            */
/* ------------------------------------------------------------------------ */

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function blobToPngBase64(blob: Blob): Promise<string> {
  const type = blob.type.toLowerCase();
  if (
    type === 'image/png' ||
    type === 'image/jpeg' ||
    type === 'image/webp' ||
    type === 'image/bmp' ||
    type === 'image/tiff'
  ) {
    return arrayBufferToBase64(await blob.arrayBuffer());
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode clipboard image'));
      el.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('Canvas unavailable');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((b) => resolve(b), 'image/png'),
    );
    if (!pngBlob) throw new Error('Failed encoding clipboard PNG');
    return arrayBufferToBase64(await pngBlob.arrayBuffer());
  } finally {
    URL.revokeObjectURL(url);
  }
}

function fileExtensionOf(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const dot = filePath.lastIndexOf('.');
  return dot > slash ? filePath.slice(dot + 1).toLowerCase() : '';
}

function fileBaseNameOf(filePath: string): string {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return slash >= 0 ? filePath.slice(slash + 1) : filePath;
}

export async function reorderPages(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageIds: readonly string[],
  insertBeforeIndex: number,
  opts: { confirm?: boolean; label?: string } = {},
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || pageIds.length === 0) return false;
  const computed = computeReorderedOcrPages(ocr.project.pages, pageIds, insertBeforeIndex);
  if (!computed.changed) return false;

  if (opts.confirm) {
    const pagesText = formatOcrPageNumbers(computed.movingPageNumbers);
    const text =
      computed.afterPageNumber === 0
        ? ctx.t('ocrEditor.dialogs.confirmMovePagesFirst', {
            count: computed.movingPageNumbers.length,
            pages: pagesText,
          })
        : ctx.t('ocrEditor.dialogs.confirmMovePagesAfter', {
            count: computed.movingPageNumbers.length,
            pages: pagesText,
            target: computed.afterPageNumber,
          });
    const answer = await ctx.dialogs.showMessage({
      text,
      caption: ctx.t('ocrEditor.pages.context.reorderSubmenu'),
      buttons: 'yesNo',
      icon: 'question',
      testId: 'ocr-confirm-reorder-pages',
    });
    if (answer !== 'yes') return false;
  }

  const changed = commitProjectEdit(
    ctx,
    (project) => ({
      ...project,
      pages: computed.pages,
      sourcePageCount: computed.pages.length,
    }),
    {
      label: opts.label ?? ctx.t('ocrEditor.pages.context.reorderSubmenu'),
      selectedPageIds: [...pageIds],
    },
  );
  if (changed) {
    await flushSyncState(ctx);
  }
  return changed;
}

export async function movePagesRelative(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageIds: readonly string[],
  direction: 'up' | 'down' | 'first' | 'last',
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  const slot = computeRelativeMoveSlot(ocr.project.pages, pageIds, direction);
  if (slot === null) return false;
  return reorderPages(ctx, pageIds, slot, { confirm: false });
}

export async function movePagesRelativeToPageNumber(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageIds: readonly string[],
  position: 'before' | 'after',
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || pageIds.length === 0) return false;
  const total = ocr.project.pages.length;
  const answer = await ctx.dialogs.showInput({
    caption: ctx.t(
      position === 'before'
        ? 'ocrEditor.pages.context.moveBeforePage'
        : 'ocrEditor.pages.context.moveAfterPage',
    ),
    prompt: ctx.t(
      position === 'before'
        ? 'ocrEditor.dialogs.moveBeforePrompt'
        : 'ocrEditor.dialogs.moveAfterPrompt',
      { total },
    ),
    defaultValue: '1',
    buttons: 'okCancel',
    testId: 'ocr-move-page-number-dialog',
  });
  if (answer.button !== 'ok') return false;
  const parsed = Number.parseInt(answer.value.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > total) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.invalidPageNumber', { total }),
      caption: ctx.t('ocrEditor.pages.context.reorderSubmenu'),
      icon: 'warning',
      testId: 'ocr-invalid-page-number',
    });
    return false;
  }
  const slot = position === 'before' ? parsed - 1 : parsed;
  return reorderPages(ctx, pageIds, slot, { confirm: false });
}

export async function deletePages(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageIds: readonly string[],
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || pageIds.length === 0) return false;
  const computed = computeDeletedOcrPages(
    ocr.project.pages,
    pageIds,
    ocr.activePageId,
    ocr.project.cover,
  );
  if (!computed.allowed) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.cannotDeleteAllPages'),
      caption: ctx.t('ocrEditor.pages.context.deletePages'),
      icon: 'info',
      testId: 'ocr-cannot-delete-all-pages',
    });
    return false;
  }

  const pagesText = formatOcrPageNumbers(computed.deletedPageNumbers);
  const text =
    computed.editedAreaCount > 0
      ? ctx.t('ocrEditor.dialogs.confirmDeletePagesWithEdits', {
          count: computed.deletedPageNumbers.length,
          pages: pagesText,
          editedCount: computed.editedAreaCount,
        })
      : ctx.t('ocrEditor.dialogs.confirmDeletePages', {
          count: computed.deletedPageNumbers.length,
          pages: pagesText,
        });
  const answer = await ctx.dialogs.showMessage({
    text,
    caption: ctx.t('ocrEditor.pages.context.deletePages'),
    buttons: 'yesNo',
    icon: 'warning',
    testId: 'ocr-confirm-delete-pages',
  });
  if (answer !== 'yes') return false;

  const changed = commitProjectEdit(
    ctx,
    (project) => ({
      ...project,
      pages: computed.pages,
      cover: computed.nextCover,
      sourcePageCount: computed.pages.length,
    }),
    {
      label: ctx.t('ocrEditor.pages.context.deletePages'),
      activePageId: computed.nextActivePageId,
      selectedPageIds: [computed.nextActivePageId],
      selectedAreaId: null,
    },
  );
  if (changed) {
    await flushSyncState(ctx);
  }
  return changed;
}

function hasUsefulPdfMetadata(meta: OcrImportPdfMetadata | null | undefined): boolean {
  if (!meta) return false;
  return (
    meta.title.trim().length > 0 ||
    meta.author.trim().length > 0 ||
    meta.keywords.trim().length > 0 ||
    meta.lang.trim().length > 0
  );
}

/**
 * Prompts and applies a companion `.fbd` descriptor (and/or PDF document metadata) to the active
 * OCR session without overwriting user-entered Description silently (feature 026, FR-004, FR-012).
 */
export async function applyCompanionFbdOrPdfMetadata(
  ctx: Pick<CommandContext, 'store' | 'rpc' | 'dialogs' | 't'>,
  opts: {
    companionFbd: OcrCompanionFbdCandidate | null;
    pdfMetadata: OcrImportPdfMetadata | null;
    priorPageCount: number;
    priorDescriptionEdited: boolean;
  },
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;

  if (opts.companionFbd) {
    const fbd = opts.companionFbd;
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t(
        opts.priorDescriptionEdited
          ? 'ocrEditor.addPages.prompts.replaceFbdDescription'
          : 'ocrEditor.addPages.prompts.importFbdDescription',
        { name: fbd.name },
      ),
      caption: ctx.t('ocrEditor.addPages.prompts.descriptionCaption'),
      buttons: 'yesNo',
      defaultButton: opts.priorDescriptionEdited ? 'no' : 'yes',
      icon: 'question',
      testId: 'ocr-import-fbd-confirm',
    });
    if (answer === 'yes') {
      try {
        const applied = await rpc.runJob('ocrProject.applyDescriptionSource', {
          sessionId: ocr.sessionId,
          mode: 'fbd',
          fbd: {
            kind: fbd.kind,
            path: fbd.path,
            ...(fbd.kind === 'zipEntry' && fbd.entry ? { entry: fbd.entry } : {}),
          },
        });
        if (applied.ok && applied.document && applied.project) {
          const loaded = loadedDocument(applied.document);
          actions.setDocument(ctx.store, loaded);
          actions.updateOcrState(ctx.store, (prev) => ({
            ...prev,
            project: applied.project!,
            descriptionUserEdited: true,
            modified: true,
          }));
          actions.setModified(ctx.store, true);
          return true;
        }
        await ctx.dialogs.showMessage({
          text: ctx.t('ocrEditor.addPages.errors.fbdUnreadable', {
            name: fbd.name,
            reason: applied.error ?? 'Unknown error',
          }),
          caption: ctx.t('ocrEditor.addPages.prompts.descriptionCaption'),
          icon: 'warning',
          testId: 'ocr-import-fbd-failed',
        });
      } catch (error) {
        await ctx.dialogs.showMessage({
          text: ctx.t('ocrEditor.addPages.errors.fbdUnreadable', {
            name: fbd.name,
            reason: errorMessage(error),
          }),
          caption: ctx.t('ocrEditor.addPages.prompts.descriptionCaption'),
          icon: 'warning',
          testId: 'ocr-import-fbd-failed',
        });
      }
    }
  }

  if (opts.pdfMetadata && hasUsefulPdfMetadata(opts.pdfMetadata)) {
    const existingNonEmpty =
      opts.priorDescriptionEdited ||
      (opts.priorPageCount > 0 && hasNonEmptyOcrDescription(ctx.store.getState().document));
    if (existingNonEmpty) {
      const answer = await ctx.dialogs.showMessage({
        text: ctx.t('ocrEditor.addPages.prompts.replacePdfMetadata'),
        caption: ctx.t('ocrEditor.addPages.prompts.descriptionCaption'),
        buttons: 'yesNo',
        defaultButton: 'no',
        icon: 'question',
        testId: 'ocr-import-pdf-meta-confirm',
      });
      if (answer !== 'yes') return false;
    }
    try {
      const applied = await rpc.runJob('ocrProject.applyDescriptionSource', {
        sessionId: ocr.sessionId,
        mode: 'pdfMetadata',
        pdfMetadata: opts.pdfMetadata,
      });
      if (applied.ok && applied.document && applied.project) {
        const loaded = loadedDocument(applied.document);
        actions.setDocument(ctx.store, loaded);
        actions.updateOcrState(ctx.store, (prev) => ({
          ...prev,
          project: applied.project!,
          descriptionUserEdited: true,
          modified: true,
        }));
        actions.setModified(ctx.store, true);
        return true;
      }
    } catch {
      // PDF metadata application failure is non-fatal to already-imported pages.
    }
  }
  return false;
}

/**
 * Opens the unified **Add Pages** dialog (Folder, ZIP Archive, or Image/PDF Files) and imports
 * the selected items in their exact previewed order as a single undoable step
 * (feature 026, T018/T031/T035; FR-001..FR-012).
 */
export async function openAddPagesDialog(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  initialPlacement: OcrInsertPlacement = { kind: 'end' },
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;

  const choice = await showOcrAddPagesDialog(ctx.dialogs, {
    rpc,
    dialogs: ctx.dialogs,
    existingPageCount: ocr.project.pages.length,
    initialPlacement,
  });
  if (!choice || choice.selectedItems.length === 0) return false;

  // Persist session-sticky sort & subfolder settings only on confirm (FR-005, FR-006).
  saveOcrAddPagesSessionPrefs({
    sortKey: choice.sortKey,
    sortDirection: choice.sortDirection,
    includeSubfolders: choice.includeSubfolders,
  });

  const latest = ctx.store.getState().ocrState;
  if (!latest) return false;
  const priorPageCount = latest.project.pages.length;
  const priorDescriptionEdited =
    latest.descriptionUserEdited || hasNonEmptyOcrDescription(ctx.store.getState().document);
  const insertIndex = resolveOcrInsertIndex(choice.placement, priorPageCount);

  const batchItems: OcrBatchInsertItem[] = choice.selectedItems.map((item) => {
    const pw = item.kind === 'pdf' ? choice.pdfPasswords[item.path] : undefined;
    return {
      kind: item.sourceKind,
      path: item.path,
      ...(item.sourceKind === 'zipEntry' && item.entry ? { entry: item.entry } : {}),
      displayName: item.relativePath || item.name,
      ...(pw ? { password: pw } : {}),
    };
  });

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(ctx.t('ocrEditor.progress.insertingPages'), () => {
    cancelled = true;
    if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
  });

  let res;
  try {
    res = await rpc.runJob(
      'ocrProject.insertBatch',
      {
        sessionId: latest.sessionId,
        insertIndex,
        suggestedSourceName: choice.source.suggestedProjectName,
        items: batchItems,
      },
      {
        onStart: (id) => {
          jobId = id;
        },
        onProgress: (progress) => {
          if (progress.total > 0) {
            modal.progress(
              progress.done,
              progress.total,
              ctx.t('ocrEditor.progress.insertingPagesCount', {
                done: progress.done,
                total: progress.total,
              }),
            );
          }
        },
      },
    );
  } catch (error) {
    modal.end();
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return false;
    }
    await ctx.dialogs.showMessage({
      text: errorMessage(error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-insert-files-failed',
    });
    return false;
  } finally {
    modal.end();
  }

  if (cancelled) return false;

  if (!res.inserted || !res.project || res.insertedPages.length === 0) {
    const details = res.skippedErrors
      .slice(0, 10)
      .map((err) => `• ${err.name}: ${err.reason}`)
      .join('\n');
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.addPages.errors.allFailed', { details }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-batch-all-failed',
    });
    return false;
  }

  const insertedIds = res.insertedPages.map((p) => p.id);
  const finalProject = res.project;
  commitProjectEdit(ctx, () => finalProject, {
    label: ctx.t('ocrEditor.addPages.undoLabel'),
    activePageId: insertedIds[0],
    selectedPageIds: insertedIds,
    selectedAreaId: null,
    bumpedPages: insertedIds,
  });
  await flushAndBumpPages(ctx, insertedIds);

  if (res.skippedErrors.length > 0) {
    const details = res.skippedErrors
      .slice(0, 10)
      .map((err) => `• ${err.name}: ${err.reason}`)
      .join('\n');
    const extra =
      res.skippedErrors.length > 10
        ? `\n${ctx.t('ocrEditor.addPages.warnings.moreSkipped', { count: res.skippedErrors.length - 10 })}`
        : '';
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.addPages.warnings.partialSkipped', {
        imported: insertedIds.length,
        skipped: res.skippedErrors.length,
        details: `${details}${extra}`,
      }),
      caption: ctx.t('ocrEditor.addPages.caption'),
      icon: 'warning',
      testId: 'ocr-batch-skipped-warning',
    });
  }

  const pdfMetaCandidate =
    choice.selectedItems.find(
      (item) => item.kind === 'pdf' && hasUsefulPdfMetadata(item.pdfMetadata),
    )?.pdfMetadata ?? null;
  await applyCompanionFbdOrPdfMetadata(ctx, {
    companionFbd: choice.source.companionFbd,
    pdfMetadata: pdfMetaCandidate,
    priorPageCount,
    priorDescriptionEdited,
  });

  return true;
}

export async function insertPagesFromFiles(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  anchorPageId: string,
  position: 'before' | 'after',
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;

  const anchorIdx = ocr.project.pages.findIndex((p) => p.id === anchorPageId);
  const safeAnchor = anchorIdx >= 0 ? anchorIdx : ocr.project.pages.length - 1;
  const insertIndex =
    ocr.project.pages.length === 0
      ? 0
      : position === 'before'
        ? Math.max(0, safeAnchor)
        : safeAnchor + 1;
  const anchorPageNumber = Math.max(1, safeAnchor + 1);

  const { paths } = await rpc.call('dialog.openFile', {
    title: ctx.t(
      position === 'before'
        ? 'ocrEditor.dialogs.insertBeforeTitle'
        : 'ocrEditor.dialogs.insertAfterTitle',
    ),
    multiple: true,
    filters: [
      {
        name: ctx.t('ocrEditor.filters.insertPagesAll'),
        extensions: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'bmp', 'pdf'],
      },
      {
        name: ctx.t('ocrEditor.filters.insertImages'),
        extensions: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'bmp'],
      },
      {
        name: ctx.t('ocrEditor.filters.pdfFiles'),
        extensions: ['pdf'],
      },
    ],
    role: 'document',
  });
  if (!paths || paths.length === 0) return false;

  const gifPaths = paths.filter((p) => fileExtensionOf(p) === 'gif');
  if (gifPaths.length > 0) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.gifUnsupported', { name: fileBaseNameOf(gifPaths[0]!) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-gif-unsupported',
    });
    return false;
  }

  // Inspect any PDF files upfront so we always show a confirmation warning citing the exact page
  // count before rasterizing them into the project.
  const pdfPasswords = new Map<string, string>();
  const approvedPaths: string[] = [];
  for (const filePath of paths) {
    if (fileExtensionOf(filePath) !== 'pdf') {
      approvedPaths.push(filePath);
      continue;
    }
    let password: string | undefined;
    let pageCount = 0;
    let inspectedOk = false;
    for (;;) {
      try {
        const inspected = await rpc.runJob(
          'ocrProject.inspectPdf',
          password !== undefined ? { path: filePath, password } : { path: filePath },
        );
        if (inspected.needsPassword) {
          const entered = await promptPdfPassword(
            ctx,
            filePath,
            Boolean(inspected.wrongPassword),
            Boolean(inspected.ownerPassword),
          );
          if (entered === null) break;
          password = entered;
          continue;
        }
        if (inspected.ok && (inspected.pages ?? 0) > 0) {
          pageCount = inspected.pages!;
          inspectedOk = true;
        }
        break;
      } catch (error) {
        await ctx.dialogs.showMessage({
          text: errorMessage(error),
          caption: ctx.t('dialog.error.caption'),
          icon: 'error',
          testId: 'ocr-insert-pdf-failed',
        });
        return false;
      }
    }
    if (!inspectedOk) return false;
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t(
        position === 'before'
          ? 'ocrEditor.dialogs.confirmInsertPdfBefore'
          : 'ocrEditor.dialogs.confirmInsertPdfAfter',
        {
          name: fileBaseNameOf(filePath),
          count: pageCount,
          page: anchorPageNumber,
        },
      ),
      caption: ctx.t('ocrEditor.pages.context.insertSubmenu'),
      buttons: 'yesNo',
      icon: 'warning',
      testId: 'ocr-confirm-insert-pdf',
    });
    if (answer !== 'yes') return false;
    if (password !== undefined) {
      pdfPasswords.set(filePath, password);
    }
    approvedPaths.push(filePath);
  }
  if (approvedPaths.length === 0) return false;

  await flushSyncState(ctx);
  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(ctx.t('ocrEditor.progress.insertingPages'), () => {
    cancelled = true;
    if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
  });

  try {
    let curIndex = insertIndex;
    let latestProject: OcrProjectDocument | null = null;
    const insertedIds: string[] = [];

    // Group non-password files together, or import individually when per-PDF passwords differ.
    const batches: { paths: string[]; password?: string }[] = [];
    for (const p of approvedPaths) {
      const pw = pdfPasswords.get(p);
      const last = batches[batches.length - 1];
      if (last && last.password === pw && pw === undefined) {
        last.paths.push(p);
      } else {
        batches.push({ paths: [p], ...(pw !== undefined ? { password: pw } : {}) });
      }
    }

    for (const batch of batches) {
      const res = await rpc.runJob(
        'ocrProject.insertFiles',
        {
          sessionId: ocr.sessionId,
          paths: batch.paths,
          insertIndex: curIndex,
          ...(batch.password !== undefined ? { password: batch.password } : {}),
        },
        {
          onStart: (id) => {
            jobId = id;
          },
          onProgress: (progress) => {
            if (progress.total > 0) {
              modal.progress(
                progress.done,
                progress.total,
                ctx.t('ocrEditor.progress.insertingPagesCount', {
                  done: progress.done,
                  total: progress.total,
                }),
              );
            }
          },
        },
      );
      if (cancelled || !res.inserted || !res.project) return false;
      latestProject = res.project;
      const addedCount = res.insertedPages?.length ?? 0;
      curIndex += addedCount;
      for (const p of res.insertedPages ?? []) {
        insertedIds.push(p.id);
      }
    }

    if (!latestProject || insertedIds.length === 0) return false;
    const finalProject = latestProject;
    commitProjectEdit(ctx, () => finalProject, {
      label: ctx.t('ocrEditor.pages.context.insertSubmenu'),
      activePageId: insertedIds[0],
      selectedPageIds: insertedIds,
      selectedAreaId: null,
      bumpedPages: insertedIds,
    });
    await flushAndBumpPages(ctx, insertedIds);
    return true;
  } catch (error) {
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return false;
    }
    await ctx.dialogs.showMessage({
      text: errorMessage(error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-insert-files-failed',
    });
    return false;
  } finally {
    modal.end();
  }
}

export async function insertPageFromClipboard(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  anchorPageId: string,
  position: 'before' | 'after',
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;

  if (!navigator.clipboard?.read) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.clipboardNoImage'),
      caption: ctx.t('ocrEditor.pages.context.insertSubmenu'),
      icon: 'info',
      testId: 'ocr-clipboard-no-image',
    });
    return false;
  }

  let imageBlob: Blob | null = null;
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((tp) => tp.startsWith('image/'));
      if (imgType) {
        if (imgType.toLowerCase() === 'image/gif') {
          await ctx.dialogs.showMessage({
            text: ctx.t('ocrEditor.dialogs.gifUnsupported', { name: 'clipboard.gif' }),
            caption: ctx.t('dialog.error.caption'),
            icon: 'error',
            testId: 'ocr-gif-unsupported',
          });
          return false;
        }
        imageBlob = await item.getType(imgType);
        break;
      }
    }
  } catch {
    imageBlob = null;
  }

  if (!imageBlob) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.clipboardNoImage'),
      caption: ctx.t('ocrEditor.pages.context.insertSubmenu'),
      icon: 'info',
      testId: 'ocr-clipboard-no-image',
    });
    return false;
  }

  const anchorIdx = ocr.project.pages.findIndex((p) => p.id === anchorPageId);
  const insertIndex =
    ocr.project.pages.length === 0
      ? 0
      : position === 'before'
        ? Math.max(0, anchorIdx >= 0 ? anchorIdx : ocr.project.pages.length - 1)
        : (anchorIdx >= 0 ? anchorIdx : ocr.project.pages.length - 1) + 1;

  await flushSyncState(ctx);
  try {
    const base64Png = await blobToPngBase64(imageBlob);
    const res = await rpc.runJob('ocrProject.insertImageBytes', {
      sessionId: ocr.sessionId,
      base64Png,
      insertIndex,
    });
    if (!res.inserted || !res.project || res.insertedPages.length === 0) return false;
    const insertedIds = res.insertedPages.map((p) => p.id);
    commitProjectEdit(ctx, () => res.project, {
      label: ctx.t('ocrEditor.pages.context.pasteAfter'),
      activePageId: insertedIds[0],
      selectedPageIds: insertedIds,
      selectedAreaId: null,
      bumpedPages: insertedIds,
    });
    await flushAndBumpPages(ctx, insertedIds);
    return true;
  } catch (error) {
    await ctx.dialogs.showMessage({
      text: errorMessage(error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-insert-clipboard-failed',
    });
    return false;
  }
}

export async function replacePageImage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;
  const page = ocr.project.pages.find((p) => p.id === pageId);
  if (!page) return false;

  const { paths } = await rpc.call('dialog.openFile', {
    title: ctx.t('ocrEditor.dialogs.replacePageTitle'),
    multiple: false,
    filters: [
      {
        name: ctx.t('ocrEditor.filters.insertImages'),
        extensions: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp', 'bmp'],
      },
    ],
    role: 'document',
  });
  const chosen = paths[0];
  if (!chosen) return false;
  if (fileExtensionOf(chosen) === 'gif') {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.gifUnsupported', { name: fileBaseNameOf(chosen) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-gif-unsupported',
    });
    return false;
  }

  let clearAreas = false;
  if (page.areas.length > 0) {
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.confirmReplacePageAreas', { count: page.areas.length }),
      caption: ctx.t('ocrEditor.pages.context.replacePage'),
      buttons: 'yesNoCancel',
      icon: 'question',
      testId: 'ocr-confirm-replace-page',
    });
    if (answer === 'cancel') return false;
    clearAreas = answer === 'yes';
  }

  await flushSyncState(ctx);
  try {
    const res = await rpc.runJob('ocrProject.replacePageImage', {
      sessionId: ocr.sessionId,
      pageId,
      path: chosen,
      clearAreas,
    });
    commitProjectEdit(ctx, () => res.project, {
      label: ctx.t('ocrEditor.pages.context.replacePage'),
      activePageId: pageId,
      selectedAreaId: clearAreas ? null : undefined,
      bumpedPages: [pageId],
    });
    await flushAndBumpPages(ctx, [pageId]);
    return true;
  } catch (error) {
    await ctx.dialogs.showMessage({
      text: errorMessage(error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-replace-page-failed',
    });
    return false;
  }
}

export async function extractPageToPng(
  ctx: Pick<CommandContext, 'store' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return false;
  const pageIdx = ocr.project.pages.findIndex((p) => p.id === pageId);
  if (pageIdx < 0) return false;

  const baseStem = (ocr.sourceFileName || 'page').replace(/\.[^.]+$/, '') || 'page';
  const choice = await rpc.call('dialog.saveFile', {
    title: ctx.t('ocrEditor.dialogs.extractPageTitle'),
    role: 'document',
    filters: [{ name: ctx.t('ocrEditor.filters.pngImage'), extensions: ['png'] }],
    defaultPath: `${baseStem}_page_${pageIdx + 1}.png`,
  });
  if (!choice.path) return false;

  await flushSyncState(ctx);
  try {
    const res = await rpc.runJob('ocrProject.exportPagePng', {
      sessionId: ocr.sessionId,
      pageId,
      targetPath: choice.path,
      applyTransforms: true,
      applyCleanup: false,
    });
    actions.setStatusMessage(
      ctx.store,
      ctx.t('ocrEditor.status.pageExtracted', { path: res.path }),
    );
    return true;
  } catch (error) {
    await ctx.dialogs.showMessage({
      text: errorMessage(error),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-extract-page-failed',
    });
    return false;
  }
}

async function copyPngUrlToClipboard(
  ctx: Pick<CommandContext, 'store' | 'dialogs' | 't'>,
  url: string,
  statusKey: string,
): Promise<boolean> {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.clipboardWriteUnavailable'),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-clipboard-write-failed',
    });
    return false;
  }
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const blob = await response.blob();
    const pngBlob = blob.type === 'image/png' ? blob : new Blob([blob], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    actions.setStatusMessage(ctx.store, ctx.t(statusKey));
    return true;
  } catch (error) {
    actions.setStatusMessage(ctx.store, errorMessage(error));
    return false;
  }
}

export async function copyPageToClipboard(
  ctx: Pick<CommandContext, 'store' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  await flushSyncState(ctx);
  const rev = ocr.renderRevisionByPage[pageId] ?? 0;
  const url = ocrRenderUrl(ocr.sessionId, pageId, 'page-png', rev, { cleanup: false });
  return copyPngUrlToClipboard(ctx, url, 'ocrEditor.status.pageCopied');
}

export async function copyAreaImageToClipboard(
  ctx: Pick<CommandContext, 'store' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
  areaId: string,
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  await flushSyncState(ctx);
  const rev = ocr.renderRevisionByPage[pageId] ?? 0;
  const url = ocrRenderUrl(ocr.sessionId, pageId, 'area-png', rev, {
    areaId,
    cleanup: false,
  });
  return copyPngUrlToClipboard(ctx, url, 'ocrEditor.status.areaCopied');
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
        ratios.set(page.id, ratio);
      }
      if (ratios.size === 0) return false;
      const mode =
        choice.radioValue === 'splitLr'
          ? 'verticalLr'
          : choice.radioValue === 'splitRl'
            ? 'verticalRl'
            : 'horizontal';
      return splitPages(ctx, ratios, mode);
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

/**
 * Session-sticky (non-persistent) defaults for Auto Layout scope: defaults to `All pages` on
 * startup and remembers the user's last confirmed choice for the remainder of the app session.
 */
let lastAutoAnalyzePrefs: {
  kind: OcrPageScopeKind;
  fromPage?: number;
  toPage?: number;
  markHeadersFooters: boolean;
} = {
  kind: 'all',
  markHeadersFooters: true,
};

/** Test-only helper to reset in-memory sticky Auto Layout defaults between unit tests. */
export function resetAutoAnalyzeSessionPrefs(): void {
  lastAutoAnalyzePrefs = { kind: 'all', markHeadersFooters: true };
}

export async function runAnalyzeLayoutCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const stickyKind: OcrPageScopeKind =
    lastAutoAnalyzePrefs.kind === 'selected' && ocr.selectedPageIds.length <= 1
      ? 'all'
      : lastAutoAnalyzePrefs.kind;
  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.analyze'),
    totalPages: ocr.project.pages.length,
    activePageNumber: activePageNumberOf(ocr.project, ocr.activePageId),
    selectedPageCount: ocr.selectedPageIds.length,
    defaultKind: stickyKind,
    defaultFromPage: lastAutoAnalyzePrefs.fromPage,
    defaultToPage: lastAutoAnalyzePrefs.toPage,
    checkboxes: [
      {
        id: 'markHeadersFooters',
        label: ctx.t('ocrEditor.scopeDialog.markHeadersFooters'),
        defaultChecked: lastAutoAnalyzePrefs.markHeadersFooters,
        testId: 'ocr-scope-mark-headers-footers',
      },
    ],
  });
  if (!choice) return;
  lastAutoAnalyzePrefs = {
    kind: choice.scope.kind,
    fromPage: 'fromPage' in choice.scope ? choice.scope.fromPage : undefined,
    toPage: 'toPage' in choice.scope ? choice.scope.toPage : undefined,
    markHeadersFooters: Boolean(choice.checkboxes.markHeadersFooters),
  };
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
  );
  if (resolved.length === 0) return;

  const eligibleForAutoGutter = resolved.filter((p) => p.areas.length === 0);
  if (eligibleForAutoGutter.length === 0) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.splitBlockedAreas'),
      caption: ctx.t('ocrEditor.toolbar.split'),
      icon: 'warning',
      testId: 'ocr-split-blocked-areas',
    });
    return;
  }

  const mode = (choice.radioValue ?? 'verticalLr') as 'verticalLr' | 'verticalRl' | 'horizontal';
  const ratios = new Map<string, number>();

  if (choice.checkboxes.autoGutter) {
    await flushSyncState(ctx);
    let jobId: string | null = null;
    let cancelled = false;
    const modal = startModalJob(
      ctx.t('ocrEditor.progress.preprocessing', { done: 0, total: eligibleForAutoGutter.length }),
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
          pageIds: eligibleForAutoGutter.map((p) => p.id),
          orientation: mode === 'horizontal' ? 'horizontal' : 'vertical',
        },
        {
          onStart: (id) => {
            jobId = id;
          },
          onProgress: (progress) => {
            const total = progress.total > 0 ? progress.total : eligibleForAutoGutter.length;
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
