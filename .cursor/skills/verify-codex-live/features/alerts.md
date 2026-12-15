# Session alerts

A new session alert shows the bot on the LCD until acknowledged. A collapsed device pings and keeps the alert when expanded.

## Sub-features

- `alerts-session` checks a silent baseline and helper finish, one Web App finish banner and native message, click-through to the session, and a stopped alert while collapsed.

## How to get to it (user POV)

Leave Alerts ON in Settings. Finish a task, tap the banner, then minimize the device while another task runs. Stop it and tap the bouncing charm. Press HOME to acknowledge.

## Driving it with verify-codex-live

Run these commands from the repository root.

```bash
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo
node .cursor/skills/verify-codex-live/verify.mjs doctor
node .cursor/skills/verify-codex-live/verify.mjs drive alerts
node .cursor/skills/verify-codex-live/verify.mjs cleanup
```

Look for WEB APP FINISHED in `alerts-banner.txt` and `alerts.png`, and a count of 1 in `alerts-charm.png`. The drive checks both animations while ordinary ticking is paused.

## Gotchas

The mock demo serves synthetic data as a live feed. The in-app Try Demo mode suppresses alerts. Only the demo mock accepts the alerts layout on POST /cast. The bridge records notifications without displaying macOS UI.
