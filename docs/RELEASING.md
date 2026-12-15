# Releasing Grokagatchi

## Prepare and publish

1. Set the same version in the workspace `Cargo.toml`, `app/src-tauri/Cargo.toml`, `app/src-tauri/tauri.conf.json` and `app/package.json`. Refresh both Cargo lockfiles and `app/package-lock.json`. Update the binary health check in `.cursor/skills/verify-codex-live/verify.mjs`. Review the changelog and download links.
2. Run `node --test scripts/*.test.mjs`, review the workflow and merge to `main`. Confirm the repository secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are configured. Only the updater signer step receives them.
3. In **Actions → Release → Run workflow**, select the reviewed branch. This dry run builds all targets, including real macOS signing and notarization when configured. Check both Mac job summaries and verification logs. Download `release-assets` to inspect the five servers, eight popup assets and `SHA256SUMS`. Dispatch skips updater signing, `latest.json` and publication.
4. From the reviewed merge commit, create a **new** tag matching the Tauri version and push it. For 0.1.7, run `git tag -a v0.1.7 -m "Grokagatchi 0.1.7"` and `git push origin refs/tags/v0.1.7`. Monitor Release through publication. Never move or reuse a published tag.

The workflow checks the tag against the build commit before updater signing and again before publication. It peels annotated tags and stops if the ref disappears or resolves elsewhere. These checks cannot prevent a tag change between the final check and publication or after release.

## macOS signing

With no Apple secrets, the macOS builds use the ad-hoc identity `-`. Set all six repository secrets to enable Developer ID signing on both Mac architectures for dispatch and tag pushes. Partial configuration fails the build and reports the missing names.

| Secret | Contents |
| --- | --- |
| `APPLE_CERTIFICATE` | Base64-encoded Developer ID Application certificate and private key exported as a .p12 |
| `APPLE_CERTIFICATE_PASSWORD` | Password for that .p12 |
| `APPLE_SIGNING_IDENTITY` | Full Developer ID Application signing identity |
| `APPLE_API_ISSUER` | App Store Connect issuer ID |
| `APPLE_API_KEY` | API key ID |
| `APPLE_API_KEY_P8` | Raw .p8 contents, including header, footer and newlines |

The fallback secret name `APPLE_API_PRIVATE_KEY` also takes the **contents** of the .p8. The build writes the preferred value or fallback to a private temporary file and passes its path to Tauri. In developer-id mode, Tauri uses hardened runtime, submits the app for notarization and staples the ticket. The job checks the app with `codesign`, Gatekeeper and `stapler` before staging it, then notarizes and staples the DMG as well.

## Verify the published assets

From a trusted checkout containing the expected updater public key, use Bash, GitHub CLI, Node 22 and jq. Download into an empty directory. On macOS, substitute `shasum -a 256 -c SHA256SUMS` for the checksum command.

```bash
set -euo pipefail
tag=v0.1.7
dir=$(mktemp -d)
gh release download "$tag" --repo JasonGnik/grokagatchi --dir "$dir"
(cd "$dir" && test "$(wc -l < SHA256SUMS)" -eq 19 && sha256sum -c SHA256SUMS)
sigs=("$dir"/*.sig)
test "${#sigs[@]}" -eq 5
for sig in "${sigs[@]}"; do
  node scripts/verify-updater-sig.mjs "${sig%.sig}" "$sig"
done
cp "$dir/latest.json" "$dir/published.json"
node scripts/latest-json.mjs "$dir" "${tag#v}" "$tag"
jq -e -s '.[0].version == .[1].version and .[0].platforms == .[1].platforms' \
  "$dir/published.json" "$dir/latest.json"
```

The 20 assets include the checksum file itself. The comparison regenerates the four platform URLs and embedded signatures from the downloaded files, ignoring the new timestamp. Windows updates use the NSIS installer. The MSI has its own verified signature too. Checksums detect corruption. The five signatures authenticate updater payloads against the public key in the checkout.

## Optional owner hardening

- Add a tag ruleset for `v*` restricting **creation**, with bypass for designated release maintainers.
- Add a separate ruleset for the same tags restricting **updates and deletions**, with **no bypass**. This keeps the creation exception from allowing maintainers to move or delete tags.
- Create a `release` environment with required reviewers and restrict deployment to release tags. Move both updater signing secrets into it, remove their repository copies and add `environment: release` to the `sign` job as a coordinated change.

The present workflow uses repository secrets and works without an environment or tag protection.
