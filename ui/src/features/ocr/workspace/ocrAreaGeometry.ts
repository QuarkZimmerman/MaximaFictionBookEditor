/**
 * Pure normalized area geometry, reading-order, type-invariant, cover-cleanup, and
 * page-transform remapping helpers for Manual OCR Editor mode
 * (feature 025, T032; data-model.md §§1.2–1.5, §3).
 *
 * Lives inside the lazy `ocr-editor` chunk (`src/features/ocr/workspace/`).
 */

import type {
  NormalizedRect,
  OcrCoverTarget,
  OcrCropMargins,
  OcrLogicalPage,
  OcrPageArea,
  OcrPageAreaType,
  OcrPageSplitKind,
} from '@/rpc/types';

/** Minimum normalized width/height for a valid `OcrPageArea.rect` (data-model.md §1.3). */
export const MIN_AREA_SIZE = 0.005;

/** Valid split ratio bounds for `OcrPageSplit.ratio` (data-model.md §1.2). */
export const MIN_SPLIT_RATIO = 0.15;
export const MAX_SPLIT_RATIO = 0.85;

export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

const EPS = 1e-9;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Clamps a normalized rectangle to `[0..1] × [0..1]` enforcing `w >= minSize`, `h >= minSize`,
 * `x + w <= 1`, and `y + h <= 1` (`NormalizedRect` invariant in data-model.md §1.3).
 */
export function clampRect(rect: NormalizedRect, minSize = MIN_AREA_SIZE): NormalizedRect {
  const safeMin = clamp(minSize, 0.001, 1);
  const w = clamp(rect.w, safeMin, 1);
  const h = clamp(rect.h, safeMin, 1);
  const x = clamp(rect.x, 0, Math.max(0, 1 - w));
  const y = clamp(rect.y, 0, Math.max(0, 1 - h));
  return {
    x,
    y,
    w: Math.min(w, 1 - x),
    h: Math.min(h, 1 - y),
  };
}

/**
 * Builds a normalized rectangle from two pointer drag points, returning `null` if the drag is
 * smaller than `minSize` in either axis so accidental clicks do not create stray boxes.
 */
export function rectFromPoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  minSize = MIN_AREA_SIZE,
): NormalizedRect | null {
  const cx1 = clamp(x1, 0, 1);
  const cy1 = clamp(y1, 0, 1);
  const cx2 = clamp(x2, 0, 1);
  const cy2 = clamp(y2, 0, 1);
  const rawW = Math.abs(cx2 - cx1);
  const rawH = Math.abs(cy2 - cy1);
  if (rawW < minSize || rawH < minSize) return null;
  return clampRect(
    {
      x: Math.min(cx1, cx2),
      y: Math.min(cy1, cy2),
      w: rawW,
      h: rawH,
    },
    minSize,
  );
}

/** Translates a normalized rect by `(dx, dy)` while keeping its dimensions intact inside `[0..1]`. */
export function moveRect(rect: NormalizedRect, dx: number, dy: number): NormalizedRect {
  const base = clampRect(rect);
  const x = clamp(base.x + dx, 0, Math.max(0, 1 - base.w));
  const y = clamp(base.y + dy, 0, Math.max(0, 1 - base.h));
  return { x, y, w: base.w, h: base.h };
}

/** Resizes a normalized rect via one of its 8 handles, enforcing bounds and `minSize`. */
export function resizeRect(
  rect: NormalizedRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  minSize = MIN_AREA_SIZE,
): NormalizedRect {
  const base = clampRect(rect, minSize);
  let left = base.x;
  let right = base.x + base.w;
  let top = base.y;
  let bottom = base.y + base.h;

  if (handle.includes('w')) {
    left = clamp(left + dx, 0, right - minSize);
  }
  if (handle.includes('e')) {
    right = clamp(right + dx, left + minSize, 1);
  }
  if (handle.includes('n')) {
    top = clamp(top + dy, 0, bottom - minSize);
  }
  if (handle.includes('s')) {
    bottom = clamp(bottom + dy, top + minSize, 1);
  }

  return clampRect(
    {
      x: left,
      y: top,
      w: right - left,
      h: bottom - top,
    },
    minSize,
  );
}

/**
 * Returns every area covering `(px, py)` ordered deterministically for selection: smallest box
 * area first (so nested regions stay reachable inside larger containers), breaking ties by later
 * array order (topmost visually).
 */
export function areasAtPoint(areas: readonly OcrPageArea[], px: number, py: number): OcrPageArea[] {
  const indexed: { area: OcrPageArea; idx: number; size: number }[] = [];
  for (let i = 0; i < areas.length; i += 1) {
    const area = areas[i]!;
    const r = area.rect;
    if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) {
      indexed.push({ area, idx: i, size: r.w * r.h });
    }
  }
  indexed.sort((a, b) => {
    const diff = a.size - b.size;
    if (Math.abs(diff) > 1e-6) return diff;
    return b.idx - a.idx;
  });
  return indexed.map((item) => item.area);
}

/**
 * Hit-tests `(px, py)` against `areas` with deterministic overlap cycling: if `currentSelectedId`
 * is already among multiple overlapping hits at `(px, py)`, advances to the next hit in cycle order.
 */
export function hitTestAreas(
  areas: readonly OcrPageArea[],
  px: number,
  py: number,
  currentSelectedId: string | null = null,
): OcrPageArea | null {
  const hits = areasAtPoint(areas, px, py);
  if (hits.length === 0) return null;
  if (hits.length === 1 || !currentSelectedId) return hits[0]!;
  const currentIdx = hits.findIndex((a) => a.id === currentSelectedId);
  if (currentIdx < 0) return hits[0]!;
  return hits[(currentIdx + 1) % hits.length]!;
}

/**
 * Enforces contiguous reading-order numbering (`order = 1..K` across `text`, `notes`, `image`,
 * and `order = 0` for `ignored`; data-model.md §1.3). Areas with existing positive orders retain
 * their relative order; newly non-ignored areas (`order <= 0`) append at the end.
 */
export function reindexReadingOrder(areas: readonly OcrPageArea[]): OcrPageArea[] {
  const ordered: { area: OcrPageArea; idx: number }[] = [];
  const appended: OcrPageArea[] = [];
  const ignored: OcrPageArea[] = [];

  for (let i = 0; i < areas.length; i += 1) {
    const area = areas[i]!;
    if (area.type === 'ignored') {
      ignored.push(area.order === 0 ? area : { ...area, order: 0 });
    } else if (area.order > 0) {
      ordered.push({ area, idx: i });
    } else {
      appended.push(area);
    }
  }

  ordered.sort((a, b) => a.area.order - b.area.order || a.idx - b.idx);
  const nonIgnored = [...ordered.map((item) => item.area), ...appended].map((area, idx) => {
    const nextOrder = idx + 1;
    return area.order === nextOrder ? area : { ...area, order: nextOrder };
  });

  return [...nonIgnored, ...ignored];
}

/** Moves a non-ignored area one step earlier (`'up'`) or later (`'down'`) in reading order. */
export function moveAreaOrder(
  areas: readonly OcrPageArea[],
  areaId: string,
  direction: 'up' | 'down',
): OcrPageArea[] {
  const normalized = reindexReadingOrder(areas);
  const nonIgnored = normalized.filter((a) => a.type !== 'ignored');
  const ignored = normalized.filter((a) => a.type === 'ignored');
  const idx = nonIgnored.findIndex((a) => a.id === areaId);
  if (idx < 0) return normalized;
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= nonIgnored.length) return normalized;

  const swapped = nonIgnored.slice();
  const a = swapped[idx]!;
  const b = swapped[swapIdx]!;
  swapped[idx] = { ...b, order: idx + 1 };
  swapped[swapIdx] = { ...a, order: swapIdx + 1 };
  return [...swapped, ...ignored];
}

/** Creates a brand-new `OcrPageArea` respecting all `data-model.md` §1.3 defaults. */
export function createArea(params: {
  id: string;
  type: OcrPageAreaType;
  rect: NormalizedRect;
  existingAreas: readonly OcrPageArea[];
  language?: string;
}): OcrPageArea {
  const { id, type, existingAreas } = params;
  const maxOrder = existingAreas.reduce(
    (max, area) => (area.type !== 'ignored' && area.order > max ? area.order : max),
    0,
  );
  const isTextual = type === 'text' || type === 'notes';
  return {
    id,
    type,
    rect: clampRect(params.rect),
    order: type === 'ignored' ? 0 : maxOrder + 1,
    language: isTextual ? params.language?.trim() || 'auto' : '',
    sectionTitle: false,
    applyPageCleanup: false,
    recognition: null,
  };
}

/**
 * Changes an area's type while enforcing all `data-model.md` §§1.3 & 1.5 invariants:
 * - `sectionTitle` is kept only on `text` (forced `false` otherwise).
 * - `applyPageCleanup` is kept only on `image` (forced `false` otherwise).
 * - `language` defaults to `'auto'` on `text`/`notes` and is cleared (`''`) on `image`/`ignored`.
 * - `recognition` is preserved across `text` <-> `notes` and cleared (`null`) on `image`/`ignored`.
 * - `order` is contiguously re-indexed (`0` on `ignored`, `1..K` on non-ignored).
 * - `cover` is cleared if this area was the project cover and changed away from `image`.
 */
export function changeAreaType(
  areas: readonly OcrPageArea[],
  areaId: string,
  newType: OcrPageAreaType,
  cover: OcrCoverTarget | null,
  pageId: string,
): { areas: OcrPageArea[]; cover: OcrCoverTarget | null } {
  const isTextual = newType === 'text' || newType === 'notes';
  let found = false;
  const updated = areas.map((area) => {
    if (area.id !== areaId) return area;
    found = true;
    if (area.type === newType) return area;
    return {
      ...area,
      type: newType,
      order: newType === 'ignored' ? 0 : area.order,
      semanticRole:
        newType === 'text'
          ? (area.semanticRole ?? (area.sectionTitle ? 'heading1' : 'body'))
          : 'body',
      roleUserEdited: newType === 'text' ? Boolean(area.roleUserEdited) : false,
      sectionTitle: newType === 'text' ? area.sectionTitle : false,
      applyPageCleanup: newType === 'image' ? area.applyPageCleanup : false,
      language: isTextual ? area.language || 'auto' : '',
      recognition: isTextual ? area.recognition : null,
    };
  });
  if (!found) return { areas: [...areas], cover };
  const nextCover =
    cover &&
    cover.kind === 'area' &&
    cover.pageId === pageId &&
    cover.areaId === areaId &&
    newType !== 'image'
      ? null
      : cover;
  return {
    areas: reindexReadingOrder(updated),
    cover: nextCover,
  };
}

/**
 * True when `page` is marked as a full-page cover — either the unified representation (a single
 * full-page `image` area marked as `cover.kind === 'area'`) or a legacy `.fb2ocr` `cover.kind === 'page'`.
 */
export function isPageFullCover(
  page: OcrLogicalPage | null | undefined,
  cover: OcrCoverTarget | null | undefined,
): boolean {
  if (!page || !cover || cover.pageId !== page.id) return false;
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

/** Deletes an area, re-indexes reading order `1..K`, and clears `cover` if it pointed to this area. */
export function deleteArea(
  areas: readonly OcrPageArea[],
  areaId: string,
  cover: OcrCoverTarget | null,
  pageId: string,
): { areas: OcrPageArea[]; cover: OcrCoverTarget | null } {
  const remaining = areas.filter((a) => a.id !== areaId);
  const nextCover =
    cover && cover.kind === 'area' && cover.pageId === pageId && cover.areaId === areaId
      ? null
      : cover;
  return {
    areas: reindexReadingOrder(remaining),
    cover: nextCover,
  };
}

/** Marks every non-null `recognition` record stale without erasing user text (skew/cleanup edits). */
export function markAreaRecognitionStale(area: OcrPageArea): OcrPageArea {
  if (!area.recognition || area.recognition.stale) return area;
  return {
    ...area,
    recognition: { ...area.recognition, stale: true },
  };
}

export function markPageRecognitionsStale(areas: readonly OcrPageArea[]): OcrPageArea[] {
  return areas.map(markAreaRecognitionStale);
}

/* ------------------------------------------------------------------------ */
/* Non-destructive geometric transform remapping (data-model.md §3)         */
/* ------------------------------------------------------------------------ */

/** Rotate 90° CW: `(x, y, w, h) -> (1 - (y + h), x, h, w)`. */
export function rotateRect90Cw(r: NormalizedRect): NormalizedRect {
  return clampRect({
    x: 1 - (r.y + r.h),
    y: r.x,
    w: r.h,
    h: r.w,
  });
}

/** Rotate 90° CCW: `(x, y, w, h) -> (y, 1 - (x + w), h, w)`. */
export function rotateRect90Ccw(r: NormalizedRect): NormalizedRect {
  return clampRect({
    x: r.y,
    y: 1 - (r.x + r.w),
    w: r.h,
    h: r.w,
  });
}

/** Rotate 180°: `(x, y, w, h) -> (1 - (x + w), 1 - (y + h), w, h)`. */
export function rotateRect180(r: NormalizedRect): NormalizedRect {
  return clampRect({
    x: 1 - (r.x + r.w),
    y: 1 - (r.y + r.h),
    w: r.w,
    h: r.h,
  });
}

export function rotateArea90Cw(area: OcrPageArea): OcrPageArea {
  return markAreaRecognitionStale({ ...area, rect: rotateRect90Cw(area.rect) });
}

export function rotateArea90Ccw(area: OcrPageArea): OcrPageArea {
  return markAreaRecognitionStale({ ...area, rect: rotateRect90Ccw(area.rect) });
}

export function rotateArea180(area: OcrPageArea): OcrPageArea {
  return markAreaRecognitionStale({ ...area, rect: rotateRect180(area.rect) });
}

/**
 * Remaps areas onto a cropped canvas `[left, 1 - right] × [top, 1 - bottom]` (data-model.md §3 #4).
 * Areas whose intersection is narrower or shorter than `MIN_AREA_SIZE` are removed (clearing
 * `cover` if matched). Clipped surviving areas are marked `recognition.stale = true` while
 * preserving `text` and `userEdited`.
 */
export function cropAreas(
  areas: readonly OcrPageArea[],
  crop: OcrCropMargins,
  cover: OcrCoverTarget | null,
  pageId: string,
): { areas: OcrPageArea[]; cover: OcrCoverTarget | null } {
  const l = clamp(crop.left, 0, 0.8);
  const t = clamp(crop.top, 0, 0.8);
  const r = clamp(crop.right, 0, Math.max(0, 0.85 - l));
  const b = clamp(crop.bottom, 0, Math.max(0, 0.85 - t));
  const cw = 1 - l - r;
  const ch = 1 - t - b;
  if (cw <= EPS || ch <= EPS) {
    const droppedCover = cover?.kind === 'area' && cover.pageId === pageId ? null : cover;
    return { areas: [], cover: droppedCover };
  }

  const kept: OcrPageArea[] = [];
  const keptIds = new Set<string>();
  for (const area of areas) {
    const x0 = area.rect.x;
    const y0 = area.rect.y;
    const x1 = area.rect.x + area.rect.w;
    const y1 = area.rect.y + area.rect.h;
    const ix0 = Math.max(x0, l);
    const iy0 = Math.max(y0, t);
    const ix1 = Math.min(x1, 1 - r);
    const iy1 = Math.min(y1, 1 - b);
    const iw = ix1 - ix0;
    const ih = iy1 - iy0;
    if (iw < MIN_AREA_SIZE - EPS || ih < MIN_AREA_SIZE - EPS) {
      continue;
    }
    const clipped = ix0 > x0 + EPS || ix1 < x1 - EPS || iy0 > y0 + EPS || iy1 < y1 - EPS;
    const remappedRect = clampRect({
      x: (ix0 - l) / cw,
      y: (iy0 - t) / ch,
      w: iw / cw,
      h: ih / ch,
    });
    const nextArea: OcrPageArea = {
      ...area,
      rect: remappedRect,
      recognition:
        clipped && area.recognition ? { ...area.recognition, stale: true } : area.recognition,
    };
    kept.push(nextArea);
    keptIds.add(area.id);
  }

  const nextCover =
    cover && cover.kind === 'area' && cover.pageId === pageId && !keptIds.has(cover.areaId ?? '')
      ? null
      : cover;

  return {
    areas: reindexReadingOrder(kept),
    cover: nextCover,
  };
}

/**
 * Splits a page's areas into two halves at `ratio` (`[0.15, 0.85]`; data-model.md §3 #5).
 * Areas straddling the cut are clipped into each half retaining `>= 0.005` width/height, with
 * `recognition.stale = true` (preserving user text) and a fresh unique ID on the second half's copy.
 */
export function splitAreas(
  areas: readonly OcrPageArea[],
  orientation: 'vertical' | 'horizontal',
  ratio: number,
  nextId: () => string,
): { first: OcrPageArea[]; second: OcrPageArea[] } {
  const splitRatio = clamp(ratio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO);
  const firstCrop: OcrCropMargins =
    orientation === 'vertical'
      ? { left: 0, top: 0, right: 1 - splitRatio, bottom: 0 }
      : { left: 0, top: 0, right: 0, bottom: 1 - splitRatio };
  const secondCrop: OcrCropMargins =
    orientation === 'vertical'
      ? { left: splitRatio, top: 0, right: 0, bottom: 0 }
      : { left: 0, top: splitRatio, right: 0, bottom: 0 };

  const first = cropAreas(areas, firstCrop, null, '').areas;
  const firstIds = new Set(first.map((a) => a.id));
  const secondRaw = cropAreas(areas, secondCrop, null, '').areas;
  const second = secondRaw.map((area) =>
    firstIds.has(area.id) ? { ...area, id: nextId() } : area,
  );
  return { first, second };
}

/**
 * Inverse of `splitAreas`: maps areas from two complementary split halves back onto a single
 * unsplit page (`split.kind = 'none'`), marking remapped recognitions stale without erasing edits.
 */
export function unsplitAreas(
  firstAreas: readonly OcrPageArea[],
  firstKind: Exclude<OcrPageSplitKind, 'none'>,
  secondAreas: readonly OcrPageArea[],
  secondKind: Exclude<OcrPageSplitKind, 'none'>,
  ratio: number,
): OcrPageArea[] {
  const splitRatio = clamp(ratio, MIN_SPLIT_RATIO, MAX_SPLIT_RATIO);
  const remapHalf = (
    list: readonly OcrPageArea[],
    kind: Exclude<OcrPageSplitKind, 'none'>,
  ): OcrPageArea[] =>
    list.map((area) => {
      const r = area.rect;
      let nextRect: NormalizedRect;
      if (kind === 'verticalLeft') {
        nextRect = clampRect({ x: r.x * splitRatio, y: r.y, w: r.w * splitRatio, h: r.h });
      } else if (kind === 'verticalRight') {
        const span = 1 - splitRatio;
        nextRect = clampRect({ x: splitRatio + r.x * span, y: r.y, w: r.w * span, h: r.h });
      } else if (kind === 'horizontalTop') {
        nextRect = clampRect({ x: r.x, y: r.y * splitRatio, w: r.w, h: r.h * splitRatio });
      } else {
        const span = 1 - splitRatio;
        nextRect = clampRect({ x: r.x, y: splitRatio + r.y * span, w: r.w, h: r.h * span });
      }
      return markAreaRecognitionStale({ ...area, rect: nextRect, order: 0 });
    });

  return reindexReadingOrder([
    ...remapHalf(firstAreas, firstKind),
    ...remapHalf(secondAreas, secondKind),
  ]);
}
