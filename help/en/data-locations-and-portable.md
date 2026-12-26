---
title: Data Locations & Portable Mode
summary: Where settings, user scripts, dictionaries, genres, templates, OCR packs, and logs are stored in installed and portable copies.
keywords:
  - data locations
  - user folders
  - portable mode
  - settings json
  - log folder
  - appdata xdg
  - blank fb2
---

## What it is {#what-it-is}

Installed copies of Maxima Fiction Book Editor store configuration, user content, and error logs in standard per-user operating system folders so upgrades preserve your setup without administrator rights. Portable copies keep all settings, scripts, dictionaries, genres, templates, AI service config, and logs inside a local `user` folder beside the program so you can move the whole folder between computers or run from a USB drive.

## How to use it {#how-to-use-it}

1. To open your active resource folders directly in the OS file manager, use **Open scripts folder**, **Open genres folder**, or **Open template folder** in `Tools -> Settings... -> Other`, **Open dictionaries folder** in `Settings -> View`, or **Open log folder** in `Help -> About`.
2. To run in **Portable Mode** on Windows, unzip the portable archive and launch `bin/mfbe.exe`; everything is stored inside `bin/user`.
3. To enable **Portable Mode** with a Linux AppImage, create a folder named `<AppImage-filename>.home` next to the `.AppImage` file; user data is then kept under `<AppImage-filename>.home/user`.
4. On macOS or unpacked Linux builds, create a writable `user` folder next to `mfbe.app` (macOS) or the executable (Linux) before launching.

## Options {#options}

- **Configuration files**: `settings.json`, `hotkeys.json`, `recent.json`, `positions.json`, `exclusions.txt`, and `batch-converter.json` live in `%APPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.config/maxfbeditor/` (Linux), or `~/Library/Application Support/Maxima Fiction Book Editor/` (macOS).
- **User content**: `custom.dic`, `blank.fb2`, `genres/`, `scripts/`, `dictionaries/`, and `ai-services.json` live in `%APPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.local/share/maxfbeditor/` (Linux), or `~/Library/Application Support/Maxima Fiction Book Editor/` (macOS).
- **Error logs & cache**: Rotating `logs/mfbe-errors.log` (`5 x 1 MB`) lives in `%LOCALAPPDATA%\Maxima Fiction Book Editor\` (Windows), `~/.local/state/maxfbeditor/` (Linux), or `~/Library/Logs/Maxima Fiction Book Editor/` (macOS).
- **Layered resource lookup**: User resources load additively in order — folder chosen in `Settings`, per-user data folder, portable `user` folder, then built-in resources.
- **Linux AppImage self-update**: When running a writable `.AppImage`, **Update Now** downloads the matching-architecture release strictly over HTTPS, verifies its SHA-256 against `SHA256SUMS`, atomically replaces the exact `.AppImage` file (keeping your filename and `.home` portable folder intact), and relaunches reopening your saved book or OCR project. Read-only locations explain why in-place update is unavailable and offer **Open Release Page**.

## Tips {#tips}

- If a portable `user` folder is read-only (for example on a shared drive), the editor still reads its extra genres, scripts, dictionaries, and template while saving personal settings to your per-user folder.
- Bundled scripts, genres, and dictionaries are never overwritten by user folders; files you add simply extend them.
