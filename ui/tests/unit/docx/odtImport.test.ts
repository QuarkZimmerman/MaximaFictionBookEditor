/**
 * Feature 024 (T025): Vitest unit tests for foreign ODT parsing (`odtDocumentParser.ts`):
 * explicit `<text:h>` headings only (no heuristic splitting on styled paragraphs), style parent
 * inheritance, lists, tables with spans & nested table flattening, `<text:note>` footnotes/endnotes,
 * bookmarks & links, tracked deletions/comments, MathML -> plain text, SVG paired raster fallback,
 * and `Title` style fallback.
 */
import { describe, expect, it } from 'vitest';

import { assembleDocxToFb2Xml } from '@/features/docx/import/docxFb2Assembler';
import { DocxEmptyError } from '@/features/docx/import/docxOoxmlParser';
import { parseOdtDocument } from '@/features/docx/import/odtDocumentParser';

const TEMPLATE_XML =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">' +
  '<description><title-info><genre>prose_classic</genre><author><first-name/><last-name/></author>' +
  '<book-title/><lang>en</lang></title-info><document-info><author><nickname/></author>' +
  '<date value="2026-01-01">2026</date><id>tpl</id><version>1.0</version></document-info></description>' +
  '<body><section><p/></section></body></FictionBook>';

describe('odtDocumentParser (foreign ODT)', () => {
  it('parses explicit headings, inline styles, lists, tables/nested tables, notes, MathML, SVG fallback, and tracked changes', () => {
    const stylesXml = `<?xml version="1.0" encoding="UTF-8"?>
      <office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
        xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
        xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0">
        <office:styles>
          <style:style style:name="BaseBold" style:family="text">
            <style:text-properties fo:font-weight="bold"/>
          </style:style>
          <style:style style:name="ChildBoldItalic" style:family="text" style:parent-style-name="BaseBold">
            <style:text-properties fo:font-style="italic"/>
          </style:style>
          <style:style style:name="BigCentered" style:family="paragraph">
            <style:paragraph-properties fo:text-align="center"/>
            <style:text-properties fo:font-size="24pt" fo:font-weight="bold"/>
          </style:style>
          <style:style style:name="Title" style:display-name="Title" style:family="paragraph"/>
        </office:styles>
        <office:master-styles>
          <style:master-page style:name="Standard">
            <style:footer><text:p xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">Page 1</text:p></style:footer>
          </style:master-page>
        </office:master-styles>
      </office:document-styles>`;

    const contentXml = `<?xml version="1.0" encoding="UTF-8"?>
      <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
        xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
        xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
        xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
        xmlns:xlink="http://www.w3.org/1999/xlink"
        xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"
        xmlns:math="http://www.w3.org/1998/Math/MathML">
        <office:body><office:text>
          <text:tracked-changes>
            <text:changed-region text:id="ct1"><text:deletion><text:p>Deleted prose</text:p></text:deletion></text:changed-region>
          </text:tracked-changes>
          <text:p text:style-name="Title">Fallback Book Title</text:p>
          <text:p text:style-name="BigCentered">Styled Non-Heading Paragraph</text:p>
          <text:h text:outline-level="1"><text:bookmark text:name="ch1"/>Chapter One</text:h>
          <text:p>Inherited <text:span text:style-name="ChildBoldItalic">strong em</text:span><office:annotation><text:p>Drop me</text:p></office:annotation>
            <text:note text:note-class="footnote"><text:note-citation>1</text:note-citation><text:note-body><text:p>Footnote text.</text:p></text:note-body></text:note>
            <draw:frame><draw:object><math:math><math:mi>x</math:mi><math:mo>+</math:mo><math:mn>1</math:mn></math:math></draw:object></draw:frame>
          </text:p>
          <text:list><text:list-item><text:p>List item A</text:p></text:list-item></text:list>
          <text:p><draw:frame><draw:image xlink:href="Pictures/vec.svg"/><draw:image xlink:href="Pictures/vec.png"/><svg:desc>Raster preferred</svg:desc></draw:frame></text:p>
          <table:table>
            <table:table-header-rows><table:table-row><table:table-cell><text:p>Header</text:p></table:table-cell></table:table-row></table:table-header-rows>
            <table:table-row><table:table-cell><text:p>Outer</text:p><table:table><table:table-row><table:table-cell><text:p>Nested cell</text:p></table:table-cell></table:table-row></table:table></table:table-cell></table:table-row>
          </table:table>
        </office:text></office:body>
      </office:document-content>`;

    const parsed = parseOdtDocument({
      contentXml,
      stylesXml,
      metaXml: '',
      roundtrip: { mode: 'foreign', payload: null, summary: [] },
    });

    expect(parsed.titleFallback).toBe('Fallback Book Title');
    // Clarify Q3: BigCentered paragraph is NOT promoted to a heading; only `<text:h>` is a heading.
    const headings = parsed.blocks.filter((b) => b.type === 'heading');
    expect(headings).toHaveLength(1);
    expect(headings[0]!.level).toBe(1);

    // Inherited bold + italic text span, MathML extracted as plain text, footnote linked.
    const bodyPara = parsed.blocks.find((b) =>
      b.inlines?.some((s) => s.text?.includes('strong em')),
    );
    expect(bodyPara).toBeTruthy();
    const styledSeg = bodyPara!.inlines!.find((s) => s.text === 'strong em');
    expect(styledSeg?.bold).toBe(true);
    expect(styledSeg?.italic).toBe(true);
    expect(bodyPara!.inlines!.some((s) => s.text?.includes('x + 1'))).toBe(true);
    expect(bodyPara!.inlines!.some((s) => s.kind === 'noteRef')).toBe(true);

    // SVG paired with PNG prefers PNG raster directly (isSvg=false).
    const imgBlock = parsed.blocks.find((b) => b.type === 'image');
    expect(imgBlock?.mediaEntry).toBe('Pictures/vec.png');
    expect(imgBlock?.isSvg).toBe(false);

    // Nested table flattened & summary populated.
    expect(parsed.summary.some((s) => s.kind === 'skippedDeletions')).toBe(true);
    expect(parsed.summary.some((s) => s.kind === 'skippedComments')).toBe(true);
    expect(parsed.summary.some((s) => s.kind === 'equationsAsText')).toBe(true);
    expect(parsed.summary.some((s) => s.kind === 'flattenedNestedTables')).toBe(true);
    expect(parsed.summary.some((s) => s.kind === 'droppedHeadersFooters')).toBe(true);

    const assembled = assembleDocxToFb2Xml(parsed, {
      templateXml: TEMPLATE_XML,
      fallbackTitle: 'untitled',
    });
    expect(assembled.fb2Xml).toContain('<book-title>Fallback Book Title</book-title>');
    expect(assembled.fb2Xml).toContain('<strong><emphasis>strong em</emphasis></strong>');
    expect(assembled.fb2Xml).toContain('Nested cell');
    expect(assembled.fb2Xml).toContain('Footnote text.');
  });

  it('throws DocxEmptyError for an ODT with no text, tables, or images', () => {
    const emptyXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
      '<office:body><office:text><text:p/></office:text></office:body></office:document-content>';
    expect(() =>
      parseOdtDocument({
        contentXml: emptyXml,
        roundtrip: { mode: 'foreign', payload: null, summary: [] },
      }),
    ).toThrow(DocxEmptyError);
  });
});
