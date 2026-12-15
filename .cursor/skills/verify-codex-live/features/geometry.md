# Geometry

The popup must fit the actual feed a person sees. Fixture geometry drives real summary JSON through the mock server and fails when visible LCD text escapes its own box or the LCD, two visible text boxes overlap, text clips without an ellipsis, or the Back/Home/Next buttons leave the egg shell or overlap the LCD frame.

## Sub-features

- `fonts-bundled` verifies bundled faces and browser loading for every visible LCD font and both IBM Plex Mono weights.
- `text-overlap` compares text and sprite boxes at 240×300 and scale 0.6 on Bubble and Lemon Pop.
- `fallback-font` repeats that sweep with wider monospace text and extra letter spacing.
- `geometry-fixture` captures a demo or fixture-backed mock popup and runs the automatic geometry gate at 70%, 100%, 200%, and screen-only, including every scroll position in each session and subagent. The demo holds the rotating reviewer in the feed throughout the walk.

## How to get to it (user POV)

- Open Grokagatchi against a mock server loaded from a committed summary fixture.
- Read the LCD and the three shell buttons as rendered, not from a mock-only layout calculation.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --sample demo`, or `node .cursor/skills/verify-codex-live/verify.mjs launch --server mock --fixture fixtures/messy-real-2026-12-06.json`
- `node .cursor/skills/verify-codex-live/verify.mjs doctor` reports bridge status `live`.

- **Small window.** The demo geometry drive renders synthetic Home grids with 0, 1, 5 and 8 bots, Sleeping with 1, 5 and 8, Friends, Settings, Sign in, a bot and a session. Button labels must stay on one line. Text must stay inside the LCD and clear other text and sprites.
- **Fixture geometry.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive geometry`. Evidence gains `<sample>-geometry-70.png`, `<sample>-geometry-100.png`, `<sample>-geometry-200.png`, and `<sample>-geometry-screen.png` plus matching text snapshots. The drive fails if visible text is outside its container or LCD, visible text boxes intersect, text clips without an ellipsis, or Back/Home/Next sits outside the egg shell or on the LCD frame.

## Gotchas

- This check uses the real popup DOM and browser layout. Do not replace it with string snapshots or element counts.
- Finished and cloud fixture data may have no plan rows. That absence is valid; geometry still has to pass.
- Count agents from the mock summary. The visible buttons cover only one window. On messy, open History and Live and drive seven distinct sessions and both subagent sessions and their logs at each size. The selected row must be visible and clickable, and its ID must match the opened log.
- Screen-only uses the bridge's screen mode. After capturing the ordinary screenshots, the drive moves the browser clock from 9m 59s to 10m after the OpenCode worker's last activity and checks the warning without a new feed event. The extra screenshot ends in `quiet-10m-screen.png`.
