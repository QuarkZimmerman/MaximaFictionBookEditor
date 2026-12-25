---
title: Reordering Rows, Columns & Surrounding Paragraphs
summary: Move or duplicate FB2 table rows and columns, and insert empty paragraphs directly before or after a table.
keywords:
  - move row
  - move column
  - duplicate row
  - duplicate column
  - paragraph before table
  - paragraph after table
---

## What it is {#what-it-is}

The reordering, duplication, and surrounding-paragraph commands under **Edit > Table structure** rearrange rows and columns without manual copy-paste and make it easy to add text right before or after a table at section boundaries.

## How to use it {#how-to-use-it}

1. Place the caret in a cell (or drag to select a contiguous block of rows or columns) inside a table in Body view or a Description rich field.
2. Open **Edit > Table structure** (or right-click inside the table and open **Table structure**).
3. Choose **Move row up**, **Move row down**, **Move column left**, or **Move column right** to shift the row(s) or column(s) by one position.
4. Choose **Duplicate row** or **Duplicate column** to insert a copy directly below the selected row(s) or to the right of the selected column(s).
5. Choose **Paragraph before table** or **Paragraph after table** to insert an empty `<p>` outside the table and place the caret ready for typing.

## Options {#options}

- **Move row up / Move row down**: Swaps the caret's row (or selected rows) with the adjacent row above or below.
- **Move column left / Move column right**: Swaps the caret's column (or selected columns) with the adjacent column to the left or right.
- **Duplicate row**: Inserts a copy of the caret's row or selected rows immediately below them, preserving cell types and formatting.
- **Duplicate column**: Inserts a copy of the caret's column or selected columns immediately to their right.
- **Paragraph before table**: Inserts an empty `<p>` directly above the `<table>`.
- **Paragraph after table**: Inserts an empty `<p>` directly below the `<table>`.

## Tips {#tips}

- Moving or duplicating is disabled if a merged cell crosses the boundary of the row or column you are acting on; split the crossing cell or expand your selection to include the entire merged span first.
- Move commands are unavailable at the first or last edge (no neighboring row or column in that direction); tooltips explain the exact restriction.
- Use **Paragraph before table** and **Paragraph after table** whenever a table is the very first or last element of a section and there is no surrounding paragraph to click into.
- Every move, duplication, or paragraph insertion is one **Edit > Undo** step.
