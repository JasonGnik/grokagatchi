import AppIntents
import ActivityKit
import BackgroundTasks
import GrokagatchiKit
import SwiftUI
import UserNotifications
import WidgetKit

enum Route: Hashable {
    case bot(String), session(String), tokens, settings, gallery

    init?(_ link: URL) {
        guard link.scheme == "grokagatchi",
              let parts = URLComponents(url: link, resolvingAgainstBaseURL: false),
              let id = String(parts.percentEncodedPath.dropFirst()).removingPercentEncoding, !id.isEmpty else { return nil }
        switch link.host {
        case "bot": self = .bot(id)
        case "session": self = .session(id)
        default: return nil
        }
    }
}

@MainActor
final class Monitor: ObservableObject {
    static let shared = Monitor()
    static let refreshID = "com.jasongnik.grokagatchi.refresh"
    private let store = SharedSnapshotStore.shared
    private let defaults = UserDefaults.standard
    private var previous: Baseline?
    private var refreshing: Feed?
    private var lastReload = Date.distantPast
    @Published var path: [Route] = []
    @Published var feed: Feed?
    @Published var snapshot: Snapshot?
    @Published var error: String?
    @Published var live = true
    @Published var alerts = false
    @Published var notice: String?
    let forced: Bool

    private init() {
        let process = ProcessInfo.processInfo
        let args = process.arguments
        forced = args.contains("-demo") || process.environment["GG_DEMO"] == "1"
        live = defaults.object(forKey: "live") as? Bool ?? true
        alerts = defaults.bool(forKey: "alerts")
        if args.contains("-resetOnboarding") || args.contains("-demoOnboarding") {
            store.feed = nil
            store.glance = nil
            defaults.removeObject(forKey: "baseline")
        }
        if forced {
            feed = Feed(demo: true)
            snapshot = try? Demo.snapshot(tick: 0)
        } else {
            feed = store.feed
            if let data = defaults.data(forKey: "baseline") {
                previous = try? JSONDecoder().decode(Baseline.self, from: data)
            }
        }
    }

    func connect(_ new: Feed) {
        guard !forced else { return }
        store.glance = nil
        store.feed = new
        previous = nil
        defaults.removeObject(forKey: "baseline")
        snapshot = nil
        error = nil
        feed = new
        lastReload = .distantPast
        WidgetCenter.shared.reloadAllTimelines()
        Task { await reconcileActivity(start: false) }
    }

    func schedule() {
        guard feed != nil, !forced else { return }
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 900)
        do { try BGTaskScheduler.shared.submit(request) }
        catch { notice = "Background refresh unavailable. Open the app for updates." }
    }

    func refresh(background: Bool = false) async {
        guard let source = feed, refreshing != source else { return }
        refreshing = source
        defer { if refreshing == source { refreshing = nil } }
        do {
            let next = try await source.load()
            guard !Task.isCancelled, source == feed else { return }
            let baseline = Baseline(next)
            let messages = baseline.completions(after: previous)
            previous = baseline
            let changed = snapshot?.glance.tiles != next.glance.tiles
            snapshot = next
            error = nil
            if !forced {
                defaults.set(try? JSONEncoder().encode(baseline), forKey: "baseline")
                store.glance = next.glance
                if changed { CrewShortcuts.updateAppShortcutParameters() }
                if changed || Date().timeIntervalSince(lastReload) > 900 {
                    lastReload = Date()
                    WidgetCenter.shared.reloadAllTimelines()
                }
            }
            await reconcileActivity(start: !background)
            if alerts && !messages.isEmpty && feed == source {
                let content = UNMutableNotificationContent()
                content.title = "Grokagatchi"
                content.body = messages.joined(separator: "\n")
                content.sound = .default
                let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
                try? await UNUserNotificationCenter.current().add(request)
            }
        } catch {
            guard source == feed, !Task.isCancelled else { return }
            self.error = "Couldn’t refresh. Check the feed address and Tailscale."
        }
    }

    func setAlerts(_ enabled: Bool) async {
        if enabled {
            alerts = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true
            notice = alerts ? nil : "Allow notifications in iPhone Settings to receive finish alerts."
        } else {
            alerts = false
            notice = nil
        }
        defaults.set(alerts, forKey: "alerts")
    }

    func setLive(_ enabled: Bool) {
        live = enabled
        defaults.set(enabled, forKey: "live")
        Task { await reconcileActivity(start: true) }
    }

    private func reconcileActivity(start: Bool) async {
        typealias Run = Activity<GrokagatchiActivityAttributes>
        let runs = Run.activities
        guard live, let glance = snapshot?.glance, glance.working > 0 else {
            for run in runs { await run.end(nil, dismissalPolicy: .immediate) }
            return
        }
        let state = GrokagatchiActivityAttributes.ContentState(glance)
        let content = ActivityContent(state: state, staleDate: state.staleDate)
        if let run = runs.first {
            await run.update(content)
            for duplicate in runs.dropFirst() { await duplicate.end(nil, dismissalPolicy: .immediate) }
        } else if start && ActivityAuthorizationInfo().areActivitiesEnabled && state.staleDate > Date() {
            do { _ = try Run.request(attributes: .init(), content: content, pushType: nil) }
            catch { notice = "Couldn’t start a Live Activity." }
        }
    }
}

final class Notifications: NSObject, UNUserNotificationCenterDelegate {
    static let shared = Notifications()
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .sound])
    }
}

@main
@MainActor
struct GrokagatchiApp: App {
    @Environment(\.scenePhase) private var phase
    @StateObject private var monitor = Monitor.shared

    init() {
        UNUserNotificationCenter.current().delegate = Notifications.shared
    }

    var body: some Scene {
        WindowGroup {
            Root()
                .preferredColorScheme(ProcessInfo.processInfo.arguments.contains("-dark") ? .dark : nil)
                .environmentObject(monitor)
                .onOpenURL { if let route = Route($0) { monitor.path = [route] } }
                .task(id: phase == .active ? monitor.feed : nil) {
                    guard phase == .active, monitor.feed != nil else { return }
                    while !Task.isCancelled {
                        await monitor.refresh()
                        do { try await Task.sleep(for: .seconds(5)) } catch { return }
                    }
                }
                .onChange(of: phase) { _, next in
                    if next == .background { monitor.schedule() }
                }
        }
        .backgroundTask(.appRefresh(Monitor.refreshID)) {
            await Monitor.shared.schedule()
            await Monitor.shared.refresh(background: true)
        }
    }
}
