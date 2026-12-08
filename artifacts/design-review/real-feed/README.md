# Real-feed design review screenshots

Copied from the geometry gate's real-fixture runs (`bash /workspace/codex-live/ember/gate.sh`, all exit=0):

- messy: `artifacts/verify-codex-live/20261208T171250Z-1499/fixture-messy-real-2026-12-06/`
- real: `artifacts/verify-codex-live/20261208T171247Z-751d/fixture-real-summary-2026-12-06/`

| Build shot | Closest mock | What it proves |
|---|---|---|
| `messy-bot-row-0-100.png`, `messy-bot-row-0-screen.png` | `reviews/codex-live-popup/v2/agents/png/lemon-01-bot-agents.png` | selected Codex agent: 14px logo, nickname, activity, 6px dot, 2px `#FFE14A` inset; Now + Steps (pips + current/next) + tokens (new vs dimmed cache, never spend/prices) |
| `messy-bot-row-1-100.png`, `messy-bot-row-1-screen.png` | `reviews/codex-live-popup/v2/agents/png/lemon-02-bot-cursor-cloud.png` | Cursor cloud selected: Now status + PR line + `Tool Cursor cloud`, no steps, no token line |
| `messy-bot-row-2-100.png`, `messy-bot-row-2-screen.png` | lemon-02 (cloud sibling) | second cloud run in the 3-row following window |
| `messy-log-row-0-100.png`, `messy-log-row-0-screen.png` | `reviews/codex-live-popup/v2/agents/png/lemon-04-log-quiet.png` | `Quiet 46h 7m - may be stuck` subtitle in `#FFE14A` (fixture clock is stale by design) |
| `messy-log-row-1-100.png`, `messy-log-row-1-screen.png` | `reviews/codex-live-popup/v2/agents/png/lemon-03-log-collapsed.png` | cloud log rows, plain English, no doubled verbs |
| `messy-log-row-2-100.png`, `messy-log-row-2-screen.png` | lemon-04 (quiet) | quiet subtitle on the second cloud run |
| `messy-main-100.png`, `messy-main-screen.png` | `reviews/codex-live-popup/v2/agents/png/smoke-01-bot-agents.png` | Main tile grid at 100% and screen-only |
| `real-main-100.png`, `real-main-screen.png` | lemon-01 (empty variant) | real feed: `WORKING 0`, `No bots working right now`, `2 sleeping`, `Last: Grokagatchi, 47h ago` inside the LCD |
