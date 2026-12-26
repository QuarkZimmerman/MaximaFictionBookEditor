---
title: AI Assistant Overview & Setup
summary: Use the AI Assistant panel or Ask AI popup with free, custom OpenAI-compatible, or local models, privacy notices, and Undo support.
keywords:
  - ai assistant
  - ask ai
  - openai compatible
  - ollama lm studio
  - privacy notice
  - thinking effort
  - settings ai
---

## What it is {#what-it-is}

The built-in **AI Assistant** helps you edit and proofread FB2 books, update metadata, work with Manual OCR projects, and configure Batch Conversions. You can interact via the side panel (`View -> AI Assistant`, `Ctrl+Shift+A` / `Cmd+Shift+A`) for multi-turn conversations or the inline **Ask AI...** popup (`Ctrl+K` / `Cmd+K`) for quick edits to selected text in Body or Source view.

## How to use it {#how-to-use-it}

1. Open `Tools -> Settings...` and select the **AI assistant** tab.
2. Pick a mode: **Free service (no registration)**, **My own service and key** (cloud API or local server such as Ollama / LM Studio), or **Disabled**.
3. For a custom service, enter the API **Address** (or pick from **Well-known services**), optional **Key**, and **Model** (or click **Fetch models**), then click **Test connection**.
4. Optionally adjust **Thinking effort** if your chosen model supports reasoning levels, and click **OK**.
5. Open the panel with `Ctrl+Shift+A` (`Cmd+Shift+A` on macOS) or select text and press `Ctrl+K` (`Cmd+K` on macOS) for **Ask AI...**.
6. Review the first-use privacy notice before your first request to a remote hosted service; use **Undo** in the panel or `Edit -> Undo` to revert any request's changes in one step.

## Options {#options}

- **Free service (no registration)**: Uses bundled free endpoints; customize entries via **Edit list** and **Reload list**.
- **My own service and key**: Connects to OpenAI-compatible providers (presets for OpenAI, Anthropic, Google Gemini, xAI Grok, OpenRouter) or local servers like Ollama (`http://127.0.0.1:11434/v1`) and LM Studio (leave **Key** empty when not needed).
- **Disabled**: Removes the AI Assistant from menus, toolbar, and shortcuts and loads zero AI modules; offline Help stays fully functional.
- **Privacy & First-Use Notice**: Before contacting a hosted service for the first time, lists exactly what is sent (instruction, session chat, book title/outline, read fragments, editor name/version). Local loopback servers skip the notice. API keys, raw OS file paths, binaries, and scan images are never sent. Revoke consent anytime with **Withdraw**.
- **Thinking effort**: Selects reasoning depth (`Model's default` or `Minimal` to `Maximum`) when supported by the model.

## Tips {#tips}

- Every AI edit is validated before committing and grouped into a single `Edit -> Undo` step; clicking **Stop** during a request discards partial changes.
- Watch the **Activity** log inside the panel to see exactly which fragments were read or modified without printing full book text.
- If a model describes a change without applying it, reply `"Do it"` to trigger the edit tool.
