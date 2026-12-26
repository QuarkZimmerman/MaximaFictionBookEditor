---
title: Manual OCR Editor Overview
summary: Interactive offline OCR workspace and `.fb2ocr` projects for turning scanned books and PDFs into editable FB2 files.
keywords:
  - manual ocr
  - fb2ocr project
  - new ocr project
  - open ocr project
  - project ocr languages
  - tesseract offline
---

## What it is {#what-it-is}

Manual OCR Editor mode is a dedicated interactive workspace for converting scanned pages or PDFs into a clean FictionBook (FB2) document using offline Tesseract OCR. Your work is saved in a self-contained `.fb2ocr` project archive holding lossless PNG pages, non-destructive transforms, layout areas, recognized and edited text, custom trained fonts, book accuracy rules, and FB2 metadata.

## How to use it {#how-to-use-it}

1. Start a project via `File -> New -> Manual OCR Project...` to add images, folders, ZIP archives, or PDFs, or choose `File -> Import -> PDF File (Manual OCR)...` to open a PDF directly.
2. Reopen an existing `.fb2ocr` archive with `File -> Open OCR Project...` (or `File -> Open...`).
3. Navigate pages in the `Pages` sidebar (`View -> Pages`), prepare scans and draw areas in `View -> Page`, and fill in book metadata in `View -> Description`.
4. Open `OCR -> Recognition -> Project OCR Languages...` (or click the toolbar `Languages:` button) to choose automatic script detection or a fixed set of languages and trained fonts for all `Auto` areas.
5. Save progress anytime with `File -> Save`; when ready, build the final book with `OCR -> Generate FB2...`.

## Options {#options}

- **Page View**: Interactive page canvas for transforms, Scan Cleanup, area drawing, recognition, and the `Recognized Text` verification pane.
- **Description View**: Full FB2 metadata editor (`View -> Description`) stored inside the `.fb2ocr` archive and copied into the generated FB2 book.
- **Pages Sidebar**: Thumbnail list (`View -> Pages`) showing page numbers, status badges (`Cover`, `Ignored`, `Split`, `OCR`, `Edited`), and page actions.
- **Project OCR Languages**: Sets `Auto-detect script from enabled languages` or up to 4 prioritized language packs / trained project fonts inherited by `Auto` areas without altering already-recognized text.

## Tips {#tips}

- All OCR recognition runs strictly offline using local `.traineddata` packs managed under `Settings -> OCR`.
- Importing a folder or ZIP that contains a companion `.fbd` file offers to populate the project `Description` automatically.
- Keep your `.fb2ocr` archive even after generating FB2 so you can refine pages, retrain fonts, or regenerate the book later.
