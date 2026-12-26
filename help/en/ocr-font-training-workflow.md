---
title: Custom Book Font Training Workflow
summary: Fine-tune offline Tesseract fonts from verified book lines via Project Global training or single-area iterative refinement.
keywords:
  - train custom font
  - font training workflow
  - single area refinement
  - training presets
  - stop and keep best
  - before after review
  - cer validation
---

## What it is {#what-it-is}

Custom Book Font Training adapts a high-accuracy (`tessdata_best`) Tesseract LSTM language pack to a book's exact typeface, ink wear, or historic orthography—completely offline and stored inside your `.fb2ocr` project. You can train in two modes: **Project Global training** (`OCR Training -> Train Custom Font...`, 10+ confirmed lines recommended for whole-book generalization) or **single-area iterative refinement** (`Train Font...` on an area card in the `Recognized Text` pane, allowed from 1+ confirmed line).

## How to use it {#how-to-use-it}

1. Open `OCR Training -> Train Custom Font...` for book-wide training, or click `Train Font...` on a card in `Recognized Text` to refine that area directly.
2. Select an existing project font or create one with a trainable `tessdata_best` base pack; click `Extract Lines` (or `+ Manual Line Crop`), transcribe exact text (`Enter` confirms), and optionally mark Bold/Italic/Superscript/Subscript spans using the Word-style **B**, **I**, **x²**, **x₂** buttons (applies to selected text, or the whole line when nothing is selected).
3. Click `Validate Dataset` to check for unsupported characters or mixed-script lines, then choose `Training preset` and `Start from` (`Base pack` or `Continue from previous Iteration`).
4. Click `Start Training`. Note the **CPU-Only Training Notice**: training runs strictly on CPU without GPU acceleration, may take several minutes, and locks project edits until finished or stopped.
5. Watch live `Validation CER`; let it complete or click `Stop and Keep Best So Far` (unlike `Cancel`, it preserves the best recorded checkpoint).
6. In `Before vs After`, compare Baseline vs Trained CER and sample diffs, then click `Keep and Apply` (optionally setting Project Default or applying to the area) or `Discard`.

## Options {#options}

- **Project Global vs Single-Area Mode**: Global mode gathers lines across pages/areas (`10+` confirmed lines recommended with held-out validation); single-area mode refines immediately from `1+` line (using gentle step counts) and lets you expand to add lines from other areas.
- **Training Presets**: `Quick`, `Standard`, or `Thorough` (`~150 / 350 / 600` steps for standard sets, or gentle `~60 / 100 / 180` steps for small datasets).
- **Start From**: `Base pack` restarts cleanly from the original `tessdata_best` model; `Continue from previous Iteration` builds further on your prior kept iteration.
- **Stop and Keep Best So Far**: Ends training early and opens `Before vs After` with the lowest-CER checkpoint reached so far.
- **Before vs After Review & Style Calibration**: Shows baseline vs trained CER, line-by-line diffs, and per-font Italic/Bold/Script calibration metrics whenever styled sample lines were confirmed; warns if accuracy degraded so you can safely `Discard`.

## Tips {#tips}

- Transcribe each line crop **literally** as printed—even one typo in ground truth teaches the font the wrong glyph.
- Configure `Scan Cleanup` before extracting lines so training crops match recognition preprocessing.
- If validation CER worsens, click `Discard`, add cleaner diverse lines, and restart from `Base pack`.
