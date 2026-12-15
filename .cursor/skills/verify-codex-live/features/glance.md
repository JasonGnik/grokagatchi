# Glance status

Home shows one tile per awake bot with live session and subagent counts. Opening a bot reveals sessions, notes, results and subagents. Opening a session reveals recent actions.

## Sub-features

- `glance-home` checks the tile grid, names, counts, sprites and waiting badge. Logs, status lines and results stay off Home.
- `glance-tree` checks both Garden Planner sessions and four subagents with two completed.
- `glance-detail` checks Goal, Now, Progress, Subagents, newest-first Activity with relative times, subagent faces, halfway message, waiting, and the fallback without a note or goal.
- `glance-stale` checks the orange chip and worried face at 11 minutes and the tinted warning at 27 minutes.
- `glance-terminal` checks Sleeping, finished summary, stopped duration and red error icon.
- `glance-motion` checks the bob, waiting text and current pip with motion enabled and reduced.

## How to get to it (user POV)

Open Garden Planner and press Enter to see the session. Scroll to the subagents and Activity. HOME returns to the grid. NEXT opens Sleeping with Gift Shop and Notes Sync.

## Driving it with verify-codex-live

Launch with `--server mock --sample demo`, run doctor, then run `node .cursor/skills/verify-codex-live/verify.mjs drive glance`. Each check installs the fictional glance cast, measures the LCD, runs the geometry gate, captures screenshots and text under `glance-*`, then restores the demo cast.

## Gotchas

The clock starts when each cast is posted. Travel Budget has newer activity than its note. Only Pet Shop Site has a step count.
