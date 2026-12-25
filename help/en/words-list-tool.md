---
title: Words List & Exclusions
summary: Inspect word frequencies across the book, filter with exclusions, highlight rows, jump to occurrences, and apply bulk replacements.
keywords:
  - words tool
  - word frequency
  - word exclusions
  - bulk replace
  - settings words
  - find word
---

## What it is {#what-it-is}

The **Words** tool analyzes every distinct word in the open FB2 book, counts its occurrences, and lets you inspect unusual spellings, jump directly to matches in Body view, manage persistent word exclusions, and perform batch word replacements in one Undo step.

## How to use it {#how-to-use-it}

1. Open **Tools > Words...** (`Alt+W`) and wait for the book's word frequency table to load.
2. Click the **Word**, **Replacement**, or **Counted** column header to sort the list (sorting by low counts helps spot OCR or typing mistakes).
3. Select a row to populate the **Current word** panel, click **Find** (or press `F3`) to jump to the first match in Body view, then click **Next** to step through occurrences or **Replace** to fix the current match.
4. Click a row's **Replacement** cell (or press `F4`) to edit its replacement text, tick its **Replace** box (or highlight rows with `Space` and use **Process highlighted** buttons), and click **OK** to replace all marked words document-wide.
5. Open **Tools > Settings... > Words** to view, add, or remove words in your persistent **Word-exclusion list** and set whether exclusions are shown by default.

## Options {#options}

- **Show/hide exclusions**: Toggles whether words on your persistent exclusion list appear in the **Words** table (saved in `settings.words`).
- **Highlight all / Invert**: Marks every visible row as highlighted or inverts the current highlight checkboxes.
- **Process highlighted (To exclusions, Set replaced, Reset replaced)**: Adds highlighted words to the persistent exclusion list, marks them for replacement, or clears their replacement flag.
- **Set replaced all**: Marks every visible word with a different replacement text for batch replacement.
- **Current word (Find / Next / Replace)**: Jumps to occurrences of the selected word in Body view and replaces individual matches interactively.
- **Settings > Words**: Manages the persistent `exclusions.txt` **Word-exclusion list** (showing occurrences in the open book, **Add**, **Select All**, **Remove selected**) and **Show exclusions in Words dialog**.

## Tips {#tips}

- Clicking a row's **State** button immediately adds or removes that word from the persistent exclusion list.
- Exclusion words may contain letters and at most one inner hyphen `-`; invalid entries are rejected with a warning.
- Applying batch replacements with **OK** creates a single **Edit > Undo** entry and reports the total number of replacements made.
