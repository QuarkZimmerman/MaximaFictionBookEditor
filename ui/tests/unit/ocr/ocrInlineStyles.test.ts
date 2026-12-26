import { describe, expect, it } from 'vitest';
import {
  normalizeInlineStyles,
  pmDocToTextAndStyles,
  pmPosToUtf16Offset,
  remapInlineStylesForEdit,
  remapInlineStylesForTextChange,
  stylesEqual,
  textAndStylesToPmDoc,
  toggleInlineStyle,
  utf16OffsetToPmPos,
} from '@/features/ocr/workspace/ocrInlineStyles';
import type { OcrInlineStyleSpan } from '@/rpc/types';

describe('ocrInlineStyles', () => {
  it('normalizes out-of-bounds, empty, overlapping, and adjacent spans canonically', () => {
    const raw: OcrInlineStyleSpan[] = [
      { start: 5, end: 10, style: 'italic' },
      { start: 2, end: 5, style: 'italic' }, // adjacent -> merges to [2, 10)
      { start: -4, end: 3, style: 'bold' }, // clamps to [0, 3)
      { start: 8, end: 99, style: 'bold' }, // clamps to [8, 12)
      { start: 4, end: 4, style: 'italic' }, // empty -> dropped
    ];
    expect(normalizeInlineStyles(raw, 12)).toEqual([
      { start: 0, end: 3, style: 'bold' },
      { start: 2, end: 10, style: 'italic' },
      { start: 8, end: 12, style: 'bold' },
    ]);
  });

  it('enforces sup/sub mutual exclusion with later span winning and splitting earlier spans', () => {
    const raw: OcrInlineStyleSpan[] = [
      { start: 0, end: 10, style: 'sup' },
      { start: 3, end: 6, style: 'sub' },
    ];
    expect(normalizeInlineStyles(raw, 12)).toEqual([
      { start: 0, end: 3, style: 'sup' },
      { start: 3, end: 6, style: 'sub' },
      { start: 6, end: 10, style: 'sup' },
    ]);
  });

  it('toggles styles on/off and enforces sup/sub replacement cleanly', () => {
    const text = 'H2O and x2';
    let spans = toggleInlineStyle(text, [], 1, 2, 'sub');
    expect(spans).toEqual([{ start: 1, end: 2, style: 'sub' }]);

    // Toggling sup over existing sub replaces it cleanly.
    spans = toggleInlineStyle(text, spans, 1, 2, 'sup');
    expect(spans).toEqual([{ start: 1, end: 2, style: 'sup' }]);

    // Adding bold keeps sup intact (orthogonal marks).
    spans = toggleInlineStyle(text, spans, 0, 3, 'bold');
    expect(spans).toEqual([
      { start: 0, end: 3, style: 'bold' },
      { start: 1, end: 2, style: 'sup' },
    ]);

    // Toggling bold off on middle character splits bold cleanly.
    spans = toggleInlineStyle(text, spans, 1, 2, 'bold');
    expect(spans).toEqual([
      { start: 0, end: 1, style: 'bold' },
      { start: 1, end: 2, style: 'sup' },
      { start: 2, end: 3, style: 'bold' },
    ]);
  });

  it('remaps spans across insertions, deletions, and UTF-16 surrogate pairs without splitting pairs', () => {
    // 'A😀B' -> 'A' (0), '😀' (1..3 UTF-16), 'B' (3..4)
    const text = 'A😀B';
    expect(text.length).toBe(4);
    // Attempting to start/end inside the surrogate pair snaps to safe UTF-16 boundaries.
    expect(normalizeInlineStyles([{ start: 2, end: 3, style: 'italic' }], text)).toEqual([
      { start: 1, end: 3, style: 'italic' },
    ]);

    const base: OcrInlineStyleSpan[] = [
      { start: 0, end: 5, style: 'bold' },
      { start: 6, end: 11, style: 'italic' },
    ];
    // Insert "XX" before index 6 -> shifts second span by +2, leaves first untouched.
    expect(remapInlineStylesForEdit(base, 5, 0, 2, 13)).toEqual([
      { start: 0, end: 5, style: 'bold' },
      { start: 8, end: 13, style: 'italic' },
    ]);
    // Replace inside first span [1, 4) with "Y" (delta -2).
    expect(remapInlineStylesForEdit(base, 1, 3, 1, 9)).toEqual([
      { start: 0, end: 3, style: 'bold' },
      { start: 4, end: 9, style: 'italic' },
    ]);
    // Text-change diff helper (post-OCR substitution).
    expect(remapInlineStylesForTextChange(base, 'Hello world', 'Hello dear world')).toEqual([
      { start: 0, end: 5, style: 'bold' },
      { start: 11, end: 16, style: 'italic' },
    ]);
  });

  it('round-trips multi-line text and overlapping styles cleanly through ProseMirror', () => {
    const text = 'Глава 1\nОбычный курсив и жирный2\nH2O';
    const styles: OcrInlineStyleSpan[] = [
      { start: 0, end: 7, style: 'bold' },
      { start: 16, end: 22, style: 'italic' },
      { start: 25, end: 31, style: 'bold' },
      { start: 31, end: 32, style: 'sup' },
      { start: 34, end: 35, style: 'sub' },
    ];
    const pmDoc = textAndStylesToPmDoc(text, styles);
    const out = pmDocToTextAndStyles(pmDoc);
    expect(out.text).toBe(text);
    expect(stylesEqual(out.styles, styles)).toBe(true);

    // Offset <-> ProseMirror position round-trip across line breaks.
    for (let off = 0; off <= text.length; off++) {
      if (text[off] === '\n') continue;
      const pmPos = utf16OffsetToPmPos(pmDoc, off);
      expect(pmPosToUtf16Offset(pmDoc, pmPos)).toBe(off);
    }
  });
});
