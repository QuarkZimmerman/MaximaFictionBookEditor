---
title: General Settings & Preferences
summary: Configure saving, `.bak` backups, startup mode, external file handling, resource folders, version checks, plus language and theme.
keywords:
  - settings other
  - general preferences
  - backup bak
  - startup mode
  - version check
  - interface language
  - dark light theme
---

## What it is {#what-it-is}

`Tools -> Settings...` opens the Preferences dialog for configuring Maxima Fiction Book Editor. The **Other** tab controls file saving and `.bak` backups, cursor restoration, keyboard layout switching, custom resource folders, pasted images, non-breaking spaces, externally opened files, startup mode, and automatic version update checks. Interface language (`English`, `Russian`, `Ukrainian`, or `System default`) and theme (`System`, `Light`, `Dark`) sit under the **View** tab (**Common** group).

## How to use it {#how-to-use-it}

1. Open `Tools -> Settings...` from the main menu.
2. Select **Other** for saving, backup, folder, startup, external file, and update-check preferences (or **View** to switch **Language** and **Theme**).
3. Adjust any options; for custom **Scripts**, **Genres**, or **Template** folders, uncheck **Default folder** and browse or type a path, or click **Open ... folder** to inspect the active folder.
4. Click **Apply** to test changes immediately without closing the dialog, **OK** to save and close, or **Cancel** to discard edits.

## Options {#options}

- **Language, Theme & Editable Comboboxes (`View` / `AI`)**: Sets interface language, UI theme, and editable font or AI model comboboxes—click the dropdown arrow to browse recommended plus installed system fonts (or fetched AI models) without clearing the current text, filter by typing, or click Clear (`×`) to reset.
- **Save File**: Configures **Default encoding**, **Keep Encoding**, and **Keep Backup Copy of the Previous Version (.bak)** when saving books.
- **Open File**: Enables **Restore Position** (reopens at the previous cursor location) and **Switch keyboard layout when a document is opened** on supported systems.
- **Resource Folders**: Sets default or custom **Scripts folder**, **Genres folder** (`*.genres.tsv`), and **Template folder** (`blank.fb2`), showing effective sources and any ignored files.
- **Images & Non-breaking space**: Controls **Insert clear images**, **Ask for non clear image insertion**, **Paste images as** (PNG/JPEG and JPEG quality `1–100`), and the visible NBSP marker (`□`, `▫`, `◦`, or plain space).
- **Books opened from outside & Startup**: Chooses how files opened from the OS behave (`Ask`, `Open it in the running window`, `Open it in a new window`) and **Startup mode** (`FB2 editing mode` or `Package editing mode`).
- **Version check**: Sets automatic update check frequency (`at every start`, `once a day`, `once a week`, `once a month`, or `never`). On writable Linux AppImage installs, a newer release also offers **Update Now** alongside **Open Release Page** and **Later**.

## Tips {#tips}

- Keep **Keep Backup Copy of the Previous Version (.bak)** enabled so you always retain the prior saved copy alongside the file.
- If a custom script, genre file, or `blank.fb2` template is skipped, check the **Not used** list under its folder box for the exact reason.
- You can also check for updates manually anytime via `Help -> Check for new version...`.
