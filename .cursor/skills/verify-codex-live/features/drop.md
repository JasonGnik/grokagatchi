# Feed drops

When a live feed goes quiet, the grid keeps its live appearance for 12 seconds. Then the bots close their eyes in place. The grid wakes automatically when the feed returns. A longer outage opens RESTING.

## Sub-features

- `drop-recovery` checks the cached grid, sleeping sprites, “zzz resting…” tag, recovery without a connection screen, and the RESTING page after the grace window.

## How to get to it (user POV)

Open Home with a live feed. Pause the server, browse the sleeping bots, then resume it. Pause it again for the full grace period to see the retry controls.

## Driving it with verify-codex-live

```bash
GG_FEED_GRACE_MS=20000 node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo
node .cursor/skills/verify-codex-live/verify.mjs doctor
node .cursor/skills/verify-codex-live/verify.mjs drive drop
node .cursor/skills/verify-codex-live/verify.mjs cleanup
```

The drive stops the mock twice and restarts it on the same port. It captures `drop-brief.png`, `drop-sleeping.png`, `drop-recovered.png`, and `drop-long.png` with matching text snapshots.

## Gotchas

The bridge reads the override at launch. Without it the second outage takes three minutes. The desktop app always uses three minutes. The first outage must be short enough to recover before grace expires.
