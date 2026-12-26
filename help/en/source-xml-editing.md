---
title: Source XML Editing and Tag Navigation
summary: Edit raw FictionBook XML with smart tag completion, folding, matching-tag jumps, and wrong-tag diagnostics.
keywords:
  - source view
  - xml editor
  - matching tag
  - wrong tag
  - tag completion
  - code folding
---

## What it is {#what-it-is}

`Source` view (`Alt+F3`) opens the book's raw FictionBook XML with syntax highlighting, collapsible folding, compact `<binary>` placeholders, and schema-aware completion.

In Package mode, `Source` view displays the generated FBD XML for the selected file in read-only mode. When a damaged FB2 file opens in Source-only mode, `Source` view lets you repair the XML before switching to other views.

## How to use it {#how-to-use-it}

1. Open `View > Source` (`Alt+F3`), or right-click any item in `Document Tree` and choose `View Source` (`Go To Source`).
2. Edit XML directly; type a space after an element name, type `</`, or press `Ctrl+Space` to open smart completion for valid FB2 tags, attributes, `#id` targets, image refs, genres, and languages.
3. Place the cursor on an opening or closing XML tag and choose `Edit > Go to matching tag` (`Alt+Shift+;`) to jump to its partner tag.
4. Choose `Edit > Go to wrong tag` (`Ctrl+Shift+;`) or run `File > Validate` (`F8`) to jump straight to mismatched, unclosed, or malformed XML tags.

## Options {#options}

- **Go to matching tag (`Alt+Shift+;`)**: Jumps between paired opening and closing tags; matching tags can also be highlighted automatically.
- **Go to wrong tag (`Ctrl+Shift+;`)**: Moves the cursor directly to the first broken or mismatched XML tag so you can fix well-formedness errors quickly.
- **Tag completion (`Ctrl+Space`)**: Suggests allowed FB2 child elements, open closing tags after `</`, attributes, and attribute values (`#id`, pictures, alignments, link types, genres, languages).
- **Fold level (Collapse / Expand)**: Folds or unfolds XML nesting levels from the Source bar while keeping large `<binary>` payloads collapsed as safe placeholders.
- **XML source editor settings (`Settings > View`)**: Configures Source font/size, line wrapping, syntax highlighting, line numbers, whitespace, EOL marks, matched-tag highlighting, and tag completion.

## Tips {#tips}

- If a broken XML file opens in Source-only mode, fix all errors using `Validate` (`F8`) and `Go to wrong tag` (`Ctrl+Shift+;`) before switching to `Body` or `Description`.
- Clicking a row in `Document Tree` scrolls `Source` view to that element's opening tag without leaving the tree; double-clicking or pressing `Enter` focuses `Source`.
- Right-click in `Source` view for standard clipboard actions plus **Paste as plain text** (`Ctrl+Shift+V`).
