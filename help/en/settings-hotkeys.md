---
title: Keyboard Shortcuts & Hotkeys
summary: Browse command groups, record custom keyboard shortcuts, resolve collisions, reset defaults, and see fixed system chords.
keywords:
  - hotkeys
  - keyboard shortcuts
  - custom shortcut
  - shortcut collision
  - fixed shortcut
  - settings hotkeys
---

## What it is {#what-it-is}

The **Hotkeys** tab (`Tools -> Settings... -> Hotkeys`) displays every customizable command grouped by area, lets you record new key combinations, warns immediately about conflicts or reserved OS chords, and lets you remove or restore default shortcuts.

## How to use it {#how-to-use-it}

1. Open `Tools -> Settings...` and select **Hotkeys**.
2. Pick a category in **Groups** (`File`, `Edit`, `Navigation`, `Style`, `View`, `Tools`, `Symbols`, `Scripts`), then select a command in **Commands**.
3. Read the command's **Current shortcut**, optional read-only **Fixed shortcut**, and **Description**.
4. Click the **Shortcut** field and press your desired key combination; check the **Assigned to** box for collision or validity messages.
5. Click **Assign** to bind the captured chord (displacing any colliding command), **Delete** to unbind the current shortcut, or **Default** to restore the command's factory shortcut.
6. Click **OK** or **Apply** to activate and save your changes (or **Cancel** to discard all scratch edits).

## Options {#options}

- **Groups & Commands**: Organizes all visible commands alphabetically per group along with their currently active chords; AI commands are hidden while AI is disabled.
- **Shortcut Capture & `Assigned to`**: Records chords and checks whether the combination is free, already assigned to another command, invalid (`Wrong shortcut!` for typing or OS-reserved keys), or blocked by a fixed shortcut.
- **Actions (`Default`, `Delete`, `Assign`)**: Restores the selected command's default binding (asking confirmation if another visible command currently uses it), removes its assignable shortcut, or applies the captured chord.
- **Fixed System Shortcuts**: `Ctrl+S` (`Cmd+S` on macOS) is permanently fixed to `File -> Save` alongside its assignable shortcut (`F2`); it appears on a read-only **Fixed shortcut** line and cannot be reassigned.

## Tips {#tips}

- Shortcuts match by physical key position, so chords like `Ctrl+B` or `Ctrl+F` keep working regardless of whether your keyboard is in English, Russian, or Ukrainian layout.
- Bare `Tab` and `Escape` remain active for dialog navigation while the **Shortcut** box is focused.
- Changes stay in a scratch copy until you press **OK** or **Apply**, making it safe to experiment and cancel if needed.
