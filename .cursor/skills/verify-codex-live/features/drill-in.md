# Drill-in

Home summarizes one session per bot. Bot shows the live tree. Agent shows one session with its sidekicks and recent actions. History and Stats are secondary screens.

## Sub-features

- `overview-home` checks the Home sprite, latest project and action, the minute boundary, absence of logs and tokens, and the identities and counts on Bot. It checks the next session after a poll and the three pages of nine bots too.
- `overview-tree` checks the unclipped “4 live” and “6 helpers” counts and four nested rows with a check for the finished helper, stable ID selection across a poll, and scrolling to the fourth session.
- `overview-history` checks the “5 past” count, only the five past sessions and BACK to Bot.
- `overview-agent` checks the project label, current action with elapsed time, busy count, all four sidekick sprites including a finished one, three visible entries in the timestamped scrollable log, Stats and return.
- `drill-activity` checks the VT323 action line, minimum 16px type, ellipsis and absence of raw commands.
- `drill-log` keeps the expanded log closed on Bot and shows a mapped earlier line on Agent without raw event kinds.
- `drill-model` keeps the model ID off the LCD and shows run usage on Stats.
- `drill-tokens` checks uncached input plus output, cache shown separately, compact formatting, and omission of invented splits for database totals.

## How to get to it (user POV)

Choose a pet. Use arrows or the wheel to move through sessions. NEXT opens History. Enter on a session opens Agent. Scroll for helpers, select a helper for its own log, press Enter for the full log or NEXT for Stats. BACK returns one level. HOME returns to the pets.

## Driving it with verify-codex-live

Launch the mock demo, run doctor, then run `node .cursor/skills/verify-codex-live/verify.mjs drive drill-in`. The drive posts a synthetic multi-session cast to the mock, reverses its feed order, and restores the demo after each check. Inspect `overview-{home,tree,history,agent}.png` and `drill.png` with the corresponding text snapshots.

## Gotchas

The four active sessions have six live children and one finished child. Five finished sessions appear only in History. Night Owl has a database total only. The visible action can ellipsize without changing the underlying text.
