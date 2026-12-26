---
title: Merging Cells, Headers & Table Repair
summary: Merge and split FB2 table cells, toggle header cells, rows, and columns, and repair irregular table grids safely.
keywords:
  - merge cells
  - split cell
  - header row
  - header column
  - repair table
  - colspan rowspan
---

## What it is {#what-it-is}

The **Table structure** commands handle cell spans (`colspan` and `rowspan`), header semantics (`<th>` vs `<td>`), and non-destructive repair of irregular FB2 tables whose rows or spans do not form a clean rectangular grid.

## How to use it {#how-to-use-it}

1. Drag across a rectangular block of at least two cells and choose **Edit > Table structure > Merge cells** (or the context menu) to combine them into a single spanning cell.
2. Place the caret in a merged cell and choose **Split cell** to restore one `1x1` cell per grid position.
3. Convert individual cells, blocks, rows, or columns between header (`<th>`) and normal (`<td>`) cells using the header commands under **Edit > Table structure**.
4. When a table shows a repair marker or **Validate** reports an irregular table, open the marker popover and click **Repair table**, or choose **Edit > Table structure > Repair table**.

## Options {#options}

- **Merge cells**: Combines a selected block of two or more cells into one cell; warns first if any book link points to a cell ID that the merge would remove.
- **Split cell**: Splits one merged cell (`colspan > 1` or `rowspan > 1`) into individual cells for every position it covered.
- **Toggle header cell**: Switches the caret's single cell between `<th>` and `<td>`.
- **Make header cells / Make normal cells**: Converts every cell in the selected block to `<th>` or `<td>`.
- **Toggle header row / Toggle header column**: Converts every cell in the caret's row or column to `<th>`, or back to `<td>` when all of them are already header cells.
- **Repair table**: Fixes short rows, overlapping spans, and spans reaching past the last row so every row covers all table columns without deleting cell content.

## Tips {#tips}

- You can also grow or shrink a single cell's span directly using the `colspan` and `rowspan` inputs on **View > Table Bar**; increasing a span merges like **Merge cells** and reducing it splits like **Split cell**.
- **Repair table** is disabled on already-regular tables and is fully reversible with a single **Edit > Undo**.
- Hover over any greyed-out table command to see the exact reason it is currently unavailable (for example, needing a multi-cell block or a merged cell).
