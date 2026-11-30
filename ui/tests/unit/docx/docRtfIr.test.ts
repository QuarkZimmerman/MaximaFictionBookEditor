/**
 * Feature 024 (T025): Vitest unit tests for `documentIrMapper.ts` (`ParsedDocumentIr` JSON from
 * core `doc_reader.cpp` / `rtf_reader.cpp` -> `ParsedDocxDocument` -> FB2 2.1 XML assembly).
 */
import { describe, expect, it } from 'vitest';

import { assembleDocxToFb2Xml } from '@/features/docx/import/docxFb2Assembler';
import { DocxEmptyError } from '@/features/docx/import/docxOoxmlParser';
import { mapDocumentIrJson } from '@/features/docx/import/documentIrMapper';

const TEMPLATE_XML =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">' +
  '<description><title-info><genre>prose_classic</genre><author><first-name/><last-name/></author>' +
  '<book-title/><lang>en</lang></title-info><document-info><author><nickname/></author>' +
  '<date value="2026-01-01">2026</date><id>tpl</id><version>1.0</version></document-info></description>' +
  '<body><section><p/></section></body></FictionBook>';

describe('documentIrMapper', () => {
  it('maps ParsedDocumentIr JSON into ParsedDocxDocument and assembles clean FB2 2.1 XML', () => {
    const ir = {
      version: 1,
      sourceFormat: 'doc',
      core: {
        title: 'Converted DOC Book',
        creators: ['Taras Shevchenko'],
        description: 'Classic poem collection.',
        subjects: ['poetry'],
        keywords: 'kobzar',
        language: 'uk',
        created: '',
      },
      titleFallback: '',
      blocks: [
        {
          type: 'heading',
          level: 1,
          bookmarks: ['sec1'],
          inlines: [{ kind: 'text', text: 'Part One' }],
        },
        {
          type: 'paragraph',
          bookmarks: [],
          inlines: [
            { kind: 'text', text: 'Intro ' },
            { kind: 'text', text: 'bold', bold: true },
            { kind: 'noteRef', noteKey: 'fn_1' },
          ],
        },
        {
          type: 'image',
          bookmarks: [],
          mediaEntry: 'media/image1.jpg',
          alt: 'Illustration',
        },
        {
          type: 'table',
          bookmarks: [],
          rows: [
            {
              cells: [
                { header: true, colspan: 1, rowspan: 1, inlines: [{ kind: 'text', text: 'Key' }] },
                {
                  header: true,
                  colspan: 1,
                  rowspan: 1,
                  inlines: [{ kind: 'text', text: 'Value' }],
                },
              ],
            },
            {
              cells: [
                {
                  header: false,
                  colspan: 1,
                  rowspan: 1,
                  inlines: [{ kind: 'text', text: 'Year' }],
                },
                {
                  header: false,
                  colspan: 1,
                  rowspan: 1,
                  inlines: [{ kind: 'text', text: '1840' }],
                },
              ],
            },
          ],
        },
      ],
      notes: [
        {
          key: 'fn_1',
          source: 'footnote',
          label: '1',
          blocks: [
            {
              type: 'paragraph',
              bookmarks: [],
              inlines: [{ kind: 'text', text: 'First edition footnote.' }],
            },
          ],
        },
      ],
      neededImages: [
        {
          mediaEntry: 'media/image1.jpg',
          isSvg: false,
          suggestedBinaryId: 'image1.jpg',
          alt: 'Illustration',
        },
      ],
      coverMediaEntry: '',
      summary: [{ kind: 'droppedUnsupportedDrawings', detail: '1', count: 1 }],
    };

    const parsed = mapDocumentIrJson(JSON.stringify(ir));
    expect(parsed.core.title).toBe('Converted DOC Book');
    expect(parsed.neededImages.has('media/image1.jpg')).toBe(true);
    expect(parsed.summary).toHaveLength(1);

    const assembled = assembleDocxToFb2Xml(parsed, {
      templateXml: TEMPLATE_XML,
      fallbackTitle: 'fallback',
    });
    expect(assembled.fb2Xml).toContain('<book-title>Converted DOC Book</book-title>');
    expect(assembled.fb2Xml).toContain('<strong>bold</strong>');
    expect(assembled.fb2Xml).toContain('First edition footnote.');
    expect(assembled.fb2Xml).toContain('<table>');
    expect(assembled.fb2Xml).toContain('l:href="#image1.jpg"');
  });

  it('throws DocxEmptyError when IR has no blocks or images', () => {
    const emptyIr = {
      version: 1,
      sourceFormat: 'rtf',
      core: {},
      blocks: [{ type: 'empty-line', bookmarks: [] }],
      notes: [],
      neededImages: [],
      summary: [],
    };
    expect(() => mapDocumentIrJson(JSON.stringify(emptyIr))).toThrow(DocxEmptyError);
  });
});
