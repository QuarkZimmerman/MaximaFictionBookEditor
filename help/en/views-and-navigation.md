---
title: Views, Toolbars, Document Tree, and View Settings
summary: Switch editor views, toggle toolbars and visual aids, navigate with Document Tree, and configure View settings.
keywords:
  - views
  - toolbars
  - document tree
  - status bar
  - fast mode
  - show ids
  - view settings
---

## What it is {#what-it-is}

The `View` menu controls every workspace view (`Description`, `Body`, `Source`, `Styles`, `Preview`, and `Page` in Manual OCR mode), optional toolbars, navigation panes, and visual editing toggles.

Appearance, fonts, colors, Source editor flags, and spellcheck dictionaries live on the `View` page of `Tools > Settings...`.

## How to use it {#how-to-use-it}

1. Switch views from `View` or the bottom view bar: `Description` (`Alt+F1`), `Body` (`Alt+F2`), `Source` (`Alt+F3`), `Styles`, `Preview` (`Shift+F5`), or `Page` when editing an OCR project.
2. Toggle interface bars under `View`: `Commands toolbar`, `Scripts toolbar`, `Links Bar`, `Table Bar`, `Status Bar`, and `Document Tree` (`Ctrl+F5`).
3. Click items in `Document Tree` to jump straight to sections, pictures, poems, subtitles, or tables; use the tree's `Elements` menu to pick which FB2 elements appear, or its bottom buttons and right-click menu to reorder or merge sections.
4. Open `Tools > Settings... > View` to configure interface language, theme, Body and Source fonts/colors, Source editor options, and spelling dictionaries.

## Options {#options}

- **Show Ids**: Displays non-printing `#id` badges on link targets in `Body` view and `#` markers on sections with IDs in `Document Tree`.
- **Show Book Styles**: Renders the book's own CSS stylesheets live in `Body` view while keeping caret, selection, spellcheck, and ID markers visible.
- **Fast Mode (`F5`)**: Simplifies `Body` rendering for faster responsiveness on very large books; while active, **Show Book Styles** is temporarily paused.
- **Status Bar**: Shows element path, line/column in Source, selection counts, character code before the caret, encoding, validity, and INS/OVR; right-click it to pick visible panes.
- **Settings > View**: Sets UI language, Light/Dark/System theme, Body font/size/colors, XML Source wrap/highlighting/line numbers/whitespace/EOL/matching tags/completion, and spellcheck dictionaries.

## Tips {#tips}

- Double-click the Character pane in the status bar to copy the Unicode code point before the caret; click Validity to validate immediately.
- Press `Alt+Q` to focus `Document Tree`, `Escape` to return focus to text, and `Alt+H` or `F4` to work with the `Links Bar`.
- Right-click any toolbar and choose **Customize toolbar...** to add, remove, or reorder command buttons.
