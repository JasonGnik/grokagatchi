# Set up Grokagatchi

You are an agent setting up Grokagatchi on the computer where this person's coding agents already run. Do the server steps below yourself. Most people do not have Tailscale on their laptop yet, so you also walk them through that. The words to send are in [Relay to the user](#relay-to-the-user). There is no relay service and no pairing service. The laptop reaches the server only over Tailscale.

The server is `codex-live-server`. It is read-only. It binds `127.0.0.1:8787` and never writes a session. The desktop app is Grokagatchi. It runs on the human's own Mac, Windows, or Linux machine and talks to this server over the tailnet.

## Hard rules

- Stay on the tailnet. Do not run Tailscale Funnel. Do not bind `0.0.0.0`. Do not open a public port, a firewall rule, or an SSH reverse tunnel to the internet.
- Do not pass `--no-tunnel`. That flag is only for the automated smoke test. A setup is finished when `scripts/status.sh` prints `tunnel=online` and a `tailnet_url`.
- Do not run `codex login`. Do not log in to Claude, Gemini, or Grok. The sessions are already on disk.
- Do not read or print credential files or auth material. That includes `auth.json`, `.credentials.json`, `oauth_creds.json`, `settings.json`, `.claude.json`, `google_accounts.json`, anything under `~/.codex` whose name looks like a secret, and `~/.grokagatchi/tailscale/tailscaled.state`. Do not cat log files from `~/.grokagatchi/log`.
- Do not ask the human for a Tailscale auth key. The login URL is the one-time step.
- Root is not required. Do not use sudo. systemd is not required.

Anyone on the same tailnet can read the feed. Serve is HTTPS on the tailnet (port 443) and forwards to `127.0.0.1:8787`. The default policy allows every device on the tailnet. To tighten that later, edit https://login.tailscale.com/admin/acls so this machine is not part of an allow-everyone grant, and add a grant for the laptop's user on `tcp:443`. A narrower grant does not override a broader one that remains. Grant syntax is https://tailscale.com/docs/reference/syntax/grants .

## Steps

1. Confirm you are on the Linux computer where the agents run. `git`, `curl`, `python3`, and `tar` need to be on `PATH`. After `v0.1.0` is tagged, Rust is not required for normal installs: the script downloads the prebuilt server asset first, verifies it against `SHA256SUMS`, and falls back to Cargo if the asset cannot be downloaded or the verified binary cannot run. A checksum failure always stops the install. Until that tag is published, or when a release lacks this platform's server asset, the fallback needs Rust 1.85 or newer. Install it with rustup, then re-run:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
```

2. Use the checkout containing this guide. Before the first release, clone the candidate branch if needed. Do not create a tag.

```bash
git clone --branch codex/big-build https://github.com/JasonGnik/grokagatchi.git
cd grokagatchi
```

3. Install and start the server, userspace tailscaled, tailnet serve, and the watchdog:

```bash
bash scripts/install-server.sh --tunnel
```

The explicit `--tunnel` overrides a saved smoke-test setting. The script is safe to run again. A second run does not restart a healthy server.

4. Read stdout. It is the status. stderr is progress and is not what you send the human.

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

`account=` is the Tailscale login name for this server. `tailnet=` is the tailnet name. Neither line is a key. Compare them with the account in the Tailscale menu on the laptop. `bash scripts/status.sh` prints the same lines.

5. If you got a `login_url`, send it to the human and wait. They open it once, themselves. It is a one-time bearer link: anyone who opens it can attach this server to that tailnet, so they must not forward it. Then run:

```bash
bash scripts/status.sh
```

Repeat until `tunnel=online` and a `tailnet_url` line is present. Give the human a minute after they say they finished. The watchdog applies serve within about 15 seconds of the node coming online. If `tunnel=online` and there is still no `tailnet_url`, run `bash scripts/install-server.sh` once more and read stdout again. On a brand-new tailnet, Serve and HTTPS certificates may still be off. The human turns both on in the Tailscale admin console. HTTPS certificates are at https://login.tailscale.com/admin/dns . Then run the install again.

6. Send the human the message in [Relay to the user](#relay-to-the-user). Check whether the release assets exist. Send only the applicable laptop instructions below, along with `account=` and `tailnet=` from `scripts/status.sh` so they sign the laptop into the same Tailscale account.

Useful flags, all optional:

| Flag | Meaning |
| --- | --- |
| `--hostname NAME` | Tailnet machine name. Default `grokagatchi`. |
| `--bind 127.0.0.1:PORT` | Loopback port. Anything except `127.0.0.1` is refused. |
| `--state-dir DIR` | Dedicated empty directory or a marked installation. Default `~/.grokagatchi`. |
| `--version vX.Y.Z` | Download that tag instead of the latest release. |
| `--force-reauth` | Run `tailscale up --force-reauth` on this userspace daemon even when the node is already logged in, and print a new login URL. Use it when the server is on a different account than the laptop. |
| `--tunnel` | Start Tailscale on a machine whose last run saved `--no-tunnel`. A plain rerun keeps the tunnel off and says so. |

`scripts/status.sh` only reads. `scripts/uninstall.sh` stops the processes and deletes `~/.grokagatchi`. It does not delete `~/.codex` or the repo. Running uninstall twice is fine.

## Relay to the user

Send the following in plain words. Fill in the login URL, the tailnet URL, and the `account=` and `tailnet=` lines from `bash scripts/status.sh`. If the server is not logged in yet, send the first three parts as soon as you have `RELAY_TO_HUMAN login_url`, then send the fourth part when `tunnel=online` and you have `RELAY_TO_HUMAN tailnet_url`. Leave out the "server is logged in as" sentence until `account=` is present, then run `scripts/status.sh` and include it so they can check the menu. Do not send `http://127.0.0.1:8787` as the URL to paste. The app is on another computer.

---

Install Tailscale on the laptop where you will use Grokagatchi. Download it from the official page for that computer:

- Mac: https://tailscale.com/download/macos
- Windows: https://tailscale.com/download/windows
- Linux: https://tailscale.com/download/linux

Sign in.

Open this one-time link so the server joins your tailnet: `<login_url>`

Open it yourself. Do not forward it. It is a bearer link, and anyone who opens it can attach the server to that tailnet.

Use the same Tailscale account you just signed the laptop into. People often have more than one Google or GitHub account, and each one is its own tailnet. Open the Tailscale menu on the laptop and read the account shown there. It has to match the server. The server is logged in as `<account>` on the tailnet `<tailnet>`.

If those names differ, the app cannot see the server. Either share the server into the laptop's tailnet, or I will sign the server in again.

Node sharing keeps the server on its current account and lets your laptop see that one machine. From the tailnet that owns the server, open https://login.tailscale.com/admin/machines , choose the server, and share it with the tailnet your laptop is on. Tailscale's description is https://tailscale.com/docs/features/sharing .

Or tell me to sign the server in again. I will run `tailscale up --force-reauth` and send you a new link. Open that link while the Tailscale menu shows the account you want.

Before the first release, use the [laptop source instructions](../README.md#set-up-with-your-grok-bot) on the same `codex/big-build` branch. There is no installer download yet.

Once the release is available, download Grokagatchi from https://github.com/JasonGnik/grokagatchi/releases/latest . Choose the matching Mac architecture’s `.dmg`, Windows `.msi` or `.exe`, or Linux `.AppImage` or `.deb`.

On a Mac, the app is unsigned. Right-click it, choose Open, then Open again. Or run: `xattr -dr com.apple.quarantine "/Applications/Grokagatchi.app"`

Open the app, go to Settings, then Advanced. Paste this URL into Server URL, press Test, then Save:

`<tailnet_url>`

Anyone on your tailnet can open this feed. To limit it to yourself later, edit the tailnet policy so this machine is not in an allow-everyone grant, and grant only your user `tcp:443` on it: https://login.tailscale.com/admin/acls

---

When they ask you to sign the server in again, run `bash scripts/install-server.sh --force-reauth` and send the new `login_url`. That flag is `tailscale up --force-reauth` against the userspace daemon this script installed. Do not invoke a system `tailscale` binary, and do not pass an auth key.

## Verify

From the repo:

```bash
bash scripts/status.sh
curl -fsS http://127.0.0.1:8787/health
```

`health=ok` and a JSON body with `"ok":true` means the server is up. `tunnel=online` plus a `tailnet_url` means the desktop app can use it. `tunnel=needs_login` means you are still waiting on the human.

State lives in `~/.grokagatchi`:

| Path | What it is |
| --- | --- |
| `bin/codex-live-server` | The server binary |
| `bin/tailscale`, `bin/tailscaled` | Official static Tailscale binaries |
| `env` | Private configuration (mode 600). |
| `run/*.pid` | Server, tailscaled, watchdog |
| `tailscale/` | Tailscale state. Do not read it. |

The server is started with `CODEX_HOME=$HOME/.codex`, `WORKSPACE=/workspace`, and `BIND=127.0.0.1:8787`. A missing provider directory is normal. It is not a failed setup.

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

The app shows `server speaks schema vN, this app expects vM` when the server and the app are from different builds. The current schema is 5. Download the app and use a server binary from the same GitHub release. `bash scripts/install-server.sh --update` fetches the latest server asset. Do not edit the feed to paper over the mismatch.

### Port in use

A first run that finds `127.0.0.1:8787` already taken stops and leaves that process alone. Re-run with a different loopback port:

```bash
bash scripts/install-server.sh --bind 127.0.0.1:8799
```

The address has to stay on `127.0.0.1`. The tailnet URL does not change. It is still `https://<host>.<tailnet>.ts.net` with no port in it. Serve is updated so that hostname forwards to the new loopback port. The tailnet hostname stays the one from `--hostname`.

### No release binary

If no `v*` tag has been published yet, or if the selected release does not have this platform's server asset, the script builds with `cargo` (Rust 1.85 or newer) instead of downloading. A bad checksum, missing `SHA256SUMS`, or an `http://` release base is a refusal and never falls through to cargo. Install Rust with `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh` when `cargo` is missing. Use the [laptop source instructions](../README.md#set-up-with-your-grok-bot) until the matching desktop asset exists. Do not publish a tag during setup.

## How the script decides

OS and CPU detection is only in `scripts/platform.sh`. The server release asset name is exactly `codex-live-server-<rust-target>` or `codex-live-server-<rust-target>.exe`, for example `codex-live-server-x86_64-unknown-linux-gnu`, `codex-live-server-aarch64-unknown-linux-gnu`, `codex-live-server-aarch64-apple-darwin`, and `codex-live-server-x86_64-pc-windows-msvc.exe`. The script checks that asset against `SHA256SUMS` from the same release before it marks the file executable or runs it. `--release-base` has to be `https://`.

Tailscale is a pinned official static tarball from `pkgs.tailscale.com`, checked against `tailscale_<version>_<arch>.tgz.sha256` before it is unpacked, and run as the current user:

```bash
tailscaled --tun=userspace-networking --state=... --socket=... --statedir=...
tailscale up --hostname=<name>
tailscale serve --bg http://127.0.0.1:8787
```

`tailscale up` runs only when the node is not already logged in. An existing login URL is printed again and not replaced. `--force-reauth` is the exception: it runs `tailscale up --force-reauth` even when the node is already logged in, so the human can put the server on the laptop's account. `serve --bg` runs only when serve is not already pointed at this port.
