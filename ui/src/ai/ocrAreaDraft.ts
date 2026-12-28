/**
 * Request-local plain-text working copy for Manual OCR Text/Notes areas
 * (feature 025, contracts/ai-catalogue.md §1–§2).
 *
 * Isolates AI `list_ocr_page_areas` / `get_ocr_area_text` / `set_ocr_area_text` calls from live
 * `store.ocrState` so single- or multi-area edits stay staged until commit (published atomically
 * with Description in one undo step) and are completely discarded on Cancel or error. Never
 * exposes image pixels, PDF bytes, geometry boxes, or filesystem paths.
 */

import {
  activeOcrPage,
  pruneOcrAiAreaRefs,
  selectedOcrArea,
  type OcrAiAreaRef,
  type OcrEditorUiState,
} from '@/features/ocr/ocrSessionModel';
import type {
  OcrAreaRecognition,
  OcrAreaSemanticRole,
  OcrInlineStyleKind,
  OcrInlineStyleSpan,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrUncertainWord,
} from '@/rpc/types';

/** Safety bound on replacement plain UTF-8 text for a single OCR area (contracts/ai-catalogue.md §1). */
export const MAX_OCR_AREA_TEXT_BYTES = 512 * 1024;

/** Safety bound on an optional plain-text selection excerpt forwarded from Verification Pane. */
export const MAX_OCR_SELECTION_EXCERPT_CHARS = 4096;

export interface OcrActiveAreaSummary {
  id: string;
  type: 'text' | 'notes';
  language: string;
  sectionTitle: boolean;
  semanticRole: OcrAreaSemanticRole;
  inlineStyleCount: number;
  userEdited: boolean;
  stale: boolean;
  charCount: number;
  uncertainWordCount: number;
}

export interface OcrPageAreaMetadataSummary {
  areaId: string;
  pageNumber: number;
  order: number;
  type: 'text' | 'notes';
  language: string;
  sectionTitle: boolean;
  semanticRole: OcrAreaSemanticRole;
  inlineStyleCount: number;
  recognized: boolean;
  userEdited: boolean;
  stale: boolean;
  charCount: number;
  uncertainWordCount: number;
}

export interface OcrWorkingContextData {
  sourceFileName: string;
  pageNumber: number;
  totalPages: number;
  activeArea: OcrActiveAreaSummary | null;
  referencedAreas?: OcrPageAreaMetadataSummary[];
}

export interface OcrAreaUncertainWordView {
  start: number;
  end: number;
  word: string;
  conf: number;
}

export interface OcrAreaTargetArgs {
  pageNumber?: number | undefined;
  areaId?: string | undefined;
}

export interface OcrListPageAreasResult {
  pageNumber: number;
  totalPages: number;
  ignored: boolean;
  isFullPageCover: boolean;
  areas: OcrPageAreaMetadataSummary[];
}

export interface OcrAreaTextReadResult {
  areaId: string;
  pageNumber: number;
  type: 'text' | 'notes';
  language: string;
  detectedLang: string;
  userEdited: boolean;
  stale: boolean;
  text: string;
  uncertainWords: OcrAreaUncertainWordView[];
}

export interface OcrAreaTextWriteResult {
  areaId: string;
  pageNumber: number;
  type: 'text' | 'notes';
  charCount: number;
  userEdited: true;
  stale: false;
  uncertainWordCount: number;
}

export interface OcrAreaDraftError {
  code: 'noActiveOcrTextArea' | 'areaNotRecognized' | 'tooLarge';
  message: string;
  hint?: string;
  extra?: Record<string, unknown>;
}

export type OcrListPageAreasOutcome =
  { ok: true; value: OcrListPageAreasResult } | { ok: false; error: OcrAreaDraftError };

export type OcrAreaReadOutcome =
  { ok: true; value: OcrAreaTextReadResult } | { ok: false; error: OcrAreaDraftError };

export type OcrAreaWriteOutcome =
  { ok: true; value: OcrAreaTextWriteResult } | { ok: false; error: OcrAreaDraftError };

export interface OcrAreaCatalogueDeps {
  listPageAreas(pageNumber?: number): OcrListPageAreasOutcome;
  read(target?: OcrAreaTargetArgs): OcrAreaReadOutcome;
  write(text: string, target?: OcrAreaTargetArgs): OcrAreaWriteOutcome;
}

const utf8Encoder = new TextEncoder();

function stageKey(pageId: string, areaId: string): string {
  return `${pageId}\u0000${areaId}`;
}

/** Strips any directory prefix so local filesystem paths never enter AI context or prompts. */
export function sanitizeSourceFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

/**
 * Updates low-confidence word spans after a plain-text edit: spans overlapping the changed
 * interval are cleared, while untouched spans before/after keep valid shifted UTF-16 offsets.
 */
export function reconcileUncertainWords(
  oldText: string,
  newText: string,
  words: readonly OcrUncertainWord[],
): OcrUncertainWord[] {
  if (words.length === 0) return [];
  if (oldText === newText) return words.map((w) => ({ ...w }));

  const minLen = Math.min(oldText.length, newText.length);
  let prefixLen = 0;
  while (prefixLen < minLen && oldText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldText.charCodeAt(oldText.length - 1 - suffixLen) ===
      newText.charCodeAt(newText.length - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }

  const editOldStart = prefixLen;
  const editOldEnd = oldText.length - suffixLen;
  const delta = newText.length - oldText.length;

  const kept: OcrUncertainWord[] = [];
  for (const w of words) {
    if (w.end <= editOldStart) {
      if (w.start >= 0 && w.end > w.start && w.end <= newText.length) {
        kept.push({ ...w });
      }
    } else if (w.start >= editOldEnd) {
      const start = w.start + delta;
      const end = w.end + delta;
      if (start >= 0 && end > start && end <= newText.length) {
        kept.push({ ...w, start, end });
      }
    }
  }
  return kept;
}

const INLINE_STYLE_ORDER: Record<OcrInlineStyleKind, number> = {
  bold: 0,
  italic: 1,
  sup: 2,
  sub: 3,
};

function snapSurrogateStart(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const code = text.charCodeAt(idx);
  const prev = text.charCodeAt(idx - 1);
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return idx - 1;
  }
  return idx;
}

function snapSurrogateEnd(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const code = text.charCodeAt(idx);
  const prev = text.charCodeAt(idx - 1);
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return idx + 1;
  }
  return idx;
}

/**
 * Remaps inline style spans across an AI plain-text edit using a common-prefix / common-suffix
 * diff so untouched styled phrases retain their marks, snapping to UTF-16 surrogate-pair
 * boundaries and enforcing `sup`/`sub` mutual exclusion. Kept self-contained in the `ai-assistant`
 * chunk to preserve strict chunk isolation from `ocr-editor`.
 */
export function remapInlineStylesForPlainEdit(
  oldText: string,
  newText: string,
  spans: readonly OcrInlineStyleSpan[] | undefined,
): OcrInlineStyleSpan[] {
  if (!spans || spans.length === 0 || newText.length === 0) return [];

  let rawMapped: OcrInlineStyleSpan[];
  if (oldText === newText) {
    rawMapped = spans.map((s) => ({ ...s }));
  } else {
    const minLen = Math.min(oldText.length, newText.length);
    let prefixLen = 0;
    while (prefixLen < minLen && oldText.charCodeAt(prefixLen) === newText.charCodeAt(prefixLen)) {
      prefixLen += 1;
    }
    // Never split a UTF-16 surrogate pair across the prefix boundary.
    if (
      prefixLen > 0 &&
      oldText.charCodeAt(prefixLen - 1) >= 0xd800 &&
      oldText.charCodeAt(prefixLen - 1) <= 0xdbff
    ) {
      prefixLen -= 1;
    }
    let suffixLen = 0;
    const maxSuffix = minLen - prefixLen;
    while (
      suffixLen < maxSuffix &&
      oldText.charCodeAt(oldText.length - 1 - suffixLen) ===
        newText.charCodeAt(newText.length - 1 - suffixLen)
    ) {
      suffixLen += 1;
    }
    // Never split a UTF-16 surrogate pair across the suffix boundary.
    if (
      suffixLen > 0 &&
      oldText.charCodeAt(oldText.length - suffixLen) >= 0xdc00 &&
      oldText.charCodeAt(oldText.length - suffixLen) <= 0xdfff
    ) {
      suffixLen -= 1;
    }

    const editStart = prefixLen;
    const editEnd = oldText.length - suffixLen;
    const insertedLen = newText.length - prefixLen - suffixLen;
    const delta = newText.length - oldText.length;

    rawMapped = [];
    for (const sp of spans) {
      let s = sp.start;
      let e = sp.end;
      if (e <= editStart) {
        // Strictly before edit.
      } else if (s >= editEnd) {
        s += delta;
        e += delta;
      } else if (s < editStart && e > editEnd) {
        e += delta;
      } else if (editStart <= s && editEnd >= e) {
        continue;
      } else if (s < editStart) {
        e = editStart;
      } else {
        s = editStart + Math.max(0, insertedLen);
        e += delta;
      }
      rawMapped.push({ start: s, end: e, style: sp.style });
    }
  }

  // Clamp to surrogate boundaries and enforce sup/sub mutual exclusion (later span wins).
  let cleaned: OcrInlineStyleSpan[] = [];
  for (const raw of rawMapped) {
    const start = snapSurrogateStart(newText, Math.max(0, Math.min(newText.length, raw.start)));
    const end = snapSurrogateEnd(newText, Math.max(0, Math.min(newText.length, raw.end)));
    if (end <= start) continue;
    if (raw.style === 'sup' || raw.style === 'sub') {
      const opposite: OcrInlineStyleKind = raw.style === 'sup' ? 'sub' : 'sup';
      const next: OcrInlineStyleSpan[] = [];
      for (const prev of cleaned) {
        if (prev.style !== opposite || prev.end <= start || prev.start >= end) {
          next.push(prev);
        } else {
          if (prev.start < start) next.push({ start: prev.start, end: start, style: prev.style });
          if (prev.end > end) next.push({ start: end, end: prev.end, style: prev.style });
        }
      }
      cleaned = next;
    }
    cleaned.push({ start, end, style: raw.style });
  }

  // Merge overlapping/adjacent same-style spans and sort canonically.
  const merged: OcrInlineStyleSpan[] = [];
  for (const kind of ['bold', 'italic', 'sup', 'sub'] as const) {
    const group = cleaned
      .filter((s) => s.style === kind)
      .sort((a, b) => a.start - b.start || a.end - b.end);
    for (const sp of group) {
      const prev = merged.at(-1);
      if (prev && prev.style === kind && sp.start <= prev.end) {
        prev.end = Math.max(prev.end, sp.end);
      } else {
        merged.push({ ...sp });
      }
    }
  }
  merged.sort(
    (a, b) =>
      a.start - b.start ||
      a.end - b.end ||
      INLINE_STYLE_ORDER[a.style] - INLINE_STYLE_ORDER[b.style],
  );
  return merged;
}

function areaSemanticRoleOf(area: OcrPageArea): OcrAreaSemanticRole {
  if ((area.type as string) === 'notes') return 'note';
  if (area.type !== 'text') return 'body';
  return area.semanticRole ?? (area.sectionTitle ? 'heading1' : 'body');
}

function isTextualArea(area: Pick<OcrPageArea, 'type'> | null | undefined): boolean {
  return area?.type === 'text' || (area?.type as string | undefined) === 'notes';
}

function summarizeAreaMetadata(
  area: OcrPageArea,
  pageNumber: number,
  recognition: OcrAreaRecognition | null,
): OcrPageAreaMetadataSummary {
  return {
    areaId: area.id,
    pageNumber,
    order: area.order,
    type: area.type as 'text' | 'notes',
    language: area.language,
    sectionTitle: area.sectionTitle,
    semanticRole: areaSemanticRoleOf(area),
    inlineStyleCount: recognition?.styles?.length ?? 0,
    recognized: recognition !== null,
    userEdited: recognition?.userEdited ?? false,
    stale: recognition?.stale ?? false,
    charCount: recognition?.text.length ?? 0,
    uncertainWordCount: recognition?.uncertainWords.length ?? 0,
  };
}

/** Builds privacy-safe Manual OCR context metadata (filename only, page counts, active/referenced area stats). */
export function ocrWorkingContextFromState(
  ocrState: OcrEditorUiState | null,
  draft?: OcrAreaTextDraft | null,
): OcrWorkingContextData {
  if (!ocrState) {
    return { sourceFileName: '', pageNumber: 0, totalPages: 0, activeArea: null };
  }
  if (draft) {
    return draft.workingContextData();
  }
  const pages = ocrState.project.pages;
  const totalPages = pages.length;
  const pageIdx = pages.findIndex((p) => p.id === ocrState.activePageId);
  const pageNumber = pageIdx >= 0 ? pageIdx + 1 : totalPages > 0 ? 1 : 0;
  const area = selectedOcrArea(ocrState);
  let activeArea: OcrActiveAreaSummary | null = null;
  if (isTextualArea(area) && area) {
    const recognition = area.recognition;
    activeArea = {
      id: area.id,
      type: area.type === 'text' ? 'text' : 'notes',
      language: area.language,
      sectionTitle: area.sectionTitle,
      semanticRole: areaSemanticRoleOf(area),
      inlineStyleCount: recognition?.styles?.length ?? 0,
      userEdited: recognition?.userEdited ?? false,
      stale: recognition?.stale ?? false,
      charCount: recognition?.text.length ?? 0,
      uncertainWordCount: recognition?.uncertainWords.length ?? 0,
    };
  }
  const refs = pruneOcrAiAreaRefs(ocrState.project, ocrState.aiReferencedAreas ?? []);
  const referencedAreas: OcrPageAreaMetadataSummary[] = [];
  for (const ref of refs) {
    const idx = pages.findIndex((p) => p.id === ref.pageId);
    if (idx < 0) continue;
    const found = pages[idx]!.areas.find((a) => a.id === ref.areaId);
    if (!isTextualArea(found) || !found) continue;
    referencedAreas.push(summarizeAreaMetadata(found, idx + 1, found.recognition));
  }
  return {
    sourceFileName: sanitizeSourceFileName(
      ocrState.sourceFileName || ocrState.project.sourceFileName || '',
    ),
    pageNumber,
    totalPages,
    activeArea,
    ...(referencedAreas.length > 0 ? { referencedAreas } : {}),
  };
}

interface ResolvedAreaTarget {
  page: OcrLogicalPage;
  pageNumber: number;
  area: OcrPageArea;
}

export class OcrAreaTextDraft {
  readonly sessionId: string;
  readonly beforeProject: OcrProjectDocument | null;
  readonly beforeModified: boolean;
  readonly sourceFileName: string;
  readonly pageId: string;
  readonly pageNumber: number;
  readonly totalPages: number;
  readonly areaId: string | null;
  private readonly page: OcrLogicalPage | null;
  private readonly area: OcrPageArea | null;
  private readonly referencedRefs: readonly OcrAiAreaRef[];
  private readonly liveProject?: () => OcrProjectDocument | null;
  private readonly staged = new Map<
    string,
    { pageId: string; areaId: string; recognition: OcrAreaRecognition }
  >();
  private changedValue = false;

  constructor(ocrState: OcrEditorUiState | null, liveProject?: () => OcrProjectDocument | null) {
    this.liveProject = liveProject;
    this.sessionId = ocrState?.sessionId ?? '';
    this.beforeProject = ocrState?.project ?? null;
    this.beforeModified = ocrState?.modified ?? false;
    this.sourceFileName = sanitizeSourceFileName(
      ocrState?.sourceFileName || ocrState?.project.sourceFileName || '',
    );
    const pages = ocrState?.project.pages ?? [];
    this.totalPages = pages.length;
    this.page = activeOcrPage(ocrState);
    const pageIdx = this.page ? pages.findIndex((p) => p.id === this.page!.id) : -1;
    this.pageId = this.page?.id ?? '';
    this.pageNumber = pageIdx >= 0 ? pageIdx + 1 : this.totalPages > 0 ? 1 : 0;
    this.area = selectedOcrArea(ocrState);
    this.areaId = this.area?.id ?? null;
    this.referencedRefs = ocrState
      ? pruneOcrAiAreaRefs(ocrState.project, ocrState.aiReferencedAreas ?? [])
      : [];
  }

  get changed(): boolean {
    return this.changedValue;
  }

  get stagedCount(): number {
    return this.staged.size;
  }

  private currentProject(): OcrProjectDocument | null {
    return this.liveProject?.() ?? this.beforeProject;
  }

  recognitionOf(pageId: string, areaId: string): OcrAreaRecognition | null {
    const staged = this.staged.get(stageKey(pageId, areaId));
    if (staged) return staged.recognition;
    const page = this.currentProject()?.pages.find((p) => p.id === pageId);
    const area = page?.areas.find((a) => a.id === areaId);
    return area?.recognition ?? null;
  }

  get currentRecognition(): OcrAreaRecognition | null {
    if (!this.page || !this.area) return null;
    return this.recognitionOf(this.page.id, this.area.id);
  }

  activeAreaSummary(): OcrActiveAreaSummary | null {
    if (!isTextualArea(this.area) || !this.area) {
      return null;
    }
    const recognition = this.currentRecognition;
    return {
      id: this.area.id,
      type: this.area.type === 'text' ? 'text' : 'notes',
      language: this.area.language,
      sectionTitle: this.area.sectionTitle,
      semanticRole: areaSemanticRoleOf(this.area),
      inlineStyleCount: recognition?.styles?.length ?? 0,
      userEdited: recognition?.userEdited ?? false,
      stale: recognition?.stale ?? false,
      charCount: recognition?.text.length ?? 0,
      uncertainWordCount: recognition?.uncertainWords.length ?? 0,
    };
  }

  referencedAreaSummaries(): OcrPageAreaMetadataSummary[] {
    if (!this.beforeProject || this.referencedRefs.length === 0) return [];
    const pages = this.beforeProject.pages;
    const out: OcrPageAreaMetadataSummary[] = [];
    for (const ref of this.referencedRefs) {
      const idx = pages.findIndex((p) => p.id === ref.pageId);
      if (idx < 0) continue;
      const area = pages[idx]!.areas.find((a) => a.id === ref.areaId);
      if (!isTextualArea(area) || !area) continue;
      out.push(summarizeAreaMetadata(area, idx + 1, this.recognitionOf(ref.pageId, ref.areaId)));
    }
    return out;
  }

  workingContextData(): OcrWorkingContextData {
    const referencedAreas = this.referencedAreaSummaries();
    return {
      sourceFileName: this.sourceFileName,
      pageNumber: this.pageNumber,
      totalPages: this.totalPages,
      activeArea: this.activeAreaSummary(),
      ...(referencedAreas.length > 0 ? { referencedAreas } : {}),
    };
  }

  private isFullPageCover(page: OcrLogicalPage): boolean {
    const cover = this.currentProject()?.cover;
    if (!cover || cover.pageId !== page.id) return false;
    if (cover.kind === 'page') return true;
    if (cover.kind === 'area' && page.areas.length === 1) {
      const only = page.areas[0]!;
      return (
        only.id === cover.areaId &&
        only.type === 'image' &&
        only.rect.x <= 0.001 &&
        only.rect.y <= 0.001 &&
        only.rect.w >= 0.999 &&
        only.rect.h >= 0.999
      );
    }
    return false;
  }

  private resolveTarget(
    target: OcrAreaTargetArgs | undefined,
    toolName: 'get_ocr_area_text' | 'set_ocr_area_text',
  ): { ok: true; value: ResolvedAreaTarget } | { ok: false; error: OcrAreaDraftError } {
    const hasExplicitPage = target?.pageNumber !== undefined;
    const hasExplicitArea = Boolean(target?.areaId && target.areaId.trim().length > 0);

    if (!hasExplicitPage && !hasExplicitArea) {
      if (!this.page || !this.area || !isTextualArea(this.area)) {
        return {
          ok: false,
          error: {
            code: 'noActiveOcrTextArea',
            message: 'No Text or Notes area is currently selected.',
            hint: `Select a Text or Notes area, or pass areaId (from list_ocr_page_areas) to ${toolName}.`,
          },
        };
      }
      return { ok: true, value: { page: this.page, pageNumber: this.pageNumber, area: this.area } };
    }

    const pages = this.currentProject()?.pages ?? [];
    if (pages.length === 0) {
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message: 'No Manual OCR pages are open.',
        },
      };
    }

    let page: OcrLogicalPage | null = null;
    let pageNumber = 0;

    if (hasExplicitPage) {
      const num = target!.pageNumber!;
      if (!Number.isInteger(num) || num < 1 || num > pages.length) {
        return {
          ok: false,
          error: {
            code: 'noActiveOcrTextArea',
            message: `Page ${String(num)} does not exist (project has ${pages.length} page(s)).`,
            hint: 'Use a 1-based pageNumber between 1 and totalPages.',
          },
        };
      }
      page = pages[num - 1]!;
      pageNumber = num;
    }

    const wantedAreaId = target?.areaId?.trim() ?? '';
    if (wantedAreaId) {
      if (page) {
        const found = page.areas.find((a) => a.id === wantedAreaId) ?? null;
        if (!found || !isTextualArea(found)) {
          return {
            ok: false,
            error: {
              code: 'noActiveOcrTextArea',
              message: `No Text or Notes area "${wantedAreaId}" exists on page ${pageNumber}.`,
              hint: 'Call list_ocr_page_areas to inspect available Text and Notes areaIds.',
            },
          };
        }
        if (page.ignored || this.isFullPageCover(page)) {
          return {
            ok: false,
            error: {
              code: 'noActiveOcrTextArea',
              message: `Page ${pageNumber} is ignored or set as a full-page cover.`,
            },
          };
        }
        return { ok: true, value: { page, pageNumber, area: found } };
      }

      // Search the active page first, then every other page by unique areaId.
      const candidates: { page: OcrLogicalPage; pageNumber: number }[] = [];
      if (this.page) candidates.push({ page: this.page, pageNumber: this.pageNumber });
      for (let i = 0; i < pages.length; i += 1) {
        const p = pages[i]!;
        if (p.id !== this.page?.id) candidates.push({ page: p, pageNumber: i + 1 });
      }
      for (const entry of candidates) {
        const found = entry.page.areas.find((a) => a.id === wantedAreaId);
        if (!found) continue;
        if (!isTextualArea(found)) {
          return {
            ok: false,
            error: {
              code: 'noActiveOcrTextArea',
              message: `Area "${wantedAreaId}" on page ${entry.pageNumber} is of type "${found.type}", not Text or Notes.`,
            },
          };
        }
        if (entry.page.ignored || this.isFullPageCover(entry.page)) {
          return {
            ok: false,
            error: {
              code: 'noActiveOcrTextArea',
              message: `Page ${entry.pageNumber} is ignored or set as a full-page cover.`,
            },
          };
        }
        return { ok: true, value: { page: entry.page, pageNumber: entry.pageNumber, area: found } };
      }
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message: `No Text or Notes area "${wantedAreaId}" was found in this project.`,
          hint: 'Call list_ocr_page_areas to inspect available areaIds.',
        },
      };
    }

    // pageNumber given without areaId: resolve uniquely if that page has exactly one Text/Notes area.
    if (page) {
      if (page.ignored || this.isFullPageCover(page)) {
        return {
          ok: false,
          error: {
            code: 'noActiveOcrTextArea',
            message: `Page ${pageNumber} is ignored or set as a full-page cover.`,
          },
        };
      }
      const textual = page.areas.filter((a) => isTextualArea(a)).sort((a, b) => a.order - b.order);
      if (textual.length === 1) {
        return { ok: true, value: { page, pageNumber, area: textual[0]! } };
      }
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message:
            textual.length === 0
              ? `Page ${pageNumber} has no Text or Notes areas.`
              : `Page ${pageNumber} has ${textual.length} Text/Notes areas; pass areaId to choose one.`,
          hint: 'Call list_ocr_page_areas for this page first to get areaIds.',
        },
      };
    }

    return {
      ok: false,
      error: {
        code: 'noActiveOcrTextArea',
        message: 'No Text or Notes area is currently selected.',
      },
    };
  }

  listPageAreas(requestedPageNumber?: number): OcrListPageAreasOutcome {
    const pages = this.currentProject()?.pages ?? [];
    if (pages.length === 0) {
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message: 'No Manual OCR pages are open.',
        },
      };
    }
    const pageNumber = requestedPageNumber ?? this.pageNumber;
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > pages.length) {
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message: `Page ${String(pageNumber)} does not exist (project has ${pages.length} page(s)).`,
          hint: 'Use a 1-based pageNumber between 1 and totalPages.',
        },
      };
    }
    const page = pages[pageNumber - 1]!;
    const fullCover = this.isFullPageCover(page);
    const textual =
      page.ignored || fullCover
        ? []
        : page.areas
            .filter((a) => isTextualArea(a))
            .sort((a, b) => a.order - b.order)
            .map((a) => summarizeAreaMetadata(a, pageNumber, this.recognitionOf(page.id, a.id)));
    return {
      ok: true,
      value: {
        pageNumber,
        totalPages: pages.length,
        ignored: page.ignored,
        isFullPageCover: fullCover,
        areas: textual,
      },
    };
  }

  read(target?: OcrAreaTargetArgs): OcrAreaReadOutcome {
    const resolved = this.resolveTarget(target, 'get_ocr_area_text');
    if (!resolved.ok) return resolved;
    const { page, pageNumber, area } = resolved.value;
    const recognition = this.recognitionOf(page.id, area.id);
    if (!recognition) {
      return {
        ok: false,
        error: {
          code: 'areaNotRecognized',
          message: `Text/Notes area "${area.id}" on page ${pageNumber} has not been recognized yet.`,
          hint: 'Run OCR or copy embedded text on this area first.',
        },
      };
    }
    const text = recognition.text;
    // Omit scan-image bounding boxes (`box`) so only plain text and UTF-16 spans leave the editor.
    const uncertainWords: OcrAreaUncertainWordView[] = [];
    for (const w of recognition.uncertainWords) {
      const start = Math.max(0, Math.min(w.start, text.length));
      const end = Math.max(start, Math.min(w.end, text.length));
      if (end > start) {
        uncertainWords.push({
          start,
          end,
          word: text.slice(start, end),
          conf: w.conf,
        });
      }
    }
    return {
      ok: true,
      value: {
        areaId: area.id,
        pageNumber,
        type: area.type as 'text' | 'notes',
        language: area.language,
        detectedLang: recognition.detectedLang,
        userEdited: recognition.userEdited,
        stale: recognition.stale,
        text,
        uncertainWords,
      },
    };
  }

  stageWrite(rawText: string, target?: OcrAreaTargetArgs): OcrAreaWriteOutcome {
    const resolved = this.resolveTarget(target, 'set_ocr_area_text');
    if (!resolved.ok) return resolved;
    const { page, pageNumber, area } = resolved.value;
    const text = rawText.replace(/\r\n?/g, '\n');
    const bytes = utf8Encoder.encode(text).byteLength;
    if (bytes > MAX_OCR_AREA_TEXT_BYTES) {
      return {
        ok: false,
        error: {
          code: 'tooLarge',
          message: `The replacement text (${bytes} bytes) exceeds the 512 KiB limit for a single OCR area.`,
          extra: { maxBytes: MAX_OCR_AREA_TEXT_BYTES, bytes },
        },
      };
    }
    const base = this.recognitionOf(page.id, area.id);
    const nextUncertain = base ? reconcileUncertainWords(base.text, text, base.uncertainWords) : [];
    const nextStyles = base?.styles
      ? remapInlineStylesForPlainEdit(base.text, text, base.styles)
      : undefined;
    const nextRec: OcrAreaRecognition = {
      text,
      ...(nextStyles !== undefined ? { styles: nextStyles } : {}),
      source: base?.source ?? 'manual',
      detectedLang: base?.detectedLang ?? (area.language === 'auto' ? '' : area.language),
      userEdited: true,
      stale: false,
      uncertainWords: nextUncertain,
    };
    this.staged.set(stageKey(page.id, area.id), {
      pageId: page.id,
      areaId: area.id,
      recognition: nextRec,
    });
    this.changedValue = true;
    return {
      ok: true,
      value: {
        areaId: area.id,
        pageNumber,
        type: area.type as 'text' | 'notes',
        charCount: text.length,
        userEdited: true,
        stale: false,
        uncertainWordCount: nextUncertain.length,
      },
    };
  }

  /** Produces the next immutable `OcrProjectDocument` with all staged area edits applied. */
  buildAfterProject(): OcrProjectDocument | null {
    const baseProject = this.currentProject();
    if (!this.changedValue || !baseProject || this.staged.size === 0) {
      return null;
    }
    const pages = baseProject.pages.map((p) => {
      let pageTouched = false;
      const areas = p.areas.map((a) => {
        const entry = this.staged.get(stageKey(p.id, a.id));
        if (!entry) return a;
        pageTouched = true;
        return { ...a, recognition: entry.recognition };
      });
      return pageTouched ? { ...p, areas } : p;
    });
    return { ...baseProject, pages };
  }

  /** Returns the primary edited page/area when one area was modified, else the active selection. */
  focusAfterCommit(): { pageId: string; areaId: string | null } {
    if (this.staged.size === 1) {
      const only = this.staged.values().next().value;
      if (only) return { pageId: only.pageId, areaId: only.areaId };
    }
    return { pageId: this.pageId, areaId: this.areaId };
  }

  toCatalogueDeps(): OcrAreaCatalogueDeps {
    return {
      listPageAreas: (pageNumber) => this.listPageAreas(pageNumber),
      read: (target) => this.read(target),
      write: (text, target) => this.stageWrite(text, target),
    };
  }
}
