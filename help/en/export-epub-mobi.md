---
title: Exporting as EPUB and MOBI / KF8
summary: Export FB2 books to W3C-valid EPUB 3.3 with full-screen SVG covers and styles, or to Kindle MOBI 7 / KF8 (.mobi, .azw3) with configurable TOC, series, and footnotes.
keywords:
  - export epub
  - export mobi azw3
  - kf8 kindle
  - svg cover
  - epubcheck validation
  - settings exports mobi
---

## What it is {#what-it-is}

**File -> Export -> Export as EPUB...** creates an EPUB 3.3 e-book validated against W3C EPUBCheck rules, while **File -> Export -> Export as MOBI...** builds an unencrypted Kindle/Mobipocket file (joint MOBI 7 + KF8, classic MOBI 7, or standalone KF8 `.azw3`). Both run completely offline and support clean round-trip re-import.

## How to use it {#how-to-use-it}

1. To write an EPUB, choose **File -> Export -> Export as EPUB...** and pick the destination `.epub` file.
2. To write a Kindle file, choose **File -> Export -> Export as MOBI...**, select the target **Format** and optional **Save in ZIP archive**, and save.
3. Configure default MOBI export behavior under **Tools -> Settings... -> Exports -> MOBI** (**Settings -> Exports -> EPUB** currently needs no options).
4. Review the completion notice for any auto-filled missing metadata (such as title or language) or omitted invalid pictures.

## Options {#options}

- **EPUB 3.3 layout and cover**: Generates a full-screen aspect-preserving SVG cover page (`preserveAspectRatio="xMidYMid meet"`), title page, split chapters, translated FB2 stylesheets and named styles, notes with back-links, revision history colophon, EPUB 3 nav + legacy NCX TOC, and accessibility metadata.
- **MOBI Format**: Choose **MOBI 7 + KF8 (joint .mobi)** (default, widest compatibility with shared pictures), **MOBI 7 (.mobi)** for legacy readers, or **KF8 (.azw3)** for modern Kindles with CSS stylesheet translation.
- **Table of contents & Open book at (MOBI)**: Always writes a native reader navigation index; sets the inline HTML TOC to **After title page** (default), **At the end**, or **None**, and opens the book at **Title page** or **Start of main text**.
- **Series in reader title (MOBI)**: Formats the library shelf title as **Series and number** (`Series #3 — Title`), **Number before title** (`3_Title`), or **Off** without altering the title page or round-trip title.
- **Pop-up footnotes (KF8) & ZIP (MOBI)**: Enables Kindle pop-up footnotes in KF8/joint files (MOBI 7 always jumps to the end); **Save in ZIP archive** packs the MOBI/AZW3 alongside a companion `.fbd` descriptor.

## Tips {#tips}

- Cover images are written through native e-reader cover metadata rather than duplicated inline in body text; MOBI automatically converts covers to baseline JPEG with shelf thumbnails.
- Re-importing an editor-exported EPUB or MOBI/KF8 restores your FB2 metadata, stylesheets, named styles, notes, and structure cleanly.
