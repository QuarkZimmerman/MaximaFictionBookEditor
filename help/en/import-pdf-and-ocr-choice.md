---
title: Importing PDFs, OCR Choice, and OCR Language Settings
summary: Import text or scanned PDFs via embedded text, Automatic OCR, or Manual OCR Editor, and manage bundled or downloaded Tesseract language packs in Settings -> OCR.
keywords:
  - import pdf
  - automatic ocr
  - manual ocr editor
  - ocr language packs
  - tessdata_best
  - settings ocr
---

## What it is {#what-it-is}

**File -> Import -> PDF File...** converts PDF books (or PDFs inside `.zip` archives) into FB2 2.1. Editor-exported PDFs and searchable text PDFs import directly from their structure or layout without OCR. When a scanned or image-based PDF requires recognition, you can choose one-shot **Automatic OCR** or interactive **Manual OCR Editor** mode using offline Tesseract language packs.

## How to use it {#how-to-use-it}

1. Choose **File -> Import -> PDF File...** and pick a `.pdf` or `.zip` file (check or clear **Use OCR for scanned or image-based text** in the dialog).
2. For scanned pages with OCR enabled, choose **Automatic OCR** (direct conversion to FB2) or **Manual OCR Editor** (interactive page cleanup, area zoning, and verification) when prompted.
3. To open any PDF straight into interactive zoning — even a text-layer PDF — choose **File -> Import -> PDF File (Manual OCR)...**.
4. Open **Tools -> Settings... -> OCR** to select active languages, add downloaded `.traineddata` packs, or change Manual OCR import DPI and default view.

## Options {#options}

- **Use OCR (Settings -> Imports -> PDF)**: Sets the default state of the **Use OCR** checkbox in **File -> Import -> PDF File...** and Batch Converter; searchable text PDFs and editor-exported PDFs never run OCR.
- **Bundled high-accuracy packs**: Ten trainable `tessdata_best` language packs ship offline (`eng`, `rus`, `ukr`, `bel`, `deu`, `fra`, `ita`, `pol`, `por`, `spa`) alongside orientation detection (`osd.traineddata`).
- **Enabled OCR languages & Auto-detect**: Check the languages to recognize in **Settings -> OCR**. With **Automatically detect language** on, OCR detects orientation and language among checked packs; turning it off passes all checked packs directly to Tesseract.
- **OCR language files folder**: Use the default folder or pick a custom folder. Click **Open OCR folder** to drop extra `.traineddata` files downloaded via the `tessdata_best` link (user packs override bundled packs of the same name), then click **Refresh**.
- **Manual OCR import & view**: Sets page import resolution to **Current** (native scan DPI, 300 DPI for vector pages) or **Fixed DPI** (`100`-`600`), and picks the default page view (**Fit Page**, **Fit Width**, or **100%**).
- **Structure & formatting detection (`Settings -> OCR`)**: Independently toggle **Auto-detect titles and subtitles**, **Auto-detect italic and bold formatting**, and **Auto-detect superscript and subscript** (all enabled by default); list bullet markers (`•`) are detected automatically before Tesseract runs.

## Tips {#tips}

- Keep only the languages actually present in your book checked under **Enabled OCR languages** for faster, more accurate detection.
- Choose **Manual OCR Editor** when scans have multi-column layouts, footnotes, illustrations, skew, or faded print that benefit from manual area zoning and Scan Cleanup.
- Password-protected PDFs prompt for a password; companion `.fbd` files in a `.zip` archive can supply book metadata on import.
