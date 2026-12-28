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
const OVERLAP_EPS = 1e-6;
const SPATIAL_TOL = 0.003;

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

/** True when two normalized rectangles share strictly positive area (flush edges are allowed). */
export function rectsOverlap(a: NormalizedRect, b: NormalizedRect, eps = OVERLAP_EPS): boolean {
  const ax1 = a.x + a.w;
  const ay1 = a.y + a.h;
  const bx1 = b.x + b.w;
  const by1 = b.y + b.h;
  return a.x < bx1 - eps && ax1 > b.x + eps && a.y < by1 - eps && ay1 > b.y + eps;
}

/** True when `(px, py)` lies strictly inside `rect` (points on outer edges are allowed). */
export function pointInsideRect(
  px: number,
  py: number,
  rect: NormalizedRect,
  eps = OVERLAP_EPS,
): boolean {
  return (
    px > rect.x + eps &&
    px < rect.x + rect.w - eps &&
    py > rect.y + eps &&
    py < rect.y + rect.h - eps
  );
}

/**
 * Builds a drawn rectangle anchored at `(x1, y1)` toward `(x2, y2)` while clamping edges flush
 * against `obstacles` so content areas cannot be drawn overlapping each other.
 */
export function clampDrawRectAgainstObstacles(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  obstacles: readonly NormalizedRect[],
  minSize = MIN_AREA_SIZE,
): NormalizedRect | null {
  const sx = clamp(x1, 0, 1);
  const sy = clamp(y1, 0, 1);
  const ex = clamp(x2, 0, 1);
  const ey = clamp(y2, 0, 1);
  if (obstacles.some((obs) => pointInsideRect(sx, sy, obs))) {
    return null;
  }
  const goingRight = ex >= sx;
  const goingDown = ey >= sy;
  let left = Math.min(sx, ex);
  let right = Math.max(sx, ex);
  let top = Math.min(sy, ey);
  let bottom = Math.max(sy, ey);

  for (let pass = 0; pass <= obstacles.length + 1; pass += 1) {
    if (right - left < minSize || bottom - top < minSize) return null;
    const cand: NormalizedRect = { x: left, y: top, w: right - left, h: bottom - top };
    const hits = obstacles.filter((obs) => rectsOverlap(cand, obs));
    if (hits.length === 0) {
      return clampRect(cand, minSize);
    }

    // Resolve obstacles where the anchor already falls within the obstacle's horizontal or
    // vertical span first, since only the perpendicular axis can separate them.
    let clamped = false;
    for (const obs of hits) {
      if (sx > obs.x + OVERLAP_EPS && sx < obs.x + obs.w - OVERLAP_EPS) {
        if (goingDown) {
          bottom = Math.min(bottom, obs.y);
        } else {
          top = Math.max(top, obs.y + obs.h);
        }
        clamped = true;
      } else if (sy > obs.y + OVERLAP_EPS && sy < obs.y + obs.h - OVERLAP_EPS) {
        if (goingRight) {
          right = Math.min(right, obs.x);
        } else {
          left = Math.max(left, obs.x + obs.w);
        }
        clamped = true;
      }
    }
    if (clamped) continue;

    // Diagonal obstacle: pull back the axis with the smaller penetration into the obstacle so
    // dragging along a neighbor slides cleanly against its edge.
    const obs = hits[0]!;
    const xPull = goingRight ? right - obs.x : obs.x + obs.w - left;
    const yPull = goingDown ? bottom - obs.y : obs.y + obs.h - top;
    const nextW = goingRight ? obs.x - left : right - (obs.x + obs.w);
    const nextH = goingDown ? obs.y - top : bottom - (obs.y + obs.h);
    const xValid = nextW >= minSize;
    const yValid = nextH >= minSize;
    if ((xValid && !yValid) || (xValid === yValid && xPull <= yPull)) {
      if (goingRight) {
        right = Math.min(right, obs.x);
      } else {
        left = Math.max(left, obs.x + obs.w);
      }
    } else {
      if (goingDown) {
        bottom = Math.min(bottom, obs.y);
      } else {
        top = Math.max(top, obs.y + obs.h);
      }
    }
  }

  return null;
}

function slideRectX(
  from: NormalizedRect,
  desiredX: number,
  obstacles: readonly NormalizedRect[],
): NormalizedRect {
  let x = clamp(desiredX, 0, Math.max(0, 1 - from.w));
  if (x > from.x) {
    for (const obs of obstacles) {
      if (from.y < obs.y + obs.h - OVERLAP_EPS && from.y + from.h > obs.y + OVERLAP_EPS) {
        if (obs.x >= from.x + from.w - OVERLAP_EPS) {
          x = Math.min(x, obs.x - from.w);
        }
      }
    }
  } else if (x < from.x) {
    for (const obs of obstacles) {
      if (from.y < obs.y + obs.h - OVERLAP_EPS && from.y + from.h > obs.y + OVERLAP_EPS) {
        if (obs.x + obs.w <= from.x + OVERLAP_EPS) {
          x = Math.max(x, obs.x + obs.w);
        }
      }
    }
  }
  return { ...from, x: clamp(x, 0, Math.max(0, 1 - from.w)) };
}

function slideRectY(
  from: NormalizedRect,
  desiredY: number,
  obstacles: readonly NormalizedRect[],
): NormalizedRect {
  let y = clamp(desiredY, 0, Math.max(0, 1 - from.h));
  if (y > from.y) {
    for (const obs of obstacles) {
      if (from.x < obs.x + obs.w - OVERLAP_EPS && from.x + from.w > obs.x + OVERLAP_EPS) {
        if (obs.y >= from.y + from.h - OVERLAP_EPS) {
          y = Math.min(y, obs.y - from.h);
        }
      }
    }
  } else if (y < from.y) {
    for (const obs of obstacles) {
      if (from.x < obs.x + obs.w - OVERLAP_EPS && from.x + from.w > obs.x + OVERLAP_EPS) {
        if (obs.y + obs.h <= from.y + OVERLAP_EPS) {
          y = Math.max(y, obs.y + obs.h);
        }
      }
    }
  }
  return { ...from, y: clamp(y, 0, Math.max(0, 1 - from.h)) };
}

/**
 * Slides a moved area from `prevRect` toward `targetRect` without overlapping `obstacles`.
 * If `targetRect` itself is completely clear of `obstacles`, jumps directly there; otherwise
 * slides along whichever axis sequence stops flush closest to the pointer.
 */
export function clampMoveRectAgainstObstacles(
  prevRect: NormalizedRect,
  targetRect: NormalizedRect,
  obstacles: readonly NormalizedRect[],
): NormalizedRect {
  if (obstacles.length === 0 || !obstacles.some((obs) => rectsOverlap(targetRect, obs))) {
    return targetRect;
  }
  const afterX = slideRectX(prevRect, targetRect.x, obstacles);
  const candXY = slideRectY(afterX, targetRect.y, obstacles);
  const afterY = slideRectY(prevRect, targetRect.y, obstacles);
  const candYX = slideRectX(afterY, targetRect.x, obstacles);
  const candidates = [candXY, candYX, afterX, afterY].filter(
    (cand) => !obstacles.some((obs) => rectsOverlap(cand, obs)),
  );
  if (candidates.length === 0) return prevRect;
  let best = candidates[0]!;
  let bestDist = (best.x - targetRect.x) ** 2 + (best.y - targetRect.y) ** 2;
  for (let i = 1; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    const d = (c.x - targetRect.x) ** 2 + (c.y - targetRect.y) ** 2;
    if (d < bestDist) {
      best = c;
      bestDist = d;
    }
  }
  return best;
}

/**
 * Resizes `origRect` via `handle` by `(dx, dy)` while stopping expanding edges flush against
 * `obstacles` (caller excludes obstacles already overlapping `origRect` so legacy overlaps never
 * trap the user).
 */
export function clampResizeRectAgainstObstacles(
  origRect: NormalizedRect,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  obstacles: readonly NormalizedRect[],
  minSize = MIN_AREA_SIZE,
): NormalizedRect {
  const base = clampRect(origRect, minSize);
  const raw = resizeRect(base, handle, dx, dy, minSize);
  if (obstacles.length === 0) return raw;

  const origLeft = base.x;
  const origRight = base.x + base.w;
  const origTop = base.y;
  const origBottom = base.y + base.h;
  let left = raw.x;
  let right = raw.x + raw.w;
  let top = raw.y;
  let bottom = raw.y + raw.h;
  const canClampW = handle.includes('w') && left < origLeft - OVERLAP_EPS;
  const canClampE = handle.includes('e') && right > origRight + OVERLAP_EPS;
  const canClampN = handle.includes('n') && top < origTop - OVERLAP_EPS;
  const canClampS = handle.includes('s') && bottom > origBottom + OVERLAP_EPS;

  for (let pass = 0; pass <= obstacles.length + 1; pass += 1) {
    const cand: NormalizedRect = { x: left, y: top, w: right - left, h: bottom - top };
    const hits = obstacles.filter((obs) => rectsOverlap(cand, obs));
    if (hits.length === 0) {
      if (right - left >= minSize && bottom - top >= minSize) {
        return clampRect(cand, minSize);
      }
      return base;
    }

    let clamped = false;
    for (const obs of hits) {
      const overlapsOrigX =
        origLeft < obs.x + obs.w - OVERLAP_EPS && origRight > obs.x + OVERLAP_EPS;
      const overlapsOrigY =
        origTop < obs.y + obs.h - OVERLAP_EPS && origBottom > obs.y + OVERLAP_EPS;
      if (overlapsOrigX) {
        if (canClampS && obs.y >= origBottom - OVERLAP_EPS) {
          bottom = Math.min(bottom, obs.y);
          clamped = true;
        } else if (canClampN && obs.y + obs.h <= origTop + OVERLAP_EPS) {
          top = Math.max(top, obs.y + obs.h);
          clamped = true;
        }
      } else if (overlapsOrigY) {
        if (canClampE && obs.x >= origRight - OVERLAP_EPS) {
          right = Math.min(right, obs.x);
          clamped = true;
        } else if (canClampW && obs.x + obs.w <= origLeft + OVERLAP_EPS) {
          left = Math.max(left, obs.x + obs.w);
          clamped = true;
        }
      }
    }
    if (clamped) continue;

    const obs = hits[0]!;
    const xPull =
      canClampE && obs.x >= origRight - OVERLAP_EPS
        ? right - obs.x
        : canClampW && obs.x + obs.w <= origLeft + OVERLAP_EPS
          ? obs.x + obs.w - left
          : Number.POSITIVE_INFINITY;
    const yPull =
      canClampS && obs.y >= origBottom - OVERLAP_EPS
        ? bottom - obs.y
        : canClampN && obs.y + obs.h <= origTop + OVERLAP_EPS
          ? obs.y + obs.h - top
          : Number.POSITIVE_INFINITY;

    if (Number.isFinite(xPull) && xPull <= yPull) {
      if (canClampE) {
        right = Math.min(right, obs.x);
      } else {
        left = Math.max(left, obs.x + obs.w);
      }
    } else if (Number.isFinite(yPull)) {
      if (canClampS) {
        bottom = Math.min(bottom, obs.y);
      } else {
        top = Math.max(top, obs.y + obs.h);
      }
    } else {
      return base;
    }
  }

  return base;
}

function isRectBeforeInReadingOrder(a: NormalizedRect, b: NormalizedRect): boolean {
  const aBottom = a.y + a.h;
  const bBottom = b.y + b.h;
  if (aBottom <= b.y + SPATIAL_TOL) return true;
  if (bBottom <= a.y + SPATIAL_TOL) return false;
  const aRight = a.x + a.w;
  const bRight = b.x + b.w;
  if (aRight <= b.x + SPATIAL_TOL) return true;
  if (bRight <= a.x + SPATIAL_TOL) return false;
  if (Math.abs(a.y - b.y) > SPATIAL_TOL) return a.y < b.y;
  return a.x < b.x;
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
  const isTextual = type === 'text';
  return {
    id,
    type,
    rect: clampRect(params.rect),
    order: type === 'ignored' ? 0 : maxOrder + 1,
    language: isTextual ? params.language?.trim() || 'auto' : '',
    sectionTitle: false,
    semanticRole: 'body',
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
  const isTextual = newType === 'text';
  let found = false;
  let unignoredArea: OcrPageArea | null = null;
  const updated = areas.map((area) => {
    if (area.id !== areaId) return area;
    found = true;
    if (area.type === newType) return area;
    const legacyNotes = (area.type as string) === 'notes';
    const nextArea: OcrPageArea = {
      ...area,
      type: newType,
      order: newType === 'ignored' ? 0 : area.order,
      semanticRole:
        newType === 'text'
          ? legacyNotes
            ? 'note'
            : (area.semanticRole ?? (area.sectionTitle ? 'heading1' : 'body'))
          : 'body',
      roleUserEdited: newType === 'text' ? Boolean(area.roleUserEdited) : false,
      sectionTitle: newType === 'text' ? area.sectionTitle : false,
      applyPageCleanup: newType === 'image' ? area.applyPageCleanup : false,
      language: isTextual ? area.language || 'auto' : '',
      recognition: isTextual ? area.recognition : null,
    };
    if (area.type === 'ignored' && newType !== 'ignored') {
      unignoredArea = nextArea;
    }
    return nextArea;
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
  // When un-ignoring an area (e.g. a top-of-page heading auto-flagged as a running header),
  // place it at its spatial reading-order slot rather than appending it after areas below it.
  if (unignoredArea) {
    const restored: OcrPageArea = unignoredArea;
    const others = reindexReadingOrder(updated.filter((a) => a.id !== areaId));
    const existingNonIgnored = others.filter((a) => a.type !== 'ignored');
    const existingIgnored = others.filter((a) => a.type === 'ignored');
    let insertIdx = existingNonIgnored.findIndex((other) =>
      isRectBeforeInReadingOrder(restored.rect, other.rect),
    );
    if (insertIdx < 0) insertIdx = existingNonIgnored.length;
    const mergedNonIgnored = existingNonIgnored.slice();
    mergedNonIgnored.splice(insertIdx, 0, restored);
    return {
      areas: [
        ...mergedNonIgnored.map((area, idx) =>
          area.order === idx + 1 ? area : { ...area, order: idx + 1 },
        ),
        ...existingIgnored,
      ],
      cover: nextCover,
    };
  }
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
