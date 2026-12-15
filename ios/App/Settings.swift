import GrokagatchiKit
import SwiftUI
import WidgetKit

@MainActor
struct ConnectionFields: View {
    @Binding var address: String
    @State private var result = ""
    @State private var testing = false

    var body: some View {
        TextField("https://your-box.your-tailnet.ts.net", text: $address)
            .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
            .accessibilityLabel("Feed URL")
            .onChange(of: address) { _, _ in result = "" }
        Button(testing ? "Testing…" : "Test connection") {
            let input = address
            testing = true
            Task {
                defer { testing = false }
                do {
                    let healthy = try await FeedClient(input).test()
                    if input == address { result = healthy ? "Connected" : "Server reports a problem" }
                } catch {
                    if input == address { result = "Check the URL and your Tailscale connection." }
                }
            }
        }.disabled(testing || address.isEmpty)
        if !result.isEmpty { Text(result).font(.callout) }
    }
}

@MainActor
struct Welcome: View {
    @EnvironmentObject var monitor: Monitor
    @State private var page = 0
    @State private var address = ""
    let titles = ["Meet your crew", "Join your tailnet", "Connect your feed"]
    let notes = ["See which agents are working, follow their subagents and check off finished sessions from your phone.",
                 "Install Tailscale on your iPhone. Connect to the same tailnet as the machine running your read-only feed.",
                 "Paste the base URL from your server. Keep Tailscale connected for updates."]

    var body: some View {
        ScrollView {
            VStack(spacing: 24) {
                Text("GROKAGATCHI   /   0\(page + 1)").font(.caption.bold().monospaced())
                HStack(spacing: 18) {
                    Pet("Moonkit", mood: .idle, animated: true).frame(width: 72, height: 72)
                    Pet("Starpatch", mood: .working, animated: true).frame(width: 105, height: 105)
                }
                .frame(maxWidth: .infinity).padding(.vertical, 54)
                .background(.indigo.opacity(0.12), in: RoundedRectangle(cornerRadius: 32))
                Text(titles[page]).font(.system(.largeTitle, design: .rounded, weight: .bold))
                    .accessibilityIdentifier("welcome")
                Text(notes[page]).foregroundStyle(.secondary).multilineTextAlignment(.center)
                if page == 2 {
                    ConnectionFields(address: $address).textFieldStyle(.roundedBorder)
                }
                Button(page == 2 ? "Open feed" : "Continue") {
                    if page == 2 { monitor.connect(Feed(address: address)) }
                    else { withAnimation { page += 1 } }
                }
                .buttonStyle(.borderedProminent).controlSize(.large)
                .disabled(page == 2 && (try? FeedClient(address)) == nil)
                Button("Try demo mode") { monitor.connect(Feed(demo: true)) }.accessibilityIdentifier("tryDemo")
                if page > 0 { Button("Back") { page -= 1 } }
            }.padding(26)
        }
    }
}

@MainActor
struct SettingsScreen: View {
    @EnvironmentObject var monitor: Monitor
    @State private var address = ""

    var body: some View {
        Form {
            Section {
                Toggle("Demo mode", isOn: Binding(get: { monitor.feed?.demo == true }, set: { enabled in
                    monitor.connect(Feed(address: address, demo: enabled))
                }))
                .disabled(monitor.forced || (monitor.feed?.demo == true && (try? FeedClient(address)) == nil))
                if monitor.feed?.demo == true {
                    NavigationLink(value: Route.gallery) { Label("Widget gallery", systemImage: "square.grid.2x2") }
                        .accessibilityIdentifier("widgetGallery")
                }
            } footer: {
                if monitor.forced { Text("This launch uses the offline demo.") }
                else if monitor.feed?.demo == true { Text("Enter a valid address below to switch to your feed.") }
            }
            Section {
                ConnectionFields(address: $address)
                Button("Use this feed") { monitor.connect(Feed(address: address)) }
                    .disabled((try? FeedClient(address)) == nil)
            } header: { Text("Feed URL") }
            footer: { Text("Connect Tailscale on this phone to the same tailnet as your server. Use its HTTPS address.") }
            .disabled(monitor.forced)
            Section {
                Toggle("Live Activity", isOn: Binding(get: { monitor.live }, set: { monitor.setLive($0) }))
                Toggle("Finish notifications", isOn: Binding(get: { monitor.alerts }, set: { enabled in
                    Task { await monitor.setAlerts(enabled) }
                }))
                if let notice = monitor.notice { Text(notice).font(.footnote) }
            } footer: {
                Text("iOS schedules background checks. Open the app for current activity. Status lines can appear on your Lock Screen.")
            }
        }
        .navigationTitle("Settings")
        .onAppear { address = monitor.feed?.address ?? "" }
    }
}

@MainActor
struct Gallery: View {
    @State private var sample = try? Demo.snapshot(tick: 0).glance
    var body: some View {
        ScrollView {
            if let sample {
                let state = GrokagatchiActivityAttributes.ContentState(sample)
                VStack(spacing: 18) {
                    Text("Home Screen").font(.headline).accessibilityIdentifier("galleryHome")
                    face(sample, .systemSmall, 155, 155)
                    face(sample, .systemMedium, 320, 155)
                    face(sample, .systemLarge, 320, 310)
                    Text("Lock Screen").font(.headline).accessibilityIdentifier("galleryLock")
                    HStack {
                        face(sample, .accessoryCircular, 76, 76)
                        face(sample, .accessoryRectangular, 192, 76)
                    }
                    face(sample, .accessoryInline, 300, 54)
                    ActivityFace(state, stale: false, part: .lock).background(.thinMaterial, in: RoundedRectangle(cornerRadius: 20))
                    Text("Dynamic Island").font(.headline)
                    ActivityFace(state, stale: false, part: .compact).padding(8).frame(width: 148).background(.black, in: Capsule()).foregroundStyle(.white)
                    ActivityFace(state, stale: false, part: .expanded).background(.black, in: RoundedRectangle(cornerRadius: 28)).foregroundStyle(.white)
                    ActivityFace(state, stale: true, part: .lock).background(.thinMaterial, in: RoundedRectangle(cornerRadius: 20))
                }.padding()
            }
        }.background(Color(.systemGroupedBackground))
        .navigationTitle("Widget gallery").navigationBarTitleDisplayMode(.inline)
    }

    func face(_ glance: Glance, _ family: WidgetFamily, _ width: CGFloat, _ height: CGFloat) -> some View {
        WidgetFace(glance, family: family).padding(12).frame(width: width, height: height)
            .background(.indigo.opacity(0.12), in: RoundedRectangle(cornerRadius: 22))
    }
}
