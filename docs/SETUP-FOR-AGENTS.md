# Set up Grokagatchi

On the Linux box where Codex runs, use the same Unix account. You need `git`, `curl`, `python3` and `tar`. Skip the clone if you already have a checkout.

```bash
git clone https://github.com/JasonGnik/grokagatchi.git
cd grokagatchi
```

Choose one mode. The installer verifies the server against `SHA256SUMS`, starts it on loopback and installs a watchdog.

The installer sets the server to start again after a reboot using available user hooks (systemd and XDG autostart on Linux, LaunchAgent on macOS, and cron where available). Desktop hooks wait for login. Use `--no-autostart` to skip registration. `bash scripts/uninstall.sh` removes the hooks.

- **Local preview or your own private tunnel** · Run `bash scripts/install-server.sh --no-tunnel --bind 127.0.0.1:18787`, then [verify](#verify). Expect `tunnel=skipped`. For laptop access, forward the port privately and use the laptop end in **Settings → Advanced**.
- **Remote with Tailscale** · Run `bash scripts/install-server.sh`, then follow [pairing](#pairing). Agents setting up remote access for someone should complete pairing and [relay the laptop steps](#relay-to-the-user) unless asked for local-only setup or a separate tunnel.

## Hard rules

- Keep the read-only feed on loopback. Never use Tailscale Funnel, bind `0.0.0.0`, open a public port or expose the feed through a public tunnel.
- Do not run `codex login`. Do not log in to any agent service. The sessions are already on disk.
- Do not read or print credential files or auth material. That includes `auth.json`, `.credentials.json`, `oauth_creds.json`, `settings.json`, `.claude.json`, `google_accounts.json`, anything under `~/.codex` whose name looks like a secret, and `~/.grokagatchi/tailscale/tailscaled.state`. Do not cat log files from `~/.grokagatchi/log`.
- Do not ask the human for a Tailscale auth key. The login URL is the one-time step.
- Root is not required. Do not use sudo. systemd is not required.

Anyone on the same tailnet can read the feed. [Restrict access to the intended user on TCP 443](../README.md#private-access).

## Pairing

After a preview, use `bash scripts/install-server.sh --tunnel` to override the saved mode. A plain rerun keeps the saved mode. Read the status on stdout.

```
health=ok
server_pid=...
watchdog_pid=...
tailscaled_pid=...
bind=127.0.0.1:8787
tunnel=needs_login
RELAY_TO_HUMAN login_url https://login.tailscale.com/a/...
```

or, when this machine is logged in:

```
tunnel=online
account=<login name>
tailnet=<tailnet name>
RELAY_TO_HUMAN tailnet_url https://<host>.<tailnet>.ts.net
```

Open `login_url` privately with the laptop account. Agents must send this link to the user to open. Anyone with the link can attach the server to their tailnet.

Run `bash scripts/status.sh` until you see `tunnel=online` and `tailnet_url`. The watchdog applies Serve within about 15 seconds. Compare `account=` and `tailnet=` with the laptop menu. If the URL is still missing after a minute, enable Serve and [HTTPS certificates](https://login.tailscale.com/admin/dns) and rerun the installer.

## Installer options

The watchdog reuses the saved bind address, tunnel mode, workspace and Codex home.

| Flag | Meaning |
| --- | --- |
| `--workspace "$HOME/code"` | Parent of your projects (default `/workspace`). |
| `--codex-home DIR` | Codex data directory (default `~/.codex`). |
| `--hostname NAME` | Tailnet machine name. Default `grokagatchi`. |
| `--bind 127.0.0.1:PORT` | Loopback port. Anything except `127.0.0.1` is refused. |
| `--state-dir DIR` | Dedicated empty directory or a marked installation. Default `~/.grokagatchi`. |
| `--version vX.Y.Z` | Download that tag instead of the latest release. |
| `--force-reauth` | Run `tailscale up --force-reauth` on this userspace daemon even when the node is already logged in, and print a new login URL. Use it when the server is on a different account than the laptop. |
| `--tunnel` | Start Tailscale on a machine whose last run saved `--no-tunnel`. A plain rerun keeps the tunnel off and says so. |

`scripts/status.sh` only reads. `scripts/uninstall.sh` stops the processes and deletes `~/.grokagatchi`. It does not delete `~/.codex` or the repo. Running uninstall twice is fine.

## Relay to the user

Send the login link privately when available. Once online, send the account, tailnet and HTTPS URL from `bash scripts/status.sh`. Omit placeholders until available. Laptop loopback cannot reach the remote box directly.

---

Install Tailscale on the laptop where you will use Grokagatchi. Download it from the official page for that computer:

- Mac: https://tailscale.com/download/macos
- Windows: https://tailscale.com/download/windows
- Linux: https://tailscale.com/download/linux

Sign in.

Open this one-time link so the server joins your tailnet: `<login_url>`

Open it yourself. Do not forward it. It is a bearer link, and anyone who opens it can attach the server to that tailnet.

Use the laptop account for both devices. Check the laptop menu matches `<account>` on `<tailnet>`. If they differ, tell me so we can share the node or sign in again.

[Install Grokagatchi](https://github.com/JasonGnik/grokagatchi#quick-start). Choose **Watch on another machine** (**Connect Remote Server** in v0.1.6) for sessions running on Grok Bot’s computer. If you’ve already set up the app, open **Settings → Advanced**. Paste `<tailnet_url>` into Server URL → **Test → Save**.

Anyone on your tailnet can open this feed. To limit it to yourself later, edit the tailnet policy so this machine is not in an allow-everyone grant, and grant only your user `tcp:443` on it: https://login.tailscale.com/admin/acls

---

When they ask you to sign the server in again, run `bash scripts/install-server.sh --force-reauth` and send the new `login_url`. That flag is `tailscale up --force-reauth` against the userspace daemon this script installed. Do not invoke a system `tailscale` binary, and do not pass an auth key.

## Verify

On the server, use the exact `bind=` printed by install or `bash scripts/status.sh`. For `--bind 127.0.0.1:18787` run both checks below. Replace 18787 in both URLs if you chose another port (default 8787).

```bash
curl -fsS http://127.0.0.1:18787/health
curl -fsS http://127.0.0.1:18787/summary
```

Expect `"ok":true` and a schema 6 summary. [Zero agents is normal](../README.md#troubleshooting). For Tailscale, wait for `tunnel=online` and a `tailnet_url`.

State lives in `~/.grokagatchi`:

| Path | What it is |
| --- | --- |
| `bin/codex-live-server` | The server binary |
| `bin/tailscale`, `bin/tailscaled` | Official static Tailscale binaries |
| `env` | Private configuration (mode 600). |
| `bots.json` | Optional [folder names](../README.md#bot-names) loaded at startup. Back up this file before uninstalling. |
| `run/*.pid` | Server, tailscaled, watchdog |
| `tailscale/` | Tailscale state. Do not read it. |

## After the box is replaced

Run `bash scripts/install-server.sh` again.

- If the home directory survived, Tailscale state is still there. A logged-in node comes back without a new login URL, and the script does not restart a server that is already healthy.
- If the home directory is new, the script installs everything again and prints a new login URL. Send that URL. They open it with the same Tailscale account as the laptop.

## Troubleshooting

### Connecting forever

The app stays on "Connecting" after they press Test. Check these three, in order.

1. Tailscale is off on the laptop. They turn it on. The menu should say Connected. Then they press Test again.
2. The laptop is a different account than the server. Compare the Tailscale menu with `account=` and `tailnet=` from `bash scripts/status.sh`. If they differ, share the node, or run `bash scripts/install-server.sh --force-reauth` and send the new login URL. They open it with the account shown in the laptop's Tailscale menu.
3. The server is offline after the machine slept. The watchdog restarts tailscaled when that stays true. Wait about half a minute, then run `bash scripts/status.sh`. The next section is the same case in more detail.

### Offline after sleep

The machine going to sleep drops the Tailscale control connection. The watchdog checks every 15 seconds. If `Self.Online` is false twice in a row, and the node is not waiting for login, it restarts tailscaled. Wait about half a minute, then run `bash scripts/status.sh`. If `tunnel` is still `offline` or `down`, run `bash scripts/install-server.sh` again. Do not switch to Funnel or a public port.

### Schema mismatch

The app shows `server speaks schema vN, this app expects vM` when the server and the app are from different builds. The current schema is 6. Download the app and use a server binary from the same GitHub release. `bash scripts/install-server.sh --update` fetches the latest server asset. Do not edit the feed to paper over the mismatch.

### Port in use

Leave the existing process alone. Rerun your installer command with `--bind 127.0.0.1:18787` and [verify that port](#verify). [Update the local app URL](../README.md#troubleshooting) or keep your existing Tailscale HTTPS URL.

### No release binary

If the selected release does not have this platform's server asset, the script builds with `cargo` (Rust 1.85 or newer) instead of downloading. A bad checksum, missing `SHA256SUMS`, or an `http://` release base is a refusal and never falls through to cargo. Install Rust with `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh` when `cargo` is missing. Use the [matching release](https://github.com/JasonGnik/grokagatchi/releases/latest) on the laptop. Do not publish a tag during setup.

## How the script decides

`scripts/platform.sh` selects the [server asset](../README.md#quick-start) for your OS and CPU.

Tailscale is a pinned official static tarball from `pkgs.tailscale.com`, checked against `tailscale_<version>_<arch>.tgz.sha256` before it is unpacked, and run as the current user:

```bash
tailscaled --tun=userspace-networking --state=... --socket=... --statedir=...
tailscale up --hostname=<name>
tailscale serve --bg http://127.0.0.1:<chosen-port>
```

`tailscale up` runs only when the node is not already logged in. An existing login URL is printed again and not replaced. `--force-reauth` is the exception: it runs `tailscale up --force-reauth` even when the node is already logged in, so the human can put the server on the laptop's account. `serve --bg` runs only when serve is not already pointed at this port.
