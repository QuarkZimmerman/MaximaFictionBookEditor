---
title: Area Templates
summary: Save reusable geometry-only page layouts and apply them across page ranges without copying recognized text.
keywords:
  - area templates
  - save page as template
  - manage apply templates
  - odd even pages layout
  - reusable ocr layout
---

## What it is {#what-it-is}

Area Templates save the normalized geometry (`X %`, `Y %`, `W %`, `H %`), area types (`Text`, `Notes`, `Image`, `Ignored`), and reading order of a page layout so you can reuse it across other pages or even across different Manual OCR projects. Templates store layout geometry only—never recognized text, per-area language overrides, or `Section Title` flags.

## How to use it {#how-to-use-it}

1. Arrange the desired areas on a representative page in `View -> Page`.
2. Choose `OCR -> Areas and Templates -> Save Page as Template...` and enter a descriptive template name.
3. Open `OCR -> Areas and Templates -> Manage / Apply Templates...` (or click `Templates...` on the toolbar) to inspect, edit coordinates/types/order, rename, or delete saved templates.
4. Click `Apply...` to stamp the selected template onto target pages—choose `Current page`, `Selected pages`, `All pages`, or a `Page range` (`All`, `Odd`, or `Even`), and select `Add` or `Replace` mode.
5. Alternatively, click `Load onto Current Page` to replace the current page's layout immediately.

## Options {#options}

- **Save Page as Template...**: Captures the current page's normalized area boxes, types, and reading order into your persistent template library.
- **Add to existing areas on target pages**: Appends new template areas onto target pages without altering or overwriting existing areas and their recognized text.
- **Replace existing areas on target pages**: Replaces target pages' areas with fresh template copies (automatically skipping `Ignored` and full-page `Cover` pages).
- **Template Area Editor**: Lets you add, remove, reorder, change types, or fine-tune percentage coordinates (`X %`, `Y %`, `W %`, `H %`) and click `Save Template Changes`.

## Tips {#tips}

- Create separate templates for `Odd pages only` and `Even pages only` when left and right book pages have mirrored inner/outer margins.
- Applied areas always start detached with language set to `Auto` (inheriting `Project OCR Languages`)—editing or deleting a template later never changes already-stamped pages.
- Choose `Add to existing areas` whenever target pages already have recognized or manually edited text you want to preserve.
