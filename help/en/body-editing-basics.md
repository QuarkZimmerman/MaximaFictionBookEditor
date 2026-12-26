---
title: Body Editing Basics and Container Operations
summary: Undo/redo named steps, paste plain text, and clone, split, merge, or unwrap FB2 containers in Body view.
keywords:
  - body editing
  - undo redo
  - paste plain text
  - split container
  - merge containers
  - clone remove outer
---

## What it is {#what-it-is}

`Body` view (`Alt+F2`) is the visual FictionBook editor where you write text and reshape FB2 containers (`<section>`, `<poem>`, `<stanza>`, `<cite>`, `<epigraph>`, `<annotation>`) without manually editing XML tags.

Core editing commands in the `Edit` menu cover named undo/redo history, plain-text pasting, and structural container operations.

## How to use it {#how-to-use-it}

1. Switch to `Body` view (`Alt+F2`) and place the caret where you want to type or restructure text.
2. Step back or forward through named actions with `Edit > Undo` (`Ctrl+Z`) and `Edit > Redo` (`Ctrl+Y`).
3. Paste clipboard text without styles, links, images, or tables via `Edit > Paste as plain text` (`Ctrl+Shift+V`).
4. Reshape enclosing containers at the caret using `Edit > Clone container` (`Ctrl+Enter`), `Split container` (`Shift+Enter`), `Merge containers` (`Alt+Delete`), or `Remove outer container` (`Ctrl+Alt+Space`).

## Options {#options}

- **Undo / Redo (`Ctrl+Z` / `Ctrl+Y`)**: Reverses or reapplies individual edits with clear action names (for example, Typing, Merge Sections, or Description changes).
- **Paste as plain text (`Ctrl+Shift+V`)**: Inserts clipboard lines as plain `<p>` paragraphs with no formatting, links, images, or tables in a single undo step.
- **Clone container (`Ctrl+Enter`)**: Creates a new empty sibling container of the same type right after the current container (such as a new section or stanza).
- **Split container (`Shift+Enter`)**: Splits the enclosing container at the caret into two consecutive containers.
- **Merge containers (`Alt+Delete`)**: Joins the current container with the next sibling container of the same kind.
- **Remove outer container (`Ctrl+Alt+Space`)**: Removes the wrapper element around the selection (such as a section, quote, or epigraph) while preserving its inner content.

## Tips {#tips}

- Right-click in `Body` view to see `Select ...` entries for the enclosing paragraph, verse, stanza, quote, cell, or section.
- Right-clicking outside a selection moves the caret first; right-clicking inside a selection keeps it active.
- `Edit > Paste as plain text` is also available in both the `Body` and `Source` context menus.
