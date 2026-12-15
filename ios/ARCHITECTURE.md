# Grokagatchi on iPhone

## Boundaries

* GrokagatchiKit owns transport, wire decoding, reduction, fixtures, sprite pixels and the views used by both WidgetKit and the gallery. FeedClient only GETs health and full summaries. Polling avoids maintaining an SSE connection across suspension. Wire structs follow schema 6 with explicit keys, optional additions and open enums. Health.ok determines connection success.
* Snapshot reduces a Summary to bots, sessions, helpers, usage and weekly readings. A working root is working or thinking, independent of process liveness and the server's active-only filter. Busy descendants count separately. Parent IDs take precedence over child lists. Each ID is visited once, with orphan roots retained. Blank bot labels use the project directory. Reported total includes cache, new counts use rollout splits, reasoning is already in output.
* Grokagatchi owns the full snapshot in memory, typed navigation by identity, foreground polling, background refresh, completion comparisons and local ActivityKit lifecycle. A confirmed response advances checkedAt. Failed requests preserve it. Disappearing from a bounded feed is insufficient evidence of completion.
* SharedSnapshotStore publishes configuration and a compact glance to the App Group. Without the container each process uses private defaults. GrokagatchiWidgets can fetch for its timeline independently. A widget cannot consume a notification transition. Activity content carries bounded display text and counts, with a two-minute freshness deadline.
* GrokagatchiKitTests checks the boundary and derived behavior. GrokagatchiUITests exercises the real screens and shared views using the offline cast.

## Snapshot ownership decision

Both design sketches chose an app-owned baseline. The first supplied the single refresh coordinator and container check. The second added invalidation of outstanding requests and retention of confirmation time on failure. A shared mutable full summary would duplicate logs and allow a widget to lose a transition. Only same-family reviewers were available, so there was no independent cross-vendor review. Verify with transition and freshness tests in the simulator workflow.
