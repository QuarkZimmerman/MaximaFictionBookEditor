/**
 * Interactive Manual OCR Editor mode UI session state model (feature 025, data-model.md §4.1).
 *
 * Pure data structures and state helpers owned by `features/ocr/` so `model/store.ts` stays a
 * thin seam (`editorMode`, `ocrState`) and the main bundle never statically imports the lazy
 * `ocr-editor` workspace chunk.
 */

import type { Document } from '@/model/document';
import type {
  OcrDefaultPageView,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrProjectViewState,
  OcrScanCleanup,
} from '@/rpc/types';

export type OcrTool =
  'select' | 'drawText' | 'drawImage' | 'drawIgnored' | 'cutVertical' | 'cutHorizontal';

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
  /** Monotonic counter bumped on explicit canvas/layout reveals so Verification Pane scrolls even if already selected. */
  selectedAreaRevealSeq?: number;
  activeTool: OcrTool;
  zoomMode: OcrZoomMode;
  zoomPercent: number;
  verificationDock: OcrVerificationDock;
  /** Feature 029 (US1, data-model.md §6): hide canvas area badges & fills while keeping borders visible. */
  hideAreaOverlays: boolean;
  renderRevisionByPage: Record<string, number>;
  /** Snapshot of FB2 `store.treeVisible` taken on entering Manual OCR mode, restored on exit. */
  fb2TreeWasVisible: boolean;
  /** Explicit Text/Notes areas pinned by the user as context chips in the AI Assistant panel. */
  aiReferencedAreas: OcrAiAreaRef[];
  /** Feature 026 (data-model.md §2.1): true once the user edits Description or accepts FBD/PDF metadata. */
  descriptionUserEdited: boolean;
}

export interface CreateOcrUiStateParams {
  sessionId: string;
  docId: string;
  project: OcrProjectDocument;
  projectPath?: string | null;
  fb2TreeWasVisible: boolean;
  defaultPageView?: OcrDefaultPageView;
  restoredViewState?: OcrProjectViewState | null;
  descriptionUserEdited?: boolean;
  /** Feature 027 (FR-011): mark project modified immediately without undo when upgraded from v2. */
  initialDirty?: boolean;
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

function zoomFromDefaultPageView(view?: OcrDefaultPageView): {
  zoomMode: OcrZoomMode;
  zoomPercent: number;
} {
  if (view === 'fitWidth') return { zoomMode: 'fitWidth', zoomPercent: 100 };
  if (view === 'actualSize') return { zoomMode: 'custom', zoomPercent: 100 };
  return { zoomMode: 'fitPage', zoomPercent: 100 };
}

export function createOcrUiState(params: CreateOcrUiStateParams): OcrEditorUiState {
  const pages = params.project.pages;
  const restored = params.restoredViewState ?? null;
  let initialPage: OcrLogicalPage | null = pages[0] ?? null;
  if (restored && pages.length > 0) {
    const byId = restored.pageId ? pages.find((p) => p.id === restored.pageId) : undefined;
    if (byId) {
      initialPage = byId;
    } else {
      const clampedIdx = Math.max(0, Math.min(pages.length - 1, restored.pageIndex));
      initialPage = pages[clampedIdx] ?? pages[0] ?? null;
    }
  }
  const initialPageId = initialPage?.id ?? '';
  const defaultZoom = zoomFromDefaultPageView(params.defaultPageView);
  const zoomMode: OcrZoomMode = restored?.zoomMode ?? defaultZoom.zoomMode;
  const zoomPercent = restored
    ? Math.max(10, Math.min(400, Math.round(restored.zoomPercent)))
    : defaultZoom.zoomPercent;
  const verificationDock: OcrVerificationDock = restored?.verificationDock ?? 'side';

  const renderRevisionByPage: Record<string, number> = {};
  for (const page of pages) {
    renderRevisionByPage[page.id] = 0;
  }
  return {
    sessionId: params.sessionId,
    docId: params.docId,
    projectPath: params.projectPath ?? null,
    sourceFileName: params.project.sourceFileName,
    modified: Boolean(params.initialDirty),
    project: params.project,
    activePageId: initialPageId,
    selectedPageIds: initialPageId ? [initialPageId] : [],
    selectedAreaId: null,
    selectedAreaRevealSeq: 0,
    activeTool: defaultOcrToolForPage(initialPage),
    zoomMode,
    zoomPercent,
    verificationDock,
    hideAreaOverlays: false,
    renderRevisionByPage,
    fb2TreeWasVisible: params.fb2TreeWasVisible,
    aiReferencedAreas: [],
    descriptionUserEdited: Boolean(params.descriptionUserEdited),
  };
}

export function snapshotOcrViewState(state: OcrEditorUiState): OcrProjectViewState {
  const idx = state.project.pages.findIndex((p) => p.id === state.activePageId);
  return {
    pageId: state.activePageId,
    pageIndex: idx >= 0 ? idx : 0,
    zoomMode: state.zoomMode,
    zoomPercent: state.zoomPercent,
    verificationDock: state.verificationDock,
  };
}

/**
 * Returns the logical page ID of a full-page cover — either the unified representation (a single
 * full-page `image` area marked as `cover.kind === 'area'`) or a legacy `.fb2ocr` `cover.kind === 'page'`.
 */
export function fullCoverPageIdOf(project: OcrProjectDocument | null | undefined): string | null {
  const cover = project?.cover;
  if (!project || !cover) return null;
  if (cover.kind === 'page') return cover.pageId;
  if (cover.kind === 'area' && cover.areaId) {
    const page = project.pages.find((p) => p.id === cover.pageId);
    if (page && page.areas.length === 1) {
      const only = page.areas[0]!;
      if (
        only.id === cover.areaId &&
        only.type === 'image' &&
        only.rect.x <= 0.001 &&
        only.rect.y <= 0.001 &&
        only.rect.w >= 0.999 &&
        only.rect.h >= 0.999
      ) {
        return cover.pageId;
      }
    }
  }
  return null;
}

/** Drops AI area references whose page/area disappeared or changed away from Text/Notes. */
export function pruneOcrAiAreaRefs(
  project: OcrProjectDocument,
  refs: readonly OcrAiAreaRef[],
): OcrAiAreaRef[] {
  if (refs.length === 0) return [];
  const fullCoverId = fullCoverPageIdOf(project);
  const kept: OcrAiAreaRef[] = [];
  for (const ref of refs) {
    const page = project.pages.find((p) => p.id === ref.pageId);
    if (!page || page.ignored || (fullCoverId && page.id === fullCoverId)) continue;
    const area = page.areas.find((a) => a.id === ref.areaId);
    if (!area || area.type !== 'text') continue;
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
  const fullCoverPageId = fullCoverPageIdOf(state.project);
  return state.project.pages.some(
    (page) =>
      !page.ignored &&
      page.id !== fullCoverPageId &&
      page.areas.some((area) => area.type === 'text'),
  );
}

export function countOcrUncertainWords(state: OcrEditorUiState | null): number {
  if (!state) return 0;
  const fullCoverPageId = fullCoverPageIdOf(state.project);
  let total = 0;
  for (const page of state.project.pages) {
    if (page.ignored || (fullCoverPageId && page.id === fullCoverPageId)) continue;
    for (const area of page.areas) {
      if (area.type !== 'text') continue;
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
    cleanup.contrast !== 0 ||
    Boolean(cleanup.adaptiveBinarize) ||
    (cleanup.strokeWeight ?? 0) !== 0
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
  const stem = baseName.replace(/\.(pdf|fb2ocr|zip|png|jpe?g|tiff?|webp|bmp)$/i, '').trim();
  const safeStem = stem.length > 0 ? stem : fallbackName.trim() || 'project';
  return `${safeStem}.fb2ocr`;
}

/**
 * Returns true if the synthetic Description document contains any user-visible title/author/
 * annotation/genre/sequence/keywords text (used to guard opened projects against metadata overwrite).
 */
export function hasNonEmptyOcrDescription(document: Document | null | undefined): boolean {
  if (!document) return false;
  const ti = document.description.titleInfo;
  if (ti.bookTitle.trim().length > 0) return true;
  if (ti.genres.some((g) => g.code.trim().length > 0)) return true;
  if (
    ti.authors.some(
      (a) =>
        (a.firstName ?? '').trim().length > 0 ||
        (a.middleName ?? '').trim().length > 0 ||
        (a.lastName ?? '').trim().length > 0 ||
        (a.nickname ?? '').trim().length > 0,
    )
  ) {
    return true;
  }
  if ((ti.keywords ?? '').trim().length > 0) return true;
  if (ti.sequences.some((s) => s.name.trim().length > 0)) return true;
  if (ti.annotation && ti.annotation.content.length > 0) return true;
  return false;
}

/**
 * Synchronizes edits made to the session's synthetic `<description>` document back onto
 * `ocrState.modified` and `ocrState.descriptionUserEdited` without allocating when nothing changed.
 */
export function syncOcrDescriptionDocument(
  ocr: OcrEditorUiState,
  document: Document,
  markModified = true,
): OcrEditorUiState {
  if (document.docId !== ocr.docId) return ocr;
  if (!markModified) return ocr;
  if (ocr.modified && ocr.descriptionUserEdited) return ocr;
  return {
    ...ocr,
    modified: true,
    descriptionUserEdited: true,
  };
}
