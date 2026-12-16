# Session alerts

A compact bubble sits on the upper-right shoulder of the expanded device. It shows the bot, a colored status, one line of the outcome and +N for additional alerts. In screen-only mode the bubble sits above the LCD. A collapsed charm has an attached window that flips left near the right edge. Hiding or minimizing the device leaves a tailless bubble near the top right of the work area.

## Sub-features

- `alerts-session` checks a silent baseline, idle turns and helper finishes, all four alert kinds, reduced motion, panel reload, opening sessions, the charm ping, HOME, queued dismissals and both settings. The bridge rejects the removed native notification and attention commands. The drive also checks that the app never calls them.
- `alerts-attached` checks the rendered device in every skin, screen-only mode, both sides of the charm and the hidden fallback. It checks that the bubble fits inside the main window, clears the LCD, brand and collapse buttons, and points into the egg.

## How to get to it (user POV)

Leave Alerts ON in Settings. Finish or stop a task, trigger an error or request input. A helper’s explicit request goes to its parent session. Waiting and idle turns stay silent. Click the bubble to open the session, click × to show the next alert or press HOME to clear the queue. Sound OFF mutes only the chirp. Alerts OFF clears the queue and disables the Sound control while preserving its setting.

## Driving it with verify-codex-live

Run these commands from the repository root.

```bash
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo
node .cursor/skills/verify-codex-live/verify.mjs doctor
node .cursor/skills/verify-codex-live/verify.mjs drive alerts
node .cursor/skills/verify-codex-live/verify.mjs drive device
node .cursor/skills/verify-codex-live/verify.mjs cleanup
```

The alerts drive includes placement. Use `node .cursor/skills/verify-codex-live/verify.mjs drive alerts-attached` for placement alone. Compare `artifacts/attached2/<skin>-{expanded,charm,left,hidden}.png` for Lemon Pop, Smoke and Pearl (`bubble`). Check `screen-only.png`, `settings-sound-on.png`, `settings-sound-off.png` and `settings-alerts-off.png` in the same directory. The popup never draws an extra charm or count badge.

## Gotchas

The mock serves synthetic data as a live feed. Try Demo in the app suppresses alerts. The placement drive embeds the real alert page and positions it using the same cases as Rust. On a Mac, drag across monitors, resize and collapse with an alert visible. Check that the window follows and flips without taking focus. Hide and restore the device, then confirm that only one bubble appears and macOS stays quiet.
