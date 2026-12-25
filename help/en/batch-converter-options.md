---
title: Batch Converter Options & Naming Patterns
summary: Configure folders, ZIP output, XML repair, parallel workers, PDF OCR, custom filename patterns, and per-format export overrides.
keywords:
  - batch options
  - naming pattern
  - transliteration
  - parallel workers
  - pdf ocr batch
  - export settings override
  - zip output
---

## What it is {#what-it-is}

Batch Converter options control where books are read and written, how output filenames are constructed from book metadata, whether scanned PDFs run offline OCR, how many worker threads convert in parallel, and which per-format export overrides apply to batch runs.

## How to use it {#how-to-use-it}

1. In `Tools -> Batch Converter...`, pick your **Source folder** and toggle **Include subfolders** if your library is nested.
2. Choose **Destination folder** (optionally enabling **Keep folder tree structure**) or tick **In-place conversion** to save beside each input file.
3. Under **Output file naming**, keep **Keep source file name** or select **Custom pattern**, enter placeholders such as `%a% - %t%` or `%t% by %a% - %s% (%sn%)`, and choose **Transliteration**.
4. For **From FB2**, click **Export settings...** to override format-specific options (PDF, MOBI, TXT, Markdown, DOCX) for Batch Converter only.
5. For **To FB2** with PDF selected, configure **PDF OCR** (`Use OCR for scanned or image-based PDFs`, **Auto-detect language**, and installed **OCR languages**).
6. Set **Save output in ZIP archive**, **Fix broken XML in memory**, **Overwrite existing files**, and **Parallel conversion** before clicking **Start**.

## Options {#options}

- **Folders (`Include subfolders`, `In-place conversion`, `Keep folder tree structure`)**: Control recursive scanning, writing beside source files, or recreating the subfolder hierarchy in the destination folder.
- **Overwrite & ZIP (`Overwrite existing files`, `Save output in ZIP archive`)**: Replace existing targets instead of skipping them, and wrap each output file in a `.zip` archive (not used for EPUB, which is already a ZIP).
- **Repair & Parallel (`Fix broken XML in memory`, `Parallel conversion`, `Threads`)**: Repairs broken FB2 XML in memory without touching source files (or skips broken files when off) and converts multiple books simultaneously up to CPU cores minus 1.
- **PDF OCR**: Enables unattended offline OCR on scanned or image-based PDFs using selected installed language packs and optional language auto-detection.
- **Output File Naming & Transliteration**: Supports `%t%` (title), `%a%` (authors), `%s%` (series), `%sn%` (series number), `%l%` (language), and `%st%` (subtitle), plus `Auto`, `No transliteration`, or `Transliterate` to ASCII Latin.
- **`Export settings...`**: Opens batch-only overrides for PDF, MOBI, TXT, Markdown, and DOCX without modifying global `Settings -> Exports`.

## Tips {#tips}

- Empty metadata fields and dangling brackets or separators in a custom naming pattern are cleaned up automatically; if all tokens are empty, the source filename is used.
- OS-forbidden filename characters (`\ / : * ? " < > |`) are blocked in patterns and sanitized automatically.
- Leave **Overwrite existing files** unchecked on a retry run to convert only newly added or previously failed books.
