/**
 * Feature 024 (T022; data-model.md §5): maps the core C++20 `ParsedDocumentIr` JSON
 * (`__mfbe_ir.json` produced by `doc_reader.cpp` / `rtf_reader.cpp`) directly into the shared
 * `ParsedDocxDocument` structure consumed by `assembleDocxToFb2Xml`, `transferDocxPictures`, and
 * `importShared/fbdApply`.
 */
import type { DocxBlockKind, DocxSummaryItem } from '../shared/docxRoundtripTypes';
import {
  DocxEmptyError,
  type ParsedBlock,
  type ParsedDocxCoreProps,
  type ParsedDocxDocument,
  type ParsedDocxImageNeed,
  type ParsedDocxNote,
  type ParsedInlineSegment,
  type ParsedTableCell,
  type ParsedTableRow,
} from './docxOoxmlParser';

interface IrInline {
  kind?: string;
  text?: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  sub?: boolean;
  sup?: boolean;
  code?: boolean;
  linkHref?: string;
  linkExternal?: boolean;
  mediaEntry?: string;
  alt?: string;
  noteKey?: string;
}

interface IrCell {
  header?: boolean;
  colspan?: number;
  rowspan?: number;
  align?: 'left' | 'center' | 'right';
  inlines?: IrInline[];
}

interface IrRow {
  align?: 'left' | 'center' | 'right';
  cells?: IrCell[];
}

interface IrBlock {
  type?: string;
  level?: number;
  semanticKind?: DocxBlockKind;
  bookmarks?: string[];
  inlines?: IrInline[];
  mediaEntry?: string;
  alt?: string;
  title?: string;
  rows?: IrRow[];
}

interface IrNote {
  key?: string;
  source?: 'footnote' | 'endnote';
  label?: string;
  blocks?: IrBlock[];
}

interface IrImageNeed {
  mediaEntry?: string;
  isSvg?: boolean;
  suggestedBinaryId?: string;
  alt?: string;
  title?: string;
}

interface ParsedDocumentIr {
  version?: number;
  sourceFormat?: 'doc' | 'rtf';
  core?: Partial<ParsedDocxCoreProps>;
  titleFallback?: string;
  blocks?: IrBlock[];
  notes?: IrNote[];
  neededImages?: IrImageNeed[];
  coverMediaEntry?: string;
  summary?: DocxSummaryItem[];
}

function mapInlines(
  raw: readonly IrInline[] | undefined,
  neededImages: Map<string, ParsedDocxImageNeed>,
): ParsedInlineSegment[] {
  if (!raw || raw.length === 0) return [];
  const out: ParsedInlineSegment[] = [];
  for (const seg of raw) {
    if (seg.kind === 'image' && seg.mediaEntry) {
      if (!neededImages.has(seg.mediaEntry)) {
        const base = seg.mediaEntry.split('/').pop() || 'image.jpg';
        neededImages.set(seg.mediaEntry, {
          mediaEntry: seg.mediaEntry,
          isSvg: false,
          suggestedBinaryId: base,
          ...(seg.alt ? { alt: seg.alt } : {}),
        });
      }
      out.push({
        kind: 'image',
        mediaEntry: seg.mediaEntry,
        isSvg: false,
        ...(seg.alt ? { alt: seg.alt } : {}),
      });
    } else if (seg.kind === 'noteRef' && seg.noteKey) {
      out.push({ kind: 'noteRef', noteKey: seg.noteKey });
    } else if (seg.text) {
      out.push({
        kind: 'text',
        text: seg.text,
        ...(seg.bold ? { bold: true } : {}),
        ...(seg.italic ? { italic: true } : {}),
        ...(seg.strike ? { strike: true } : {}),
        ...(seg.sub ? { sub: true } : {}),
        ...(seg.sup ? { sup: true } : {}),
        ...(seg.code ? { code: true } : {}),
        ...(seg.linkHref ? { linkHref: seg.linkHref, linkExternal: Boolean(seg.linkExternal) } : {}),
      });
    }
  }
  return out;
}

function mapBlocks(
  raw: readonly IrBlock[] | undefined,
  neededImages: Map<string, ParsedDocxImageNeed>,
): ParsedBlock[] {
  if (!raw || raw.length === 0) return [];
  const out: ParsedBlock[] = [];
  for (const b of raw) {
    const bookmarks = Array.isArray(b.bookmarks)
      ? b.bookmarks.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];
    if (b.type === 'heading') {
      const inlines = mapInlines(b.inlines, neededImages);
      if (inlines.length > 0) {
        out.push({
          type: 'heading',
          level: Math.max(1, Math.min(6, b.level ?? 1)),
          bookmarks,
          inlines,
        });
      }
    } else if (b.type === 'image' && b.mediaEntry) {
      if (!neededImages.has(b.mediaEntry)) {
        const base = b.mediaEntry.split('/').pop() || 'image.jpg';
        neededImages.set(b.mediaEntry, {
          mediaEntry: b.mediaEntry,
          isSvg: false,
          suggestedBinaryId: base,
          ...(b.alt ? { alt: b.alt } : {}),
          ...(b.title ? { title: b.title } : {}),
        });
      }
      out.push({
        type: 'image',
        bookmarks,
        mediaEntry: b.mediaEntry,
        isSvg: false,
        ...(b.alt ? { alt: b.alt } : {}),
        ...(b.title ? { title: b.title } : {}),
      });
    } else if (b.type === 'table' && Array.isArray(b.rows) && b.rows.length > 0) {
      const rows: ParsedTableRow[] = b.rows
        .map((r): ParsedTableRow => ({
          ...(r.align ? { align: r.align } : {}),
          cells: (r.cells ?? []).map(
            (c): ParsedTableCell => ({
              header: Boolean(c.header),
              colspan: Math.max(1, c.colspan ?? 1),
              rowspan: Math.max(1, c.rowspan ?? 1),
              ...(c.align ? { align: c.align } : {}),
              inlines: mapInlines(c.inlines, neededImages),
            }),
          ),
        }))
        .filter((r) => r.cells.length > 0);
      if (rows.length > 0) {
        out.push({ type: 'table', bookmarks, rows });
      }
    } else if (b.type === 'empty-line') {
      out.push({ type: 'empty-line', bookmarks });
    } else if (b.type === 'paragraph') {
      const inlines = mapInlines(b.inlines, neededImages);
      if (inlines.length > 0) {
        out.push({
          type: 'paragraph',
          bookmarks,
          ...(b.semanticKind ? { semanticKind: b.semanticKind } : {}),
          inlines,
        });
      }
    }
  }
  return out;
}

/** Parses and validates `__mfbe_ir.json` into a `ParsedDocxDocument`. Throws `DocxEmptyError` when empty. */
export function mapDocumentIrJson(irJsonText: string): ParsedDocxDocument {
  let ir: ParsedDocumentIr;
  try {
    ir = JSON.parse(irJsonText) as ParsedDocumentIr;
  } catch {
    throw new Error('Malformed __mfbe_ir.json');
  }
  if (!ir || typeof ir !== 'object' || ir.version !== 1) {
    throw new Error('Unsupported document IR version');
  }

  const neededImages = new Map<string, ParsedDocxImageNeed>();
  for (const img of ir.neededImages ?? []) {
    if (!img.mediaEntry) continue;
    neededImages.set(img.mediaEntry, {
      mediaEntry: img.mediaEntry,
      isSvg: Boolean(img.isSvg),
      suggestedBinaryId: img.suggestedBinaryId || img.mediaEntry.split('/').pop() || 'image.jpg',
      ...(img.alt ? { alt: img.alt } : {}),
      ...(img.title ? { title: img.title } : {}),
    });
  }

  const blocks = mapBlocks(ir.blocks, neededImages);
  const notes: ParsedDocxNote[] = [];
  for (const n of ir.notes ?? []) {
    if (!n.key) continue;
    notes.push({
      key: n.key,
      source: n.source === 'endnote' ? 'endnote' : 'footnote',
      label: n.label ?? '',
      blocks: mapBlocks(n.blocks, neededImages),
    });
  }

  const hasContent = blocks.some((b) => b.type !== 'empty-line') || neededImages.size > 0;
  if (!hasContent) {
    throw new DocxEmptyError();
  }

  const core: ParsedDocxCoreProps = {
    title: typeof ir.core?.title === 'string' ? ir.core.title : '',
    creators: Array.isArray(ir.core?.creators)
      ? ir.core.creators.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [],
    description: typeof ir.core?.description === 'string' ? ir.core.description : '',
    subjects: Array.isArray(ir.core?.subjects)
      ? ir.core.subjects.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [],
    keywords: typeof ir.core?.keywords === 'string' ? ir.core.keywords : '',
    language: typeof ir.core?.language === 'string' ? ir.core.language : '',
    created: typeof ir.core?.created === 'string' ? ir.core.created : '',
  };

  return {
    core,
    titleFallback: typeof ir.titleFallback === 'string' ? ir.titleFallback : '',
    blocks,
    notes,
    neededImages,
    ...(ir.coverMediaEntry ? { coverMediaEntry: ir.coverMediaEntry } : {}),
    roundtrip: { mode: 'foreign', payload: null, summary: [] },
    summary: Array.isArray(ir.summary) ? [...ir.summary] : [],
  };
}
