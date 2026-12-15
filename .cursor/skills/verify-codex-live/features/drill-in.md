# Drill-in

Home shows one tile per awake bot. Bot shows the live tree. Sessions and subagents share a scrolling view with the goal, full current note, progress, model and effort, token counts, subagents and activity. History and the step log remain available.

## Sub-features

- `overview-home` checks the Home sprite and counts, absence of logs and tokens, and the project, action and minute boundary on Bot. It checks the next session after a poll and a full nine-bot grid.
- `overview-tree` checks the unclipped “4 live” and “6 subagents” counts and four nested rows with a check for the finished subagent, stable ID selection across a poll, and scrolling to the fourth session.
- `overview-history` checks the “5 past” count, only the five past sessions and BACK to Bot.
- `overview-agent` checks the project label, current action with elapsed time, busy count, all four sidekick sprites including a finished one, three or more timestamped activities, scrolling in both directions and BACK to the selected session.
- `drill-activity` checks the VT323 action line, minimum 16px type, ellipsis and absence of raw commands.
- `drill-log` keeps the expanded log closed on Bot and checks the newest four actions and relative times on Agent, including file names, a test outcome and a generic command. Raw event kinds stay hidden.
- `drill-scroll` compares the whole 300-plus-character note with the feed, checks the type and absence of clipping, uses the wheel in both directions and pages to the oldest activity before wrapping to the goal.
- `drill-subagents` checks all four notes or fallback phrases, status marks, individual and combined token counts, keyboard selection, click and Enter into the same session layout, BACK to the exact selection and HOME.
- `drill-model-labels` checks that Bot rows omit model labels and that Session and log headers show the model and effort, including a helper with a different effort and a session with only a model. It also verifies that long labels ellipsize on Session and log screens.
- `drill-tokens` checks uncached input plus output, cache shown separately, compact formatting, and omission of invented splits for database totals.

## How to get to it (user POV)

Choose a pet. Use arrows or the wheel to move through sessions. NEXT opens History. Enter on a session opens Agent. Use the wheel or arrows to scroll. NEXT advances a window and wraps at the end. Select a subagent with the arrows or pointer and press Enter or click to open it. Enter without a selected subagent opens the step log. BACK returns one level. HOME returns to the pets.

## Driving it with verify-codex-live

Launch the mock demo, run doctor, then run `node .cursor/skills/verify-codex-live/verify.mjs drive drill-in`. The drive posts a synthetic multi-session cast to the mock, reverses its feed order, and restores the demo after each check. Inspect `overview-{home,tree,history,agent}.png` and `drill.png` plus `model-{bot,session,log,helper,only,long-*}.png` with the corresponding text snapshots.

## Gotchas

The four active sessions have six live children and one finished child. Five finished sessions appear only in History. Night Owl has a database total only. Long model labels stay on one line and ellipsize. The Bot preview can ellipsize. The full Now text continues across windows. The scroll and subagent checks hold the mock reviewer in place while comparing the page with the feed.
