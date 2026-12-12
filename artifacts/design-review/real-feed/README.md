# Grokagatchi popup review

The geometry drive captured the running webview in Chrome with the mock feed. Each row has a Bot and Log capture at 100% and screen-only. For example, compare [OpenCode on the shell](messy-bot-row-3-100.png) with [OpenCode in screen mode](messy-bot-row-3-screen.png). The filenames use `messy-{bot,log}-row-{index}-{100,screen}.png`.

| Row | Bot capture | Log capture | What to look for |
|---|---|---|---|
| 0 | [Codex](messy-bot-row-0-100.png) | [Log](messy-log-row-0-100.png) | Current and next steps, new tokens and dimmed cached tokens, one line for two finished steps |
| 1 | [Cursor cloud](messy-bot-row-1-100.png) | [Log](messy-log-row-1-100.png) | PR #12 from activity, two commit subjects, no invented PR status |
| 2 | [Cursor cloud](messy-bot-row-2-100.png) | [Log](messy-log-row-2-100.png) | Sibling with zero commits and no plan |
| 3 | [OpenCode](messy-bot-row-3-100.png) | [Log](messy-log-row-3-100.png) | OpenCode mark on the row, Codex ring and bare Cursor cube in the header |
| 4 | [Cloud](messy-bot-row-4-100.png) | [Log](messy-log-row-4-100.png) | PR #11 |
| 5 | [Codex](messy-bot-row-5-100.png) | [Log](messy-log-row-5-100.png) | Finished run with a large cached count |
| 6 | [Cloud](messy-bot-row-6-100.png) | [Log](messy-log-row-6-100.png) | Last top-level agent, PR #1 |
| 7 | [Helper](messy-bot-row-7-100.png) | [Log](messy-log-row-7-100.png) | Working child of row 0 |
| 8 | [Helper](messy-bot-row-8-100.png) | [Log](messy-log-row-8-100.png) | Finished child of row 0 |

Compare rows 0 and 3 with `lemon-01-bot-agents.png` and the layout of `smoke-01-bot-agents.png` in Design Studio's `reviews/codex-live-popup/v2/agents/png/`. The captures use Lemon Pop. Compare row 1 with `lemon-02-bot-cursor-cloud.png`, and row 0's log with `lemon-03-log-collapsed.png`. For `lemon-04-log-quiet.png`, see the [ten-minute threshold](messy-quiet-10m-screen.png). Only that extra capture uses a controlled clock. The other timestamps reflect the age of the fixtures when the drive ran.

## Gate evidence

All three runs of `bash /workspace/codex-live/ember/gate.sh` exited 0 at 70%, 100%, 200% and screen-only. Evidence directories are under `artifacts/verify-codex-live/`.

| Fixture | Local run | Coverage per size |
|---|---|---|
| Demo | `20261212T003507Z-66af` | Four awake bots and their lead logs |
| Real | `20261212T003516Z-3965` | Empty Main with two sleeping bots, [shell](real-main-100.png) and [screen](real-main-screen.png) |
| Messy | `20261212T003519Z-8774` | [Main](messy-main-100.png), [screen](messy-main-screen.png), seven agents and two helpers, each with a matching log |
