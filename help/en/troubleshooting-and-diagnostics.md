---
title: Troubleshooting & Diagnostics
summary: Diagnose editor errors with logs, recover broken FB2 XML, resolve AI service or OCR pack problems, and inspect skipped user files.
keywords:
  - troubleshooting
  - diagnostics
  - error log
  - broken xml
  - ai connection error
  - ocr missing pack
  - proxy certificate
---

## What it is {#what-it-is}

When something behaves unexpectedly — a malformed FB2 file, an AI service error, a missing OCR language pack, or a custom dictionary or script not appearing — Maxima Fiction Book Editor provides built-in diagnostic tools and rotating errors-only logs (`logs/mfbe-errors.log`) that never store book text or API keys.

## How to use it {#how-to-use-it}

1. **Check the error log**: Open `Help -> About` and click **Open log folder** to view `logs/mfbe-errors.log` (up to `5 x 1 MB` rotating files). Attach this log and `mfbe --version` when reporting a bug.
2. **Fix broken FB2 XML**: Switch to `View -> Source` to inspect malformed markup. Run `File -> Validate` (`F8`) to jump to schema or XML errors; while XML is not well-formed, the AI assistant stays in safe Source text mode so you can select and repair the broken fragment.
3. **Test AI connectivity**: Open `Tools -> Settings... -> AI assistant` and click **Test connection** or **Fetch models**. Behind a corporate proxy or custom CA, configure `https_proxy` / `http_proxy` / `no_proxy` (and `SSL_CERT_FILE` on Linux) before starting the editor.
4. **Check OCR packs & training precision**: Open `Tools -> Settings... -> OCR` to verify required language packs are installed and enabled. Font training requires high-accuracy (`best`) packs rather than `fast` legacy packs.
5. **Inspect skipped user resources**: Check the **Not used** list in `Settings -> Other` (scripts, genres, `blank.fb2`) or `Settings -> View` (Hunspell dictionaries) to see why a file was ignored.

## Options {#options}

- **Error log (`Help -> About -> Open log folder`)**: Captures crash, RPC, network, and subsystem errors without saving book text, paths of private content, or API keys.
- **Validation (`File -> Validate`, `F8`)**: Checks full FB2 2.1 schema compliance and lists line/column locations for every issue.
- **Settings Not used lists**: Reports missing `script.json`, unpaired `.aff`/`.dic` dictionary files, unsupported encodings, or shadowed tags.

## Tips {#tips}

- If an installed language pack is disabled in `Settings -> OCR`, recognition and batch PDF OCR refuse to substitute another language silently — enable the pack or download it in `Settings -> OCR`.
- On Linux AppImage systems without unprivileged user namespaces (e.g., Ubuntu 24.04+), the editor disables the Chromium sandbox automatically with a log notice, or you can install the `.deb` package which ships an AppArmor profile.
