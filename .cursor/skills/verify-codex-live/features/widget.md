# Floating widget

The popup is a frameless shell on the desktop. It is on screen when the app opens, it remembers where it was and whether it was the shell or the charm, and it can start at login. Drag the shell from anywhere that is not a button, a bot, or a corner grip. Drag a corner to scale the whole device, and that size is remembered. Double-click the LCD for a larger screen-only window, and double-click again for the shell. The nub collapses it to a 72×92 charm with the busiest bot and a count. Click the charm to open the shell again. The window is the shell: the page behind it is transparent, and the corner of the box is not part of the drawing.

## Sub-features

- `widget-open` shows the egg as soon as the popup loads, expanded, with launch at login on. The shell id is `lemon-pop` and `settings.json` has an empty bot-to-character map.
- `widget-drag` drags from the egg and not from a button or a bot cell.
- `widget-charm` collapses to an 84×100 charm and expands again. The count stays on the lower right of the LCD. The needs-you mark sits on the left of the shell, inside the window and clear of the energy pellets. Dragging the charm does not expand it.
- `widget-position` saves placement and logical position, and a reloaded popup is still the charm.
- `widget-spaces` locks the macOS panel policy: always on top, every Space, full-screen auxiliary, status level.
- `widget-shape` is a transparent window sized to the egg, with the screen inside the shell and the corner outside it.
- `widget-resize` scales the egg from a dotted corner grip. Hover shows the size, the drag keeps the 400 by 500 ratio, and the scale is remembered. The grip commits that scale in either direction. `prepare_resize` arms the minimum and maximum. macOS does not implement `startResizeDragging`, so the grip does not call it.
- `widget-shrink` drags the grip down from 150% to a smaller size and then to the 100% minimum, for the egg and for the screen-only window. Cmd or Ctrl Minus does the same step.
- `widget-grip` gives the corner a hit of at least 24 by 24 pixels inside the egg, with a resize cursor and a hover state. In screen-only the same grip stays inside the rounded screen, clear of the transparent corner.
- `widget-screen` double-clicks the LCD into a screen-only window that reflows wider than the shell LCD, and double-clicks back. The mode is remembered.
- `widget-login` toggles launch at login and keeps the choice after a reload.

## How to get to it (user POV)

- Open Codex Live. The egg is already on the desktop. You do not click the tray icon first.
- Drag the egg by its shell. Buttons and bots still click. Drag a corner to resize. Double-click the LCD to drop the shell, then double-click again to bring it back.
- Press MIN. A small charm remains, with a sprite and a count. Drag it, or click it to open the egg.
- Quit and open the app again. It comes back in the same place, egg or charm as you left it.
- In settings, LAUNCH AT LOGIN is on until you turn it off.
- Put a window full screen. The egg stays on top of it. The tray icon still shows, hides, and quits.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.

- **Open.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive widget`. The egg is visible, the body is not paused, placement is `expanded`, and launch at login is on. Nothing was clicked to reveal it. `cargo test --manifest-path app/src-tauri/Cargo.toml --lib settings_roundtrip` passes: a missing file is shell `lemon-pop` with an empty character map, a saved map loads back, and an unknown shell id is kept. The popup's shell id matches that default, and the bridge reports the same id with `characters` `{}`.
- **Drag.** The shell carries `data-tauri-drag-region="deep"`. The nub carries `data-tauri-drag-region="false"`. A press on the shell, inside the corner grips, asks the bridge to drag. A press on button A does not, and neither does a press on a bot cell. B back on the drill returns to the rows.
- **Resize.** Drag the bottom-right grip 80 pixels. The scale lands between 1.15 and 1.25, width over height stays 400/500, and a reload keeps that scale. The check then restores scale 1.
- **Screen.** Double-click the LCD top bar. The egg hides, the window is 520 by 496, the top bar still drags, a row still opens, and Esc goes back. A reload stays on the screen. Double-click again and the egg is back at 400 by 500.
- **Charm.** Press the nub. The charm window is 84 by 100, the shell is hidden, the badge is a count above zero, and a sprite is on the charm. The needs-you mark is left of the energy pellets and still inside the window. The count stays on the lower right. Drag the charm. It stays collapsed and the bridge records the drag. Click the charm. The shell and its top bar return. Evidence gains `charm.png`.
- **Position.** `cargo test --manifest-path app/src-tauri/Cargo.toml --lib chrome_roundtrip` passes: a missing file is the default, a saved logical position and a collapsed placement load back, and an older file without the login field stays on. Then MIN, reload the popup, and the charm is still the thing on screen. Click it to open the egg again.
- **Spaces.** `cargo test --manifest-path app/src-tauri/Cargo.toml --lib fullscreen_policy` passes. The policy opens on launch, does not hide on blur, is transparent, undecorated, always on top, on every Space, and is a non-activating panel at level 25 (`NSStatusWindowLevel`) with collection behavior `canJoinAllSpaces | stationary | fullScreenAuxiliary` (`1 | 16 | 256`).
- **Shape.** The body and the shell backgrounds are transparent, the body has no border, the egg path does not cover the corner at (2, 2) and does cover (240, 360), the LCD fill is opaque, the shell box is 400 by 500, and the bridge was asked to size the window to that box. Evidence gains `widget.png`.
- **Login.** Open settings with button C. LAUNCH AT LOGIN is pressed. Turn it off, reload, and it is still off. Turn it on and press C to leave settings.

## Gotchas

- This drive runs in Chrome, not in the Tauri window. The bridge stands in for `window.json`, `drag_window`, `set_scale`, and `set_screen`. It does not create an NSPanel.
- The resize grip is a 28px target inside the egg, not the transparent corner. A drag there scales the device. A drag on the shell moves the window.
- `fullscreen_policy` locks the numbers the macOS code passes to AppKit. `nspanel_bits_match_policy` runs only on a Mac and checks those numbers against `tauri-nspanel`. Neither test can put a window over a full-screen app. That still needs a person, on a Mac, with a full-screen app in front.
- Launch at login in this drive is the saved flag. The real app also calls `tauri-plugin-autostart`. A person has to log out and back in to see the app start.
- The tray icon, the missing Dock icon, and the transparent window corners against a real desktop are the same kind of check: the policy and the CSS are what this drive can see.
