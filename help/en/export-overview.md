---
title: Exporting Books and Export Defaults
summary: Export the open FB2 book to EPUB, PDF, MOBI/KF8, Markdown, TXT, or DOCX/ODT without changing the source book, and configure defaults in Settings -> Exports.
keywords:
  - export book
  - settings exports
  - export defaults
  - per-document export options
  - save in zip archive
  - export formats
---

## What it is {#what-it-is}

The **File -> Export** submenu writes a standalone copy of the open FB2 book in EPUB, PDF, MOBI/KF8, Markdown, TXT, or Document (DOCX/ODT) format. Exporting never modifies the open book, does not count as a save, and leaves Recent Files and Open/Save As folders untouched.

## How to use it {#how-to-use-it}

1. Open **File -> Export** and select the target format (**Export as EPUB...**, **Export as PDF...**, **Export as MOBI...**, **Export as Markdown...**, **Export as Markdown ZIP...**, **Export as TXT...**, or **Export as Document...**).
2. If the book has FB2 validation errors, confirm whether to continue before the Save dialog opens (**No** cancels without choosing a file).
3. Adjust any format options in the Save dialog (or in the compact follow-up options dialog on systems whose native Save dialog does not show extra controls).
4. Monitor progress or click **Cancel** to abort without writing a file, and open **Tools -> Settings... -> Exports** to set global defaults.

## Options {#options}

- **Format selector (Settings -> Exports)**: Switches among six format subtabs: **PDF**, **EPUB**, **Markdown**, **TXT**, **MOBI**, and **Document** (**EPUB** currently has no format-specific settings).
- **Global defaults vs per-document memory**: **Settings -> Exports** controls the initial options for a book's first export. Any choice you change in an export dialog stays remembered for that open book until another book opens or the editor closes, without altering your saved global settings.
- **Save in ZIP archive**: Available in PDF, MOBI, TXT, and Document exports to bundle the exported file together with a companion `.fbd` file holding full FB2 description metadata and cover images.
- **Reset and Reset all**: Each format subtab displays the built-in default beside every option with individual **Reset** buttons and a **Reset all** button.

## Tips {#tips}

- Unsaved edits in both Body view and Source view are included in every export automatically.
- Export modules load lazily on first use, so unused formats add no startup overhead.
- To convert whole folders of FB2 books unattended with independent format settings, use **Tools -> Batch Converter...**.
