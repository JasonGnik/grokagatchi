# Cloud agents

Grok Build cloud agents and Codex cloud tasks appear in the same grid as local CLI sessions. Each one is its own tile. A run that is still working, and a run that failed, stay on Main. A finished run sleeps. The server only reads them. Cloud agents are not subagents.

## Sub-features

- `cloud-grok-key` lists Grok Build cloud agents when the dashboard key is set, and skips that source quietly when it is not.
- `cloud-grok-status` maps run status onto working, done, and error, including a pull request on a finished run.
- `cloud-grok-usage` copies cached, output, and total tokens from the usage payload. This run's count is the output. Fresh input stays unset, so cache is not spend.
- `cloud-codex-ok` lists Codex cloud tasks from `codex cloud list --json` using title and status only.
- `cloud-codex-missing` records a fixed warning when the Codex CLI is not installed, and does not invent an agent.
- `cloud-codex-logged-out` records a fixed warning when the CLI is not logged in, and drops the CLI's own error text.
- `cloud-prefixes` gives cloud agents `grok:` and `codex:` ids so they cannot collide with a local session.
- `cloud-active-nap` keeps a working cloud agent on Main even when its timestamp is old, and puts a finished one on Sleeping.
- `cloud-get-only` shows the cloud HTTP log is only GET, and the adapters have no write call.
- `cloud-secrets` keeps the dashboard key out of the server log, the API log, and the summary.

## How to get to it (user POV)

- On the box, set the Grok Dashboard user API key and leave the Codex CLI logged in. Open the popup.
- Main shows each working cloud bot in the same grid, labeled `Grok Build · <name>` or the repository name, with a short status line.
- Press C. Finished cloud bots are on Sleeping. Open one that finished with a pull request and the status line says it opened that pull request.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample cloud` starts the server against a local stand-in for the Cloud Agents API and a fake `codex cloud list`.
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live` and a `grok-api.mjs` process.

- **Key.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive cloud`. The sample summary has `grok:bc-working`. A second server with the key unset has no `grok:` agent, stays healthy, and does not log the skip or the key.
- **Status.** `grok:bc-working` is working on branch `cursor/cloud-feed`, bot `Grokagatchi`, with no subagents and no parent. Its current step is `Editing src/app.ts`. The agent was created 12 hours ago and the current run started 15 minutes ago, so `started_at` is the run. Its log is one row per run: `Editing src/app.ts · Still running` and `No changes pushed · Finished in 14 min`. `grok:bc-done` is a sibling done agent under bot `Grokagatchi`, says it opened a pull request, and carries that pull request URL. Its one log row lists the three commit subjects from that run's window and ends `Finished in 14 min`. Its goal is the pull request title. `grok:bc-error` is an inactive sibling error labeled `Runner` under `Grokagatchi` whose row is `No changes pushed · Failed`. `grok:bc-archived` is done and says Archived. The prompt-like fixture name, the run result, and tool arguments are not in the summary.
- **Usage.** The working agent's tokens are cached input 42600, output 3110, total 76390, fresh input 0, and `new_tokens` 3110.
- **Codex list.** `codex:task-pending` is working, bot `Codex Cloud · Fix the feed`, with the title "Fix the feed" and no subagents. `codex:task-ready` is done, bot `Codex Cloud`, and says Ready. Neither has a model, a pull request, or a token total.
- **CLI missing.** A server pointed at a missing Codex binary warns that the CLI is not installed, stays healthy, and has no Codex cloud agent.
- **Logged out.** A CLI that exits with a sign-in error warns that Codex cloud is not logged in. The planted CLI text is not in the log or the summary.
- **Prefixes.** Every cloud agent id starts with `grok:` or `codex:`, and `source` is `cloud`.
- **Active and Sleeping.** `GET /summary?active=true` keeps the working cloud agents and drops the finished one and the error, even though that finished run is newer than 120 seconds and the working run is hours old. The popup grid shows `grokagatchi`, `Codex Cloud · Fix the feed`, and `Grok Build · Runner`. It does not show the finished `Grok Build` tile. Open `grokagatchi`. The drill says `Running in the cloud`, `3110 tokens this run`, and `from cache`, and it has no subagents. Press C. Sleeping shows `Grok Build`. Open it. The drill says `Opened a pull request`. Evidence gains `cloud.png`.
- **GET only.** The API log is entirely `GET`, including `/v1/agents`. The cloud adapter sources contain no write call.
- **Secrets.** The fixture dashboard key is absent from the server log, the API log, and the summary body.

## Gotchas

- A missing dashboard key skips Grok Build cloud quietly. It does not fail `/health`, it does not log a line, and it does not add a fake agent.
- A missing or logged-out Codex CLI is a warning on `/health` after the first summary, not an agent on the LCD.
- Cloud liveness comes from the run or task status. The 120 second local window does not apply. An error stays on Main because the device never sleeps an error. `active=true` still means working or thinking.
- The usage counts use `tokens.source` `rollout` so the current LCD can show this run's tokens apart from cache. `new_tokens` is output only, because fresh input stays 0. Cached tokens are not spend, and no price is computed.
- The feed never sends a write request. It does not copy a prompt or a run result. A short agent name can label the tile. A prompt-like name is dropped.
- Time on task for a live cloud run is the latest run's `createdAt`. A finished run's clock is `durationMs`. The log is one row per run: the commit subjects pushed during that run, or `No changes pushed`, plus how it ended. A finished row only locks once it has subjects; an empty row is recomputed when GitHub data arrives. Commit times use the earlier of author and committer, and the window end is the later of duration and `updatedAt` plus one minute. A live run's header names the current step when the stream reports a tool call. The bot page title is the pull request title. Runs are fetched for ACTIVE agents and agents updated in the last 24 hours, and cached until `updatedAt` changes.
- Cloud agents leave `parent_id` unset and `children` empty, so they are tiles, not subagent rows.
