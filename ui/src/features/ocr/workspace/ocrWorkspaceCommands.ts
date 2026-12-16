/**
 * Manual OCR Editor workspace lifecycle, state-sync barrier, area/cover/page mutations, and
 * installed OCR language pack cache (feature 025, T030 & T035).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`).
 * Every core/worker RPC and cache-invalidating render awaits `flushSyncState()` first per
 * `contracts/rpc-api.md` §3.3 so the core session never observes stale areas or transforms.
 */

import { useEffect, useSyncExternalStore } from 'react';

import type { CommandContext } from '@/app/commands';
import { startModalJob } from '@/app/modalJob';
import { getOcrFilesFeature, type StartOcrFromPdfParams } from '@/features/ocr';
import {
  activeOcrPage,
  createOcrUiState,
  proposedOcrProjectSavePath,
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
  type NormalizedRect,
  type OcrCoverTarget,
  type OcrLanguagePack,
  type OcrLogicalPage,
  type OcrPageArea,
  type OcrPageAreaType,
  type OcrPageRotationCw,
  type OcrPageSplitKind,
  type OcrProjectCreateFromPdfResult,
  type OcrProjectDocument,
  type OcrProjectOpenResult,
} from '@/rpc/types';
import { resetSourceSession } from '@/views/source/sourceSession';

import {
  changeAreaType,
  clampRect,
  createArea,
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
import { ocrUndoControllerFor } from './ocrUndoAdapter';

const SYNC_DEBOUNCE_MS = 200;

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

function nextAreaId(project: OcrProjectDocument): string {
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
  let candidate = `a_${maxNum + 1}`;
  let idx = maxNum + 2;
  while (used.has(candidate)) {
    candidate = `a_${idx++}`;
  }
  return candidate;
}

function nextSplitPageIds(project: OcrProjectDocument, baseId: string): [string, string] {
  const used = new Set(project.pages.map((p) => p.id));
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

/* ------------------------------------------------------------------------ */
/* Debounced `ocrProject.syncState` & mandatory flush barrier               */
/* ------------------------------------------------------------------------ */

interface SyncChannel {
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  lastSyncedSessionId: string | null;
  lastSyncedProject: OcrProjectDocument | null;
}

const syncChannels = new WeakMap<AppStore, SyncChannel>();

function syncChannelFor(store: AppStore): SyncChannel {
  let ch = syncChannels.get(store);
  if (!ch) {
    ch = { timer: null, inFlight: null, lastSyncedSessionId: null, lastSyncedProject: null };
    syncChannels.set(store, ch);
  }
  return ch;
}

function resetSyncChannel(
  store: AppStore,
  sessionId: string | null = null,
  project: OcrProjectDocument | null = null,
): void {
  const ch = syncChannelFor(store);
  if (ch.timer !== null) {
    clearTimeout(ch.timer);
    ch.timer = null;
  }
  ch.lastSyncedSessionId = sessionId;
  ch.lastSyncedProject = project;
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
 * pushes the latest `ocrState.project` to the core session before worker/render/save/generate RPCs.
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
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  if (ch.lastSyncedSessionId === ocr.sessionId && ch.lastSyncedProject === ocr.project) {
    return;
  }
  const sessionId = ocr.sessionId;
  const project = ocr.project;
  const task = rpc
    .call('ocrProject.syncState', { sessionId, project })
    .then(() => {
      if (ctx.store.getState().ocrState?.sessionId === sessionId) {
        ch.lastSyncedSessionId = sessionId;
        ch.lastSyncedProject = project;
      }
    })
    .finally(() => {
      if (ch.inFlight === task) ch.inFlight = null;
    });
  ch.inFlight = task;
  await task;
  // Re-check once in case edits landed while the previous sync was in flight.
  const latest = ctx.store.getState().ocrState;
  if (latest && latest.sessionId === sessionId && latest.project !== ch.lastSyncedProject) {
    await flushSyncState(ctx);
  }
}

async function flushAndBumpPages(
  ctx: Pick<CommandContext, 'store' | 'rpc'>,
  pageIds: readonly string[],
): Promise<void> {
  await flushSyncState(ctx);
  bumpRenderRevisions(ctx.store, pageIds);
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
    return {
      ...prev,
      project: nextProject,
      modified: true,
      activePageId: options.activePageId ?? prev.activePageId,
      selectedPageIds: options.selectedPageIds ?? prev.selectedPageIds,
      selectedAreaId:
        options.selectedAreaId !== undefined ? options.selectedAreaId : prev.selectedAreaId,
      renderRevisionByPage: nextRev,
    };
  });

  const after = undoCtrl.capture();
  if (after) {
    undoCtrl.record(options.label, before, after, bumpedPages);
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
  actions.setDocument(ctx.store, loadedDocument(opened.document));

  resetSyncChannel(ctx.store, opened.sessionId, opened.project);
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

/** Saves the active `.fb2ocr` project atomically via `ocrProject.save`. */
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
      filters: [{ name: ctx.t('ocrEditor.filters.ocrProject'), extensions: ['fb2ocr'] }],
      defaultPath: proposedOcrProjectSavePath(ocr),
      selectedFilter: 0,
      role: 'document',
    });
    if (!chosen.path) return false;
    targetPath = /\.fb2ocr$/i.test(chosen.path) ? chosen.path : `${chosen.path}.fb2ocr`;
  }

  await flushSyncState(ctx);
  const latest = ctx.store.getState().ocrState;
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
export async function confirmDiscardOcrProject(ctx: CommandContext): Promise<boolean> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr || !ocr.modified) return true;
  const name =
    documentFileName({ path: ocr.projectPath }) ?? (ocr.sourceFileName || ctx.t('app.untitled'));
  const answer = await ctx.dialogs.showMessage({
    text: ctx.t('ocrEditor.dialogs.unsavedPrompt', { name }),
    caption: ctx.t('ocrEditor.dialogs.unsavedCaption'),
    buttons: 'yesNoCancel',
    icon: 'question',
    testId: 'ocr-save-changes-prompt',
  });
  if (answer === 'cancel') return false;
  if (answer === 'yes') return saveProject(ctx, false);
  return true;
}

/** Closes the active OCR session on core and restores FB2 workspace state (`treeVisible`, `editorMode`). */
export async function closeOcrToFb2(ctx: CommandContext): Promise<void> {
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
    return {
      ...prev,
      activePageId: pageId,
      selectedPageIds: nextSelected,
      selectedAreaId: pageChanged ? null : prev.selectedAreaId,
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
  actions.updateOcrState(store, (prev) =>
    prev.activeTool === activeTool ? prev : { ...prev, activeTool },
  );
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
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
): Promise<void> {
  const page = ctx.store.getState().ocrState?.project.pages.find((p) => p.id === pageId);
  if (!page) return;
  await applyCoverTarget(
    ctx,
    { kind: 'page', pageId, areaId: null, applyPageCleanup: false },
    ctx.t('ocrEditor.pages.context.setCover'),
  );
}

export async function unsetCover(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
): Promise<void> {
  await applyCoverTarget(ctx, null, ctx.t('ocrEditor.area.context.unsetCover'));
}

export async function toggleCoverForSelection(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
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
/* Page ignore, clear areas & non-destructive preprocessing                 */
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

export async function clearPageAreas(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 'dialogs' | 't'>,
  pageId: string,
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  const page = ocr?.project.pages.find((p) => p.id === pageId);
  if (!ocr || !page || page.areas.length === 0) return;

  const editedCount = page.areas.filter((a) => a.recognition?.userEdited).length;
  if (editedCount > 0) {
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.clearEditedConfirmText', { count: editedCount }),
      caption: ctx.t('ocrEditor.dialogs.clearEditedConfirmCaption'),
      buttons: 'yesNo',
      icon: 'warning',
      defaultButton: 'no',
      testId: 'ocr-clear-edited-confirm',
    });
    if (answer !== 'yes') return;
  }

  const wasCoverArea = ocr.project.cover?.kind === 'area' && ocr.project.cover.pageId === pageId;
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const pages = project.pages.slice();
      pages[idx] = { ...pages[idx]!, areas: [] };
      const cover =
        project.cover?.kind === 'area' && project.cover.pageId === pageId ? null : project.cover;
      return { ...project, pages, cover };
    },
    {
      label: ctx.t('ocrEditor.pages.context.clearPageAreas'),
      selectedAreaId: ocr.activePageId === pageId ? null : undefined,
      bumpedPages: wasCoverArea ? [pageId] : [],
    },
  );
  if (changed && wasCoverArea) {
    await flushAndBumpPages(ctx, [pageId]);
  }
}

export async function rotatePage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  deltaCw: 90 | 180 | 270,
): Promise<void> {
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const nextRot = ((page.transform.rotationCw + deltaCw) % 360) as OcrPageRotationCw;
      const remap =
        deltaCw === 90 ? rotateArea90Cw : deltaCw === 270 ? rotateArea90Ccw : rotateArea180;
      const pages = project.pages.slice();
      pages[idx] = {
        ...page,
        transform: { ...page.transform, rotationCw: nextRot },
        areas: page.areas.map(remap),
      };
      return { ...project, pages };
    },
    {
      label: ctx.t(
        deltaCw === 90
          ? 'menu.ocr.rotateCw'
          : deltaCw === 270
            ? 'menu.ocr.rotateCcw'
            : 'menu.ocr.rotate180',
      ),
      bumpedPages: [pageId],
    },
  );
  if (changed) {
    await flushAndBumpPages(ctx, [pageId]);
  }
}

export async function resetPageTransforms(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
): Promise<void> {
  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const page = project.pages[idx]!;
      const pages = project.pages.slice();
      pages[idx] = {
        ...page,
        transform: {
          rotationCw: 0,
          skewDeg: 0,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        cleanup: {
          backgroundNorm: false,
          despeckle: false,
          brightness: 0,
          contrast: 0,
          invert: false,
        },
        areas: markPageRecognitionsStale(page.areas),
      };
      return { ...project, pages };
    },
    {
      label: ctx.t('menu.ocr.resetPageTransforms'),
      bumpedPages: [pageId],
    },
  );
  if (changed) {
    await flushAndBumpPages(ctx, [pageId]);
  }
}

export async function splitPage(
  ctx: Pick<CommandContext, 'store' | 'undo' | 'rpc' | 't'>,
  pageId: string,
  mode: 'verticalLr' | 'verticalRl' | 'horizontal',
  ratio = 0.5,
): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const pageIdx = ocr.project.pages.findIndex((p) => p.id === pageId);
  if (pageIdx < 0) return;
  const page = ocr.project.pages[pageIdx]!;
  if (page.split.kind !== 'none') return;

  const orientation = mode === 'horizontal' ? 'horizontal' : 'vertical';
  const [idA, idB] = nextSplitPageIds(ocr.project, page.id);
  const splitRatio = Math.max(0.15, Math.min(0.85, ratio));

  const changed = commitProjectEdit(
    ctx,
    (project) => {
      const idx = project.pages.findIndex((p) => p.id === pageId);
      if (idx < 0) return null;
      const src = project.pages[idx]!;
      if (src.split.kind !== 'none') return null;

      let seq = 0;
      const baseNextId = () => {
        seq += 1;
        return `${nextAreaId(project)}_s${seq}`;
      };
      const { first, second } = splitAreas(src.areas, orientation, splitRatio, baseNextId);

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

      const firstAreas = mode === 'verticalRl' ? second : first;
      const secondAreas = mode === 'verticalRl' ? first : second;

      const makeHalf = (
        id: string,
        kind: OcrPageSplitKind,
        areas: OcrPageArea[],
      ): OcrLogicalPage => ({
        ...src,
        id,
        split: { kind, ratio: splitRatio },
        transform: {
          rotationCw: src.transform.rotationCw,
          skewDeg: 0,
          crop: { left: 0, top: 0, right: 0, bottom: 0 },
        },
        areas,
      });

      const halfA = makeHalf(idA, firstKind, firstAreas);
      const halfB = makeHalf(idB, secondKind, secondAreas);
      const pages = [...project.pages.slice(0, idx), halfA, halfB, ...project.pages.slice(idx + 1)];

      let nextCover = project.cover;
      if (nextCover && nextCover.pageId === pageId) {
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

      return { ...project, pages, cover: nextCover };
    },
    {
      label: ctx.t('menu.ocr.splitPage'),
      activePageId: idA,
      selectedPageIds: [idA],
      selectedAreaId: null,
      bumpedPages: [idA, idB],
    },
  );
  if (changed) {
    await flushAndBumpPages(ctx, [idA, idB]);
  }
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
  const pairStart =
    nextSib && nextSib.sourcePage === page.sourcePage && nextSib.split.kind === complement
      ? idx
      : prevSib && prevSib.sourcePage === page.sourcePage && prevSib.split.kind === complement
        ? idx - 1
        : -1;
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

/* ------------------------------------------------------------------------ */
/* Single-area recognition, embedded text & command entry points            */
/* ------------------------------------------------------------------------ */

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

  if (area.recognition?.userEdited && opts.reRecognize !== false) {
    const answer = await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.dialogs.reRecognizeConfirmText'),
      caption: ctx.t('ocrEditor.dialogs.reRecognizeConfirmCaption'),
      buttons: 'yesNo',
      icon: 'warning',
      defaultButton: 'no',
      testId: 'ocr-rerecognize-confirm',
    });
    if (answer !== 'yes') return false;
  }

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
      { label: ctx.t('ocrEditor.area.context.recognize') },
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

export function jumpToNextUncertainWord(ctx: Pick<CommandContext, 'store' | 't'>): void {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const pages = ocr.project.pages;
  const startPageIdx = Math.max(
    0,
    pages.findIndex((p) => p.id === ocr.activePageId),
  );
  for (let offset = 0; offset < pages.length; offset += 1) {
    const page = pages[(startPageIdx + offset) % pages.length]!;
    if (page.ignored) continue;
    for (const area of page.areas) {
      if (
        (area.type === 'text' || area.type === 'notes') &&
        (area.recognition?.uncertainWords.length ?? 0) > 0
      ) {
        if (offset === 0 && area.id === ocr.selectedAreaId) continue;
        selectPage(ctx.store, page.id);
        selectArea(ctx.store, area.id);
        return;
      }
    }
  }
  actions.setStatusMessage(ctx.store, ctx.t('ocrEditor.verification.noUncertainLeft'));
}

/* ------------------------------------------------------------------------ */
/* Command entry points (wired cleanly; extended with dialogs in US3/US5-8) */
/* ------------------------------------------------------------------------ */

export async function runClearAreasCommand(ctx: CommandContext): Promise<void> {
  const pageId = ctx.store.getState().ocrState?.activePageId;
  if (!pageId) return;
  await clearPageAreas(ctx, pageId);
}

export async function runAnalyzeLayoutCommand(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  const page = activeOcrPage(ocr);
  if (!rpc || !ocr || !page) return;
  await flushSyncState(ctx);
  try {
    const result = await rpc.runJob('ocrProject.analyzeLayout', {
      sessionId: ocr.sessionId,
      pageIds: [page.id],
      markHeadersFootersIgnored: true,
    });
    const analyzed = result.pages.find((p) => p.pageId === page.id);
    if (!analyzed) return;
    commitProjectEdit(
      ctx,
      (project) => {
        const idx = project.pages.findIndex((p) => p.id === page.id);
        if (idx < 0) return null;
        const pages = project.pages.slice();
        pages[idx] = { ...pages[idx]!, areas: reindexReadingOrder(analyzed.areas) };
        const cover =
          project.cover?.kind === 'area' && project.cover.pageId === page.id ? null : project.cover;
        return { ...project, pages, cover };
      },
      { label: ctx.t('menu.ocr.analyzeLayout'), selectedAreaId: null },
    );
  } catch (error) {
    if (error instanceof RpcError && error.code === RpcErrorCode.cancelled) return;
    actions.setStatusMessage(ctx.store, errorMessage(error));
  }
}

export async function runRecognizeScopeCommand(ctx: CommandContext): Promise<void> {
  const ocr = ctx.store.getState().ocrState;
  if (!ocr) return;
  const area = selectedOcrArea(ocr);
  if (area && (area.type === 'text' || area.type === 'notes')) {
    await recognizeArea(ctx, ocr.activePageId, area.id, { reRecognize: false });
    return;
  }
  const page = activeOcrPage(ocr);
  if (!page) return;
  const firstUnrecognized = page.areas.find(
    (a) => (a.type === 'text' || a.type === 'notes') && a.recognition === null,
  );
  if (firstUnrecognized) {
    await recognizeArea(ctx, page.id, firstUnrecognized.id, { reRecognize: false });
  }
}

export async function runSaveTemplateCommand(ctx: CommandContext): Promise<void> {
  // Extended with OcrTemplatesDialog in Phase 8 (US6).
  if (!ctx.store.getState().ocrState) return;
}

export async function runManageTemplatesCommand(ctx: CommandContext): Promise<void> {
  // Extended with OcrTemplatesDialog in Phase 8 (US6).
  if (!ctx.store.getState().ocrState) return;
}

export async function runAutoRotateCommand(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || !ocr.activePageId) return;
  await flushSyncState(ctx);
  try {
    const res = await rpc.runJob('ocrProject.autoRotate', {
      sessionId: ocr.sessionId,
      pageIds: [ocr.activePageId],
    });
    const hit = res.results.find((r) => r.pageId === ocr.activePageId);
    if (hit && hit.deltaCw !== 0) {
      await rotatePage(ctx, ocr.activePageId, hit.deltaCw);
    }
  } catch (error) {
    if (error instanceof RpcError && error.code === RpcErrorCode.cancelled) return;
    actions.setStatusMessage(ctx.store, errorMessage(error));
  }
}

export async function runAutoDeskewCommand(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr || !ocr.activePageId) return;
  await flushSyncState(ctx);
  try {
    const res = await rpc.runJob('ocrProject.autoDeskew', {
      sessionId: ocr.sessionId,
      pageIds: [ocr.activePageId],
    });
    const hit = res.results.find((r) => r.pageId === ocr.activePageId);
    if (!hit) return;
    const changed = commitProjectEdit(
      ctx,
      (project) => {
        const idx = project.pages.findIndex((p) => p.id === ocr.activePageId);
        if (idx < 0) return null;
        const page = project.pages[idx]!;
        const pages = project.pages.slice();
        pages[idx] = {
          ...page,
          transform: { ...page.transform, skewDeg: hit.skewDeg },
          areas: markPageRecognitionsStale(page.areas),
        };
        return { ...project, pages };
      },
      { label: ctx.t('menu.ocr.autoDeskew'), bumpedPages: [ocr.activePageId] },
    );
    if (changed) await flushAndBumpPages(ctx, [ocr.activePageId]);
  } catch (error) {
    if (error instanceof RpcError && error.code === RpcErrorCode.cancelled) return;
    actions.setStatusMessage(ctx.store, errorMessage(error));
  }
}

export async function runScanCleanupCommand(ctx: CommandContext): Promise<void> {
  // Extended with OcrScanCleanupPopover in Phase 10 (US8).
  if (!ctx.store.getState().ocrState) return;
}

export async function runGenerateFb2Command(ctx: CommandContext): Promise<void> {
  const rpc = ctx.rpc;
  const ocr = ctx.store.getState().ocrState;
  if (!rpc || !ocr) return;
  await flushSyncState(ctx);
  if (ocr.modified) {
    const proceed = await confirmDiscardOcrProject(ctx);
    if (!proceed) return;
  }
  const rejoinHyphens = ctx.store.getState().settings?.ocrEditor?.rejoinHyphens ?? true;
  const mergeParagraphs = ctx.store.getState().settings?.ocrEditor?.mergeParagraphs ?? true;
  try {
    const result = await rpc.runJob('ocrProject.generateFb2', {
      sessionId: ocr.sessionId,
      rejoinHyphens,
      mergeParagraphs,
    });
    const files = getOcrFilesFeature(ctx.store);
    if (files) {
      await files.loadImported(ctx, result.document);
    } else {
      await closeOcrToFb2(ctx);
      actions.setDocument(ctx.store, loadedDocument(result.document));
      actions.setModified(ctx.store, true);
    }
  } catch (error) {
    if (error instanceof RpcError && error.code === RpcErrorCode.cancelled) return;
    await ctx.dialogs.showMessage({
      text: ctx.t('ocrEditor.errors.generateFailed', { reason: errorMessage(error) }),
      caption: ctx.t('dialog.error.caption'),
      icon: 'error',
      testId: 'ocr-generate-failed',
    });
  }
}
