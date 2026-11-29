/**
 * Feature 024 (T015; contracts/document-formats.md §1–§2): Vitest unit tests for ODT 1.2 export
 * (`odtDocumentBuilder.ts`): 9 page sizes & margins in `mm`, `FrontMatter` vs `Standard` master
 * pages with centered `<text:page-number>` footer, pre-populated clickable `<text:table-of-content>`,
 * headings 1–6, tables with horizontal/vertical spans & `<table:covered-table-cell/>`, native
 * `<text:note>` footnotes/endnotes + closing unreferenced Notes, CSS mapping, exact-match leading
 * cover suppression, Dublin Core `meta.xml` + `<meta:user-defined>` round-trip properties, and
 * `META-INF/manifest.xml`.
 */
import { describe, expect, it } from 'vitest';

import type { StagedDocxPicture } from '@/features/docx/export/docxDocumentBuilder';
import { buildOdtPackage } from '@/features/docx/export/odtDocumentBuilder';
import {
  computeOdtContentDigests,
  extractOdtRoundtripMeta,
} from '@/features/docx/shared/odtRoundtripDigest';
import { PDF_PAGE_SIZES } from '@/features/pdf/pageSizes';
import type { Document } from '@/model/document';

function makeRichBook(overrides: Partial<Document> = {}): Document {
  return {
    modelVersion: 1,
    docId: 'doc-odt-1',
    fileKind: 'fb2',
    sourceEncoding: 'utf-8',
    schemaHint: '2.1',
    stylesheets: [
      {
        type: 'text/css',
        content: '.accent { color: #b22222; font-weight: bold; } p { text-indent: 12pt; }',
      },
      {
        type: 'text/xsl',
        content: '<xsl:stylesheet/>',
      },
    ],
    description: {
      titleInfo: {
        genres: [{ code: 'sf' }],
        authors: [{ firstName: 'Ada', lastName: 'Lovelace', homePages: [], emails: [] }],
        bookTitle: 'The ODT Analytical Book',
        annotation: {
          type: 'annotation',
          attrs: { nodeId: 'ann-1' },
          content: [
            {
              type: 'p',
              attrs: { nodeId: 'ann-p1' },
              content: [{ type: 'text', text: 'A concise ODT book annotation.' }],
            },
          ],
        },
        keywords: 'engines, opendocument',
        coverpage: [{ href: '#cover.jpg', alt: 'Book cover' }],
        lang: 'en',
        translators: [],
        sequences: [{ name: 'Engines', number: 2, children: [] }],
      },
      documentInfo: {
        authors: [{ nickname: 'editor', homePages: [], emails: [] }],
        date: { text: '2026-11-29', value: '2026-11-29' },
        srcUrls: [],
        id: '22222222-3333-4444-8555-666666666666',
        version: '2.0',
        history: {
          type: 'annotation',
          attrs: { nodeId: 'hist-1' },
          content: [
            {
              type: 'p',
              attrs: { nodeId: 'hist-p1' },
              content: [{ type: 'text', text: 'ODT edition prepared.' }],
            },
          ],
        },
        publishers: [],
      },
      publishInfo: {
        publisher: 'Maxima Press',
        city: 'Kyiv',
        year: '2026',
        sequences: [],
      },
      customInfo: [],
      outputs: [],
    },
    bodies: [
      {
        type: 'body',
        attrs: { nodeId: 'body-1' },
        content: [
          {
            type: 'image',
            attrs: { nodeId: 'lead-cov', href: '#cover.jpg', alt: 'Duplicate leading cover' },
          },
          {
            type: 'section',
            attrs: { nodeId: 'sec-1', id: 'ch1' },
            content: [
              {
                type: 'title',
                attrs: { nodeId: 't-1' },
                content: [
                  {
                    type: 'p',
                    attrs: { nodeId: 'tp-1' },
                    content: [{ type: 'text', text: 'Chapter One' }],
                  },
                ],
              },
              {
                type: 'p',
                attrs: { nodeId: 'p-1', style: 'accent' },
                content: [
                  { type: 'text', text: 'Hello ' },
                  { type: 'text', text: 'bold', marks: [{ type: 'strong' }] },
                  { type: 'text', text: ' world' },
                  {
                    type: 'text',
                    text: '[1]',
                    marks: [{ type: 'link', attrs: { href: '#n1', type: 'note' } }],
                  },
                  { type: 'text', text: '.' },
                ],
              },
              {
                type: 'image',
                attrs: {
                  nodeId: 'fig-1',
                  href: '#fig1.png',
                  alt: 'Engine diagram',
                  title: 'Figure 1: Analytical Engine',
                },
              },
              {
                type: 'table',
                attrs: { nodeId: 'tbl-1', id: 't1' },
                content: [
                  {
                    type: 'tr',
                    attrs: { nodeId: 'tr-1' },
                    content: [
                      {
                        type: 'th',
                        attrs: { nodeId: 'th-1', colspan: 2 },
                        content: [{ type: 'text', text: 'Merged Header' }],
                      },
                    ],
                  },
                  {
                    type: 'tr',
                    attrs: { nodeId: 'tr-2' },
                    content: [
                      {
                        type: 'td',
                        attrs: { nodeId: 'td-1', rowspan: 2 },
                        content: [{ type: 'text', text: 'Tall Cell' }],
                      },
                      {
                        type: 'td',
                        attrs: { nodeId: 'td-2', align: 'right' },
                        content: [{ type: 'text', text: 'Row 1' }],
                      },
                    ],
                  },
                  {
                    type: 'tr',
                    attrs: { nodeId: 'tr-3' },
                    content: [
                      {
                        type: 'td',
                        attrs: { nodeId: 'td-3' },
                        content: [{ type: 'text', text: 'Row 2' }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'body',
        attrs: { nodeId: 'body-notes', name: 'notes' },
        content: [
          {
            type: 'section',
            attrs: { nodeId: 'note-1', id: 'n1' },
            content: [
              {
                type: 'title',
                attrs: { nodeId: 'nt-1' },
                content: [
                  { type: 'p', attrs: { nodeId: 'ntp-1' }, content: [{ type: 'text', text: '1' }] },
                ],
              },
              {
                type: 'p',
                attrs: { nodeId: 'np-1' },
                content: [{ type: 'text', text: 'Referenced footnote body.' }],
              },
            ],
          },
          {
            type: 'section',
            attrs: { nodeId: 'note-2', id: 'n2' },
            content: [
              {
                type: 'title',
                attrs: { nodeId: 'nt-2' },
                content: [
                  { type: 'p', attrs: { nodeId: 'ntp-2' }, content: [{ type: 'text', text: '2' }] },
                ],
              },
              {
                type: 'p',
                attrs: { nodeId: 'np-2' },
                content: [{ type: 'text', text: 'Unreferenced closing note.' }],
              },
            ],
          },
        ],
      },
    ],
    binaries: [
      {
        id: 'cover.jpg',
        contentType: 'image/jpeg',
        size: 1024,
        decodable: true,
        willConvert: false,
        referenceCount: 2,
      },
      {
        id: 'fig1.png',
        contentType: 'image/png',
        size: 512,
        decodable: true,
        willConvert: false,
        referenceCount: 1,
      },
    ],
    extras: [],
    ...overrides,
  };
}

function makePictures(): Map<string, StagedDocxPicture> {
  return new Map([
    [
      'cover.jpg',
      {
        binaryId: 'cover.jpg',
        mediaName: 'Pictures/image1.jpg',
        contentType: 'image/jpeg',
        width: 800,
        height: 1200,
        bytes: 1024,
        sha256: 'aaaa1111',
        converted: false,
      },
    ],
    [
      'fig1.png',
      {
        binaryId: 'fig1.png',
        mediaName: 'Pictures/image2.png',
        contentType: 'image/png',
        width: 600,
        height: 400,
        bytes: 512,
        sha256: 'bbbb2222',
        converted: false,
      },
    ],
  ]);
}

describe('odtDocumentBuilder', () => {
  it('generates valid ODF 1.2 manifest, meta, styles, and content with full DOCX parity', async () => {
    const res = await buildOdtPackage({
      document: makeRichBook(),
      pictures: makePictures(),
      settings: {
        defaultFormat: 'odt',
        defaultPageSize: 'a5',
        margins: 'custom',
        customMargin: 15,
        fontFamily: 'custom',
        customFontFamily: 'Palatino',
        textSizePt: 11,
        tocPlacement: 'afterTitle',
        notesPlacement: 'footnotes',
      },
      fallbackTitle: 'Fallback',
      appVersion: '0.0.16',
    });

    const part = (name: string) => res.parts.find((p) => p.name === name)?.content ?? '';
    const manifest = part('META-INF/manifest.xml');
    const meta = part('meta.xml');
    const styles = part('styles.xml');
    const content = part('content.xml');

    // Manifest lists root MIME, core XML files, and Pictures/* entries.
    expect(manifest).toContain('application/vnd.oasis.opendocument.text');
    expect(manifest).toContain('manifest:full-path="content.xml"');
    expect(manifest).toContain('manifest:full-path="styles.xml"');
    expect(manifest).toContain('manifest:full-path="meta.xml"');
    expect(manifest).toContain('manifest:full-path="Pictures/image1.jpg"');
    expect(manifest).toContain('manifest:full-path="Pictures/image2.png"');

    // Page size (A5 = 148.08mm x 209.80mm) & 15mm margins + FrontMatter/Standard master pages.
    expect(styles).toContain('fo:margin-top="15.00mm"');
    expect(styles).toContain('style:name="FrontMatter"');
    expect(styles).toContain('style:name="Standard" style:page-layout-name="BodyLayout"');
    expect(styles).toContain('<text:page-number text:select-page="current">1</text:page-number>');
    expect(styles).toContain('style:font-name="Palatino"');
    expect(styles).toContain('fo:font-size="11pt"');
    // CSS translation emits custom paragraph/text style and reports non-CSS stylesheet.
    expect(styles).toContain('style:name="MfbeStyle_1"');
    expect(styles).toContain('fo:color="#B22222"');
    expect(res.summary.some((s) => s.kind === 'nonCssStylesheet')).toBe(true);

    // Content has pre-populated clickable TOC, headings, native footnote, unreferenced Notes, table spans, and deduped leading cover.
    expect(content).toContain('<text:table-of-content');
    expect(content).toContain('xlink:href="#id_ch1"');
    expect(content).toContain('text:outline-level="1"');
    expect(content).toContain('style:parent-style-name="Heading_20_1"');
    expect(content).toContain('Chapter One');
    expect(content).toContain('text:note-class="footnote"');
    expect(content).toContain('Referenced footnote body.');
    expect(content).toContain('Unreferenced closing note.');
    expect(content).toContain('table:number-columns-spanned="2"');
    expect(content).toContain('table:number-rows-spanned="2"');
    expect(content).toContain('<table:covered-table-cell/>');
    expect(content).toContain('Figure 1: Analytical Engine');
    // Exact-match leading cover image is suppressed (only 1 reference to Pictures/image1.jpg on cover page).
    expect(content.match(/Pictures\/image1\.jpg/g)).toHaveLength(1);
    expect(res.counts).toEqual({ sections: 1, pictures: 2, tables: 1, notes: 2 });

    // Dublin Core + `<meta:user-defined>` round-trip metadata with verifiable matching digests.
    expect(meta).toContain('<dc:title>The ODT Analytical Book</dc:title>');
    expect(meta).toContain('<dc:creator>Ada Lovelace</dc:creator>');
    expect(meta).toContain('<dc:language>en</dc:language>');
    const extracted = extractOdtRoundtripMeta(meta);
    expect(extracted).not.toBeNull();
    expect(extracted).not.toBe('damaged');
    if (extracted && extracted !== 'damaged') {
      const recomputed = await computeOdtContentDigests({
        contentXml: content,
        metaXml: meta,
        frontMatter: {
          coverBookmark: 'mfbe_fm_cover',
          titleStartBookmark: 'mfbe_fm_title_s',
          titleEndBookmark: 'mfbe_fm_title_e',
          annotationStartBookmark: 'mfbe_fm_annot_s',
          annotationEndBookmark: 'mfbe_fm_annot_e',
          tocStartBookmark: 'mfbe_fm_toc_s',
          tocEndBookmark: 'mfbe_fm_toc_e',
          colophonStartBookmark: 'mfbe_fm_col_s',
          colophonEndBookmark: 'mfbe_fm_col_e',
        },
      });
      expect(recomputed).toEqual(extracted.digests);
    }
  });

  it('supports endnotes placement and all 9 standard page sizes', async () => {
    for (const ps of PDF_PAGE_SIZES) {
      const res = await buildOdtPackage({
        document: makeRichBook(),
        pictures: makePictures(),
        settings: {
          defaultFormat: 'odt',
          defaultPageSize: ps.id,
          notesPlacement: 'endnotes',
          tocPlacement: 'none',
        },
        fallbackTitle: 'Fallback',
        appVersion: '0.0.16',
      });
      const styles = res.parts.find((p) => p.name === 'styles.xml')?.content ?? '';
      const content = res.parts.find((p) => p.name === 'content.xml')?.content ?? '';
      const expectedW = `${(ps.widthIn * 25.4).toFixed(2)}mm`;
      expect(styles, ps.id).toContain(`fo:page-width="${expectedW}"`);
      expect(content, ps.id).toContain('text:note-class="endnote"');
      expect(content, ps.id).not.toContain('<text:table-of-content');
    }
  });

  it('deduplicates XML attributes when FB2 CSS overrides built-in paragraph or text properties', async () => {
    const res = await buildOdtPackage({
      document: makeRichBook({
        stylesheets: [
          {
            type: 'text/css',
            content: 'p { text-indent: 1.5em; text-align: left; } cite { font-style: normal; }',
          },
        ],
      }),
      pictures: makePictures(),
      settings: { defaultFormat: 'odt' },
      fallbackTitle: 'Fallback',
      appVersion: '0.0.16',
    });
    const styles = res.parts.find((p) => p.name === 'styles.xml')?.content ?? '';
    const standardStyle = /<style:style style:name="Standard"[\s\S]*?<\/style:style>/.exec(
      styles,
    )?.[0];
    expect(standardStyle).toBeTruthy();
    expect(standardStyle!.match(/fo:text-indent=/g)).toHaveLength(1);
    expect(standardStyle!.match(/fo:text-align=/g)).toHaveLength(1);
    expect(standardStyle).toContain('fo:text-align="left"');
    const citeStyle = /<style:style style:name="Quotations"[\s\S]*?<\/style:style>/.exec(
      styles,
    )?.[0];
    expect(citeStyle).toBeTruthy();
    expect(citeStyle!.match(/fo:font-style=/g)).toHaveLength(1);
    expect(citeStyle).toContain('fo:font-style="normal"');
  });
});
