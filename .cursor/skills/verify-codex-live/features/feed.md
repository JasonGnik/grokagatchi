# Feed

The feed is the read-only JSON and SSE API. A person can `curl` it, and the popup renders nothing until it arrives. Token figures are counts. Cached input is its own field and is never a price. `new_tokens` is this run's uncached input plus output. Each sub-agent has its own phrase, status, and start time. A rule table fills those lines. No model call does.

## Sub-features

- `feed-empty-health` checks a missing Codex home, both input flags false, a setup hint and zero agents.
- `feed-health` reports that the database, the sessions directory, and the process scan are readable.
- `feed-summary-fixtures` matches `samples/summary.fixtures.json` with the clock pinned and no live process.
- `feed-summary-live` matches `samples/summary.fixtures-live.json` when a codex process holds the Api Server session open.
- `feed-sse` sends one full `summary` event first, on `/events` and on `/events?delta=true&schema=6`.
- `feed-keepalive` sends a `: keepalive` comment while the summary is not changing.
- `feed-tokens` keeps cached input, fresh input, output, and reasoning as separate counts, with reasoning inside output.
- `feed-new-tokens` sets `new_tokens` to uncached input plus output, and leaves it at zero when the source is not a rollout.
- `feed-sub-status` gives every sub-agent `plain_activity`, a `status` that matches its state, and its own `started_at`.
- `feed-privacy` leaves prompts, credentials, prices, and process command lines out of the public body.
- `feed-weekly` reports the weekly window (`window_minutes` 10080), the used percent, and the reset timestamp.
- `feed-bots` names each agent from the first folder of its cwd.
- `feed-fields` gives every agent a provider, a state, a liveness, a model, and a nickname.
- `feed-liveness` includes `live`, `recent`, and `inactive` together on the live sample.
- `feed-nickname` includes the sub-agent nicknamed Epicurus, with provider `codex` and model `gpt-6.2-sol`.
- `feed-delta` after the first summary, sends one `delta` whose `upserted` agent is the session that just started a tool, and the popup follows it.

## How to get to it (user POV)

- `GET /health`
- `GET /summary`
- `GET /events`
- `GET /events?delta=true&schema=6`

The popup does not show these URLs. It shows the playground once the summary arrives, and it changes when a later event does.

## Driving it with verify-codex-live

Preconditions:

- For the fixture sample, the live sample, keepalive, cwd names, Epicurus, and delta: a binary launch.
- For delta and the three liveness buckets: `--sample fixtures-live`.
- Demo covers health, the SSE summary event, the token split, privacy, the weekly window, and the per-agent fields. It does not cover the committed samples or delta.

- **Fixture sample.** Launch the binary against the quiet fixtures. Run `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures`, then `node .cursor/skills/verify-codex-live/verify.mjs doctor`, then `node .cursor/skills/verify-codex-live/verify.mjs drive feed`. PASS `feed-empty-health`, `feed-health`, `feed-summary-fixtures`, `feed-sse`, `feed-keepalive`, `feed-tokens`, `feed-privacy`, `feed-weekly`, `feed-bots`, `feed-fields`, and `feed-nickname`. `feed-summary-live`, `feed-liveness`, and `feed-delta` print SKIP.
- **Live sample and delta.** Clean up, then launch the binary with the fake live process. Run `node .cursor/skills/verify-codex-live/verify.mjs cleanup`, `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures-live`, `node .cursor/skills/verify-codex-live/verify.mjs doctor`, and `node .cursor/skills/verify-codex-live/verify.mjs drive feed`. PASS `feed-summary-live`, `feed-liveness`, and `feed-delta` in addition to the ids from the fixture launch. The Api Server cell reads THINKING, then WORKING, and the session shows `Running tests`. Scroll to Activity to find `Ran cargo test` without private arguments. Evidence includes `delta.json` and `delta-working.png`.
- **New tokens.** On a rollout agent, `new_tokens` equals `uncached_input + output` and is not the session total when cached input is present. A `db_total` or `none` agent reports `new_tokens` 0.
- **Sub-agents.** Every agent with a parent has a string `plain_activity`, a `status` equal to its `state`, and a string `started_at`. At least one start time is filled in. On the demo popup a subagent row shows `data-status`, `data-activity`, and `data-started`.
- **Demo shape.** The same `drive feed` against `launch --server mock --sample demo` PASS the ids that do not require the binary. SKIP is still not a pass for the sample and delta ids.

## Gotchas

- `app/scripts/mock-server.mjs` answers `/events?delta=true&schema=6` with full `summary` events. It never emits `event: delta`. Do not treat a demo PASS as delta coverage.
- The mock keepalive comment is on a 15s timer. The binary launch shortens `EVENTS_KEEPALIVE_SECS` to 2 so the comment is visible in this drive. The production default remains 15.
- Delta appends one shell tool-call line to the scratch copy of a rollout. It does not modify `fixtures/sessions`.
- Sample equality includes every field. A mismatch prints the first differing path and writes the actual body next to the evidence.
- Cached input and fresh input are both counts. A summary that adds a price, or that drops `cached_input`, fails `feed-tokens` even if the rest of the file still matches.
