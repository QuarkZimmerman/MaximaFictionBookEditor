import { Schema, type Mark, type Node as PmNode } from 'prosemirror-model';
import type { OcrInlineStyleKind, OcrInlineStyleSpan } from '@/rpc/types';

const STYLE_ORDER: Record<OcrInlineStyleKind, number> = {
  bold: 0,
  italic: 1,
  sup: 2,
  sub: 3,
};

const ALL_STYLE_KINDS: readonly OcrInlineStyleKind[] = ['bold', 'italic', 'sup', 'sub'];

export function isValidInlineStyle(value: unknown): value is OcrInlineStyleKind {
  return value === 'bold' || value === 'italic' || value === 'sup' || value === 'sub';
}

/**
 * Lightweight 4-mark ProseMirror schema for OCR Verification Pane cards and Font Training lines.
 * Paragraphs correspond 1-to-1 with `\n`-separated lines in `OcrAreaRecognition.text`.
 */
export const OCR_INLINE_STYLE_SCHEMA = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: {
      content: 'text*',
      toDOM() {
        return ['p', 0];
      },
      parseDOM: [{ tag: 'p' }],
    },
    text: {},
  },
  marks: {
    bold: {
      toDOM() {
        return ['strong', 0];
      },
      parseDOM: [
        { tag: 'strong' },
        { tag: 'b' },
        {
          style: 'font-weight',
          getAttrs: (val) => (/^(bold(er)?|[6-9]\d\d)$/.test(String(val)) ? null : false),
        },
      ],
    },
    italic: {
      toDOM() {
        return ['em', 0];
      },
      parseDOM: [
        { tag: 'em' },
        { tag: 'i' },
        { style: 'font-style=italic' },
      ],
    },
    sup: {
      excludes: 'sub',
      toDOM() {
        return ['sup', 0];
      },
      parseDOM: [{ tag: 'sup' }],
    },
    sub: {
      excludes: 'sup',
      toDOM() {
        return ['sub', 0];
      },
      parseDOM: [{ tag: 'sub' }],
    },
  },
});

function clampSurrogateStart(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const code = text.charCodeAt(idx);
  const prev = text.charCodeAt(idx - 1);
  // Do not start in the middle of a UTF-16 surrogate pair; snap back to high surrogate.
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return idx - 1;
  }
  return idx;
}

function clampSurrogateEnd(text: string, idx: number): number {
  if (idx <= 0) return 0;
  if (idx >= text.length) return text.length;
  const code = text.charCodeAt(idx);
  const prev = text.charCodeAt(idx - 1);
  // Do not end between high and low surrogates; snap forward past low surrogate.
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return idx + 1;
  }
  return idx;
}

/**
 * Enforces all `data-model.md` §5.2 invariants:
 * - clamps `[start, end]` to `[0, textLength]` and drops empty/invalid spans
 * - enforces `sup`/`sub` mutual exclusion (later span wins)
 * - merges overlapping or adjacent spans of the same style
 * - sorts canonically by `(start, end, style)`
 */
export function normalizeInlineStyles(
  spans: readonly OcrInlineStyleSpan[] | null | undefined,
  textOrLength: string | number,
): OcrInlineStyleSpan[] {
  const text = typeof textOrLength === 'string' ? textOrLength : null;
  const textLen = typeof textOrLength === 'string' ? textOrLength.length : textOrLength;
  if (!spans || spans.length === 0 || textLen <= 0) {
    return [];
  }

  let cleaned: OcrInlineStyleSpan[] = [];
  for (const raw of spans) {
    if (!raw || !isValidInlineStyle(raw.style)) continue;
    let start = Math.max(0, Math.min(textLen, Math.trunc(raw.start)));
    let end = Math.max(0, Math.min(textLen, Math.trunc(raw.end)));
    if (text !== null) {
      start = clampSurrogateStart(text, start);
      end = clampSurrogateEnd(text, end);
    }
    if (end <= start) continue;

    if (raw.style === 'sup' || raw.style === 'sub') {
      const opposite: OcrInlineStyleKind = raw.style === 'sup' ? 'sub' : 'sup';
      const next: OcrInlineStyleSpan[] = [];
      for (const prev of cleaned) {
        if (prev.style !== opposite || prev.end <= start || prev.start >= end) {
          next.push(prev);
          continue;
        }
        if (prev.start < start) {
          next.push({ start: prev.start, end: start, style: prev.style });
        }
        if (prev.end > end) {
          next.push({ start: end, end: prev.end, style: prev.style });
        }
      }
      cleaned = next;
    }
    cleaned.push({ start, end, style: raw.style });
  }

  const merged: OcrInlineStyleSpan[] = [];
  for (const kind of ALL_STYLE_KINDS) {
    const intervals = cleaned
      .filter((sp) => sp.style === kind)
      .map((sp) => [sp.start, sp.end] as [number, number])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (intervals.length === 0) continue;
    let [curS, curE] = intervals[0];
    for (let i = 1; i < intervals.length; i++) {
      const [s, e] = intervals[i];
      if (s <= curE) {
        curE = Math.max(curE, e);
      } else {
        merged.push({ start: curS, end: curE, style: kind });
        curS = s;
        curE = e;
      }
    }
    merged.push({ start: curS, end: curE, style: kind });
  }

  merged.sort(
    (a, b) => a.start - b.start || a.end - b.end || STYLE_ORDER[a.style] - STYLE_ORDER[b.style],
  );
  return merged;
}

export function stylesEqual(
  a: readonly OcrInlineStyleSpan[] | null | undefined,
  b: readonly OcrInlineStyleSpan[] | null | undefined,
): boolean {
  const listA = a ?? [];
  const listB = b ?? [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i++) {
    if (
      listA[i].start !== listB[i].start ||
      listA[i].end !== listB[i].end ||
      listA[i].style !== listB[i].style
    ) {
      return false;
    }
  }
  return true;
}

export function isStyleActiveInRange(
  spans: readonly OcrInlineStyleSpan[] | null | undefined,
  start: number,
  end: number,
  style: OcrInlineStyleKind,
): boolean {
  if (!spans || spans.length === 0 || end <= start) return false;
  // Check whether normalized intervals for `style` completely cover [start, end).
  const matching = spans
    .filter((sp) => sp.style === style && sp.end > start && sp.start < end)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let covered = start;
  for (const sp of matching) {
    if (sp.start > covered) return false;
    covered = Math.max(covered, sp.end);
    if (covered >= end) return true;
  }
  return covered >= end;
}

export function toggleInlineStyle(
  text: string,
  spans: readonly OcrInlineStyleSpan[] | null | undefined,
  rawStart: number,
  rawEnd: number,
  style: OcrInlineStyleKind,
): OcrInlineStyleSpan[] {
  const normalized = normalizeInlineStyles(spans, text);
  const start = clampSurrogateStart(text, Math.max(0, Math.min(text.length, Math.trunc(rawStart))));
  const end = clampSurrogateEnd(text, Math.max(0, Math.min(text.length, Math.trunc(rawEnd))));
  if (end <= start) return normalized;

  if (isStyleActiveInRange(normalized, start, end, style)) {
    const next: OcrInlineStyleSpan[] = [];
    for (const sp of normalized) {
      if (sp.style !== style || sp.end <= start || sp.start >= end) {
        next.push(sp);
        continue;
      }
      if (sp.start < start) {
        next.push({ start: sp.start, end: start, style: sp.style });
      }
      if (sp.end > end) {
        next.push({ start: end, end: sp.end, style: sp.style });
      }
    }
    return normalizeInlineStyles(next, text);
  }

  return normalizeInlineStyles([...normalized, { start, end, style }], text);
}

/**
 * Remaps inline style spans after replacing `[editStart, editStart + removedLen)` with
 * `insertedLen` UTF-16 code units. Preserves surrogate pair boundaries when `nextTextOrLength`
 * is passed as the resulting string.
 */
export function remapInlineStylesForEdit(
  spans: readonly OcrInlineStyleSpan[] | null | undefined,
  editStart: number,
  removedLen: number,
  insertedLen: number,
  nextTextOrLength: string | number,
): OcrInlineStyleSpan[] {
  if (!spans || spans.length === 0) return [];
  const editEnd = editStart + Math.max(0, removedLen);
  const delta = Math.max(0, insertedLen) - Math.max(0, removedLen);
  const mapped: OcrInlineStyleSpan[] = [];

  for (const sp of spans) {
    let s = sp.start;
    let e = sp.end;
    if (e <= editStart) {
      // Strictly before edit (including pure insertion right at end boundary).
    } else if (s >= editEnd) {
      // Strictly after edit (including pure insertion right at start boundary).
      s += delta;
      e += delta;
    } else if (s < editStart && e > editEnd) {
      // Edit occurs strictly inside the styled span.
      e += delta;
    } else if (editStart <= s && editEnd >= e) {
      // Entire span was removed.
      continue;
    } else if (s < editStart) {
      // Tail of span overlapped removal.
      e = editStart;
    } else {
      // Head of span overlapped removal.
      s = editStart + Math.max(0, insertedLen);
      e += delta;
    }
    if (e > s) {
      mapped.push({ start: s, end: e, style: sp.style });
    }
  }

  return normalizeInlineStyles(mapped, nextTextOrLength);
}

/**
 * Computes the diff between `prevText` and `nextText` (common prefix + common suffix) and remaps
 * inline style spans accordingly — useful for external replacements such as post-OCR substitutions.
 */
export function remapInlineStylesForTextChange(
  spans: readonly OcrInlineStyleSpan[] | null | undefined,
  prevText: string,
  nextText: string,
): OcrInlineStyleSpan[] {
  if (!spans || spans.length === 0) return [];
  if (prevText === nextText) return normalizeInlineStyles(spans, nextText);
  let prefix = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefix < minLen && prevText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    prevText.charCodeAt(prevText.length - 1 - suffix) ===
      nextText.charCodeAt(nextText.length - 1 - suffix)
  ) {
    suffix++;
  }
  const removedLen = prevText.length - prefix - suffix;
  const insertedLen = nextText.length - prefix - suffix;
  return remapInlineStylesForEdit(spans, prefix, removedLen, insertedLen, nextText);
}

export function textAndStylesToPmDoc(
  text: string,
  spans: readonly OcrInlineStyleSpan[] | null | undefined,
): PmNode {
  const normalized = normalizeInlineStyles(spans, text);
  const lines = text.split('\n');
  const paragraphs: PmNode[] = [];
  let lineOffset = 0;

  for (const line of lines) {
    const lineEnd = lineOffset + line.length;
    if (line.length === 0) {
      paragraphs.push(OCR_INLINE_STYLE_SCHEMA.node('paragraph'));
    } else {
      const relevant = normalized.filter((sp) => sp.end > lineOffset && sp.start < lineEnd);
      if (relevant.length === 0) {
        paragraphs.push(
          OCR_INLINE_STYLE_SCHEMA.node('paragraph', null, [OCR_INLINE_STYLE_SCHEMA.text(line)]),
        );
      } else {
        const cuts = new Set<number>([lineOffset, lineEnd]);
        for (const sp of relevant) {
          cuts.add(Math.max(lineOffset, sp.start));
          cuts.add(Math.min(lineEnd, sp.end));
        }
        const sortedCuts = Array.from(cuts).sort((a, b) => a - b);
        const textNodes: PmNode[] = [];
        for (let i = 0; i + 1 < sortedCuts.length; i++) {
          const segStart = sortedCuts[i];
          const segEnd = sortedCuts[i + 1];
          if (segEnd <= segStart) continue;
          const activeMarks: Mark[] = [];
          for (const kind of ALL_STYLE_KINDS) {
            if (relevant.some((sp) => sp.style === kind && sp.start <= segStart && sp.end >= segEnd)) {
              activeMarks.push(OCR_INLINE_STYLE_SCHEMA.marks[kind].create());
            }
          }
          textNodes.push(
            OCR_INLINE_STYLE_SCHEMA.text(
              text.slice(segStart, segEnd),
              activeMarks.length > 0 ? activeMarks : undefined,
            ),
          );
        }
        paragraphs.push(OCR_INLINE_STYLE_SCHEMA.node('paragraph', null, textNodes));
      }
    }
    lineOffset = lineEnd + 1; // +1 for '\n'
  }

  return OCR_INLINE_STYLE_SCHEMA.node('doc', null, paragraphs);
}

export function pmDocToTextAndStyles(pmDoc: PmNode): {
  text: string;
  styles: OcrInlineStyleSpan[];
} {
  const parts: string[] = [];
  const rawSpans: OcrInlineStyleSpan[] = [];
  let offset = 0;

  for (let i = 0; i < pmDoc.childCount; i++) {
    if (i > 0) {
      parts.push('\n');
      offset += 1;
    }
    const para = pmDoc.child(i);
    for (let j = 0; j < para.childCount; j++) {
      const child = para.child(j);
      if (!child.isText || !child.text) continue;
      const start = offset;
      const end = offset + child.text.length;
      parts.push(child.text);
      for (const mark of child.marks) {
        const name = mark.type.name;
        if (isValidInlineStyle(name)) {
          rawSpans.push({ start, end, style: name });
        }
      }
      offset = end;
    }
  }

  const text = parts.join('');
  return {
    text,
    styles: normalizeInlineStyles(rawSpans, text),
  };
}

/**
 * Converts a UTF-16 character offset in the plain-text representation of `pmDoc` into a
 * ProseMirror document position (`1`-based inside the first paragraph, skipping paragraph tags).
 */
export function utf16OffsetToPmPos(pmDoc: PmNode, targetOffset: number): number {
  const clamped = Math.max(0, Math.trunc(targetOffset));
  let offset = 0;
  let pos = 0;

  for (let i = 0; i < pmDoc.childCount; i++) {
    const para = pmDoc.child(i);
    if (i > 0) {
      // '\n' maps to the boundary between paragraphs; place before next paragraph start.
      if (clamped <= offset) {
        return pos;
      }
      offset += 1;
    }
    const contentStart = pos + 1;
    const paraLen = para.content.size;
    if (clamped <= offset + paraLen) {
      return contentStart + (clamped - offset);
    }
    offset += paraLen;
    pos += para.nodeSize;
  }

  return Math.max(1, pmDoc.content.size - 1);
}

/**
 * Converts a ProseMirror document position into the corresponding UTF-16 character offset in the
 * plain-text representation of `pmDoc`.
 */
export function pmPosToUtf16Offset(pmDoc: PmNode, targetPos: number): number {
  let offset = 0;
  let pos = 0;

  for (let i = 0; i < pmDoc.childCount; i++) {
    const para = pmDoc.child(i);
    if (i > 0) {
      offset += 1;
    }
    const contentStart = pos + 1;
    const contentEnd = contentStart + para.content.size;
    if (targetPos <= contentStart) {
      return offset;
    }
    if (targetPos <= contentEnd) {
      return offset + (targetPos - contentStart);
    }
    offset += para.content.size;
    pos += para.nodeSize;
  }

  return offset;
}
