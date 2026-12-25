---
title: FB2 Structural Blocks (Bodies, Titles, Epigraphs, Poems, Cites)
summary: Insert semantic FictionBook 2.1 structural blocks from the Add menu to organize chapters, verses, and quotes.
keywords:
  - fb2 blocks
  - insert title
  - epigraph annotation
  - poem cite
  - text author
  - add body
---

## What it is {#what-it-is}

FictionBook 2.1 relies on semantic block elements rather than raw visual spacing so e-book readers can format chapters, poems, epigraphs, and notes cleanly across devices.

The `Add` menu inserts valid FB2 structural containers (`<body>`, `<title>`, `<epigraph>`, `<annotation>`, `<text-author>`, `<poem>`, and `<cite>`) at the current caret or selection in `Body` view.

## How to use it {#how-to-use-it}

1. Place the caret inside the target body, section, epigraph, poem, or quote in `Body` view (or select paragraphs to wrap into a poem or quote).
2. Choose a structural element from the `Add` menu, the Commands toolbar, or its keyboard shortcut.
3. Type the heading, annotation, verse lines, or signature text; press `Enter` for new lines or use `Edit > Clone container` (`Ctrl+Enter`) to add another stanza or sibling block.
4. Review the document hierarchy in `Document Tree` (`Ctrl+F5`) and verify schema compliance with `File > Validate` (`F8`).

## Options {#options}

- **Add > Body (`Alt+Shift+B`)**: Appends a new `<body>` to the book (commonly used for notes or comments bodies).
- **Add > Title (`Ctrl+T`)**: Adds a `<title>` block to the current body, section, poem, or stanza.
- **Add > Epigraph (`Ctrl+N`)**: Inserts an `<epigraph>` block at the start of a body, section, or poem.
- **Add > Annotation (`Ctrl+J`)**: Inserts a section `<annotation>` block right after the section title and epigraphs.
- **Add > Text author (`Ctrl+D`)**: Adds a `<text-author>` signature paragraph inside an epigraph, poem, or cite block.
- **Add > Poem (`Ctrl+P`) / Cite (`Alt+C`)**: Inserts or wraps the selection in a `<poem>` (with `<stanza>` and `<v>` verses) or a `<cite>` quotation block.

## Tips {#tips}

- Hover over a greyed-out `Add` command to see the exact caret position required by the FB2 schema.
- Inside a `<poem>`, press `Ctrl+Enter` (`Clone container`) to start a new `<stanza>` cleanly.
- Sections in FB2 cannot mix loose paragraphs and subsections at the same level; use `Split container` or `Document Tree` moves to reorganize chapters.
