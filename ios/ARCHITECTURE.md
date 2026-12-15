# Grokagatchi on iPhone

## Boundaries

* GrokagatchiKit owns transport, wire decoding, reduction, fixtures, sprite pixels and the views used by both WidgetKit and the gallery. FeedClient only GETs health and full summaries. Polling avoids maintaining an SSE connection across suspension. Wire structs follow schema 6 with explicit keys, optional additions and open enums. Health.ok determines connection success.
* Snapshot reduces a Summary to bots, sessions, subagents, usage and weekly readings. A working root is working or thinking, independent of process liveness and the server's active-only filter. Busy descendants count separately. Parent IDs take precedence over child lists. Each ID is visited once, with orphan roots retained. Blank bot labels use the project directory. Reported total includes cache, new counts use rollout splits, reasoning is already in output.
* Grokagatchi owns the full snapshot in memory, typed navigation by identity, foreground polling, background refresh, completion comparisons and local ActivityKit lifecycle. A confirmed response advances checkedAt. Failed requests preserve it. Disappearing from a bounded feed is insufficient evidence of completion.
* SharedSnapshotStore publishes configuration and a compact glance to the App Group. Without the container each process uses private defaults. GrokagatchiWidgets can fetch for its timeline independently. A widget cannot consume a notification transition. Activity content carries bounded display text and counts, with a two-minute freshness deadline.
* GrokagatchiKitTests checks the boundary and derived behavior. GrokagatchiUITests exercises the real screens and shared views using the offline cast.

## Snapshot ownership decision

Both design sketches chose an app-owned baseline. The first supplied the single refresh coordinator and container check. The second added invalidation of outstanding requests and retention of confirmation time on failure. A shared mutable full summary would duplicate logs and allow a widget to lose a transition. Only same-family reviewers were available, so there was no independent cross-vendor review. Verify with transition and freshness tests in the simulator workflow.

## Judgment calls

* Unsigned builds and installations without the App Group container use private defaults per process. This keeps onboarding and demo previews usable. The extension needs a shared container to read the app’s settings and last glance.
* WidgetKit gets one entry with a reload policy of `.after` 15 minutes from the timeline check. That date is the earliest requested reload. The system schedules delivery, including requests from the refresh button. A failed fetch retains the previous confirmation time.
* The local Live Activity follows the working root with the latest `last_activity_ms`, using the lexicographically greatest session ID to break ties. Its pet, Now line and link come from that same root. It goes stale two minutes after confirmation. `LiveActivityRemoteUpdating` reserves a boundary for [future APNs delivery](docs/LIVE-ACTIVITY-PUSH.md). Current requests use `pushType: nil`.
* Only successful foreground or BGAppRefresh checks advance the app’s notification baseline. The first check is silent. A repeated finished state produces no new alert. iOS may skip background checks, so short transitions can go unseen.
* App Review can choose **Try demo mode** without a feed or tailnet. The fictional cast uses the same reducer and views, with an injectable check time for tests. The forced `-demo` launch leaves saved feed configuration alone.
* Feed addresses resolve to an HTTP(S) origin, preserving an explicit port and dropping pasted paths. Requests always target `/health` or `/summary`.
