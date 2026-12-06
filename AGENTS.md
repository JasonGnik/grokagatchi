# Grokagatchi

The desktop app is Grokagatchi. The server crate is `codex-live-server`.

To install the server on this machine for a person, follow [docs/SETUP-FOR-AGENTS.md](docs/SETUP-FOR-AGENTS.md) and run `bash scripts/install-server.sh`. Send them the Relay to the user section: Tailscale on their laptop, the same account as `account=` from `scripts/status.sh`, the login URL, and the tailnet URL. Anyone on the same tailnet can read the feed. Tighten that later in the tailnet policy so only the intended user can connect to this machine on tcp:443. Do not use Tailscale Funnel, do not publish port 8787, do not read credential files, and do not run `codex login`.

The server is read-only. App UI lives in `app/src`. Verification is `.cursor/skills/verify-codex-live/`.
