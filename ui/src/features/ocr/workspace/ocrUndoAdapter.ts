/**
 * Manual OCR workspace snapshot undo/redo adapter registered under `'page'` in `UndoCoordinator`
 * (feature 025, T033).
 *
 * Interleaves seamlessly with `DescriptionController` (`'description'` view) inside the global
 * `UndoCoordinator` stack: undoing/redoing across views automatically activates `'page'` or
 * `'description'` and restores immutable `OcrProjectDocument` snapshots while bumping
 * `renderRevisionByPage` for any affected pages and triggering background `syncState`.
 */

import { reconcileOcrActiveTool } from '@/features/ocr/ocrSessionModel';
import { actions, type AppStore } from '@/model/store';
import type { UndoCoordinator, ViewHistoryAdapter } from '@/model/undo';
import type { OcrProjectDocument } from '@/rpc/types';

export const OCR_UNDO_VIEW = 'page';

const MAX_HISTORY_ENTRIES = 200;
const COALESCE_WINDOW_MS = 800;

export interface OcrUndoSnapshot {
  project: OcrProjectDocument;
  activePageId: string;
  selectedPageIds: string[];
  selectedAreaId: string | null;
  modified: boolean;
}

interface OcrHistoryEntry {
  before: OcrUndoSnapshot;
  after: OcrUndoSnapshot;
  /** Page IDs whose visual render changed (rotation/split/crop/cleanup/cover) and need cache-busting on replay. */
  bumpedPages: readonly string[];
  coalesceKey?: string;
  timestamp: number;
}

export class OcrUndoController {
  private readonly store: AppStore;
  private readonly undo: UndoCoordinator;
  private readonly past: OcrHistoryEntry[] = [];
  private readonly future: OcrHistoryEntry[] = [];
  private sessionId: string | null = null;
  private onReplayCallback: ((bumpedPages: readonly string[]) => void) | null = null;
  private readonly unregisterAdapter: () => void;
  private readonly unsubscribeStore: () => void;

  constructor(store: AppStore, undo: UndoCoordinator) {
    this.store = store;
    this.undo = undo;
    this.sessionId = store.getState().ocrState?.sessionId ?? null;

    const adapter: ViewHistoryAdapter = {
      undo: () => this.stepUndo(),
      redo: () => this.stepRedo(),
      get canUndo() {
        return controller.past.length > 0;
      },
      get canRedo() {
        return controller.future.length > 0;
      },
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const controller = this;
    this.unregisterAdapter = undo.registerView(OCR_UNDO_VIEW, adapter);
    this.unsubscribeStore = store.subscribe((state) => {
      const nextSession = state.editorMode === 'ocr' ? (state.ocrState?.sessionId ?? null) : null;
      if (nextSession !== this.sessionId) {
        this.sessionId = nextSession;
        this.clear();
      }
    });
  }

  /** Registers a callback invoked after undo/redo restores a snapshot (e.g., to schedule `ocrProject.syncState`). */
  setReplayHandler(handler: ((bumpedPages: readonly string[]) => void) | null): void {
    this.onReplayCallback = handler;
  }

  /** Captures the current `ocrState` into an undoable snapshot. */
  capture(): OcrUndoSnapshot | null {
    const ocr = this.store.getState().ocrState;
    if (!ocr) return null;
    return {
      project: ocr.project,
      activePageId: ocr.activePageId,
      selectedPageIds: [...ocr.selectedPageIds],
      selectedAreaId: ocr.selectedAreaId,
      modified: ocr.modified,
    };
  }

  /** Records one OCR workspace change on both this adapter and the global `UndoCoordinator`. */
  record(
    label: string,
    before: OcrUndoSnapshot,
    after: OcrUndoSnapshot,
    bumpedPages: readonly string[] = [],
    coalesceKey?: string,
  ): void {
    if (this.undo.isReplaying) return;
    const now = Date.now();
    const top = this.past[this.past.length - 1];
    // Coalesce rapid bursts (typing in Verification Pane, dragging straighten/cleanup sliders)
    // only while the coordinator's top entry is still our own ungrouped `'page'` step.
    if (
      coalesceKey &&
      top &&
      top.coalesceKey === coalesceKey &&
      now - top.timestamp < COALESCE_WINDOW_MS &&
      this.future.length === 0 &&
      this.undo.peekUndo()?.view === OCR_UNDO_VIEW &&
      this.undo.peekUndo()?.groupId === 0
    ) {
      top.after = after;
      top.timestamp = now;
      if (bumpedPages.length > 0) {
        top.bumpedPages = [...new Set([...top.bumpedPages, ...bumpedPages])];
      }
      return;
    }
    const entry: OcrHistoryEntry = {
      before,
      after,
      bumpedPages: [...bumpedPages],
      coalesceKey,
      timestamp: now,
    };
    this.past.push(entry);
    if (this.past.length > MAX_HISTORY_ENTRIES) {
      this.past.shift();
    }
    this.future.length = 0;
    this.undo.record(OCR_UNDO_VIEW, label);
  }

  clear(): void {
    this.past.length = 0;
    this.future.length = 0;
  }

  dispose(): void {
    this.unregisterAdapter();
    this.unsubscribeStore();
    this.clear();
  }

  private stepUndo(): boolean {
    const entry = this.past.pop();
    if (!entry) return false;
    this.applySnapshot(entry.before, entry.bumpedPages);
    this.future.push(entry);
    return true;
  }

  private stepRedo(): boolean {
    const entry = this.future.pop();
    if (!entry) return false;
    this.applySnapshot(entry.after, entry.bumpedPages);
    this.past.push(entry);
    return true;
  }

  private applySnapshot(snapshot: OcrUndoSnapshot, bumpedPages: readonly string[]): void {
    actions.updateOcrState(this.store, (prev) => {
      const nextRev = { ...prev.renderRevisionByPage };
      for (const page of snapshot.project.pages) {
        if (nextRev[page.id] === undefined) {
          nextRev[page.id] = 0;
        }
      }
      // When no external replay handler is attached (e.g., offline unit tests), bump revisions
      // directly; otherwise let the handler flush `ocrProject.syncState` before cache-busting.
      if (!this.onReplayCallback) {
        for (const pageId of bumpedPages) {
          nextRev[pageId] = (nextRev[pageId] ?? 0) + 1;
        }
      }
      const restoredPage =
        snapshot.project.pages.find((page) => page.id === snapshot.activePageId) ?? null;
      return {
        ...prev,
        project: snapshot.project,
        sourceFileName: snapshot.project.sourceFileName,
        activePageId: snapshot.activePageId,
        selectedPageIds: [...snapshot.selectedPageIds],
        selectedAreaId: snapshot.selectedAreaId,
        activeTool: reconcileOcrActiveTool(prev.activeTool, restoredPage),
        modified: snapshot.modified,
        renderRevisionByPage: nextRev,
      };
    });
    this.onReplayCallback?.(bumpedPages);
  }
}

const controllers = new WeakMap<AppStore, OcrUndoController>();

/** Returns (creating on first use) the `OcrUndoController` registered on `store` + `undo`. */
export function ocrUndoControllerFor(store: AppStore, undo: UndoCoordinator): OcrUndoController {
  let controller = controllers.get(store);
  if (!controller) {
    controller = new OcrUndoController(store, undo);
    controllers.set(store, controller);
  }
  return controller;
}
