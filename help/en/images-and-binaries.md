---
title: Images and Binary Objects
summary: Insert block, inline, and section images, attach binary files, replace or rename picture IDs, and export images.
keywords:
  - images
  - inline image
  - section image
  - binary object
  - picture chooser
  - jpeg png
---

## What it is {#what-it-is}

FictionBook stores pictures inside the document as Base64 `<binary>` objects (JPEG or PNG) linked from `<image l:href="#id"/>` elements in text, sections, or the cover page.

The `Add` menu lets you place block, inline, and section images or embed standalone binary files, while `Links Bar` and `Description > Binary objects` manage references, captions, previews, and IDs.

## How to use it {#how-to-use-it}

1. Place the caret in `Body` view and choose `Add > Image` (`Ctrl+M`) for a block illustration, `Add > Inline image` (`Alt+M`) inside a text line, or `Add > Section image` (`Ctrl+G`) for a section-level picture.
2. When prompted, pick **From File...** to embed and insert a picture immediately, or **Empty Picture** to insert a placeholder (`#undefined`) and assign its image later.
3. To attach one or more image files to the book without placing them yet (such as cover art), choose `Add > Add Binary Object...`.
4. Double-click any empty, missing, or external picture — or click an image and open the `Href` dropdown on `Links Bar` — to choose an embedded image with live previews, or edit its `Image title` caption.

## Options {#options}

- **Add > Image (`Ctrl+M`)**: Inserts a block `<image>` before a paragraph, between split halves, after it, or in place of an empty paragraph.
- **Add > Inline image (`Alt+M`)**: Inserts an inline `<image>` directly inside a paragraph line (for small symbols or formulas).
- **Add > Section image (`Ctrl+G`)**: Adds an `<image>` directly inside the current `<section>` or `<body>` container.
- **Add > Add Binary Object**: Embeds one or more files as `<binary>` entries; non-JPEG/PNG formats are converted to JPEG or PNG on save.
- **Binary objects list (`Description`)**: Click a thumbnail to view at natural size, or use **Rename...** to rename a binary ID and update every reference in one undo step.

## Tips {#tips}

- You can also paste images from the clipboard or drag and drop image files into `Body` view; configure paste format and JPEG quality in `Tools > Settings... > Other`.
- Right-click any picture in `Body` view or `Document Tree` to **Show picture**, **Change picture...**, or **Save image as...**.
- Images with transparency show a small corner switch to preview them on white or on the page's own background (never saved to the book).
