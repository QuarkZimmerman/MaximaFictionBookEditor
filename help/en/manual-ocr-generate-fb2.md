---
title: Generating an FB2 Book from a Manual OCR Project
summary: Assemble pages, text, notes, illustrations, cover, and Description metadata into an editable FB2 book.
keywords:
  - generate fb2
  - assemble fb2 book
  - rejoin hyphenated words
  - merge split paragraphs
  - ocr to fb2
  - cover and metadata
---

## What it is {#what-it-is}

`Generate FB2` compiles your Manual OCR project into a standard, schema-valid FB2 2.1 document. It assembles non-ignored pages in reading order—mapping `Title (Level 1–3)` into nested sections, `Subtitle`, `Cite`, `Epigraph`, `Poem`, and inline Bold/Italic/Sup/Sub formatting alongside `Notes`, `Image` binaries, `Description` metadata, and the Cover image.

## How to use it {#how-to-use-it}

1. Verify your book's title, author, language, and other metadata in `View -> Description`, and ensure your Cover page or Cover `Image` area is set if desired.
2. Open `OCR -> Generate FB2...` (or click `Generate FB2...` on the toolbar). If the `.fb2ocr` project has unsaved edits, save when prompted so your work is preserved.
3. Review the readiness summary in `Generate FB2 Document`: included pages, text and notes area counts, image areas, Cover status, and how many unrecognized areas will be recognized automatically on the fly.
4. Choose hyphen-rejoining and paragraph-merging options, then click `Generate FB2`.
5. When generation finishes, the editor opens the resulting FB2 book in FB2 Editor mode where you can validate (`File -> Validate`), polish structure, save, or export.

## Options {#options}

- **Readiness Summary**: Displays counts of `Included pages`, `Text areas` and `notes`, `Image areas`, `Areas to recognize during generation`, and `Cover` assignment before building.
- **Rejoin hyphenated words across lines and pages**: Automatically joins words split by end-of-line or end-of-page hyphens into whole words.
- **Merge split paragraphs across page boundaries**: Connects consecutive `Body` paragraphs across pages while preserving inline formatting and keeping non-body roles separate.
- **Link superscript footnote numbers**: Automatically links unambiguous same-page superscript numbers (`<sup>1</sup>`) to matching `Notes` entries; uncheck to keep plain superscript numbers (e.g. mathematical exponents).

## Tips {#tips}

- Generating FB2 does not delete or alter your `.fb2ocr` project—save the `.fb2ocr` file first so you can return later to adjust areas or re-run OCR.
- Pages marked `Ignored` are omitted, `Title (Level 1–3)` areas build nested `` `<section>` `` hierarchy, and a mid-section `Epigraph` safely degrades to `` `<cite>` `` with a summary warning so FB2 2.1 stays valid.
- If `Areas to recognize during generation` is higher than expected, cancel and run `Recognize Pages...` first so you can proofread uncertain words before assembly.
