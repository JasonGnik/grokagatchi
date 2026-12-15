# Providers

The popup shows Codex, Claude Code, Gemini CLI, and Grok Build in one tree. Each cell names its provider. A missing install is absent, not an error. The header shows one provider chip for each provider that has run code. A ring appears only for a provider that recorded a real limit; the others say No limit reported. Cached tokens stay a count. Nothing on screen is a price.

## Sub-features

- `providers-mixed` reads a binary server pointed at all four fixture trees. The full summary has Codex, Claude, Gemini, and Grok. Home shows the working Codex session for Api Server, and the header shows four provider chips with a weekly ring only for Codex.

## How to get to it (user POV)

- Run the server on the machine where the agents write their session files.
- Open the popup. Each bot cell leads with the provider name.
- The header shows Codex, Grok Build, Claude, and Gemini chips after those providers have run code. Codex can show a weekly ring. Claude, Gemini, and Grok show No limit reported because those tools do not store a limit window in the files the server reads.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample mixed`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.
- The launch copies `fixtures/claude`, `fixtures/gemini`, and `fixtures/grok` plus the Codex fixtures, and writes a bots file that colors Data Tools `#11aa77` without renaming it.

- **Mixed providers.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive providers`. `GET /summary` contains an agent for each of `codex`, `claude`, `gemini`, and `grok`. `rate_limits` has one Codex row. The body does not contain `ping`, `do-not-read`, `costUsd`, or `$`. The Gemini Data Tools agent has color `#11aa77`. The fake Codex process holds the Api Server rollout open with a pending tool call. The summary reports it as live and working, and Main names Api Server without a finished summary. Main does not include `DATA TOOLS`, `CLAUDE`, `GEMINI`, or `DOCS BOT`. Main plus the nap zone includes `CODEX`, `GROK`, `API SERVER`, and `WEB APP`; the header has Codex, Grok Build, Claude, and Gemini chips, with `% left this week` only on Codex and `No limit reported` on the others. Evidence gains `mixed.png`.

## Gotchas

- Claude, Gemini, and Grok do not persist an account limit window in the session files this server is allowed to read. The header must not invent a percent for them.
- Grok's `costUsdTicks` is on disk and is ignored. The feed never turns it into a price, and cached tokens are not added up as spend.
- The Codex-only field check does not run on this sample. Provider, state, and nickname on the Codex fixtures are still covered by `feed-fields` on `fixtures` and `fixtures-live`.
- Data Tools is in the summary and absent on Main. The nap zone is what puts the stale providers back on screen, and that page is covered by `active-recent`.
