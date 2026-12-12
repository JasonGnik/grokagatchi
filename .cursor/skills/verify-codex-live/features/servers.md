# Servers

The popup takes more than one server URL and draws them as one playground. Each agent is tagged with the host it came from. One configured server leaves ids and the summary exactly as that server sent them.

## Sub-features

- `servers-merged` runs the demo cast and a second mock with one Claude session, and shows both hosts on one playground with a single Codex weekly limit.

## How to get to it (user POV)

- Open the gear and put one URL per line. Save.
- A Grok Bot computer and a laptop both appear. The cell names the provider and the host.
- The weekly limit stays the one Codex recorded. The laptop's Claude session adds no price and no extra limit row.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample merged`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live` and a `server2` pid running `mock-server.mjs`.
- The first mock is `--demo`. The second is `--laptop` on its own port. The bridge is started with both `--server` flags.

- **Merged view.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive servers`. The popup shows `FIELD KIT` and `CAREER AGENT`, the words `CLAUDE` and `CODEX`, both `127.0.0.1` hosts, and `62% used`. The text has no `$`. Evidence gains `merged.png`.

## Gotchas

- Ids are namespaced only in the client. `GET /summary` on either server still returns that server's own ids, which is what the feed checks read.
- The LIVE badge names the first URL. Agents from the second server carry that server's host on the cell.
- Two sessions with the same bot name and different providers are two cells, so a Claude Redwood session is not hidden behind a Codex one.
