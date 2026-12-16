# Codex Live verification map

This directory is the maintained source for verifying the user-facing behavior of Codex Live. Read it before driving the app, then use the matching feature file as the recipe.

The surfaces are the read-only feed (`GET /health`, `GET /summary`, `GET /events`) and the popup that renders it. `verify.mjs run` is the pass that must record a PASS for every id below. A SKIP is not a pass.

## Baseline preconditions

- Run commands from the repo root.
- `node .cursor/skills/verify-codex-live/verify.mjs launch` starts one server, one feed bridge, and the popup webview. It refuses to start a second instance while the first is alive.
- Ports are chosen at launch and printed by `doctor`. Do not assume port 8787.
- Binary launches copy `fixtures/` into a scratch directory, pin `NOW_MS=1796421000000`, and set `EVENTS_INTERVAL_MS=400` and `EVENTS_KEEPALIVE_SECS=2`. Those two interval variables are the server's own knobs.
- The popup webview is `app/` served by Vite. The skill's bridge subscribes to `/events?delta=true&schema=6` (the full 24-hour window) so the nap zone can list sleepers. `GET /summary?active=true` is still the server's active filter. The bridge publishes the same `FeedSnapshot` the Tauri shell would. It does not invent summary bodies.
- Never point a launch at a public URL. Every process binds `127.0.0.1`.

## Driving conventions

- `doctor` before the first drive, and again after a drive that failed for a reason the screen cannot explain.
- A SKIP line names the launch the check needs. Launch that instance and drive again. Do not count the skip as covered.
- Prefer visible text, `data-nav`, `data-act`, `data-id`, and `#servers`. The popup has no separate ARIA names.
- `cleanup` stops the pids this launch recorded and deletes the scratch directory. It leaves `artifacts/verify-codex-live/`.

## Proof and skip reporting

- HTTP proof is the status line and the response body.
- Popup proof is the visible text plus a screenshot and a text snapshot in the evidence directory.
- A mutation proof reads the result back through a second user-facing view: the SSE frame and the popup, or the settings list reopened after Save.
- Record the check id with every PASS, SKIP, or FAIL line.

## Feature entry contract

Each feature file starts with an H1 and one paragraph of user-visible behavior, then exactly these four H2 sections, in order:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with verify-codex-live`
4. `Gotchas`

## Features

- [Session alerts](./alerts.md) covers session transitions, acknowledgment and charm pings.

- [Glance status](./glance.md) covers Home, the subagent tree, session detail, age tiers, progress and motion.

- [Feed](./feed.md) covers health, both committed sample shapes, SSE, keepalive, delta, the token split, privacy, the weekly window, cwd bot names, and provider / nickname / model / liveness.
- [Playground](./playground.md) covers the five states, 12×12 sprites, sub-agent nicknames, the weekly limit, and a live `/events` update.
- [Drill-in](./drill-in.md) covers the Home counts, live tree, History, scrolling sessions, subagent detail, token splits and the log.
- [Feed drops](./drop.md) covers cached sleep, quiet recovery and extended outages.
- [Offline](./offline.md) covers the unreachable server screen and Retry.
- [Settings](./settings.md) covers the server URL list.
- [Reduced motion](./motion.md) covers `prefers-reduced-motion`.
- [Providers](./providers.md) covers Claude Code, Gemini CLI, and Grok Build beside Codex, and a weekly limit only where one was recorded.
- [Servers](./servers.md) covers two server URLs merged into one playground, with each agent tagged by its host.
- [Builds](./builds.md) covers the three-OS test matrix and the tag bundles for the server and the popup.
- [Agent setup](./setup.md) covers the install, status, and uninstall scripts, the loopback-only tunnel, the login name printed by status, and the container smoke test.
- [Active agents](./active.md) covers the active-only playground, the empty state, and the show-recent toggle.
- [Floating widget](./widget.md) covers auto-open, drag, the charm, the saved position, the full-screen panel policy, the transparent shell, and launch at login.
- [Grokagatchi device](./device.md) covers the buttons, the nap zone, the phrase and step fields, the shells and character pickers, the reserved Friends page, reduced motion, and the paused charm.
- [Cloud agents](./cloud.md) covers Grok Build cloud and Codex cloud in the same grid: key present or absent, status and usage mapping, the Codex CLI, id prefixes, Main versus Sleeping, GET-only reads, and keys kept out of logs.
- [Geometry](./geometry.md) covers real and messy fixture screenshots with the automatic visible-text and shell-button geometry gate.
