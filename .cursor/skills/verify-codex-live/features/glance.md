# Glance status

Home shows four bots per page. Each row shows a goal, a current sentence with its age, and one progress indicator. Empty Home keeps the last bot’s name and age. Opening a bot reveals sessions, notes, results and helpers. Opening a session reveals recent actions.

## Sub-features

- `glance-home` checks waiting first, freshness order, marks, icons, words, accents, ages, goals, progress, 52px rows and no log.
- `glance-tree` checks both Garden Planner sessions and four helpers with two completed.
- `glance-detail` checks the four blocks, helper faces, halfway message, waiting, and the fallback without a note or goal.
- `glance-stale` checks the orange chip and worried face at 11 minutes and the tinted warning at 27 minutes.
- `glance-terminal` checks the second page, finished summary, stopped duration and red error icon.
- `glance-motion` checks the bob, waiting text and current pip with motion enabled and reduced.

## How to get to it (user POV)

Open Garden Planner and press Enter to see the session. HOME returns to the first page. NEXT opens the second page with Gift Shop, Notes Sync, Trip Planner and Travel Budget.

## Driving it with verify-codex-live

Launch with `--server mock --sample demo`, run doctor, then run `node .cursor/skills/verify-codex-live/verify.mjs drive glance`. Each check installs the fictional glance cast, measures the LCD, runs the geometry gate, captures screenshots and text under `glance-*`, then restores the demo cast.

## Gotchas

The clock starts when each cast is posted. Travel Budget has newer activity than its note. Only Pet Shop Site has a step count.
