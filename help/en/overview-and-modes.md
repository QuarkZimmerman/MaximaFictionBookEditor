---
title: Overview, Workspace Modes, and File Basics
summary: Learn the editor's workspace modes, core file operations, validation, and built-in Help commands.
keywords:
  - overview
  - modes
  - open save
  - drag and drop
  - validate
  - help about
  - check version
---

## What it is {#what-it-is}

Maxima Fiction Book Editor (MFBE) works in three main workspace modes: **FB2 Document** mode for editing FictionBook 2.1 books, **Package** mode for FBD ZIP metadata archives, and **Manual OCR** mode for turning scanned pages or PDFs into FB2.

The `File` menu handles creating, opening, saving, and validating books across these modes, while the `Help` menu gives offline access to this guide, release checks, and application details.

## How to use it {#how-to-use-it}

1. Create a workspace with `File > New` (`FB2 Document`, `Package`, or `Manual OCR Project...`), or open an existing `.fb2`, `.fbd`, `.fb2ocr`, `.xml`, or `.zip` file via `File > Open...` (`Ctrl+O`), `File > Recent Files`, or by dragging and dropping the file onto the application window.
2. Edit the book and run `File > Validate` (`F8`) to check XML structure, FB2 2.1 schema compliance, links, and binary objects.
3. Save changes with `File > Save` (`F2`) or write a new copy with `File > Save As...` (`Shift+F2`), where you can choose encoding or pack the book into a `.zip` archive.
4. Open offline documentation anytime with `Help > Help Contents...` (`F1`), check for updates via `Help > Check for new version...`, or inspect build info via `Help > About Maxima Fiction Book Editor...`.

## Options {#options}

- **File > New**: Starts an empty FB2 document (from your template or the built-in blank template), a new FBD ZIP package, or a Manual OCR project.
- **File > Open (`Ctrl+O`)**: Opens `.fb2`, `.fbd`, and `.zip`/`.fb2.zip` archives; multi-book ZIP archives prompt you to pick a book.
- **File > Save / Save As (`F2` / `Shift+F2`)**: Saves changes to disk; **Save As** offers encoding selection and a **Save as ZIP archive** checkbox.
- **File > Validate (`F8`)**: Lists errors and warnings with line and column numbers; clicking the **Validity** pane on the status bar runs the same check.
- **Help > Help Contents / Check for new version / About**: Opens this offline guide (`F1`), queries the release page for newer versions, or shows version, licences, and the **Open log folder** button.

## Tips {#tips}

- **Drag and drop files**: Dropping `.fb2`, `.fbd`, `.fb2ocr`, `.xml`, or `.zip` files from your file manager onto the window opens them directly (prompting to save unsaved changes first); dropping image files onto the Body editor embeds images instead.
- Saving over a file creates a `<name>.bak` backup copy beside it by default (adjustable in `Tools > Settings... > Other`).
- Books opened from a ZIP archive always trigger **Save As** on save so other files inside the archive are never overwritten silently.
- If a file has broken XML, the editor offers **Repair and open** (in memory, leaving disk untouched until you save) or **Open in Source view** for manual repair.
- In **Help Contents** (`F1`), press `Tab`/`Shift+Tab` to move between panes, arrow/`PgUp`/`PgDn`/`Home`/`End` keys or the mouse wheel inside each pane, and `Left`/`Right` across panes.
