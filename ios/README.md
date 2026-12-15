# Grokagatchi for iPhone

An iOS 17+ read-only companion for a Codex Live feed. Home shows pets and working counts. Tap a bot name or badge to see sessions and subagents, then tap a session for Now, steps, tokens and recent log. Tap a pet on Home or the bot screen to make it jump. Tokens separates cached input, new tokens and reported totals. Weekly usage appears when the server provides it.

## What works vs stubbed

- The app reads the feed with GET, groups roots with their subagents, opens bot and session links, and shows token totals. Working pets walk, idle pets blink and sleeping pets rest. Reduce Motion keeps the sprites still and preserves tap feedback.
- The offline demo simulates activity with fictional sessions and the current check time. Home keeps results and log text off the tiles. At accessibility text sizes the grid becomes one column.
- The widget extension, local Live Activity and local finish alerts are implemented. Remote Live Activity updates are a protocol and design only. There is no push service or continuous background monitor.
- CI captures the app gallery using the shared widget and activity views. It does not place a real widget on SpringBoard. Check placement manually with the widget picker on a signed installation. Screenshots 11–14 cover the pet reaction, large-text Home and bot screens, and a session deep link.

## Run on a simulator

On a Mac with Xcode and an installed iOS 17+ simulator, run these commands from the repository root.

```sh
brew install xcodegen
cd ios
xcodegen generate
open Grokagatchi.xcodeproj
```

Choose Grokagatchi and an iPhone simulator. Run with ⌘R or test with ⌘U. Regenerate after changing the target layout. The generated project stays local.

Choose **Try demo mode** for Starpatch, Moonkit, their subagents and a sleeping Garden Planner. Settings → Widget gallery previews the shared widget and activity layouts. For screenshots or review, add `-demo` to the Run scheme arguments or set `GG_DEMO=1`. This override skips onboarding and keeps the saved feed untouched. To populate real widgets with demo data, use the normal demo toggle with a working App Group. The UI test uses `-resetOnboarding -demoOnboarding` to clear saved setup on its test simulator and `-dark` to force dark appearance.

The iOS workflow generates the project, builds the app and embedded extension with ad hoc simulator signing, runs both test targets, and uploads screenshots and the result bundle. The gallery is a layout preview. Verify real Lock Screen placement, StandBy, Dynamic Island, interactive reload and background delivery on a compatible phone.

## Connect a phone

1. In Xcode Settings → Accounts, sign in with your Apple Account. Connect the iPhone to the Mac, trust it, and enable Developer Mode when prompted.
2. Choose a signing path below. In `project.yml`, set `DEVELOPMENT_TEAM` under the project-wide `settings.base` to the team ID and use automatic signing. Use unique app and extension bundle identifiers if the supplied ones are unavailable. Keep the extension identifier prefixed by the app identifier. If renaming the refresh identifier, update both App/Info.plist and Monitor.swift.
3. Regenerate, select your phone as the destination and run. Install Tailscale on the phone and join the same tailnet as the feed machine. Use the HTTPS base address, for example `https://your-box.your-tailnet.ts.net`. Test connection checks GET /health. Open feed starts GET /summary. HTTP parses for development, but there are no App Transport Security exceptions.
4. Add Grokagatchi from the widget picker. Open the app while sessions are working to start a local Live Activity. Enable finish notifications in Settings if desired. Consider who can see status text on your Lock Screen.

### Free Personal Team

Select your Personal Team for both targets. Free development profiles expire after seven days, so rebuild and reinstall regularly. If signing rejects App Groups, remove both CODE_SIGN_ENTITLEMENTS settings for the local build and regenerate. Each process then uses its own defaults. The app and demo gallery still work, but the extension cannot read the app's URL or snapshot. Live Activity availability depends on provisioning, device support and system settings. Leave it disabled if unavailable. Free provisioning is for local device testing.

### Apple Developer Program

Membership is US $99 per year for TestFlight and App Store distribution. Register the app and widget identifiers and the App Group `group.com.jasongnik.grokagatchi` under Certificates, Identifiers & Profiles. Enable App Groups for both identifiers, select the same group on each, and refresh signing profiles. If the group name changes, update both entitlements and SharedSnapshotStore. Test on-device before archiving. For distribution, review the included Starpatch icon, complete the App Store Connect record and privacy details, archive for a generic iOS device, then distribute through Organizer.

## Freshness and limits

- Foreground polls run about every five seconds. The app cancels the loop when inactive. Pull down to refresh. Background app refresh is opportunistic and may never run. Notifications compare confirmed snapshots, so transitions between checks can be missed.
- Widgets read the last shared glance, try one eight-second fetch and request a new timeline after 15 minutes. iOS decides when to grant a reload and can delay it. The refresh button requests another timeline. Check the displayed confirmation time.
- One local Live Activity updates on foreground and background checks. It goes stale after two minutes and ends when a check finds zero working sessions. Remote push is a [design only](docs/LIVE-ACTIVITY-PUSH.md).
- No credentials, prices, write endpoints or streaming connection are required. Access follows the server and tailnet policy. Limit access to the intended devices.

See [architecture](ARCHITECTURE.md) for data ownership and counting rules.
