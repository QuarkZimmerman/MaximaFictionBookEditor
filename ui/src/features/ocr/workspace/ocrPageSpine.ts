/**
 * Pure spine reordering, deletion, and page-number formatting helpers for Manual OCR Editor
 * (feature 025 schema v2). Lives inside the lazy `ocr-editor` chunk so both UI commands and unit
 * tests exercise identical invariants.
 */

import type { OcrCoverTarget, OcrLogicalPage } from '@/rpc/types';

/** Formats sorted 1-based page numbers into compact human-readable spans (e.g. `1, 3–5, 8`). */
export function formatOcrPageNumbers(pageNumbers1Based: readonly number[]): string {
  const unique = [...new Set(pageNumbers1Based.filter((n) => Number.isInteger(n) && n >= 1))].sort(
    (a, b) => a - b,
  );
  if (unique.length === 0) return '';
  const parts: string[] = [];
  let start = unique[0]!;
  let prev = start;
  for (let i = 1; i < unique.length; i += 1) {
    const cur = unique[i]!;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(start === prev ? String(start) : `${start}\u2013${prev}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(start === prev ? String(start) : `${start}\u2013${prev}`);
  return parts.join(', ');
}

export interface ReorderPagesResult {
  pages: OcrLogicalPage[];
  changed: boolean;
  movingPageNumbers: number[];
  /** 1-based original page number directly preceding the drop slot, or `0` when moving before page 1. */
  afterPageNumber: number;
}

/**
 * Moves all pages in `movingIds` (preserving their relative spine order) to the slot right before
 * `insertBeforeIndex` (0..pages.length in the original spine).
 */
export function computeReorderedOcrPages(
  pages: readonly OcrLogicalPage[],
  movingIds: readonly string[],
  insertBeforeIndex: number,
): ReorderPagesResult {
  const movingSet = new Set(movingIds);
  const moving: OcrLogicalPage[] = [];
  const movingPageNumbers: number[] = [];
  pages.forEach((p, idx) => {
    if (movingSet.has(p.id)) {
      moving.push(p);
      movingPageNumbers.push(idx + 1);
    }
  });
  if (moving.length === 0 || moving.length === pages.length) {
    return {
      pages: [...pages],
      changed: false,
      movingPageNumbers,
      afterPageNumber: 0,
    };
  }

  const clampedSlot = Math.max(0, Math.min(pages.length, Math.trunc(insertBeforeIndex)));
  // Count how many non-moving pages precede `clampedSlot` to find the insertion index in `remaining`.
  let remainingInsertIdx = 0;
  for (let i = 0; i < clampedSlot; i += 1) {
    if (!movingSet.has(pages[i]!.id)) {
      remainingInsertIdx += 1;
    }
  }

  const remaining = pages.filter((p) => !movingSet.has(p.id));
  const next = [
    ...remaining.slice(0, remainingInsertIdx),
    ...moving,
    ...remaining.slice(remainingInsertIdx),
  ];

  const changed = next.some((p, idx) => p.id !== pages[idx]?.id);
  const afterPageNumber = clampedSlot === 0 ? 0 : clampedSlot;
  return { pages: next, changed, movingPageNumbers, afterPageNumber };
}

/** Computes target `insertBeforeIndex` for Move Up / Down / First / Last of selected pages. */
export function computeRelativeMoveSlot(
  pages: readonly OcrLogicalPage[],
  movingIds: readonly string[],
  direction: 'up' | 'down' | 'first' | 'last',
): number | null {
  const movingSet = new Set(movingIds);
  const indices: number[] = [];
  pages.forEach((p, idx) => {
    if (movingSet.has(p.id)) indices.push(idx);
  });
  if (indices.length === 0 || indices.length === pages.length) return null;

  if (direction === 'first') {
    return indices[0] === 0 && indices[indices.length - 1] === indices.length - 1 ? null : 0;
  }
  if (direction === 'last') {
    const startIfAtEnd = pages.length - indices.length;
    return indices[0] === startIfAtEnd ? null : pages.length;
  }
  if (direction === 'up') {
    const firstIdx = indices[0]!;
    if (firstIdx === 0) return null;
    return firstIdx - 1;
  }
  const lastIdx = indices[indices.length - 1]!;
  if (lastIdx >= pages.length - 1) return null;
  return lastIdx + 2;
}

export interface DeletePagesResult {
  allowed: boolean;
  pages: OcrLogicalPage[];
  nextActivePageId: string;
  nextCover: OcrCoverTarget | null;
  deletedPageNumbers: number[];
  editedAreaCount: number;
}

/** Computes the spine after removing `deletingIds`, refusing deletion of every page in the project. */
export function computeDeletedOcrPages(
  pages: readonly OcrLogicalPage[],
  deletingIds: readonly string[],
  currentActivePageId: string,
  cover: OcrCoverTarget | null,
): DeletePagesResult {
  const deletingSet = new Set(deletingIds);
  const deletedPageNumbers: number[] = [];
  let editedAreaCount = 0;
  let firstDeletedIndex = -1;

  pages.forEach((p, idx) => {
    if (deletingSet.has(p.id)) {
      if (firstDeletedIndex < 0) firstDeletedIndex = idx;
      deletedPageNumbers.push(idx + 1);
      editedAreaCount += p.areas.filter((a) => a.recognition?.userEdited).length;
    }
  });

  const remaining = pages.filter((p) => !deletingSet.has(p.id));
  if (deletedPageNumbers.length === 0 || remaining.length === 0) {
    return {
      allowed: false,
      pages: [...pages],
      nextActivePageId: currentActivePageId,
      nextCover: cover,
      deletedPageNumbers,
      editedAreaCount,
    };
  }

  const nextActivePageId = deletingSet.has(currentActivePageId)
    ? remaining[Math.min(Math.max(0, firstDeletedIndex), remaining.length - 1)]!.id
    : currentActivePageId;
  const nextCover = cover && deletingSet.has(cover.pageId) ? null : cover;

  return {
    allowed: true,
    pages: remaining,
    nextActivePageId,
    nextCover,
    deletedPageNumbers,
    editedAreaCount,
  };
}
