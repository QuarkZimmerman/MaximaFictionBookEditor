/**
 * Interactive Manual OCR Editor mode UI session state model (feature 025, data-model.md §4.1).
 *
 * Pure data structures and state helpers owned by `features/ocr/` so `model/store.ts` stays a
 * thin seam (`editorMode`, `ocrState`) and the main bundle never statically imports the lazy
 * `ocr-editor` workspace chunk.
 */

import type { Document } from '@/model/document';
import type { OcrLogicalPage, OcrPageArea, OcrProjectDocument } from '@/rpc/types';

export type OcrTool =
  | 'select'
  | 'drawText'
  | 'drawNotes'
  | 'drawImage'
  | 'drawIgnored'
  | 'cutVertical'
  | 'cutHorizontal';

export type OcrZoomMode = 'fitWidth' | 'fitPage' | 'custom';

export type OcrVerificationDock = 'side' | 'bottom' | 'hidden';

/** Active Manual OCR project state held in `AppState.ocrState` while `editorMode === 'ocr'`. */
export interface OcrEditorUiState {
  sessionId: string;
  docId: string;
  projectPath: string | null;
  sourceFileName: string;
  modified: boolean;
  project: OcrProjectDocument;
  activePageId: string;
  selectedPageIds: string[];
  selectedAreaId: string | null;
  activeTool: OcrTool;
  zoomMode: OcrZoomMode;
  zoomPercent: number;
  verificationDock: OcrVerificationDock;
  renderRevisionByPage: Record<string, number>;
  /** Snapshot of FB2 `store.treeVisible` taken on entering Manual OCR mode, restored on exit. */
  fb2TreeWasVisible: boolean;
}

export interface CreateOcrUiStateParams {
  sessionId: string;
  docId: string;
  project: OcrProjectDocument;
  projectPath?: string | null;
  fb2TreeWasVisible: boolean;
}

export function createOcrUiState(params: CreateOcrUiStateParams): OcrEditorUiState {
  const firstPageId = params.project.pages[0]?.id ?? '';
  const renderRevisionByPage: Record<string, number> = {};
  for (const page of params.project.pages) {
    renderRevisionByPage[page.id] = 0;
  }
  return {
    sessionId: params.sessionId,
    docId: params.docId,
    projectPath: params.projectPath ?? null,
    sourceFileName: params.project.sourceFileName,
    modified: false,
    project: params.project,
    activePageId: firstPageId,
    selectedPageIds: firstPageId ? [firstPageId] : [],
    selectedAreaId: null,
    activeTool: 'select',
    zoomMode: 'fitWidth',
    zoomPercent: 100,
    verificationDock: 'side',
    renderRevisionByPage,
    fb2TreeWasVisible: params.fb2TreeWasVisible,
  };
}

export function activeOcrPage(state: OcrEditorUiState | null): OcrLogicalPage | null {
  if (!state || !state.activePageId) return null;
  return state.project.pages.find((page) => page.id === state.activePageId) ?? null;
}

export function selectedOcrArea(state: OcrEditorUiState | null): OcrPageArea | null {
  if (!state || !state.selectedAreaId) return null;
  const page = activeOcrPage(state);
  if (!page) return null;
  return page.areas.find((area) => area.id === state.selectedAreaId) ?? null;
}

/**
 * Proposed Save / Save As target path for an OCR project:
 * - Already saved/opened project -> its existing `projectPath`
 * - Unsaved project -> `<sourceStem>.fb2ocr` (falling back to `<fallbackName>.fb2ocr`)
 */
export function proposedOcrProjectSavePath(
  ocr: OcrEditorUiState,
  fallbackName = 'project',
): string {
  if (ocr.projectPath && ocr.projectPath.trim().length > 0) {
    return ocr.projectPath;
  }
  const rawName = (ocr.sourceFileName || ocr.project.sourceFileName || '').trim();
  const baseName = rawName.slice(Math.max(rawName.lastIndexOf('/'), rawName.lastIndexOf('\\')) + 1);
  const stem = baseName.replace(/\.(pdf|fb2ocr)$/i, '').trim();
  const safeStem = stem.length > 0 ? stem : fallbackName.trim() || 'project';
  return `${safeStem}.fb2ocr`;
}

/**
 * Synchronizes edits made to the session's synthetic `<description>` document back onto
 * `ocrState.modified` without allocating when nothing changed.
 */
export function syncOcrDescriptionDocument(
  ocr: OcrEditorUiState,
  document: Document,
  markModified = true,
): OcrEditorUiState {
  if (document.docId !== ocr.docId) return ocr;
  if (!markModified || ocr.modified) return ocr;
  return {
    ...ocr,
    modified: true,
  };
}
