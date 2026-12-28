---
title: Managing OCR Pages and Page Roles
summary: Add, insert, paste, replace, export, reorder, or delete pages, and assign Cover, full-page Image, or Ignored roles.
keywords:
  - add ocr pages
  - insert page clipboard
  - replace page image
  - extract page png
  - ignore page
  - set cover page
  - mark page as image
---

## What it is {#what-it-is}

Manual OCR projects organize scans as an ordered sequence of lossless PNG pages. From `OCR -> Pages` or the `Pages` sidebar context menu, you can add or replace scans, export or copy page images, reorder or remove pages, and assign special page roles that control how each page appears in the generated FB2 book.

## How to use it {#how-to-use-it}

1. Open `OCR -> Pages -> Add Pages...` (or `Insert Pages Before...` / `Insert Pages After...`) to import from a folder (with optional subfolders), ZIP archive, image files (PNG, JPEG, TIFF, WebP, BMP), or PDF files, sorted by name or date.
2. Paste a screenshot or copied scan directly with `OCR -> Pages -> Insert Page from Clipboard`.
3. Swap a bad scan without losing page order via `Replace Page Image...` (you can clear areas or keep them marked `Stale`), or export/copy the current page with `Extract Page to PNG...` or `Copy Page to Clipboard`.
4. Reorder pages via the `Pages` sidebar (`Reorder` submenu) or remove unwanted pages with `Delete Page(s)...` (at least one page must remain).
5. Assign special page roles using `Set / Unset Cover`, `Mark Entire Page as Image`, or `Ignore / Unignore Page`.

## Options {#options}

- **Add / Insert Pages**: Imports folders, ZIP archives, images, or PDFs at the start, end, or before/after a target page number.
- **Replace / Extract / Copy Page**: Swaps a page's scan image, exports the page to PNG, or copies it to the system clipboard.
- **Set / Unset Cover**: Designates the entire page as the book's FB2 cover image; clears areas on that page because a full-page Cover cannot contain areas.
- **Mark Entire Page as Image**: Replaces existing areas with one full-page `Image` area embedded into the FB2 body (and unsets full-page Cover if active).
- **Ignore / Unignore Page**: Excludes blank pages, endpapers, or duplicates from batch recognition, templates, and FB2 generation without deleting them.
- **Text Area Semantic Block Roles**: Each `Text` area on a page can carry a block role (`Body`, `Title (Level 1)`–`Title (Level 3)`, `Subtitle`, `Cite`, `Epigraph`, or `Poem`); `File -> Export` remains disabled in Manual OCR mode until you run `Generate FB2...`.

## Tips {#tips}

- Right-click a Cover page in the `Pages` sidebar to toggle `Apply Page Cleanup to Cover` if you want Scan Cleanup filters baked into the cover image.
- Need only part of a page as the cover? Draw an `Image` area instead and choose `Set as Cover` in its context menu or toolbar.
- Page deletions and role changes can be undone with `Edit -> Undo`.
