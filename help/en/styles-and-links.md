---
title: Paragraph Styles, Inline Formatting, Links, and Footnotes
summary: Apply FB2 paragraph and inline styles, create hyperlinks and footnotes, and jump between notes and references.
keywords:
  - styles
  - subtitle
  - text author
  - hyperlink
  - footnote
  - goto footnote
  - links bar
---

## What it is {#what-it-is}

The `Style` menu controls block-level FB2 paragraph styles (`Normal`, `Text Author`, `Subtitle`) and hyperlinks/footnotes (`<a>`), while the Commands toolbar adds inline formatting (`Strong`, `Emphasis`, `Strikethrough`, `Sub`, `Sup`, `Code`).

Paired with the `Links Bar` (`View > Links Bar`) and `Edit > Go to footnote or reference`, these tools let you build navigable internal cross-references, web links, and reader-ready footnotes.

## How to use it {#how-to-use-it}

1. Place the caret in a paragraph and switch its block style with `Style > Normal` (`Alt+N`), `Style > Text Author` (`Alt+A`), or `Style > Subtitle` (`Alt+S`); toggle inline marks such as Strong (`Ctrl+B`) or Emphasis (`Ctrl+I`) on selected text.
2. Select link text and choose `Style > Link...` (`Ctrl+L`) to target an element `#id` (listed in book order) or an `http`/`https` web URL.
3. Select a reference mark (such as `[1]` or `*`) and choose `Style > Footnote...` (`Ctrl+W`) to create a note link and jump to its matching section in the `notes` body.
4. Edit an active link's `Href` or an element's `ID` in the `Links Bar` (`Alt+H`), remove links via `Style > Remove link` (`Ctrl+U`), or toggle between note and reference via `Edit > Go to footnote or reference` (`Ctrl+Backspace`).

## Options {#options}

- **Normal / Text Author / Subtitle (`Alt+N` / `Alt+A` / `Alt+S`)**: Switches the paragraph at the caret between `<p>`, `<text-author>`, and `<subtitle>`.
- **Link (`Ctrl+L`)**: Wraps selected text in an `<a>` link pointing to an internal `#id` or external web address.
- **Footnote (`Ctrl+W`)**: Creates a footnote reference (`type="note"`) and inserts or opens its note section in the `notes` body.
- **Remove link (`Ctrl+U`)**: Removes `<a>` link markup from the selection while keeping its visible text intact.
- **Go to footnote or reference (`Ctrl+Backspace`)**: Jumps from a footnote marker to its note text, and back from the note to the reference in the text.

## Tips {#tips}

- Rest the pointer on a footnote marker for half a second to preview the note's text in a tooltip.
- `Ctrl+click` (`Cmd+click` on macOS) follows internal links inside the book and opens `http`/`https` URLs in your browser; `Ctrl+Backspace` jumps back.
- In the `Links Bar`, press `Alt+Down` or `F4` inside `Href` to filter and select any `#id` target in the book.
