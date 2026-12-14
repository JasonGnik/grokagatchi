# Agent setup

A person sends one prompt to their Grok Bot. The agent runs `scripts/install-server.sh` on the computer where the agents already run, then walks the person through Tailscale on their laptop, a one-time login on the same account, and the tailnet URL in the desktop app. The server stays on loopback. The tunnel stays on the tailnet.

## Sub-features

- `setup-install` reads the install scripts and the workflows. One file detects the machine. The installer can skip the tunnel for the smoke test. The release builds Linux x86_64 and Linux aarch64 server binaries under distinct asset names. CI runs the installer in a clean container.

## How to get to it (user POV)

- Follow Quick Start C in the README to clone the repo and run the installer as the Codex user.
- Install Tailscale on the laptop from the official download page and sign in.
- Open the installer’s Tailscale login URL, once, with that same account. The account in the Tailscale menu matches `account=` from `scripts/status.sh`.
- Download the app. Open Settings, then Advanced, paste the tailnet URL, and press Test. On a Mac, clear the quarantine flag or right-click Open.
- Anyone on the same tailnet can read the feed. Tighten that later by narrowing the tailnet policy so only the intended user can connect on tcp:443.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures`
- The script and workflow files are in the repo. This check does not start Tailscale and does not bind a port.

- **Install.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive setup`. `scripts/platform.sh` is the only file that calls `uname`. `scripts/install-server.sh` accepts `--no-tunnel`, `--tunnel`, and `--force-reauth`, checks `python3` and `tar` before it starts a server, and builds with cargo when no release asset exists. The runtime starts userspace tailscaled plus `serve --bg`, and that serve output stays off stdout. Status reads the Tailscale `LoginName` and prints `account=`. `stop_ours` matches `"$STATE/"` or the executable path. Uninstall deletes a directory only when this install's marker is present. Downloads use `curl -fsSL`. A release asset is checked against `SHA256SUMS` before chmod, an http release base is refused, Tailscale is a pinned version checked against its `.sha256` file, and the state directory is mode 700. `.github/workflows/ci.yml` runs `scripts/smoke-install.sh` in `ubuntu:24.04`. `.github/workflows/release.yml` builds `x86_64-unknown-linux-gnu` and `aarch64-unknown-linux-gnu`, stages `codex-live-server-<target>`, defaults to `contents: read`, grants `contents: write` only on the release job, pins each action by commit SHA, and publishes `SHA256SUMS`.

## Gotchas

- This check proves the scripts and the workflows declare the install path. The container job is what proves `/health` answers and that a second run does not restart the server.
- Use `--no-tunnel` for local previews, private tunnels and the smoke test.
- The scripts refuse a bind that is not `127.0.0.1`. They do not call Funnel, sudo, or `codex login`.
