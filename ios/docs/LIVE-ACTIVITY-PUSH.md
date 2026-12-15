# Future Live Activity push updates

V1 requests an activity with `pushType: nil`. The app updates it locally after a successful poll. A widget timeline refresh cannot keep the activity fresh. No APNs relay, registration transport or push credentials ship here.

For a future opt-in version, enable Push Notifications for the signed app. Start the activity in the foreground with `pushType: .token`. Observe its pushTokenUpdates sequence for the entire lifetime, including after app relaunch, and call LiveActivityRemoteUpdating.register for each replacement. Send the activity identifier and token over an authenticated private channel to a separate box-side relay. The read-only feed retains its existing GET interface.

The relay would need an Apple APNs signing key (.p8), team ID, key ID, app topic and the correct development or production environment. Keep the key on the relay. Scope registrations to the authorized device and feed, redact tokens from diagnostics and expire abandoned registrations. Unregister on dismissal, opt-out or feed change.

Observe summaries on the box, coalesce changes and send ActivityKit update events using the same ContentState coding and date representation. Include the confirmation time and a stale date two minutes later. Stop refreshing the stale date if the upstream feed fails. End the activity at zero working sessions. Handle token rotation and invalidation, back off on throttling, and test delayed and out-of-order messages before enabling the feature.
