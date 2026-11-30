/**
 * Feature 024 (T029; contracts/document-formats.md §2, data-model.md §6): Vitest unit tests for
 * ODT reversible round-trip:
 * - Untouched editor-exported ODT restores full FB2 description, stylesheets, blocks, notes,
 *   tables, and IDs (`mode === 'exact'`);
 * - Large metadata (>32 KB base64) chunks across `mfbe:roundtrip:chunks` + `mfbe:roundtrip:0..N-1`
 *   and reassembles cleanly;
 * - Externally modified ODT preserves external body edits while keeping embedded FB2 description
 *   and stylesheets (`mode === 'modified'`, `externallyModified` summary);
 * - Damaged `<meta:user-defined>` payload falls back cleanly to foreign ODT import
 *   (`mode === 'foreignFallback'`, `mfbeDamagedFallback` summary).
 */
import { describe, expect, it } from 'vitest';

import type { StagedDocxPicture } from '@/features/docx/export/docxDocumentBuilder';
import { buildOdtPackage } from '@/features/docx/export/odtDocumentBuilder';
import { assembleDocxToFb2Xml } from '@/features/docx/import/docxFb2Assembler';
import { parseOdtDocument, resolveOdtRoundtrip } from '@/features/docx/import/odtDocumentParser';
import {
  buildOdtRoundtripMetaXml,
  extractOdtRoundtripMeta,
  ODT_ROUNDTRIP_CHUNK_CHARS,
} from '@/features/docx/shared/odtRoundtripDigest';
import type { Document } from '@/model/document';

const TEMPLATE_XML =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">' +
  '<description><title-info><genre>prose_classic</genre><author><first-name/><last-name/></author>' +
  '<book-title/><lang>en</lang></title-info><document-info><author><nickname/></author>' +
  '<date value="2026-01-01">2026</date><id>tpl</id><version>1.0</version></document-info></description>' +
  '<body><section><p/></section></body></FictionBook>';

function makeRoundtripBook(): Document {
  return {
    modelVersion: 1,
    docId: 'rt-1',
    fileKind: 'fb2',
    sourceEncoding: 'utf-8',
    schemaHint: '2.1',
    stylesheets: [{ type: 'text/css', content: '.lead { font-style: italic; }' }],
    description: {
      titleInfo: {
        genres: [{ code: 'sf_history' }],
        authors: [
          {
            firstName: 'Jules',
            middleName: 'Gabriel',
            lastName: 'Verne',
            homePages: [],
            emails: [],
          },
        ],
        bookTitle: 'Around the ODT in 80 Days',
        annotation: {
          type: 'annotation',
          attrs: { nodeId: 'a1' },
          content: [
            {
              type: 'p',
              attrs: { nodeId: 'ap1' },
              content: [{ type: 'text', text: 'A grand journey.' }],
            },
          ],
        },
        keywords: 'travel, balloon',
        coverpage: [{ href: '#cov.jpg', alt: 'Balloon cover' }],
        lang: 'en',
        translators: [],
        sequences: [{ name: 'Voyages Extraordinaires', number: 11, children: [] }],
      },
      documentInfo: {
        authors: [{ nickname: 'mfbe-tester', homePages: [], emails: [] }],
        date: { text: '2026-11-29', value: '2026-11-29' },
        srcUrls: [],
        id: '33333333-4444-4555-8666-777777777777',
        version: '3.1',
        publishers: [],
      },
      customInfo: [{ infoType: 'edition', text: 'collector' }],
      outputs: [],
    },
    bodies: [
      {
        type: 'body',
        attrs: { nodeId: 'b1' },
        content: [
          {
            type: 'section',
            attrs: { nodeId: 's1', id: 'sec-one' },
            content: [
              {
                type: 'title',
                attrs: { nodeId: 't1' },
                content: [
                  {
                    type: 'p',
                    attrs: { nodeId: 'tp1' },
                    content: [{ type: 'text', text: 'London' }],
                  },
                ],
              },
              {
                type: 'epigraph',
                attrs: { nodeId: 'ep1' },
                content: [
                  {
                    type: 'p',
                    attrs: { nodeId: 'epp1' },
                    content: [{ type: 'text', text: 'Time is money.' }],
                  },
                  {
                    type: 'text-author',
                    attrs: { nodeId: 'epa1' },
                    content: [{ type: 'text', text: 'Phileas Fogg' }],
                  },
                ],
              },
              {
                type: 'p',
                attrs: { nodeId: 'p1', id: 'para-1', style: 'lead' },
                content: [
                  { type: 'text', text: 'Mr. Fogg departed ' },
                  { type: 'text', text: 'precisely', marks: [{ type: 'strong' }] },
                  {
                    type: 'text',
                    text: '[1]',
                    marks: [{ type: 'link', attrs: { href: '#fn1', type: 'note' } }],
                  },
                  { type: 'text', text: '.' },
                ],
              },
              {
                type: 'poem',
                attrs: { nodeId: 'pm1' },
                content: [
                  {
                    type: 'stanza',
                    attrs: { nodeId: 'st1' },
                    content: [
                      {
                        type: 'v',
                        attrs: { nodeId: 'v1' },
                        content: [{ type: 'text', text: 'Across the sea' }],
                      },
                      {
                        type: 'v',
                        attrs: { nodeId: 'v2' },
                        content: [{ type: 'text', text: 'By steam and sail' }],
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
        attrs: { nodeId: 'bn', name: 'notes' },
        content: [
          {
            type: 'section',
            attrs: { nodeId: 'ns1', id: 'fn1' },
            content: [
              {
                type: 'title',
                attrs: { nodeId: 'nt1' },
                content: [
                  { type: 'p', attrs: { nodeId: 'ntp1' }, content: [{ type: 'text', text: '1' }] },
                ],
              },
              {
                type: 'p',
                attrs: { nodeId: 'np1' },
                content: [{ type: 'text', text: 'At 8:45 PM sharp.' }],
              },
            ],
          },
        ],
      },
    ],
    binaries: [
      {
        id: 'cov.jpg',
        contentType: 'image/jpeg',
        size: 512,
        decodable: true,
        willConvert: false,
        referenceCount: 1,
      },
    ],
    extras: [],
  };
}

function makePictures(): Map<string, StagedDocxPicture> {
  return new Map([
    [
      'cov.jpg',
      {
        binaryId: 'cov.jpg',
        mediaName: 'Pictures/image1.jpg',
        contentType: 'image/jpeg',
        width: 600,
        height: 900,
        bytes: 512,
        sha256: 'deadbeef',
        converted: false,
      },
    ],
  ]);
}

describe('ODT reversible round-trip', () => {
  it('restores untouched editor-exported ODT in exact mode with description, stylesheets, epigraph, poem, and note', async () => {
    const built = await buildOdtPackage({
      document: makeRoundtripBook(),
      pictures: makePictures(),
      settings: { defaultFormat: 'odt' },
      fallbackTitle: 'fallback',
      appVersion: '0.0.16',
    });

    const contentXml = built.parts.find((p) => p.name === 'content.xml')!.content;
    const stylesXml = built.parts.find((p) => p.name === 'styles.xml')!.content;
    const metaXml = built.parts.find((p) => p.name === 'meta.xml')!.content;

    const roundtrip = await resolveOdtRoundtrip({ contentXml, metaXml });
    expect(roundtrip.mode).toBe('exact');
    expect(roundtrip.summary).toHaveLength(0);

    const parsed = parseOdtDocument({ contentXml, stylesXml, metaXml, roundtrip });
    const assembled = assembleDocxToFb2Xml(parsed, {
      templateXml: TEMPLATE_XML,
      fallbackTitle: 'fallback',
    });

    expect(assembled.useEmbeddedMeta).toBe(true);
    expect(assembled.fb2Xml).toContain('<book-title>Around the ODT in 80 Days</book-title>');
    expect(assembled.fb2Xml).toContain('<custom-info info-type="edition">collector</custom-info>');
    expect(assembled.fb2Xml).toContain('.lead { font-style: italic; }');
    expect(assembled.fb2Xml).toContain('<epigraph>');
    expect(assembled.fb2Xml).toContain('<text-author>Phileas Fogg</text-author>');
    expect(assembled.fb2Xml).toContain('<poem>');
    expect(assembled.fb2Xml).toContain('<v>Across the sea</v>');
    expect(assembled.fb2Xml).toContain('At 8:45 PM sharp.');
    expect(assembled.fb2Xml).toContain('id="sec-one"');
  });

  it('preserves external LibreOffice text edits in modified mode alongside embedded FB2 description', async () => {
    const built = await buildOdtPackage({
      document: makeRoundtripBook(),
      pictures: makePictures(),
      settings: { defaultFormat: 'odt' },
      fallbackTitle: 'fallback',
      appVersion: '0.0.16',
    });
    const contentXml = built.parts
      .find((p) => p.name === 'content.xml')!
      .content.replace('Across the sea', 'Across the edited ocean');
    const stylesXml = built.parts.find((p) => p.name === 'styles.xml')!.content;
    const metaXml = built.parts.find((p) => p.name === 'meta.xml')!.content;

    const roundtrip = await resolveOdtRoundtrip({ contentXml, metaXml });
    expect(roundtrip.mode).toBe('modified');
    expect(roundtrip.summary.some((s) => s.kind === 'externallyModified')).toBe(true);

    const parsed = parseOdtDocument({ contentXml, stylesXml, metaXml, roundtrip });
    const assembled = assembleDocxToFb2Xml(parsed, {
      templateXml: TEMPLATE_XML,
      fallbackTitle: 'fallback',
    });
    expect(assembled.useEmbeddedMeta).toBe(true);
    expect(assembled.fb2Xml).toContain('Across the edited ocean');
    expect(assembled.fb2Xml).toContain('<custom-info info-type="edition">collector</custom-info>');
  });

  it('chunks payloads larger than 32 KB across mfbe:roundtrip:0..N-1 and reassembles cleanly', () => {
    const bigPayload = 'A'.repeat(ODT_ROUNDTRIP_CHUNK_CHARS * 2 + 123);
    const metaXml =
      `<office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ` +
      `xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0"><office:meta>` +
      buildOdtRoundtripMetaXml({ body: 'b', notes: 'n', props: 'p' }, bigPayload) +
      `</office:meta></office:document-meta>`;

    expect(metaXml).toContain('meta:name="mfbe:roundtrip:chunks"');
    expect(metaXml).toContain('meta:name="mfbe:roundtrip:0"');
    expect(metaXml).toContain('meta:name="mfbe:roundtrip:1"');
    expect(metaXml).toContain('meta:name="mfbe:roundtrip:2"');

    const extracted = extractOdtRoundtripMeta(metaXml);
    expect(extracted).not.toBeNull();
    expect(extracted).not.toBe('damaged');
    if (extracted && extracted !== 'damaged') {
      expect(extracted.encodedPayload).toBe(bigPayload);
    }
  });

  it('falls back cleanly to foreign ODT import when round-trip payload is damaged', async () => {
    const built = await buildOdtPackage({
      document: makeRoundtripBook(),
      pictures: makePictures(),
      settings: { defaultFormat: 'odt' },
      fallbackTitle: 'fallback',
      appVersion: '0.0.16',
    });
    const contentXml = built.parts.find((p) => p.name === 'content.xml')!.content;
    const stylesXml = built.parts.find((p) => p.name === 'styles.xml')!.content;
    const damagedMeta = built.parts
      .find((p) => p.name === 'meta.xml')!
      .content.replace(
        /<meta:user-defined meta:name="mfbe:roundtrip"[^>]*>[^<]*<\/meta:user-defined>/,
        '<meta:user-defined meta:name="mfbe:roundtrip" meta:value-type="string">!!!CORRUPT!!!</meta:user-defined>',
      );

    const roundtrip = await resolveOdtRoundtrip({ contentXml, metaXml: damagedMeta });
    expect(roundtrip.mode).toBe('foreignFallback');
    expect(roundtrip.summary.some((s) => s.kind === 'mfbeDamagedFallback')).toBe(true);

    const parsed = parseOdtDocument({ contentXml, stylesXml, metaXml: damagedMeta, roundtrip });
    expect(parsed.core.title).toBe('Around the ODT in 80 Days');
  });
});
