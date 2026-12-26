---
title: Troubleshooting OCR Font Training and Mixed Scripts
summary: Fix fast-only vs tessdata_best base packs, unsupported characters like Latin I in rus, and mixed-script lines or areas.
keywords:
  - tessdata_best required
  - fast only language pack
  - unsupported characters training
  - roman numeral rus
  - mixed script ocr
  - multi language font training
---

## What it is {#what-it-is}

Tesseract LSTM fine-tuning requires trainable high-accuracy base packs and training lines whose characters belong to the target base pack's script and character set. When a language pack is fast-only, a confirmed line contains foreign glyphs (such as a Latin Roman numeral `I` in a Cyrillic `rus` book), or a line/area mixes scripts, the trainer warns you before training starts so you can resolve the cause cleanly.

## How to use it {#how-to-use-it}

1. **Fast-only / legacy pack blocked (`High-Accuracy Language Pack Required`)**: Click `Open official tessdata_best repository on GitHub` in the prompt (or `Settings -> OCR`), download the full `<lang>.traineddata` file from `tessdata_best`, then click `Import .traineddata...` (or copy it into `Open OCR Folder` and click `Re-check`).
2. **Unsupported characters in confirmed lines**: Click `Validate Dataset` or read the inline warning (for example, Latin `I`, `V`, `X` or foreign words inside a `rus` Cyrillic pack). Edit or `Exclude` the flagged line, click `Switch to <language>` if the wrong base was selected, or click `+ Add language` to train a second per-language font in the same run.
3. **Single line mixing two scripts**: A single Tesseract model cannot mix scripts inside one cropped line. Click `Crop` or `+ Manual Line Crop` to isolate each script onto its own training line, or `Exclude` that line.
4. **Mixed-script page areas**: For recognition, assign a combined spec via the area's `Lang:` picker -> `Multiple languages...` (for example `Russian + English`, or your trained Cyrillic font + trained Latin font), or split the region into separate single-language areas.

## Options {#options}

- **High-Accuracy Base Pack (`tessdata_best`)**: Full floating-point LSTM models required for fine-tuning; compact fast-only or legacy packs work for recognition only.
- **Validate Dataset and Unsupported Character Warnings**: Scans confirmed lines against the selected base pack's unicharset before training so lines are not silently dropped.
- **Multi-Language Training (`+ Add language`)**: Routes confirmed lines by script to separate base packs and trains one custom project font per language in a single multi-pass run.
- **Area Multi-Language Combination**: Lets one area recognize up to 4 prioritized language packs or trained project fonts in a single OCR pass.

## Tips {#tips}

- Roman numerals (`I`, `II`, `V`, `X`) in Cyrillic chapter headings are Latin letters—either exclude them from `rus` training or pair `rus` with `eng` via `Multiple languages...`.
- Bullet characters (`•`, `●`, `▪`) are absent from stock Tesseract language packs and cannot be trained into a font; remove `•` from training ground truth (or exclude the line) because Maxima detects and inserts list bullets automatically before Tesseract runs.
- Always check `Settings -> OCR` to confirm the installed pack appears under `Trainable (tessdata_best)` rather than `Compact / legacy`.
- If a training run increases `Validation CER`, click `Discard`, check line crops and Scan Cleanup, and remove misread ground-truth lines before retrying.
