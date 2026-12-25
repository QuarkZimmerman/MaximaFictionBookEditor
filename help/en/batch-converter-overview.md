---
title: Batch Converter Overview
summary: Convert entire folders between FB2 and EPUB, MOBI, PDF, TXT, Markdown, or DOCX in one unattended modal run.
keywords:
  - batch converter
  - bulk conversion
  - folder convert
  - export fb2
  - import to fb2
  - conversion report
---

## What it is {#what-it-is}

The Batch Converter (`Tools -> Batch Converter...`) converts folders of books in bulk in two directions: **From FB2** (exporting `.fb2` and `.fb2.zip` files to EPUB, MOBI, PDF, TXT, Markdown, or DOCX) and **To FB2** (importing EPUB, MOBI, PDF, TXT, Markdown, and Word/ODT/RTF documents, including books inside ZIP archives).

Once started, a batch run executes strictly modally and non-interactively with live progress counters and a final filterable report.

## How to use it {#how-to-use-it}

1. Open `Tools -> Batch Converter...` from the main menu.
2. Choose **From FB2** (and a target format) or **To FB2** (and one or more import formats, or **All supported formats**).
3. Select the **Source folder** and either a **Destination folder** or **In-place conversion**.
4. Adjust any folder, naming, ZIP, repair, parallel, or PDF OCR options, then click **Start**.
5. Monitor live scanning and per-worker progress; click **Cancel** at any time to stop scheduling new files and abort active conversions.
6. After completion, inspect the summary counters and filterable issue list, click **Save report...** to save a UTF-8 `.txt` report, or click **New batch** to run another job.

## Options {#options}

- **Direction (`From FB2` / `To FB2`)**: Switches between exporting FB2 libraries to another format and importing other formats into FB2.
- **Live Progress & `Cancel`**: Displays overall percentage, active worker stages, and running totals (`Converted`, `Fixed`, `Skipped`, `Failed`); the dialog stays locked until the run finishes or cancels cleanly.
- **Report Filters (`All`, `Failed`, `Skipped`, `Fixed`, `OCR`)**: Narrow the final report list to inspect errors, skipped files, in-memory XML repairs, or PDFs processed with OCR.
- **`Save report...`**: Exports a complete UTF-8 text report including settings, totals, failure/skip reasons, memory repairs, OCR details, and per-book warnings.

## Tips {#tips}

- Source files are never modified on disk, even when **Fix broken XML in memory** is enabled.
- Output paths that match the book currently open in the editor are skipped automatically to prevent overwriting your active file.
- Batch Converter settings persist automatically between sessions without changing global `Settings -> Exports`.
