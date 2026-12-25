---
title: Managing Trained OCR Fonts
summary: Inspect iterations and CER, rename, set Project Default, assign to areas safely, export, install, or delete trained fonts.
keywords:
  - project trained fonts
  - manage trained fonts
  - project default font
  - iteration cer
  - export traineddata
  - install trained font
  - delete project font
---

## What it is {#what-it-is}

Custom fonts trained in Manual OCR mode are stored directly inside your `.fb2ocr` project archive alongside their confirmed line datasets and iteration history. The `Project Trained Fonts` manager (`OCR Training -> Project Trained Fonts...`) lets you inspect training results, organize fonts, control which font `Auto` areas inherit, reuse fonts in other books, or remove unneeded models cleanly.

## How to use it {#how-to-use-it}

1. Open `OCR Training -> Project Trained Fonts...` to view every custom font in the current `.fb2ocr` project along with its base language pack, iteration number, `Validation CER` improvement, confirmed line count, and assigned area count.
2. Click `Open in Trainer...` to add more confirmed lines or run another iteration, or click `+ New Font...` to create a separate font (for example, for italics, headings, or a second language).
3. Click `Rename...` to give a font a clear name, or `Set as Project Default` / `Clear Project Default` to control what `Auto` areas use on future recognition.
4. Assign a trained font to specific areas directly from each area's `Lang:` selector on the page toolbar or context menu—assigning a font never overwrites already-recognized text until you re-recognize.
5. Share a successful font outside the project with `Export .traineddata...` or `Install to OCR Folder...`, or remove it with `Delete`.

## Options {#options}

- **Open in Trainer... / + New Font...**: Launches the font trainer for an existing font or creates a new project font (optionally forking training lines from another font).
- **Set / Clear Project Default**: Sets `Auto (<font>)` for future recognition across `Auto` areas without altering any already-recognized or edited text.
- **Rename...**: Updates a font's unique display name throughout the project and area assignments.
- **Export .traineddata... / Install to OCR Folder...**: Saves a portable `.traineddata` file or installs and enables it directly in `Settings -> OCR` for other books.
- **Delete**: Removes the font and its training lines; any assigned areas are automatically reassigned to the font's base language pack while preserving their already-recognized text.

## Tips {#tips}

- When installing a trained font to your OCR folder, keep the base language prefix (for example `rus_mybook`) so language and script metadata stay intact in other books.
- Changing Project Default or assigning a trained font to an area is safe—run `Re-recognize Area` or `Recognize Pages...` explicitly when you want updated text.
- Keep separate project fonts when a book uses distinct typefaces for body text, footnotes, or secondary scripts.
