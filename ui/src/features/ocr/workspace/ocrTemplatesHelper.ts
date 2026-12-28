/**
 * Pure page-scope resolution, fire-and-forget area template instantiation, scoped area clearing,
 * uncertain-word edit adjustment, and Generate FB2 summary helpers for Manual OCR Editor mode
 * (feature 025, T039, T053, T056, T059; data-model.md §§1.2–1.5, §2.1).
 *
 * Lives exclusively inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`).
 */

import type {
  OcrAreaTemplate,
  OcrCoverTarget,
  OcrLogicalPage,
  OcrPageArea,
  OcrProjectDocument,
  OcrTemplateArea,
  OcrUncertainWord,
} from '@/rpc/types';

import { fullCoverPageIdOf } from '@/features/ocr/ocrSessionModel';

import { clampRect, reindexReadingOrder } from './ocrAreaGeometry';

export type OcrPageScopeKind = 'current' | 'selected' | 'all' | 'range' | 'odd' | 'even';

export interface OcrPageScope {
  kind: OcrPageScopeKind;
  /** Optional 1-based inclusive start page (for `range`, `odd`, `even`). */
  fromPage?: number;
  /** Optional 1-based inclusive end page (for `range`, `odd`, `even`). */
  toPage?: number;
}

export interface ResolvePageScopeOptions {
  /** Skip pages marked `ignored === true` (multi-page Apply Template, Auto-Analyze, Recognize). */
  skipIgnored?: boolean;
  /** Skip the specified full-page Cover logical page ID (`cover.kind === 'page'`). */
  skipFullCoverPageId?: string | null;
}

/**
 * Resolves a 1-based page scope against `pages` in project display order.
 *
 * - `current`: the page with `activePageId`.
 * - `selected`: all pages whose IDs appear in `selectedPageIds` (in project order).
 * - `all`: every page `1..N`.
 * - `range`: pages `from..to` (1-based inclusive; inverted ranges return `[]`).
 * - `odd`: odd 1-based page numbers (`1, 3, 5, ...`), optionally bounded by `fromPage..toPage`.
 * - `even`: even 1-based page numbers (`2, 4, 6, ...`), optionally bounded by `fromPage..toPage`.
 */
export function resolvePageScope(
  pages: readonly OcrLogicalPage[],
  scope: OcrPageScope,
  activePageId: string,
  selectedPageIds: readonly string[],
  opts: ResolvePageScopeOptions = {},
): OcrLogicalPage[] {
  const total = pages.length;
  if (total === 0) return [];

  const skipIgnored = Boolean(opts.skipIgnored);
  const skipCoverId = opts.skipFullCoverPageId ?? null;
  const keep = (page: OcrLogicalPage): boolean => {
    if (skipIgnored && page.ignored) return false;
    if (skipCoverId && page.id === skipCoverId) return false;
    return true;
  };

  let candidates: OcrLogicalPage[];
  switch (scope.kind) {
    case 'current': {
      const hit = pages.find((p) => p.id === activePageId);
      candidates = hit ? [hit] : [];
      break;
    }
    case 'selected': {
      const selectedSet = new Set(selectedPageIds);
      candidates = pages.filter((p) => selectedSet.has(p.id));
      break;
    }
    case 'all': {
      candidates = [...pages];
      break;
    }
    case 'range':
    case 'odd':
    case 'even': {
      const rawFrom =
        scope.fromPage !== undefined && Number.isFinite(scope.fromPage)
          ? Math.trunc(scope.fromPage)
          : 1;
      const rawTo =
        scope.toPage !== undefined && Number.isFinite(scope.toPage)
          ? Math.trunc(scope.toPage)
          : total;
      const from = Math.max(1, Math.min(total, rawFrom));
      const to = Math.max(1, Math.min(total, rawTo));
      if (rawFrom > rawTo || from > to) {
        candidates = [];
        break;
      }
      candidates = [];
      for (let num = from; num <= to; num += 1) {
        if (scope.kind === 'odd' && num % 2 === 0) continue;
        if (scope.kind === 'even' && num % 2 !== 0) continue;
        const page = pages[num - 1];
        if (page) candidates.push(page);
      }
      break;
    }
  }

  return candidates.filter(keep);
}

/* ------------------------------------------------------------------------ */
/* Fire-and-forget area templates (FR-015, FR-016; data-model.md §2.1)      */
/* ------------------------------------------------------------------------ */

export type TemplateApplyMode = 'replace' | 'add';

export interface ApplyTemplateResult {
  project: OcrProjectDocument;
  affectedPageIds: string[];
  addedAreas: number;
  clearedCoverPageId: string | null;
}

function createAreaIdAllocator(project: OcrProjectDocument): () => string {
  let maxNum = 0;
  const used = new Set<string>();
  for (const page of project.pages) {
    for (const area of page.areas) {
      used.add(area.id);
      const match = /^a_(\d+)$/.exec(area.id);
      if (match) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed) && parsed > maxNum) maxNum = parsed;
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

/**
 * Instantiates brand-new, detached ("fire and forget") `OcrPageArea` copies from `template` onto
 * each eligible page in `pageIds`.
 *
 * Invariants:
 * - Zero `templateId` or back-reference properties on pages or areas.
 * - Always skips `ignored` pages and full-page Cover (`cover.kind === 'page'`).
 * - Fresh unique area IDs, fresh cloned `NormalizedRect`, `recognition: null`.
 * - Templates store geometry and type only (feature 027, FR-012): applied `text`/`notes` areas
 *   always start as `language: 'auto'`, `sectionTitle: false`, `applyPageCleanup: false`.
 * - In `'replace'` mode, clears `project.cover` if a covered `image` area was on a replaced page.
 */
export function applyTemplateToPages(
  project: OcrProjectDocument,
  template: OcrAreaTemplate,
  pageIds: readonly string[],
  mode: TemplateApplyMode,
): ApplyTemplateResult {
  if (pageIds.length === 0 || template.areas.length === 0) {
    return { project, affectedPageIds: [], addedAreas: 0, clearedCoverPageId: null };
  }

  const targetSet = new Set(pageIds);
  const fullCoverPageId = fullCoverPageIdOf(project);
  const nextId = createAreaIdAllocator(project);

  const affectedPageIds: string[] = [];
  let addedAreas = 0;
  let nextCover: OcrCoverTarget | null = project.cover;
  let clearedCoverPageId: string | null = null;

  const nextPages = project.pages.map((page) => {
    if (!targetSet.has(page.id)) return page;
    if (page.ignored) return page;
    if (fullCoverPageId && page.id === fullCoverPageId) return page;

    const instantiated: OcrPageArea[] = template.areas.map((tplArea) => {
      const legacyNotes = (tplArea.type as string) === 'notes';
      const normalizedType = legacyNotes ? 'text' : tplArea.type;
      const isTextual = normalizedType === 'text';
      const isNote = isTextual && (legacyNotes || tplArea.semanticRole === 'note');
      return {
        id: nextId(),
        type: normalizedType,
        rect: clampRect({
          x: tplArea.rect.x,
          y: tplArea.rect.y,
          w: tplArea.rect.w,
          h: tplArea.rect.h,
        }),
        order: 0,
        language: isTextual ? 'auto' : '',
        sectionTitle: false,
        semanticRole: isNote ? 'note' : 'body',
        roleUserEdited: isNote,
        applyPageCleanup: false,
        recognition: null,
      };
    });

    affectedPageIds.push(page.id);
    addedAreas += instantiated.length;

    const combined = mode === 'replace' ? instantiated : [...page.areas, ...instantiated];
    if (mode === 'replace' && nextCover?.kind === 'area' && nextCover.pageId === page.id) {
      clearedCoverPageId = page.id;
      nextCover = null;
    }

    return {
      ...page,
      areas: reindexReadingOrder(combined),
    };
  });

  if (affectedPageIds.length === 0) {
    return { project, affectedPageIds: [], addedAreas: 0, clearedCoverPageId: null };
  }

  return {
    project: {
      ...project,
      pages: nextPages,
      cover: nextCover,
    },
    affectedPageIds,
    addedAreas,
    clearedCoverPageId,
  };
}

/** Captures a logical page's current areas into a geometry-only detached `OcrAreaTemplate`. */
export function captureTemplateFromPage(
  page: OcrLogicalPage,
  name: string,
  id: string,
): OcrAreaTemplate {
  const ordered = reindexReadingOrder(page.areas);
  const areas: OcrTemplateArea[] = ordered.map((area) => {
    const legacyNotes = (area.type as string) === 'notes';
    const normalizedType = legacyNotes ? 'text' : area.type;
    const isNote = normalizedType === 'text' && (legacyNotes || area.semanticRole === 'note');
    return {
      type: normalizedType,
      ...(isNote ? { semanticRole: 'note' as const } : {}),
      rect: clampRect({ x: area.rect.x, y: area.rect.y, w: area.rect.w, h: area.rect.h }),
    };
  });
  return {
    id,
    name: name.trim(),
    areas,
    updatedAt: new Date().toISOString(),
  };
}

/* ------------------------------------------------------------------------ */
/* Scoped Clear Areas (FR-017)                                              */
/* ------------------------------------------------------------------------ */

export interface ClearAreasResult {
  project: OcrProjectDocument;
  removedCount: number;
  editedAreaCount: number;
  hadEditedText: boolean;
  clearedCoverPageId: string | null;
}

/**
 * Clears all areas on `pageIds`, returning counts of removed & user-edited areas and clearing
 * `project.cover` if a covered `image` area belonged to a cleared page.
 */
export function clearAreasOnPages(
  project: OcrProjectDocument,
  pageIds: readonly string[],
): ClearAreasResult {
  if (pageIds.length === 0) {
    return {
      project,
      removedCount: 0,
      editedAreaCount: 0,
      hadEditedText: false,
      clearedCoverPageId: null,
    };
  }

  const targetSet = new Set(pageIds);
  let removedCount = 0;
  let editedAreaCount = 0;
  let nextCover = project.cover;
  let clearedCoverPageId: string | null = null;

  const nextPages = project.pages.map((page) => {
    if (!targetSet.has(page.id) || page.areas.length === 0) return page;
    removedCount += page.areas.length;
    for (const area of page.areas) {
      if (area.recognition?.userEdited) editedAreaCount += 1;
    }
    if (nextCover?.kind === 'area' && nextCover.pageId === page.id) {
      clearedCoverPageId = page.id;
      nextCover = null;
    }
    return { ...page, areas: [] };
  });

  if (removedCount === 0) {
    return {
      project,
      removedCount: 0,
      editedAreaCount: 0,
      hadEditedText: false,
      clearedCoverPageId: null,
    };
  }

  return {
    project: {
      ...project,
      pages: nextPages,
      cover: nextCover,
    },
    removedCount,
    editedAreaCount,
    hadEditedText: editedAreaCount > 0,
    clearedCoverPageId,
  };
}

/* ------------------------------------------------------------------------ */
/* Uncertain word span adjustment after manual plain-text edits (FR-021)    */
/* ------------------------------------------------------------------------ */

/**
 * Updates `uncertainWords` UTF-16 ranges after the user edits `prevText` into `nextText`:
 * - Spans completely before the changed region stay intact.
 * - Spans completely after the changed region shift by `nextText.length - prevText.length`.
 * - Any span overlapping or touching the edited region is dropped (user verified/corrected it).
 */
export function adjustUncertainWordsAfterEdit(
  prevText: string,
  nextText: string,
  prevWords: readonly OcrUncertainWord[],
): OcrUncertainWord[] {
  if (prevWords.length === 0) return [];
  if (prevText === nextText) return [...prevWords];

  const minLen = Math.min(prevText.length, nextText.length);
  let prefix = 0;
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) ===
      nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const editStart = prefix;
  const editEnd = prevText.length - suffix;
  const delta = nextText.length - prevText.length;

  const adjusted: OcrUncertainWord[] = [];
  for (const word of prevWords) {
    if (word.end <= editStart) {
      if (word.start >= 0 && word.end > word.start && word.end <= nextText.length) {
        adjusted.push(word);
      }
    } else if (word.start >= editEnd) {
      const nextStart = word.start + delta;
      const nextEnd = word.end + delta;
      if (nextStart >= 0 && nextEnd > nextStart && nextEnd <= nextText.length) {
        adjusted.push({ ...word, start: nextStart, end: nextEnd });
      }
    }
    // Overlapping or abutting the edited span -> cleared as verified by user.
  }
  return adjusted;
}

/* ------------------------------------------------------------------------ */
/* Generate FB2 project summary (FR-026, FR-027)                            */
/* ------------------------------------------------------------------------ */

export interface OcrGenerateProjectSummary {
  includedPages: number;
  textAreas: number;
  notesAreas: number;
  imageAreas: number;
  unrecognizedAreas: number;
  hasFullPageCover: boolean;
  coverPageNumber: number | null;
  coverKind: 'page' | 'area' | null;
  hasAnyContent: boolean;
}

export function summarizeOcrProjectForGenerate(
  project: OcrProjectDocument,
): OcrGenerateProjectSummary {
  const cover = project.cover;
  let coverPageNumber: number | null = null;
  let coverKind: 'page' | 'area' | null = null;
  let hasFullPageCover = false;

  if (cover) {
    const idx = project.pages.findIndex((p) => p.id === cover.pageId);
    if (idx >= 0) {
      const coverPage = project.pages[idx]!;
      if (!coverPage.ignored) {
        if (cover.kind === 'page') {
          coverPageNumber = idx + 1;
          coverKind = 'page';
          hasFullPageCover = true;
        } else if (cover.areaId && coverPage.areas.some((a) => a.id === cover.areaId)) {
          coverPageNumber = idx + 1;
          coverKind = 'area';
          if (coverPage.areas.length === 1) {
            const only = coverPage.areas[0]!;
            if (
              only.id === cover.areaId &&
              only.type === 'image' &&
              only.rect.x <= 0.001 &&
              only.rect.y <= 0.001 &&
              only.rect.w >= 0.999 &&
              only.rect.h >= 0.999
            ) {
              hasFullPageCover = true;
            }
          }
        }
      }
    }
  }

  let includedPages = 0;
  let textAreas = 0;
  let notesAreas = 0;
  let imageAreas = 0;
  let unrecognizedAreas = 0;

  for (const page of project.pages) {
    if (page.ignored) continue;
    includedPages += 1;
    if (hasFullPageCover && cover?.pageId === page.id) continue;
    for (const area of page.areas) {
      if (area.type === 'text' || (area.type as string) === 'notes') {
        if ((area.type as string) === 'notes' || area.semanticRole === 'note') {
          notesAreas += 1;
        } else {
          textAreas += 1;
        }
        if (area.recognition === null) unrecognizedAreas += 1;
      } else if (area.type === 'image') {
        imageAreas += 1;
      }
    }
  }

  return {
    includedPages,
    textAreas,
    notesAreas,
    imageAreas,
    unrecognizedAreas,
    hasFullPageCover,
    coverPageNumber,
    coverKind,
    hasAnyContent: hasFullPageCover || textAreas + notesAreas + imageAreas > 0,
  };
}
