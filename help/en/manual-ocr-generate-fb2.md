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

`Generate FB2` compiles your Manual OCR project into a standard, editable FictionBook (`.fb2`) document. It combines all non-ignored pages in order—assembling `Text` areas (splitting chapters on `Section Title` areas), `Notes` areas into FB2 notes, `Image` areas as embedded binaries, the `Description` metadata, and the assigned Cover image.

## How to use it {#how-to-use-it}

1. Verify your book's title, author, language, and other metadata in `View -> Description`, and ensure your Cover page or Cover `Image` area is set if desired.
2. Open `OCR -> Generate FB2...` (or click `Generate FB2...` on the toolbar). If the `.fb2ocr` project has unsaved edits, save when prompted so your work is preserved.
3. Review the readiness summary in `Generate FB2 Document`: included pages, text and notes area counts, image areas, Cover status, and how many unrecognized areas will be recognized automatically on the fly.
4. Choose hyphen-rejoining and paragraph-merging options, then click `Generate FB2`.
5. When generation finishes, the editor opens the resulting FB2 book in FB2 Editor mode where you can validate (`File -> Validate`), polish structure, save, or export.

## Options {#options}

- **Readiness Summary**: Displays counts of `Included pages`, `Text areas` and `notes`, `Image areas`, `Areas to recognize during generation`, and `Cover` assignment before building.
- **Rejoin hyphenated words across lines and pages**: Automatically joins words split by end-of-line or end-of-page hyphens into whole words.
- **Merge split paragraphs across page boundaries**: Connects paragraphs that continue smoothly from the bottom of one page onto the top of the next page.

## Tips {#tips}

- Generating FB2 does not delete or alter your `.fb2ocr` project—save the `.fb2ocr` file first so you can return later to adjust areas or re-run OCR.
- Pages marked `Ignored` are omitted completely, and `Text` areas flagged as `Section Title` start fresh FB2 `` `<section>` `` elements.
- If `Areas to recognize during generation` is higher than expected, cancel and run `Recognize Pages...` first so you can proofread uncertain words before assembly.
