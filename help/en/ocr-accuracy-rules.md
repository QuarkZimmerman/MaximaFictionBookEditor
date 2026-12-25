---
title: OCR Word Lists and Substitution Rules
summary: Configure per-project and global custom word lists and plain or regex post-OCR substitutions, and apply them safely.
keywords:
  - project word list
  - global word list
  - substitution rules
  - apply substitutions unedited
  - regex ocr cleanup
  - suppress global rule
---

## What it is {#what-it-is}

Word Lists and Substitution Rules improve Manual OCR accuracy alongside—or without—font training. Custom **Word Lists** are passed to Tesseract during recognition to favor character names, places, or archaic terms; **Substitution Rules** run ordered plain-text or regular-expression replacements automatically after OCR to fix recurring misreads.

## How to use it {#how-to-use-it}

1. Open `OCR Training -> Project Word List and Substitution Rules...` for book-specific entries stored inside your `.fb2ocr` archive, or `OCR Training -> Global Word List and Substitution Rules...` for rules shared across all projects.
2. In the `Word List` tab, enter book vocabulary (one word per line in the project dialog, or via `+ Add Word` with optional language scope in the global dialog); copy useful terms up to Global with `Copy to Global`.
3. In the `Substitution Rules` tab, click `+ Add Rule`, set `Find`, `Replace`, `Case`, `Regex`, optional `Language`, and rule order (`Up` / `Down`); preview active rules on sample text in `Live Test Rules` (`Test Rules`).
4. Control inheritance inside the project dialog with `Include global word list during recognition`, `Apply global substitution rules`, or per-rule `Suppress` checkboxes under `Inherited Global Rules`.
5. Run `OCR Training -> Apply Substitution Rules to Unedited Areas` (or click `Apply to Unedited Areas` in the dialog) to clean already-recognized areas retroactively without touching manually edited areas.

## Options {#options}

- **Project vs Global Scope**: Project settings live inside `.fb2ocr` and always run before Global rules; matching Project rules override Global rules (`Overridden by project`).
- **Inheritance Controls**: Toggle global words or global rules off for the whole project, or `Suppress` specific inherited global rules individually.
- **Plain and Regex Substitution Rules**: Ordered find-and-replace rules with `On` toggle, `Case` sensitivity, `Regex` mode, and `Language` filter (`All languages` or a specific code).
- **Live Test Rules**: Tests the combined effective Project + Global rules on sample text and reports replacement count before saving.
- **Apply Substitution Rules to Unedited Areas**: Applies active rules only to recognized areas that have not been manually edited, keeping all manual proofreading intact.

## Tips {#tips}

- Use `Add to Book Word List` and `Add Substitution Rule...` directly from the `Recognized Text` verification pane while proofreading.
- Promote general typography or scanner fixes to Global with `Copy to Global`, while keeping character names and book-specific fixes inside the project.
- Always test complex `Regex` rules in `Live Test Rules` before clicking `Apply to Unedited Areas`.
