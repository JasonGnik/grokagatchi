import GrokagatchiKit
import SwiftUI

@MainActor
struct Root: View {
    @EnvironmentObject var monitor: Monitor

    var body: some View {
        Group {
            if monitor.feed == nil {
                Welcome().transition(.opacity)
            } else {
                NavigationStack(path: $monitor.path) {
                    Home()
                        .navigationTitle("Grokagatchi")
                        .toolbar {
                            ToolbarItemGroup(placement: .topBarTrailing) {
                                NavigationLink(value: Route.tokens) {
                                    Label("Tokens", systemImage: "chart.bar.fill")
                                }.accessibilityIdentifier("tokens")
                                NavigationLink(value: Route.settings) {
                                    Label("Settings", systemImage: "gearshape")
                                }.accessibilityIdentifier("settings")
                            }
                        }
                        .navigationDestination(for: Route.self) { route in
                            destination(route)
                        }
                }
            }
        }
        .animation(.easeInOut, value: monitor.feed == nil)
        .tint(.indigo)
    }

    @ViewBuilder func destination(_ route: Route) -> some View {
        switch route {
        case .settings: SettingsScreen()
        case .gallery: Gallery()
        default:
            Group {
                if let data = monitor.snapshot {
                    switch route {
                    case .bot(let id):
                        if let bot = data.bots.first(where: { $0.id == id }) {
                            BotScreen(bot: bot)
                        } else { missing }
                    case .session(let id):
                        if let session = data.session(id) { Detail(session: session) }
                        else { missing }
                    case .tokens: Stats(snapshot: data)
                    default: EmptyView()
                    }
                } else if let error = monitor.error { Text(error).padding() }
                else { ProgressView() }
            }
            .refreshable { await monitor.refresh() }
            .safeAreaInset(edge: .bottom) {
                if monitor.error != nil { Text("Offline · showing last check").font(.caption).padding() }
            }
        }
    }

    var missing: some View {
        ContentUnavailableView("No longer in the feed", systemImage: "moon.stars")
    }
}

@MainActor
struct Home: View {
    @EnvironmentObject var monitor: Monitor
    @Environment(\.dynamicTypeSize) var typeSize

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if let error = monitor.error {
                    Label(error, systemImage: "wifi.slash").foregroundStyle(.orange)
                }
                if let data = monitor.snapshot {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label(monitor.feed?.demo == true ? "DEMO" : "LAST CHECK", systemImage: "sparkles")
                            Spacer()
                            Text(data.glance.checkedAt, style: .time)
                        }.font(.caption.bold().monospaced())
                        Text("\(data.glance.working) working")
                            .font(.system(.largeTitle, design: .rounded, weight: .bold))
                            .contentTransition(.numericText())
                        Text("\(data.bots.count) bots  ·  \(data.glance.helpers) active helpers")
                            .font(.subheadline)
                    }
                    .padding(22).foregroundStyle(.white)
                    .background(LinearGradient(colors: [Color(red: 0.13, green: 0.12, blue: 0.31), .indigo],
                                               startPoint: .topLeading, endPoint: .bottomTrailing),
                                in: RoundedRectangle(cornerRadius: 26))
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("homeStatus")
                    if data.bots.isEmpty {
                        ContentUnavailableView("All quiet", systemImage: "moon.stars", description: Text("No sessions in the feed yet."))
                    }
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: typeSize.isAccessibilitySize ? 250 : 145), spacing: 14)], spacing: 14) {
                        ForEach(data.bots) { bot in
                            NavigationLink(value: Route.bot(bot.id)) {
                                VStack(spacing: 12) {
                                    Pet(bot.id, mood: bot.mood, animated: true)
                                        .frame(width: 78, height: 78)
                                        .allowsHitTesting(false)
                                    Text(bot.id).font(.headline).lineLimit(2)
                                    Label("\(bot.working) working", systemImage: bot.working > 0 ? "bolt.fill" : "moon.fill")
                                        .font(.caption.bold()).foregroundStyle(.primary)
                                        .padding(.vertical, 6).padding(.horizontal, 10)
                                        .background(bot.working > 0 ? Color.mint.opacity(0.22) : Color.gray.opacity(0.15), in: Capsule())
                                }
                                .padding(.vertical, 20).padding(.horizontal, 6)
                                .frame(maxWidth: .infinity)
                                .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 24))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(bot.id), \(bot.working) working sessions")
                            .accessibilityIdentifier("bot-\(bot.id)")
                        }
                    }
                    .animation(.smooth, value: data.glance.tiles)
                } else if monitor.error == nil {
                    ProgressView("Checking the feed…").frame(maxWidth: .infinity)
                }
            }.padding()
        }
        .background(Color(.systemGroupedBackground))
        .refreshable { await monitor.refresh() }
    }
}

@MainActor
struct SessionRow: View {
    let session: Session
    var body: some View {
        NavigationLink(value: Route.session(session.id)) {
            VStack(alignment: .leading, spacing: 5) {
                Label(session.name, systemImage: session.depth > 0 ? "arrow.turn.down.right" : "point.topleft.down.to.point.bottomright.curvepath")
                    .font(.headline)
                Text(session.now).font(.subheadline).lineLimit(2)
                Text("\(session.provider) · \(session.status)").font(.caption.bold())
                    .foregroundStyle(session.busy ? Color.indigo : Color.secondary)
            }
            .padding(.leading, CGFloat(min(4, session.depth)) * 10)
            .padding(.vertical, 4)
        }
        .accessibilityLabel("\(session.name), \(session.status), \(session.now)")
        .accessibilityIdentifier("session-\(session.id)")
    }
}

@MainActor
struct BotScreen: View {
    let bot: Bot
    var body: some View {
        List {
            HStack(spacing: 24) {
                Pet(bot.id, mood: bot.mood, animated: true).frame(width: 72, height: 72)
                VStack(alignment: .leading) {
                    Text("\(bot.working) working").font(.title2.bold())
                    Text("\(bot.sessions.count) sessions").foregroundStyle(.secondary)
                }
            }.padding(.vertical, 10)
            ForEach(bot.sessions) { session in
                Section {
                    SessionRow(session: session)
                    ForEach(session.helpers) { SessionRow(session: $0) }
                } header: {
                    Text(session.live ? "Active" : "History")
                }
            }
        }.navigationTitle(bot.id).navigationBarTitleDisplayMode(.inline)
    }
}

@MainActor
struct Detail: View {
    let session: Session
    var body: some View {
        List {
            Section("Now") {
                VStack(alignment: .leading, spacing: 8) {
                    Text(session.now).font(.title2.bold()).accessibilityIdentifier("now")
                    Text("\(session.bot) · \(session.provider) · \(session.status)").foregroundStyle(.secondary)
                }.padding(.vertical, 6)
            }
            if !session.steps.isEmpty {
                Section("Steps") {
                    ForEach(session.steps.indices, id: \.self) { i in
                        let step = session.steps[i]
                        Label(step.label, systemImage: step.status == "Done" ? "checkmark.circle.fill" : step.status == "Current" ? "circle.inset.filled" : "circle")
                            .accessibilityLabel("\(step.status), \(step.label)")
                    }
                }
            }
            if !session.helpers.isEmpty {
                Section("Helpers") { ForEach(session.helpers) { SessionRow(session: $0) } }
            }
            TokenRows(usage: session.usage)
            Section("Recent log · UTC") {
                ForEach(session.log.indices, id: \.self) { i in
                    let line = session.log[i]
                    VStack(alignment: .leading) {
                        Text(line.time).font(.caption.monospaced()).foregroundStyle(.secondary)
                        Text(line.text)
                    }.accessibilityElement(children: .combine)
                }
            }
        }.navigationTitle(session.name).navigationBarTitleDisplayMode(.inline)
    }
}

@MainActor
struct TokenRows: View {
    let usage: Usage
    var body: some View {
        Section("Tokens") {
            row("Reported total", usage.total).font(.headline)
            row("New", usage.fresh)
            row("Uncached input", usage.input)
            row("Output", usage.output)
            row("Of which reasoning", usage.reasoning).foregroundStyle(.secondary)
            row("Cached input", usage.cached)
            Text(usage.incomplete ? "Some sessions only report totals. The breakdown covers known splits." :
                    "New counts uncached input and output. Cached input is separate.").font(.footnote).foregroundStyle(.secondary)
        }
    }

    func row(_ name: String, _ count: UInt64) -> some View {
        LabeledContent(name, value: count.formatted()).monospacedDigit()
            .accessibilityElement(children: .ignore).accessibilityLabel("\(name), \(count) tokens")
    }
}

@MainActor
struct Stats: View {
    let snapshot: Snapshot
    var body: some View {
        List {
            TokenRows(usage: snapshot.usage)
            if !snapshot.weekly.isEmpty {
                Section("Weekly limit used") {
                    ForEach(snapshot.weekly.indices, id: \.self) { i in
                        let reading = snapshot.weekly[i]
                        ProgressView(value: min(100, max(0, reading.percent)), total: 100) {
                            Text(reading.provider)
                        } currentValueLabel: {
                            Text(reading.percent / 100, format: .percent.precision(.fractionLength(0...1)))
                        }
                    }
                }
            }
        }.navigationTitle("Tokens")
    }
}
