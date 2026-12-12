# Grokagatchi

Grokagatchi is one live view of every coding agent a Grok Bot is running. Codex, Claude Code, Gemini CLI, and Grok Build show up in the same tree, including more than one account at once. The desktop app is Grokagatchi. The Rust crates stay `codex-live-server` and `codex-live-types`.

Grok Bot users are the audience. Those agents run on Grok Bot's computer, a remote Linux box, so the usual setup is: run this server on that box, and open the popup on your desktop over a private tunnel. Remote access is the default, not an extra.

The server is read-only. It binds `127.0.0.1:8787` and never writes a session. A missing provider directory means that provider is absent. It is not an error.

## Set up with your Grok Bot

On the computer where your agents run, send this to your Grok Bot, or to any coding agent:

```
Set up Grokagatchi on this Linux box using https://github.com/JasonGnik/grokagatchi/blob/codex/big-build/docs/SETUP-FOR-AGENTS.md from branch codex/big-build. Use the source fallback if v0.1.0 is unavailable. Keep the feed private and send me the laptop steps and login link privately, then the account, tailnet and server URL.
```

The bot runs the read-only server on loopback and sets up Tailscale Serve. Install Tailscale on your laptop and use the same account for the server login. Open the one-time link yourself and keep it private. Check that the laptop account matches the bot’s `account=` line. Anyone on the tailnet can read the feed until you [restrict access to your user on TCP 443](docs/SETUP-FOR-AGENTS.md#hard-rules).

**Before the first release**, the installer builds the server with Cargo (Rust 1.85+). On the laptop, use a checkout of the same branch with Node 22, Rust and the Tauri build prerequisites for your OS. Run these commands from the repo root and leave the terminal open while using the app.

```bash
cd app
npm ci
npm run tauri dev
```

After `v0.1.0` is published, use the [release downloads](#releases). New installs start with an empty server list. In Settings → Advanced, paste the private HTTPS tailnet URL into Server URL, test it and save.

## Five minutes on a Grok Bot computer

For a manual loopback-only server, run these commands on the box where the agents run. Use the bot setup above for remote access.

```bash
# Rust 1.85 or newer. No Docker.
cargo install --path crates/codex-live-server --locked
codex-live-server
```

That listens on `127.0.0.1:8787` and reads, when the directories exist:

| Provider | Where the sessions are | What the header can show |
| --- | --- | --- |
| Codex | `$CODEX_HOME` (default `~/.codex`) | Weekly limit, only from a recorded `token_count` window |
| Claude Code | `$CLAUDE_DIR` (default `~/.claude`, sessions in `projects/`) | Token counts. Claude does not store a limit window in these files |
| Gemini CLI | `$GEMINI_DIR` (default `~/.gemini`, chats in `tmp/`) | Token counts. `input` includes cached tokens; cached is split out |
| Grok Build | `$GROK_HOME` (default `~/.grok`, sessions in `sessions/`) | Token counts from `usage.json`. `costUsdTicks` is ignored. The TUI `/usage` limit is not a file |

## Cloud agents

The same feed also lists cloud agents. Each one has `source` `cloud` and an id prefixed `grok:` or `codex:`, so it cannot collide with a local session. The server only reads. It never starts, steers, follows up, cancels, or applies a cloud agent.

**Grok Build cloud.** Set `GROK_DASHBOARD_API_KEY` to a user API key from [Grok Dashboard → API Keys](https://cursor.com/dashboard?tab=integrations). That key talks to `https://api.cursor.com`. It is not an xAI model key. A missing key skips this source quietly. It does not crash the feed and it does not write a log line. An optional one-line file is `GROK_DASHBOARD_API_KEY_FILE`. The environment variable wins when both are set. The key is not a command-line flag, and `--help` does not print it. An `http://` API base is refused, so the key is not sent in the clear. The list is polled every 15 seconds. Usage is read on a slower timer, not on every poll. `429` backs off using `Retry-After`. Do not commit a key, and do not put one in a shell history you share.

**Codex cloud.** The server runs `codex cloud list --json` about every 20 seconds. Cloud tasks require an existing Codex CLI session on the box. If the CLI is missing or not logged in, the feed stays up and `/health` adds a short warning. No agent is invented for that failure. Set `CODEX_CLOUD` to `off` to skip the probe. This does not call the OpenAI Agents API.

A working cloud run is its own tile on Main. The label is `Grok Build · <agent name>` when the name is short, otherwise the repository name, otherwise `Grok Build`. Codex cloud uses `Codex Cloud · <title>` the same way. A failed run stays on Main. A finished run sleeps. Time on task is the current run: `started_at` is that run's start, and a finished run shows its own duration. The per-agent log is one row per run. The row is the commit subjects that run pushed, or `No changes pushed`, then how it ended (`Finished in 14 min`, `Failed`, `Still running`). While a run is working, the header names the current step (`Editing src/app.ts`) when the stream reports one. The bot page title is the pull request title. The run result, the prompt, and command arguments are never copied. Those rows are fetched for active agents and agents updated in the last 24 hours, and cached until the agent changes. Cloud agents are not helpers. The 120 second local activity window does not decide that. Liveness comes from the cloud run or task. This run's token count is uncached input plus output. Cached tokens stay a separate count and are not spend.

The installed desktop app already draws this snapshot. A new disk image is not required for this server change.

Leave the server on loopback. It answers a loopback `Host` (any port), a `*.ts.net` host, or a name listed in `ALLOWED_HOSTS`. Any other `Host`, including `attacker.example`, is a 403. Set `ALLOWED_LOGINS` to limit the `Tailscale-User-Login` header; leave it empty to allow every login that already passed the host check. `/events` shares one snapshot and stops accepting streams after 16 are open.

Reach it from your desktop through Tailscale Serve.

**Tailscale Serve** (private to your tailnet):

```bash
sudo tailscale serve --bg 8787
# then the desktop popup uses https://<machine>.<tailnet>.ts.net
```

Anyone on that same tailnet can read the feed. Serve answers on the tailnet over HTTPS (port 443) and forwards to the loopback port. A new tailnet lets every device connect. To tighten that later, edit the policy at https://login.tailscale.com/admin/acls so this machine is not covered by an allow-everyone grant, then grant port 443 only to the people who should see it. A narrower grant does not cancel a broader one that is still in the file. The tailnet port is 443, not 8787.

```json
{
  "grants": [
    {
      "src": ["group:you"],
      "dst": ["tag:grokagatchi"],
      "ip": ["tcp:443"]
    }
  ]
}
```

Tag the server `tag:grokagatchi` and put the laptop's user in `group:you`. Grant syntax is https://tailscale.com/docs/reference/syntax/grants .

## Desktop widget

The desktop app is a frameless transparent window shaped like the shell. Lemon Pop is the default. Smoke and Pearl are the other two, and each one is the same LCD with a different shell drawing and color tokens. It opens on launch, stays above other windows, and on macOS it is an NSPanel on every Space, including over a full-screen app (`canJoinAllSpaces | stationary | fullScreenAuxiliary`, status window level). There is no Dock icon. Drag the shell. The nub or the keychain ring collapses it to a 72×92 charm; click the charm to open the shell. The tray icon still shows, hides, and quits, and it does not move the window. Launch at login is on until you turn it off in settings.

BACK returns one level, HOME opens Main and NEXT advances through pages. [Enabling Friends](docs/FRIENDS-SETUP.md) adds a Log page between Sleeping and Friends. Click a bot to see its sessions, local activity times and run durations. Click a session to open its activity log. The shell and screen support 60% to 200% scale.

A connection has nine seconds to deliver its first summary. The app keeps the last good screen with a reconnecting indicator through two misses and goes offline on the third. A valid feed update resets the count.

The window remembers its logical position and whether it was the shell or the charm in `window.json`, next to the server list. `settings.json` stores the shell id, the bot-to-character map, and the notification toggle. The shell record in `app/src/shell.ts` is an id, an SVG body, and color tokens. The window is sized to whichever of the shell (400×500) or the charm (72×92) is showing, so the corners outside the drawing stay transparent.

It does not talk to the agents. It subscribes to one or more codex-live servers and merges them. Each row shows the provider. When two servers are connected, the footer shows the host each feed came from (a Grok Bot box plus a laptop, for example).

The widget asks for the full 24-hour window (`/events?delta=true`) so the nap zone can list sleepers. The main LCD stays awake-only. `GET /summary?active=true` still returns the active set: a process that is alive, a session updated within 120 seconds (`ACTIVE_SECS`), or a sub-agent of an active parent. A cloud agent is in that set while its run is working, even when the last timestamp is older than 120 seconds. The weekly limit stays in the header either way. When nothing is awake the LCD says "No bots working right now".

## Releases

Tag releases (`.github/workflows/release.yml`) publish unsigned builds:

| Desktop | Popup | Server binary |
| --- | --- | --- |
| macOS Apple Silicon | `.dmg` | `aarch64-apple-darwin` |
| macOS Intel | `.dmg` | `x86_64-apple-darwin` |
| Windows | `.msi` and `.exe` | `x86_64-pc-windows-msvc` |
| Linux | `.AppImage` and `.deb` | `x86_64-unknown-linux-gnu` |
| Linux ARM64 | (server only) | `aarch64-unknown-linux-gnu` |

Each server asset is named `codex-live-server-<target>`, for example `codex-live-server-x86_64-unknown-linux-gnu`. The release also includes `SHA256SUMS`. The installer checks the server asset against that file before it runs the binary.

macOS will refuse an unsigned app from the internet until you right-click it, choose Open, then Open again, or run:

```bash
xattr -dr com.apple.quarantine "/Applications/Grokagatchi.app"
```

There is no default server. On first launch, with nothing saved yet, the device says "Paste the server address your bot gave you" and opens Advanced, where you paste that address and choose Test. A list already saved is kept. Older builds stored that list as an unversioned `servers` array in `config.json`, either in this app's config directory or in `dev.jasongnik.codexlive`. A build that connected without ever writing a URL used `https://codex-live-box.tail380a71.ts.net`; if `window.json` or `settings.json` is already there and no URL was saved, that address is migrated in. The current file is version 2, for example `~/Library/Application Support/dev.jasongnik.grokagatchi/config.json` on macOS.

## Bot names

Names come from the first folder under `WORKSPACE` (default `/workspace`). The built-in map is the default:

| Folder | Name |
| --- | --- |
| `career-agent` | Career Agent |
| `redwood-rag-work` | Redwood RAG |
| `dyson-swarm` | Dyson Swarm |
| `music-makers` | Music Makers |
| `smb-outreach` | SMB Outreach |
| `kardashev-clock` | Kardashev Clock |

Anything else uses the folder name. A file at `$BOTS_PATH` (default the OS config dir `codex-live/bots.json`) overlays `{ "folder": { "name": "Bot Name", "color": "#11aa77" } }`. A missing file, invalid JSON, or a color that is not `#rgb` / `#rrggbb` keeps the defaults. Unknown folders stay as the folder name.

## What the feed will not show

The server never opens credential files (`auth.json`, `.credentials.json`, `oauth_creds.json`, `settings.json`, `.claude.json`, `google_accounts.json`) or prompt stores (`system_prompt.txt`, `prompt_context.json`, `chat_history.jsonl`, Gemini `logs.json`, Grok `tool_definitions.json`). Activity lines use approved command names and actions, file targets, and short labels derived from assistant steps. The server redacts every log line before serialization. Token fields are counts. Cached input is not shown as spend, and no price is computed.

## Develop

```bash
cargo test --workspace          # Rust 1.85+. CI also runs this on macOS and Windows
cd app && npm ci && npm run gen:types
```

Regenerate committed artifacts after a wire change:

```bash
UPDATE_SCHEMA=1 cargo test -p codex-live-types
UPDATE_SAMPLES=1 cargo test -p codex-live-server --test fixtures
```

Run the popup against a local server or the mock:

```bash
cargo run -p codex-live-server
cd app && npm run tauri dev
node app/scripts/mock-server.mjs --demo
```

`GET /health`, `GET /summary`, and `GET /events` are the whole API. `?delta=true` sends a full summary, then small deltas. Schema version is 6. Each entry in `agents` adds an optional `task_summary`, a redacted single line of up to 80 characters derived only from activity kinds. Thread titles, prompts, and command text are excluded. Sessions have no `parent_id`. Subagents link to their parent by ID and stay hidden in the bot view when that parent is missing. Request `/events?delta=true&schema=6` for v6 deltas. Unversioned delta streams retain the v5 envelope for older desktop clients. See the wire schema (`crates/codex-live-types/schema.json`). The app computes duration from `started_at` to now for active runs, or to `ended_at` (falling back to `last_activity_ms`) for stopped runs. Each agent carries `plain_activity`, `steps`, `attention`, and `status`, including sub-agents. `tokens.new_tokens` is this run's uncached input plus output; cached input is not included. Those lines are filled by a rule table in the server, never by a model call. An empty field is omitted on the LCD.

Provider fixtures live in `fixtures/claude`, `fixtures/gemini`, and `fixtures/grok`. Cloud fixtures live in `fixtures/cloud`. They are redacted. `scripts/secret_scan.py` rejects prompts and secrets in the tree.
