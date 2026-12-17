/**
 * Interactive Manual OCR Editor mode UI session state model (feature 025, data-model.md §4.1).
 *
 * Pure data structures and state helpers owned by `features/ocr/` so `model/store.ts` stays a
 * thin seam (`editorMode`, `ocrState`) and the main bundle never statically imports the lazy
 * `ocr-editor` workspace chunk.
 */

import type { Document } from '@/model/document';
import type { OcrLogicalPage, OcrPageArea, OcrProjectDocument, OcrScanCleanup } from '@/rpc/types';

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

/** Explicit reference to a Manual OCR Text/Notes area attached to the AI Assistant composer. */
export interface OcrAiAreaRef {
  pageId: string;
  areaId: string;
}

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
  /** Explicit Text/Notes areas pinned by the user as context chips in the AI Assistant panel. */
  aiReferencedAreas: OcrAiAreaRef[];
}

export interface CreateOcrUiStateParams {
  sessionId: string;
  docId: string;
  project: OcrProjectDocument;
  projectPath?: string | null;
  fb2TreeWasVisible: boolean;
}

export function defaultOcrToolForPage(page: OcrLogicalPage | null): OcrTool {
  return page && page.areas.length > 0 ? 'select' : 'drawText';
}

export function reconcileOcrActiveTool(activeTool: OcrTool, page: OcrLogicalPage | null): OcrTool {
  if (activeTool === 'select' && (!page || page.areas.length === 0)) {
    return 'drawText';
  }
  return activeTool;
}

export function createOcrUiState(params: CreateOcrUiStateParams): OcrEditorUiState {
  const firstPage = params.project.pages[0] ?? null;
  const firstPageId = firstPage?.id ?? '';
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
    activeTool: defaultOcrToolForPage(firstPage),
    zoomMode: 'fitWidth',
    zoomPercent: 100,
    verificationDock: 'side',
    renderRevisionByPage,
    fb2TreeWasVisible: params.fb2TreeWasVisible,
    aiReferencedAreas: [],
  };
}

/** Drops AI area references whose page/area disappeared or changed away from Text/Notes. */
export function pruneOcrAiAreaRefs(
  project: OcrProjectDocument,
  refs: readonly OcrAiAreaRef[],
): OcrAiAreaRef[] {
  if (refs.length === 0) return [];
  const fullCoverId = project.cover?.kind === 'page' ? project.cover.pageId : null;
  const kept: OcrAiAreaRef[] = [];
  for (const ref of refs) {
    const page = project.pages.find((p) => p.id === ref.pageId);
    if (!page || page.ignored || (fullCoverId && page.id === fullCoverId)) continue;
    const area = page.areas.find((a) => a.id === ref.areaId);
    if (!area || (area.type !== 'text' && area.type !== 'notes')) continue;
    if (!kept.some((k) => k.pageId === ref.pageId && k.areaId === ref.areaId)) {
      kept.push(ref);
    }
  }
  return kept;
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

export function hasAnyOcrAreas(state: OcrEditorUiState | null): boolean {
  if (!state) return false;
  return state.project.pages.some((page) => page.areas.length > 0);
}

export function hasRecognizableOcrAreas(state: OcrEditorUiState | null): boolean {
  if (!state) return false;
  const fullCoverPageId = state.project.cover?.kind === 'page' ? state.project.cover.pageId : null;
  return state.project.pages.some(
    (page) =>
      !page.ignored &&
      page.id !== fullCoverPageId &&
      page.areas.some((area) => area.type === 'text' || area.type === 'notes'),
  );
}

export function countOcrUncertainWords(state: OcrEditorUiState | null): number {
  if (!state) return 0;
  const fullCoverPageId = state.project.cover?.kind === 'page' ? state.project.cover.pageId : null;
  let total = 0;
  for (const page of state.project.pages) {
    if (page.ignored || (fullCoverPageId && page.id === fullCoverPageId)) continue;
    for (const area of page.areas) {
      if (area.type !== 'text' && area.type !== 'notes') continue;
      const words = area.recognition?.uncertainWords;
      if (!words) continue;
      for (const word of words) {
        if (word.end > word.start) total += 1;
      }
    }
  }
  return total;
}

export function hasActiveOcrCleanup(cleanup: OcrScanCleanup | undefined | null): boolean {
  if (!cleanup) return false;
  return (
    cleanup.backgroundNorm ||
    cleanup.despeckle ||
    cleanup.invert ||
    cleanup.brightness !== 0 ||
    cleanup.contrast !== 0
  );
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
