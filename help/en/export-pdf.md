---
title: Exporting as PDF
summary: Export FB2 books to searchable, tagged archival PDF/A-2U with customizable page sizes, margins, embedded fonts, book styles, footnotes, and nested bookmarks.
keywords:
  - export pdf
  - pdf page size
  - pdf fonts margins
  - pdf/a-2u
  - pdf bookmarks footnotes
  - settings exports pdf
---

## What it is {#what-it-is}

**File -> Export -> Export as PDF...** prints the open FB2 book offline as a searchable, tagged **PDF/A-2U** file matching Preview's styling. It includes a cover page, printed-book title page, annotation page, book bodies with translated stylesheets, bottom-of-page footnotes, footer page numbers, nested bookmarks, and a closing revision history page.

## How to use it {#how-to-use-it}

1. Choose **File -> Export -> Export as PDF...**.
2. Pick a **Page size** and optionally check **Save in ZIP archive** in the Save dialog (or in the follow-up dialog if the system Save dialog omits extra controls).
3. Wait while pages compose and PDF/A-2U checks finish (click **Cancel** at any time to abort without writing a file).
4. Set global defaults and manage custom fonts in **Tools -> Settings... -> Exports -> PDF**.

## Options {#options}

- **Default page size**: Nine portrait sizes — ISO (**A4** default, **B5**, **A5**, **B6**, **A6**) and North American (**Legal**, **Letter**, **Executive**, **Statement**).
- **Text font & custom fonts**: Ships with **Noto Serif** (default), **Noto Sans**, and **DejaVu Sans Mono** (used for code). Click **Add font from file...** (TrueType/OpenType/TTC) or **Add installed font...** to store an embeddable copy in the editor's data folder (`user/fonts/` in portable mode), or **Remove** to delete an added font.
- **Text size & Margins**: Choose scaled presets (**Smaller**, **Standard**, **Larger**; **Narrow**, **Standard**, **Wide**) or **Custom** fixed values (`6`-`24 pt` and `5`-`50 mm`) that hold across all page sizes.
- **Structure, footers & text layer**: Places page numbers in the footer, footnotes at the bottom of the referencing page under a short rule, repeating header rows on split tables, and nested PDF bookmarks (Cover, Title page, Annotation, sections, Revision history). Auto-hyphenation is disabled intentionally so copied and searched words stay unbroken.
- **Save in ZIP archive**: Packages the PDF together with a companion `.fbd` metadata and cover file inside one `.zip`.

## Tips {#tips}

- Re-importing a Maxima-exported PDF restores the full FB2 book, description, stylesheets, and pictures cleanly.
- Fonts whose license forbids embedding are refused; characters absent from the chosen font fall back to a system font and are listed in the summary.
- Books exceeding 20,000 pages or 100,000 notes are refused before layout begins.
