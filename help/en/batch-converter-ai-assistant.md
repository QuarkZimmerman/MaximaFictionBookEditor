---
title: Batch Conversion with the AI Assistant
summary: Switch the AI panel to Batch Conversion to configure jobs, pick folders privately, launch confirmed modal runs, and diagnose reports.
keywords:
  - batch ai assistant
  - batch conversion tab
  - folder selection privacy
  - batch proposal card
  - diagnose batch report
  - custom naming pattern ai
---

## What it is {#what-it-is}

The AI Assistant panel includes a dedicated **Batch Conversion** context tab with its own in-memory conversation thread, completely separate from your **Workspace** chat. It exposes only Batch Converter and offline Help tools, letting you configure conversion jobs, pick folders privately, launch confirmed batch runs, and analyze the latest report in plain language.

## How to use it {#how-to-use-it}

1. Open the AI panel (`View -> AI Assistant` or `Ctrl+Shift+A` / `Cmd+Shift+A`) and switch the top context selector from **Workspace** to **Batch Conversion**.
2. Describe the job you want (for example, export FB2 to EPUB with subfolders, transliterated `%a% - %t%` filenames, or import scanned PDFs with Ukrainian and English OCR).
3. When source or destination folders are needed, the assistant triggers the native OS folder picker so you choose each folder directly.
4. Ask to start the conversion: review the **Confirm Batch Conversion Run** card in chat and click **Approve & Run** (or **Decline**).
5. Upon approval, the modal Batch Converter dialog opens and runs automatically with live progress and **Cancel**.
6. Once finished, ask the assistant to summarize the report, group failure or skip causes, or suggest fixes for problem files.

## Options {#options}

- **Separate Batch Thread**: Switching between **Workspace** and **Batch Conversion** preserves each in-memory chat separately without mixing book edits and batch tasks.
- **Configuration & Naming**: Updates persisted Batch Converter settings including direction, formats, per-format export overrides, PDF OCR, worker count, overwrite, ZIP, and custom `%t%`/`%a%`/`%s%`/`%sn%` naming patterns.
- **Privacy-Safe Folder Picker**: Raw OS filesystem paths are never sent to or accepted from the AI service; the assistant sees only whether a folder is configured and its short folder name.
- **In-Chat Run Confirmation**: Displays direction, formats, folder names, overwrite warning, and unattended-run notice before launching the modal Batch Converter.
- **Report Diagnosis**: Reads sanitized summary counters, grouped failure/skip causes, and relative display paths from the latest run (whether started via AI or manually).

## Tips {#tips}

- You can open `Tools -> Batch Converter...` anytime to inspect or tweak the exact settings the assistant staged before starting.
- If a batch run stops with skips or failures, ask the assistant to filter by failed, skipped, fixed, or OCR items to pinpoint recurring causes quickly.
- Switching back to **Workspace** keeps your Batch conversation in memory for the current session until you click **Clear** or restart the editor.
