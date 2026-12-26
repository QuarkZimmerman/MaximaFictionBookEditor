---
title: Exporting as Markdown, TXT, and DOCX / ODT
summary: Export FB2 books to single-file Markdown or Markdown ZIP with images, plain TXT with encoding and metadata controls, and standalone DOCX or ODT documents.
keywords:
  - export markdown zip
  - export txt encoding
  - export docx odt
  - image placeholders
  - settings exports txt
  - settings exports docx
---

## What it is {#what-it-is}

Maxima exports FB2 books offline to three text and office workflows: **Markdown** (single `.md` file or `.zip` bundle with an `images/` folder), plain **TXT** with configurable encodings and round-trip metadata, and **Document** (`.docx` for Microsoft Word or `.odt` for LibreOffice Writer) without requiring any external office suite.

## How to use it {#how-to-use-it}

1. Open **File -> Export** and select **Export as Markdown...**, **Export as Markdown ZIP...**, **Export as TXT...**, or **Export as Document...**.
2. Choose per-export options in the Save dialog (or the follow-up options window): **Include pictures** (Markdown), **Encoding** / **Byte-order mark** (TXT), file type `.docx` vs `.odt` and **Page size** (Document), plus **Save in ZIP archive** where offered.
3. Configure global defaults in **Tools -> Settings... -> Exports** under **Markdown**, **TXT**, or **Document**.
4. Review the completion summary for any substituted characters, omitted items, or size notes.

## Options {#options}

- **Markdown & Markdown ZIP (Settings -> Exports -> Markdown)**: Writes a YAML metadata header, title page, headings, notes, tables, and `<span class="...">` named styles. Single-file export respects **Include pictures** (embedding JPEGs <= 0.7 MB); **Export as Markdown ZIP...** writes original images into `images/`.
- **TXT (Settings -> Exports -> TXT)**: Writes one paragraph per line (`CR LF`), inline notes, and a closing English metadata block for round-trip import. Configures **Encoding** (**Always UTF-8** or per-language defaults across 29 encodings), **Byte-order mark in UTF-8 files**, **Image placeholders** (**Always**, **Only with title or alternative text**, or **None**), and **Save in ZIP archive** (TXT + FBD).
- **Document — DOCX & ODT (Settings -> Exports -> Document)**: Outputs cover, title page, annotation, clickable native **Table of contents** (**After title page**, **At the end**, or **None**), native **Footnotes** or **Endnotes**, translated FB2 styles, footer page numbers, and images. Configures **Default format** (`DOCX` or `ODT`), 9 page sizes, **Margins** (`Narrow`/`Standard`/`Wide`/`Custom` mm), **Font family** (9 curated fonts or **Custom...**), **Text size** (`10`-`14 pt`), and **Save in ZIP archive** (Document + FBD).

## Tips {#tips}

- If a single-file Markdown export exceeds 128 MB, use **Export as Markdown ZIP...** so it can be imported back cleanly.
- Editor-exported Markdown, TXT, DOCX, and ODT files carry round-trip metadata; editing an exported DOCX/ODT in Word or LibreOffice preserves your text edits on re-import alongside saved FB2 metadata.
