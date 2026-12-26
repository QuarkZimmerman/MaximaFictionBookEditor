---
title: Importing EPUB, MOBI, Markdown, TXT, and Office Documents
summary: Convert EPUB, MOBI/AZW3, Markdown, plain TXT, and DOCX/DOC/ODT/RTF files (or ZIP archives) into new valid FB2 2.1 books, and configure Settings -> Imports.
keywords:
  - import epub
  - import mobi azw3
  - import markdown
  - import txt encoding
  - import docx odt rtf
  - settings imports
---

## What it is {#what-it-is}

The **File -> Import** submenu creates a new, unsaved FB2 2.1 document from non-FB2 book formats without modifying the source file or changing your recent files list. Because these formats are converted rather than edited natively, **File -> Open...** refuses standalone non-FB2 files and directs you to **File -> Import**.

## How to use it {#how-to-use-it}

1. Open **File -> Import** and choose **EPUB File...**, **MOBI File...**, **Markdown File...**, **TXT File...**, or **Document File...**.
2. Select a standalone file or a `.zip` archive (if an archive contains several books, pick which one to import).
3. Confirm unsaved changes if a book is open; watch the progress bar or click **Cancel** to abort without replacing the current book.
4. Review any summary notes about adjusted markup or skipped items, then save with **File -> Save As...**.

## Options {#options}

- **EPUB File...**: Imports EPUB 2.0-3.3 (plus OEB and DTBook) with metadata, chapters, TOC titles, footnotes, CSS stylesheets, MathML/SVG rasterization, and JPEG/PNG image conversion; DRM-protected books are refused.
- **MOBI File...**: Imports unencrypted MOBI 7, joint MOBI 7+KF8, `.azw3`, `.azw`, and `.prc` files; restores full FB2 fidelity for editor-made files and refuses DRM or KFX files.
- **Markdown File...**: Converts `.md`/`.markdown` headings, YAML frontmatter, footnotes (including superscript note blocks), tables, local/`data:` images, offline Mermaid diagrams, and `$...$`/`$$...$$` math formulas with automatic encoding detection.
- **TXT File...**: Detects BOM, UTF-8, or legacy encodings (prompting only if ambiguous), infers paragraphs, rejoins dictionary-verified hyphenated words, and restores Maxima TXT metadata headers and inline notes.
- **Document File...**: Imports `.docx`, `.doc` (Word 6.0-2003), `.odt`, and `.rtf` offline without Word or LibreOffice, mapping headings, inline formatting, notes, tables, and images cleanly while ignoring macros.
- **Settings -> Imports**: Opens per-format import defaults (**Tools -> Settings... -> Imports**). Currently configures **Use OCR** for PDF; other formats need no separate import settings yet.

## Tips {#tips}

- A companion `.fbd` file beside a foreign file or paired inside its `.zip` archive supplies complete FB2 description metadata and cover artwork automatically.
- Re-importing EPUB, MOBI, Markdown, TXT, or DOCX/ODT files exported by Maxima preserves description fields, stylesheets, named styles, and structure cleanly.
- To convert entire folders of books unattended, use **Tools -> Batch Converter...**.
