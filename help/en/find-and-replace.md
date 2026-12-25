---
title: Find, Find Next, and Replace
summary: Search and replace text across Body, Source, and Description using plain matching, regular expressions, and incremental search.
keywords:
  - find
  - find next
  - replace
  - regex
  - regular expression
  - incremental search
---

## What it is {#what-it-is}

The Find and Replace tools search and replace text in `Body` view, `Source` XML view, and `Description` fields.

They support whole-word matching, case sensitivity, search direction, regular expressions, and one-step undoable replacements.

## How to use it {#how-to-use-it}

1. Press `Ctrl+F` (`Edit > Find...`) to search, or `Ctrl+H` (`Edit > Replace...`, `Alt+Cmd+F` on macOS) to search and replace.
2. Type the query in **Find what** (and the new text in **Replace with** when replacing), then tick any matching options and choose **Down** or **Up**.
3. Click **Find Next** or press `F3` (`Edit > Find Next`) anytime to jump to the next match even after closing the dialog.
4. Click **Replace** to change the current match and advance, or **Replace All** to replace every match in the document (undoable with `Ctrl+Z`).

## Options {#options}

- **Find (`Ctrl+F`) / Find Next (`F3`)**: Searches the active view for text and repeats the previous query on demand.
- **Replace (`Ctrl+H`)**: Replaces matches one at a time or across the whole view via **Replace All**, reporting the replacement count.
- **Match whole words**: Restricts matches to complete words instead of partial substrings.
- **Match case**: Matches exact uppercase and lowercase letters.
- **Regular expression**: Enables regex search and replacement; escaping punctuation such as `\—`, `\«`, or `\-` matches that character literally, and invalid patterns report the exact reason.
- **Direction (Up / Down)**: Searches backward or forward from the current caret position.

## Tips {#tips}

- Press `Alt+I` to start **Incremental Search**: type letters to jump immediately to matching text while the status bar shows the current query.
- Find stays available even while the AI assistant is working on a request.
- To audit every distinct word in a book and apply bulk word replacements, use `Tools > Words...` (`Alt+W`).
