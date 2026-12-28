---
title: Drawing Areas, Cut Tools, and Area Properties
summary: Draw and manage Text, Image, and Ignored areas, cut or trim pages, set reading order, block roles (including Note), and languages.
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

1. Choose a drawing tool from `OCR -> Drawing Tools` (or the toolbar) and drag across the page to create `Text`, `Image`, or `Ignored` areas.
2. Switch to `Select Area` to drag, resize, right-click, or inspect an area; adjust reading order with `Order ↑` / `Order ↓` (or context menu `Move Earlier` / `Move Later in Reading Order`).
3. Assign a semantic **Block Role** (`Body`, `Title (Level 1)`–`Title (Level 3)`, `Subtitle`, `Cite`, `Epigraph`, `Poem`, or `Note` for footnotes) from the inspector bar, area context menu, or Verification Pane, and pick a per-area language or trained font under `Lang:`.
4. Hover over any area on the canvas to clear its labels and shading for an unobstructed view of the scan, or toggle `OCR -> Hide Area Labels & Fill (H)` (toolbar button or `H` key) to hide all labels and fills while keeping borders visible.
5. Pick `Vertical Cut Tool` or `Horizontal Cut Tool` to split spreads or trim margins, or remove areas via `OCR -> Areas and Templates -> Clear Areas...`.

## Options {#options}

- **Select Area**: Selects, moves, resizes, and edits existing areas on the page canvas.
- **Draw Text Area**: Marks text blocks for OCR recognition and verification (body paragraphs, titles, citations, poems, and footnotes via Block Role `Note`).
- **Draw Image / Ignored Area**: Marks illustrations (`Image`, optionally `Set as Cover`) or regions to skip (`Ignored`, such as running headers, footers, and page numbers).
- **Vertical / Horizontal Cut Tool**: Places an exact split or margin-trim guide on the page, with optional `Apply to Scope...`.
- **Unobstructed Canvas Overlays & `Hide Labels` (`H`)**: Area badges sit outside above each box (unselected areas show only `#order`); hovering hides labels and shading on that box, and `OCR -> Hide Area Labels & Fill (H)` hides all labels and fills while keeping borders visible.
- **Semantic Block Role and Per-Area Language**: Sets `Body`, `Title (Level 1–3)`, `Subtitle`, `Cite`, `Epigraph`, `Poem`, or `Note` (amber border, routed to FB2 notes) on `Text` areas and overrides the project default language or trained font for that area.
- **Clear Areas...**: Deletes areas across a chosen page scope, prompting for confirmation if manually edited text would be lost.

## Tips {#tips}

- Areas are numbered `#1`, `#2`, etc. in reading order—verify numbering on multi-column pages before generating FB2. Changing an `Ignored` area back to `Text` or `Image` places it at its natural vertical reading-order slot.
- Content areas (`Text`, `Image`) stop flush against each other so they cannot overlap when drawn, moved, or resized; `Ignored` areas can still overlap content areas to mask stamps or artifacts.
- Drawing on a full-page `Cover` prompts before unsetting full-page Cover status so you never lose cover assignment by accident.
- Every area creation, move, property change, and clear action supports `Edit -> Undo`.
