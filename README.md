# Grokagatchi

A tiny Tamagotchi-style desktop pet for watching your Codex CLI sessions in real time.<br>
Click a pet to see its agents, the subagents they spawn, and what each one is doing.

<p align="center"><img src="docs/media/grokagatchi-demo.gif" width="400" alt="Grokagatchi Demo moving from two working pets to the Api Server tree and a session’s live log"></p>

## Quick Start (local Mac, ~60 seconds)

1. Download the matching Mac DMG from the [latest release](https://github.com/JasonGnik/grokagatchi/releases/latest) and drag Grokagatchi into Applications. The app is **unsigned**. If you trust the download, right-click it and choose **Open**, or run `xattr -dr com.apple.quarantine /Applications/Grokagatchi.app`.
2. Open the app. **Try Demo** gives you two pets and three live sessions immediately, even offline. Click the DEMO badge or choose **Settings → Exit Demo** to leave.
3. To watch your own sessions, download the server binary and `SHA256SUMS` from the same release into Downloads. Choose `codex-live-server-aarch64-apple-darwin` for Apple Silicon or `codex-live-server-x86_64-apple-darwin` for Intel. In Terminal, set `server` to the filename you downloaded and `WORKSPACE` to the parent directory of your projects.

   ```bash
   cd "$HOME/Downloads"
   server=codex-live-server-aarch64-apple-darwin
   grep " ${server}$" SHA256SUMS | shasum -a 256 -c - &&
     chmod +x "$server" &&
     WORKSPACE="$HOME/code" CODEX_CLOUD=off "./$server"
   ```

4. Leave Terminal running. Choose **Watch Local Codex** in the app and start a Codex CLI session in a project such as `~/code/api-server`. The read-only feed listens on `127.0.0.1:8787`. Use **Settings → Advanced** to change a saved address.

If macOS blocks the unsigned server, approve the verified binary in **System Settings → Privacy & Security**. You can also build from a [source checkout](https://github.com/JasonGnik/grokagatchi/tree/main) with Rust 1.85 or newer. From the repo root, run `WORKSPACE="$HOME/code" CODEX_CLOUD=off cargo run --locked -p codex-live-server`. The first build takes longer.

The server reads the local thread index at `$CODEX_HOME/state_5.sqlite` and rollouts under `$CODEX_HOME/sessions/`. The default is `~/.codex`. Set `CODEX_HOME` in the server terminal if your CLI uses another directory. A missing index produces an empty Codex feed. On macOS, activity comes from recorded session events without Linux process scanning.

## Remote box + Tailscale

On the Linux machine running Codex, follow the [setup guide](https://github.com/JasonGnik/grokagatchi/blob/main/docs/SETUP-FOR-AGENTS.md) or give that link to your coding agent. The installer runs the server on loopback and uses Tailscale Serve for private HTTPS.

Install Tailscale on your laptop. Open the one-time login link privately and use the same account as the server’s `account=` line. Choose **Connect Remote Server** or **Settings → Advanced**, paste your private URL such as `https://your-box.your-tailnet.ts.net`, then **Test** and **Save**.

Anyone on the same tailnet can read the feed until you [restrict access to your user on TCP 443](docs/SETUP-FOR-AGENTS.md#hard-rules). Keep port 8787 private.

## Supported tools

The server skips missing provider directories.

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

Cloud tasks appear alongside local sessions for the same repository. Failed runs stay visible on Home. Open History to see past runs. When available, the cloud log shows commit subjects, elapsed time and the current step. The server omits run results, prompts and command arguments. Token counts keep cached input separate.

## Private access

Leave the server on loopback. It answers a loopback `Host` (any port), a `*.ts.net` host, or a name listed in `ALLOWED_HOSTS`. Any other `Host`, including `attacker.example`, is a 403. Set `ALLOWED_LOGINS` to limit the `Tailscale-User-Login` header; leave it empty to allow every login that already passed the host check. `/events` shares one snapshot and stops accepting streams after 16 are open.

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

BACK returns one level, HOME opens Main and NEXT advances through pages. [Enabling Friends](docs/FRIENDS-SETUP.md) adds a Log page between Sleeping and Friends. Click a bot to see its sessions, local activity times and run durations. Click a session or its subagent preview to see Agent Detail. NEXT opens Stats from Agent Detail and History from the live tree. The shell and screen support 60% to 200% scale.

A connection has nine seconds to deliver its first summary. The app keeps the last good screen with a reconnecting indicator through two misses and goes offline on the third. A valid feed update resets the count.

The window remembers its logical position and whether it was the shell or the charm in `window.json`, next to the server list. `settings.json` stores the shell id, the bot-to-character map, and the notification toggle. The shell record in `app/src/shell.ts` is an id, an SVG body, and color tokens. The window is sized to whichever of the shell (400×500) or the charm (72×92) is showing, so the corners outside the drawing stay transparent.

To watch multiple machines, enter one URL per line in **Settings → Advanced**. The app merges the feeds and keeps your addresses off the LCD.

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

The app keeps saved server addresses across upgrades. An empty list opens the chooser. Demo pauses subscriptions and retains the list for when you exit.

## Bot names

Grokagatchi uses the first folder under `WORKSPACE` (default `/workspace`). For example, `api-server` becomes **Api Server** and `docs-bot` becomes **Docs Bot**. Linked Git worktrees use the main repository folder.

For custom names, save a local JSON object in `~/.grokagatchi/bots.json` on the server and restart it.

```json
{
  "api-server": "Backend",
  "docs-bot": "Documentation"
}
```

The first configured source wins at startup.

1. `GROKAGATCHI_BOTS` points to a JSON file.
2. `BOT_MAP` accepts the same JSON inline or a list such as `BOT_MAP='api-server=Backend,docs-bot=Documentation'`.
3. The default file is `~/.grokagatchi/bots.json`. The older `BOTS_PATH` or `--bots-path` option can redirect this file. Entries like `{"name":"Backend","color":"#11aa77"}` still work.

Missing files keep folder titles. Malformed maps produce a warning and fall back to folder titles.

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

Start either the local server or the mock from the repo root, then run the desktop app in another terminal.

```bash
cargo run -p codex-live-server
# or
node app/scripts/mock-server.mjs --demo

# Second terminal, from the repo root
cd app && npm run tauri dev
```

`GET /health`, `GET /summary`, and `GET /events` are the whole API. `?delta=true` sends a full summary, then small deltas. Schema version is 6. Each entry in `agents` adds an optional `task_summary`, a redacted single line of up to 80 characters derived only from activity kinds. Thread titles, prompts, and command text are excluded. Sessions have no `parent_id`. Subagents link to their parent by ID and stay hidden in the bot view when that parent is missing. Request `/events?delta=true&schema=6` for v6 deltas. Unversioned delta streams retain the v5 envelope for older desktop clients. See the wire schema (`crates/codex-live-types/schema.json`). The app computes duration from `started_at` to now for active runs, or to `ended_at` (falling back to `last_activity_ms`) for stopped runs. Each agent carries `plain_activity`, `steps`, `attention`, and `status`, including sub-agents. `tokens.new_tokens` is this run's uncached input plus output; cached input is not included. Those lines are filled by a rule table in the server, never by a model call. An empty field is omitted on the LCD.

Provider fixtures live in `fixtures/claude`, `fixtures/gemini`, and `fixtures/grok`. Cloud fixtures live in `fixtures/cloud`. They are redacted. `scripts/secret_scan.py` rejects prompts and secrets in the tree.
