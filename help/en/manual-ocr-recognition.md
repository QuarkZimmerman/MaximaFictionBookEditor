---
title: Layout Analysis, Recognition, and Verification
summary: Auto-analyze layouts, recognize single areas or page ranges, extract embedded PDF text, and review uncertain words.
keywords:
  - auto analyze layout
  - recognize area
  - recognize pages
  - extract embedded text
  - verification pane
  - next uncertain word
  - ocr proofreading
---

## What it is {#what-it-is}

Recognition tools in `OCR -> Recognition` and `OCR` detect page layouts automatically, run offline Tesseract OCR on one area or across page scopes, extract native PDF text layers when available, and let you proofread and edit output side by side in the `Recognized Text` verification pane.

## How to use it {#how-to-use-it}

1. Run `OCR -> Recognition -> Auto-Analyze Layout...` to detect `Text`, `Image`, and optionally `Ignored` headers/footers across a page scope (pages that already have areas can be skipped or replaced).
2. Select an area and run `Recognize Area` (or `Re-recognize Area` to replace existing OCR output), or click `Recognize` on its card in the `Recognized Text` pane.
3. For PDF pages that contain a readable text layer, run `Extract Embedded Text` (or switch to the `Embedded` tab on an area card and click `Copy Embedded Text`) to pull native text without running OCR.
4. Process multiple pages at once with `OCR -> Recognition -> Recognize Pages...` (`Current`, `Selected`, `All`, or `Page range` with `Odd` / `Even` parity); leave `Overwrite already recognized or edited text` unchecked to preserve verified edits.
5. Toggle `OCR -> Verification Pane` (`Side`, `Bottom`, or `Hide`), edit text directly, and press `OCR -> Next Uncertain Word` to jump through low-confidence words across the project.

## Options {#options}

- **Auto-Analyze Layout...**: Opens the layout options dialog (from the toolbar, menu, or `Pages` context menu) with scope, `Mark detected running headers and footers as Ignored`, `Auto-detect titles and subtitles`, italic/bold and superscript/subscript defaults, enabled OCR languages, and conflict handling (`Skip` or `Replace`).
- **Recognize Area / Re-recognize Area**: Runs OCR on the selected `Text` or `Notes` area using its assigned language or trained font, automatically detecting list bullets (`•`), Bold/Italic, and Superscript/Subscript when enabled in `Settings -> OCR`.
- **Extract Embedded Text**: Reads native PDF text inside the selected area when the source PDF has an embedded text layer.
- **Recognize Pages...**: Batch-recognizes a page scope, respecting `Project OCR Languages`, per-area overrides, and the `Overwrite` safety flag.
- **Verification Pane and Inline Formatting**: Displays editable area cards with Word-style **B** (`Ctrl+B`), **I** (`Ctrl+I`), **x²**, and **x₂** buttons, a **Role** selector, confidence highlights, `Recognized` / `Embedded` tabs, `Train Font...`, and `Next Uncertain Word` navigation (saved in `.fb2ocr` v4).

## Tips {#tips}

- Editing any area marks it `Edited` so later `Recognize Pages...` runs will not overwrite your corrections unless you check `Overwrite`.
- Right-click an uncertain word or use the area card buttons in `Recognized Text` to add book vocabulary, create a substitution rule, or launch `Train Font...`.
- Missing or disabled language packs trigger an interactive prompt where you can enable or import `.traineddata` packs without losing your place.
