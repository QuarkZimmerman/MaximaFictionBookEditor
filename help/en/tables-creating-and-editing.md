---
title: Creating & Editing Tables
summary: Insert FB2 tables, add or remove rows and columns, edit table attributes on the Table Bar, and select or delete tables.
keywords:
  - insert table
  - table rows
  - table columns
  - table bar
  - delete table
  - select table
---

## What it is {#what-it-is}

FB2 tables (`<table>`, `<tr>`, `<th>`, `<td>`) can be inserted and edited directly in Body view, in Description rich fields (Annotation and History), and in Source view. Every structural change is recorded as a single Undo step.

## How to use it {#how-to-use-it}

1. Place the caret where a table is allowed and choose **Add > Table** (`Alt+T`) to open **Table properties**.
2. Set **Rows** (`1–999`), **Columns** (`1–64`), and optionally tick **Header row** or **Header column**, then click **OK**.
3. Click inside a cell or drag across a rectangular block of cells, then use **Edit > Table structure** (or right-click and open **Table structure**) to insert or delete rows and columns.
4. Use **Select table** to select the entire `<table>` for copying or moving, or **Delete table** to remove it completely.
5. Enable **View > Table Bar** to edit `Table ID`, `Table Style`, cell `ID`, `style`, `Cell language`, `colspan`, `rowspan`, `tr align`, `th, td align`, and `th, td valign`.

## Options {#options}

- **Add > Table (Alt+T)**: Opens **Table properties** to insert a new table; remembers your last confirmed dimensions and header choices for the session.
- **Insert row above / Insert row below**: Inserts empty rows above or below the caret's row or the selected block.
- **Delete row**: Removes the caret's row or all rows covered by the selected block.
- **Insert column to the left / Insert column to the right**: Inserts empty columns to the left or right of the caret's column or the selected block.
- **Delete column**: Removes the caret's column or all columns covered by the selected block.
- **Select table / Delete table**: Selects or removes the entire table.

## Tips {#tips}

- When a table has only one row or one column, or when your selection covers every row or column, **Delete row** and **Delete column** are disabled; use **Delete table** instead.
- Table cells accept inline images only (**Add > Inline image** or **Inline image...** in the cell context menu).
- On the **Table Bar**, block-wide attributes (`style`, `Cell language`, alignments) apply to every selected cell at once, while `ID`, `colspan`, and `rowspan` apply to the active head cell.
- **Add > Table** also works in Source view when the cursor stands between valid sibling elements inside a container that permits `<table>`.
