/**
 * Feature 024 (T011 & T027; contracts/document-formats.md §1–§2): pure ISO/IEC 26300 (ODF 1.2)
 * OpenDocument Text (`.odt`) package builder. Converts an FB2 `Document` + staged media table +
 * `DocxSettings` into `META-INF/manifest.xml`, `meta.xml` (Dublin Core + `<meta:user-defined>`
 * `MFBE` reversible round-trip properties), `styles.xml` (`FrontMatter` + `Standard` master pages
 * with centered footer page numbers, 9 page sizes & margins in `mm`, named fonts, notes config,
 * translated FB2 CSS), and `content.xml` (cover with exact-match dedup, title page, annotation,
 * pre-populated clickable `<text:table-of-content>`, headings 1–6, tables with spans, native
 * `<text:note>` footnotes/endnotes + closing unreferenced Notes, colophon).
 * Zero DOM dependencies so it executes identically on the main thread and inside Batch Web Workers.
 */
import type {
  AnnotationNode,
  BlockNode,
  BodyNode,
  CiteNode,
  DateNode,
  EpigraphNode,
  ImageNode,
  InlineNode,
  Mark,
  ParagraphNode,
  Person,
  PoemNode,
  SectionNode,
  Sequence,
  TableNode,
  TitleNode,
} from '@/model/document';
import { pdfPageSize } from '@/features/pdf/pageSizes';

import {
  docxMarginMm,
  resolveDocxFontFamily,
  resolveDocxSettings,
  type DocxSettings,
} from '../docxSettingsSchema';
import { serializeFb2DescriptionXml } from '../shared/docxDescriptionXml';
import {
  blockFingerprint,
  compressPayloadBase64,
  DOCX_ROUNDTRIP_VERSION,
  escapeXmlAttr,
  escapeXmlText,
  INVALID_XML_CHARS,
  type DocxBlockHint,
  type DocxBlockKind,
  type DocxBodyHint,
  type DocxFrontMatterMarkers,
  type DocxInlineHintGroup,
  type DocxInlineSpanHint,
  type DocxNoteHint,
  type DocxPictureMetaHint,
  type DocxRoundtripPayload,
  type DocxSectionHint,
  type DocxSkippedLeadingCover,
  type DocxSummaryItem,
  type DocxTableAttrsHint,
} from '../shared/docxRoundtripTypes';
import { MM_PER_INCH } from '../shared/docxUnits';
import { docxAddedWords } from '../shared/docxWords';
import { buildOdtRoundtripMetaXml, computeOdtContentDigests } from '../shared/odtRoundtripDigest';
import { mapFb2CssToWordStyles, type DocxStyleProperties } from './docxCssMapper';
import type {
  DocxBuildOptions,
  DocxBuildResult,
  DocxExportCounts,
  DocxXmlPart,
} from './docxDocumentBuilder';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyNode = any;

const NS_OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const NS_STYLE = 'urn:oasis:names:tc:opendocument:xmlns:style:1.0';
const NS_TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
const NS_TABLE = 'urn:oasis:names:tc:opendocument:xmlns:table:1.0';
const NS_DRAW = 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0';
const NS_FO = 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0';
const NS_XLINK = 'http://www.w3.org/1999/xlink';
const NS_DC = 'http://purl.org/dc/elements/1.1/';
const NS_META = 'urn:oasis:names:tc:opendocument:xmlns:meta:1.0';
const NS_SVG = 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0';
const NS_MANIFEST = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0';
const ODT_MIME = 'application/vnd.oasis.opendocument.text';

function forEachNode(node: AnyNode, visit: (n: AnyNode) => void): void {
  visit(node);
  if (Array.isArray(node.content)) {
    for (const child of node.content) forEachNode(child, visit);
  }
}

function personDisplayName(p: Person): string {
  const parts = [p.firstName, p.middleName, p.lastName]
    .map((s) => (s ?? '').trim())
    .filter((s) => s.length > 0);
  return parts.join(' ') || (p.nickname ?? '').trim();
}

function flattenSequences(sequences: readonly Sequence[]): Sequence[] {
  return sequences.flatMap((seq) => [seq, ...flattenSequences(seq.children ?? [])]);
}

function inlinePlainText(nodes: readonly InlineNode[] | undefined): string {
  if (!nodes) return '';
  return nodes
    .map((n) =>
      n.type === 'text' ? n.text : n.type === 'raw-xml' ? n.attrs.xml.replace(/<[^>]*>/g, '') : '',
    )
    .join('');
}

function titlePlainText(title: TitleNode | undefined): string {
  if (!title) return '';
  return title.content
    .filter((line): line is ParagraphNode => line.type === 'p')
    .map((line) => inlinePlainText(line.content))
    .filter((line) => line.trim().length > 0)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function plainTextOfNodes(nodes: readonly AnyNode[]): string {
  const parts: string[] = [];
  const visit = (node: AnyNode): void => {
    if (node.type === 'text') parts.push(node.text);
    else if (node.type === 'raw-xml') {
      parts.push(String(node.attrs?.xml ?? '').replace(/<[^>]*>/g, ''));
    } else if (Array.isArray(node.content)) {
      for (const child of node.content) visit(child);
      parts.push(' ');
    }
  };
  for (const node of nodes) visit(node);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function sanitizeText(raw: string, controlCounter: { count: number }): string {
  if (INVALID_XML_CHARS.test(raw)) {
    INVALID_XML_CHARS.lastIndex = 0;
    const cleaned = raw.replace(INVALID_XML_CHARS, '');
    controlCounter.count += raw.length - cleaned.length;
    return cleaned;
  }
  return raw;
}

/**
 * Encodes plain text into ODF inline XML while preserving consecutive spaces (`<text:s/>`),
 * tabs (`<text:tab/>`), and line breaks (`<text:line-break/>`) per ODF 1.2 §6.1.2.
 */
function encodeOdtText(text: string): string {
  if (!text) return '';
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\t') {
      out += '<text:tab/>';
      i++;
    } else if (ch === '\n') {
      out += '<text:line-break/>';
      i++;
    } else if (ch === ' ') {
      let run = 1;
      while (i + run < text.length && text[i + run] === ' ') run++;
      if (run === 1 && i > 0 && i + 1 < text.length) {
        out += ' ';
      } else if (run === 1) {
        out += '<text:s/>';
      } else {
        out += ` <text:s text:c="${run - 1}"/>`;
      }
      i += run;
    } else {
      let j = i + 1;
      while (j < text.length) {
        const c = text[j]!;
        if (c === ' ' || c === '\t' || c === '\n') break;
        j++;
      }
      out += escapeXmlText(text.slice(i, j));
      i = j;
    }
  }
  return out;
}

function fmtMm(mm: number): string {
  return `${mm.toFixed(2)}mm`;
}

function twipsToMm(twips: number): number {
  return (twips / 1440) * MM_PER_INCH;
}

function fitImageToBoxMm(
  widthPx: number,
  heightPx: number,
  maxWidthMm: number,
  maxHeightMm: number,
): { widthMm: number; heightMm: number } {
  const safeW = widthPx > 0 ? widthPx : 400;
  const safeH = heightPx > 0 ? heightPx : 300;
  const naturalW = (safeW / 96) * MM_PER_INCH;
  const naturalH = (safeH / 96) * MM_PER_INCH;
  const scale = Math.min(1, maxWidthMm / naturalW, maxHeightMm / naturalH);
  return {
    widthMm: Math.max(2, naturalW * scale),
    heightMm: Math.max(2, naturalH * scale),
  };
}

class OdtBookmarkAllocator {
  private readonly usedNames = new Set<string>();

  allocateName(preferred: string): string {
    let base = preferred.replace(/[^A-Za-z0-9_]/g, '_');
    if (!base || !/^[A-Za-z_]/.test(base)) base = `bm_${base}`;
    base = base.slice(0, 34);
    let candidate = base;
    for (let n = 2; this.usedNames.has(candidate.toLowerCase()); n++) {
      candidate = `${base.slice(0, 34 - String(n).length - 1)}_${n}`;
    }
    this.usedNames.add(candidate.toLowerCase());
    return candidate;
  }
}

interface LeafNoteEntry {
  bodyName: string;
  groupPath: string[];
  sectionId: string;
  section: SectionNode;
  label: string;
}

function collectLeafNotes(body: BodyNode, bodyName: string, out: LeafNoteEntry[]): void {
  const walkSec = (sec: SectionNode, groupPath: string[]): void => {
    const childSections = sec.content.filter((c): c is SectionNode => c.type === 'section');
    const titleNode = sec.content.find((c): c is TitleNode => c.type === 'title');
    const titleText = titlePlainText(titleNode);
    const hasOwnId = Boolean(sec.attrs.id);
    if (childSections.length > 0 && !hasOwnId) {
      const nextGroup = titleText ? [...groupPath, titleText] : groupPath;
      for (const child of childSections) walkSec(child, nextGroup);
      return;
    }
    if (hasOwnId) {
      out.push({
        bodyName,
        groupPath,
        sectionId: sec.attrs.id!,
        section: sec,
        label: titleText,
      });
    }
    for (const child of childSections) {
      const nextGroup = titleText ? [...groupPath, titleText] : groupPath;
      walkSec(child, nextGroup);
    }
  };
  for (const child of body.content) {
    if (child.type === 'section') walkSec(child, []);
  }
}

function odfParagraphPropsAttrs(props: DocxStyleProperties | undefined): string {
  if (!props) return '';
  const attrs: string[] = [];
  if (props.align) {
    const val = props.align === 'both' ? 'justify' : props.align;
    attrs.push(`fo:text-align="${val}"`);
  }
  if (props.firstLineIndentTwips !== undefined) {
    attrs.push(`fo:text-indent="${fmtMm(twipsToMm(props.firstLineIndentTwips))}"`);
  }
  if (props.leftIndentTwips !== undefined) {
    attrs.push(`fo:margin-left="${fmtMm(twipsToMm(props.leftIndentTwips))}"`);
  }
  if (props.rightIndentTwips !== undefined) {
    attrs.push(`fo:margin-right="${fmtMm(twipsToMm(props.rightIndentTwips))}"`);
  }
  if (props.spaceBeforeTwips !== undefined) {
    attrs.push(`fo:margin-top="${fmtMm(twipsToMm(props.spaceBeforeTwips))}"`);
  }
  if (props.spaceAfterTwips !== undefined) {
    attrs.push(`fo:margin-bottom="${fmtMm(twipsToMm(props.spaceAfterTwips))}"`);
  }
  if (props.bgHex) {
    attrs.push(`fo:background-color="#${props.bgHex}"`);
  }
  return attrs.join(' ');
}

function odfTextPropsAttrs(props: DocxStyleProperties | undefined, includeBg = true): string {
  if (!props) return '';
  const attrs: string[] = [];
  if (props.fontFamily) {
    const f = escapeXmlAttr(props.fontFamily);
    attrs.push(`style:font-name="${f}" fo:font-family="${f}"`);
  }
  if (props.bold !== undefined) {
    attrs.push(`fo:font-weight="${props.bold ? 'bold' : 'normal'}"`);
  }
  if (props.italic !== undefined) {
    attrs.push(`fo:font-style="${props.italic ? 'italic' : 'normal'}"`);
  }
  if (props.underline !== undefined) {
    attrs.push(
      props.underline
        ? 'style:text-underline-style="solid" style:text-underline-width="auto"'
        : 'style:text-underline-style="none"',
    );
  }
  if (props.strike !== undefined) {
    attrs.push(`style:text-line-through-style="${props.strike ? 'solid' : 'none'}"`);
  }
  if (props.smallCaps) attrs.push('fo:font-variant="small-caps"');
  if (props.caps) attrs.push('fo:text-transform="uppercase"');
  if (props.colorHex) attrs.push(`fo:color="#${props.colorHex}"`);
  if (props.fontSizeHalfPt !== undefined) {
    attrs.push(`fo:font-size="${(props.fontSizeHalfPt / 2).toFixed(1)}pt"`);
  }
  if (includeBg && props.bgHex) {
    attrs.push(`fo:background-color="#${props.bgHex}"`);
  }
  return attrs.join(' ');
}

/**
 * Generates all ODF 1.2 XML parts for a complete, valid `.odt` package (including reversible
 * `<meta:user-defined>` round-trip metadata in `meta.xml`). Core prepends the mandatory
 * uncompressed untimed `mimetype` entry when writing the archive.
 */
export async function buildOdtPackage(options: DocxBuildOptions): Promise<DocxBuildResult> {
  const { document, pictures } = options;
  const settings: DocxSettings = resolveDocxSettings(options.settings);
  const fontFamily = resolveDocxFontFamily(settings);
  const pageSize = pdfPageSize(settings.defaultPageSize);
  const pageWidthMm = pageSize.widthIn * MM_PER_INCH;
  const pageHeightMm = pageSize.heightIn * MM_PER_INCH;
  const marginMm = docxMarginMm(settings.defaultPageSize, settings);
  const contentWidthMm = Math.max(40, pageWidthMm - marginMm * 2);
  const contentHeightMm = Math.max(40, pageHeightMm - marginMm * 2);
  const basePt = settings.textSizePt;

  const summary: DocxSummaryItem[] = [];
  const controlCounter = { count: 0 };
  const mappedCss = mapFb2CssToWordStyles(document.stylesheets, basePt, summary);

  const titleInfo = document.description.titleInfo;
  const docInfo = document.description.documentInfo;
  const publishInfo = document.description.publishInfo;

  const rawTitle = titleInfo.bookTitle.trim();
  const bookTitle = rawTitle || options.fallbackTitle;
  if (!rawTitle) {
    summary.push({ kind: 'repairedTitle', detail: options.fallbackTitle });
  }
  const words = docxAddedWords(titleInfo.lang);

  // Classify bodies into main, further, and notes bodies (identical to DOCX).
  const noteTargets = new Set<string>();
  for (const body of document.bodies) {
    forEachNode(body, (node) => {
      for (const mark of (node.marks ?? []) as Mark[]) {
        if (
          mark.type === 'link' &&
          mark.attrs.type === 'note' &&
          mark.attrs.href?.startsWith('#')
        ) {
          noteTargets.add(mark.attrs.href.slice(1));
        }
      }
    });
  }

  const bodyOfId = new Map<string, number>();
  document.bodies.forEach((body, idx) =>
    forEachNode(body, (node) => {
      const id = node.attrs?.id as string | undefined;
      if (id && !bodyOfId.has(id)) bodyOfId.set(id, idx);
    }),
  );

  const notesBodySet = new Set<number>();
  document.bodies.forEach((body, idx) => {
    const name = (body.attrs.name ?? '').trim().toLowerCase();
    if (name === 'notes' || name === 'comments') notesBodySet.add(idx);
  });
  for (const target of noteTargets) {
    const idx = bodyOfId.get(target);
    if (idx !== undefined && idx > 0) notesBodySet.add(idx);
  }

  const mainBodyIndex = document.bodies.findIndex((_, idx) => !notesBodySet.has(idx));
  const furtherBodyIndices: number[] = [];
  const notesBodyIndices: number[] = [];
  document.bodies.forEach((_, idx) => {
    if (notesBodySet.has(idx)) notesBodyIndices.push(idx);
    else if (idx !== mainBodyIndex) furtherBodyIndices.push(idx);
  });

  const allLeafNotes: LeafNoteEntry[] = [];
  const leafNoteById = new Map<string, LeafNoteEntry>();
  for (const idx of notesBodyIndices) {
    const body = document.bodies[idx]!;
    const bodyName = body.attrs.name || 'notes';
    const before = allLeafNotes.length;
    collectLeafNotes(body, bodyName, allLeafNotes);
    for (let i = before; i < allLeafNotes.length; i++) {
      const entry = allLeafNotes[i]!;
      if (!leafNoteById.has(entry.sectionId)) {
        leafNoteById.set(entry.sectionId, entry);
      }
    }
  }

  const bookmarks = new OdtBookmarkAllocator();
  const nodeIdToBookmark = new Map<string, string>();
  const fb2IdToBookmark = new Map<string, string>();
  const claimId = (node: AnyNode): void => {
    const own = node.attrs?.id as string | undefined;
    if (!own || !node.attrs?.nodeId) return;
    if (fb2IdToBookmark.has(own)) {
      summary.push({ kind: 'duplicateId', detail: own });
    }
    const bm = bookmarks.allocateName(`id_${own}`);
    nodeIdToBookmark.set(node.attrs.nodeId, bm);
    if (!fb2IdToBookmark.has(own)) {
      fb2IdToBookmark.set(own, bm);
    }
  };
  for (const body of document.bodies) forEachNode(body, claimId);
  if (titleInfo.annotation) forEachNode(titleInfo.annotation, claimId);
  if (docInfo.history) forEachNode(docInfo.history, claimId);

  let nextFrameId = 1;
  let nextNoteId = 1;
  let groupCounter = 1;
  const counts: DocxExportCounts = { sections: 0, pictures: 0, tables: 0, notes: 0 };

  const frontMatter: DocxFrontMatterMarkers = {};
  let skippedLeadingCover: DocxSkippedLeadingCover | undefined;
  const pictureHints: Record<string, DocxPictureMetaHint> = {};
  const bodyHints: DocxBodyHint[] = [];
  const sectionHints: DocxSectionHint[] = [];
  const blockHints: DocxBlockHint[] = [];
  const inlineHints: DocxInlineHintGroup[] = [];
  const noteHints: DocxNoteHint[] = [];
  const referencedNoteSectionIds = new Set<string>();
  const tocEntries: { title: string; bookmark: string; level: number }[] = [];

  const pictureMetaLookup = new Map<string, { alt?: string; title?: string; id?: string }>();
  for (const c of titleInfo.coverpage) {
    if (c.href.startsWith('#')) {
      pictureMetaLookup.set(c.href.slice(1), { alt: c.alt, title: c.title, id: c.id });
    }
  }
  for (const pic of pictures.values()) {
    if (pic.converted) {
      summary.push({ kind: 'convertedPicture', detail: `#${pic.binaryId}` });
    }
    const meta = pictureMetaLookup.get(pic.binaryId);
    pictureHints[pic.mediaName] = {
      binaryId: pic.binaryId,
      contentType: pic.contentType,
      ...(meta?.alt ? { alt: meta.alt } : {}),
      ...(meta?.title ? { title: meta.title } : {}),
      ...(meta?.id ? { id: meta.id } : {}),
    };
  }

  // Automatic styles registry for `content.xml`.
  const autoStyles: string[] = [];
  const textAutoStyleCache = new Map<string, string>();
  const paraAutoStyleCache = new Map<string, string>();
  const cellAutoStyleCache = new Map<string, string>();
  let autoTableSeq = 0;

  const ensureTextStyle = (opts: {
    bold: boolean;
    italic: boolean;
    strike: boolean;
    sub: boolean;
    sup: boolean;
    code: boolean;
    cssCharStyleId?: string;
  }): string | null => {
    if (
      !opts.bold &&
      !opts.italic &&
      !opts.strike &&
      !opts.sub &&
      !opts.sup &&
      !opts.code &&
      !opts.cssCharStyleId
    ) {
      return null;
    }
    const key = JSON.stringify(opts);
    const cached = textAutoStyleCache.get(key);
    if (cached) return cached;
    const name = `T${textAutoStyleCache.size + 1}`;
    const parent = opts.cssCharStyleId ?? (opts.code ? 'Code' : undefined);
    const attrs: string[] = [];
    if (opts.bold) attrs.push('fo:font-weight="bold"');
    if (opts.italic) attrs.push('fo:font-style="italic"');
    if (opts.strike) attrs.push('style:text-line-through-style="solid"');
    if (opts.sup) attrs.push('style:text-position="super 58%"');
    else if (opts.sub) attrs.push('style:text-position="sub 58%"');
    if (opts.code && parent !== 'Code') {
      attrs.push('style:font-name="Courier New" fo:font-family="Courier New"');
    }
    const parentAttr = parent ? ` style:parent-style-name="${escapeXmlAttr(parent)}"` : '';
    const propsEl = attrs.length > 0 ? `<style:text-properties ${attrs.join(' ')}/>` : '';
    autoStyles.push(
      `<style:style style:name="${name}" style:family="text"${parentAttr}>${propsEl}</style:style>`,
    );
    textAutoStyleCache.set(key, name);
    return name;
  };

  const ensureParaVariant = (
    parentStyle: string,
    opts: { align?: string; breakBeforePage?: boolean; masterPage?: string; pageNumber?: number },
  ): string => {
    const key = `${parentStyle}|${opts.align ?? ''}|${opts.breakBeforePage ? '1' : '0'}|${opts.masterPage ?? ''}|${opts.pageNumber ?? ''}`;
    const cached = paraAutoStyleCache.get(key);
    if (cached) return cached;
    const name = `P${paraAutoStyleCache.size + 1}`;
    const styleAttrs: string[] = [
      `style:name="${name}"`,
      `style:family="paragraph"`,
      `style:parent-style-name="${escapeXmlAttr(parentStyle)}"`,
    ];
    if (opts.masterPage) {
      styleAttrs.push(`style:master-page-name="${escapeXmlAttr(opts.masterPage)}"`);
    }
    const pProps: string[] = [];
    if (opts.align) pProps.push(`fo:text-align="${opts.align}"`);
    if (opts.breakBeforePage) pProps.push('fo:break-before="page"');
    if (opts.pageNumber !== undefined) pProps.push(`style:page-number="${opts.pageNumber}"`);
    const pPropsEl = pProps.length > 0 ? `<style:paragraph-properties ${pProps.join(' ')}/>` : '';
    autoStyles.push(`<style:style ${styleAttrs.join(' ')}>${pPropsEl}</style:style>`);
    paraAutoStyleCache.set(key, name);
    return name;
  };

  const ensureCellStyle = (isHeader: boolean, valign?: string): string => {
    const key = `${isHeader ? 'H' : 'B'}|${valign ?? ''}`;
    const cached = cellAutoStyleCache.get(key);
    if (cached) return cached;
    const name = `Cell${cellAutoStyleCache.size + 1}`;
    const props: string[] = ['fo:padding="1.5mm"', 'fo:border="0.5pt solid #bfbfbf"'];
    if (isHeader) props.push('fo:background-color="#f2f2f2"');
    if (valign === 'middle' || valign === 'top' || valign === 'bottom') {
      props.push(`style:vertical-align="${valign}"`);
    }
    autoStyles.push(
      `<style:style style:name="${name}" style:family="table-cell"><style:table-cell-properties ${props.join(' ')}/></style:style>`,
    );
    cellAutoStyleCache.set(key, name);
    return name;
  };

  const renderBookmarksXml = (names: readonly string[]): string =>
    names.map((n) => `<text:bookmark text:name="${escapeXmlAttr(n)}"/>`).join('');

  const wrapPara = (
    styleName: string,
    innerXml: string,
    bookmarkNames: readonly string[] = [],
  ): string =>
    `<text:p text:style-name="${escapeXmlAttr(styleName)}">${renderBookmarksXml(bookmarkNames)}${innerXml}</text:p>`;

  const wrapHeading = (
    level: number,
    innerXml: string,
    bookmarkNames: readonly string[] = [],
  ): string =>
    `<text:h text:style-name="Heading_20_${level}" text:outline-level="${level}">${renderBookmarksXml(bookmarkNames)}${innerXml}</text:h>`;

  const renderImageFrame = (
    href: string,
    alt: string | undefined,
    title: string | undefined,
    imgId: string | undefined,
    maxWmm: number,
    maxHmm: number,
    inline: boolean,
    inNote: boolean,
  ): string => {
    if (/^https?:\/\//i.test(href)) {
      summary.push({ kind: 'remotePicture', detail: href });
      return '';
    }
    if (!href.startsWith('#')) {
      summary.push({ kind: 'missingPicture', detail: href });
      return '';
    }
    const binaryId = href.slice(1);
    const pic = pictures.get(binaryId);
    if (!pic) {
      summary.push({ kind: 'missingPicture', detail: href });
      return '';
    }
    const existingHint = pictureHints[pic.mediaName];
    if (existingHint) {
      if (alt && !existingHint.alt) existingHint.alt = alt;
      if (title && !existingHint.title) existingHint.title = title;
      if (imgId && !existingHint.id) existingHint.id = imgId;
    }
    const { widthMm, heightMm } = fitImageToBoxMm(pic.width, pic.height, maxWmm, maxHmm);
    const frameId = nextFrameId++;
    if (!inNote) counts.pictures++;
    const cleanAlt = alt ? sanitizeText(alt, controlCounter) : '';
    const cleanTitle = title ? sanitizeText(title, controlCounter) : '';
    const titleEl = cleanTitle ? `<svg:title>${escapeXmlText(cleanTitle)}</svg:title>` : '';
    const descEl = cleanAlt ? `<svg:desc>${escapeXmlText(cleanAlt)}</svg:desc>` : '';
    return (
      `<draw:frame draw:style-name="${inline ? 'FrInline' : 'FrBlock'}" ` +
      `draw:name="Picture ${frameId}" text:anchor-type="as-char" ` +
      `svg:width="${fmtMm(widthMm)}" svg:height="${fmtMm(heightMm)}">` +
      `<draw:image xlink:href="${escapeXmlAttr(pic.mediaName)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>` +
      `${titleEl}${descEl}` +
      `</draw:frame>`
    );
  };

  // Forward callback box for inline native `<text:note>` rendering.
  const noteRenderer: { fn: (entry: LeafNoteEntry) => string } = {
    fn: () => '',
  };

  const renderInlineNodes = (
    nodes: readonly InlineNode[] | undefined,
    blockBookmark: string | undefined,
    inNote: boolean,
  ): string => {
    if (!nodes || nodes.length === 0) return '';
    const spans: DocxInlineSpanHint[] = [];
    let charOffset = 0;

    const out: string[] = [];
    for (const node of nodes) {
      if (node.type === 'inline-image') {
        const frame = renderImageFrame(
          node.attrs.href,
          node.attrs.alt,
          undefined,
          undefined,
          contentWidthMm * 0.5,
          38.1,
          true,
          inNote,
        );
        if (frame) out.push(frame);
        continue;
      }

      const rawText = node.type === 'text' ? node.text : node.attrs.xml.replace(/<[^>]*>/g, '');
      const cleanText = sanitizeText(rawText, controlCounter);
      const marks = node.marks ?? [];
      const startOff = charOffset;
      charOffset += cleanText.length;

      if (blockBookmark && cleanText.length > 0) {
        for (const m of marks) {
          if (m.type === 'style' && m.attrs.name) {
            spans.push({ start: startOff, end: charOffset, kind: 'style', value: m.attrs.name });
            if (m.attrs.lang) {
              spans.push({ start: startOff, end: charOffset, kind: 'lang', value: m.attrs.lang });
            }
          } else if (m.type !== 'link' && m.attrs?.lang) {
            spans.push({ start: startOff, end: charOffset, kind: 'lang', value: m.attrs.lang });
          }
        }
      }

      const linkMark = marks.find((m): m is Extract<Mark, { type: 'link' }> => m.type === 'link');
      if (
        !inNote &&
        linkMark &&
        linkMark.attrs.type === 'note' &&
        linkMark.attrs.href.startsWith('#')
      ) {
        const targetId = linkMark.attrs.href.slice(1);
        const noteEntry = leafNoteById.get(targetId);
        if (noteEntry) {
          out.push(noteRenderer.fn(noteEntry));
          continue;
        }
      }

      let bold = false;
      let italic = false;
      let strike = false;
      let sub = false;
      let sup = false;
      let code = false;
      let cssCharStyleId: string | undefined;

      for (const m of marks) {
        if (m.type === 'strong') bold = true;
        else if (m.type === 'emphasis') italic = true;
        else if (m.type === 'strikethrough') strike = true;
        else if (m.type === 'sub') sub = true;
        else if (m.type === 'sup') sup = true;
        else if (m.type === 'code') code = true;
        else if (m.type === 'style') {
          const mapped = mappedCss.characterStyleFor(m.attrs.name);
          if (mapped) cssCharStyleId = mapped;
        }
      }

      const textStyle = ensureTextStyle({ bold, italic, strike, sub, sup, code, cssCharStyleId });
      const encoded = encodeOdtText(cleanText);
      const styledInner = textStyle
        ? `<text:span text:style-name="${textStyle}">${encoded}</text:span>`
        : encoded;

      if (linkMark) {
        const href = linkMark.attrs.href ?? '';
        if (href.startsWith('#')) {
          const anchor = fb2IdToBookmark.get(href.slice(1));
          if (anchor) {
            out.push(
              `<text:a xlink:type="simple" xlink:href="#${escapeXmlAttr(anchor)}" text:style-name="Internet_20_link">${styledInner}</text:a>`,
            );
          } else {
            summary.push({ kind: 'brokenInternalLink', detail: href });
            out.push(styledInner);
          }
        } else if (/^(?:https?:|mailto:|ftp:)/i.test(href)) {
          out.push(
            `<text:a xlink:type="simple" xlink:href="${escapeXmlAttr(href)}" text:style-name="Internet_20_link">${styledInner}</text:a>`,
          );
        } else {
          out.push(styledInner);
        }
      } else {
        out.push(styledInner);
      }
    }

    if (blockBookmark && spans.length > 0) {
      inlineHints.push({ blockBookmark, spans });
    }
    return out.join('');
  };

  const renderParagraphBlock = (
    p: ParagraphNode | { type: string; attrs?: Record<string, unknown>; content: InlineNode[] },
    kind: DocxBlockKind,
    defaultStyleId: string,
    inNote: boolean,
    groupId?: string,
    extraBookmarks: string[] = [],
    recordHint = true,
  ): string => {
    const attrs = (p.attrs ?? {}) as {
      nodeId?: string;
      id?: string;
      lang?: string;
      style?: string;
    };
    const fb2Style = attrs.style;
    const styleId = (fb2Style && mappedCss.paragraphStyleFor(fb2Style)) || defaultStyleId;
    const bm =
      (attrs.nodeId && nodeIdToBookmark.get(attrs.nodeId)) ||
      (recordHint ? bookmarks.allocateName(`blk_${blockHints.length + 1}`) : undefined);
    const allBookmarks = [...extraBookmarks, ...(bm ? [bm] : [])];
    const runs = renderInlineNodes(p.content, recordHint ? bm : undefined, inNote);

    if (recordHint && bm && !inNote) {
      blockHints.push({
        bookmark: bm,
        fingerprint: blockFingerprint(inlinePlainText(p.content)),
        kind,
        ...(attrs.id ? { id: attrs.id } : {}),
        ...(attrs.lang ? { lang: attrs.lang } : {}),
        ...(fb2Style ? { style: fb2Style } : {}),
        ...(groupId ? { groupId } : {}),
      });
    }
    return wrapPara(styleId, runs, allBookmarks);
  };

  const renderTableBlock = (
    table: TableNode,
    inNote: boolean,
    extraBookmarks: string[] = [],
    recordHint = true,
  ): string => {
    if (!inNote) counts.tables++;
    const tableBm =
      (table.attrs.nodeId && nodeIdToBookmark.get(table.attrs.nodeId)) ||
      (recordHint ? bookmarks.allocateName(`tbl_${blockHints.length + 1}`) : undefined);

    let maxCols = 0;
    const spanOccupancy: number[] = [];
    for (const row of table.content) {
      let col = 0;
      for (const cell of row.content) {
        while ((spanOccupancy[col] ?? 0) > 0) col++;
        const cs = Math.max(1, cell.attrs.colspan ?? 1);
        const rs = Math.max(1, cell.attrs.rowspan ?? 1);
        for (let k = 0; k < cs; k++) {
          spanOccupancy[col + k] = Math.max(spanOccupancy[col + k] ?? 0, rs);
        }
        col += cs;
      }
      while (col < spanOccupancy.length && (spanOccupancy[col] ?? 0) > 0) col++;
      if (col > maxCols) maxCols = col;
      for (let c = 0; c < spanOccupancy.length; c++) {
        if (spanOccupancy[c]! > 0) spanOccupancy[c] = spanOccupancy[c]! - 1;
      }
    }
    maxCols = Math.max(1, maxCols);

    const tblIdx = ++autoTableSeq;
    const tblStyleName = `Tbl_${tblIdx}`;
    const colStyleName = `TblCol_${tblIdx}`;
    const colWidthMm = contentWidthMm / maxCols;
    autoStyles.push(
      `<style:style style:name="${tblStyleName}" style:family="table">` +
        `<style:table-properties style:width="${fmtMm(contentWidthMm)}" table:align="margins" fo:margin-top="2mm" fo:margin-bottom="2mm"/>` +
        `</style:style>`,
    );
    autoStyles.push(
      `<style:style style:name="${colStyleName}" style:family="table-column">` +
        `<style:table-column-properties style:column-width="${fmtMm(colWidthMm)}"/>` +
        `</style:style>`,
    );

    const tableAttrsHint: DocxTableAttrsHint = {
      ...(table.attrs.id ? { id: table.attrs.id } : {}),
      ...(table.attrs.style ? { style: table.attrs.style } : {}),
      rows: [],
    };
    const cellTextSamples: string[] = [];

    const activeVSpans: number[] = new Array(maxCols).fill(0);
    let firstCellBookmarksAttached = false;
    const headerRowXmls: string[] = [];
    const bodyRowXmls: string[] = [];
    let stillInHeader = true;

    for (const row of table.content) {
      const isHeaderRow =
        stillInHeader && row.content.length > 0 && row.content.every((c) => c.type === 'th');
      if (!isHeaderRow) stillInHeader = false;

      const rowHintCells: NonNullable<NonNullable<DocxTableAttrsHint['rows']>[number]['cells']> =
        [];
      const cellsXml: string[] = [];
      let col = 0;

      const emitCovered = (): void => {
        while (col < maxCols && (activeVSpans[col] ?? 0) > 0) {
          cellsXml.push('<table:covered-table-cell/>');
          activeVSpans[col] = activeVSpans[col]! - 1;
          col++;
        }
      };

      for (const cell of row.content) {
        emitCovered();
        const cs = Math.max(1, cell.attrs.colspan ?? 1);
        const rs = Math.max(1, cell.attrs.rowspan ?? 1);
        if (rs > 1) {
          for (let k = 0; k < cs && col + k < maxCols; k++) {
            activeVSpans[col + k] = Math.max(activeVSpans[col + k] ?? 0, rs - 1);
          }
        }
        const align = cell.attrs.align ?? row.attrs.align;
        const pBase = cell.type === 'th' ? 'MfbeTableHeader' : 'MfbeTableCell';
        const pStyle =
          align === 'center' || align === 'right' || align === 'left'
            ? ensureParaVariant(pBase, { align })
            : pBase;
        const cellStyle = ensureCellStyle(cell.type === 'th', cell.attrs.valign);

        const cellBookmarks: string[] = [];
        if (!firstCellBookmarksAttached) {
          cellBookmarks.push(...extraBookmarks);
          if (tableBm) cellBookmarks.push(tableBm);
          firstCellBookmarksAttached = true;
        }
        if (cell.attrs.nodeId && nodeIdToBookmark.has(cell.attrs.nodeId)) {
          cellBookmarks.push(nodeIdToBookmark.get(cell.attrs.nodeId)!);
        }

        const runs = renderInlineNodes(cell.content, undefined, inNote);
        cellTextSamples.push(inlinePlainText(cell.content));
        rowHintCells.push({
          ...(cell.type === 'th' ? { header: true } : {}),
          ...(cell.attrs.align ? { align: cell.attrs.align } : {}),
          ...(cell.attrs.valign ? { valign: cell.attrs.valign } : {}),
          ...(cell.attrs.id ? { id: cell.attrs.id } : {}),
          ...(cell.attrs.style ? { style: cell.attrs.style } : {}),
        });

        const spanAttrs =
          (cs > 1 ? ` table:number-columns-spanned="${cs}"` : '') +
          (rs > 1 ? ` table:number-rows-spanned="${rs}"` : '');
        cellsXml.push(
          `<table:table-cell table:style-name="${cellStyle}" office:value-type="string"${spanAttrs}>` +
            wrapPara(pStyle, runs, cellBookmarks) +
            `</table:table-cell>`,
        );
        for (let k = 1; k < cs; k++) {
          cellsXml.push('<table:covered-table-cell/>');
        }
        col += cs;
      }
      emitCovered();

      tableAttrsHint.rows!.push({
        ...(row.attrs.align ? { align: row.attrs.align } : {}),
        cells: rowHintCells,
      });
      const rowXml = `<table:table-row>${cellsXml.join('')}</table:table-row>`;
      if (isHeaderRow) headerRowXmls.push(rowXml);
      else bodyRowXmls.push(rowXml);
    }

    if (recordHint && tableBm && !inNote) {
      blockHints.push({
        bookmark: tableBm,
        fingerprint: blockFingerprint(cellTextSamples.join(' | ')),
        kind: 'table',
        ...(table.attrs.id ? { id: table.attrs.id } : {}),
        ...(table.attrs.style ? { style: table.attrs.style } : {}),
        tableAttrs: tableAttrsHint,
      });
    }

    const headerPart =
      headerRowXmls.length > 0
        ? `<table:table-header-rows>${headerRowXmls.join('')}</table:table-header-rows>`
        : '';
    return (
      `<table:table table:name="Table${tblIdx}" table:style-name="${tblStyleName}">` +
      `<table:table-column table:style-name="${colStyleName}" table:number-columns-repeated="${maxCols}"/>` +
      `${headerPart}${bodyRowXmls.join('')}` +
      `</table:table>`
    );
  };

  const renderBlockImage = (
    img: ImageNode,
    inNote: boolean,
    extraBookmarks: string[] = [],
  ): string => {
    const frame = renderImageFrame(
      img.attrs.href,
      img.attrs.alt,
      img.attrs.title,
      img.attrs.id,
      contentWidthMm,
      contentHeightMm * 0.85,
      false,
      inNote,
    );
    if (!frame) return '';
    const bmList = [...extraBookmarks];
    if (img.attrs.nodeId && nodeIdToBookmark.has(img.attrs.nodeId)) {
      bmList.push(nodeIdToBookmark.get(img.attrs.nodeId)!);
    }
    const parts = [wrapPara('MfbeImage', frame, bmList)];
    if (img.attrs.title) {
      const capText = sanitizeText(img.attrs.title, controlCounter);
      parts.push(wrapPara('MfbeCaption', encodeOdtText(capText)));
    }
    return parts.join('');
  };

  const renderEmptyLine = (
    extraBookmarks: string[],
    recordHint: boolean,
    inNote: boolean,
    groupId?: string,
  ): string => {
    const bm = recordHint ? bookmarks.allocateName(`el_${blockHints.length + 1}`) : undefined;
    if (recordHint && bm && !inNote) {
      blockHints.push({
        bookmark: bm,
        fingerprint: '',
        kind: 'empty-line',
        ...(groupId ? { groupId } : {}),
      });
    }
    return wrapPara('MfbeEmptyLine', '', [...extraBookmarks, ...(bm ? [bm] : [])]);
  };

  const renderDateBlock = (
    dateNode: DateNode,
    pendingBookmarks: string[],
    recordHint: boolean,
    inNote: boolean,
    groupId?: string,
  ): string => {
    const text = sanitizeText((dateNode.content ?? []).map((t) => t.text).join(''), controlCounter);
    const bm = recordHint ? bookmarks.allocateName(`dt_${blockHints.length + 1}`) : undefined;
    if (recordHint && bm && !inNote) {
      blockHints.push({
        bookmark: bm,
        fingerprint: blockFingerprint(text),
        kind: 'date',
        ...(dateNode.attrs.value ? { dateValue: dateNode.attrs.value } : {}),
        ...(dateNode.attrs.lang ? { lang: dateNode.attrs.lang } : {}),
        ...(groupId ? { groupId } : {}),
      });
    }
    return wrapPara('MfbeDate', encodeOdtText(text), [...pendingBookmarks, ...(bm ? [bm] : [])]);
  };

  const renderEpigraph = (
    ep: EpigraphNode,
    inNote: boolean,
    pendingBookmarks: string[],
    recordHint: boolean,
  ): string => {
    const gid = `ep_${groupCounter++}`;
    const out: string[] = [];
    let pending = [...pendingBookmarks];
    if (ep.attrs.nodeId && nodeIdToBookmark.has(ep.attrs.nodeId)) {
      pending.push(nodeIdToBookmark.get(ep.attrs.nodeId)!);
    }
    for (const child of ep.content) {
      if (child.type === 'p') {
        out.push(
          renderParagraphBlock(child, 'epigraph', 'MfbeEpigraph', inNote, gid, pending, recordHint),
        );
        pending = [];
      } else if (child.type === 'text-author') {
        out.push(
          renderParagraphBlock(
            child,
            'text-author',
            'MfbeTextAuthor',
            inNote,
            gid,
            pending,
            recordHint,
          ),
        );
        pending = [];
      } else if (child.type === 'empty-line') {
        out.push(renderEmptyLine(pending, recordHint, inNote, gid));
        pending = [];
      } else if (child.type === 'poem') {
        out.push(renderPoem(child, inNote, pending, recordHint, gid));
        pending = [];
      } else if (child.type === 'cite') {
        out.push(renderCite(child, inNote, pending, recordHint));
        pending = [];
      }
    }
    return out.join('');
  };

  const renderPoem = (
    poem: PoemNode,
    inNote: boolean,
    pendingBookmarks: string[],
    recordHint: boolean,
    parentGroupId?: string,
  ): string => {
    const gid = parentGroupId
      ? `${parentGroupId}:poem_${groupCounter++}`
      : `poem_${groupCounter++}`;
    const out: string[] = [];
    let pending = [...pendingBookmarks];
    if (poem.attrs.nodeId && nodeIdToBookmark.has(poem.attrs.nodeId)) {
      pending.push(nodeIdToBookmark.get(poem.attrs.nodeId)!);
    }
    for (const child of poem.content) {
      if (child.type === 'title') {
        for (const tp of child.content) {
          if (tp.type === 'p') {
            out.push(
              renderParagraphBlock(tp, 'poem', 'MfbePoemTitle', inNote, gid, pending, recordHint),
            );
            pending = [];
          }
        }
      } else if (child.type === 'epigraph') {
        out.push(renderEpigraph(child, inNote, pending, recordHint));
        pending = [];
      } else if (child.type === 'subtitle') {
        out.push(
          renderParagraphBlock(child, 'subtitle', 'MfbeSubtitle', inNote, gid, pending, recordHint),
        );
        pending = [];
      } else if (child.type === 'stanza') {
        const sgid = `${gid}:st_${groupCounter++}`;
        for (const sc of child.content) {
          if (sc.type === 'title') {
            for (const tp of sc.content) {
              if (tp.type === 'p') {
                out.push(
                  renderParagraphBlock(
                    tp,
                    'stanza',
                    'MfbePoemTitle',
                    inNote,
                    sgid,
                    pending,
                    recordHint,
                  ),
                );
                pending = [];
              }
            }
          } else if (sc.type === 'subtitle') {
            out.push(
              renderParagraphBlock(
                sc,
                'subtitle',
                'MfbeSubtitle',
                inNote,
                sgid,
                pending,
                recordHint,
              ),
            );
            pending = [];
          } else if (sc.type === 'v') {
            out.push(renderParagraphBlock(sc, 'v', 'MfbeVerse', inNote, sgid, pending, recordHint));
            pending = [];
          }
        }
      } else if (child.type === 'text-author') {
        out.push(
          renderParagraphBlock(
            child,
            'text-author',
            'MfbeTextAuthor',
            inNote,
            gid,
            pending,
            recordHint,
          ),
        );
        pending = [];
      } else if (child.type === 'date') {
        out.push(renderDateBlock(child, pending, recordHint, inNote, gid));
        pending = [];
      }
    }
    return out.join('');
  };

  const renderCite = (
    cite: CiteNode,
    inNote: boolean,
    pendingBookmarks: string[],
    recordHint: boolean,
  ): string => {
    const gid = `cite_${groupCounter++}`;
    const out: string[] = [];
    let pending = [...pendingBookmarks];
    if (cite.attrs.nodeId && nodeIdToBookmark.has(cite.attrs.nodeId)) {
      pending.push(nodeIdToBookmark.get(cite.attrs.nodeId)!);
    }
    for (const child of cite.content) {
      if (child.type === 'p') {
        out.push(
          renderParagraphBlock(child, 'cite', 'Quotations', inNote, gid, pending, recordHint),
        );
        pending = [];
      } else if (child.type === 'subtitle') {
        out.push(
          renderParagraphBlock(child, 'subtitle', 'MfbeSubtitle', inNote, gid, pending, recordHint),
        );
        pending = [];
      } else if (child.type === 'text-author') {
        out.push(
          renderParagraphBlock(
            child,
            'text-author',
            'MfbeTextAuthor',
            inNote,
            gid,
            pending,
            recordHint,
          ),
        );
        pending = [];
      } else if (child.type === 'empty-line') {
        out.push(renderEmptyLine(pending, recordHint, inNote, gid));
        pending = [];
      } else if (child.type === 'poem') {
        out.push(renderPoem(child, inNote, pending, recordHint, gid));
        pending = [];
      } else if (child.type === 'table') {
        out.push(renderTableBlock(child, inNote, pending, recordHint));
        pending = [];
      }
    }
    return out.join('');
  };

  const renderAnnotationBlocks = (
    annot: AnnotationNode,
    inNote: boolean,
    defaultStyle: string,
    kind: DocxBlockKind,
    pendingBookmarks: string[],
    recordHint: boolean,
  ): string => {
    const gid = kind === 'section-annotation' ? `sann_${groupCounter++}` : undefined;
    const out: string[] = [];
    let pending = [...pendingBookmarks];
    for (const child of annot.content) {
      if (child.type === 'p') {
        out.push(renderParagraphBlock(child, kind, defaultStyle, inNote, gid, pending, recordHint));
        pending = [];
      } else if (child.type === 'subtitle') {
        out.push(
          renderParagraphBlock(child, 'subtitle', 'MfbeSubtitle', inNote, gid, pending, recordHint),
        );
        pending = [];
      } else if (child.type === 'empty-line') {
        out.push(renderEmptyLine(pending, recordHint, inNote, gid));
        pending = [];
      } else if (child.type === 'poem') {
        out.push(renderPoem(child, inNote, pending, recordHint, gid));
        pending = [];
      } else if (child.type === 'cite') {
        out.push(renderCite(child, inNote, pending, recordHint));
        pending = [];
      } else if (child.type === 'table') {
        out.push(renderTableBlock(child, inNote, pending, recordHint));
        pending = [];
      }
    }
    return out.join('');
  };

  const renderBlockNode = (
    node: BlockNode,
    inNote: boolean,
    pendingBookmarks: string[],
    recordHint: boolean,
  ): string => {
    switch (node.type) {
      case 'p':
        return renderParagraphBlock(
          node,
          'p',
          'Standard',
          inNote,
          undefined,
          pendingBookmarks,
          recordHint,
        );
      case 'subtitle':
        return renderParagraphBlock(
          node,
          'subtitle',
          'MfbeSubtitle',
          inNote,
          undefined,
          pendingBookmarks,
          recordHint,
        );
      case 'empty-line':
        return renderEmptyLine(pendingBookmarks, recordHint, inNote);
      case 'poem':
        return renderPoem(node, inNote, pendingBookmarks, recordHint);
      case 'cite':
        return renderCite(node, inNote, pendingBookmarks, recordHint);
      case 'table':
        return renderTableBlock(node, inNote, pendingBookmarks, recordHint);
      case 'image':
        return renderBlockImage(node, inNote, pendingBookmarks);
      case 'raw-xml': {
        const text = sanitizeText(node.attrs.xml.replace(/<[^>]*>/g, ''), controlCounter).trim();
        if (!text) return '';
        return wrapPara('Standard', encodeOdtText(text), pendingBookmarks);
      }
    }
  };

  // Native inline ODF `<text:note>` emitter.
  noteRenderer.fn = (entry: LeafNoteEntry): string => {
    const id = nextNoteId++;
    referencedNoteSectionIds.add(entry.sectionId);
    counts.notes++;
    noteHints.push({
      docxNoteId: id,
      bodyName: entry.bodyName,
      ...(entry.groupPath.length > 0 ? { groupPath: entry.groupPath } : {}),
      sectionId: entry.sectionId,
      ...(entry.label ? { label: entry.label } : {}),
      unreferenced: false,
    });

    const isEndnote = settings.notesPlacement === 'endnotes';
    const noteClass = isEndnote ? 'endnote' : 'footnote';
    const noteStyle = isEndnote ? 'Endnote' : 'Footnote';
    const noteXmlId = `${isEndnote ? 'edn' : 'ftn'}${id}`;

    const noteParas: string[] = [];
    for (const child of entry.section.content) {
      if (child.type === 'title') continue;
      if (child.type === 'p') {
        noteParas.push(wrapPara(noteStyle, renderInlineNodes(child.content, undefined, true)));
      } else if (child.type === 'epigraph') {
        noteParas.push(renderEpigraph(child, true, [], false));
      } else if (child.type === 'annotation') {
        noteParas.push(
          renderAnnotationBlocks(child, true, noteStyle, 'section-annotation', [], false),
        );
      } else if (child.type !== 'section') {
        const rendered = renderBlockNode(child, true, [], false);
        if (rendered) noteParas.push(rendered);
      }
    }
    if (noteParas.length === 0) {
      noteParas.push(wrapPara(noteStyle, encodeOdtText(entry.label || '')));
    }

    return (
      `<text:note text:id="${noteXmlId}" text:note-class="${noteClass}">` +
      `<text:note-citation>${id}</text:note-citation>` +
      `<text:note-body>${noteParas.join('')}</text:note-body>` +
      `</text:note>`
    );
  };

  // --- Front Matter (Cover Page & Title Page under `FrontMatter` master page, no footer) ---
  const frontMatterXml: string[] = [];

  const firstCoverRef = titleInfo.coverpage[0];
  let coverBinaryId: string | undefined;
  let coverSha256: string | undefined;
  if (firstCoverRef?.href?.startsWith('#')) {
    const id = firstCoverRef.href.slice(1);
    const pic = pictures.get(id);
    if (pic) {
      coverBinaryId = id;
      coverSha256 = pic.sha256;
      const covBm = bookmarks.allocateName('mfbe_fm_cover');
      frontMatter.coverBookmark = covBm;
      const frame = renderImageFrame(
        firstCoverRef.href,
        firstCoverRef.alt,
        firstCoverRef.title,
        firstCoverRef.id,
        contentWidthMm,
        contentHeightMm * 0.92,
        false,
        false,
      );
      if (frame) {
        const coverFirstStyle = ensureParaVariant('MfbeCover', { masterPage: 'FrontMatter' });
        frontMatterXml.push(wrapPara(coverFirstStyle, frame, [covBm]));
      }
    }
  }

  const authors = titleInfo.authors.map(personDisplayName).filter((n) => n.length > 0);
  const translators = titleInfo.translators.map(personDisplayName).filter((n) => n.length > 0);
  const flatSeqs = flattenSequences(titleInfo.sequences).filter((s) => s.name.trim().length > 0);
  const imprintLine = [publishInfo?.publisher, publishInfo?.city, publishInfo?.year]
    .map((s) => (s ?? '').trim())
    .filter((s) => s.length > 0)
    .join(', ');
  const hasTitlePage =
    Boolean(rawTitle) || authors.length > 0 || flatSeqs.length > 0 || Boolean(imprintLine);

  if (hasTitlePage) {
    const titleStartBm = bookmarks.allocateName('mfbe_fm_title_s');
    const titleEndBm = bookmarks.allocateName('mfbe_fm_title_e');
    frontMatter.titleStartBookmark = titleStartBm;
    frontMatter.titleEndBookmark = titleEndBm;

    const titleParas: Array<{ style: string; text: string }> = [];
    if (authors.length > 0) {
      titleParas.push({ style: 'MfbeTitleAuthor', text: authors.join(', ') });
    }
    titleParas.push({ style: 'Title', text: sanitizeText(bookTitle, controlCounter) });
    for (const seq of flatSeqs) {
      const seqText =
        seq.number !== undefined ? `${seq.name.trim()} #${seq.number}` : seq.name.trim();
      titleParas.push({ style: 'Subtitle', text: sanitizeText(seqText, controlCounter) });
    }
    if (translators.length > 0) {
      titleParas.push({ style: 'MfbeTitleMeta', text: translators.join(', ') });
    }
    if (imprintLine) {
      titleParas.push({
        style: 'MfbeTitleImprint',
        text: sanitizeText(imprintLine, controlCounter),
      });
    }
    const hadCover = frontMatterXml.length > 0;
    titleParas.forEach((tp, idx) => {
      const bms: string[] = [];
      if (idx === 0) bms.push(titleStartBm);
      if (idx === titleParas.length - 1) bms.push(titleEndBm);
      let style = tp.style;
      if (idx === 0) {
        style = hadCover
          ? ensureParaVariant(tp.style, { breakBeforePage: true })
          : ensureParaVariant(tp.style, { masterPage: 'FrontMatter' });
      }
      frontMatterXml.push(wrapPara(style, encodeOdtText(tp.text), bms));
    });
  }

  // --- Annotation ---
  const annotationXml: string[] = [];
  if (titleInfo.annotation && titleInfo.annotation.content.length > 0) {
    const annStartBm = bookmarks.allocateName('mfbe_fm_annot_s');
    const annEndBm = bookmarks.allocateName('mfbe_fm_annot_e');
    frontMatter.annotationStartBookmark = annStartBm;
    frontMatter.annotationEndBookmark = annEndBm;
    annotationXml.push(wrapPara('MfbeFrontHeading', encodeOdtText(words.annotation), [annStartBm]));
    annotationXml.push(
      renderAnnotationBlocks(titleInfo.annotation, false, 'MfbeAnnotation', 'p', [], false),
    );
    annotationXml.push(wrapPara('MfbeEmptyLine', '', [annEndBm]));
  }

  // --- Main & Further Bodies ---
  const bodiesXml: string[] = [];

  const renderSection = (
    sec: SectionNode,
    depth: number,
    bodyIndex: number,
    pendingBookmarks: string[],
  ): void => {
    counts.sections++;
    const clampedLevel = Math.max(1, Math.min(6, depth));
    const secBm =
      (sec.attrs.nodeId && nodeIdToBookmark.get(sec.attrs.nodeId)) ||
      bookmarks.allocateName(`sec_${sectionHints.length + 1}`);
    const titleNode = sec.content.find((c): c is TitleNode => c.type === 'title');
    const titleText = titlePlainText(titleNode);
    const hasEpigraph = sec.content.some((c) => c.type === 'epigraph');
    const hasAnnotation = sec.content.some((c) => c.type === 'annotation');

    sectionHints.push({
      bookmark: secBm,
      depth,
      ...(sec.attrs.id ? { id: sec.attrs.id } : {}),
      ...(sec.attrs.lang ? { lang: sec.attrs.lang } : {}),
      ...(titleNode ? {} : { untitled: true }),
      bodyIndex,
      ...(hasEpigraph ? { hasEpigraph: true } : {}),
      ...(hasAnnotation ? { hasAnnotation: true } : {}),
    });

    let pending = [...pendingBookmarks, secBm];

    if (titleNode) {
      if (titleText) {
        tocEntries.push({
          title: sanitizeText(titleText, controlCounter),
          bookmark: secBm,
          level: clampedLevel,
        });
      }
      const runChunks: string[] = [];
      let lineIdx = 0;
      for (const child of titleNode.content) {
        if (child.type === 'p') {
          if (lineIdx > 0) runChunks.push('<text:line-break/>');
          runChunks.push(renderInlineNodes(child.content, undefined, false));
          lineIdx++;
        } else if (child.type === 'empty-line' && lineIdx > 0) {
          runChunks.push('<text:line-break/>');
        }
      }
      bodiesXml.push(wrapHeading(clampedLevel, runChunks.join(''), pending));
      pending = [];
    }

    for (const child of sec.content) {
      if (child.type === 'title') continue;
      if (child.type === 'epigraph') {
        bodiesXml.push(renderEpigraph(child, false, pending, true));
        pending = [];
      } else if (child.type === 'image') {
        const xml = renderBlockImage(child, false, pending);
        if (xml) {
          bodiesXml.push(xml);
          pending = [];
        }
      } else if (child.type === 'annotation') {
        bodiesXml.push(
          renderAnnotationBlocks(
            child,
            false,
            'MfbeAnnotation',
            'section-annotation',
            pending,
            true,
          ),
        );
        pending = [];
      } else if (child.type === 'section') {
        renderSection(child, depth + 1, bodyIndex, pending);
        pending = [];
      } else {
        const xml = renderBlockNode(child, false, pending, true);
        if (xml) {
          bodiesXml.push(xml);
          pending = [];
        }
      }
    }

    if (pending.length > 0) {
      bodiesXml.push(wrapPara('Standard', '', pending));
    }
  };

  const renderStoryBody = (bodyIndex: number, isMain: boolean): void => {
    const body = document.bodies[bodyIndex]!;
    const bodyBm = bookmarks.allocateName(`mfbe_b_${bodyIndex}`);
    const bodyTitleNode = body.content.find((c): c is TitleNode => c.type === 'title');
    const bodyTitleLines = bodyTitleNode
      ? bodyTitleNode.content
          .filter((c): c is ParagraphNode => c.type === 'p')
          .map((p) => inlinePlainText(p.content))
      : undefined;

    bodyHints.push({
      ...(body.attrs.name ? { name: body.attrs.name } : {}),
      ...(body.attrs.lang ? { lang: body.attrs.lang } : {}),
      startBookmark: bodyBm,
      ...(bodyTitleLines && bodyTitleLines.length > 0 ? { title: bodyTitleLines } : {}),
    });

    let pending: string[] = [bodyBm];
    const startIdx = bodiesXml.length;

    let leadingImageChecked = false;
    for (const child of body.content) {
      if (child.type === 'image') {
        if (isMain && !leadingImageChecked && coverBinaryId && child.attrs.href.startsWith('#')) {
          leadingImageChecked = true;
          const leadId = child.attrs.href.slice(1);
          const leadPic = pictures.get(leadId);
          if (leadId === coverBinaryId || (coverSha256 && leadPic?.sha256 === coverSha256)) {
            skippedLeadingCover = {
              binaryId: leadId,
              ...(child.attrs.alt ? { alt: child.attrs.alt } : {}),
              ...(child.attrs.title ? { title: child.attrs.title } : {}),
              ...(child.attrs.id ? { id: child.attrs.id } : {}),
            };
            continue;
          }
        }
        leadingImageChecked = true;
        const xml = renderBlockImage(child, false, pending);
        if (xml) {
          bodiesXml.push(xml);
          pending = [];
        }
      } else if (child.type === 'title') {
        leadingImageChecked = true;
        const text = titlePlainText(child);
        if (!isMain && text) {
          tocEntries.push({
            title: sanitizeText(text, controlCounter),
            bookmark: bodyBm,
            level: 1,
          });
        }
        const runChunks: string[] = [];
        let lineIdx = 0;
        for (const tc of child.content) {
          if (tc.type === 'p') {
            if (lineIdx > 0) runChunks.push('<text:line-break/>');
            runChunks.push(renderInlineNodes(tc.content, undefined, false));
            lineIdx++;
          }
        }
        if (isMain) {
          bodiesXml.push(wrapPara('MfbeBodyTitle', runChunks.join(''), pending));
        } else {
          bodiesXml.push(wrapHeading(1, runChunks.join(''), pending));
        }
        pending = [];
      } else if (child.type === 'epigraph') {
        leadingImageChecked = true;
        bodiesXml.push(renderEpigraph(child, false, pending, true));
        pending = [];
      } else if (child.type === 'section') {
        leadingImageChecked = true;
        renderSection(child, 1, bodyIndex, pending);
        pending = [];
      }
    }
    if (pending.length > 0) {
      bodiesXml.push(wrapPara('Standard', '', pending));
    }

    if (!isMain && startIdx > 0 && startIdx < bodiesXml.length) {
      bodiesXml[startIdx] = applyBreakBeforeFirstBlock(bodiesXml[startIdx]!, ensureParaVariant);
    }
  };

  if (mainBodyIndex >= 0) {
    renderStoryBody(mainBodyIndex, true);
  }
  for (const idx of furtherBodyIndices) {
    renderStoryBody(idx, false);
  }

  // --- Unreferenced Notes Section ---
  const unreferencedNotes = allLeafNotes.filter((n) => !referencedNoteSectionIds.has(n.sectionId));
  const unrefNotesXml: string[] = [];
  if (unreferencedNotes.length > 0) {
    const unrefBm = bookmarks.allocateName('mfbe_unref_notes');
    tocEntries.push({ title: words.notes, bookmark: unrefBm, level: 1 });
    const breakH1 = ensureParaVariant('Heading_20_1', { breakBeforePage: true });
    unrefNotesXml.push(
      `<text:h text:style-name="${breakH1}" text:outline-level="1">${renderBookmarksXml([unrefBm])}${encodeOdtText(words.notes)}</text:h>`,
    );
    for (const idx of notesBodyIndices) {
      const b = document.bodies[idx]!;
      bodyHints.push({
        name: b.attrs.name || 'notes',
        ...(b.attrs.lang ? { lang: b.attrs.lang } : {}),
        startBookmark: unrefBm,
        isNotes: true,
        unreferencedNotesBookmark: unrefBm,
      });
    }

    for (let i = 0; i < unreferencedNotes.length; i++) {
      const entry = unreferencedNotes[i]!;
      counts.notes++;
      const noteBm =
        (entry.section.attrs.nodeId && nodeIdToBookmark.get(entry.section.attrs.nodeId)) ||
        bookmarks.allocateName(`mfbe_un_${i + 1}`);
      noteHints.push({
        unreferencedBookmark: noteBm,
        bodyName: entry.bodyName,
        ...(entry.groupPath.length > 0 ? { groupPath: entry.groupPath } : {}),
        sectionId: entry.sectionId,
        ...(entry.label ? { label: entry.label } : {}),
        unreferenced: true,
      });

      let pending: string[] = [noteBm];
      if (entry.label) {
        unrefNotesXml.push(
          wrapPara(
            'MfbeSubtitle',
            encodeOdtText(sanitizeText(entry.label, controlCounter)),
            pending,
          ),
        );
        pending = [];
      }
      for (const child of entry.section.content) {
        if (child.type === 'title' || child.type === 'section') continue;
        if (child.type === 'epigraph') {
          unrefNotesXml.push(renderEpigraph(child, false, pending, false));
          pending = [];
        } else if (child.type === 'annotation') {
          unrefNotesXml.push(
            renderAnnotationBlocks(
              child,
              false,
              'MfbeAnnotation',
              'section-annotation',
              pending,
              false,
            ),
          );
          pending = [];
        } else {
          const xml = renderBlockNode(child, false, pending, false);
          if (xml) {
            unrefNotesXml.push(xml);
            pending = [];
          }
        }
      }
      if (pending.length > 0) {
        unrefNotesXml.push(wrapPara('Standard', '', pending));
      }
    }
  } else {
    for (const idx of notesBodyIndices) {
      const b = document.bodies[idx]!;
      bodyHints.push({
        name: b.attrs.name || 'notes',
        ...(b.attrs.lang ? { lang: b.attrs.lang } : {}),
        startBookmark: bookmarks.allocateName(`mfbe_nb_${idx}`),
        isNotes: true,
      });
    }
  }

  // --- Pre-Populated Native Clickable ODF `<text:table-of-content>` ---
  const buildTocXml = (): string => {
    if (settings.tocPlacement === 'none' || tocEntries.length === 0) return '';
    const tocStartBm = bookmarks.allocateName('mfbe_fm_toc_s');
    const tocEndBm = bookmarks.allocateName('mfbe_fm_toc_e');
    frontMatter.tocStartBookmark = tocStartBm;
    frontMatter.tocEndBookmark = tocEndBm;

    const levelTemplates = [1, 2, 3, 4, 5, 6]
      .map(
        (lvl) =>
          `<text:table-of-content-entry-template text:outline-level="${lvl}" text:style-name="Contents_20_${lvl}">` +
          `<text:index-entry-link-start text:style-name="Internet_20_link"/>` +
          `<text:index-entry-text/>` +
          `<text:index-entry-link-end/>` +
          `</text:table-of-content-entry-template>`,
      )
      .join('');

    const items = tocEntries
      .map((entry) => {
        const style = `Contents_20_${Math.max(1, Math.min(6, entry.level))}`;
        return (
          `<text:p text:style-name="${style}">` +
          `<text:a xlink:type="simple" xlink:href="#${escapeXmlAttr(entry.bookmark)}" text:style-name="Internet_20_link">` +
          `${encodeOdtText(entry.title)}` +
          `</text:a></text:p>`
        );
      })
      .join('');

    const headingStyle =
      settings.tocPlacement === 'end'
        ? ensureParaVariant('MfbeFrontHeading', { breakBeforePage: true })
        : 'MfbeFrontHeading';

    return (
      `<text:table-of-content text:name="Table of Contents1" text:protected="true">` +
      `<text:table-of-content-source text:outline-level="6">` +
      `<text:index-title-template text:style-name="MfbeFrontHeading">${escapeXmlText(words.contents)}</text:index-title-template>` +
      `${levelTemplates}` +
      `</text:table-of-content-source>` +
      `<text:index-body>` +
      `<text:index-title text:name="Table of Contents1_Head">` +
      wrapPara(headingStyle, encodeOdtText(words.contents), [tocStartBm]) +
      `</text:index-title>` +
      `${items}` +
      wrapPara('MfbeEmptyLine', '', [tocEndBm]) +
      `</text:index-body>` +
      `</text:table-of-content>`
    );
  };
  const tocXml = buildTocXml();

  // --- Revision History Colophon ---
  const colophonXml: string[] = [];
  if (docInfo.history && docInfo.history.content.length > 0) {
    const colStartBm = bookmarks.allocateName('mfbe_fm_col_s');
    const colEndBm = bookmarks.allocateName('mfbe_fm_col_e');
    frontMatter.colophonStartBookmark = colStartBm;
    frontMatter.colophonEndBookmark = colEndBm;
    const colHeadingStyle = ensureParaVariant('MfbeFrontHeading', { breakBeforePage: true });
    colophonXml.push(wrapPara(colHeadingStyle, encodeOdtText(words.history), [colStartBm]));
    if (docInfo.version?.trim()) {
      colophonXml.push(
        wrapPara('MfbeTitleMeta', encodeOdtText(`${words.version} ${docInfo.version.trim()}`)),
      );
    }
    colophonXml.push(renderAnnotationBlocks(docInfo.history, false, 'Standard', 'p', [], false));
    colophonXml.push(wrapPara('MfbeEmptyLine', '', [colEndBm]));
  }

  // Assemble `<office:text>` with master-page switch (`FrontMatter` -> `Standard` starting at page 1).
  const postFrontBlocks: string[] = [
    ...annotationXml,
    ...(settings.tocPlacement === 'afterTitle' && tocXml ? [tocXml] : []),
    ...bodiesXml,
    ...unrefNotesXml,
    ...(settings.tocPlacement === 'end' && tocXml ? [tocXml] : []),
    ...colophonXml,
  ];

  // If TOC comes afterTitle and body follows, add a page break before the first body block.
  if (
    settings.tocPlacement === 'afterTitle' &&
    tocXml &&
    bodiesXml.length > 0 &&
    annotationXml.length + 1 < postFrontBlocks.length
  ) {
    const firstBodyPos = annotationXml.length + 1;
    postFrontBlocks[firstBodyPos] = applyBreakBeforeFirstBlock(
      postFrontBlocks[firstBodyPos]!,
      ensureParaVariant,
    );
  }

  // Transition cleanly from `FrontMatter` (unnumbered) to `Standard` (centered footer page 1).
  if (frontMatterXml.length > 0 && postFrontBlocks.length > 0) {
    const switched = applyMasterPageToFirstBlock(
      postFrontBlocks[0]!,
      'Standard',
      1,
      ensureParaVariant,
    );
    if (switched !== null) {
      postFrontBlocks[0] = switched;
    } else {
      const switchStyle = ensureParaVariant('MfbeEmptyLine', {
        masterPage: 'Standard',
        pageNumber: 1,
      });
      postFrontBlocks.unshift(wrapPara(switchStyle, ''));
    }
  }

  const allBodyBlocks = [...frontMatterXml, ...postFrontBlocks];
  if (allBodyBlocks.length === 0) {
    allBodyBlocks.push('<text:p text:style-name="Standard"/>');
  }

  // Collect all font family names referenced in styles & CSS.
  const declaredFonts = new Set<string>([fontFamily, 'Courier New']);
  for (const cs of mappedCss.classStyles) {
    if (cs.props.fontFamily) declaredFonts.add(cs.props.fontFamily);
  }
  for (const ov of mappedCss.typeOverrides.values()) {
    if (ov.fontFamily) declaredFonts.add(ov.fontFamily);
  }
  const fontDeclsXml =
    `<office:font-face-decls>` +
    Array.from(declaredFonts)
      .map((f) => {
        const ef = escapeXmlAttr(f);
        return `<style:font-face style:name="${ef}" svg:font-family="${ef}"/>`;
      })
      .join('') +
    `</office:font-face-decls>`;

  const graphicAutoStyles =
    `<style:style style:name="FrBlock" style:family="graphic" style:parent-style-name="Graphics">` +
    `<style:graphic-properties style:vertical-pos="top" style:vertical-rel="baseline" style:horizontal-pos="center" style:horizontal-rel="paragraph" fo:border="none"/>` +
    `</style:style>` +
    `<style:style style:name="FrInline" style:family="graphic" style:parent-style-name="Graphics">` +
    `<style:graphic-properties style:vertical-pos="middle" style:vertical-rel="baseline" fo:border="none"/>` +
    `</style:style>`;

  const contentXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-content xmlns:office="${NS_OFFICE}" xmlns:style="${NS_STYLE}" ` +
    `xmlns:text="${NS_TEXT}" xmlns:table="${NS_TABLE}" xmlns:draw="${NS_DRAW}" ` +
    `xmlns:fo="${NS_FO}" xmlns:xlink="${NS_XLINK}" xmlns:dc="${NS_DC}" ` +
    `xmlns:meta="${NS_META}" xmlns:svg="${NS_SVG}" office:version="1.2">` +
    fontDeclsXml +
    `<office:automatic-styles>${graphicAutoStyles}${autoStyles.join('')}</office:automatic-styles>` +
    `<office:body><office:text>${allBodyBlocks.join('')}</office:text></office:body>` +
    `</office:document-content>`;

  const stylesXml = buildOdtStylesXml({
    fontFamily,
    fontDeclsXml,
    basePt,
    pageWidthMm,
    pageHeightMm,
    marginMm,
    classStyles: mappedCss.classStyles,
    typeOverrides: mappedCss.typeOverrides,
  });

  // Build base Dublin Core `meta.xml`, compute canonical SHA-256 digests, and append `<meta:user-defined>`.
  const genresText = titleInfo.genres
    .map((g) => options.genreNames?.get(g.code.trim()) ?? g.code.trim())
    .filter((s) => s.length > 0)
    .join(', ');
  const descriptionPlain = titleInfo.annotation
    ? sanitizeText(plainTextOfNodes(titleInfo.annotation.content), controlCounter)
    : '';
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const producerLabel = `Maxima Fiction Book Editor ${options.appVersion || '0.0.16'}`.trim();

  const keywordsList = (titleInfo.keywords ?? '')
    .split(',')
    .map((k) => sanitizeText(k.trim(), controlCounter))
    .filter((k) => k.length > 0);

  const metaInnerBase =
    `<meta:generator>${escapeXmlText(producerLabel)}</meta:generator>` +
    `<dc:title>${escapeXmlText(sanitizeText(bookTitle, controlCounter))}</dc:title>` +
    (authors.length > 0
      ? `<dc:creator>${escapeXmlText(sanitizeText(authors.join('; '), controlCounter))}</dc:creator>`
      : '') +
    (descriptionPlain
      ? `<dc:description>${escapeXmlText(descriptionPlain)}</dc:description>`
      : '') +
    (genresText
      ? `<dc:subject>${escapeXmlText(sanitizeText(genresText, controlCounter))}</dc:subject>`
      : '') +
    keywordsList.map((kw) => `<meta:keyword>${escapeXmlText(kw)}</meta:keyword>`).join('') +
    (titleInfo.lang?.trim()
      ? `<dc:language>${escapeXmlText(titleInfo.lang.trim())}</dc:language>`
      : '') +
    `<meta:creation-date>${nowIso}</meta:creation-date>` +
    `<dc:date>${nowIso}</dc:date>`;

  const baseMetaXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-meta xmlns:office="${NS_OFFICE}" xmlns:dc="${NS_DC}" xmlns:meta="${NS_META}" office:version="1.2">` +
    `<office:meta>${metaInnerBase}</office:meta>` +
    `</office:document-meta>`;

  const payload: DocxRoundtripPayload = {
    v: DOCX_ROUNDTRIP_VERSION,
    descriptionXml: serializeFb2DescriptionXml(document.description),
    stylesheets: document.stylesheets.map((s) => ({ type: s.type, text: s.content })),
    frontMatter,
    ...(skippedLeadingCover ? { skippedLeadingCover } : {}),
    pictures: pictureHints,
    bodies: bodyHints,
    sections: sectionHints,
    blocks: blockHints,
    inlineHints,
    notes: noteHints,
    cssStyleMap: mappedCss.cssStyleMap,
  };

  const digests = await computeOdtContentDigests({
    contentXml,
    metaXml: baseMetaXml,
    frontMatter,
  });
  const encodedPayload = await compressPayloadBase64(JSON.stringify(payload));
  const userDefinedXml = buildOdtRoundtripMetaXml(digests, encodedPayload);

  const metaXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-meta xmlns:office="${NS_OFFICE}" xmlns:dc="${NS_DC}" xmlns:meta="${NS_META}" office:version="1.2">` +
    `<office:meta>${metaInnerBase}${userDefinedXml}</office:meta>` +
    `</office:document-meta>`;

  // Assemble `META-INF/manifest.xml` (ODF 1.2).
  const mediaManifestEntries = Array.from(pictures.values())
    .map(
      (pic) =>
        `<manifest:file-entry manifest:full-path="${escapeXmlAttr(pic.mediaName)}" manifest:media-type="${escapeXmlAttr(pic.contentType)}"/>`,
    )
    .join('');

  const manifestXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<manifest:manifest xmlns:manifest="${NS_MANIFEST}" manifest:version="1.2">` +
    `<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="${ODT_MIME}"/>` +
    `<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>` +
    `<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>` +
    `<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>` +
    mediaManifestEntries +
    `</manifest:manifest>`;

  if (controlCounter.count > 0) {
    summary.push({
      kind: 'strippedControlChars',
      detail: String(controlCounter.count),
      count: controlCounter.count,
    });
  }

  const parts: DocxXmlPart[] = [
    { name: 'META-INF/manifest.xml', content: manifestXml },
    { name: 'meta.xml', content: metaXml },
    { name: 'styles.xml', content: stylesXml },
    { name: 'content.xml', content: contentXml },
  ];

  return { parts, counts, summary };
}

function applyBreakBeforeFirstBlock(
  xml: string,
  ensureParaVariant: (
    parentStyle: string,
    opts: { align?: string; breakBeforePage?: boolean; masterPage?: string; pageNumber?: number },
  ) => string,
): string {
  const m = /^(<text:[ph]\b[^>]*\btext:style-name=")([^"]+)(")/.exec(xml);
  if (!m) {
    const brkStyle = ensureParaVariant('MfbeEmptyLine', { breakBeforePage: true });
    return `<text:p text:style-name="${brkStyle}"/>${xml}`;
  }
  const newStyle = ensureParaVariant(m[2]!, { breakBeforePage: true });
  return `${m[1]}${newStyle}${m[3]}${xml.slice(m[0].length)}`;
}

function applyMasterPageToFirstBlock(
  xml: string,
  masterPage: string,
  pageNumber: number,
  ensureParaVariant: (
    parentStyle: string,
    opts: { align?: string; breakBeforePage?: boolean; masterPage?: string; pageNumber?: number },
  ) => string,
): string | null {
  const m = /^(<text:[ph]\b[^>]*\btext:style-name=")([^"]+)(")/.exec(xml);
  if (!m) return null;
  const newStyle = ensureParaVariant(m[2]!, { masterPage, pageNumber });
  return `${m[1]}${newStyle}${m[3]}${xml.slice(m[0].length)}`;
}

function buildOdtStylesXml(opts: {
  fontFamily: string;
  fontDeclsXml: string;
  basePt: number;
  pageWidthMm: number;
  pageHeightMm: number;
  marginMm: number;
  classStyles: ReadonlyArray<{
    fb2Name: string;
    pId: string;
    cId: string;
    props: DocxStyleProperties;
  }>;
  typeOverrides: ReadonlyMap<string, DocxStyleProperties>;
}): string {
  const f = escapeXmlAttr(opts.fontFamily);
  const basePt = opts.basePt;
  const hSizes = [
    +(basePt * 1.65).toFixed(1),
    +(basePt * 1.4).toFixed(1),
    +(basePt * 1.25).toFixed(1),
    +(basePt * 1.15).toFixed(1),
    +(basePt * 1.08).toFixed(1),
    basePt,
  ];
  const notePt = Math.max(8, basePt - 2);
  const titlePt = +(basePt * 2.0).toFixed(1);
  const subtitlePt = +(basePt * 1.2).toFixed(1);

  const mergeXmlAttrs = (base: string, override: string): string => {
    const map = new Map<string, string>();
    const rx = /([A-Za-z0-9_:-]+)="([^"]*)"/g;
    for (const src of [base, override]) {
      if (!src) continue;
      rx.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rx.exec(src)) !== null) {
        map.set(m[1]!, m[2]!);
      }
    }
    return Array.from(map.entries())
      .map(([k, v]) => `${k}="${v}"`)
      .join(' ');
  };
  const mergeP = (base: string, key: string): string =>
    mergeXmlAttrs(base, odfParagraphPropsAttrs(opts.typeOverrides.get(key)));
  const mergeT = (base: string, key: string): string =>
    mergeXmlAttrs(base, odfTextPropsAttrs(opts.typeOverrides.get(key), false));

  const headings = hSizes
    .map((sz, i) => {
      const n = i + 1;
      const topMm = n === 1 ? '6.35mm' : n === 2 ? '4.94mm' : '3.53mm';
      return (
        `<style:style style:name="Heading_20_${n}" style:display-name="Heading ${n}" ` +
        `style:family="paragraph" style:parent-style-name="Standard" ` +
        `style:next-style-name="Standard" style:default-outline-level="${n}">` +
        `<style:paragraph-properties fo:margin-top="${topMm}" fo:margin-bottom="2.12mm" fo:text-indent="0mm" fo:text-align="center" fo:keep-with-next="always" fo:keep-together="always"/>` +
        `<style:text-properties fo:font-weight="bold" fo:font-size="${sz}pt"/>` +
        `</style:style>`
      );
    })
    .join('');

  const tocStyles = [1, 2, 3, 4, 5, 6]
    .map(
      (n) =>
        `<style:style style:name="Contents_20_${n}" style:display-name="Contents ${n}" ` +
        `style:family="paragraph" style:parent-style-name="Standard">` +
        `<style:paragraph-properties fo:margin-top="0.7mm" fo:margin-bottom="0.7mm" fo:margin-left="${fmtMm((n - 1) * 4.23)}" fo:text-indent="0mm" fo:text-align="left"/>` +
        `</style:style>`,
    )
    .join('');

  const customStyles = opts.classStyles
    .map(({ fb2Name, pId, cId, props }) => {
      const label = escapeXmlAttr(`FB2 ${fb2Name}`);
      const pAttrs = odfParagraphPropsAttrs(props);
      const tAttrsP = odfTextPropsAttrs(props, false);
      const tAttrsC = odfTextPropsAttrs(props, true);
      return (
        `<style:style style:name="${pId}" style:display-name="${label}" style:family="paragraph" style:parent-style-name="Standard">` +
        (pAttrs ? `<style:paragraph-properties ${pAttrs}/>` : '') +
        (tAttrsP ? `<style:text-properties ${tAttrsP}/>` : '') +
        `</style:style>` +
        `<style:style style:name="${cId}" style:display-name="${label} Char" style:family="text">` +
        (tAttrsC ? `<style:text-properties ${tAttrsC}/>` : '') +
        `</style:style>`
      );
    })
    .join('');

  const pStandardText = mergeT('', 'p');
  const vText = mergeT('', 'v');
  const dateText = mergeT('', 'date');

  const pageLayoutProps =
    `fo:page-width="${fmtMm(opts.pageWidthMm)}" fo:page-height="${fmtMm(opts.pageHeightMm)}" ` +
    `fo:margin-top="${fmtMm(opts.marginMm)}" fo:margin-bottom="${fmtMm(opts.marginMm)}" ` +
    `fo:margin-left="${fmtMm(opts.marginMm)}" fo:margin-right="${fmtMm(opts.marginMm)}"`;

  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-styles xmlns:office="${NS_OFFICE}" xmlns:style="${NS_STYLE}" ` +
    `xmlns:text="${NS_TEXT}" xmlns:table="${NS_TABLE}" xmlns:draw="${NS_DRAW}" ` +
    `xmlns:fo="${NS_FO}" xmlns:xlink="${NS_XLINK}" xmlns:svg="${NS_SVG}" office:version="1.2">` +
    opts.fontDeclsXml +
    `<office:styles>` +
    `<style:default-style style:family="paragraph">` +
    `<style:paragraph-properties fo:margin-bottom="1.41mm" fo:line-height="115%"/>` +
    `<style:text-properties style:font-name="${f}" fo:font-family="${f}" fo:font-size="${basePt}pt"/>` +
    `</style:default-style>` +
    `<style:style style:name="Graphics" style:family="graphic"/>` +
    `<style:style style:name="Standard" style:display-name="Standard" style:family="paragraph">` +
    `<style:paragraph-properties ${mergeP('fo:text-indent="6.35mm" fo:text-align="justify"', 'p')}/>` +
    (pStandardText ? `<style:text-properties ${pStandardText}/>` : '') +
    `</style:style>` +
    headings +
    `<style:style style:name="Title" style:display-name="Title" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="8.47mm" fo:margin-bottom="3.53mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `<style:text-properties fo:font-weight="bold" fo:font-size="${titlePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="Subtitle" style:display-name="Subtitle" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="2.12mm" fo:margin-bottom="2.12mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `<style:text-properties fo:font-style="italic" fo:font-size="${subtitlePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="Quotations" style:display-name="Quotations" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties ${mergeP('fo:margin-top="1.76mm" fo:margin-bottom="1.76mm" fo:margin-left="12.70mm" fo:margin-right="12.70mm" fo:text-indent="0mm" fo:padding-left="2.82mm" fo:border-left="1.5pt solid #999999"', 'cite')}/>` +
    `<style:text-properties ${mergeT('fo:font-style="italic"', 'cite')}/>` +
    `</style:style>` +
    tocStyles +
    `<style:style style:name="Footnote" style:display-name="Footnote" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-bottom="0.71mm" fo:line-height="100%" fo:text-indent="0mm" fo:text-align="left"/>` +
    `<style:text-properties fo:font-size="${notePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="Endnote" style:display-name="Endnote" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-bottom="0.71mm" fo:line-height="100%" fo:text-indent="0mm" fo:text-align="left"/>` +
    `<style:text-properties fo:font-size="${notePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="Internet_20_link" style:display-name="Internet link" style:family="text">` +
    `<style:text-properties fo:color="#0563c1" style:text-underline-style="solid" style:text-underline-width="auto"/>` +
    `</style:style>` +
    `<style:style style:name="Code" style:display-name="Code" style:family="text">` +
    `<style:text-properties style:font-name="Courier New" fo:font-family="Courier New"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeCover" style:display-name="FB2 Cover" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="0mm" fo:margin-bottom="0mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeTitleAuthor" style:display-name="FB2 Title Author" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="25.40mm" fo:margin-bottom="2.82mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `<style:text-properties fo:font-size="${subtitlePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeTitleMeta" style:display-name="FB2 Title Meta" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="1.41mm" fo:margin-bottom="1.41mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `<style:text-properties fo:font-style="italic"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeTitleImprint" style:display-name="FB2 Title Imprint" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="25.40mm" fo:margin-bottom="0mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `<style:text-properties fo:font-size="${notePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeFrontHeading" style:display-name="FB2 Front Heading" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="4.23mm" fo:margin-bottom="2.82mm" fo:text-indent="0mm" fo:text-align="center" fo:keep-with-next="always"/>` +
    `<style:text-properties fo:font-weight="bold" fo:font-size="${hSizes[1]}pt"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeBodyTitle" style:display-name="FB2 Body Title" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="6.35mm" fo:margin-bottom="3.53mm" fo:text-indent="0mm" fo:text-align="center" fo:keep-with-next="always"/>` +
    `<style:text-properties fo:font-weight="bold" fo:font-size="${hSizes[0]}pt"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeSubtitle" style:display-name="FB2 Subtitle" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties ${mergeP('fo:margin-top="2.82mm" fo:margin-bottom="1.76mm" fo:text-indent="0mm" fo:text-align="center" fo:keep-with-next="always"', 'subtitle')}/>` +
    `<style:text-properties ${mergeT('fo:font-weight="bold"', 'subtitle')}/>` +
    `</style:style>` +
    `<style:style style:name="MfbeEpigraph" style:display-name="FB2 Epigraph" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties ${mergeP('fo:margin-top="1.41mm" fo:margin-bottom="1.41mm" fo:margin-left="50.80mm" fo:text-indent="0mm" fo:text-align="left"', 'epigraph')}/>` +
    `<style:text-properties ${mergeT('fo:font-style="italic"', 'epigraph')}/>` +
    `</style:style>` +
    `<style:style style:name="MfbeAnnotation" style:display-name="FB2 Annotation" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="1.41mm" fo:margin-bottom="1.41mm" fo:margin-left="6.35mm" fo:margin-right="6.35mm" fo:text-indent="0mm"/>` +
    `<style:text-properties fo:font-style="italic"/>` +
    `</style:style>` +
    `<style:style style:name="MfbePoemTitle" style:display-name="FB2 Poem Title" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="2.82mm" fo:margin-bottom="1.41mm" fo:margin-left="12.70mm" fo:text-indent="0mm" fo:text-align="left" fo:keep-with-next="always"/>` +
    `<style:text-properties fo:font-weight="bold"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeVerse" style:display-name="FB2 Verse" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties ${mergeP('fo:margin-top="0mm" fo:margin-bottom="0.71mm" fo:margin-left="12.70mm" fo:text-indent="0mm" fo:text-align="left"', 'v')}/>` +
    (vText ? `<style:text-properties ${vText}/>` : '') +
    `</style:style>` +
    `<style:style style:name="MfbeTextAuthor" style:display-name="FB2 Text Author" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties ${mergeP('fo:margin-top="0.71mm" fo:margin-bottom="2.12mm" fo:text-indent="0mm" fo:text-align="right"', 'text-author')}/>` +
    `<style:text-properties ${mergeT('fo:font-style="italic"', 'text-author')}/>` +
    `</style:style>` +
    `<style:style style:name="MfbeDate" style:display-name="FB2 Date" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties ${mergeP('fo:margin-top="0.71mm" fo:margin-bottom="2.12mm" fo:text-indent="0mm" fo:text-align="right"', 'date')}/>` +
    (dateText ? `<style:text-properties ${dateText}/>` : '') +
    `</style:style>` +
    `<style:style style:name="MfbeEmptyLine" style:display-name="FB2 Empty Line" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="1.06mm" fo:margin-bottom="1.06mm" fo:text-indent="0mm"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeImage" style:display-name="FB2 Image" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="2.12mm" fo:margin-bottom="1.06mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeCaption" style:display-name="FB2 Caption" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="0.35mm" fo:margin-bottom="2.12mm" fo:text-indent="0mm" fo:text-align="center"/>` +
    `<style:text-properties fo:font-style="italic" fo:font-size="${notePt}pt"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeTableHeader" style:display-name="FB2 Table Header" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="0.35mm" fo:margin-bottom="0.35mm" fo:text-indent="0mm" fo:text-align="left"/>` +
    `<style:text-properties fo:font-weight="bold"/>` +
    `</style:style>` +
    `<style:style style:name="MfbeTableCell" style:display-name="FB2 Table Cell" style:family="paragraph" style:parent-style-name="Standard">` +
    `<style:paragraph-properties fo:margin-top="0.35mm" fo:margin-bottom="0.35mm" fo:text-indent="0mm" fo:text-align="left"/>` +
    `</style:style>` +
    customStyles +
    `<text:notes-configuration text:note-class="footnote" style:num-format="1" text:start-value="0" text:footnotes-position="page"/>` +
    `<text:notes-configuration text:note-class="endnote" style:num-format="1" text:start-value="0"/>` +
    `</office:styles>` +
    `<office:automatic-styles>` +
    `<style:page-layout style:name="FrontMatterLayout">` +
    `<style:page-layout-properties ${pageLayoutProps}/>` +
    `</style:page-layout>` +
    `<style:page-layout style:name="BodyLayout">` +
    `<style:page-layout-properties ${pageLayoutProps}/>` +
    `<style:footer-style><style:header-footer-properties fo:min-height="6mm" fo:margin-top="4mm"/></style:footer-style>` +
    `</style:page-layout>` +
    `<style:style style:name="FooterCenter" style:family="paragraph">` +
    `<style:paragraph-properties fo:text-align="center"/>` +
    `</style:style>` +
    `</office:automatic-styles>` +
    `<office:master-styles>` +
    `<style:master-page style:name="FrontMatter" style:page-layout-name="FrontMatterLayout" style:next-style-name="FrontMatter"/>` +
    `<style:master-page style:name="Standard" style:page-layout-name="BodyLayout">` +
    `<style:footer><text:p text:style-name="FooterCenter"><text:page-number text:select-page="current">1</text:page-number></text:p></style:footer>` +
    `</style:master-page>` +
    `</office:master-styles>` +
    `</office:document-styles>`
  );
}
