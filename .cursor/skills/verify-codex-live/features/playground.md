# Playground

Home shows one status row per bot. Open the bot to see its sessions and subagents.

## Sub-features

- `playground-states` shows working, thinking and error rows on Home.
- `playground-sprites` checks 12×12 sprite coordinates and working and thinking faces.
- `playground-subs` checks subagent names, activities and statuses in session detail.
- `playground-limit` checks the weekly usage ring, its accessible label and the absence of the server host.
- `playground-live` checks subagent status changes after the next feed event.

## How to get to it (user POV)

- Open the popup. On macOS that is the menu-bar icon. On other systems it is the app window.
- This drive opens the webview URL printed by `doctor`.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.
- The demo cast includes every state and the nicknames explorer, worker-1, and worker-2.

- **States and sprites.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive playground`. Check the working and thinking sprites, their 12×12 view boxes and the error row.
- **Sub-agents.** The same drive finds explorer, worker-1, and worker-2 in `.hr`, matching nicknames in `GET /summary`. Each row shows the current note or its `plain_activity` fallback, blank when both are absent. The count under each name has no `$`.
- **Weekly limit.** Check the provider count, remaining allowance and arc on the Codex ring.
- **Live update.** A subagent changes status without a reload. Inspect `playground.png` and `playground.txt`.

## Gotchas

- The older finished demo bot is in Sleeping. The error stays on Home.
- `samples/summary.fixtures.json` is every agent `done`. Driving the playground against it does not cover the states. The drive SKIP lines say to launch `--sample demo`.
- Scroll down to see subagent activities above Activity. Wait for a subagent to change status.
- The Linux drive renders the Vite webview. The macOS tray, the missing Dock icon, and hide-on-blur are a different entry point and this map does not cover them.
