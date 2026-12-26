---
title: Description & Metadata Editor
summary: Edit FB2 book metadata, cover images, genres, and custom fields, or import descriptions across FB2, FBD Package, and Manual OCR modes.
keywords:
  - description
  - metadata
  - title info
  - cover page
  - import description
  - genres
  - custom info
---

## What it is {#what-it-is}

The Description view edits the FictionBook `<description>` metadata block through structured forms instead of raw XML. It works identically in FB2 editing mode, for the active book file in FBD Package mode, and for the target book metadata in Manual OCR mode.

## How to use it {#how-to-use-it}

1. Switch to the Description view via **View > Description** (`Alt+F1`) or the view switcher.
2. Fill in required **Title info** fields: book title, at least one author (first and last name, or nickname), at least one genre, language, and optional annotation, keywords, date, sequences, translators, and cover page.
3. Expand or add **Source Title Info** for translations, and update **Document Info**, **Publish Info**, and **Custom Info** as needed.
4. Click **Add cover...** (or **Choose...** beside a cover thumbnail) to assign a cover from the book's binary objects or an image file; in Manual OCR mode, the cover preview reflects the page or area marked as cover.
5. To reuse metadata from another book or `.fbd` file, choose **File > Import > Description from FictionBook file...**, tick the fields to copy, and click **Import**.

## Options {#options}

- **Title info**: Main work metadata, including book title, authors, genres, annotation, keywords, date, cover page, language, translators, and sequences.
- **Source Title Info**: Optional original-edition metadata for translated books, added or removed on demand.
- **Document Info**: Electronic document authors, program used, date, source URLs, source OCR, document ID (with a **new** UUID generator), version, and revision history.
- **Publish Info**: Print edition title, publisher, city, year, ISBN, and publisher sequences.
- **Custom Info**: Typed `<custom-info>` key-value records and **Other persons** roles (illustrator, editor, compiler, designer, commentator).
- **Binary objects**: Lists embedded images with size, dimensions, reference counts, natural-size preview, **Rename...**, and **Remove**.

## Tips {#tips}

- All entries in **Import description** start unticked so you control which fields and cover images overwrite existing values; one Undo reverts the import.
- Dates in non-ISO formats (such as `30.10.2026`) show a **Fix** button to convert them to `YYYY-MM-DD`, and persons with a first name but no last name show **Fix** to satisfy FB2 validation.
- Unknown genres display a **+** button (or **Add a genre of your own...** in the picker) to save them to `my.genres.tsv` so validation accepts them across sessions.
- Preserved `<output>` or unknown elements inside `<description>` are kept intact and can be edited in the Source view.
