# Session alerts

The bot’s charm pops up beside Grokagatchi with the outcome, time and any queued count. The device stays usable. When hidden, it stays hidden until you open a session. A collapsed charm also pings with a count.

## Sub-features

- `alerts-session` checks a silent baseline and helper finish, one Web App finish popup and native message, reduced motion, reload, opening from expanded and collapsed placements, the charm ping, HOME, queued dismissals and the Alerts toggle.

## How to get to it (user POV)

Leave Alerts ON in Settings. Finish a task and click the popup to open the session. Minimize the device and stop a task. Tap the bouncing charm to expand it, then press HOME to acknowledge. When several alerts arrive, click × to dismiss just the one showing. Turn Alerts OFF to clear the queue.

## Driving it with verify-codex-live

Run these commands from the repository root.

```bash
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo
node .cursor/skills/verify-codex-live/verify.mjs doctor
node .cursor/skills/verify-codex-live/verify.mjs drive alerts
node .cursor/skills/verify-codex-live/verify.mjs drive device
node .cursor/skills/verify-codex-live/verify.mjs cleanup
```

Look for WEB APP · FINISHED and “Added digest filters” in `alerts-popup.txt`. The main LCD stays clear in `alerts.png`. Check `alerts-charm.png` for a count of 1. The drive saves finished, stopped, waiting, error, needs_you and queued PNGs in `artifacts/alert-popup/`.

## Gotchas

The mock serves synthetic data as a live feed. Try Demo in the app suppresses alerts. Only the demo mock accepts the alerts layout on POST /cast. The bridge records notifications and connects a second browser page to the main queue. Check native focus, placement beside a visible device, and top-right placement with the device hidden on a Mac.
