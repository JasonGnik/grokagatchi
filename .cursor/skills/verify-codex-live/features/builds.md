# Builds

The server and the popup are built for Linux, macOS, and Windows without Docker. Tests run on all three. A version tag publishes unsigned server binaries and popup bundles.

## Sub-features

- `builds-workflows` reads the GitHub workflows and checks the test matrix and the tag bundles.

## How to get to it (user POV)

- Install the popup for your desktop from the tag release: a `.dmg` on macOS, an `.msi` or `.exe` on Windows, an `.AppImage` or `.deb` on Linux.
- Run the server binary on the Grok Bot computer. It binds `127.0.0.1:8787`. Tag releases include Linux x86_64 and Linux aarch64, plus the macOS and Windows server binaries.

## Driving it with verify-codex-live

Preconditions:

- `node .cursor/skills/verify-codex-live/verify.mjs launch --server binary --sample fixtures`
- The workflow files are in the repo. This check does not start a Windows or macOS runner.

- **Workflows.** Run `node .cursor/skills/verify-codex-live/verify.mjs drive builds`. `.github/workflows/ci.yml` names `ubuntu-latest`, `macos-latest`, and `windows-latest`. `.github/workflows/release.yml` names `appimage`, `deb`, `dmg`, `msi`, `nsis`, `macos-15-intel`, and `aarch64-apple-darwin`.

## Gotchas

- This check proves the workflows declare the matrix and the bundles. A green run on the pull request is what proves the three operating systems actually compile and pass tests.
- Bundles are unsigned. macOS still needs the quarantine flag cleared or a right-click Open.
- The popup crate is not in the Cargo workspace. `cargo test --workspace` covers the server and the merge function. The macOS app workflow runs `cargo test` in `app/src-tauri`.
