---
title: Scan Cleanup Filters
summary: Non-destructive image filters that improve OCR readability on faint, shadowed, negative, or noisy scans.
keywords:
  - scan cleanup
  - despeckle
  - adaptive binarization
  - stroke weight
  - spine shadow
  - normalize background
  - contrast brightness
---

## What it is {#what-it-is}

Scan Cleanup applies non-destructive preprocessing filters to scanned pages in Manual OCR mode without altering the original PNG files inside your `.fb2ocr` project. Active cleanup settings are automatically applied during layout analysis, OCR recognition, and Font Training line extraction.

## How to use it {#how-to-use-it}

1. Select a page in `View -> Page` and open `OCR -> Page Transforms -> Scan Cleanup...` (or click `Cleanup...` on the toolbar).
2. Enable or adjust filters while watching the live page preview update in real time.
3. Click `Apply to Pages...` to copy the current filter settings to selected pages, a page range (`All`, `Odd`, or `Even`), or all pages in the project.
4. Click `Reset Cleanup` to restore all filter controls on the current page back to neutral defaults.

## Options {#options}

- **Invert (negative scan)**: Reverses light and dark tones for white-on-black or negative scans.
- **Background / spine-shadow normalization**: Evens out yellowing paper, uneven lighting, and dark book-gutter shadows.
- **Despeckle (noise removal)**: Removes isolated dust specks and scanner pepper noise without eroding letter shapes.
- **Brightness / Contrast**: Adjusts overall luminance and separation between ink and paper background.
- **Adaptive binarization (Sauvola) and Binarization threshold**: Converts shaded gray scans into crisp black-and-white text using local thresholding, with a tunable cutoff slider.
- **Stroke weight**: Adjusts glyph thickness from `-2` (`Thin`) to `+2` (`Thicken`) to repair faint broken letters or separate bled ink.

## Tips {#tips}

- Leave `Apply Page Cleanup to Image` (and `Apply Page Cleanup to Cover`) unchecked for photos and illustrations so they export in full original tone while text areas stay cleanly filtered.
- Test cleanup on one tricky page first, then copy the settings across the book with `Apply to Pages...`.
- Set Scan Cleanup before extracting Font Training lines so training crops match the exact appearance used during recognition.
