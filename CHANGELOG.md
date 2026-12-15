# Changelog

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
