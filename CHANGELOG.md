# Changelog

## 0.1.11

### Changed

- A brief feed drop keeps showing the last live view. Bots only show "zzz resting…" after the feed has been down for 12 seconds. The RESTING page still appears after three minutes.

## 0.1.10

### Fixed

- During feed interruptions, bots sleep in place for up to three minutes. You can still browse cached sessions. The app retries after 1, 2, then every 3 seconds and wakes quietly without replaying missed alerts. Longer outages show RESTING and retry every 10 seconds.

### Changed

- Alerts appear in a small, skin-matched bubble on the device. The bubble follows the collapsed charm and moves to the top right of the screen when the device is hidden or minimized.
- Alerts no longer send macOS notifications or request Dock attention. Use Sound in Settings to mute the chirp while keeping alerts visible.
- Removed waiting alerts. Finishing a turn or sitting idle no longer triggers an alert. Needs you requires an explicit request from the session or one of its helpers.

## 0.1.9

### Added

- When a bot finishes, stops, hits an error, or needs you, its charm pops up with the latest outcome. It stays beside the device or near the top right of the screen when the device is hidden, without taking keyboard focus. Click to open that session or use × to see the next alert. HOME clears pending alerts. The collapsed charm still bounces with a count. Alerts in Settings controls the popup, chirp, and native notification.

### Fixed

- Stopped sessions now alert. Before, only Finished, Error and Needs you did.
- Subagents no longer alert on their own, and sessions that ended before the app opened, or while the Mac slept, no longer alert.

## 0.1.8

### Changed

- The session screen is one scrolling page: goal, the full Now text (no more cut-off), progress, model and effort, tokens, a Subagents list with each subagent's current line and tokens, then Activity. A subagent opens its own page with the same layout.
- The Tokens page is gone. Tokens are on the session page, with new and cached input kept separate and no prices.
- Activity shows the actual (shortened) command and its outcome when known, for example "Ran cargo test, 173 passed", and file names.
- Sessions and subagents show their model and reasoning effort.
- "Helpers" is now "subagents" everywhere.

### Fixed

- The progress bar could say "0 of 1" while a session had three subagents when spawn events fell outside the part of the log the server reads. It now counts the real subagents, and the app corrects the count from older servers.
- Ordinary words after "token" or "secret", and hyphenated words such as "signing-secret", no longer show as [REDACTED]. Real secrets are still masked.

The newer activity, full Now text and corrected counts need the matching 0.1.8 server; the app still works with the 0.1.7 server.

## 0.1.7

### Changed

- macOS builds are signed with Developer ID and notarized by Apple, so the app opens without the Gatekeeper warning.
- Friends sign-in stays saved in macOS Keychain across restarts and updates.
- Friends no longer asks GitHub for repository access. Counts cover public activity only, and commit totals are marked as estimates.
- The welcome screen distinguishes **Watch on this Mac** (**Watch on this PC** on Windows or Linux) from **Watch on another machine**.
- On Main, HOME opens the highlighted tile. The footer names the tile you can open with a click or Enter.
- RECENT summarizes commands in plain English.
- HOME and Enter open the tile that is highlighted, even if the order changes between renders.

### Fixed

- Screen-only logs stay on the newest 15 entries. NEXT leaves the log even when older entries exist.

## 0.1.6

### Added

- Bot and session screens show the goal, current activity and progress in plain English.
- Friends and GitHub contributions are on in release builds.
- Watch Local Codex starts a bundled read-only server for Codex and Claude Code, or reuses a healthy local server.
- The desktop app offers signed updates and installs them with your approval.

### Changed

- Home shows a grid of tiles and leaves out logs and last results.
- Sessions are grouped by project, with worktrees listed under the same repository. `bots.json` is optional.
- BACK returns to the previous page or goes up one level if there’s no previous page.
- Friends → Ranks shows pull requests and commits in aligned columns with headings.

### Fixed

- The app bundles IBM Plex Mono to prevent text from overlapping on Macs.
- Codex usage no longer shows stale totals after a reset.
- Updated the installation guide with the macOS 15 Gatekeeper steps.

## 0.1.5

- Each subagent in Claude Code and the Claude desktop app now has its own ID and links back to the session or subagent that started it. This also works for subagents that run inside workflows.
- The server no longer skips Claude session files over 16 MB. It reads the start and the newest part of each large file. Token counts cover only the newest part.
- New setup guides show how to get started with just the Codex app or the Claude desktop app. You don’t need to install a CLI, set up a tunnel, or set `WORKSPACE`.

## 0.1.4

- Sessions that Codex interrupted or that timed out now show a grey “Stopped” label. Only real failures show a red “Error” label.
- Bots with live sessions always show as working, even if they have older stopped sessions. Bot cards list live sessions first.
- The header counts only bots with live sessions.
- Tests now cover bots with both live and stopped sessions.
