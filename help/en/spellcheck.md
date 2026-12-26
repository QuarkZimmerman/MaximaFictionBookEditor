---
title: Spell Check & Dictionaries
summary: Check spelling in Body view, toggle misspelled-word highlighting, manage Hunspell dictionaries, and build a custom dictionary.
keywords:
  - spellcheck
  - spelling
  - hunspell
  - dictionaries
  - custom dictionary
  - highlight misspelled
---

## What it is {#what-it-is}

The offline Hunspell spell checker highlights misspelled words as you edit in Body view and provides an interactive **Spelling** dialog covering the book body, annotation, and revision history.

## How to use it {#how-to-use-it}

1. Press `Shift+F7` (or click the **Toggle highlight** toolbar button) to show or hide wavy highlights on misspelled words in Body view.
2. Right-click a highlighted word in Body view to pick a suggested replacement, choose **Ignore all** for the session, or select **Add to dictionary**.
3. Open **Tools > Spell check...** (`F7`) to step through every unrecognized word across the book.
4. In the **Spelling** dialog, review **Not In Dictionary**, pick a suggestion or edit **Change To**, and click **Change**, **Change All**, **Ignore**, **Ignore All**, **Add**, or **Undo last**.
5. Configure permanent spellcheck preferences, extra dictionaries, custom dictionary file, and Hunspell dictionary folder in **Tools > Settings... > View > Spellcheck**.

## Options {#options}

- **Tools > Spell check... (F7)**: Walks through misspelled words in body, annotation, and history; lets you toggle active dictionaries for the current session.
- **Toggle highlight (Shift+F7)**: Turns live misspelled-word underlines on or off without disabling the checker.
- **Dictionaries (base + Also use)**: Automatically checks against the book's language (`title-info/lang`, or UI language fallback) plus any dictionaries ticked under **Also use these dictionaries** (English and Russian by default).
- **Custom dictionary**: Personal word list file storing words added via **Add** or **Add to dictionary**; change its path with **Browse...** in **Settings > View**.
- **Dictionaries folder**: Use the default folder or pick a custom folder containing Hunspell `<tag>.aff` and `<tag>.dic` pairs; **Settings > View** lists active dictionaries and any rejected files.

## Tips {#tips}

- A word counts as valid if any active dictionary or your custom dictionary recognizes it, which helps with bilingual quotes and loanwords.
- Click **Open dictionaries folder** in **Settings > View** to drop additional Hunspell `.aff`/`.dic` pairs (for example `de_DE.aff` and `de_DE.dic`) without reinstalling.
- Every replacement made in the **Spelling** dialog or context menu is recorded in Undo history; **Undo last** reverts changes step by step inside the dialog.
