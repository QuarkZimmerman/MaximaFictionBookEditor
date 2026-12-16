/**
 * Request-local plain-text working copy for the active Manual OCR Text/Notes area
 * (feature 025, contracts/ai-catalogue.md §1–§2).
 *
 * Isolates AI `get_ocr_area_text` / `set_ocr_area_text` calls from live `store.ocrState` so
 * edits stay staged until commit (published atomically with Description in one undo step) and
 * are completely discarded on Cancel or error. Never exposes image pixels, PDF bytes, geometry
 * boxes, or filesystem paths.
 */

import {
  activeOcrPage,
  selectedOcrArea,
  type OcrEditorUiState,
} from '@/features/ocr/ocrSessionModel';
import type {
  OcrAreaRecognition,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrUncertainWord,
} from '@/rpc/types';

/** Safety bound on replacement plain UTF-8 text for a single OCR area (contracts/ai-catalogue.md §1). */
export const MAX_OCR_AREA_TEXT_BYTES = 512 * 1024;

export interface OcrActiveAreaSummary {
  id: string;
  type: 'text' | 'notes';
  language: string;
  sectionTitle: boolean;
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
}

export interface OcrAreaUncertainWordView {
  start: number;
  end: number;
  word: string;
  conf: number;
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

export type OcrAreaReadOutcome =
  { ok: true; value: OcrAreaTextReadResult } | { ok: false; error: OcrAreaDraftError };

export type OcrAreaWriteOutcome =
  { ok: true; value: OcrAreaTextWriteResult } | { ok: false; error: OcrAreaDraftError };

export interface OcrAreaCatalogueDeps {
  read(): OcrAreaReadOutcome;
  write(text: string): OcrAreaWriteOutcome;
}

const utf8Encoder = new TextEncoder();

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

/** Builds privacy-safe Manual OCR context metadata (filename only, page counts, active area stats). */
export function ocrWorkingContextFromState(
  ocrState: OcrEditorUiState | null,
  draft?: OcrAreaTextDraft | null,
): OcrWorkingContextData {
  if (!ocrState) {
    return { sourceFileName: '', pageNumber: 0, totalPages: 0, activeArea: null };
  }
  const pages = ocrState.project.pages;
  const totalPages = pages.length;
  const pageIdx = pages.findIndex((p) => p.id === ocrState.activePageId);
  const pageNumber = pageIdx >= 0 ? pageIdx + 1 : totalPages > 0 ? 1 : 0;
  const area = selectedOcrArea(ocrState);
  let activeArea: OcrActiveAreaSummary | null = null;
  if (area && (area.type === 'text' || area.type === 'notes')) {
    const recognition =
      draft && draft.pageId === ocrState.activePageId && draft.areaId === area.id
        ? draft.currentRecognition
        : area.recognition;
    activeArea = {
      id: area.id,
      type: area.type,
      language: area.language,
      sectionTitle: area.sectionTitle,
      userEdited: recognition?.userEdited ?? false,
      stale: recognition?.stale ?? false,
      charCount: recognition?.text.length ?? 0,
      uncertainWordCount: recognition?.uncertainWords.length ?? 0,
    };
  }
  return {
    sourceFileName: sanitizeSourceFileName(
      ocrState.sourceFileName || ocrState.project.sourceFileName || '',
    ),
    pageNumber,
    totalPages,
    activeArea,
  };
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
  private stagedRecognition: OcrAreaRecognition | null = null;
  private changedValue = false;

  constructor(ocrState: OcrEditorUiState | null) {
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
  }

  get changed(): boolean {
    return this.changedValue;
  }

  get currentRecognition(): OcrAreaRecognition | null {
    return this.stagedRecognition ?? this.area?.recognition ?? null;
  }

  activeAreaSummary(): OcrActiveAreaSummary | null {
    if (!this.area || (this.area.type !== 'text' && this.area.type !== 'notes')) {
      return null;
    }
    const recognition = this.currentRecognition;
    return {
      id: this.area.id,
      type: this.area.type,
      language: this.area.language,
      sectionTitle: this.area.sectionTitle,
      userEdited: recognition?.userEdited ?? false,
      stale: recognition?.stale ?? false,
      charCount: recognition?.text.length ?? 0,
      uncertainWordCount: recognition?.uncertainWords.length ?? 0,
    };
  }

  workingContextData(): OcrWorkingContextData {
    return {
      sourceFileName: this.sourceFileName,
      pageNumber: this.pageNumber,
      totalPages: this.totalPages,
      activeArea: this.activeAreaSummary(),
    };
  }

  read(): OcrAreaReadOutcome {
    if (!this.page || !this.area || (this.area.type !== 'text' && this.area.type !== 'notes')) {
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message: 'No Text or Notes area is currently selected.',
          hint: 'Select a recognized Text or Notes area on the current page before calling get_ocr_area_text.',
        },
      };
    }
    const recognition = this.currentRecognition;
    if (!recognition) {
      return {
        ok: false,
        error: {
          code: 'areaNotRecognized',
          message: 'The selected Text or Notes area has not been recognized yet.',
          hint: 'Run OCR or extract embedded text on this area first.',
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
        areaId: this.area.id,
        pageNumber: this.pageNumber,
        type: this.area.type,
        language: this.area.language,
        detectedLang: recognition.detectedLang,
        userEdited: recognition.userEdited,
        stale: recognition.stale,
        text,
        uncertainWords,
      },
    };
  }

  stageWrite(rawText: string): OcrAreaWriteOutcome {
    if (!this.page || !this.area || (this.area.type !== 'text' && this.area.type !== 'notes')) {
      return {
        ok: false,
        error: {
          code: 'noActiveOcrTextArea',
          message: 'No Text or Notes area is currently selected.',
          hint: 'Select a Text or Notes area on the current page before calling set_ocr_area_text.',
        },
      };
    }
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
    const base = this.currentRecognition;
    const nextUncertain = base ? reconcileUncertainWords(base.text, text, base.uncertainWords) : [];
    this.stagedRecognition = {
      text,
      source: base?.source ?? 'manual',
      detectedLang: base?.detectedLang ?? (this.area.language === 'auto' ? '' : this.area.language),
      userEdited: true,
      stale: false,
      uncertainWords: nextUncertain,
    };
    this.changedValue = true;
    return {
      ok: true,
      value: {
        areaId: this.area.id,
        pageNumber: this.pageNumber,
        type: this.area.type,
        charCount: text.length,
        userEdited: true,
        stale: false,
        uncertainWordCount: nextUncertain.length,
      },
    };
  }

  /** Builds a new immutable `OcrProjectDocument` containing the staged recognition edit. */
  buildAfterProject(): OcrProjectDocument | null {
    if (!this.beforeProject) return null;
    if (!this.changedValue || !this.stagedRecognition || !this.page || !this.area) {
      return this.beforeProject;
    }
    const targetPageId = this.page.id;
    const targetAreaId = this.area.id;
    const nextRecognition = this.stagedRecognition;
    return {
      ...this.beforeProject,
      pages: this.beforeProject.pages.map((page) => {
        if (page.id !== targetPageId) return page;
        return {
          ...page,
          areas: page.areas.map((area) => {
            if (area.id !== targetAreaId) return area;
            return {
              ...area,
              recognition: nextRecognition,
            };
          }),
        };
      }),
    };
  }

  toCatalogueDeps(): OcrAreaCatalogueDeps {
    return {
      read: () => this.read(),
      write: (text: string) => this.stageWrite(text),
    };
  }
}
