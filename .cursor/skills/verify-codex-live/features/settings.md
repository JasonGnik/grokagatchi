# Settings

The server URL lives in the Advanced window, never on the LCD. Every URL is merged into one playground. Blank lines and duplicates are dropped, a trailing slash is removed, and a non-http URL is refused without leaving Advanced.

## Sub-features

- `settings-reject` keeps the editor open and shows the error for an empty list and for `ftp://files.example`.
- `settings-quit` shows QUIT GROKAGATCHI on its own row under Save. The drive does not press it.
- `settings-save` saves a trimmed, de-duplicated list. The LIVE badge names the first URL. The drive then restores the original list.
- `settings-setup` starts from a fresh config with no server. The LCD says "Watch Codex or Claude Code sessions" and “Watch on another machine” opens Advanced to paste and test the address. No remote host is baked in. Saving the launched URL brings the grid back.
- `settings-upgrade` keeps saved addresses from either bundle. Window and appearance files alone leave setup unconfigured.
- `settings-chooser` checks all three first-run choices and button navigation.
- `settings-demo` checks offline simulation, persistence, live log, nested clicks, past sessions, separate new and cached counts and exit.
- `settings-connect` pastes a URL into Advanced from the empty state. Test answers within 5 seconds, Save starts the poller, and the device leaves Setup for Main.

## How to get to it (user POV)

- Choose the gear at the top of the popup.
- Edit the URLs, one per line, and choose SAVE.
- Choose QUIT GROKAGATCHI only when you mean to exit the app.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.
- The list starts as the single URL printed for the server.

- **Reject.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive settings`. Open the gear. Save a blank list. The error reads `add at least one server URL`. Save `ftp://files.example`. The error reads `ftp://files.example: must be an http:// or https:// URL`, and the textarea still contains that value. Evidence gains `settings-error.png`.
- **Quit.** QUIT GROKAGATCHI is visible. Leave it unpressed. The bridge still reports that quit was not requested.
- **Save.** Enter the current URL with a trailing slash and a duplicate line, plus `https://box.example`. Save. The playground returns, the LIVE badge's tooltip is the URL without the slash, and reopening settings shows exactly those two lines. Save the original URL alone so the next drive sees the launched server. Evidence gains `settings.png`.
- **Setup.** A fresh config has an empty server list. The LCD reads "Watch Codex or Claude Code sessions" and has no remote host. Choose “Watch on another machine” for Grok Bot’s computer. Advanced opens with an empty URL field and a Test button. Saving the launched URL returns to the working grid.
- **Upgrade.** `previous_build_keeps_its_server_and_a_fresh_install_does_not` reads the older files. A saved URL is kept. A previous launch without a saved URL opens the chooser. A fresh directory stays empty.
- **Connect.** With the device on Setup, a second page opens Advanced, pastes the launched URL, and presses Test, then Save. Test shows Connected within 5 seconds. The device page leaves Setup and shows WORKING, and the bridge's poll count goes up.

Choose Try Demo with HOME or the mouse. Reload and open Starpatch, a subagent, History and a past session with tokens. Exit Demo in Settings. The drive restores its original mock URL.

## Gotchas

- On the real app, QUIT GROKAGATCHI exits the process. This drive only checks that the button is there.
- A failed save must not wipe the textarea. The drive asserts the rejected `ftp://` value is still in the field.
- The error sentences are the ones `set_servers` returns: empty list, or a URL whose scheme is not http or https.
- A missing config file is an empty list, stamped as version 2 so a window saved afterward is not treated as an upgrade. A version 2 file is not rewritten from the old default. The fresh-config check is `fresh_config_has_no_host`. Older keys migrated at load: unversioned `config.json` `servers` in `dev.jasongnik.grokagatchi` and in `dev.jasongnik.codexlive`, with no invented address when `window.json` or `settings.json` exists and no URL was saved.
