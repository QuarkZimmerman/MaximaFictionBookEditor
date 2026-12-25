---
title: Non-Destructive Page Transforms
summary: Rotate, auto-rotate, auto-deskew, split double-page spreads, and reset geometry transforms without altering original scans.
keywords:
  - rotate page
  - auto rotate
  - auto deskew
  - split page spread
  - reset page transforms
  - straighten scan
---

## What it is {#what-it-is}

Page Transforms correct scan orientation, tilt, and double-page spreads non-destructively. Original imported PNG files inside the `.fb2ocr` archive remain untouched; transforms are stored as page metadata and applied dynamically during display, layout analysis, recognition, and FB2 image export.

## How to use it {#how-to-use-it}

1. Select one or more pages in the `Pages` sidebar, or open the target page in `View -> Page`.
2. Use `OCR -> Page Transforms` (or the page toolbar) to rotate manually (`Rotate 90° Clockwise`, `Rotate 90° Counter-Clockwise`, `Rotate 180°`).
3. Run `Auto-Rotate Pages...` to detect sideways or upside-down scans across a chosen page scope, and `Auto-Deskew Pages...` to straighten crooked text lines automatically (or fine-tune `Angle:` on the toolbar).
4. Split scanned two-page spreads using `OCR -> Page Transforms -> Split Page in Two...` (choose orientation and optional automatic gutter detection).
5. Revert all geometry changes on a page anytime with `OCR -> Page Transforms -> Reset Page Transforms`.

## Options {#options}

- **Rotate 90° CW / CCW / 180°**: Turns the current page in exact 90-degree increments without recompressing the scan.
- **Auto-Rotate Pages...**: Detects page orientation over the current page, selected pages, a page range (All / Odd / Even), or all pages.
- **Auto-Deskew Pages...**: Estimates skew angle and straightens tilted lines across a chosen scope; manual `Angle:` tweaks remain available in the toolbar.
- **Split Page in Two...**: Divides double-page spreads into two logical pages (`Vertical (Left -> Right)`, `Vertical (Right -> Left)`, or `Horizontal (Top -> Bottom)`), optionally enabling `Detect gutter automatically`.
- **Reset Page Transforms**: Clears rotation, deskew angle, and trim/transform adjustments on the current page.

## Tips {#tips}

- Split double-page spreads before drawing layout areas: pages that already contain areas cannot be split until their areas are cleared.
- Run `Auto-Rotate` and `Auto-Deskew` before `Auto-Analyze Layout` or `Recognize Pages`—straight horizontal text lines dramatically improve OCR accuracy.
- For manual split placement or margin trimming, use the `Vertical Cut Tool` or `Horizontal Cut Tool` from `OCR -> Drawing Tools`.
