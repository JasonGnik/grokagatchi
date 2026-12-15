# Drill-in

Home shows one tile per awake bot. Bot shows the live tree. Agent shows one session with its sidekicks and recent actions. History and Stats are secondary screens.

## Sub-features

- `overview-home` checks the Home sprite and counts, absence of logs and tokens, and the project, action and minute boundary on Bot. It checks the next session after a poll and a full nine-bot grid.
- `overview-tree` checks the unclipped “4 live” and “6 subagents” counts and four nested rows with a check for the finished subagent, stable ID selection across a poll, and scrolling to the fourth session.
- `overview-history` checks the “5 past” count, only the five past sessions and BACK to Bot.
- `overview-agent` checks the project label, current action with elapsed time, busy count, all four sidekick sprites including a finished one, three visible entries in the timestamped scrollable log, Stats and return.
- `drill-activity` checks the VT323 action line, minimum 16px type, ellipsis and absence of raw commands.
- `drill-log` keeps the expanded log closed on Bot and shows a mapped earlier line on Agent without raw event kinds.
- `drill-model` checks that Stats shows run usage and omits the model ID.
- `drill-model-labels` checks that Bot rows omit model labels and that Session and log headers show the model and effort, including a helper with a different effort and a session with only a model. It also verifies that long labels ellipsize on Session and log screens.
- `drill-tokens` checks uncached input plus output, cache shown separately, compact formatting, and omission of invented splits for database totals.

## How to get to it (user POV)

Choose a pet. Use arrows or the wheel to move through sessions. NEXT opens History. Enter on a session opens Agent. Scroll for subagents, select a subagent for its own log, press Enter for the full log or NEXT for Stats. BACK returns one level. HOME returns to the pets.

## Driving it with verify-codex-live

Launch the mock demo, run doctor, then run `node .cursor/skills/verify-codex-live/verify.mjs drive drill-in`. The drive posts a synthetic multi-session cast to the mock, reverses its feed order, and restores the demo after each check. Inspect `overview-{home,tree,history,agent}.png` and `drill.png` plus `model-{bot,session,log,helper,only,long-*}.png` with the corresponding text snapshots.

## Gotchas

The four active sessions have six live children and one finished child. Five finished sessions appear only in History. Night Owl has a database total only. Long model labels stay on one line and ellipsize. The visible action can ellipsize without changing the underlying text.
