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

import i18n from 'i18next';
import { getAiFeature } from '@/ai';
import type { CommandContext } from '@/app/commands';
import { startModalJob } from '@/app/modalJob';
import { ocrProjectFileTypes } from '@/dialogs/fileTypes';
import { getOcrFilesFeature, ocrRenderUrl, type StartOcrFromPdfParams } from '@/features/ocr';
import { ocrLanguageDisplayName } from '@/features/ocr/ocrLanguageDisplay';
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
  type OcrAreaSemanticRole,
  type OcrAreaTemplate,
  type OcrBatchInsertItem,
  type OcrCompanionFbdCandidate,
  type OcrCoverTarget,
  type OcrCropMargins,
  type OcrFb2AssemblySummary,
  type OcrImportPdfMetadata,
  type OcrInlineStyleSpan,
  type OcrLanguageIssue,
  type OcrLogicalPage,
  type OcrPageArea,
  type OcrPageAreaType,
  type OcrPageRotationCw,
  type OcrProjectCreateFromPdfResult,
  type OcrProjectDocument,
  type OcrProjectAccuracyConfig,
  type OcrProjectOpenResult,
  type OcrProjectTrainedFont,
  type OcrProjectViewState,
  type OcrScanCleanup,
  type OcrTrainingSampleLine,
} from '@/rpc/types';
import {
  resolveOcrInsertIndex,
  saveOcrAddPagesSessionPrefs,
  type OcrInsertPlacement,
} from '@/views/ocr/ocrAddPagesOrdering';
import {
  openOcrScanCleanupPopover,
  showOcrAccuracyDialog,
  showOcrAddPagesDialog,
  showOcrAutoAnalyzeConflictDialog,
  showOcrEmptyProjectDialog,
  showOcrFontTrainingDialog,
  showOcrGenerateFb2Dialog,
  showOcrLanguagePackDialog,
  showOcrMultiLanguageDialog,
  showOcrScopeDialog,
  showOcrTemplatesDialog,
  showOcrTrainedFontsDialog,
} from '@/views/ocr/ocrDialogLaunchers';
import type {
  OcrAccuracyDialogTab,
  OcrAccuracyWorkspaceActions,
} from '@/views/ocr/OcrAccuracyDialog';
import type {
  ActiveFontTrainingRegistration,
  OcrFontTrainingRunOutcome,
  OcrFontTrainingWorkspaceActions,
} from '@/views/ocr/OcrFontTrainingDialog';
import type {
  OcrLanguagePackDialogOptions,
  OcrLanguagePackDialogOutcome,
} from '@/views/ocr/OcrLanguagePackDialog';
import type { OcrTrainedFontsWorkspaceActions } from '@/views/ocr/OcrTrainedFontsDialog';
import { resetSourceSession } from '@/views/source/sourceSession';

import {
  normalizeInlineStyles,
  remapInlineStylesForTextChange,
  stylesEqual,
} from './ocrInlineStyles';
import {
  applyOcrCatalogReport,
  ensureOcrCatalogLoaded,
  getInstalledOcrPacks,
  getKnownOcrPacks,
  getOcrCatalogReport,
  refreshInstalledOcrPacks,
  refreshOcrCatalog,
  useInstalledOcrPacks,
  useOcrCatalog,
  type OcrCatalogSnapshot,
} from './ocrCatalogStore';

import {
  appendUniqueProjectWord,
  normalizeProjectAccuracy,
  projectAccuracyEquals,
} from './ocrAccuracyHelpers';
import {
  changeAreaType,
  clampRect,
  createArea,
  cropAreas,
  deleteArea,
  isPageFullCover,
  markAreaRecognitionStale,
  markPageRecognitionsStale,
  moveAreaOrder,
  reindexReadingOrder,
  rotateArea180,
  rotateArea90Ccw,
  rotateArea90Cw,
} from './ocrAreaGeometry';
import {
  combineLanguageTokens,
  formatLanguageSpec,
  generateProjectFontId,
  getDefaultProjectTrainedFonts,
  isMultiLanguageSpec,
  isValidPackCode,
  mergeAdditiveTrainingLines,
  MULTI_LANGUAGE_PICKER_VALUE,
  parseLanguageTokens,
  parseProjectFontId,
  projectFontLanguageCode,
  rectIoU,
  replaceProjectFontTokenInSpec,
  resolveProjectDefaultLanguageSpec,
  sanitizeTrainedPackCode,
  validateProjectFontName,
} from './ocrFontTrainingHelpers';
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
  adaptiveBinarize: false,
  binarizeThreshold: 0,
  strokeWeight: 0,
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
  const cover = project.cover;
  if (!cover) return null;
  const page = project.pages.find((p) => p.id === cover.pageId);
  return isPageFullCover(page, cover) ? cover.pageId : null;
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
/* Active Font Training job tracker (close / mode-switch guard, FR-006)     */
/* ------------------------------------------------------------------------ */

const activeFontTrainingByStore = new WeakMap<AppStore, ActiveFontTrainingRegistration>();

/** Returns true while a custom font training job is executing for `store`. */
export function isFontTrainingActive(store: AppStore): boolean {
  return activeFontTrainingByStore.has(store);
}

/** Registers or clears the active custom font training job handle for `store`. */
export function setActiveFontTraining(
  store: AppStore,
  handle: ActiveFontTrainingRegistration | null,
): void {
  if (handle) {
    activeFontTrainingByStore.set(store, handle);
  } else {
    activeFontTrainingByStore.delete(store);
  }
}

/** Cancels any active font training job for `store` and clears its registration cleanly. */
export async function cancelActiveFontTraining(store: AppStore): Promise<void> {
  const active = activeFontTrainingByStore.get(store);
  if (!active) return;
  activeFontTrainingByStore.delete(store);
  await active.cancel().catch(() => undefined);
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
/* Live OCR catalog cache re-exports (backed by `ocrCatalogStore.ts`)       */
/* ------------------------------------------------------------------------ */

export {
  applyOcrCatalogReport,
  getInstalledOcrPacks,
  getKnownOcrPacks,
  getOcrCatalogReport,
  refreshInstalledOcrPacks,
  refreshOcrCatalog,
  useInstalledOcrPacks,
  useOcrCatalog,
  type OcrCatalogSnapshot,
};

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

const undoReplayQueues = new WeakMap<AppStore, Promise<void>>();

function wireUndoReplay(ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc'>): void {
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  undoCtrl.setReplayHandler((bumpedPages, fontModelRestores) => {
    const runReplay = async () => {
      if (fontModelRestores && fontModelRestores.length > 0 && ctx.rpc) {
        const sessionId = ctx.store.getState().ocrState?.sessionId;
        if (sessionId) {
          // Restore every scratch `.traineddata` sequentially before pushing updated project
          // metadata so core never observes `hasModel === true` before all model files are on disk.
          for (const restore of fontModelRestores) {
            await ctx.rpc
              .call('ocrProject.restoreFontModel', {
                sessionId,
                fontId: restore.fontId,
                revisionToken: restore.revisionToken,
              })
              .catch(() => undefined);
          }
        }
      }
      if (bumpedPages.length > 0 && ctx.rpc) {
        await flushAndBumpPages(ctx, bumpedPages).catch(() => undefined);
      } else {
        if (bumpedPages.length > 0) {
          bumpRenderRevisions(ctx.store, bumpedPages);
        }
        if (fontModelRestores && fontModelRestores.length > 0 && ctx.rpc) {
          await flushSyncState(ctx).catch(() => undefined);
        } else {
          scheduleSyncState(ctx);
        }
      }
    };

    const prev = undoReplayQueues.get(ctx.store) ?? Promise.resolve();
    const next = prev.then(runReplay, runReplay);
    undoReplayQueues.set(ctx.store, next);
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
  await cancelActiveFontTraining(ctx.store);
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
    upgradedFromOlderFormat?: boolean;
  },
  projectPath: string | null,
  fb2TreeWasVisible: boolean,
): Promise<void> {
  await closePriorSessionBeforeOcrEntry(ctx);
  resetSourceSession(ctx.store);
  ctx.undo.clear();

  const loaded = loadedDocument(opened.document);
  const upgradedDirty = Boolean(opened.upgradedFromOlderFormat);
  const ocrState = createOcrUiState({
    sessionId: opened.sessionId,
    docId: opened.docId,
    project: opened.project,
    projectPath,
    fb2TreeWasVisible,
    defaultPageView: ctx.store.getState().settings?.ocr?.defaultPageView,
    restoredViewState: projectPath ? (opened.viewState ?? null) : null,
    descriptionUserEdited: Boolean(projectPath) && hasNonEmptyOcrDescription(loaded),
    initialDirty: upgradedDirty,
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
  // Older `.fb2ocr` versions open marked modified (Save enabled, no undo entry) so users can save
  // directly into the latest format (FR-011).
  actions.setModified(ctx.store, upgradedDirty);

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
      let openErrorText = ctx.t('ocrEditor.errors.openFailed', {
        path,
        reason: errorMessage(error),
      });
      if (error instanceof RpcError && error.code === RpcErrorCode.ocrProjectUnsupportedVersion) {
        const data = error.data as { version?: number; maxSupportedVersion?: number } | undefined;
        const version = typeof data?.version === 'number' ? data.version : undefined;
        const max =
          typeof data?.maxSupportedVersion === 'number' ? data.maxSupportedVersion : undefined;
        if (version !== undefined && max !== undefined) {
          openErrorText =
            version > max
              ? ctx.t('ocrEditor.errors.unsupportedNewerVersion', { path, version, max })
              : ctx.t('ocrEditor.errors.unsupportedLegacyVersion', { path, version });
        }
      }
      await ctx.dialogs.showMessage({
        text: openErrorText,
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
  if (isFontTrainingActive(ctx.store)) {
    const stopAnswer = await ctx.dialogs.showMessage({
      text: ctx.t('ocrTraining.closeGuard.message'),
      caption: ctx.t('ocrTraining.closeGuard.caption'),
      buttons: 'yesNo',
      defaultButton: 'no',
      icon: 'warning',
      testId: 'ocr-training-close-confirm',
    });
    if (stopAnswer !== 'yes') return false;
    await cancelActiveFontTraining(ctx.store);
  }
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
  await cancelActiveFontTraining(ctx.store);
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
  // Keep the active AI conversation intact when closing OCR inside an AI-approved transition
  // (e.g. `propose_ocr_generate_fb2`) so the running turn's prompt and history are not wiped
  // mid-flight before `startRequest` re-tags `conversation.docId` onto the generated FB2 book.
  const preserveConversation =
    getAiFeature(ctx.store)?.assistant?.isDocumentTransitionInProgress?.() === true;
  ctx.store.setState((s) => ({
    statusMessage: null,
    ...(preserveConversation ? {} : { ai: { ...s.ai, conversation: emptyConversation() } }),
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

export function selectArea(
  store: AppStore,
  areaId: string | null,
  opts?: { reveal?: boolean },
): void {
  const shouldReveal = Boolean(opts?.reveal) && areaId !== null;
  actions.updateOcrState(store, (prev) => {
    if (prev.selectedAreaId === areaId && !shouldReveal) {
      return prev;
    }
    return {
      ...prev,
      selectedAreaId: areaId,
      ...(shouldReveal ? { selectedAreaRevealSeq: (prev.selectedAreaRevealSeq ?? 0) + 1 } : {}),
    };
  });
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

export function toggleHideAreaOverlays(store: AppStore, next?: boolean): void {
  actions.updateOcrState(store, (prev) => {
    const value = next ?? !prev.hideAreaOverlays;
    return prev.hideAreaOverlays === value ? prev : { ...prev, hideAreaOverlays: value };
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
  const targetPage = ocr.project.pages.find((p) => p.id === pageId);
  const isFullCover = isPageFullCover(targetPage, ocr.project.cover);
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
      const wasFullCover = isPageFullCover(page, project.cover);
      const baseAreas = wasFullCover ? [] : page.areas;
      const area = createArea({
        id: createdId,
        type,
        rect,
        existingAreas: baseAreas,
      });
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas: reindexReadingOrder([...baseAreas, area]) };
      const nextCover = wasFullCover ? null : project.cover;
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

  const isFullPageCover = isPageFullCover(page, ocr.project.cover);
  if (isFullPageCover) {
    if (ocr.activePageId === pageId && page.areas.length === 1) {
      selectArea(ctx.store, page.areas[0]!.id);
    }
    return page.areas[0]?.id ?? null;
  }
  if (isAlreadySingleFullPageImage(page)) {
    if (ocr.activePageId === pageId) {
      selectArea(ctx.store, page.areas[0]!.id);
    }
    return page.areas[0]!.id;
  }

  if (page.areas.length > 0) {
    const hasEdited = page.areas.some((a) => a.recognition?.userEdited === true);
    const text = ctx.t(
      hasEdited
        ? 'ocrEditor.dialogs.markPageImageClearEdited'
        : 'ocrEditor.dialogs.markPageImageClear',
      { count: page.areas.length },
    );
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

  if (changed && newType === 'text' && ctx.store.getState().ocrState?.selectedAreaId === areaId) {
    selectArea(ctx.store, areaId, { reveal: true });
  }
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
        if (area.type !== 'text') return area;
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

export const OCR_SEMANTIC_ROLES: readonly OcrAreaSemanticRole[] = [
  'body',
  'heading1',
  'heading2',
  'heading3',
  'subtitle',
  'cite',
  'epigraph',
  'poem',
  'note',
] as const;

export function isHeadingSemanticRole(role: OcrAreaSemanticRole | undefined | null): boolean {
  return role === 'heading1' || role === 'heading2' || role === 'heading3';
}

export function isValidSemanticRole(value: unknown): value is OcrAreaSemanticRole {
  return (
    value === 'body' ||
    value === 'heading1' ||
    value === 'heading2' ||
    value === 'heading3' ||
    value === 'subtitle' ||
    value === 'cite' ||
    value === 'epigraph' ||
    value === 'poem' ||
    value === 'note'
  );
}

export function effectiveAreaSemanticRole(
  area: Pick<OcrPageArea, 'type' | 'semanticRole' | 'sectionTitle'>,
): OcrAreaSemanticRole {
  if ((area.type as string) === 'notes') return 'note';
  if (area.type !== 'text') return 'body';
  if (isValidSemanticRole(area.semanticRole)) return area.semanticRole;
  return area.sectionTitle ? 'heading1' : 'body';
}

export function setAreaSemanticRole(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  role: OcrAreaSemanticRole,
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
        const curRole = effectiveAreaSemanticRole(area);
        const nextSectionTitle = isHeadingSemanticRole(role);
        if (
          curRole === role &&
          area.roleUserEdited === true &&
          area.sectionTitle === nextSectionTitle
        ) {
          return area;
        }
        changed = true;
        return {
          ...area,
          semanticRole: role,
          roleUserEdited: true,
          sectionTitle: nextSectionTitle,
        };
      });
      if (!changed) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...page, areas };
      return { ...project, pages };
    },
    { label: ctx.t(`ocrEditor.area.roles.${role}`) },
  );
}

export function toggleAreaSectionTitle(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
): void {
  const ocr = ctx.store.getState().ocrState;
  const page = ocr?.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!area || area.type !== 'text') return;
  const currentlyHeading = isHeadingSemanticRole(effectiveAreaSemanticRole(area));
  setAreaSemanticRole(ctx, pageId, areaId, currentlyHeading ? 'body' : 'heading1');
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

/** Updates a Text/Notes area's recognized text and inline styles from the Verification Pane (T040). */
export function editAreaRecognitionWithStyles(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  nextText: string,
  nextStyles: readonly OcrInlineStyleSpan[],
  options?: { coalesce?: boolean; label?: string },
): void {
  const normalizedStyles = normalizeInlineStyles(nextStyles, nextText);
  commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      let changed = false;
      const areas = page.areas.map((area) => {
        if (area.id !== areaId) return area;
        if (area.type !== 'text') return area;
        const prevRec = area.recognition;
        if (
          prevRec &&
          prevRec.text === nextText &&
          stylesEqual(prevRec.styles, normalizedStyles) &&
          prevRec.userEdited &&
          !prevRec.stale
        ) {
          return area;
        }
        changed = true;
        const nextRec: OcrAreaRecognition = prevRec
          ? {
              ...prevRec,
              text: nextText,
              styles: normalizedStyles,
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
              styles: normalizedStyles,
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

/** Updates a Text/Notes area's recognized plain text from the Verification Pane (remapping existing inline styles). */
export function editAreaRecognitionText(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  areaId: string,
  nextText: string,
  options?: { coalesce?: boolean; label?: string },
): void {
  const ocr = ctx.store.getState().ocrState;
  const prevRec = ocr?.project.pages
    .find((p) => p.id === pageId)
    ?.areas.find((a) => a.id === areaId)?.recognition;
  const remapped = prevRec
    ? remapInlineStylesForTextChange(prevRec.styles, prevRec.text, nextText)
    : [];
  editAreaRecognitionWithStyles(ctx, pageId, areaId, nextText, remapped, options);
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
  const ocr = ctx.store.getState().ocrState;
  const page = ocr?.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!ocr || !page || !area || area.type !== 'image') return;
  const prevCover = ocr.project.cover;
  const affectedPages = new Set<string>([pageId]);
  if (prevCover?.pageId) affectedPages.add(prevCover.pageId);
  const bumped = [...affectedPages];
  const nextCover: OcrCoverTarget = {
    kind: 'area',
    pageId,
    areaId,
    applyPageCleanup: false,
  };
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const pIdx = project.pages.findIndex((p) => p.id === pageId);
      if (pIdx < 0) return null;
      const targetPage = project.pages[pIdx]!;
      const targetArea = targetPage.areas.find((a) => a.id === areaId);
      if (!targetArea || targetArea.type !== 'image') return null;
      const sameCover =
        project.cover?.kind === nextCover.kind &&
        project.cover?.pageId === nextCover.pageId &&
        project.cover?.areaId === nextCover.areaId &&
        project.cover?.applyPageCleanup === false;
      if (sameCover && !targetArea.applyPageCleanup) return null;
      const pages = targetArea.applyPageCleanup
        ? project.pages.map((p, i) =>
            i === pIdx
              ? {
                  ...p,
                  areas: p.areas.map((a) =>
                    a.id === areaId ? { ...a, applyPageCleanup: false } : a,
                  ),
                }
              : p,
          )
        : project.pages;
      return { ...project, pages, cover: nextCover };
    },
    { label: ctx.t('ocrEditor.area.context.setCover'), bumpedPages: bumped },
  );
  if (changed && bumped.length > 0) {
    await flushAndBumpPages(ctx, bumped);
  }
}

export async function setPageAsCover(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't' | 'dialogs'>,
  pageId: string,
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  const page = ocr?.project.pages.find((p) => p.id === pageId);
  if (!ocr || !page) return false;
  if (isPageFullCover(page, ocr.project.cover)) {
    return true;
  }

  // Promote an existing single full-page Image area directly to Cover without clearing prompt.
  const alreadyFullImage = isAlreadySingleFullPageImage(page);
  if (!alreadyFullImage && page.areas.length > 0) {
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

  const createdId = nextAreaId(latest.project);
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const target = project.pages[idx]!;
      const reuseExisting = isAlreadySingleFullPageImage(target);
      const coverAreaId = reuseExisting ? target.areas[0]!.id : createdId;
      const coverArea: OcrPageArea = reuseExisting
        ? { ...target.areas[0]!, applyPageCleanup: false }
        : createArea({
            id: createdId,
            type: 'image',
            rect: { x: 0, y: 0, w: 1, h: 1 },
            existingAreas: [],
          });
      const nextCover: OcrCoverTarget = {
        kind: 'area',
        pageId,
        areaId: coverAreaId,
        applyPageCleanup: false,
      };
      const pages = project.pages.slice();
      pages[idx] = { ...target, areas: [coverArea] };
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
  const page = activeOcrPage(ocr);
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
  if (isPageFullCover(page, ocr.project.cover)) await unsetCover(ctx);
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
    // Never silently overwrite Description after user edits or on an already-populated project.
    const existingNonEmpty = opts.priorDescriptionEdited || opts.priorPageCount > 0;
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
  // Activate and select only the first newly inserted page; multi-selection stays a manual user action.
  commitProjectEdit(ctx, () => finalProject, {
    label: ctx.t('ocrEditor.addPages.undoLabel'),
    activePageId: insertedIds[0],
    selectedPageIds: insertedIds[0] ? [insertedIds[0]] : [],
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
        adaptiveBinarize: patch.adaptiveBinarize ?? Boolean(page.cleanup.adaptiveBinarize),
        binarizeThreshold: Math.round(
          clampNumber(patch.binarizeThreshold ?? page.cleanup.binarizeThreshold ?? 0, -50, 50),
        ),
        strokeWeight: Math.round(
          clampNumber(patch.strokeWeight ?? page.cleanup.strokeWeight ?? 0, -2, 2),
        ),
      };
      if (
        nextCleanup.backgroundNorm === page.cleanup.backgroundNorm &&
        nextCleanup.despeckle === page.cleanup.despeckle &&
        nextCleanup.brightness === page.cleanup.brightness &&
        nextCleanup.contrast === page.cleanup.contrast &&
        nextCleanup.invert === page.cleanup.invert &&
        nextCleanup.adaptiveBinarize === Boolean(page.cleanup.adaptiveBinarize) &&
        nextCleanup.binarizeThreshold === (page.cleanup.binarizeThreshold ?? 0) &&
        nextCleanup.strokeWeight === (page.cleanup.strokeWeight ?? 0)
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
    adaptiveBinarize: Boolean(cleanup.adaptiveBinarize),
    binarizeThreshold: Math.round(clampNumber(cleanup.binarizeThreshold ?? 0, -50, 50)),
    strokeWeight: Math.round(clampNumber(cleanup.strokeWeight ?? 0, -2, 2)),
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
/* Language pack prompts, readiness guards & recognition (US3, FR-015..018) */
/* ------------------------------------------------------------------------ */

function languageIssueDedupeKey(issue: OcrLanguageIssue): string {
  const candidates = (issue.candidateCodes ?? []).join(',');
  return `${issue.kind}:${issue.source}:${issue.code}:${issue.detectedScript ?? ''}:${candidates}`;
}

/**
 * Opens `OcrLanguagePackDialog` for a missing, installed-but-disabled, or non-trainable pack
 * and refreshes the live catalog whenever the user enables, imports, or re-checks successfully.
 */
export async function promptLanguagePackIssue(
  ctx: CommandContext,
  options: OcrLanguagePackDialogOptions,
): Promise<OcrLanguagePackDialogOutcome> {
  const outcome = await showOcrLanguagePackDialog(ctx.dialogs, { ...options, ctx });
  if (outcome === 'enabled' || outcome === 'imported' || outcome === 'recheckOk') {
    await refreshOcrCatalog(ctx.rpc, ctx.store);
  }
  return outcome;
}

/**
 * Verifies that every pack in an area or project language specification (single pack or
 * `+`-separated multi-language spec) is installed and enabled. Prompts via `OcrLanguagePackDialog`
 * when any component pack is missing or disabled; returns `true` iff all packs are ready.
 */
export async function ensureAreaLanguageReady(ctx: CommandContext, code: string): Promise<boolean> {
  const tokens = parseLanguageTokens(code);
  if (tokens.length === 0) return true;
  let catalog = await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  for (const tok of tokens) {
    if (tok.startsWith('project:')) continue;
    const installed = catalog.loaded ? catalog.packs.some((p) => p.code === tok) : true;
    if (!installed) {
      const outcome = await promptLanguagePackIssue(ctx, {
        mode: 'missing',
        code: tok,
        source: 'explicit',
      });
      if (outcome !== 'imported' && outcome !== 'recheckOk' && outcome !== 'enabled') {
        return false;
      }
      catalog = await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
      continue;
    }
    const enabledList = ctx.store.getState().settings?.ocr?.enabledLanguages;
    if (enabledList && !enabledList.includes(tok)) {
      const outcome = await promptLanguagePackIssue(ctx, {
        mode: 'disabled',
        code: tok,
        source: 'explicit',
      });
      if (outcome !== 'enabled' && outcome !== 'imported' && outcome !== 'recheckOk') {
        return false;
      }
    }
  }
  return true;
}

/**
 * Sets or clears `project.defaultLanguage` (`T072`), inherited by all `Auto` areas while strictly
 * preserving every area's existing recognized text.
 */
export function setProjectDefaultLanguage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  languageSpec: string,
): boolean {
  const normalized = formatLanguageSpec(parseLanguageTokens(languageSpec), '');
  return commitProjectEdit(
    ctx,
    (project) => {
      const currentExplicit = formatLanguageSpec(parseLanguageTokens(project.defaultLanguage), '');
      // When staying in pure Auto mode (`defaultLanguage === ''`), preserve per-base default fonts.
      if (normalized === '' && currentExplicit === '') {
        return null;
      }
      if (normalized === currentExplicit && (project.defaultLanguage ?? '') === normalized) {
        return null;
      }
      const tokens = parseLanguageTokens(normalized);
      const nextDefaultIds: string[] = [];
      const seenBases = new Set<string>();
      for (const tok of tokens) {
        const fid = parseProjectFontId(tok);
        if (!fid) continue;
        const font = (project.trainedFonts ?? []).find((f) => f.id === fid);
        const baseKey = font?.baseLanguage.trim().toLowerCase() ?? '';
        if (
          font?.hasModel &&
          !nextDefaultIds.includes(fid) &&
          (!baseKey || !seenBases.has(baseKey))
        ) {
          if (baseKey) seenBases.add(baseKey);
          nextDefaultIds.push(fid);
        }
      }
      const nextDefaultTrainedFontId = nextDefaultIds[0] ?? '';
      return {
        ...project,
        defaultLanguage: normalized,
        defaultTrainedFontId: nextDefaultTrainedFontId,
        defaultTrainedFontIds: nextDefaultIds,
      };
    },
    { label: ctx.t('ocrTraining.multiLang.projectTitle') },
  );
}

/** Opens the Project Default OCR Languages dialog (`OCR -> Recognition -> Project OCR Languages...`). */
export async function openProjectLanguagesCommand(ctx: CommandContext): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  // Seed only from explicit `project.defaultLanguage` so projects in Auto mode with per-base
  // `defaultTrainedFontIds` stay in Auto-detect mode instead of turning into a fixed override.
  const initialSpec = formatLanguageSpec(parseLanguageTokens(ocr.project.defaultLanguage), '');
  const picked = await showOcrMultiLanguageDialog(ctx.dialogs, {
    ctx,
    mode: 'project',
    initialSpec,
  });
  if (!picked) return false;
  if (picked.languageSpec) {
    const ready = await ensureAreaLanguageReady(ctx, picked.languageSpec);
    if (!ready) return false;
  }
  return setProjectDefaultLanguage(ctx, picked.languageSpec);
}

/** Opens the per-area Multi-Language picker dialog for `(pageId, areaId)`. */
export async function openAreaMultiLanguageDialog(
  ctx: CommandContext,
  pageId: string,
  areaId: string,
): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return false;
  const page = ocr.project.pages.find((p) => p.id === pageId);
  const area = page?.areas.find((a) => a.id === areaId);
  if (!area || area.type !== 'text') return false;
  await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  const currentTokens = parseLanguageTokens(area.language);
  const initialSpec =
    currentTokens.length > 0 ? area.language : resolveProjectDefaultLanguageSpec(ocr.project);
  const picked = await showOcrMultiLanguageDialog(ctx.dialogs, {
    ctx,
    mode: 'area',
    initialSpec,
  });
  if (!picked || !picked.languageSpec) return false;
  const ready = await ensureAreaLanguageReady(ctx, picked.languageSpec);
  if (!ready) return false;
  setAreaLanguage(ctx, pageId, areaId, picked.languageSpec);
  if (picked.alsoSetProjectDefault) {
    setProjectDefaultLanguage(ctx, picked.languageSpec);
  }
  return true;
}

/**
 * Assigns `language` to `(pageId, areaId)` only after confirming all packs are installed and
 * enabled, leaving the previous area language untouched if the user cancels the prompt.
 * Selecting `MULTI_LANGUAGE_PICKER_VALUE` (`__multi__`) opens the Multi-Language picker dialog.
 */
export async function selectAreaLanguageWithPrompt(
  ctx: CommandContext,
  pageId: string,
  areaId: string,
  language: string,
): Promise<boolean> {
  if (language === MULTI_LANGUAGE_PICKER_VALUE) {
    return openAreaMultiLanguageDialog(ctx, pageId, areaId);
  }
  const ready = await ensureAreaLanguageReady(ctx, language);
  if (!ready) return false;
  setAreaLanguage(ctx, pageId, areaId, language);
  return true;
}

/**
 * Pre-flight guard for Font Training (US1 / FR-018): ensures `code` is installed, trainable
 * (`tessdata_best`), and enabled in Settings > OCR, prompting via `OcrLanguagePackDialog` if not.
 */
export async function ensureTrainableBasePack(ctx: CommandContext, code: string): Promise<boolean> {
  const normalized = code.trim();
  if (!normalized) return false;
  await refreshOcrCatalog(ctx.rpc, ctx.store);
  let pack = getInstalledOcrPacks(ctx.store).find((p) => p.code === normalized);

  if (!pack) {
    const outcome = await promptLanguagePackIssue(ctx, {
      mode: 'missing',
      code: normalized,
      source: 'explicit',
    });
    if (outcome !== 'imported' && outcome !== 'recheckOk' && outcome !== 'enabled') {
      return false;
    }
    pack = getInstalledOcrPacks(ctx.store).find((p) => p.code === normalized);
    if (!pack) return false;
  }

  const trainable = pack.trainable === true || pack.modelPrecision === 'best';
  if (!trainable) {
    const outcome = await promptLanguagePackIssue(ctx, {
      mode: 'notTrainable',
      code: normalized,
      source: 'explicit',
    });
    if (outcome !== 'imported' && outcome !== 'recheckOk') {
      return false;
    }
    pack = getInstalledOcrPacks(ctx.store).find((p) => p.code === normalized);
    if (!pack || !(pack.trainable === true || pack.modelPrecision === 'best')) {
      return false;
    }
  }

  const enabledList = ctx.store.getState().settings?.ocr?.enabledLanguages;
  if (enabledList && !enabledList.includes(normalized)) {
    const outcome = await promptLanguagePackIssue(ctx, {
      mode: 'disabled',
      code: normalized,
      source: 'explicit',
    });
    if (outcome !== 'enabled' && outcome !== 'imported' && outcome !== 'recheckOk') {
      return false;
    }
  }

  return true;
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
  if (!page || !area || area.type !== 'text') return false;

  // Never silently overwrite manually edited text (FR-023, T041).
  if (area.recognition?.userEdited) {
    if (!(await confirmOverwriteEditedText(ctx))) return false;
  }

  await flushSyncState(ctx);
  let ignoreDetectedScriptMismatch = false;
  const promptedKeys = new Set<string>();

  for (;;) {
    let jobId: string | null = null;
    let cancelled = false;
    const modal = startModalJob(
      ctx.t('ocrEditor.progress.recognizing', { done: 0, total: 1 }),
      () => {
        cancelled = true;
        if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
      },
    );
    let result;
    try {
      result = await rpc.runJob(
        'ocrProject.recognizeArea',
        {
          sessionId: ocr.sessionId,
          pageId,
          areaId,
          ...(ignoreDetectedScriptMismatch ? { ignoreDetectedScriptMismatch: true } : {}),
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
        text: ctx.t('ocrEditor.errors.recognizeFailed', { reason: errorMessage(error) }),
        caption: ctx.t('dialog.error.caption'),
        icon: 'error',
        testId: 'ocr-recognize-failed',
      });
      return false;
    }
    modal.end();

    if (cancelled) return false;

    if (result.languageIssue) {
      const issue = result.languageIssue;
      const issueKey = languageIssueDedupeKey(issue);
      if (promptedKeys.has(issueKey)) return false;
      promptedKeys.add(issueKey);

      const outcome = await promptLanguagePackIssue(ctx, {
        mode: issue.kind,
        code: issue.code,
        source: issue.source,
        detectedScript: issue.detectedScript,
        candidateCodes: issue.candidateCodes,
        affectedAreas: issue.affectedAreas,
      });
      if (outcome === 'enabled' || outcome === 'imported' || outcome === 'recheckOk') {
        continue;
      }
      if (outcome === 'continueEnabled' && issue.source === 'auto') {
        ignoreDetectedScriptMismatch = true;
        continue;
      }
      return false;
    }

    const recognition = result.recognition;
    if (!recognition) {
      return false;
    }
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
      {
        label: ctx.t(
          opts.reRecognize
            ? 'ocrEditor.area.context.reRecognize'
            : 'ocrEditor.area.context.recognize',
        ),
      },
    );
    return true;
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
    if (area.type !== 'text') continue;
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
  const targetLanguageByKey = new Map<string, string>();
  let hasEditedTarget = false;

  for (const page of ocr.project.pages) {
    if (!targetPageSet.has(page.id) || page.ignored || (fullCoverId && page.id === fullCoverId)) {
      continue;
    }
    const orderedTextual = page.areas
      .filter((a) => a.type === 'text')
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
      targetLanguageByKey.set(`${page.id}:${area.id}`, area.language);
    }
  }

  if (targets.length === 0) return 0;

  if (hasEditedTarget) {
    if (!(await confirmOverwriteEditedText(ctx))) return 0;
  }

  await flushSyncState(ctx);
  wireUndoReplay(ctx);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  const before = undoCtrl.capture();

  const completedTargetKeys = new Set<string>();
  const skipLanguageCodes: string[] = [];
  const promptedKeys = new Set<string>();
  let ignoreDetectedScriptMismatch = false;
  let completedCount = 0;

  const applyCompleted = (pageId: string, areaId: string, recognition: OcrAreaRecognition) => {
    completedTargetKeys.add(`${pageId}:${areaId}`);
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

  try {
    for (;;) {
      const uncompletedTargets = targets.filter(
        (target) => !completedTargetKeys.has(`${target.pageId}:${target.areaId}`),
      );
      const latestProject = ctx.store.getState().ocrState?.project ?? ocr.project;
      const projectDefSpec = resolveProjectDefaultLanguageSpec(latestProject);
      const hasUnskippedRemaining = uncompletedTargets.some((target) => {
        const rawLang = targetLanguageByKey.get(`${target.pageId}:${target.areaId}`) ?? '';
        const effectiveSpec = rawLang && rawLang !== 'auto' ? rawLang : projectDefSpec;
        if (!effectiveSpec || effectiveSpec === 'auto') return true;
        const tokens = parseLanguageTokens(effectiveSpec);
        if (tokens.length === 0) return true;
        return !tokens.some(
          (tok) => !tok.startsWith('project:') && skipLanguageCodes.includes(tok),
        );
      });
      if (!hasUnskippedRemaining) break;

      let jobId: string | null = null;
      let cancelled = false;
      const modal = startModalJob(
        ctx.t('ocrEditor.progress.recognizing', {
          done: completedCount,
          total: targets.length,
        }),
        () => {
          cancelled = true;
          if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
        },
      );

      let result;
      try {
        result = await rpc.runJob(
          'ocrProject.recognizeScope',
          {
            sessionId: ocr.sessionId,
            targets: uncompletedTargets,
            overwriteExisting,
            ...(ignoreDetectedScriptMismatch ? { ignoreDetectedScriptMismatch: true } : {}),
            ...(skipLanguageCodes.length > 0 ? { skipLanguageCodes: [...skipLanguageCodes] } : {}),
          },
          {
            onStart: (id) => {
              jobId = id;
            },
            onProgress: (progress) => {
              const total = progress.total > 0 ? progress.total : uncompletedTargets.length;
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
        modal.end();
        if (!cancelled && !(error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
          await ctx.dialogs.showMessage({
            text: ctx.t('ocrEditor.errors.recognizeFailed', { reason: errorMessage(error) }),
            caption: ctx.t('dialog.error.caption'),
            icon: 'error',
            testId: 'ocr-recognize-failed',
          });
        }
        break;
      }
      modal.end();

      if (cancelled || result.cancelled) break;

      if (result.languageIssue) {
        const issue = result.languageIssue;
        const issueKey = languageIssueDedupeKey(issue);
        if (promptedKeys.has(issueKey)) break;
        promptedKeys.add(issueKey);

        const outcome = await promptLanguagePackIssue(ctx, {
          mode: issue.kind,
          code: issue.code,
          source: issue.source,
          detectedScript: issue.detectedScript,
          candidateCodes: issue.candidateCodes,
          affectedAreas: issue.affectedAreas,
        });
        if (outcome === 'enabled' || outcome === 'imported' || outcome === 'recheckOk') {
          await flushSyncState(ctx);
          continue;
        }
        if (outcome === 'continueEnabled' && issue.source === 'auto') {
          ignoreDetectedScriptMismatch = true;
          await flushSyncState(ctx);
          continue;
        }
        if (issue.source === 'explicit' && issue.code) {
          if (!skipLanguageCodes.includes(issue.code)) {
            skipLanguageCodes.push(issue.code);
          }
          await flushSyncState(ctx);
          continue;
        }
        break;
      }

      break;
    }
  } finally {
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
  if (!page || !area || area.type !== 'text') return false;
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
  if (!page || !area || area.type !== 'text') return false;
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
    const textual = page.areas.filter((a) => a.type === 'text').sort((a, b) => a.order - b.order);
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

export async function analyzePagesDirect(
  ctx: CommandContext,
  pageIds: readonly string[],
  markHeadersFootersIgnored: boolean,
  detectTitles?: boolean,
): Promise<boolean> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || pageIds.length === 0) return false;
  const effectiveDetectTitles =
    detectTitles ?? ctx.store.getState().settings?.ocr?.autoDetectTitles ?? true;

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
        detectTitles: effectiveDetectTitles,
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
          const prevEditedTextAreas = page.areas.filter(
            (a) => a.type === 'text' && a.roleUserEdited,
          );
          const usedPrevEdited = new Set<string>();
          const sanitized: OcrPageArea[] = detected.map((area) => {
            const isTextual = area.type === 'text';
            const clamped = clampRect(area.rect);
            let role: OcrAreaSemanticRole = 'body';
            let roleUserEdited = false;
            if (area.type === 'text') {
              if (area.roleUserEdited && isValidSemanticRole(area.semanticRole)) {
                role = area.semanticRole;
                roleUserEdited = true;
              } else {
                let bestPrev: OcrPageArea | null = null;
                let bestIoU = 0.5;
                for (const prev of prevEditedTextAreas) {
                  if (usedPrevEdited.has(prev.id)) continue;
                  const iou = rectIoU(prev.rect, clamped);
                  if (iou >= bestIoU) {
                    bestIoU = iou;
                    bestPrev = prev;
                  }
                }
                if (bestPrev) {
                  usedPrevEdited.add(bestPrev.id);
                  role = isValidSemanticRole(bestPrev.semanticRole)
                    ? bestPrev.semanticRole
                    : bestPrev.sectionTitle
                      ? 'heading1'
                      : 'body';
                  roleUserEdited = true;
                } else if (effectiveDetectTitles && isValidSemanticRole(area.semanticRole)) {
                  role = area.semanticRole;
                }
              }
            }
            return {
              ...area,
              id: nextId(),
              rect: clamped,
              semanticRole: role,
              roleUserEdited,
              sectionTitle: isHeadingSemanticRole(role),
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
  detectTitles?: boolean,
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
    detectTitles,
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

/**
 * Applies `template` strictly to `pageIds` in one undoable edit (Feature 028 `T058`).
 * Returns affected page and added area counts so callers can report exact scope results.
 */
export function applyTemplateToPageIds(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  template: OcrAreaTemplate,
  pageIds: readonly string[],
  mode: TemplateApplyMode,
): { affectedPages: number; addedAreas: number } {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || pageIds.length === 0) return { affectedPages: 0, addedAreas: 0 };

  let bumpedCoverPage: string | null = null;
  let affectedPages = 0;
  let addedAreas = 0;
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const applied = applyTemplateToPages(project, template, pageIds, mode);
      if (applied.affectedPageIds.length === 0) return null;
      bumpedCoverPage = applied.clearedCoverPageId;
      affectedPages = applied.affectedPageIds.length;
      addedAreas = applied.addedAreas;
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
  return { affectedPages, addedAreas };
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

  applyTemplateToPageIds(
    ctx,
    template,
    resolved.map((p) => p.id),
    mode,
  );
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
  detectTitles?: boolean;
} = {
  kind: 'all',
  markHeadersFooters: true,
};

/** Test-only helper to reset in-memory sticky Auto Layout defaults between unit tests. */
export function resetAutoAnalyzeSessionPrefs(): void {
  lastAutoAnalyzePrefs = { kind: 'all', markHeadersFooters: true };
}

export async function runAnalyzeLayoutCommand(
  ctx: CommandContext,
  options: { defaultKind?: OcrPageScopeKind } = {},
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  if (getInstalledOcrPacks(ctx.store).length === 0 && ctx.rpc) {
    try {
      await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
    } catch {
      // Keep working when catalog RPC is unavailable (e.g. disconnected or minimal unit mocks).
    }
  }
  const latestOcr = ctx.store.getState().ocrState;
  if (!latestOcr) return;
  const requestedKind = options.defaultKind ?? lastAutoAnalyzePrefs.kind;
  const stickyKind: OcrPageScopeKind =
    requestedKind === 'selected' && latestOcr.selectedPageIds.length <= 1 ? 'all' : requestedKind;
  const currentSettings = ctx.store.getState().settings;
  const ocrSettings = currentSettings?.ocr;
  const defaultDetectTitles = ocrSettings?.autoDetectTitles ?? true;
  const defaultDetectInlineStyles = ocrSettings?.autoDetectInlineStyles ?? true;
  const defaultDetectScripts = ocrSettings?.autoDetectScripts ?? true;
  const currentEnabledLangs = ocrSettings?.enabledLanguages ?? ['eng', 'rus'];
  const installedPacks = getInstalledOcrPacks(ctx.store);
  const languageOptions = installedPacks.map((pack) => ({
    code: pack.code,
    label: `${ocrLanguageDisplayName(ctx.t, i18n, pack.code, pack.fb2Lang)} (${pack.code})`,
  }));
  const installedCodes = new Set(installedPacks.map((p) => p.code));
  const initialSelectedLangs = currentEnabledLangs.filter((code) => installedCodes.has(code));

  const choice = await showOcrScopeDialog(ctx.dialogs, {
    caption: ctx.t('ocrEditor.toolbar.analyze'),
    totalPages: latestOcr.project.pages.length,
    activePageNumber: activePageNumberOf(latestOcr.project, latestOcr.activePageId),
    selectedPageCount: latestOcr.selectedPageIds.length,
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
      {
        id: 'detectTitles',
        label: ctx.t('ocrEditor.scopeDialog.detectTitles'),
        defaultChecked: defaultDetectTitles,
        testId: 'ocr-scope-detect-titles',
        tipText: ctx.t('tip.ocrEditor.detectTitles'),
      },
      {
        id: 'detectInlineStyles',
        label: ctx.t('ocr.settings.autoDetectInlineStyles'),
        defaultChecked: defaultDetectInlineStyles,
        testId: 'ocr-scope-detect-inline-styles',
        tipText: ctx.t('tip.settings.ocr.autoDetectInlineStyles'),
      },
      {
        id: 'detectScripts',
        label: ctx.t('ocr.settings.autoDetectScripts'),
        defaultChecked: defaultDetectScripts,
        testId: 'ocr-scope-detect-scripts',
        tipText: ctx.t('tip.settings.ocr.autoDetectScripts'),
      },
    ],
    ...(languageOptions.length > 0
      ? {
          languageChecklist: {
            label: ctx.t('ocr.settings.languagesLabel'),
            options: languageOptions,
            selectedCodes: initialSelectedLangs,
            emptyErrorText: ctx.t('ocr.settings.noEnabledInstalled'),
            tipText: ctx.t('tip.settings.ocr.language'),
          },
        }
      : {}),
  });
  if (!choice) return;
  const detectTitles = Boolean(choice.checkboxes.detectTitles);
  const detectInlineStyles = Boolean(choice.checkboxes.detectInlineStyles);
  const detectScripts = Boolean(choice.checkboxes.detectScripts);
  const nextSelectedLangs = choice.selectedLanguages;

  const ocrPatch: Partial<NonNullable<NonNullable<typeof currentSettings>['ocr']>> = {};
  if (detectTitles !== defaultDetectTitles) ocrPatch.autoDetectTitles = detectTitles;
  if (detectInlineStyles !== defaultDetectInlineStyles) {
    ocrPatch.autoDetectInlineStyles = detectInlineStyles;
  }
  if (detectScripts !== defaultDetectScripts) ocrPatch.autoDetectScripts = detectScripts;
  if (nextSelectedLangs && nextSelectedLangs.length > 0) {
    const prevSet = new Set(initialSelectedLangs);
    const langsChanged =
      nextSelectedLangs.length !== prevSet.size || nextSelectedLangs.some((c) => !prevSet.has(c));
    if (langsChanged) {
      ocrPatch.enabledLanguages = nextSelectedLangs;
    }
  }
  if (Object.keys(ocrPatch).length > 0) {
    const nextOcr = {
      folder: ocrSettings?.folder ?? '',
      autoDetect: ocrSettings?.autoDetect ?? true,
      enabledLanguages: currentEnabledLangs,
      ...ocrSettings,
      ...ocrPatch,
    };
    if (currentSettings) {
      actions.setSettings(ctx.store, {
        ...currentSettings,
        ocr: nextOcr,
      });
    }
    if (ctx.rpc) {
      try {
        const saved = await ctx.rpc.call('settings.set', { patch: { ocr: nextOcr } });
        if (saved?.settings) {
          actions.setSettings(ctx.store, saved.settings);
        }
      } catch {
        // Keep the in-memory settings applied even if settings.set is mocked/unavailable.
      }
    }
  }

  lastAutoAnalyzePrefs = {
    kind: choice.scope.kind,
    fromPage: 'fromPage' in choice.scope ? choice.scope.fromPage : undefined,
    toPage: 'toPage' in choice.scope ? choice.scope.toPage : undefined,
    markHeadersFooters: Boolean(choice.checkboxes.markHeadersFooters),
    detectTitles,
  };
  const resolved = resolvePageScope(
    latestOcr.project.pages,
    choice.scope,
    latestOcr.activePageId,
    latestOcr.selectedPageIds,
    {
      skipIgnored: true,
      skipFullCoverPageId: fullCoverPageIdOf(latestOcr.project),
    },
  );
  await analyzePagesWithConflictCheck(
    ctx,
    resolved,
    Boolean(choice.checkboxes.markHeadersFooters),
    detectTitles,
  );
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
  await showOcrTemplatesDialog(ctx.dialogs, {
    rpc,
    dialogs: ctx.dialogs,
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

/**
 * Runs local offline OSD auto-rotation over explicit `pageIds`, remapping existing area boxes and
 * recording one Undo step (shared by `OCR -> Page Transforms -> Auto-Rotate` and AI OCR tools).
 */
export async function autoRotatePages(
  ctx: CommandContext,
  pageIds: readonly string[],
): Promise<number> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || pageIds.length === 0) return 0;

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
      'ocrProject.autoRotate',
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
    const deltaByPage = new Map<string, 90 | 180 | 270>();
    for (const item of res.results) {
      if (item.deltaCw === 90 || item.deltaCw === 180 || item.deltaCw === 270) {
        deltaByPage.set(item.pageId, item.deltaCw);
      }
    }
    if (deltaByPage.size === 0) return 0;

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
    return changedIds.length;
  } catch (error) {
    if (!cancelled && !(error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      actions.setStatusMessage(ctx.store, errorMessage(error));
    }
    return 0;
  } finally {
    modal.end();
  }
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
  await autoRotatePages(
    ctx,
    resolved.map((p) => p.id),
  );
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

  // Step 2: Active training / unsaved changes prompt
  if (isFontTrainingActive(ctx.store) || initialOcr.modified || ctx.store.getState().modified) {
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
  const defaultLinkSup = ctx.store.getState().settings?.ocrEditor?.linkSuperscriptNotes ?? true;
  const dialogChoice = await showOcrGenerateFb2Dialog(ctx.dialogs, currentOcr.project, {
    rejoinHyphens: defaultRejoin,
    mergeParagraphs: defaultMerge,
    linkSuperscriptNotes: defaultLinkSup,
  });
  if (!dialogChoice) return;

  if (
    dialogChoice.rejoinHyphens !== defaultRejoin ||
    dialogChoice.mergeParagraphs !== defaultMerge ||
    dialogChoice.linkSuperscriptNotes !== defaultLinkSup
  ) {
    await rpc
      .call('settings.set', {
        patch: {
          ocrEditor: {
            rejoinHyphens: dialogChoice.rejoinHyphens,
            mergeParagraphs: dialogChoice.mergeParagraphs,
            linkSuperscriptNotes: dialogChoice.linkSuperscriptNotes,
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
        linkSuperscriptNotes: dialogChoice.linkSuperscriptNotes,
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

    const warnings = (result.summary.warnings ?? []).filter((w) => w.trim().length > 0);
    const doneSummary = ctx.t('ocrEditor.generateDialog.doneSummary', {
      pages: result.summary.pagesProcessed,
      reused: result.summary.areasReused,
      recognized: result.summary.areasRecognizedOnFly,
      images: result.summary.imagesCropped,
      notes: result.summary.notesCount,
    });
    actions.setStatusMessage(
      ctx.store,
      warnings.length > 0 ? `${doneSummary} ${warnings.join(' ')}` : doneSummary,
    );
    if (warnings.length > 0) {
      await ctx.dialogs.showMessage({
        text: warnings.join('\n'),
        caption: ctx.t('ocrEditor.generateDialog.caption'),
        icon: 'warning',
        testId: 'ocr-generate-warnings',
      });
    }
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

/* -------------------------------------------------------------------------- */
/* Feature 027 (US1 & US2): Project Trained Font Lifecycle & Commands         */
/* -------------------------------------------------------------------------- */

/**
 * Creates a new named custom project font and optionally forks existing training-line snapshots
 * from `forkFromFontId` via `ocrProject.forkTrainingLines` (`FR-009`).
 */
export async function createProjectTrainedFont(
  ctx: CommandContext,
  params: {
    id?: string;
    name: string;
    baseLanguage: string;
    forkFromFontId?: string;
    initialSamples?: OcrTrainingSampleLine[];
  },
): Promise<OcrProjectTrainedFont | null> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return null;
  const existing = ocr.project.trainedFonts ?? [];
  const trimmedName = params.name.trim();
  if (validateProjectFontName(trimmedName, existing) !== null) return null;

  const baseLanguage = params.baseLanguage.trim() || 'eng';
  const requestedId =
    params.id && !existing.some((f) => f.id === params.id)
      ? params.id
      : generateProjectFontId(existing);
  const created: OcrProjectTrainedFont = {
    id: requestedId,
    name: trimmedName,
    baseLanguage,
    modelEntry: '',
    hasModel: false,
    iteration: 0,
    baselineCer: -1,
    trainedCer: -1,
    samples: [],
    history: [],
  };

  wireUndoReplay(ctx);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  const before = undoCtrl.capture();
  if (!before) return null;

  let forkedLines: OcrTrainingSampleLine[] = [];
  if (params.forkFromFontId && ctx.rpc) {
    // Sync before forking so core holds the latest source font metadata and line snapshots.
    await flushSyncState(ctx);
    const res = await ctx.rpc.call('ocrProject.forkTrainingLines', {
      sessionId: ocr.sessionId,
      sourceFontId: params.forkFromFontId,
      targetFontId: created.id,
    });
    forkedLines = res.lines ?? [];
  }

  const extraSamples = params.initialSamples ?? [];
  const seenSampleIds = new Set(forkedLines.map((l) => l.id));
  const combinedSamples = [...forkedLines, ...extraSamples.filter((l) => !seenSampleIds.has(l.id))];

  const finalFont: OcrProjectTrainedFont = {
    ...created,
    samples: combinedSamples,
  };

  actions.updateOcrState(ctx.store, (prev) => ({
    ...prev,
    modified: true,
    project: {
      ...prev.project,
      trainedFonts: [...(prev.project.trainedFonts ?? []), finalFont],
    },
  }));

  const after = undoCtrl.capture();
  if (after) {
    undoCtrl.record(ctx.t('ocrTraining.trainer.createConfirmButton'), before, after);
  }
  await flushSyncState(ctx);
  return finalFont;
}

/** Renames a project trained font in place; referencing areas keep `project:<id>` so badges update seamlessly. */
/**
 * Updates `baseLanguage` on an untrained project font (before Iteration 1 produces a `.traineddata`
 * model) so AI font-training proposals can switch base language cleanly (`T060`).
 */
export function setProjectTrainedFontBaseLanguage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  fontId: string,
  baseLanguage: string,
): boolean {
  const trimmed = baseLanguage.trim();
  if (!trimmed) return false;
  return commitProjectEdit(
    ctx,
    (project) => {
      const fonts = project.trainedFonts ?? [];
      const target = fonts.find((f) => f.id === fontId);
      if (!target || target.hasModel || target.baseLanguage === trimmed) return null;
      return {
        ...project,
        trainedFonts: fonts.map((font) =>
          font.id === fontId ? { ...font, baseLanguage: trimmed } : font,
        ),
      };
    },
    { label: ctx.t('ocrTraining.trainer.title') },
  );
}

/**
 * Applies text updates to specific recognized areas in one undoable edit (used when
 * `update_ocr_accuracy_rules({ action: 'apply_substitutions', includeUserEdited: true })`
 * explicitly opts into updating manually edited areas too, `T065`).
 */
export function applyAreaTextSubstitutions(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  updates: ReadonlyMap<string, string>,
): { updatedAreas: number; updatedPages: number } {
  if (updates.size === 0) return { updatedAreas: 0, updatedPages: 0 };
  let updatedAreas = 0;
  let updatedPages = 0;
  commitProjectEdit(
    ctx,
    (project) => {
      let anyChanged = false;
      const pages = project.pages.map((page) => {
        let pageChanged = false;
        const areas = page.areas.map((area) => {
          const key = `${page.id}:${area.id}`;
          const nextText = updates.get(key);
          if (nextText === undefined || !area.recognition || area.recognition.text === nextText) {
            return area;
          }
          anyChanged = true;
          pageChanged = true;
          updatedAreas += 1;
          return {
            ...area,
            recognition: {
              ...area.recognition,
              text: nextText,
              styles: remapInlineStylesForTextChange(
                area.recognition.styles,
                area.recognition.text,
                nextText,
              ),
            },
          };
        });
        if (pageChanged) updatedPages += 1;
        return pageChanged ? { ...page, areas } : page;
      });
      return anyChanged ? { ...project, pages } : null;
    },
    { label: ctx.t('menu.training.applySubstitutions').replace(/&/g, '') },
  );
  return { updatedAreas, updatedPages };
}

export function renameProjectTrainedFont(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  fontId: string,
  newName: string,
): boolean {
  const trimmed = newName.trim();
  return commitProjectEdit(
    ctx,
    (project) => {
      const fonts = project.trainedFonts ?? [];
      const target = fonts.find((f) => f.id === fontId);
      if (!target || target.name === trimmed) return null;
      if (validateProjectFontName(trimmed, fonts, fontId) !== null) return null;
      return {
        ...project,
        trainedFonts: fonts.map((font) => (font.id === fontId ? { ...font, name: trimmed } : font)),
      };
    },
    { label: ctx.t('ocrTraining.manager.renameCaption') },
  );
}

/**
 * Sets or clears `project.defaultTrainedFontId` (`FR-012`). Strictly preserves every area's
 * language and already-recognized text intact.
 */
export function setProjectDefaultTrainedFont(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  fontId: string | null,
  clearFontId?: string,
): boolean {
  return commitProjectEdit(
    ctx,
    (project) => {
      const nextId = fontId ?? '';
      const currentId = project.defaultTrainedFontId ?? '';
      const currentIds = getDefaultProjectTrainedFonts(project).map((f) => f.id);
      const currentDefLang = project.defaultLanguage ?? '';
      if (nextId) {
        const font = (project.trainedFonts ?? []).find((f) => f.id === nextId);
        if (!font || !font.hasModel) return null;
        // Maintain one default trained font per base language so designating a Russian font
        // preserves an English default font and leaves Auto's other enabled languages active.
        const nextIds: string[] = [];
        let placed = false;
        for (const existingId of currentIds) {
          if (existingId === nextId) {
            if (!placed) {
              nextIds.push(nextId);
              placed = true;
            }
            continue;
          }
          const existingFont = (project.trainedFonts ?? []).find((f) => f.id === existingId);
          if (existingFont && existingFont.baseLanguage === font.baseLanguage) {
            if (!placed) {
              nextIds.push(nextId);
              placed = true;
            }
          } else {
            nextIds.push(existingId);
          }
        }
        if (!placed) nextIds.push(nextId);
        // Only modify `defaultLanguage` when the project already has an explicit language override;
        // when empty, keep it empty so Auto stays active across all enabled Settings languages.
        const nextDefLang = currentDefLang
          ? combineLanguageTokens(currentDefLang, projectFontLanguageCode(nextId), project)
          : '';
        const sameIds =
          nextIds.length === currentIds.length && nextIds.every((id, i) => id === currentIds[i]);
        if (nextId === currentId && sameIds && nextDefLang === currentDefLang) return null;
        return {
          ...project,
          defaultTrainedFontId: nextId,
          defaultTrainedFontIds: nextIds,
          defaultLanguage: nextDefLang,
        };
      }
      const targetClearId = clearFontId || currentId;
      const prevFont = (project.trainedFonts ?? []).find((f) => f.id === targetClearId);
      const nextIds = targetClearId ? currentIds.filter((id) => id !== targetClearId) : [];
      const nextDefLang =
        targetClearId && isMultiLanguageSpec(currentDefLang)
          ? replaceProjectFontTokenInSpec(
              currentDefLang,
              targetClearId,
              prevFont?.baseLanguage ?? null,
              '',
            )
          : targetClearId && currentDefLang === projectFontLanguageCode(targetClearId)
            ? ''
            : currentDefLang;
      const nextDefaultId =
        targetClearId && currentId !== targetClearId && nextIds.includes(currentId)
          ? currentId
          : (nextIds[0] ?? '');
      const sameIds =
        nextIds.length === currentIds.length && nextIds.every((id, i) => id === currentIds[i]);
      if (nextDefaultId === currentId && sameIds && nextDefLang === currentDefLang) return null;
      return {
        ...project,
        defaultTrainedFontId: nextDefaultId,
        defaultTrainedFontIds: nextIds,
        defaultLanguage: nextDefLang,
      };
    },
    {
      label: ctx.t(
        fontId ? 'ocrTraining.manager.setDefaultButton' : 'ocrTraining.manager.clearDefaultButton',
      ),
    },
  );
}

/**
 * Deletes a project trained font (`FR-009`), clearing `defaultTrainedFontId` if matching and
 * replacing `project:<fontId>` inside any single or multi-language area / project default spec
 * back to `font.baseLanguage` while strictly preserving `area.recognition` intact.
 */
export function deleteProjectTrainedFont(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  fontId: string,
): boolean {
  return commitProjectEdit(
    ctx,
    (project) => {
      const fonts = project.trainedFonts ?? [];
      const target = fonts.find((f) => f.id === fontId);
      if (!target) return null;
      const targetRef = projectFontLanguageCode(fontId);
      const pages = project.pages.map((page) => {
        let changed = false;
        const areas = page.areas.map((area) => {
          if (!parseLanguageTokens(area.language).includes(targetRef)) return area;
          changed = true;
          return {
            ...area,
            language: replaceProjectFontTokenInSpec(
              area.language,
              fontId,
              target.baseLanguage,
              'auto',
            ),
          };
        });
        return changed ? { ...page, areas } : page;
      });
      const nextDefaultLanguage = parseLanguageTokens(project.defaultLanguage).includes(targetRef)
        ? replaceProjectFontTokenInSpec(project.defaultLanguage, fontId, target.baseLanguage, '')
        : (project.defaultLanguage ?? '');
      const nextDefaultIds = getDefaultProjectTrainedFonts(project)
        .map((f) => f.id)
        .filter((id) => id !== fontId);
      return {
        ...project,
        pages,
        trainedFonts: fonts.filter((f) => f.id !== fontId),
        defaultTrainedFontId:
          project.defaultTrainedFontId &&
          project.defaultTrainedFontId !== fontId &&
          nextDefaultIds.includes(project.defaultTrainedFontId)
            ? project.defaultTrainedFontId
            : (nextDefaultIds[0] ?? ''),
        defaultTrainedFontIds: nextDefaultIds,
        defaultLanguage: nextDefaultLanguage,
      };
    },
    { label: ctx.t('ocrTraining.manager.deleteCaption') },
  );
}

/** Updates a font's base language while `!font.hasModel` (before first accepted iteration). */
export function updateProjectFontBaseLanguage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  fontId: string,
  baseLanguage: string,
): boolean {
  const code = baseLanguage.trim();
  if (!code) return false;
  return commitProjectEdit(
    ctx,
    (project) => {
      const fonts = project.trainedFonts ?? [];
      const target = fonts.find((f) => f.id === fontId);
      if (!target || target.hasModel || target.baseLanguage === code) return null;
      return {
        ...project,
        trainedFonts: fonts.map((font) =>
          font.id === fontId ? { ...font, baseLanguage: code } : font,
        ),
      };
    },
    { label: ctx.t('ocrTraining.trainer.baseLangLabel') },
  );
}

/** Updates a project font's training sample lines with Undo support and debounced `syncState`. */
export function updateProjectFontSamples(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  fontId: string,
  updater: (samples: OcrTrainingSampleLine[]) => OcrTrainingSampleLine[],
  opts: { label?: string; coalesceKey?: string } = {},
): boolean {
  return commitProjectEdit(
    ctx,
    (project) => {
      const fonts = project.trainedFonts ?? [];
      const target = fonts.find((f) => f.id === fontId);
      if (!target) return null;
      const nextSamples = updater(target.samples);
      if (nextSamples === target.samples) return null;
      return {
        ...project,
        trainedFonts: fonts.map((font) =>
          font.id === fontId ? { ...font, samples: nextSamples } : font,
        ),
      };
    },
    {
      label: opts.label ?? ctx.t('ocrTraining.trainer.title'),
      ...(opts.coalesceKey ? { coalesceKey: opts.coalesceKey } : {}),
    },
  );
}

export interface ApplyTrainedFontBatchItem {
  fontId: string;
  candidateId: string;
  trainedSamples?: readonly OcrTrainingSampleLine[];
}

export interface ApplyTrainedFontBatchResult {
  appliedFontIds: string[];
  error?: unknown;
}

/**
 * Applies one or more accepted font-training candidates atomically: flushes pending `syncState`
 * before each RPC, merges each font's trained sample lines, applies any optional area language
 * update, syncs the final state to Core, and records a single Undo/Redo entry carrying every
 * font's scratch revision pair (`FR-008`, RC-6).
 */
export async function applyTrainedFontBatch(
  ctx: CommandContext,
  params: {
    items: readonly ApplyTrainedFontBatchItem[];
    setAsDefault?: boolean;
    areaLanguageUpdate?: { pageId: string; areaId: string; language: string };
  },
): Promise<ApplyTrainedFontBatchResult> {
  const rpc = ctx.rpc;
  const initialOcr = ctx.store.getState().ocrState;
  if (!rpc || !initialOcr || params.items.length === 0) {
    return { appliedFontIds: [] };
  }

  wireUndoReplay(ctx);
  await flushSyncState(ctx);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  const before = undoCtrl.capture();
  if (!before) return { appliedFontIds: [] };

  const sessionId = initialOcr.sessionId;
  const appliedFontIds: string[] = [];
  const revisionPairs: Array<{
    fontId: string;
    beforeRevisionToken?: string | null;
    afterRevisionToken?: string | null;
  }> = [];
  let latestProject = ctx.store.getState().ocrState?.project ?? initialOcr.project;
  let caughtError: unknown = undefined;

  const commitStoreSnapshot = (proj: OcrProjectDocument, syncedToCore: boolean) => {
    actions.updateOcrState(ctx.store, (prev) => ({
      ...prev,
      project: proj,
      sourceFileName: proj.sourceFileName,
      modified: true,
      aiReferencedAreas: pruneOcrAiAreaRefs(proj, prev.aiReferencedAreas),
    }));
    if (syncedToCore) {
      const ch = syncChannelFor(ctx.store);
      if (ch.timer !== null) {
        clearTimeout(ch.timer);
        ch.timer = null;
      }
      ch.lastSyncedSessionId = sessionId;
      ch.lastSyncedProject = proj;
    }
  };

  for (let i = 0; i < params.items.length; i += 1) {
    const item = params.items[i]!;
    const beforeFont = (latestProject.trainedFonts ?? []).find((f) => f.id === item.fontId);
    try {
      const res = await rpc.call('ocrProject.applyTrainedFont', {
        sessionId,
        fontId: item.fontId,
        candidateId: item.candidateId,
        ...(params.setAsDefault ? { setAsDefault: true } : {}),
      });
      appliedFontIds.push(item.fontId);
      const beforeToken =
        res.previousRevisionToken !== undefined && res.previousRevisionToken !== null
          ? res.previousRevisionToken
          : !beforeFont?.hasModel
            ? '__none__'
            : null;
      const afterToken = res.currentRevisionToken ?? null;
      if (beforeToken || afterToken) {
        revisionPairs.push({
          fontId: item.fontId,
          beforeRevisionToken: beforeToken,
          afterRevisionToken: afterToken,
        });
      }
      latestProject = res.project;
      const hasSamplesToMerge = Boolean(item.trainedSamples && item.trainedSamples.length > 0);
      if (hasSamplesToMerge) {
        const samplesToMerge = item.trainedSamples!;
        const byId = new Map(samplesToMerge.map((line) => [line.id, line]));
        latestProject = {
          ...latestProject,
          trainedFonts: (latestProject.trainedFonts ?? []).map((f) => {
            if (f.id !== item.fontId) return f;
            const existingIds = new Set(f.samples.map((line) => line.id));
            const updatedExisting = f.samples.map((line) => byId.get(line.id) ?? line);
            const unseen = samplesToMerge.filter((line) => !existingIds.has(line.id));
            return { ...f, samples: mergeAdditiveTrainingLines(updatedExisting, unseen).merged };
          }),
        };
      }
      commitStoreSnapshot(latestProject, !hasSamplesToMerge);
      // Flush merged samples to Core before applying the next candidate so Core's snapshot keeps
      // every earlier font's samples intact.
      if (hasSamplesToMerge && i < params.items.length - 1) {
        await flushSyncState(ctx);
      }
    } catch (error) {
      caughtError = error;
      break;
    }
  }

  if (appliedFontIds.length > 0) {
    if (!caughtError && params.areaLanguageUpdate) {
      const { pageId, areaId, language } = params.areaLanguageUpdate;
      const normalized = formatLanguageSpec(parseLanguageTokens(language), 'auto');
      let areaChanged = false;
      const nextPages = latestProject.pages.map((page) => {
        if (page.id !== pageId) return page;
        const nextAreas = page.areas.map((area) => {
          if (area.id !== areaId || area.type !== 'text') return area;
          if (area.language === normalized) return area;
          areaChanged = true;
          return { ...area, language: normalized };
        });
        return areaChanged ? { ...page, areas: nextAreas } : page;
      });
      if (areaChanged) {
        latestProject = { ...latestProject, pages: nextPages };
        commitStoreSnapshot(latestProject, false);
      }
    }
    await flushSyncState(ctx).catch(() => undefined);
    const after = undoCtrl.capture();
    if (after) {
      undoCtrl.record(
        ctx.t('ocrTraining.trainer.reviewApplyButton'),
        before,
        after,
        [],
        undefined,
        revisionPairs.length > 0 ? revisionPairs : undefined,
      );
    }
  }

  return caughtError !== undefined ? { appliedFontIds, error: caughtError } : { appliedFontIds };
}

/**
 * Applies a single accepted font-training candidate via `ocrProject.applyTrainedFont` and records
 * an in-session Undo/Redo step backed by `ocrProject.restoreFontModel` (`FR-008`).
 */
export async function applyTrainedFontIteration(
  ctx: CommandContext,
  params: { fontId: string; candidateId: string; setAsDefault?: boolean },
): Promise<boolean> {
  const outcome = await applyTrainedFontBatch(ctx, {
    items: [{ fontId: params.fontId, candidateId: params.candidateId }],
    setAsDefault: params.setAsDefault,
  });
  if (outcome.error !== undefined) throw outcome.error;
  return outcome.appliedFontIds.length > 0;
}

/**
 * Exports a trained project font as a standalone full-precision `.traineddata` file via the
 * native Save dialog pre-filled with `<base>_<sanitized>.traineddata` (`FR-013`).
 */
export async function exportProjectTrainedFont(
  ctx: CommandContext,
  font: OcrProjectTrainedFont,
): Promise<{ path: string; sizeBytes: number } | null> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || !font.hasModel) return null;

  const defaultPath = `${sanitizeTrainedPackCode(font.baseLanguage, font.name)}.traineddata`;
  const picked = await rpc.call('dialog.saveFile', {
    title: ctx.t('ocrTraining.export.dialogTitle'),
    defaultPath,
    filters: [
      {
        name: ctx.t('ocrTraining.langPrompt.traineddataFilter'),
        extensions: ['traineddata'],
      },
    ],
  });
  if (!picked.path) return null;

  await flushSyncState(ctx);
  const exported = await rpc.call('ocrProject.exportTrainedFont', {
    sessionId: ocr.sessionId,
    fontId: font.id,
    targetPath: picked.path,
  });
  actions.setStatusMessage(
    ctx.store,
    ctx.t('ocrTraining.export.statusSuccess', { name: font.name, path: exported.path }),
  );
  return exported;
}

/**
 * Installs a trained project font into the user's configured OCR folder (`FR-013`, `FR-014`),
 * confirming overwrite on `1137 ocrPackExists`, updating `ocrCatalogStore` and
 * `Settings.ocr.enabledLanguages`, and showing a confirmation notice.
 */
export async function installProjectTrainedFont(
  ctx: CommandContext,
  font: OcrProjectTrainedFont,
  packCode: string,
): Promise<{ code: string; installedPath: string } | null> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  const trimmedCode = packCode.trim();
  if (!rpc || !ocr || !font.hasModel || !isValidPackCode(trimmedCode)) return null;

  await flushSyncState(ctx);
  const runInstall = (overwrite: boolean) =>
    rpc.call('ocrProject.installTrainedFont', {
      sessionId: ocr.sessionId,
      fontId: font.id,
      packCode: trimmedCode,
      overwrite,
    });

  let installed;
  try {
    installed = await runInstall(false);
  } catch (error) {
    if (error instanceof RpcError && error.code === RpcErrorCode.ocrPackExists) {
      const answer = await ctx.dialogs.showMessage({
        text: ctx.t('ocrTraining.install.overwriteText', { code: trimmedCode }),
        caption: ctx.t('ocrTraining.install.overwriteCaption'),
        buttons: 'yesNo',
        defaultButton: 'no',
        icon: 'warning',
        testId: 'ocr-install-font-overwrite-confirm',
      });
      if (answer !== 'yes') return null;
      installed = await runInstall(true);
    } else {
      throw error;
    }
  }

  if (installed.report) {
    applyOcrCatalogReport(ctx.store, installed.report);
  }
  const currentSettings = ctx.store.getState().settings;
  if (currentSettings?.ocr && !currentSettings.ocr.enabledLanguages.includes(installed.code)) {
    actions.setSettings(ctx.store, {
      ...currentSettings,
      ocr: {
        ...currentSettings.ocr,
        enabledLanguages: [...currentSettings.ocr.enabledLanguages, installed.code],
      },
    });
  }
  actions.setStatusMessage(
    ctx.store,
    ctx.t('ocrTraining.install.statusSuccess', { code: installed.code }),
  );
  await ctx.dialogs.showMessage({
    text: ctx.t('ocrTraining.install.successText', {
      code: installed.code,
      path: installed.installedPath,
    }),
    caption: ctx.t('ocrTraining.install.successCaption'),
    buttons: 'ok',
    icon: 'info',
    testId: 'ocr-install-font-success',
  });
  return { code: installed.code, installedPath: installed.installedPath };
}

/** Prompts for an editable sanitized pack code (`<= 32` chars) and installs the trained font. */
export async function promptAndInstallProjectTrainedFont(
  ctx: CommandContext,
  font: OcrProjectTrainedFont,
): Promise<{ code: string; installedPath: string } | null> {
  if (!font.hasModel) return null;
  const defaultCode = sanitizeTrainedPackCode(font.baseLanguage, font.name);
  const answer = await ctx.dialogs.showInput({
    caption: ctx.t('ocrTraining.install.caption'),
    prompt: ctx.t('ocrTraining.install.prompt', { name: font.name }),
    defaultValue: defaultCode,
    buttons: 'okCancel',
    validate: (value) => (isValidPackCode(value) ? null : ctx.t('ocrTraining.install.invalidCode')),
    testId: 'ocr-install-font-code-input',
  });
  if (answer.button !== 'ok') return null;
  const code = answer.value.trim();
  if (!isValidPackCode(code)) return null;
  return installProjectTrainedFont(ctx, font, code);
}

/** Builds the workspace action adapter consumed by `OcrFontTrainingDialog`. */
export function createOcrFontTrainingWorkspaceActions(
  ctx: CommandContext,
): OcrFontTrainingWorkspaceActions {
  return {
    flushSync: () => flushSyncState(ctx),
    setActiveTraining: (handle) => setActiveFontTraining(ctx.store, handle),
    promptLanguagePack: (options) => promptLanguagePackIssue(ctx, options),
    createFont: (params) => createProjectTrainedFont(ctx, params),
    updateFontBaseLanguage: (fontId, baseLanguage) =>
      updateProjectFontBaseLanguage(ctx, fontId, baseLanguage),
    updateFontSamples: (fontId, updater, opts) =>
      updateProjectFontSamples(ctx, fontId, updater, opts),
    applyTrainedFont: (params) => applyTrainedFontIteration(ctx, params),
    applyTrainedFontBatch: (params) => applyTrainedFontBatch(ctx, params),
    setAreaLanguage: (pageId, areaId, language) => setAreaLanguage(ctx, pageId, areaId, language),
    exportFont: (font) => exportProjectTrainedFont(ctx, font),
    installFont: (font) => promptAndInstallProjectTrainedFont(ctx, font),
  };
}

/** Builds the workspace action adapter consumed by `OcrTrainedFontsDialog`. */
export function createOcrTrainedFontsWorkspaceActions(
  ctx: CommandContext,
): OcrTrainedFontsWorkspaceActions {
  return {
    createFont: (params) => createProjectTrainedFont(ctx, params),
    renameFont: (fontId, newName) => renameProjectTrainedFont(ctx, fontId, newName),
    setDefaultFont: (fontId, clearFontId) => setProjectDefaultTrainedFont(ctx, fontId, clearFontId),
    deleteFont: (fontId) => deleteProjectTrainedFont(ctx, fontId),
    exportFont: (font) => exportProjectTrainedFont(ctx, font),
    installFont: (font) => promptAndInstallProjectTrainedFont(ctx, font),
  };
}

/** Assembles the active Manual OCR project into an FB2 book and switches into FB2 mode. */
export async function generateFb2FromOcrProject(
  ctx: CommandContext,
  options: { rejoinHyphens: boolean; mergeParagraphs: boolean; linkSuperscriptNotes?: boolean },
): Promise<OcrFb2AssemblySummary | null> {
  const rpc = ctx.rpc;
  if (!rpc) return null;
  await flushSyncState(ctx);
  const latestOcr = ctx.store.getState().ocrState;
  if (!latestOcr) return null;

  let jobId: string | null = null;
  let cancelled = false;
  const modal = startModalJob(ctx.t('ocrEditor.progress.generating', { done: 0, total: 1 }), () => {
    cancelled = true;
    if (jobId) void rpc.call('job.cancel', { jobId }).catch(() => undefined);
  });

  try {
    const linkSuperscriptNotes =
      options.linkSuperscriptNotes ??
      ctx.store.getState().settings?.ocrEditor?.linkSuperscriptNotes ??
      true;
    const result = await rpc.runJob(
      'ocrProject.generateFb2',
      {
        sessionId: latestOcr.sessionId,
        rejoinHyphens: options.rejoinHyphens,
        mergeParagraphs: options.mergeParagraphs,
        linkSuperscriptNotes,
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

    const files = getOcrFilesFeature(ctx.store);
    if (files) {
      await files.loadImported(ctx, result.document);
    } else {
      await closeOcrToFb2(ctx);
      actions.setDocument(ctx.store, loadedDocument(result.document));
      actions.setModified(ctx.store, true);
    }

    const warnings = (result.summary.warnings ?? []).filter((w) => w.trim().length > 0);
    const doneSummary = ctx.t('ocrEditor.generateDialog.doneSummary', {
      pages: result.summary.pagesProcessed,
      reused: result.summary.areasReused,
      recognized: result.summary.areasRecognizedOnFly,
      images: result.summary.imagesCropped,
      notes: result.summary.notesCount,
    });
    actions.setStatusMessage(
      ctx.store,
      warnings.length > 0 ? `${doneSummary} ${warnings.join(' ')}` : doneSummary,
    );
    return result.summary;
  } catch (error) {
    modal.end();
    if (cancelled || (error instanceof RpcError && error.code === RpcErrorCode.cancelled)) {
      return null;
    }
    throw error;
  }
}

export async function openFontTrainingCommand(
  ctx: CommandContext,
  options: {
    initialFontId?: string;
    initialPageId?: string;
    initialAreaId?: string;
    mode?: 'full' | 'area';
    autoStartRun?: {
      preset?: 'quick' | 'standard' | 'thorough';
      startFrom?: 'base' | 'previous';
      baseLanguage?: string;
      allowSmallDataset?: boolean;
    };
    onRunOutcome?: (outcome: OcrFontTrainingRunOutcome) => void;
  } = {},
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  // Auto-activate deferred AI Font Training tools when the assistant is already live (no-op if off/disabled).
  void getAiFeature(ctx.store)
    ?.activateToolGroup('font_training')
    .catch(() => undefined);
  await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  const activePage = activeOcrPage(ocr);
  const selectedArea = selectedOcrArea(ocr);
  const initialPageId = options.initialPageId ?? activePage?.id;
  const initialAreaId =
    options.initialAreaId ??
    (selectedArea && selectedArea.type === 'text' ? selectedArea.id : undefined);

  await showOcrFontTrainingDialog(ctx.dialogs, {
    ctx,
    workspace: createOcrFontTrainingWorkspaceActions(ctx),
    initialFontId: options.initialFontId,
    initialPageId,
    initialAreaId,
    mode: options.mode ?? 'full',
    ...(options.autoStartRun ? { autoStartRun: options.autoStartRun } : {}),
    ...(options.onRunOutcome ? { onRunOutcome: options.onRunOutcome } : {}),
  });
}

export async function openTrainedFontsCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  const result = await showOcrTrainedFontsDialog(ctx.dialogs, {
    ctx,
    workspace: createOcrTrainedFontsWorkspaceActions(ctx),
  });
  if (result?.openInTrainerFontId) {
    await openFontTrainingCommand(ctx, { initialFontId: result.openInTrainerFontId });
  }
}

/* -------------------------------------------------------------------------- */
/* Feature 027 (US4): Project & Global Word Lists and Substitution Rules      */
/* -------------------------------------------------------------------------- */

/** Saves per-project OCR word list and substitution rule settings with Undo support. */
export function saveProjectAccuracyConfig(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  accuracy: OcrProjectAccuracyConfig,
): boolean {
  const normalized = normalizeProjectAccuracy(accuracy);
  return commitProjectEdit(
    ctx,
    (project) => {
      const current = normalizeProjectAccuracy(project.accuracy);
      if (projectAccuracyEquals(current, normalized)) return null;
      return {
        ...project,
        accuracy: normalized,
      };
    },
    { label: ctx.t('ocrTraining.accuracy.projectTitle') },
  );
}

/**
 * Appends a single trimmed word to `project.accuracy.words` (deduplicated) via an undoable commit
 * and displays a concise status bar confirmation (`FR-023`).
 */
export function addWordToProjectWordList(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  rawWord: string,
): { added: boolean; word: string } {
  const trimmed = rawWord.trim();
  if (!trimmed) return { added: false, word: '' };

  let added = false;
  commitProjectEdit(
    ctx,
    (project) => {
      const current = normalizeProjectAccuracy(project.accuracy);
      const nextWords = appendUniqueProjectWord(current.words, trimmed);
      if (!nextWords) return null;
      added = true;
      return {
        ...project,
        accuracy: {
          ...current,
          words: nextWords,
        },
      };
    },
    { label: ctx.t('ocrTraining.verification.addToBookWordList') },
  );

  actions.setStatusMessage(
    ctx.store,
    ctx.t(
      added
        ? 'ocrTraining.accuracy.statusWordAdded'
        : 'ocrTraining.accuracy.statusWordAlreadyInList',
      { word: trimmed },
    ),
  );
  return { added, word: trimmed };
}

/**
 * Syncs current project state, invokes `ocrProject.applySubstitutionRules` on already-recognized
 * unedited areas (`userEdited === false`), commits any updated text via Undo, and updates the
 * status bar with the count of updated areas and pages (`FR-023`).
 */
export async function applySubstitutionRulesToProject(
  ctx: CommandContext,
  opts: { pageIds?: string[]; areaIds?: string[] } = {},
): Promise<{ updatedAreas: number; updatedPages: number } | null> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return null;

  await flushSyncState(ctx);
  wireUndoReplay(ctx);
  const undoCtrl = ocrUndoControllerFor(ctx.store, ctx.undo);
  const before = undoCtrl.capture();

  const res = await rpc.call('ocrProject.applySubstitutionRules', {
    sessionId: ocr.sessionId,
    ...(opts.pageIds && opts.pageIds.length > 0 ? { pageIds: opts.pageIds } : {}),
    ...(opts.areaIds && opts.areaIds.length > 0 ? { areaIds: opts.areaIds } : {}),
  });

  if (res.updatedAreas > 0) {
    actions.updateOcrState(ctx.store, (prev) => ({
      ...prev,
      project: res.project,
      sourceFileName: res.project.sourceFileName,
      modified: true,
      aiReferencedAreas: pruneOcrAiAreaRefs(res.project, prev.aiReferencedAreas),
    }));

    // Core just returned `res.project`, so mark the sync channel current to avoid a redundant echo.
    const ch = syncChannelFor(ctx.store);
    ch.lastSyncedSessionId = ocr.sessionId;
    ch.lastSyncedProject = res.project;

    const after = undoCtrl.capture();
    if (before && after) {
      undoCtrl.record(ctx.t('menu.training.applySubstitutions').replace(/&/g, ''), before, after);
    }
    actions.setStatusMessage(
      ctx.store,
      ctx.t('ocrTraining.accuracy.statusAppliedUnedited', {
        areas: res.updatedAreas,
        pages: res.updatedPages,
      }),
    );
  } else {
    actions.setStatusMessage(ctx.store, ctx.t('ocrTraining.accuracy.statusAppliedNoChanges'));
  }

  return { updatedAreas: res.updatedAreas, updatedPages: res.updatedPages };
}

/** Builds the workspace action adapter consumed by `OcrAccuracyDialog` in `'project'` mode. */
export function createOcrAccuracyWorkspaceActions(
  ctx: CommandContext,
): OcrAccuracyWorkspaceActions {
  return {
    saveProjectAccuracy: (accuracy) => saveProjectAccuracyConfig(ctx, accuracy),
    flushSync: () => flushSyncState(ctx),
    applySubstitutionRules: () => applySubstitutionRulesToProject(ctx),
  };
}

export async function openProjectAccuracyCommand(
  ctx: CommandContext,
  options: { initialTab?: OcrAccuracyDialogTab; prefillFind?: string } = {},
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  await showOcrAccuracyDialog(ctx.dialogs, {
    mode: 'project',
    ctx,
    workspace: createOcrAccuracyWorkspaceActions(ctx),
    initialTab: options.initialTab,
    prefillFind: options.prefillFind,
  });
}

export async function openGlobalAccuracyCommand(
  ctx: CommandContext,
  options: { initialTab?: OcrAccuracyDialogTab } = {},
): Promise<void> {
  await ensureOcrCatalogLoaded(ctx.rpc, ctx.store);
  await showOcrAccuracyDialog(ctx.dialogs, {
    mode: 'global',
    ctx,
    initialTab: options.initialTab,
  });
}

export async function applySubstitutionRulesCommand(ctx: CommandContext): Promise<void> {
  try {
    await applySubstitutionRulesToProject(ctx);
  } catch (error) {
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrTraining.accuracy.errorApplyFailed', { reason: errorMessage(error) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-apply-substitutions-failed',
    });
  }
}
