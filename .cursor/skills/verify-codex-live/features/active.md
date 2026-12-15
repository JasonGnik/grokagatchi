# Active agents

The main LCD shows bots that are awake. Recent finished and stopped results with tagged progress appear on Home. Older inactive bots appear in Sleeping. The server's active filter is still `GET /summary?active=true`: a process that is alive, a session updated within 120 seconds, or a sub-agent of an active parent. The widget subscribes to the full 24-hour window and splits that list itself. The weekly energy stays in the header. When all sessions are asleep, the LCD says "No bots working right now".

## Sub-features

- `active-only` shows the live Api Server tree and hides stale bots such as Docs Bot.
- `active-empty` shows the playground scene and "No bots working right now" when every agent is stale, and keeps the weekly limit.
- `active-recent` starts with Data Tools hidden, and the nap zone brings back the sleepers, while the error alert stays on Main.

## How to get to it (user POV)

- Open the popup. The cells are the bots working right now.
- Press C to open the nap zone. Press C until you are back on Main.
- When indexed threads exist but the window is empty, Main shows “No recent sessions” and the indexed count. See [device-layout](device.md).

## Driving it with verify-codex-live

Preconditions:

- `active-only` needs `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures-live`.
- `active-empty` needs `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample stale`. That sample is the Codex fixtures with the clock moved forward one hour and no live process.
- `active-recent` needs `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`.
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.

- **Active only.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive active` on `fixtures-live`. `GET /summary` includes Docs Bot. `GET /summary?active=true` keeps Api Server and its sub-agents, drops Docs Bot, and keeps the same weekly percent. The popup shows API SERVER, hides DOCS BOT, and keeps the weekly energy line. Evidence gains `active.png`.
- **Empty.** Run the same drive on `stale`. `GET /summary` still has agents. `GET /summary?active=true` has none and still has a weekly percent. The popup shows "No bots working right now", the weekly energy line, "WORKING 0", the sleeping count and last bot, with no tiles or bot output. Evidence gains `empty.png`.
- **Nap zone.** Run the same drive on `demo`. Data Tools and Mail Client are absent from Main. The nap strip shows an Error alert. Press C. Data Tools and Mail Client appear, and that press acknowledges the alert. Press C until Main returns and Data Tools leaves. Evidence gains `recent.png`.

## Gotchas

- `GET /summary` without `active=true` is the full window, and that is what the popup subscribes to. Main still hides bots that are not awake. Comparing Main to the unfiltered summary will show sleepers the screen is supposed to hide.
- A done sub-agent of a live parent stays on the default screen. A done lead whose process is gone and whose session is older than 120 seconds does not.
- `stale` moves `NOW_MS` forward by one hour. Do not compare that server to `samples/summary.fixtures.json`.
- A cloud agent is active while its run is working. The 120 second local window does not apply to it. A finished cloud agent can be newer than 120 seconds and still stay off Main.
