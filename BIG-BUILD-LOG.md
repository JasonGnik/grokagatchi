# Big build log

- Unit 0 started. Merge setup and installer changes, verify the combined branch, and open the draft PR.
- Unit 0 complete. Merged PRs #9 and #10, isolated fixture rollouts from live data, and verified workspace tests, clippy, Tauri tests, app build and tests, and setup, builds, and feed drives.
- Unit 1 started. Center the cap labels, fix proportional resizing, and verify the Settings layout and Apple Silicon build.
- Unit 1 resumed. Apply Jason's device app feedback: cap labels inside buttons, 70%-200% resizing, no Size/GitHub settings rows, fitted Settings LCD, screenshots, and CI checks.
- Unit 1 complete. Fixed cap label centering, Settings layout, 70%-200% resize checks, removed stale Size/GitHub expectations, saved visual evidence under artifacts/big-build, and passed Rust/app/verify checks; macOS aarch64 DMG remains CI-only from this Linux host.
- Unit 3 started. Replace the header lightning/bar with provider usage rings from the approved design, add assets, tooltips, screenshots, and verification.
- Unit 3 complete. Added fixed-order provider usage rings with real Codex limits only, dotted no-limit chips and tooltips, copied design icon assets with license notes, saved screenshots, and passed cargo/app/verify checks.
- Unit 3b started. Fix usage ring icon centering, show only connected providers, and use humane idle time units.
- Unit 3b complete. Centered inline provider icons inside rings, verified chip count matches detected providers, changed stale idle text to h/d units, refreshed screenshots, and passed cargo/app/provider/active checks.
- Unit 4 started. Make setup docs/scripts correct for main/v0.1.0 release assets, checksum-first installs, tailnet-only serve, account guidance, and dry-run verification.
- Unit 4 complete. Updated setup docs for v0.1.0/main release assets, checksum-first server download with cargo fallback only when absent, same-account Tailscale guidance, and verified setup drive plus no-tunnel installer smoke.
- Unit 5 started. Add Friends scaffolding behind friends_enabled=false, Supabase RLS migrations/tests/docs, and no calls unless enabled/configured.
- Unit 5 complete. Added off-by-default Friends client gate, Supabase schema with RLS and policy test script, setup docs, verified no network calls while disabled, and passed cargo/app/device checks.
- Unit 2 started. Final security review across Units 1, 3, 3b, 4, and 5: host/origin, API key secrecy, docs/tunnel policy, installer hardening, secret scan, and SECURITY.md.
- Unit 2 complete. Added foreign Origin rejection and tests, added SECURITY.md, confirmed API key secrecy/docs/installer hardening, ran secret scans including history allowlisting only planted tests, and passed cargo/app/feed/setup checks.
- F0 started. Verification-first pass: add real and messy fixture coverage, mock fixture launches, automatic geometry checks, and screenshot names paired with fixture stems before product fixes.
- F0 pre-fix proof. `node .cursor/skills/verify-codex-live/verify.mjs drive geometry` against `fixtures/messy-real-2026-12-06.json` failed as intended, catching text outside containers/LCD, clipped long activity/step text, and overlapping visible text. Evidence: `artifacts/verify-codex-live/20261206T191008Z-d907/fixture-messy-real-2026-12-06/messy-real-2026-12-06-geometry.png` plus `geometry.log`.
- F1 complete. Added explicit OpenCode read-only SQLite source with session/todo/tool metadata only, `opencode` wire provider with old-client fallback, Grokagatchi repo/remote aliasing, cloud runs as sibling agents instead of synthetic sub-agents, and tests for OpenCode privacy/read-only behavior plus cloud sibling grouping. Passed `cargo fmt --all`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, `npm run build`, and verification map.
