---
title: Writing Custom Scripts, AI Proposals, and Backups
summary: Author JavaScript script packages with script.json and index.js, understand script layers and overrides, review AI propose_script changes, and restore backups.
keywords:
  - write scripts
  - script.json manifest
  - propose_script review
  - script backups restore
  - script layers override
  - open scripts folder
---

## What it is {#what-it-is}

You can author custom ES2023 JavaScript automation scripts or customize bundled ones without administrator privileges. Scripts live as self-contained package folders running in a strict Web Worker sandbox through the global `mfbe` API, and can also be drafted, edited, and restored safely through the AI Assistant.

## How to use it {#how-to-use-it}

1. Choose **Scripts -> Open scripts folder** to open your personal scripts directory (or configure an extra folder in **Tools -> Settings... -> Other**).
2. Create `<NN_Group>/<NN_Script>/` containing `script.json`, `index.js` (`export default async function run(ctx)` awaiting `mfbe.*` calls), and an optional 16 px PNG/ICO/SVG icon; the numeric `NN_` prefix controls menu order and is hidden in menus.
3. Click **Scripts -> Reload scripts**, run your script, and test **Edit -> Undo** to verify everything reverts in one step.
4. Or ask the AI Assistant to write or modify a script: inspect every file, warning, and diff in the **Script proposal** dialog, then click **Write**, **Write and run**, or **Don't write**.

## Options {#options}

- **Script layers (highest priority first)**: `90_assistant/` (AI-saved scripts) -> custom folder (**Settings -> Other**) -> personal scripts folder -> read-only portable `user/scripts/` -> read-only bundled scripts. Matching an existing `id` in a higher layer overrides the lower script in place while keeping its hotkey and icon.
- **Manifest (script.json) & sandbox**: Requires `manifestVersion: 1`, `name` (with `en`, plus optional `ru`/`uk`), and `kind` (`menu`, `tree`, or `treeRows`), plus optional `id`, `description`, `entry`, `icon`, `defaultHotkey`, `needsSelection`, and `undoLabel`. Modules may only import files inside their own folder; network and direct filesystem access are blocked.
- **AI review dialog (propose_script)**: Shows the target folder, sandbox API warnings, editable author comment, and full code or per-file diff before writing; nothing is written or executed without your approval.
- **Automatic backups & restore**: Before the AI Assistant modifies or restores a script, the active version is archived under `script-backups/` in your data folder with a UTC timestamp; ask the assistant to list backups and restore any prior version after confirmation.

## Tips {#tips}

- To customize a bundled script, copy its folder to your personal scripts folder and keep its `id` to replace it (or change `id` and `name` to keep both); deleting your copy brings back the bundled version immediately.
- Bare `.js` files or folders with missing or invalid `script.json` manifests are skipped safely and listed with reasons in **Tools -> Settings... -> Other**.
