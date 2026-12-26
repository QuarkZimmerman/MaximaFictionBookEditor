---
title: FBD ZIP Package Mode and Exporting FBD Descriptors
summary: Pack non-FB2 books with paired FBD metadata files in ZIP archives, or export a standalone FBD descriptor.
keywords:
  - fbd
  - package mode
  - zip package
  - export fbd
  - auto cover
  - non-fb2 metadata
---

## What it is {#what-it-is}

FictionBook Description (`.fbd`) files store FB2 bibliographic metadata and cover art for books in non-FB2 formats such as PDF, EPUB, MOBI, DjVu, DOC, DOCX, TXT, or RTF.

**Package** mode edits one or more non-FB2 book files together with their matching `.fbd` files inside a single ZIP package, while `Export as FBD...` extracts the `<description>` and cover from an open FB2 book into a standalone `.fbd` file.

## How to use it {#how-to-use-it}

1. Choose `File > New > Package` to create an empty FBD ZIP package, or open an existing FBD ZIP archive via `File > Open...`.
2. In the **Package Files** sidebar (`View > Package Files`), click **Add files...** (`+`) to attach one or more non-FB2 book files.
3. Click a file in the sidebar to edit its metadata and cover in `Description` view, or switch to `Source` view to inspect its read-only generated FBD XML.
4. Run `File > Validate` (`F8`) to check every descriptor in the package, then save the archive with `File > Save` (`F2`) or `File > Save As...`.
5. To export a standalone `.fbd` file from an open FB2 document instead, choose `File > Export > Export as FBD...`.

## Options {#options}

- **Package Files sidebar**: Displays attached book files, metadata/cover readiness badges, and right-click commands (`Import description...`, `Add/Replace/Clear cover`, `Remove from package`).
- **Export as FBD**: Writes only the current FB2 book's `<description>` and cover image to a separate `.fbd` file without altering the open book.
- **Startup mode (`Settings > Package`)**: Sets whether MFBE opens in **FB2 editing mode** or **Package editing mode** on launch.
- **Automatic cover import (`Settings > Package`)**: Automatically renders the first page of added PDFs or extracts embedded covers from EPUB and MOBI/AZW3 files.

## Tips {#tips}

- Each book file in a package must have a unique base name so its companion `<name>.fbd` does not collide; `.fb2`, `.fbd`, and archive files cannot be added as payload files.
- In Package mode, the AI assistant automatically limits itself to description-only tools for the currently selected package file.
- `Export as FBD...` validates the description first and warns before writing if errors exist.
