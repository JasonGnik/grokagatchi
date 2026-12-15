import Foundation

final class Resources {
    static func load<T: Decodable>(_ name: String) throws -> T {
        guard let url = Bundle(for: Resources.self).url(forResource: name, withExtension: "json") else {
            throw CocoaError(.fileNoSuchFile)
        }
        return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
    }
}

public enum Demo {
    public static func snapshot(tick: Int, at date: Date = Date()) throws -> Snapshot {
        var feed: Summary = try Resources.load("summary.demo")
        let step = min(max(0, tick), 1_000_000_000)
        let lines = [
            ["Read stars.ts", "Edited map.ts", "Ran unit tests", "Tested zoom", "Added map pins", "Ran integration tests"],
            ["Read save.ts", "Edited backup.ts", "Ran save tests", "Checked timeouts", "Updated mocks", "Ran backup tests"],
            ["Read README.md", "Edited setup.md", "Checked links", "Updated examples", "Built docs", "Checked headings"]
        ]
        let phrases = [["Drawing star map", "Checking map tiles"], ["Testing saves", "Checking backups"], ["Writing a guide", "Checking examples"]]
        let formatter = ISO8601DateFormatter()
        feed.agents = feed.agents.map { original in
            var a = original
            guard a.endedAt == nil else { return a }
            let stream = a.nickname == "Quillbit" || a.bot == "Moonkit" ? 2 : a.gitBranch == "fix/auto-save" ? 1 : 0
            a.plainActivity = phrases[stream][step / 3 % 2]
            a.tokens.uncachedInput += UInt64(step * 30)
            a.tokens.newTokens += UInt64(step * 30)
            a.tokens.total += UInt64(step * 30)
            a.recentLog = (0..<4).map { index in
                let time = date.addingTimeInterval(Double((index - 3) * 5))
                return LogEntry(kind: .message, text: lines[stream][(step + index) % 6], ts: formatter.string(from: time))
            }
            return a
        }
        return Snapshot(feed, at: date)
    }
}

public struct FeedClient {
    public let base: URL
    let timeout: TimeInterval

    public init(_ input: String, timeout: TimeInterval = 12) throws {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var parts = URLComponents(string: text),
              ["https", "http"].contains(parts.scheme?.lowercased() ?? ""),
              let host = parts.host, !host.isEmpty, !host.contains(" "),
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil else { throw URLError(.badURL) }
        parts.path = ""
        guard let url = parts.url else { throw URLError(.badURL) }
        self.base = url
        self.timeout = timeout
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        var request = URLRequest(url: base.appendingPathComponent(path), cachePolicy: .reloadIgnoringLocalCacheData,
                                 timeoutInterval: timeout)
        request.httpMethod = "GET"
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForResource = timeout
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        let session = URLSession(configuration: config)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(T.self, from: data)
    }

    public func test() async throws -> Bool {
        let health: Health = try await get("health")
        return health.ok
    }

    public func snapshot() async throws -> Snapshot {
        let summary: Summary = try await get("summary")
        return Snapshot(summary, at: Date())
    }
}

public struct Feed: Codable, Equatable {
    public var address: String
    public var demo: Bool
    private let start: Date

    public init(address: String = "", demo: Bool = false) {
        self.address = address
        self.demo = demo
        self.start = Date()
    }

    public func load(timeout: TimeInterval = 12) async throws -> Snapshot {
        if demo {
            let date = Date()
            return try Demo.snapshot(tick: Int(date.timeIntervalSince(start) / 5), at: date)
        }
        return try await FeedClient(address, timeout: timeout).snapshot()
    }
}

public struct SharedSnapshotStore {
    public static let shared = SharedSnapshotStore()
    private let defaults: UserDefaults
    private let group = "group.com.jasongnik.grokagatchi"

    public init() {
        if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) != nil,
           let suite = UserDefaults(suiteName: group) {
            defaults = suite
        } else {
            defaults = .standard
        }
    }

    public var feed: Feed? {
        get { read("feed") }
        nonmutating set { save(newValue, "feed") }
    }
    public var glance: Glance? {
        get { read("glance") }
        nonmutating set { save(newValue, "glance") }
    }

    private func read<T: Decodable>(_ key: String) -> T? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    private func save<T: Encodable>(_ value: T?, _ key: String) {
        defaults.set(value.flatMap { try? JSONEncoder().encode($0) }, forKey: key)
    }
}

public enum DeepLink: Equatable {
    case bot(String), session(String)

    public init?(_ link: URL) {
        guard link.scheme == "grokagatchi",
              let parts = URLComponents(url: link, resolvingAgainstBaseURL: false),
              let id = String(parts.percentEncodedPath.dropFirst()).removingPercentEncoding, !id.isEmpty else { return nil }
        switch link.host {
        case "bot": self = .bot(id)
        case "session": self = .session(id)
        default: return nil
        }
    }

    public static func url(bot: String?, session: String? = nil) -> URL? {
        guard let value = session ?? bot,
              let encoded = value.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return nil }
        return URL(string: "grokagatchi://\(session == nil ? "bot" : "session")/\(encoded)")
    }
}
