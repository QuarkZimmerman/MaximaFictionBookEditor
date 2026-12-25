---
title: Drawing Areas, Cut Tools, and Area Properties
summary: Draw and manage Text, Notes, Image, and Ignored areas, cut or trim pages, set reading order, section titles, and languages.
keywords:
  - draw text area
  - notes area
  - image area
  - ignored area
  - vertical horizontal cut tool
  - reading order
  - section title
  - clear areas
---

## What it is {#what-it-is}

Layout areas tell Manual OCR what each region of a scan represents, in what order it should be read, and which language pack or trained font to use. Drawing Tools under `OCR -> Drawing Tools` (and the page toolbar) also include interactive vertical and horizontal cut guides for splitting spreads or trimming margins.

## How to use it {#how-to-use-it}

1. Choose a drawing tool from `OCR -> Drawing Tools` (or the toolbar) and drag across the page to create `Text`, `Notes`, `Image`, or `Ignored` areas.
2. Switch to `Select Area` to drag, resize, right-click, or inspect an area; adjust reading order with `Order ↑` / `Order ↓` (or context menu `Move Earlier` / `Move Later in Reading Order`).
3. Mark chapter headings with `Section Title` so FB2 generation starts a new `` `<section>` `` there, and choose a per-area language or trained font under `Lang:` (`Auto`, a specific pack, a project font, or `Multiple languages...`).
4. Pick `Vertical Cut Tool` or `Horizontal Cut Tool`, place the cut line on the scan, and choose `Split` (`L -> R`, `R -> L`, `Top -> Bottom`) or `Trim` (`Left`, `Right`, `Top`, `Bottom`), optionally applying to a scope.
5. Remove areas over the current page, selected pages, range, or whole project via `OCR -> Areas and Templates -> Clear Areas...`.

## Options {#options}

- **Select Area**: Selects, moves, resizes, and edits existing areas on the page canvas.
- **Draw Text / Notes Area**: Marks main body paragraphs (`Text`) or footnotes/endnotes (`Notes`) for OCR recognition and verification.
- **Draw Image / Ignored Area**: Marks illustrations (`Image`, optionally `Set as Cover`) or regions to skip (`Ignored`, such as running headers, footers, and page numbers).
- **Vertical / Horizontal Cut Tool**: Places an exact split or margin-trim guide on the page, with optional `Apply to Scope...`.
- **Section Title and Per-Area Language**: Starts a new FB2 section from a `Text` area and overrides the project default language or trained font for that area only.
- **Clear Areas...**: Deletes areas across a chosen page scope, prompting for confirmation if manually edited text would be lost.

## Tips {#tips}

- Areas are numbered `#1`, `#2`, etc. in reading order—verify numbering on multi-column pages before generating FB2.
- Drawing on a full-page `Cover` prompts before unsetting full-page Cover status so you never lose cover assignment by accident.
- Every area creation, move, property change, and clear action supports `Edit -> Undo`.
