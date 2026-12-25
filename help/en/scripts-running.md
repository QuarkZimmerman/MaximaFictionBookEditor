---
title: Running User and Bundled Scripts
summary: Run JavaScript automation scripts from the Scripts menu, Scripts toolbar, Last script shortcut, or Document Tree, and cancel or reload scripts safely.
keywords:
  - run scripts
  - scripts menu toolbar
  - last script shortcut
  - tree scripts
  - cancel script
  - reload scripts
---

## What it is {#what-it-is}

Maxima includes a built-in library of sandboxed JavaScript (ES2023) scripts — and runs your own custom scripts — to automate repetitive FB2 editing such as case conversion, markup cleanup, footnote processing, statistics, and locating matching elements in the Document Tree.

## How to use it {#how-to-use-it}

1. Open the **Scripts** menu and choose a script from its group submenu, or click its icon on the Scripts toolbar (**View -> Scripts toolbar**).
2. To repeat the most recently executed script, choose **Scripts -> Last script** or press **Mod+`** (**Ctrl+`** on Windows/Linux, **Cmd+`** on macOS).
3. To run Document Tree scripts, right-click an element in the Document Tree and open **Scripts** (node-targeted scripts), or open **Scripts** on the Document Tree bar (whole-book search scripts that add clickable result rows).
4. After adding or editing script files on disk, click **Scripts -> Reload scripts** (the **Scripts** menu also rescans folders when opened).

## Options {#options}

- **Menu scripts (kind "menu")**: Listed in the **Scripts** menu and optionally on the Scripts toolbar (when the package provides an icon); assign or change hotkeys in **Tools -> Settings... -> Hotkeys** under the **Scripts** group.
- **Tree scripts (kind "tree" and "treeRows")**: `tree` scripts act on the right-clicked tree node; `treeRows` scripts run from the Document Tree bar's **Scripts** menu and display temporary clickable rows without modifying the book until cleared via **Clean**.
- **Run banner, quiet lock & Cancel**: While a script runs, a banner above the document displays its name, elapsed time, progress, and **Cancel**. Reading, scrolling, copying, and **Find** stay usable while edits, saves, and view switches are locked; clicking **Cancel** stops the run and restores the book exactly as it was.
- **Single Undo step & error rollback**: A completed script run collapses into one **Edit -> Undo** step; runtime errors automatically roll back all changes and report the script file line and column.

## Tips {#tips}

- Hold `Ctrl` when choosing a Document Tree bar script to clear other tree scripts' rows before showing the new matches.
- Exiting the editor while a script is running prompts to cancel the run cleanly before offering to save changes.
- Only one script can run at a time; scripts requiring a selection stay disabled when nothing is selected in Body view.
