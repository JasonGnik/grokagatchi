# Security

Grokagatchi is private-tailnet software. The server is read-only and exposes only `GET /health`, `GET /summary`, and `GET /events`.

## Network Boundary

- The installer binds the server to `127.0.0.1` and publishes it only with Tailscale Serve on the tailnet.
- Do not use Tailscale Funnel, public firewall rules, public reverse tunnels, or `0.0.0.0` binds.
- The server rejects requests whose `Host` is not loopback, `*.ts.net`, or an explicit `ALLOWED_HOSTS` entry.
- Browser requests with a foreign `Origin` are rejected. The server does not set permissive CORS headers.
- `ALLOWED_LOGINS` can additionally require an exact `Tailscale-User-Login` match.

## Secrets

- `GROK_DASHBOARD_API_KEY` is read from the environment, hidden from `--help`, and omitted from logs, health, summary, and warning text.
- The server never opens known credential files such as `auth.json`, `.credentials.json`, `oauth_creds.json`, `.claude.json`, or `google_accounts.json`.
- Install scripts do not read Tailscale state and print only login names, tailnet names, one-time login URLs, and tailnet URLs.

## Feed Privacy

- Prompts, assistant text, diffs, raw command arguments, model thinking, file paths from prompt stores, prices, and cached-token spend are not emitted.
- Activity rows are mapped to short redacted phrases and capped.
- Friends is off by default. Its schema contains only GitHub identity, public scorecards, preset pet states, and preset pokes; no prompts, repos, paths, tokens, models, or costs.

## Installer Guarantees

- Server release binaries are verified against `SHA256SUMS` before chmod or execution.
- `http://` release bases are refused.
- Tailscale static tarballs are pinned and checksum-verified.
- Uninstall removes only a state directory with this installer's marker.
