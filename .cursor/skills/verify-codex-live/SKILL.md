---
name: verify-codex-live
description: Drive Codex Live the way a person does. Start the feed server, request /health /summary /events, and render the popup. Use when proving the playground, drill-in, offline screen, settings, weekly limit, or reduced motion.
---

# Verify Codex Live

Codex Live has two surfaces. The server in `crates/codex-live-server` answers `GET /health`, `GET /summary`, and `GET /events`. The popup in `app/` renders that feed. This skill launches one of them, or both, and checks the feature map in `features/`. Read `features/README.md` before a drive.

A SKIP line is not a pass. `run` fails unless every id in the map passed once.

## Launch

From the repo root:

```bash
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample down
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample merged
node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --fixture fixtures/messy-real-2026-12-06.json
node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures
node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures-live
node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample stale
node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample mixed
node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample cloud
```

`mock` runs `app/scripts/mock-server.mjs`. `demo` is the six-bot cast. `down` returns HTTP 503 on every route. `merged` starts that cast plus a second mock (`--laptop`) and points the bridge at both. `--fixture fixtures/name.json` runs the mock server from that summary file and names its evidence folder `fixture-name`, so screenshots such as `messy-real-2026-12-06-geometry.png` pair with the mock file. `binary` runs `target/debug/codex-live-server` after `cargo build -p codex-live-server`. `fixtures` uses an empty proc directory. `fixtures-live` uses a fake `/proc` with one `codex exec`, which is how `samples/summary.fixtures-live.json` was produced. `stale` uses that empty proc and moves `NOW_MS` forward one hour, so every fixture session is outside the active window and still inside 24 hours. `mixed` points the same binary at the Codex fixtures plus `fixtures/claude`, `fixtures/gemini`, and `fixtures/grok`. `cloud` points the same binary at a local stand-in for the Grok Build Cloud Agents API and a fake `codex cloud list`.

Launch picks three free loopback ports and prints them. It also starts the feed bridge and Vite. The webview is the real `app/src` modules. Vite aliases `@tauri-apps/api/core` and `@tauri-apps/api/event` to `.cursor/skills/verify-codex-live/ipc-shim.mjs`, which talks only to the bridge. The bridge subscribes to `<server>/events?delta=true&schema=6` for the full window. The popup keeps Main awake-only. It folds `delta` events and publishes `FeedSnapshot`s. Ready means `/health` is ok (or 503 for `--sample down`), the bridge status is `live` or `offline` to match, and the popup URL returns 200.

If `app/node_modules` or the skill's `playwright-core` install is missing, launch installs it. The popup needs `/usr/bin/google-chrome`.

Binary launch copies `fixtures/sessions` and `fixtures/state_fixture.sqlite` into `/tmp/codex-live-verify-<run-id>-<sample>` with `cp -a` so mtimes stay put, and sets:

- `NOW_MS=1796421000000`, except `--sample stale`, which uses that value plus one hour
- `WORKSPACE=/workspace`
- `EVENTS_INTERVAL_MS=400`
- `EVENTS_KEEPALIVE_SECS=2`
- `DB_PATH`, `SESSIONS_DIR`, `PROC_ROOT`, `RUNS_DIR`, and `CODEX_HOME` inside the scratch directory
- `CLAUDE_DIR`, `GEMINI_DIR`, `GROK_HOME`, and `BOTS_PATH` pointed at paths that do not exist, except for `--sample mixed`, which points them at the copied provider fixtures and a bots file
- `CODEX_CLOUD=off`, and `GROK_DASHBOARD_API_KEY` removed, except for `--sample cloud`, which sets a fixture key, `GROK_DASHBOARD_API_BASE` to the local stand-in, and `CODEX_CLOUD_BIN` to `codex-cloud-fake.sh`
- `PROC_ROOT` contains an empty pid `1` so `/health` reports the process scan as readable. Both `fixtures-live` and `mixed` add the fake `codex exec` at pid 4242. `mixed` also appends a pending tool call to the scratch copy of the Api Server rollout. Pid 1 is not a Codex process and does not appear in the summary.

The instance file is `.cursor/skills/verify-codex-live/run/instance.json`. A second launch fails while those pids are alive.

`node .cursor/skills/verify-codex-live/verify.mjs run` launches every sample, doctors each, drives the features that combination can reach, and cleans up between them.

## Doctor

```bash
node .cursor/skills/verify-codex-live/verify.mjs doctor
```

Doctor is read-only. It passes when all three pids are alive, their command lines are the server, `bridge.mjs`, and `vite.js` this launch started, the popup URL returns 200, and the bridge status matches the sample (`live`, or `offline` with HTTP 503). Run it before the first drive and again after a failed drive whose screen does not show the failure.

## Drive

```bash
node .cursor/skills/verify-codex-live/verify.mjs drive feed
node .cursor/skills/verify-codex-live/verify.mjs drive alerts
node .cursor/skills/verify-codex-live/verify.mjs drive alerts-attached
node .cursor/skills/verify-codex-live/verify.mjs drive playground
node .cursor/skills/verify-codex-live/verify.mjs drive glance
node .cursor/skills/verify-codex-live/verify.mjs drive drill-in
node .cursor/skills/verify-codex-live/verify.mjs drive drop
node .cursor/skills/verify-codex-live/verify.mjs drive offline
node .cursor/skills/verify-codex-live/verify.mjs drive settings
node .cursor/skills/verify-codex-live/verify.mjs drive motion
node .cursor/skills/verify-codex-live/verify.mjs drive providers
node .cursor/skills/verify-codex-live/verify.mjs drive servers
node .cursor/skills/verify-codex-live/verify.mjs drive builds
node .cursor/skills/verify-codex-live/verify.mjs drive setup
node .cursor/skills/verify-codex-live/verify.mjs drive active
node .cursor/skills/verify-codex-live/verify.mjs drive widget
node .cursor/skills/verify-codex-live/verify.mjs drive device
node .cursor/skills/verify-codex-live/verify.mjs drive cloud
node .cursor/skills/verify-codex-live/verify.mjs drive geometry
```

For a fast drop drive, prefix the mock demo launch with `GG_FEED_GRACE_MS=20000`. The full run uses this shortened grace for its mock demo.

Each feature file says which launch makes every one of its ids PASS. The script prints `PASS`, `SKIP`, or `FAIL` and the observed text. Exit 0 means every applicable check passed. Exit 1 means a check failed. Exit 2 means the current instance matches none of that feature's checks.

Binary runs pin OPENCODE_DB_PATH to scratch. The debug-only fixture-http feature allows anonymous requests to the loopback dashboard fixture.

Popup checks use a 2× pixel density in headless Chrome through `playwright-core` against the system Chrome binary. Handles are visible text, `data-nav`, `data-act`, `data-id`, and `#servers`. Every browser drive also runs the geometry gate: visible text must stay inside its container and the LCD, visible text boxes must not intersect, unclipped text must fit unless it has an ellipsis, and Back/Home/Next must stay inside the egg shell without overlapping the LCD frame.

HTTP checks call the server directly. They do not trust the bridge's copy of the summary.

## Evidence

Launch writes `artifacts/verify-codex-live/<run-id>/<sample>/`. A drive adds `<feature>.log`, screenshots, and text snapshots. `run` also writes `transcript.log` and `coverage.json` in the run directory. `delta.json` is the SSE body from the live-sample delta.

Screenshots that this map asks for: `playground.png`, `drill.png`, `drop-sleeping.png`, `drop-recovered.png`, `drop-long.png`, `offline.png`, `offline-recovered.png`, `settings-error.png`, `settings.png`, `motion.png`, `delta-working.png`, `mixed.png`, `merged.png`, `active.png`, `empty.png`, `recent.png`, `widget.png`, `charm.png`, `cloud.png`, and `<sample>-geometry-{70,100,200,screen}.png` for mock geometry drives.

## Cleanup

```bash
node .cursor/skills/verify-codex-live/verify.mjs cleanup
```

Cleanup sends SIGTERM, then SIGKILL, to the process groups of the three recorded pids. It deletes the scratch directory and `run/instance.json`. It does not delete `artifacts/verify-codex-live/`. If that evidence directory is gone afterwards, cleanup has failed.

Do not kill `node` or `codex-live-server` by name.

## Helpers

The only helper is this script. Invoke it as `node .cursor/skills/verify-codex-live/verify.mjs <command>` from the repo root.

```bash
node .cursor/skills/verify-codex-live/verify.mjs map
node .cursor/skills/verify-codex-live/verify.mjs run
```

`map` checks that every feature file has the four headings, that `features/README.md` links it, and that the sub-feature ids and the script's checks are the same set. It does not start the app.

These steps are part of this Linux drive and are not what a Mac build of the Tauri app does:

- Vite serves the webview instead of the Tauri shell. The menu-bar tray and the absent Dock icon are not driven. The widget drive checks the egg, the drag command, the charm, the saved record, and the panel policy bits. It does not put a window over a full-screen Mac app.
- `bridge.mjs` subscribes and folds deltas in place of `app/src-tauri/src/feed.rs`. `feed.rs` has its own unit tests; this drive does not execute that file.
- `fixtures-live` uses a fake `/proc` instead of a real `codex exec`.
- Chrome is headless, via `/usr/bin/google-chrome`.
- Keepalive and the SSE poll are shortened with the server's env vars, as listed under Launch.
- The setup drive reads `scripts/` and the workflows. It does not start Tailscale and it does not run the container smoke test. That job is in `.github/workflows/ci.yml`.

## Maintenance

When the popup or the feed changes, run `/maintain-verification-skill` against `.cursor/skills/verify-codex-live/`. That pass re-reads each feature file and drives every id. Fix the map or the script when the app's behavior is still right. Report a product regression instead of rewriting the map to match a bug.
