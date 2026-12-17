# Offline

When the server does not answer, the popup says so in plain words. It does not show the address it tried or the raw error. After three failed attempts with no cached feed, or three minutes without a fresh feed after a drop, the bots rest while the app keeps trying.

## Sub-features

- `offline-screen` shows a sleeping sprite, RESTING, "Bots are resting", "Can't reach your server", "Is Tailscale on? Your bot's computer may be asleep. Retrying…", Retry, Settings, and Advanced. The LCD has no URL and no raw error. Test in Advanced shows the raw error.
- `offline-retry` keeps that page while the server is down, then replaces it with the working grid after Retry and the server answers.

## How to get to it (user POV)

- Open the popup while the configured server is refusing the feed.
- Read the plain offline sentence. The address and the raw error stay off the device.
- Choose ADVANCED, then TEST, to see the raw error.
- Choose RETRY once the server is back.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample down`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports HTTP 503 and bridge status `offline`.

- **Screen.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive offline`. The LCD reads RESTING, "Bots are resting", "Can't reach your server" and the Tailscale hint. It does not contain the server host or HTTP 503. Advanced lists the URL. Test shows HTTP 503, and the LCD still does not. Evidence gains `offline.png` and `offline.txt`.
- **Retry.** Choose RETRY while the server is still down. The plain page remains. The drive then starts the demo server on the same URL and chooses RETRY again. The heading reads WORKING. Evidence gains `offline-recovered.png`.

## Gotchas

- The down server returns 503 on every route, including `/health` and `/events`. That text is the Test result, not the LCD.
- During a [feed drop](./drop.md) the grid stays awake for 12 seconds, then shows sleeping bots until the three-minute mark. Retry waits are 1s, 2s, then 3s until the grace expires and 10s thereafter. A wall-clock jump retries immediately.
- CONNECTING is the screen before the first byte. After about 10 seconds with no summary it adds "Can't reach your server. Is Tailscale on?"
- Retry recovery replaces the down process with `mock-server.mjs --demo` on the same port. Cleanup still stops that process, because launch's pid record is updated.
