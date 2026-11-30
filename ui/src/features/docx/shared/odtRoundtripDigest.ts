/**
 * Feature 024 (T027; PD2, contracts/document-formats.md §2, data-model.md §6):
 * ODT `<meta:user-defined>` round-trip codec and canonical SHA-256 content digest helper.
 * Pure string-based (zero DOM dependencies) so ODT export (UI & Batch Web Workers) and ODT import
 * compute identical digests regardless of insignificant XML formatting or LibreOffice style renames.
 */
import {
  decodeXmlEntities,
  DOCX_ROUNDTRIP_VERSION,
  escapeXmlText,
  sha256Hex,
  type DocxFrontMatterMarkers,
} from './docxRoundtripTypes';

export const ODT_ROUNDTRIP_CHUNK_CHARS = 32768;

export interface OdtRoundtripDigests {
  body: string;
  notes: string;
  props: string;
}

export interface ExtractedOdtRoundtripMeta {
  version: number;
  digests: OdtRoundtripDigests;
  encodedPayload: string;
}

function extractFrontMatterBookmarks(fm: DocxFrontMatterMarkers | undefined): {
  single: Set<string>;
  ranges: Map<string, string>;
} {
  const single = new Set<string>();
  const ranges = new Map<string, string>();
  if (!fm) return { single, ranges };
  if (fm.coverBookmark) single.add(fm.coverBookmark);
  if (fm.titleStartBookmark && fm.titleEndBookmark) {
    ranges.set(fm.titleStartBookmark, fm.titleEndBookmark);
  }
  if (fm.annotationStartBookmark && fm.annotationEndBookmark) {
    ranges.set(fm.annotationStartBookmark, fm.annotationEndBookmark);
  }
  if (fm.tocStartBookmark && fm.tocEndBookmark) {
    ranges.set(fm.tocStartBookmark, fm.tocEndBookmark);
  }
  if (fm.colophonStartBookmark && fm.colophonEndBookmark) {
    ranges.set(fm.colophonStartBookmark, fm.colophonEndBookmark);
  }
  return { single, ranges };
}

/** Normalizes one ODT paragraph/heading XML fragment into canonical digest text. */
function normalizeOdtBlockForDigest(xml: string): string {
  // Drop comments and tracked change metadata before extracting visible text, pictures, and notes.
  const cleaned = xml
    .replace(/<office:annotation\b[\s\S]*?<\/office:annotation>/g, '')
    .replace(/<text:note-citation\b[\s\S]*?<\/text:note-citation>/g, '');

  const tokens: string[] = [];
  const tokenRe =
    /<text:s(?:\s+text:c="(\d+)")?[^>]*\/>|<text:tab\b[^>]*\/>|<text:line-break\b[^>]*\/>|<draw:image\b[^>]*\bxlink:href="([^"]+)"[^>]*\/?>|<mfbe:noteref\s+id="([^"]+)"\/>|<[^>]+>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(cleaned)) !== null) {
    if (m[1] !== undefined) {
      const count = Math.max(1, Math.min(64, parseInt(m[1], 10) || 1));
      tokens.push(' '.repeat(count));
    } else if (m[0].startsWith('<text:s')) {
      tokens.push(' ');
    } else if (m[0].startsWith('<text:tab')) {
      tokens.push('\t');
    } else if (m[0].startsWith('<text:line-break')) {
      tokens.push('\n');
    } else if (m[2] !== undefined) {
      tokens.push(`[IMG:${decodeXmlEntities(m[2])}]`);
    } else if (m[3] !== undefined) {
      tokens.push(`[NOTE:${decodeXmlEntities(m[3])}]`);
    } else if (m[4] !== undefined) {
      tokens.push(decodeXmlEntities(m[4]));
    }
  }
  return tokens
    .join('')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Computes canonical SHA-256 digests (`body`, `notes`, `props`) over ODT `content.xml` and
 * `meta.xml` so unmodified editor-exported `.odt` files restore exact FB2 structure while any
 * external edit to body text, pictures, notes, or metadata is reliably detected.
 */
export async function computeOdtContentDigests(input: {
  contentXml: string;
  metaXml?: string;
  frontMatter?: DocxFrontMatterMarkers;
}): Promise<OdtRoundtripDigests> {
  const { single, ranges } = extractFrontMatterBookmarks(input.frontMatter);

  const textMatch = /<office:text\b[^>]*>([\s\S]*)<\/office:text>/i.exec(input.contentXml);
  let textInner = textMatch ? textMatch[1]! : input.contentXml;

  // Strip ODF tracked-changes registry (deleted content history) and generated TOC blocks so
  // LibreOffice TOC refresh never triggers false positives if body content is untouched.
  textInner = textInner
    .replace(/<text:tracked-changes\b[\s\S]*?<\/text:tracked-changes>/g, '')
    .replace(/<text:table-of-content\b[\s\S]*?<\/text:table-of-content>/g, '');

  // Extract inline `<text:note>` bodies into `noteLines` and substitute stable placeholders in the
  // outer paragraph stream so outer block regex never splits on nested `<text:p>` inside notes.
  const noteLines: string[] = [];
  let noteSeq = 0;
  const bodyWithoutNotes = textInner.replace(
    /<text:note\b([^>]*)>([\s\S]*?)<\/text:note>/g,
    (_whole, attrs: string, inner: string) => {
      noteSeq++;
      const idAttr = /\btext:id="([^"]+)"/.exec(attrs)?.[1] ?? `n${noteSeq}`;
      const bodyMatch = /<text:note-body\b[^>]*>([\s\S]*?)<\/text:note-body>/.exec(inner);
      const noteBodyXml = bodyMatch ? bodyMatch[1]! : inner;
      const innerLines: string[] = [];
      const pRe = /<text:[ph]\b[^>]*>[\s\S]*?<\/text:[ph]>|<text:[ph]\b[^>]*\/>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(noteBodyXml)) !== null) {
        const norm = normalizeOdtBlockForDigest(pm[0]);
        if (norm.length > 0) innerLines.push(norm);
      }
      noteLines.push(`${noteSeq}:${innerLines.join('|')}`);
      return `<mfbe:noteref id="${escapeXmlText(idAttr)}"/>`;
    },
  );

  // Walk outer paragraphs and headings, skipping export-generated front/back-matter bookmark spans.
  const blockRe = /<text:[ph]\b[^>]*>[\s\S]*?<\/text:[ph]>|<text:[ph]\b[^>]*\/>/g;
  const bmRe = /<text:bookmark(?:-start)?\b[^>]*\btext:name="([^"]+)"/g;
  const bodyLines: string[] = [];
  let skipUntilBookmark: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(bodyWithoutNotes)) !== null) {
    const pXml = m[0];
    const names: string[] = [];
    bmRe.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = bmRe.exec(pXml)) !== null) {
      names.push(decodeXmlEntities(bm[1]!));
    }

    let isSingleSkipped = false;
    for (const name of names) {
      if (single.has(name)) isSingleSkipped = true;
      const endTarget = ranges.get(name);
      if (endTarget) skipUntilBookmark = endTarget;
    }

    if (skipUntilBookmark !== null) {
      if (names.includes(skipUntilBookmark)) {
        skipUntilBookmark = null;
      }
      continue;
    }
    if (isSingleSkipped) continue;

    const norm = normalizeOdtBlockForDigest(pXml);
    if (norm.length > 0) bodyLines.push(norm);
  }

  const meta = input.metaXml ?? '';
  const metaField = (tag: string): string => {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
    const vals: string[] = [];
    let hit: RegExpExecArray | null;
    while ((hit = re.exec(meta)) !== null) {
      const cleaned = decodeXmlEntities(hit[1]!).replace(/\s+/g, ' ').trim();
      if (cleaned) vals.push(cleaned);
    }
    return vals.join(', ');
  };
  const propsCanonical = [
    metaField('dc:title'),
    metaField('dc:creator'),
    metaField('dc:description'),
    metaField('dc:subject'),
    metaField('meta:keyword'),
    metaField('dc:language'),
  ].join('\u001f');

  const [body, notes, props] = await Promise.all([
    sha256Hex(bodyLines.join('\n')),
    sha256Hex(noteLines.join('\n')),
    sha256Hex(propsCanonical),
  ]);
  return { body, notes, props };
}

/**
 * Serializes `MFBE` round-trip metadata as standard ODF `<meta:user-defined>` properties (PD2),
 * chunking base64 payloads larger than 32,768 characters across `mfbe:roundtrip:0..N-1`.
 */
export function buildOdtRoundtripMetaXml(
  digests: OdtRoundtripDigests,
  encodedPayload: string,
): string {
  const parts: string[] = [
    `<meta:user-defined meta:name="mfbe:version" meta:value-type="string">${DOCX_ROUNDTRIP_VERSION}</meta:user-defined>`,
    `<meta:user-defined meta:name="mfbe:digests" meta:value-type="string">${escapeXmlText(JSON.stringify(digests))}</meta:user-defined>`,
  ];
  if (encodedPayload.length <= ODT_ROUNDTRIP_CHUNK_CHARS) {
    parts.push(
      `<meta:user-defined meta:name="mfbe:roundtrip" meta:value-type="string">${escapeXmlText(encodedPayload)}</meta:user-defined>`,
    );
  } else {
    const chunkCount = Math.ceil(encodedPayload.length / ODT_ROUNDTRIP_CHUNK_CHARS);
    parts.push(
      `<meta:user-defined meta:name="mfbe:roundtrip:chunks" meta:value-type="string">${chunkCount}</meta:user-defined>`,
    );
    for (let i = 0; i < chunkCount; i++) {
      const slice = encodedPayload.slice(
        i * ODT_ROUNDTRIP_CHUNK_CHARS,
        (i + 1) * ODT_ROUNDTRIP_CHUNK_CHARS,
      );
      parts.push(
        `<meta:user-defined meta:name="mfbe:roundtrip:${i}" meta:value-type="string">${escapeXmlText(slice)}</meta:user-defined>`,
      );
    }
  }
  return parts.join('');
}

/**
 * Extracts `MFBE` round-trip metadata from `<meta:user-defined>` properties in `meta.xml`.
 * Returns `null` when absent (foreign ODT), or `'damaged'` when present but malformed.
 */
export function extractOdtRoundtripMeta(
  metaXml: string | undefined,
): ExtractedOdtRoundtripMeta | 'damaged' | null {
  if (!metaXml) return null;
  const props = new Map<string, string>();
  const re =
    /<meta:user-defined\b([^>]*)>([\s\S]*?)<\/meta:user-defined>|<meta:user-defined\b([^>]*)\/>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(metaXml)) !== null) {
    const attrs = m[1] ?? m[3] ?? '';
    const nameMatch = /\bmeta:name="([^"]+)"/.exec(attrs);
    if (!nameMatch) continue;
    const name = decodeXmlEntities(nameMatch[1]!);
    if (!name.startsWith('mfbe:')) continue;
    const val = m[2] !== undefined ? decodeXmlEntities(m[2]) : '';
    props.set(name, val);
  }

  if (props.size === 0) return null;

  const verRaw = props.get('mfbe:version')?.trim();
  const version = verRaw ? parseInt(verRaw, 10) : NaN;
  if (version !== DOCX_ROUNDTRIP_VERSION) return 'damaged';

  const digestsRaw = props.get('mfbe:digests');
  if (!digestsRaw) return 'damaged';
  let digests: OdtRoundtripDigests;
  try {
    const parsed = JSON.parse(digestsRaw) as Partial<OdtRoundtripDigests>;
    if (
      typeof parsed.body !== 'string' ||
      typeof parsed.notes !== 'string' ||
      typeof parsed.props !== 'string'
    ) {
      return 'damaged';
    }
    digests = { body: parsed.body, notes: parsed.notes, props: parsed.props };
  } catch {
    return 'damaged';
  }

  const single = props.get('mfbe:roundtrip');
  if (single !== undefined) {
    if (!single.trim()) return 'damaged';
    return { version, digests, encodedPayload: single.trim() };
  }

  const chunksRaw = props.get('mfbe:roundtrip:chunks')?.trim();
  const chunkCount = chunksRaw ? parseInt(chunksRaw, 10) : NaN;
  if (!Number.isInteger(chunkCount) || chunkCount <= 0 || chunkCount > 4096) {
    return 'damaged';
  }
  const assembled: string[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const part = props.get(`mfbe:roundtrip:${i}`);
    if (part === undefined) return 'damaged';
    assembled.push(part);
  }
  const encodedPayload = assembled.join('').trim();
  if (!encodedPayload) return 'damaged';
  return { version, digests, encodedPayload };
}
