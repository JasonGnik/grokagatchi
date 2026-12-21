# Grokagatchi

A tiny Tamagotchi-style desktop pet for watching Codex (desktop app or CLI) and Claude Code (CLI or the Claude desktop app’s Code tab) sessions in real time.<br>
Click a pet to see its agents, the subagents they spawn, and what each one is doing.

Try Demo offline or watch your own sessions through a read-only feed.

<p align="center"><img src="docs/media/grokagatchi-demo.gif" width="400" alt="Grokagatchi demo: a tile grid of working pets, a bot with plain-English status lines, a session with its live log, then BACK and HOME"></p>

## Quick Start

Release downloads enable Friends and GitHub sign-in, while source builds keep them off unless you set the [`VITE_` variables](docs/FRIENDS-SETUP.md) in `app/.env`.

### A. Try Demo · zero setup

Install just the app from [v0.1.6](https://github.com/JasonGnik/grokagatchi/releases/tag/v0.1.6) and choose **Try Demo**. Two pets and three sessions work offline. Click **DEMO** to return to setup or your saved feed.

| Platform | Desktop app (choose one) | Standalone server |
| --- | --- | --- |
| Mac · Apple Silicon | `Grokagatchi_0.1.6_aarch64.dmg` | `codex-live-server-aarch64-apple-darwin` |
| Mac · Intel | `Grokagatchi_0.1.6_x64.dmg` | `codex-live-server-x86_64-apple-darwin` |
| Windows x64 | `Grokagatchi_0.1.6_x64_en-US.msi` or `Grokagatchi_0.1.6_x64-setup.exe` | `codex-live-server-x86_64-pc-windows-msvc.exe` |
| Linux x86-64 | `Grokagatchi_0.1.6_amd64.AppImage` or `Grokagatchi_0.1.6_amd64.deb` | `codex-live-server-x86_64-unknown-linux-gnu` |
| Linux ARM64 | Server only | `codex-live-server-aarch64-unknown-linux-gnu` |

Builds are unsigned. Only approve downloads you trust.

- **Mac** · Check  → About This Mac. Open the DMG and drag Grokagatchi into Applications. Open the app once. If macOS 15 blocks it, go to **System Settings → Privacy & Security → Open Anyway**, or run `xattr -dr com.apple.quarantine /Applications/Grokagatchi.app`.
- **Windows** · Run the MSI or setup EXE. For SmartScreen, choose **More info → Run anyway**.
- **Linux** · Run `chmod +x Grokagatchi_0.1.6_amd64.AppImage` and open it, or install the DEB with your package manager.

### B. Codex or Claude Code on this Mac or PC · no tunnel

In v0.1.7, choose **Watch on this Mac** or **Watch on this PC** (Windows or Linux). In v0.1.6, choose **Watch Local Codex**. The bundled server reads local Codex and Claude Code sessions automatically. No Terminal or CLI setup is needed.

**On 0.1.5 or older?** Download 0.1.6 from the release page and install it over the old app once. It has the built-in server; from then on the app offers signed updates. Choose **Yes** to install or **Later** to dismiss until the next launch.

#### Advanced: run the server yourself

Use this option on 0.1.5 or older, or to manage the server separately. Download the matching server and `SHA256SUMS` from the same release into Downloads. Run it as the user who runs Codex or Claude Code.

**Mac or Linux** · In Terminal, replace the server filename with yours. Look for `OK` after the checksum check.

```bash
cd "$HOME/Downloads"
server=codex-live-server-aarch64-apple-darwin
grep " ${server}$" SHA256SUMS | shasum -a 256 -c - &&
  chmod +x "$server" && {
    if [ "$(uname)" = Darwin ]; then
      xattr -d com.apple.quarantine "$server" 2>/dev/null || true
    fi
    CODEX_CLOUD=off "./$server"
  }
```

**Windows** · In PowerShell, compare the hash with the server entry in `SHA256SUMS` before running the last line.

```powershell
cd "$HOME\Downloads"
Get-FileHash .\codex-live-server-x86_64-pc-windows-msvc.exe
$env:CODEX_CLOUD = "off"
.\codex-live-server-x86_64-pc-windows-msvc.exe
```

Choose the local option above. The app reuses a healthy server at `http://127.0.0.1:8787`. Ctrl+C stops the manual server.

- **Bot names** · Each project folder gives its bot a name. Optionally set `WORKSPACE` to [group projects by folder](#bot-names).
- **Mac** · Without a process scan, the server uses recent session-file activity. A session counts as working while its files change and goes quiet about two minutes after they stop.

### C. Watch on another machine

Choose **Watch on another machine** (**Connect Remote Server** in v0.1.6) if your Codex or Claude Code sessions run on Grok Bot’s computer. Install the app on your laptop. On Grok Bot’s Linux computer, run the installer as the user who runs the agents. The installer uses Tailscale by default. For a [local preview or private tunnel](docs/SETUP-FOR-AGENTS.md), add `--no-tunnel` to the installer command.

```bash
git clone https://github.com/JasonGnik/grokagatchi.git && cd grokagatchi
bash scripts/install-server.sh
```

If your projects live outside `/workspace`, add `--workspace "$HOME/code"` with your project parent folder.

The installer sets the server to start again after a reboot using available user hooks (systemd and XDG autostart on Linux, LaunchAgent on macOS, and cron where available). Desktop hooks wait for login. Use `--no-autostart` to skip registration. `bash scripts/uninstall.sh` removes the hooks.

For Tailscale, [install it on your laptop](https://tailscale.com/download), sign in and privately open the installer’s one-time `login_url` with that account. Run `bash scripts/status.sh` on the box. Once online, check `account=` matches the laptop. On the welcome screen, choose **Watch on another machine**. In **Advanced**, paste the HTTPS `tailnet_url` → **Test → Save**.

Anyone on your tailnet can read the feed until you [restrict TCP 443](#private-access). Keep the loopback port private.

## Troubleshooting

**Manual server port in use?** Restart with a free port and set the same local URL in the app. On Mac or Linux, reuse the filename above.

```bash
CODEX_CLOUD=off "./$server" --bind 127.0.0.1:18787
# App → Settings → Advanced → Server URL → http://127.0.0.1:18787 → Test → Save
```

The installer accepts the same `--bind` flag. A Tailscale HTTPS URL stays unchanged.

**Health OK but empty?** “No bots working right now” is normal with zero sessions. Check [health and summary](docs/SETUP-FOR-AGENTS.md#verify). Start a task and check the server reads the same [session folders](#supported-tools) as your app or CLI. Linux scans only processes owned by the server’s Unix user.

**“No recent sessions” (`threads_total > 0`, `agents: 0`)?** The app and `/summary` show live Codex threads and unarchived ones updated in the index within 24 hours by default (`WINDOW_HOURS`). Copying session files won’t refresh that timestamp. Try `/summary?window_hours=300` to check for older sessions. Main shows awake bots, Sleeping shows the rest. The separate [active filter](#desktop-widget) defaults to 120 seconds.

## Supported tools

The server skips missing provider directories.

| Provider | Where the sessions are | What the header can show |
| --- | --- | --- |
| Codex (desktop app or CLI) | `$CODEX_HOME` (default `~/.codex`) | Weekly limit, only from a recorded `token_count` window |
| Claude Code (CLI or Claude desktop app’s Code tab) | `$CLAUDE_DIR` (default `~/.claude`, sessions in `projects/`) | Token counts. For session files over 16 MB, they cover the newest part of the file. Claude does not store a limit window in these files |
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

On Main, HOME opens the highlighted tile. From other screens, HOME returns to Main. BACK returns one level and NEXT advances through pages. [Enabling Friends](docs/FRIENDS-SETUP.md) adds the Friends page between Sleeping and Settings. Click a bot to see its sessions, local activity times and run durations. Click a session or its subagent preview to see Agent Detail. NEXT opens Stats from Agent Detail and History from the live tree. The shell and screen support 60% to 200% scale.

A connection has nine seconds to deliver its first summary. The app keeps the last good screen with a reconnecting indicator through two misses and goes offline on the third. A valid feed update resets the count.

The window remembers its logical position and whether it was the shell or the charm in `window.json`, next to the server list. `settings.json` stores the shell id, the bot-to-character map, and the notification toggle. The shell record in `app/src/shell.ts` is an id, an SVG body, and color tokens. The window is sized to whichever of the shell (400×500) or the charm (72×92) is showing, so the corners outside the drawing stay transparent.

To watch multiple machines, enter one URL per line in **Settings → Advanced**. The app merges the feeds and keeps your addresses off the LCD.

The widget asks for the full 24-hour window (`/events?delta=true`) so the nap zone can list sleepers. The main LCD stays awake-only. `GET /summary?active=true` still returns the active set: a process that is alive, a session updated within 120 seconds (`ACTIVE_SECS`), or a sub-agent of an active parent. A cloud agent is in that set while its run is working, even when the last timestamp is older than 120 seconds. The weekly limit stays in the header either way.

Saved addresses survive upgrades. Demo pauses subscriptions until you exit.

## Bot names

Grokagatchi groups local sessions by project. Git checkouts and linked worktrees use the main repository folder. When a Codex working directory is missing or unreadable, the saved Git origin can still identify the repository. For example, a deleted worktree with origin `github.com/example/api-server` appears under **Api Server**.

Plain folders use the first folder under `WORKSPACE` (default `/workspace`) or the directory name outside it. Sessions with no project information appear under **Other**. Subagents inherit their parent’s project name and color.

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

Project keys take priority over checkout folder aliases. A key like `gg-*` matches folders starting with `gg-`. Path prefixes such as `group/app` or `/workspace/group/app` match whole directory names. Missing files keep project titles. Malformed maps produce a warning and fall back to project titles.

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

For a bundled build, run `npm run sidecar` in `app/` before `npm run tauri build`. For development you can also start the server or mock separately.

```bash
cargo run -p codex-live-server
# or
node app/scripts/mock-server.mjs --demo

# Second terminal, from the repo root
cd app && npm run tauri dev
```

`GET /health`, `GET /summary`, and `GET /events` are the whole API. `?delta=true` sends a full summary, then small deltas. Schema version is 6. Each entry in `agents` adds an optional `task_summary`, a redacted single line of up to 80 characters derived only from activity kinds. Thread titles, prompts, and command text are excluded. Sessions have no `parent_id`. Subagents link to their parent by ID and stay hidden in the bot view when that parent is missing. Request `/events?delta=true&schema=6` for v6 deltas. Unversioned delta streams retain the v5 envelope for older desktop clients. See the wire schema (`crates/codex-live-types/schema.json`). The app computes duration from `started_at` to now for active runs, or to `ended_at` (falling back to `last_activity_ms`) for stopped runs. Each agent carries `plain_activity`, `steps`, `attention`, and `status`, including sub-agents. `tokens.new_tokens` is this run's uncached input plus output; cached input is not included. Those lines are filled by a rule table in the server, never by a model call. An empty field is omitted on the LCD.

Provider fixtures live in `fixtures/claude`, `fixtures/gemini`, and `fixtures/grok`. Cloud fixtures live in `fixtures/cloud`. They are redacted. `scripts/secret_scan.py` rejects prompts and secrets in the tree.
