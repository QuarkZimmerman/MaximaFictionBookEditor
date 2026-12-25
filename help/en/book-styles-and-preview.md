---
title: Book Styles & Reader Preview
summary: Edit FB2 CSS stylesheets, apply or remove named styles in Body view, toggle live book styles, and inspect reader Preview.
keywords:
  - styles view
  - css stylesheet
  - named style
  - show book styles
  - preview
  - remove named style
---

## What it is {#what-it-is}

The Styles view edits embedded FB2 `<stylesheet>` CSS rules, named styles apply class-based formatting to chosen text or blocks, **Show Book Styles** renders those stylesheets live while editing, and **Preview** opens a full-window e-book reader view of the document.

## How to use it {#how-to-use-it}

1. Open **View > Styles** and click **Add style...** to create a rule for an FB2 element (such as `p`, `section > title`, or `epigraph p`) or a **Named style** class (for example `letter`, stored as `.letter`).
2. Select the rule in the left list, type standard CSS declarations in the right editor with property and value completion, and click **Apply** (`Ctrl+Enter`, `Cmd+Enter` on macOS).
3. In Body view, select text or place the caret in a paragraph, verse, subtitle, text author, table, or cell, then choose **Style > Named Style** (or the Body context menu) and pick a class to apply `<style name="...">` or a block `style` attribute.
4. Choose **Style > Named Style > Remove Named Style** to clear a named style from the selection or element at the caret.
5. Toggle **View > Show Book Styles** to render book stylesheets inside Body view, or press `Shift+F5` (**View > Preview**) to inspect the book as a reader renders it.

## Options {#options}

- **Add style... / Rename... / Remove / New stylesheet**: Manage CSS rules and stylesheets in the Styles view; renaming a used class offers to update all references in the book.
- **Style > Named Style**: Lists classes defined in the book's stylesheets, or shows **No named styles** (disabled) until at least one class selector is defined.
- **Remove Named Style**: Removes the named style from selected text or from the element at the caret.
- **View > Show Book Styles**: Draws the book's own CSS over Body view while keeping editing marks (caret, selection, spellcheck, IDs, table marks) on top; disabled while **Fast Mode** (`F5`) is active.
- **View > Preview (Shift+F5)**: Full-window read-only reader preview opened at the current element, with clickable links, **Back** (`Alt+Left`), footnote popups, and **Close** (`Esc`).

## Tips {#tips}

- Only valid FB2 selectors and standard CSS properties are accepted; non-CSS or unreadable stylesheets are preserved untouched, and conflicting rules across stylesheets are reported by **Validate**.
- Hover over faintly underlined named-style text in Body view to see every active named style and any undefined class names.
- **Show Book Styles** blocks dangerous CSS rules that would hide text, shrink it unreadably, block pointer input, or fetch external network resources.
