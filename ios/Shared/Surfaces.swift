import ActivityKit
import SwiftUI
import WidgetKit

public struct GrokagatchiActivityAttributes: ActivityAttributes {
    public init() {}

    public struct ContentState: Codable, Hashable {
        public let working, helpers: Int
        public let bot, now: String
        public let session: String?
        public let tokens: UInt64
        public let checkedAt: Date
        public var staleDate: Date { checkedAt.addingTimeInterval(120) }

        public init(_ glance: Glance) {
            working = glance.working
            helpers = glance.helpers
            bot = String((glance.topBot ?? glance.tiles.first?.id ?? "Grokagatchi").unicodeScalars.prefix(64))
            now = String((glance.now ?? "Resting").unicodeScalars.prefix(140))
            session = glance.topID.flatMap { $0.utf8.count <= 256 ? $0 : nil }
            tokens = glance.tokens
            checkedAt = glance.checkedAt
        }
    }
}

public protocol LiveActivityRemoteUpdating {
    func register(activityID: String, pushToken: Data) async throws
    func unregister(activityID: String) async throws
}

public struct WidgetFace: View {
    let glance: Glance
    let family: WidgetFamily

    public init(_ glance: Glance, family: WidgetFamily) {
        self.glance = glance
        self.family = family
    }

    public var body: some View {
        Group {
            switch family {
            case .accessoryInline:
                Label("\(glance.working) working · \(glance.helpers) \(subagentNoun(glance.helpers))", systemImage: "sparkles")
            case .accessoryCircular:
                ZStack {
                    AccessoryWidgetBackground()
                    VStack(spacing: 0) {
                        Text("\(glance.working)").font(.title2.bold())
                        Text("active").font(.caption2)
                    }
                }
            case .accessoryRectangular:
                HStack {
                    pet.frame(width: 36)
                    VStack(alignment: .leading) {
                        Text("\(glance.working) working").bold()
                        Text("\(glance.helpers) \(subagentNoun(glance.helpers))").font(.caption)
                        Text(glance.checkedAt, style: .time).font(.caption2)
                    }
                }
            case .systemSmall:
                VStack(alignment: .leading, spacing: 4) {
                    pet.frame(width: 48, height: 48)
                    Text("\(glance.working) working").font(.headline)
                    Text(glance.tiles.first?.id ?? "Resting").font(.subheadline)
                    stamp
                }.frame(maxWidth: .infinity, alignment: .leading)
            default:
                VStack(alignment: .leading, spacing: 7) {
                    Text("\(glance.working) working · \(glance.helpers) \(subagentNoun(glance.helpers))")
                        .font(family == .systemLarge ? .title2.bold() : .headline)
                        .padding(.trailing, 28)
                    ForEach(glance.tiles.prefix(family == .systemLarge ? 4 : 2)) { tile in
                        if let url = DeepLink.url(bot: tile.id) {
                            Link(destination: url) {
                                HStack {
                                    Pet(tile.id, mood: tile.mood).frame(width: family == .systemLarge ? 46 : 27)
                                    Text(tile.id).font(.body.weight(.medium))
                                    Spacer()
                                    Text("\(tile.working)").bold().monospacedDigit()
                                }
                            }
                        }
                    }
                    if family == .systemLarge, let now = glance.now,
                       let link = DeepLink.url(bot: nil, session: glance.topID) {
                        Link(destination: link) { Label(now, systemImage: "waveform").font(.headline) }
                    }
                    stamp
                }
            }
        }
        .lineLimit(1).minimumScaleFactor(0.7)
    }

    private var pet: some View {
        Pet(glance.tiles.first?.id ?? "Starpatch", mood: glance.tiles.first?.mood ?? .sleeping)
    }

    private var stamp: some View {
        HStack(spacing: 4) {
            Image(systemName: "clock")
            Text(glance.checkedAt, style: .time)
        }.font(.caption2).foregroundStyle(.secondary)
    }
}

public struct ActivityFace: View {
    public enum Part { case lock, leading, trailing, minimal, bottom, compact, expanded }
    let state: GrokagatchiActivityAttributes.ContentState
    let stale: Bool
    let part: Part

    public init(_ state: GrokagatchiActivityAttributes.ContentState, stale: Bool, part: Part) {
        self.state = state
        self.stale = stale
        self.part = part
    }

    public var body: some View {
        switch part {
        case .leading:
            icon
        case .minimal, .trailing:
            Text(stale ? "↻" : "\(state.working)").bold().foregroundStyle(.mint)
                .accessibilityLabel(stale ? "Open app to refresh" : "\(state.working) working")
        case .compact:
            HStack { icon; Spacer(); ActivityFace(state, stale: stale, part: .trailing) }
        case .bottom:
            details
        case .expanded:
            VStack(spacing: 4) {
                HStack {
                    ActivityFace(state, stale: stale, part: .leading)
                    Spacer()
                    ActivityFace(state, stale: stale, part: .trailing)
                }
                ActivityFace(state, stale: stale, part: .bottom)
            }.padding(14)
        case .lock:
            HStack(spacing: 12) {
                Pet(state.bot, mood: stale ? .idle : .working).frame(width: 46, height: 46)
                details
            }.padding(14)
        }
    }

    private var icon: some View {
        Pet(state.bot, mood: stale ? .idle : .working).frame(width: 20, height: 20)
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 5) {
            if stale {
                Text("Open app to refresh").font(.headline)
                Text(state.checkedAt, style: .time).font(.caption)
            } else {
                Text("\(state.working) working · \(state.helpers) \(subagentNoun(state.helpers))").font(.headline)
                Text(state.now).font(.subheadline).lineLimit(2)
                Text("\(state.tokens.formatted(.number.notation(.compactName))) tokens")
                    .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// "subagent" or "subagents" for a count, so one reads "1 subagent".
public func subagentNoun(_ count: Int) -> String { count == 1 ? "subagent" : "subagents" }
