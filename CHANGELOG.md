# Changelog

## Unreleased

### Added

- Friends and GitHub contributions are on in release builds.
- Watch Local Codex starts a bundled read-only server for Codex and Claude Code, or reuses a healthy local server.
- The desktop app offers signed updates and installs them with your approval.

### Fixed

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
