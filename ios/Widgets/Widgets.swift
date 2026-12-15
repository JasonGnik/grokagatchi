import ActivityKit
import AppIntents
import GrokagatchiKit
import SwiftUI
import WidgetKit

struct RefreshFeedIntent: AppIntent {
    static var title: LocalizedStringResource = "Refresh feed"
    static var isDiscoverable: Bool = false

    func perform() async throws -> some IntentResult {
        WidgetCenter.shared.reloadTimelines(ofKind: "Feed")
        return .result()
    }
}

struct Entry: TimelineEntry {
    let date: Date
    let glance: Glance?
}

struct Provider: TimelineProvider {
    func placeholder(in context: Context) -> Entry {
        Entry(date: Date(), glance: try? Demo.snapshot(tick: 0).glance)
    }

    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : Entry(date: Date(), glance: SharedSnapshotStore.shared.glance))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        Task {
            let store = SharedSnapshotStore.shared
            let feed = store.feed
            let fresh = try? await feed?.load(timeout: 8)
            let value = feed == store.feed ? fresh?.glance ?? store.glance : store.glance
            let date = Date()
            completion(Timeline(entries: [Entry(date: date, glance: value)], policy: .after(date.addingTimeInterval(900))))
        }
    }
}

struct FeedView: View {
    @Environment(\.widgetFamily) var family
    let entry: Entry

    var body: some View {
        Group {
            if let glance = entry.glance {
                WidgetFace(glance, family: family)
                    .widgetURL(DeepLink.url(bot: glance.tiles.first?.id))
                    .overlay(alignment: .topTrailing) {
                        if family == .systemSmall || family == .systemMedium || family == .systemLarge {
                            Button(intent: RefreshFeedIntent()) { Image(systemName: "arrow.clockwise") }
                                .buttonStyle(.borderless).accessibilityLabel("Refresh feed")
                        }
                    }
            } else {
                Text("Open Grokagatchi to connect").font(.caption)
            }
        }
        .containerBackground(for: .widget) {
            LinearGradient(colors: [.indigo.opacity(0.17), .mint.opacity(0.09)], startPoint: .topLeading, endPoint: .bottomTrailing)
        }
    }
}

struct FeedWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "Feed", provider: Provider()) { FeedView(entry: $0) }
            .configurationDisplayName("Grokagatchi")
            .description("Check your bots and their subagents.")
            .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryInline, .accessoryRectangular, .accessoryCircular])
    }
}

struct WorkingActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: GrokagatchiActivityAttributes.self) { context in
            ActivityFace(context.state, stale: context.isStale, part: .lock)
                .widgetURL(DeepLink.url(bot: context.state.bot, session: context.state.session))
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    ActivityFace(context.state, stale: context.isStale, part: .leading)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ActivityFace(context.state, stale: context.isStale, part: .trailing)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    ActivityFace(context.state, stale: context.isStale, part: .bottom)
                }
            } compactLeading: {
                ActivityFace(context.state, stale: context.isStale, part: .leading)
            } compactTrailing: {
                ActivityFace(context.state, stale: context.isStale, part: .trailing)
            } minimal: {
                ActivityFace(context.state, stale: context.isStale, part: .minimal)
            }
            .widgetURL(DeepLink.url(bot: context.state.bot, session: context.state.session))
            .keylineTint(.mint)
        }
    }
}

@main
struct GrokagatchiWidgets: WidgetBundle {
    var body: some Widget {
        FeedWidget()
        WorkingActivity()
    }
}
