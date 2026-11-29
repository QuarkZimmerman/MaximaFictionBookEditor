/**
 * Feature 024 (T022 & T028; contracts/document-formats.md §2–§3): OpenDocument Text (`.odt`)
 * XML parser supporting both:
 * 1. Foreign `.odt` documents (explicit `<text:h>` headings only — Clarify Q3, style parent
 *    inheritance across `styles.xml` & `content.xml`, lists, tables with spans + nested table
 *    flattening, `<text:note>` footnotes/endnotes, bookmarks/links, tracked changes/comments,
 *    MathML formulas -> plain text, SVG paired raster fallback or canvas rasterization, `Title`
 *    style fallback, Dublin Core `meta.xml`); and
 * 2. Reversible round-trip of editor-exported `.odt` files via `<meta:user-defined>` `MFBE`
 *    properties (`exact` and externally `modified` modes, plus damaged-payload fallback).
 */
import {
  decompressPayloadBase64,
  DOCX_MAX_ROUNDTRIP_UNPACKED_BYTES,
  DOCX_ROUNDTRIP_VERSION,
  INVALID_XML_CHARS,
  type DocxBlockKind,
  type DocxRoundtripPayload,
  type DocxSummaryItem,
} from '../shared/docxRoundtripTypes';
import { computeOdtContentDigests, extractOdtRoundtripMeta } from '../shared/odtRoundtripDigest';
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
import {
  createRoundtripLookup,
  type DocxRoundtripLookup,
  type ResolvedDocxRoundtrip,
} from './docxRoundtripRestorer';

export interface ParseOdtInput {
  contentXml: string;
  stylesXml?: string;
  metaXml?: string;
  roundtrip: ResolvedDocxRoundtrip;
}

interface OdtStyleDef {
  name: string;
  displayName?: string;
  family: string;
  parent?: string;
  outlineLevel?: number;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  sub?: boolean;
  sup?: boolean;
  code?: boolean;
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
  hasCustomStyling?: boolean;
}

interface ResolvedInlineStyle {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  sub: boolean;
  sup: boolean;
  code: boolean;
  styleName?: string;
}

function parseXmlDoc(xml: string): globalThis.Document | null {
  if (!xml.trim()) return null;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length > 0 || !doc.documentElement) return null;
  return doc;
}

function localNameOf(el: Element): string {
  return el.localName || el.nodeName.split(':').pop() || '';
}

function attrVal(el: Element, localName: string): string | null {
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes[i]!;
    const ln = a.localName || a.name.split(':').pop();
    if (ln === localName) return a.value;
  }
  return null;
}

function childElements(parent: Element, localName?: string): Element[] {
  const out: Element[] = [];
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1) {
      const el = n as Element;
      if (!localName || localNameOf(el) === localName) out.push(el);
    }
  }
  return out;
}

function firstChild(parent: Element, localName: string): Element | null {
  for (let n = parent.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && localNameOf(n as Element) === localName) return n as Element;
  }
  return null;
}

function isValidRoundtripPayload(value: unknown): value is DocxRoundtripPayload {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === DOCX_ROUNDTRIP_VERSION &&
    typeof p.descriptionXml === 'string' &&
    Array.isArray(p.stylesheets) &&
    typeof p.frontMatter === 'object' &&
    p.frontMatter !== null &&
    typeof p.pictures === 'object' &&
    p.pictures !== null &&
    Array.isArray(p.bodies) &&
    Array.isArray(p.sections) &&
    Array.isArray(p.blocks) &&
    Array.isArray(p.inlineHints) &&
    Array.isArray(p.notes) &&
    typeof p.cssStyleMap === 'object' &&
    p.cssStyleMap !== null
  );
}

/**
 * Resolves whether an `.odt` archive is foreign, an untouched editor export (`exact`), an
 * externally modified editor export (`modified`), or a damaged round-trip fallback.
 */
export async function resolveOdtRoundtrip(input: {
  contentXml: string;
  metaXml?: string;
}): Promise<ResolvedDocxRoundtrip> {
  const extracted = extractOdtRoundtripMeta(input.metaXml);
  if (extracted === null) {
    return { mode: 'foreign', payload: null, summary: [] };
  }
  if (extracted === 'damaged') {
    return {
      mode: 'foreignFallback',
      payload: null,
      summary: [{ kind: 'mfbeDamagedFallback', detail: 'malformed meta:user-defined properties' }],
    };
  }

  let payload: DocxRoundtripPayload;
  try {
    const jsonText = await decompressPayloadBase64(
      extracted.encodedPayload,
      DOCX_MAX_ROUNDTRIP_UNPACKED_BYTES,
    );
    const parsed: unknown = JSON.parse(jsonText);
    if (!isValidRoundtripPayload(parsed)) {
      throw new Error('invalid payload structure');
    }
    payload = parsed;
  } catch (err) {
    return {
      mode: 'foreignFallback',
      payload: null,
      summary: [
        {
          kind: 'mfbeDamagedFallback',
          detail: err instanceof Error ? err.message : 'corrupt payload',
        },
      ],
    };
  }

  const live = await computeOdtContentDigests({
    contentXml: input.contentXml,
    metaXml: input.metaXml,
    frontMatter: payload.frontMatter,
  });

  if (live.body === extracted.digests.body && live.notes === extracted.digests.notes) {
    return { mode: 'exact', payload, summary: [] };
  }
  return {
    mode: 'modified',
    payload,
    summary: [{ kind: 'externallyModified', detail: '' }],
  };
}

function isMonospaceFont(fontName: string | null | undefined): boolean {
  if (!fontName) return false;
  return /courier|consolas|mono|fixed|menlo|monaco/i.test(fontName);
}

function parseStyleElements(root: Element | null, styles: Map<string, OdtStyleDef>): void {
  if (!root) return;
  const containers = [firstChild(root, 'styles'), firstChild(root, 'automatic-styles')].filter(
    (c): c is Element => c !== null,
  );

  for (const container of containers) {
    for (const el of childElements(container, 'style')) {
      const name = attrVal(el, 'name');
      if (!name) continue;
      const family = attrVal(el, 'family') ?? 'paragraph';
      const displayName = attrVal(el, 'display-name') ?? undefined;
      const parent = attrVal(el, 'parent-style-name') ?? undefined;
      const outLvlStr = attrVal(el, 'default-outline-level');
      const outlineLevel =
        outLvlStr && /^\d+$/.test(outLvlStr)
          ? Math.max(1, Math.min(6, parseInt(outLvlStr, 10)))
          : undefined;

      const def: OdtStyleDef = {
        name,
        family,
        ...(displayName ? { displayName } : {}),
        ...(parent ? { parent } : {}),
        ...(outlineLevel ? { outlineLevel } : {}),
      };

      const pProps = firstChild(el, 'paragraph-properties');
      if (pProps) {
        const ta = attrVal(pProps, 'text-align');
        if (ta === 'center') def.align = 'center';
        else if (ta === 'right' || ta === 'end') def.align = 'right';
        else if (ta === 'left' || ta === 'start') def.align = 'left';
        if (attrVal(pProps, 'background-color') || attrVal(pProps, 'border')) {
          def.hasCustomStyling = true;
        }
      }

      const cProps = firstChild(el, 'table-cell-properties');
      if (cProps) {
        const va = attrVal(cProps, 'vertical-align');
        if (va === 'top' || va === 'middle' || va === 'bottom') {
          def.valign = va;
        }
      }

      const tProps = firstChild(el, 'text-properties');
      if (tProps) {
        const fw = attrVal(tProps, 'font-weight');
        if (fw === 'bold' || (fw && /^\d+$/.test(fw) && parseInt(fw, 10) >= 600)) def.bold = true;
        else if (fw === 'normal') def.bold = false;

        const fs = attrVal(tProps, 'font-style');
        if (fs === 'italic' || fs === 'oblique') def.italic = true;
        else if (fs === 'normal') def.italic = false;

        const lt = attrVal(tProps, 'text-line-through-style');
        if (lt && lt !== 'none') def.strike = true;
        else if (lt === 'none') def.strike = false;

        const tp = attrVal(tProps, 'text-position');
        if (tp) {
          if (/^super\b/i.test(tp) || /^\+?[1-9]\d*%/.test(tp)) def.sup = true;
          else if (/^sub\b/i.test(tp) || /^-[1-9]\d*%/.test(tp)) def.sub = true;
        }

        const fn = attrVal(tProps, 'font-name') ?? attrVal(tProps, 'font-family');
        if (isMonospaceFont(fn)) def.code = true;
        if (attrVal(tProps, 'color') || attrVal(tProps, 'background-color')) {
          def.hasCustomStyling = true;
        }
      }

      styles.set(`${family}:${name}`, def);
    }
  }
}

function resolveStyleChain(
  styles: ReadonlyMap<string, OdtStyleDef>,
  family: string,
  name: string | null | undefined,
): OdtStyleDef[] {
  const chain: OdtStyleDef[] = [];
  const seen = new Set<string>();
  let cur = name ?? undefined;
  while (cur && !seen.has(cur) && chain.length < 16) {
    seen.add(cur);
    const def = styles.get(`${family}:${cur}`) ?? styles.get(`paragraph:${cur}`);
    if (!def) break;
    chain.push(def);
    cur = def.parent;
  }
  return chain.reverse();
}

function parseOdtMeta(metaXml: string | undefined): ParsedDocxCoreProps {
  const empty: ParsedDocxCoreProps = {
    title: '',
    creators: [],
    description: '',
    subjects: [],
    keywords: '',
    language: '',
    created: '',
  };
  if (!metaXml) return empty;
  const doc = parseXmlDoc(metaXml);
  if (!doc?.documentElement) return empty;
  const metaEl = firstChild(doc.documentElement, 'meta') ?? doc.documentElement;
  const keywords: string[] = [];

  for (const child of childElements(metaEl)) {
    const ln = localNameOf(child);
    const val = (child.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!val) continue;
    if (ln === 'title') empty.title = val;
    else if (ln === 'creator' || ln === 'initial-creator') {
      for (const part of val.split(/[;]/)) {
        const t = part.trim();
        if (t && !empty.creators.includes(t)) empty.creators.push(t);
      }
    } else if (ln === 'description') empty.description = val;
    else if (ln === 'subject') {
      for (const part of val.split(/[,;]/)) {
        const t = part.trim();
        if (t && !empty.subjects.includes(t)) empty.subjects.push(t);
      }
    } else if (ln === 'keyword') keywords.push(val);
    else if (ln === 'language') empty.language = val;
    else if (ln === 'creation-date' || (ln === 'date' && !empty.created)) empty.created = val;
  }
  if (keywords.length > 0) empty.keywords = keywords.join(', ');
  return empty;
}

function countMasterHeadersFooters(stylesXml: string | undefined): number {
  if (!stylesXml) return 0;
  const doc = parseXmlDoc(stylesXml);
  if (!doc?.documentElement) return 0;
  const masters = firstChild(doc.documentElement, 'master-styles');
  if (!masters) return 0;
  let count = 0;
  for (const mp of childElements(masters, 'master-page')) {
    for (const ch of childElements(mp)) {
      const ln = localNameOf(ch);
      if (ln === 'header' || ln === 'footer' || ln === 'header-left' || ln === 'footer-left') {
        if ((ch.textContent ?? '').trim().length > 0) count++;
      }
    }
  }
  return count;
}

function normalizeOdtMediaPath(rawHref: string): string {
  return rawHref.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function plainTextOfInlines(inlines: readonly ParsedInlineSegment[]): string {
  return inlines.map((s) => (s.kind === 'text' ? (s.text ?? '') : '')).join('');
}

function extractMathText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      const t = (node.nodeValue ?? '').trim();
      if (t) parts.push(t);
    } else if (node.nodeType === 1) {
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
    }
  };
  walk(el);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function classifyForeignParagraphStyle(chain: readonly OdtStyleDef[]): {
  headingLevel: number;
  isTitle: boolean;
  semanticKind?: DocxBlockKind;
} {
  let headingLevel = 0;
  let isTitle = false;
  let semanticKind: DocxBlockKind | undefined;

  for (const st of chain) {
    if (st.outlineLevel && st.outlineLevel >= 1 && st.outlineLevel <= 6) {
      headingLevel = st.outlineLevel;
    }
    const candidates = [st.name, st.displayName ?? ''].map((s) =>
      s.replace(/_20_/g, ' ').trim().toLowerCase(),
    );
    for (const cand of candidates) {
      const hm = /^heading\s*([1-9])$/.exec(cand);
      if (hm && headingLevel === 0) {
        headingLevel = Math.min(6, parseInt(hm[1]!, 10));
      }
      if (cand === 'title') isTitle = true;
      else if (cand === 'subtitle' || cand === 'mfbesubtitle') semanticKind = 'subtitle';
      else if (cand === 'quotations' || cand === 'quote' || cand === 'blockquote') {
        semanticKind = 'cite';
      } else if (cand === 'mfbeepigraph') semanticKind = 'epigraph';
      else if (cand === 'mfbeverse') semanticKind = 'v';
      else if (cand === 'mfbetextauthor') semanticKind = 'text-author';
      else if (cand === 'mfbedate') semanticKind = 'date';
    }
  }
  return { headingLevel, isTitle, semanticKind };
}

/**
 * Parses ODT `content.xml`, `styles.xml`, and `meta.xml` into `ParsedDocxDocument`.
 * Throws `DocxEmptyError` when no importable text, tables, or images exist.
 */
export function parseOdtDocument(input: ParseOdtInput): ParsedDocxDocument {
  const contentDoc = parseXmlDoc(input.contentXml);
  if (!contentDoc?.documentElement) {
    throw new Error('Malformed content.xml');
  }
  const stylesDoc = input.stylesXml ? parseXmlDoc(input.stylesXml) : null;

  const styles = new Map<string, OdtStyleDef>();
  parseStyleElements(stylesDoc?.documentElement ?? null, styles);
  parseStyleElements(contentDoc.documentElement, styles);

  const core = parseOdtMeta(input.metaXml);
  const lookup: DocxRoundtripLookup | null =
    (input.roundtrip.mode === 'exact' || input.roundtrip.mode === 'modified') &&
    input.roundtrip.payload
      ? createRoundtripLookup(input.roundtrip.payload, input.roundtrip.mode)
      : null;

  const summary: DocxSummaryItem[] = [...input.roundtrip.summary];
  const counters = {
    skippedDeletions: 0,
    skippedComments: 0,
    equationsAsText: 0,
    droppedStyling: 0,
    droppedUnsupportedDrawings: 0,
    droppedRemoteImages: 0,
    flattenedNestedTables: 0,
    strippedControlChars: 0,
  };

  if (!lookup) {
    const hf = countMasterHeadersFooters(input.stylesXml);
    if (hf > 0) {
      summary.push({ kind: 'droppedHeadersFooters', detail: String(hf), count: hf });
    }
  }

  const neededImages = new Map<string, ParsedDocxImageNeed>();
  const notes: ParsedDocxNote[] = [];
  let noteCounter = 0;
  let titleFallback = '';
  let inUnreferencedNotesSection = false;

  const sanitize = (raw: string): string => {
    if (INVALID_XML_CHARS.test(raw)) {
      INVALID_XML_CHARS.lastIndex = 0;
      const cleaned = raw.replace(INVALID_XML_CHARS, '');
      counters.strippedControlChars += raw.length - cleaned.length;
      return cleaned;
    }
    return raw;
  };

  const registerImageNeed = (
    mediaEntry: string,
    isSvg: boolean,
    alt?: string,
    title?: string,
  ): { binaryId?: string; alt?: string; title?: string; id?: string } => {
    const hint = lookup?.findPictureHint(mediaEntry);
    const effectiveAlt = hint?.alt ?? alt;
    const effectiveTitle = hint?.title ?? title;
    const effectiveId = hint?.id;
    const existing = neededImages.get(mediaEntry);
    if (!existing) {
      const base = mediaEntry.split('/').pop() || `image${neededImages.size + 1}.jpg`;
      neededImages.set(mediaEntry, {
        mediaEntry,
        isSvg,
        suggestedBinaryId: hint?.binaryId ?? base,
        ...(effectiveAlt ? { alt: effectiveAlt } : {}),
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        ...(effectiveId ? { id: effectiveId } : {}),
      });
    }
    return {
      binaryId: hint?.binaryId,
      alt: effectiveAlt,
      title: effectiveTitle,
      id: effectiveId,
    };
  };

  const resolveTextStyle = (
    base: ResolvedInlineStyle,
    styleName: string | null,
  ): ResolvedInlineStyle => {
    if (!styleName) return base;
    const chain = resolveStyleChain(styles, 'text', styleName);
    const out: ResolvedInlineStyle = { ...base };
    let cssStyle = lookup?.lookupCssFb2Style(styleName);
    for (const st of chain) {
      if (st.bold !== undefined) out.bold = st.bold;
      if (st.italic !== undefined) out.italic = st.italic;
      if (st.strike !== undefined) out.strike = st.strike;
      if (st.sub) {
        out.sub = true;
        out.sup = false;
      }
      if (st.sup) {
        out.sup = true;
        out.sub = false;
      }
      if (st.code) out.code = true;
      if (!cssStyle && lookup) {
        const fromParent = lookup.lookupCssFb2Style(st.name);
        if (fromParent) cssStyle = fromParent;
      }
      if (!lookup && st.hasCustomStyling) counters.droppedStyling++;
    }
    if (cssStyle) out.styleName = cssStyle;
    return out;
  };

  const pushTextSegment = (
    out: ParsedInlineSegment[],
    text: string,
    st: ResolvedInlineStyle,
    link?: { href: string; external: boolean },
  ): void => {
    const clean = sanitize(text);
    if (!clean) return;
    const last = out[out.length - 1];
    if (
      last &&
      last.kind === 'text' &&
      Boolean(last.bold) === st.bold &&
      Boolean(last.italic) === st.italic &&
      Boolean(last.strike) === st.strike &&
      Boolean(last.sub) === st.sub &&
      Boolean(last.sup) === st.sup &&
      Boolean(last.code) === st.code &&
      (last.styleName ?? undefined) === st.styleName &&
      (last.linkHref ?? undefined) === link?.href &&
      Boolean(last.linkExternal) === Boolean(link?.external)
    ) {
      last.text = (last.text ?? '') + clean;
      return;
    }
    out.push({
      kind: 'text',
      text: clean,
      ...(st.bold ? { bold: true } : {}),
      ...(st.italic ? { italic: true } : {}),
      ...(st.strike ? { strike: true } : {}),
      ...(st.sub ? { sub: true } : {}),
      ...(st.sup ? { sup: true } : {}),
      ...(st.code ? { code: true } : {}),
      ...(st.styleName ? { styleName: st.styleName } : {}),
      ...(link ? { linkHref: link.href, linkExternal: link.external } : {}),
    });
  };

  const extractFrame = (
    frame: Element,
    out: ParsedInlineSegment[],
    st: ResolvedInlineStyle,
  ): void => {
    // Check for embedded MathML inside `<draw:object>`.
    for (const obj of childElements(frame, 'object')) {
      const mathEl = firstChild(obj, 'math');
      if (mathEl) {
        const text = extractMathText(mathEl);
        if (text) {
          counters.equationsAsText++;
          pushTextSegment(out, text, st);
        }
        return;
      }
    }

    const imgEls = childElements(frame, 'image');
    if (imgEls.length === 0) {
      // Nested text-box inside draw:frame -> pull its paragraphs' text cleanly.
      const textBox = firstChild(frame, 'text-box');
      if (textBox) {
        const tbText = (textBox.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (tbText) pushTextSegment(out, tbText, st);
      } else {
        counters.droppedUnsupportedDrawings++;
      }
      return;
    }

    // Prefer raster PNG/JPEG fallback over SVG when a `<draw:frame>` pairs both.
    let chosenHref = '';
    for (const imgEl of imgEls) {
      const href = attrVal(imgEl, 'href') ?? '';
      if (!href) continue;
      if (!chosenHref || (/\.svg$/i.test(chosenHref) && /\.(?:png|jpe?g)$/i.test(href))) {
        chosenHref = href;
      }
    }
    if (!chosenHref) return;
    if (/^(?:https?:|ftp:)/i.test(chosenHref)) {
      counters.droppedRemoteImages++;
      return;
    }
    if (/\.(?:wmf|emf|svm)$/i.test(chosenHref)) {
      counters.droppedUnsupportedDrawings++;
      return;
    }

    const mediaEntry = normalizeOdtMediaPath(chosenHref);
    const isSvg = /\.svg$/i.test(mediaEntry);
    const titleEl = firstChild(frame, 'title');
    const descEl = firstChild(frame, 'desc');
    const title = titleEl ? sanitize((titleEl.textContent ?? '').trim()) : undefined;
    const alt = descEl ? sanitize((descEl.textContent ?? '').trim()) : undefined;
    const reg = registerImageNeed(mediaEntry, isSvg, alt, title);

    out.push({
      kind: 'image',
      mediaEntry,
      isSvg,
      ...(reg.alt ? { alt: reg.alt } : {}),
    });
  };

  // Forward declaration for parsing blocks inside `<text:note-body>`.
  const parseBlockElements = (elements: readonly Element[], inNote: boolean): ParsedBlock[] => {
    const blocks: ParsedBlock[] = [];
    for (let i = 0; i < elements.length; i++) {
      const el = elements[i]!;
      const ln = localNameOf(el);

      if (ln === 'tracked-changes') {
        for (const ch of childElements(el, 'changed-region')) {
          if (firstChild(ch, 'deletion')) counters.skippedDeletions++;
        }
        continue;
      }

      if (ln === 'table-of-content') {
        // Skip generated Table of Contents (both editor-exported and foreign ODT).
        continue;
      }

      if (ln === 'section') {
        blocks.push(...parseBlockElements(childElements(el), inNote));
        continue;
      }

      if (ln === 'list') {
        blocks.push(...parseList(el, 0, inNote));
        continue;
      }

      if (ln === 'table') {
        const tbl = parseTable(el, inNote);
        if (tbl) blocks.push(tbl);
        continue;
      }

      if (ln === 'p' || ln === 'h') {
        const parsed = parseParagraphOrHeading(el, ln === 'h', inNote);
        if (parsed) {
          // Check if the immediately following paragraph is a caption (`MfbeCaption`) for a block image.
          if (parsed.type === 'image' && i + 1 < elements.length) {
            const nextEl = elements[i + 1]!;
            if (localNameOf(nextEl) === 'p' && attrVal(nextEl, 'style-name') === 'MfbeCaption') {
              const capText = sanitize((nextEl.textContent ?? '').trim());
              if (capText && !parsed.title) {
                parsed.title = capText;
              }
              i++;
            }
          }
          blocks.push(parsed);
        }
      }
    }
    return blocks;
  };

  const collectInlineContent = (
    parent: Element,
    baseStyle: ResolvedInlineStyle,
    inlines: ParsedInlineSegment[],
    bookmarks: string[],
    inNote: boolean,
    activeLink?: { href: string; external: boolean },
  ): void => {
    for (let n = parent.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3) {
        const raw = n.nodeValue ?? '';
        if (raw.length > 0) {
          pushTextSegment(inlines, raw, baseStyle, activeLink);
        }
        continue;
      }
      if (n.nodeType !== 1) continue;
      const el = n as Element;
      const ln = localNameOf(el);

      if (ln === 'bookmark' || ln === 'bookmark-start') {
        const name = attrVal(el, 'name');
        if (name) bookmarks.push(name);
        continue;
      }
      if (
        ln === 'bookmark-end' ||
        ln === 'change' ||
        ln === 'change-start' ||
        ln === 'change-end'
      ) {
        continue;
      }
      if (ln === 'annotation') {
        counters.skippedComments++;
        continue;
      }
      if (ln === 's') {
        const c = parseInt(attrVal(el, 'c') ?? '1', 10);
        const count = Number.isFinite(c) && c > 0 ? Math.min(c, 64) : 1;
        pushTextSegment(inlines, ' '.repeat(count), baseStyle, activeLink);
        continue;
      }
      if (ln === 'tab') {
        pushTextSegment(inlines, ' ', baseStyle, activeLink);
        continue;
      }
      if (ln === 'line-break') {
        pushTextSegment(inlines, '\n', baseStyle, activeLink);
        continue;
      }
      if (ln === 'span') {
        const nextStyle = resolveTextStyle(baseStyle, attrVal(el, 'style-name'));
        collectInlineContent(el, nextStyle, inlines, bookmarks, inNote, activeLink);
        continue;
      }
      if (ln === 'a') {
        const rawHref = attrVal(el, 'href') ?? '';
        let link = activeLink;
        if (rawHref.startsWith('#')) {
          link = { href: rawHref, external: false };
        } else if (/^(?:https?:|mailto:|ftp:)/i.test(rawHref)) {
          link = { href: rawHref, external: true };
        }
        collectInlineContent(el, baseStyle, inlines, bookmarks, inNote, link);
        continue;
      }
      if (ln === 'note' && !inNote) {
        const noteClass = attrVal(el, 'note-class') === 'endnote' ? 'endnote' : 'footnote';
        const noteId = ++noteCounter;
        const noteKey = `${noteClass === 'endnote' ? 'en' : 'fn'}_${noteId}`;
        const citEl = firstChild(el, 'note-citation');
        const bodyEl = firstChild(el, 'note-body');
        const hint = lookup?.findNoteHintById(noteId);
        const label = hint?.label ?? sanitize((citEl?.textContent ?? String(noteId)).trim());
        const noteBlocks = bodyEl ? parseBlockElements(childElements(bodyEl), true) : [];
        notes.push({
          key: noteKey,
          docxNoteId: noteId,
          source: noteClass,
          label,
          blocks: noteBlocks,
          ...(hint ? { hint } : {}),
        });
        inlines.push({ kind: 'noteRef', noteKey });
        continue;
      }
      if (ln === 'frame') {
        extractFrame(el, inlines, baseStyle);
        continue;
      }
      // Recurse into any other inline wrapper (`text:ruby-base`, `text:sequence`, etc.).
      collectInlineContent(el, baseStyle, inlines, bookmarks, inNote, activeLink);
    }
  };

  const parseParagraphOrHeading = (
    el: Element,
    isHeadingTag: boolean,
    inNote: boolean,
  ): ParsedBlock | null => {
    const styleName = attrVal(el, 'style-name') ?? '';
    const chain = resolveStyleChain(styles, 'paragraph', styleName);
    const bookmarks: string[] = [];
    const inlines: ParsedInlineSegment[] = [];

    const baseStyle: ResolvedInlineStyle = {
      bold: false,
      italic: false,
      strike: false,
      sub: false,
      sup: false,
      code: false,
    };
    collectInlineContent(el, baseStyle, inlines, bookmarks, inNote);

    if (!inNote && lookup?.shouldSkipParagraph(bookmarks)) {
      return null;
    }

    // Check for unreferenced notes heading in round-trip mode.
    if (!inNote && lookup?.isUnreferencedNotesHeading(bookmarks)) {
      inUnreferencedNotesSection = true;
      return {
        type: 'heading',
        level: 1,
        bookmarks,
        inlines,
        isUnreferencedNotesStart: true,
      };
    }

    const plain = plainTextOfInlines(inlines);
    const bodyHint = !inNote ? lookup?.findBodyHint(bookmarks) : undefined;
    if (bodyHint && !bodyHint.isNotes) {
      inUnreferencedNotesSection = false;
    }
    const sectionHint = !inNote ? lookup?.findSectionHint(bookmarks) : undefined;
    const blockHint = !inNote ? lookup?.findBlockHint(bookmarks, plain) : undefined;
    const inlineSpans =
      blockHint && !inNote ? lookup?.findInlineSpans(blockHint.bookmark, plain) : undefined;
    const unrefNoteHint =
      !inNote && inUnreferencedNotesSection
        ? lookup?.findUnreferencedNoteHint(bookmarks)
        : undefined;

    if (!lookup) {
      for (const st of chain) {
        if (st.hasCustomStyling) {
          counters.droppedStyling++;
          break;
        }
      }
    }

    // Determine explicit heading level ONLY from `<text:h text:outline-level>` or explicit Heading style.
    let headingLevel = 0;
    if (isHeadingTag) {
      const lvlStr = attrVal(el, 'outline-level');
      const parsedLvl = lvlStr && /^\d+$/.test(lvlStr) ? parseInt(lvlStr, 10) : 1;
      headingLevel = Math.max(1, Math.min(6, parsedLvl));
    }
    const foreignStyle = classifyForeignParagraphStyle(chain);
    if (headingLevel === 0 && foreignStyle.headingLevel > 0) {
      headingLevel = foreignStyle.headingLevel;
    }

    if (!inNote && !lookup && foreignStyle.isTitle && !titleFallback && plain.trim()) {
      titleFallback = plain.trim();
    }

    // Standalone single image paragraph -> block `image`.
    if (inlines.length === 1 && inlines[0]!.kind === 'image' && headingLevel === 0) {
      const imgSeg = inlines[0]!;
      const media = imgSeg.mediaEntry!;
      const need = neededImages.get(media);
      return {
        type: 'image',
        bookmarks,
        styleId: styleName || undefined,
        mediaEntry: media,
        isSvg: Boolean(imgSeg.isSvg),
        ...(need?.alt ? { alt: need.alt } : imgSeg.alt ? { alt: imgSeg.alt } : {}),
        ...(need?.title ? { title: need.title } : {}),
        ...(need?.id ? { imageId: need.id } : {}),
        ...(bodyHint ? { bodyHint } : {}),
        ...(sectionHint ? { sectionHint } : {}),
        ...(unrefNoteHint ? { unreferencedNoteHint: unrefNoteHint } : {}),
      };
    }

    if (inlines.length === 0) {
      if (blockHint?.kind === 'empty-line' || bookmarks.length > 0) {
        return {
          type: 'empty-line',
          bookmarks,
          styleId: styleName || undefined,
          ...(bodyHint ? { bodyHint } : {}),
          ...(sectionHint ? { sectionHint } : {}),
          ...(blockHint ? { blockHint } : {}),
          ...(unrefNoteHint ? { unreferencedNoteHint: unrefNoteHint } : {}),
        };
      }
      return null;
    }

    if (headingLevel > 0 && !inNote) {
      return {
        type: 'heading',
        level: headingLevel,
        bookmarks,
        styleId: styleName || undefined,
        inlines,
        ...(bodyHint ? { bodyHint } : {}),
        ...(sectionHint ? { sectionHint } : {}),
        ...(unrefNoteHint ? { unreferencedNoteHint: unrefNoteHint } : {}),
      };
    }

    let fb2CssStyle = lookup?.lookupCssFb2Style(styleName);
    if (!fb2CssStyle && lookup) {
      for (const s of chain) {
        const mapped = lookup.lookupCssFb2Style(s.name);
        if (mapped) {
          fb2CssStyle = mapped;
          break;
        }
      }
    }
    const effectiveBlockHint =
      blockHint ??
      (fb2CssStyle
        ? {
            bookmark: bookmarks[0] ?? '',
            fingerprint: '',
            kind: 'p' as DocxBlockKind,
            style: fb2CssStyle,
          }
        : undefined);

    return {
      type: 'paragraph',
      bookmarks,
      styleId: styleName || undefined,
      ...(foreignStyle.semanticKind ? { semanticKind: foreignStyle.semanticKind } : {}),
      inlines,
      ...(bodyHint ? { bodyHint } : {}),
      ...(sectionHint ? { sectionHint } : {}),
      ...(effectiveBlockHint ? { blockHint: effectiveBlockHint } : {}),
      ...(inlineSpans ? { inlineSpans } : {}),
      ...(unrefNoteHint ? { unreferencedNoteHint: unrefNoteHint } : {}),
    };
  };

  const parseList = (listEl: Element, depth: number, inNote: boolean): ParsedBlock[] => {
    const out: ParsedBlock[] = [];
    const indent = '  '.repeat(Math.min(depth, 4));
    for (const item of childElements(listEl, 'list-item')) {
      let prefixed = false;
      for (const ch of childElements(item)) {
        const ln = localNameOf(ch);
        if (ln === 'p' || ln === 'h') {
          const blk = parseParagraphOrHeading(ch, false, inNote);
          if (blk && blk.inlines && blk.inlines.length > 0) {
            if (!prefixed) {
              blk.inlines.unshift({ kind: 'text', text: `${indent}\u2022 ` });
              prefixed = true;
            }
            out.push(blk);
          }
        } else if (ln === 'list') {
          out.push(...parseList(ch, depth + 1, inNote));
        }
      }
    }
    return out;
  };

  const flattenTableText = (tblEl: Element): string => {
    const parts: string[] = [];
    for (const tr of tblEl.getElementsByTagName('*')) {
      if (localNameOf(tr) === 'table-cell') {
        const txt = sanitize((tr.textContent ?? '').replace(/\s+/g, ' ').trim());
        if (txt) parts.push(txt);
      }
    }
    return parts.join(' | ');
  };

  const parseTable = (tblEl: Element, inNote: boolean): ParsedBlock | null => {
    const rows: ParsedTableRow[] = [];
    const tableBookmarks: string[] = [];
    const textSamples: string[] = [];

    const parseRow = (rowEl: Element, isHeaderRow: boolean): void => {
      const cells: ParsedTableCell[] = [];
      for (const child of childElements(rowEl)) {
        const cln = localNameOf(child);
        if (cln === 'covered-table-cell') continue;
        if (cln !== 'table-cell') continue;

        const cs = Math.max(1, parseInt(attrVal(child, 'number-columns-spanned') ?? '1', 10) || 1);
        const rs = Math.max(1, parseInt(attrVal(child, 'number-rows-spanned') ?? '1', 10) || 1);
        const cellStyleName = attrVal(child, 'style-name');
        const cellChain = resolveStyleChain(styles, 'table-cell', cellStyleName);
        let valign: 'top' | 'middle' | 'bottom' | undefined;
        for (const s of cellChain) {
          if (s.valign) valign = s.valign;
        }

        const cellInlines: ParsedInlineSegment[] = [];
        let align: 'left' | 'center' | 'right' | undefined;
        let isCellHeader = isHeaderRow;

        for (const contentChild of childElements(child)) {
          const mln = localNameOf(contentChild);
          if (mln === 'p' || mln === 'h') {
            const pStyle = attrVal(contentChild, 'style-name') ?? '';
            if (pStyle === 'MfbeTableHeader') isCellHeader = true;
            const pChain = resolveStyleChain(styles, 'paragraph', pStyle);
            for (const s of pChain) {
              if (s.align) align = s.align;
            }
            if (cellInlines.length > 0) {
              cellInlines.push({ kind: 'text', text: ' ' });
            }
            collectInlineContent(
              contentChild,
              { bold: false, italic: false, strike: false, sub: false, sup: false, code: false },
              cellInlines,
              tableBookmarks,
              inNote,
            );
          } else if (mln === 'table') {
            counters.flattenedNestedTables++;
            const flat = flattenTableText(contentChild);
            if (flat) {
              if (cellInlines.length > 0) cellInlines.push({ kind: 'text', text: ' ' });
              cellInlines.push({ kind: 'text', text: flat });
            }
          }
        }

        textSamples.push(plainTextOfInlines(cellInlines));
        cells.push({
          header: isCellHeader,
          colspan: cs,
          rowspan: rs,
          ...(align ? { align } : {}),
          ...(valign ? { valign } : {}),
          inlines: cellInlines,
        });
      }
      if (cells.length > 0) {
        rows.push({ cells });
      }
    };

    for (const child of childElements(tblEl)) {
      const ln = localNameOf(child);
      if (ln === 'table-header-rows') {
        for (const r of childElements(child, 'table-row')) parseRow(r, true);
      } else if (ln === 'table-row') {
        parseRow(child, false);
      } else if (ln === 'table-row-group') {
        for (const r of childElements(child, 'table-row')) parseRow(r, false);
      }
    }

    if (rows.length === 0) return null;
    if (!inNote && lookup?.shouldSkipParagraph(tableBookmarks)) return null;

    const blockHint = !inNote
      ? lookup?.findBlockHint(tableBookmarks, textSamples.join(' | '))
      : undefined;
    const bodyHint = !inNote ? lookup?.findBodyHint(tableBookmarks) : undefined;
    const sectionHint = !inNote ? lookup?.findSectionHint(tableBookmarks) : undefined;
    const unrefNoteHint =
      !inNote && inUnreferencedNotesSection
        ? lookup?.findUnreferencedNoteHint(tableBookmarks)
        : undefined;

    return {
      type: 'table',
      bookmarks: tableBookmarks,
      rows,
      ...(blockHint?.tableAttrs ? { tableAttrs: blockHint.tableAttrs } : {}),
      ...(bodyHint ? { bodyHint } : {}),
      ...(sectionHint ? { sectionHint } : {}),
      ...(blockHint ? { blockHint } : {}),
      ...(unrefNoteHint ? { unreferencedNoteHint: unrefNoteHint } : {}),
    };
  };

  const bodyEl = firstChild(contentDoc.documentElement, 'body');
  const textEl = bodyEl ? firstChild(bodyEl, 'text') : null;
  if (!textEl) {
    throw new DocxEmptyError();
  }

  const blocks = parseBlockElements(childElements(textEl), false);

  // Extract unreferenced notes tail when round-tripping an editor-exported ODT.
  const unrefStartIdx = blocks.findIndex((b) => b.isUnreferencedNotesStart);
  let mainBlocks = blocks;
  if (unrefStartIdx >= 0) {
    mainBlocks = blocks.slice(0, unrefStartIdx);
    const tail = blocks.slice(unrefStartIdx + 1);
    let currentUnref: ParsedDocxNote | null = null;
    for (const blk of tail) {
      if (blk.unreferencedNoteHint) {
        currentUnref = {
          key: `un_${notes.length + 1}`,
          source: 'unreferenced',
          label: blk.unreferencedNoteHint.label ?? '',
          blocks: [],
          hint: blk.unreferencedNoteHint,
        };
        notes.push(currentUnref);
        // Skip duplicated label subtitle paragraph matching hint.label.
        const plain = blk.inlines ? plainTextOfInlines(blk.inlines).trim() : '';
        if (blk.unreferencedNoteHint.label && plain === blk.unreferencedNoteHint.label) {
          continue;
        }
      }
      if (currentUnref) {
        currentUnref.blocks.push(blk);
      }
    }
  }

  const hasContent =
    mainBlocks.some((b) => b.type !== 'empty-line') || notes.length > 0 || neededImages.size > 0;
  if (!hasContent) {
    throw new DocxEmptyError();
  }

  if (counters.skippedDeletions > 0) {
    summary.push({
      kind: 'skippedDeletions',
      detail: String(counters.skippedDeletions),
      count: counters.skippedDeletions,
    });
  }
  if (counters.skippedComments > 0) {
    summary.push({
      kind: 'skippedComments',
      detail: String(counters.skippedComments),
      count: counters.skippedComments,
    });
  }
  if (counters.equationsAsText > 0) {
    summary.push({
      kind: 'equationsAsText',
      detail: String(counters.equationsAsText),
      count: counters.equationsAsText,
    });
  }
  if (counters.droppedStyling > 0) {
    summary.push({
      kind: 'droppedStyling',
      detail: String(counters.droppedStyling),
      count: counters.droppedStyling,
    });
  }
  if (counters.droppedUnsupportedDrawings > 0) {
    summary.push({
      kind: 'droppedUnsupportedDrawings',
      detail: String(counters.droppedUnsupportedDrawings),
      count: counters.droppedUnsupportedDrawings,
    });
  }
  if (counters.droppedRemoteImages > 0) {
    summary.push({
      kind: 'droppedRemoteImages',
      detail: String(counters.droppedRemoteImages),
      count: counters.droppedRemoteImages,
    });
  }
  if (counters.flattenedNestedTables > 0) {
    summary.push({
      kind: 'flattenedNestedTables',
      detail: String(counters.flattenedNestedTables),
      count: counters.flattenedNestedTables,
    });
  }
  if (counters.strippedControlChars > 0) {
    summary.push({
      kind: 'strippedControlChars',
      detail: String(counters.strippedControlChars),
      count: counters.strippedControlChars,
    });
  }

  // Ensure cover picture in round-trip mode is included in `neededImages` so coverpage binary restores!
  let coverMediaEntry: string | undefined;
  let coverAlt: string | undefined;
  if (lookup?.payload.pictures) {
    for (const [mediaPath, hint] of Object.entries(lookup.payload.pictures)) {
      if (!neededImages.has(mediaPath)) {
        neededImages.set(mediaPath, {
          mediaEntry: mediaPath,
          isSvg: false,
          suggestedBinaryId: hint.binaryId,
          ...(hint.alt ? { alt: hint.alt } : {}),
          ...(hint.title ? { title: hint.title } : {}),
          ...(hint.id ? { id: hint.id } : {}),
        });
      }
      if (!coverMediaEntry && lookup.payload.descriptionXml.includes(`#${hint.binaryId}"`)) {
        coverMediaEntry = mediaPath;
        coverAlt = hint.alt;
      }
    }
  }

  return {
    core,
    titleFallback,
    blocks: mainBlocks,
    notes,
    neededImages,
    ...(coverMediaEntry ? { coverMediaEntry, coverAlt } : {}),
    roundtrip: input.roundtrip,
    summary,
  };
}
