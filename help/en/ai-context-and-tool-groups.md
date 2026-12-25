---
title: AI Context Isolation & Tool Groups
summary: Learn how the AI Assistant scopes MCP tools per mode, loads specialized tool groups on demand, reads offline Help, and confirms heavy actions.
keywords:
  - ai context
  - mcp tool groups
  - deferred tools
  - confirmation cards
  - search help
  - tool isolation
---

## What it is {#what-it-is}

To keep model prompts compact, accurate, and safe, the built-in AI Assistant exposes only the MCP tools that belong to your active editor mode (**FB2**, **Package**, **Manual OCR**, or **Batch Conversion**). Specialized tool groups remain deferred until needed, offline Help tools are available everywhere, and heavy, global, or destructive actions require explicit in-chat approval.

## How to use it {#how-to-use-it}

1. Work normally in **FB2**, **Package**, or **Manual OCR** mode on the AI panel's **Workspace** tab, or switch the top selector to **Batch Conversion** for folder conversions.
2. Ask the assistant to edit text, repair tables, run or write scripts, diagnose OCR pages, train custom fonts, or explain any editor feature.
3. When a task needs a deferred tool group (`tables`, `scripts`, or `font_training`), the assistant automatically activates it mid-turn and continues without restarting your request.
4. When the assistant needs exact editor documentation, it calls offline `search_help` and `read_help_topic` locally.
5. Whenever a confirmation card appears in chat, review the summary and warnings, then click **Approve & Run** (or **Approve & Apply** / **Approve & Delete**) or **Decline**.

## Options {#options}

- **Active Mode Scoping**: **FB2** exposes body/description/schema tools; **Package** exposes description/schema tools only; **Manual OCR** exposes description + OCR workflow tools; **Batch Conversion** exposes only Batch tools. Unrelated tools are excluded completely.
- **On-Demand Tool Groups (`tables`, `scripts`, `font_training`)**: Kept hidden by default to reduce context size; `tables` auto-enables when a table is open/selected, `font_training` auto-enables when Font Training is open, and any valid group unlocks on demand in the same turn.
- **Offline Built-In Help (`search_help`, `read_help_topic`)**: Available in all four contexts to look up compact (<= 4 KB) localized Help topics locally without internet access.
- **In-Chat Confirmation Cards**: Protect multi-page OCR recognition, global OCR accuracy edits, deleting referenced trained fonts, CPU font training, generating FB2 from OCR, and launching Batch Conversion runs (script writes/modifications also show a dedicated proposal dialog).

## Tips {#tips}

- Open the **Activity** log under any assistant reply to see which tool groups were activated and which Help topics were consulted.
- In non-well-formed Source XML view, the assistant restricts itself to read-only Help and safe text-mode selection tools until the XML is repaired.
- Switching between **Workspace** and **Batch Conversion** automatically swaps both the active toolset and the conversation thread.
