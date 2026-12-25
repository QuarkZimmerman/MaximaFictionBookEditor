/**
 * Feature 012 (T019; D5, D8-D12; contracts/epub-export.md §3-§4): the pages, notes, contents and
 * legacy parts of an exported book, and the export's own check of its result (D4, FR-005).
 */
import { describe, expect, it } from 'vitest';

import { buildEpub, PAGE_LIMIT, verifyEpub } from '@/features/epub/export/build';
import type { PlacedPicture } from '@/features/epub/export/render';
import type { BodyNode, Document } from '@/model/document';

import { fakeDocument } from '../../features/testUtils';

let next = 0;
const id = (): string => `t${++next}`;
const p = (text: string, marks?: unknown[]): unknown => ({
  type: 'p',
  attrs: { nodeId: id() },
  content: [{ type: 'text', text, ...(marks ? { marks } : {}) }],
});
const title = (...lines: string[]): unknown => ({
  type: 'title',
  attrs: { nodeId: id() },
  content: lines.map((line) => p(line)),
});

function book(sections: unknown[], notes?: unknown[]): Document {
  const document = fakeDocument();
  document.description.documentInfo.id = '5b0e8a52-3c1d-4f6e-9a7b-2c8d4e6f8a10';
  document.description.titleInfo.coverpage = [{ href: '#cover' }];
  document.bodies = [
    { type: 'body', attrs: { nodeId: id() }, content: sections } as unknown as BodyNode,
  ];
  if (notes) {
    document.bodies.push({
      type: 'body',
      attrs: { nodeId: id(), name: 'notes' },
      content: notes,
    } as unknown as BodyNode);
  }
  return document;
}

const pictures = new Map<string, PlacedPicture>([
  ['cover', { name: 'EPUB/images/cover.jpg', mediaType: 'image/jpeg' }],
  ['pic', { name: 'EPUB/images/pic.png', mediaType: 'image/png' }],
]);

function build(document: Document) {
  return buildEpub({
    document,
    pictures,
    modified: new Date('2026-11-10T00:00:00Z'),
    fallbackTitle: 'F',
  });
}

function textOf(files: { name: string; text: string }[], name: string): string {
  return files.find((file) => file.name === name)?.text ?? '';
}

describe('the EPUB pages', () => {
  it('write every FB2 element in its form, pictures with captions, notes as footnotes', () => {
    const document = book(
      [
        {
          type: 'section',
          attrs: { nodeId: id(), id: 'ch1' },
          content: [
            title('Chapter One', 'second line'),
            { type: 'epigraph', attrs: { nodeId: id() }, content: [p('An epigraph.')] },
            {
              type: 'image',
              attrs: { nodeId: id(), href: '#pic', alt: 'Alt', title: 'The caption' },
            },
            p('A note', [{ type: 'link', attrs: { href: '#n1', type: 'note' } }]),
            p('To two', [{ type: 'link', attrs: { href: '#ch2' } }]),
            p('Nowhere', [{ type: 'link', attrs: { href: '#missing' } }]),
            p('Web', [{ type: 'link', attrs: { href: 'https://www.google.com' } }]),
            { type: 'subtitle', attrs: { nodeId: id() }, content: [{ type: 'text', text: 'Sub' }] },
            { type: 'cite', attrs: { nodeId: id() }, content: [p('Quoted.')] },
            {
              type: 'poem',
              attrs: { nodeId: id() },
              content: [
                {
                  type: 'stanza',
                  attrs: { nodeId: id() },
                  content: [
                    {
                      type: 'v',
                      attrs: { nodeId: id() },
                      content: [{ type: 'text', text: 'Verse' }],
                    },
                  ],
                },
              ],
            },
            {
              type: 'table',
              attrs: { nodeId: id() },
              content: [
                {
                  type: 'tr',
                  attrs: { nodeId: id() },
                  content: [
                    {
                      type: 'td',
                      attrs: { nodeId: id(), colspan: 2, align: 'center' },
                      content: [{ type: 'text', text: 'Wide' }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'section',
          attrs: { nodeId: id(), id: 'ch2' },
          content: [title('Chapter Two'), p('Last.')],
        },
      ],
      [
        {
          type: 'section',
          attrs: { nodeId: id(), id: 'n1' },
          content: [title('1'), p('The note.')],
        },
      ],
    );
    const built = build(document);
    const first = textOf(built.files, 'EPUB/text/0001.xhtml');
    expect(first).toContain('<h1 class="fb2-title">Chapter One<br/>second line</h1>');
    expect(first).toContain('class="fb2-epigraph" epub:type="epigraph"');
    expect(first).toContain(
      '<figure class="fb2-image"><img src="../images/pic.png" alt="Alt"/><figcaption>The caption</figcaption></figure>',
    );
    expect(first).toMatch(/<a epub:type="noteref" id="ref1" href="notes\.xhtml#n1">A note<\/a>/);
    expect(first).toContain('<a href="0002.xhtml#ch2">To two</a>');
    expect(first).toContain('<p>Nowhere</p>');
    expect(first).toContain('<a href="https://www.google.com">Web</a>');
    expect(first).toContain('<p class="fb2-subtitle">Sub</p>');
    expect(first).toContain('<blockquote class="fb2-cite">');
    expect(first).toContain('<p class="fb2-v">Verse</p>');
    expect(first).toContain('<td colspan="2" class="fb2-align-center">Wide</td>');
    const notes = textOf(built.files, 'EPUB/text/notes.xhtml');
    expect(notes).toContain('<aside id="n1" class="fb2-note" epub:type="footnote">');
    expect(notes).toContain('<a href="0001.xhtml#ref1">\u21a9</a>');
    expect(built.summary).toContainEqual({ kind: 'linkAsText', detail: '#missing' });
    expect(built.counts).toMatchObject({ notes: 1, tables: 1 });
    expect(textOf(built.files, 'EPUB/text/cover.xhtml')).toContain(
      '<img src="../images/cover.jpg" alt="Cover"/>',
    );
    expect(
      verifyEpub(
        built.files,
        [...pictures.values()].map((picture) => picture.name),
      ),
    ).toEqual([]);
  });

  it('give the contents, the landmarks, the NCX and the guide (D5, D8, D9)', () => {
    const built = build(
      book([
        {
          type: 'section',
          attrs: { nodeId: id() },
          content: [
            title('One'),
            { type: 'section', attrs: { nodeId: id() }, content: [title('One.1'), p('x')] },
          ],
        },
        { type: 'section', attrs: { nodeId: id() }, content: [title('Two'), p('y')] },
      ]),
    );
    const nav = textOf(built.files, 'EPUB/nav.xhtml');
    expect(nav).toMatch(
      /<li><a href="text\/0001\.xhtml#s1">One<\/a><ol><li><a href="text\/0001\.xhtml#s2">One\.1<\/a><\/li><\/ol><\/li>/,
    );
    expect(nav).toContain('<a epub:type="cover" href="text/cover.xhtml">Cover</a>');
    expect(nav).toContain('<a epub:type="bodymatter" href="text/0001.xhtml">Start</a>');
    const ncx = textOf(built.files, 'EPUB/toc.ncx');
    expect(ncx).toContain(
      '<meta name="dtb:uid" content="urn:uuid:5b0e8a52-3c1d-4f6e-9a7b-2c8d4e6f8a10"/>',
    );
    expect(ncx).toContain('<meta name="dtb:depth" content="2"/>');
    const opf = textOf(built.files, 'EPUB/package.opf');
    expect(opf).toContain('<spine toc="ncx">');
    expect(opf).toContain('<reference type="cover"');
    expect(opf).toContain('<reference type="title-page"');
    expect(opf).toContain('<reference type="text" title="Start" href="text/0001.xhtml"/>');
  });

  it('divide a page larger than the limit between its blocks, marking the continuation (D5)', () => {
    const paragraphs = Array.from({ length: 700 }, (_, n) => p(`${n} ${'word '.repeat(100)}`));
    const built = build(
      book([{ type: 'section', attrs: { nodeId: id() }, content: [title('Long'), ...paragraphs] }]),
    );
    const pages = built.files.filter((file) => /^EPUB\/text\/\d{4}\.xhtml$/.test(file.name));
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages)
      expect(new TextEncoder().encode(page.text).length).toBeLessThan(PAGE_LIMIT + 2000);
    expect(pages[1]!.text).toContain('class="fb2-section fb-continued"');
    expect(
      verifyEpub(
        built.files,
        [...pictures.values()].map((picture) => picture.name),
      ),
    ).toEqual([]);
  });

  it('finds a fault in a result the export would not write (FR-005)', () => {
    const built = build(
      book([{ type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('x')] }]),
    );
    const broken = built.files.map((file) =>
      file.name === 'EPUB/text/0001.xhtml'
        ? { ...file, text: file.text.replace('</body>', '<a href="9999.xhtml">x</a></body>') }
        : file,
    );
    expect(
      verifyEpub(
        broken,
        [...pictures.values()].map((picture) => picture.name),
      ),
    ).toEqual(['EPUB/text/0001.xhtml: 9999.xhtml names no file of the EPUB']);
  });

  it('writes a closing colophon page for documentInfo.history and omits it from mfbe:fb2-description', () => {
    const withHistory = book([
      { type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('Body text.')] },
    ]);
    withHistory.description.documentInfo.version = '2.1';
    withHistory.description.documentInfo.history = {
      type: 'annotation',
      attrs: { nodeId: id() },
      content: [
        {
          type: 'p',
          attrs: { nodeId: id() },
          content: [{ type: 'text', text: 'v2.1 corrected typos' }],
        },
      ],
    };
    const built = build(withHistory);
    const historyPage = textOf(built.files, 'EPUB/text/history.xhtml');
    expect(historyPage).toContain('class="fb2-history-page" epub:type="colophon"');
    expect(historyPage).toContain('<p class="fb2-doc-version">Version 2.1</p>');
    expect(historyPage).toContain('<div class="fb2-history"><p>v2.1 corrected typos</p></div>');

    const opf = textOf(built.files, 'EPUB/package.opf');
    expect(opf).toContain('<item id="p-history" href="text/history.xhtml"');
    expect(opf).toContain('<itemref idref="p-history"/>');
    expect(opf).toContain(
      '<reference type="colophon" title="Revision history" href="text/history.xhtml"/>',
    );
    // Spine places history.xhtml at the very end.
    expect(opf.indexOf('<itemref idref="p-0001"/>')).toBeLessThan(
      opf.indexOf('<itemref idref="p-history"/>'),
    );
    // Private mfbe:fb2-description omits history so it is not duplicated.
    const mfbeMatch = opf.match(/property="mfbe:fb2-description">([^<]+)<\/meta>/);
    expect(mfbeMatch).not.toBeNull();
    const decodedMfbe = JSON.parse(
      mfbeMatch![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&'),
    ) as { documentInfo: { history?: unknown } };
    expect(decodedMfbe.documentInfo.history).toBeUndefined();

    const nav = textOf(built.files, 'EPUB/nav.xhtml');
    expect(nav).toContain('<a href="text/history.xhtml#fb2-history">Revision history</a>');
    expect(nav).toContain('<a epub:type="colophon" href="text/history.xhtml">Revision history</a>');
    expect(
      verifyEpub(
        built.files,
        [...pictures.values()].map((picture) => picture.name),
      ),
    ).toEqual([]);

    // Without documentInfo.history, no history.xhtml page is emitted.
    const withoutHistory = build(
      book([{ type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('x')] }]),
    );
    expect(textOf(withoutHistory.files, 'EPUB/text/history.xhtml')).toBe('');
  });

  it('renders portrait and landscape raster covers in a full-screen zero-margin SVG wrapper with OPF properties="svg"', () => {
    const portraitPics = new Map<string, PlacedPicture>([
      [
        'cover',
        { name: 'EPUB/images/cover.jpg', mediaType: 'image/jpeg', width: 800, height: 1216 },
      ],
    ]);
    const portraitDoc = book([
      { type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('Body.')] },
    ]);
    const portraitBuilt = buildEpub({
      document: portraitDoc,
      pictures: portraitPics,
      modified: new Date('2026-11-10T00:00:00Z'),
      fallbackTitle: 'F',
    });
    const portraitCover = textOf(portraitBuilt.files, 'EPUB/text/cover.xhtml');
    expect(portraitCover).not.toContain('../style.css');
    expect(portraitCover).not.toContain('<link rel="stylesheet"');
    expect(portraitCover).toContain('<style type="text/css">');
    expect(portraitCover).toContain('@page { margin: 0; padding: 0; }');
    expect(portraitCover).toContain(
      '<div class="fb2-cover" epub:type="cover">' +
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"' +
        ' version="1.1" width="100%" height="100%" viewBox="0 0 800 1216"' +
        ' preserveAspectRatio="xMidYMid meet" role="img" aria-label="Cover">' +
        '<image width="800" height="1216" xlink:href="../images/cover.jpg"/></svg></div>',
    );
    const portraitOpf = textOf(portraitBuilt.files, 'EPUB/package.opf');
    expect(portraitOpf).toContain(
      '<item id="p-cover" href="text/cover.xhtml" media-type="application/xhtml+xml" properties="svg"/>',
    );
    expect(verifyEpub(portraitBuilt.files, ['EPUB/images/cover.jpg'])).toEqual([]);

    // Landscape cover dimensions can also come from Document.binaries metadata when omitted on PlacedPicture.
    const landscapeDoc = book([
      { type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('Body.')] },
    ]);
    landscapeDoc.binaries = [
      {
        id: 'cover',
        contentType: 'image/png',
        size: 1024,
        width: 1200,
        height: 800,
        decodable: true,
        willConvert: false,
        referenceCount: 1,
      },
    ];
    const landscapePics = new Map<string, PlacedPicture>([
      ['cover', { name: 'EPUB/images/cover.png', mediaType: 'image/png' }],
    ]);
    const landscapeBuilt = buildEpub({
      document: landscapeDoc,
      pictures: landscapePics,
      modified: new Date('2026-11-10T00:00:00Z'),
      fallbackTitle: 'F',
    });
    const landscapeCover = textOf(landscapeBuilt.files, 'EPUB/text/cover.xhtml');
    expect(landscapeCover).not.toContain('../style.css');
    expect(landscapeCover).toContain('viewBox="0 0 1200 800"');
    expect(landscapeCover).toContain(
      '<image width="1200" height="800" xlink:href="../images/cover.png"/>',
    );
    expect(textOf(landscapeBuilt.files, 'EPUB/package.opf')).toContain(
      '<item id="p-cover" href="text/cover.xhtml" media-type="application/xhtml+xml" properties="svg"/>',
    );
    expect(verifyEpub(landscapeBuilt.files, ['EPUB/images/cover.png'])).toEqual([]);
  });

  it('falls back to <img> without OPF properties="svg" when cover dimensions are unavailable or vector', () => {
    for (const coverPic of [
      { name: 'EPUB/images/cover.jpg', mediaType: 'image/jpeg' },
      { name: 'EPUB/images/cover.svg', mediaType: 'image/svg+xml', width: 800, height: 1200 },
    ] satisfies PlacedPicture[]) {
      const built = buildEpub({
        document: book([
          { type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('Body.')] },
        ]),
        pictures: new Map([['cover', coverPic]]),
        modified: new Date('2026-11-10T00:00:00Z'),
        fallbackTitle: 'F',
      });
      const cover = textOf(built.files, 'EPUB/text/cover.xhtml');
      expect(cover).not.toContain('../style.css');
      expect(cover).toContain('<style type="text/css">');
      expect(cover).toContain('@page { margin: 0; padding: 0; }');
      expect(cover).not.toContain('<svg');
      expect(cover).toContain(
        `<div class="fb2-cover" epub:type="cover"><img src="../images/${coverPic.name.split('/').pop()}" alt="Cover"/></div>`,
      );
      const opf = textOf(built.files, 'EPUB/package.opf');
      expect(opf).toContain(
        '<item id="p-cover" href="text/cover.xhtml" media-type="application/xhtml+xml"/>',
      );
      expect(opf).not.toContain('properties="svg"');
      expect(verifyEpub(built.files, [coverPic.name])).toEqual([]);
    }
  });

  it('catches a broken xlink:href target in verifyEpub()', () => {
    const built = buildEpub({
      document: book([
        { type: 'section', attrs: { nodeId: id() }, content: [title('One'), p('Body.')] },
      ]),
      pictures: new Map([
        [
          'cover',
          { name: 'EPUB/images/cover.jpg', mediaType: 'image/jpeg', width: 800, height: 1216 },
        ],
      ]),
      modified: new Date('2026-11-10T00:00:00Z'),
      fallbackTitle: 'F',
    });
    const broken = built.files.map((file) =>
      file.name === 'EPUB/text/cover.xhtml'
        ? {
            ...file,
            text: file.text.replace(
              'xlink:href="../images/cover.jpg"',
              'xlink:href="../images/missing.jpg"',
            ),
          }
        : file,
    );
    expect(verifyEpub(broken, ['EPUB/images/cover.jpg'])).toEqual([
      'EPUB/text/cover.xhtml: ../images/missing.jpg names no file of the EPUB',
    ]);
  });
});
