import Foundation

private extension UInt64 {
    static func plus(_ a: UInt64, _ b: UInt64) -> UInt64 {
        a > .max - b ? .max : a + b
    }
}

public struct Usage: Equatable {
    public private(set) var total: UInt64 = 0
    public private(set) var cached: UInt64 = 0
    public private(set) var input: UInt64 = 0
    public private(set) var output: UInt64 = 0
    public private(set) var reasoning: UInt64 = 0
    public private(set) var incomplete = false
    public var fresh: UInt64 { .plus(input, output) }

    mutating func add(_ t: Tokens) {
        total = .plus(total, t.total)
        guard t.source == .rollout else { incomplete = true; return }
        cached = .plus(cached, t.cachedInput)
        input = .plus(input, t.uncachedInput)
        output = .plus(output, t.output)
        reasoning = .plus(reasoning, t.reasoning)
    }
}

private func firstText(_ options: String?...) -> String? {
    options.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
}

public struct Session: Identifiable {
    public let id, bot, name, now, status, provider: String
    public let busy, done, live: Bool
    public let depth: Int
    public let steps: [(label: String, status: String)]
    public let log: [(time: String, text: String)]
    public var usage = Usage()
    public var helpers: [Session] = []
    let lastActivityMs: Int

    init(_ a: Agent, bot: String, depth: Int) {
        id = a.id
        self.bot = bot
        self.depth = depth
        name = firstText(a.nickname, a.displayLabel, a.gitBranch, a.worktree, a.agentTask, a.goal) ?? String(a.id.prefix(12))
        provider = a.provider.label
        let working = a.state == .working || a.state == .thinking
        busy = working
        let finished = a.state == .done || a.progress?.kind == .finished
        done = finished
        live = working || (a.liveness == .live && a.endedAt == nil && !finished && a.state != .stopped)
        status = a.attention == .needsYou ? "Needs you" : a.state.label
        lastActivityMs = a.lastActivityMs
        now = firstText(a.plainActivity, a.currentActivity) ?? status
        steps = (a.steps ?? []).map { ($0.label, $0.status.label) }
        log = a.recentLog.reversed().map { (String($0.ts.dropFirst(11).prefix(8)), $0.text) }
        usage.add(a.tokens)
    }
}

public enum PetMood: String, Codable {
    case working, idle, sleeping

    public init(working: Int, hasLiveRoot: Bool) {
        self = working > 0 ? .working : hasLiveRoot ? .idle : .sleeping
    }
}

public struct Bot: Identifiable {
    public let id: String
    public var sessions: [Session] = []
    public var working: Int { sessions.filter(\.busy).count }
    public var mood: PetMood { PetMood(working: working, hasLiveRoot: sessions.contains(where: \.live)) }
}

public struct Glance: Codable, Equatable {
    public struct Tile: Codable, Equatable, Identifiable {
        public let id: String
        public let working: Int
        public let mood: PetMood
    }
    public let tiles: [Tile]
    public let helpers: Int
    public let tokens: UInt64
    public let topID, topBot, now: String?
    public let checkedAt: Date
    public var working: Int { tiles.reduce(0) { $0 + $1.working } }
}

public struct Snapshot {
    public let bots: [Bot]
    public let usage: Usage
    public let weekly: [(provider: String, percent: Double)]
    public let glance: Glance
    public var sessions: [Session] { bots.flatMap(\.sessions) }

    public func session(_ id: String) -> Session? {
        for root in sessions {
            if root.id == id { return root }
            if let index = root.helpers.firstIndex(where: { $0.id == id }) {
                var helper = root.helpers[index]
                let depth = helper.depth
                helper.helpers = Array(root.helpers.dropFirst(index + 1).prefix { $0.depth > depth })
                return helper
            }
        }
        return nil
    }

    init(_ summary: Summary, at date: Date) {
        var ids = Set<String>()
        let rows = summary.agents.filter { ids.insert($0.id).inserted }
        var parent = [String: String]()
        for a in rows {
            for child in a.children where child != a.id { parent[child] = a.id }
        }
        for a in rows {
            if let p = a.parentId, ids.contains(p), p != a.id { parent[a.id] = p }
        }
        let children = Dictionary(grouping: rows) { parent[$0.id] }
        var groups = [String: Bot]()
        var visited = Set<String>()
        var totals = Usage()
        var activeHelpers = 0
        for a in rows { totals.add(a.tokens) }
        // A second pass retains disconnected cycles without traversing any ID twice.
        for a in (children[nil] ?? []) + rows where visited.insert(a.id).inserted {
            let project = a.cwd.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init)
            let name = firstText(a.bot, project) ?? "Unassigned"
            var root = Session(a, bot: name, depth: 0)
            var stack = (children[a.id] ?? []).reversed().map { ($0, 1) }
            while let (child, depth) = stack.popLast() {
                guard visited.insert(child.id).inserted else { continue }
                let helper = Session(child, bot: name, depth: depth)
                root.helpers.append(helper)
                if root.live && helper.busy { activeHelpers += 1 }
                for next in (children[child.id] ?? []).reversed() { stack.append((next, depth + 1)) }
            }
            groups[name, default: Bot(id: name)].sessions.append(root)
        }
        let ordered = groups.values.sorted {
            $0.working == $1.working ? $0.id < $1.id : $0.working > $1.working
        }
        bots = ordered
        usage = totals
        let top = ordered.flatMap(\.sessions).filter(\.busy).max {
            ($0.lastActivityMs, $0.id) < ($1.lastActivityMs, $1.id)
        }
        glance = Glance(tiles: ordered.map { .init(id: $0.id, working: $0.working, mood: $0.mood) },
                        helpers: activeHelpers, tokens: totals.total, topID: top?.id, topBot: top?.bot, now: top?.now, checkedAt: date)
        func current(_ reset: Timestamp?) -> Bool {
            guard let reset else { return true }
            return Double(reset.epoch) > date.timeIntervalSince1970
        }
        if summary.rateLimits.isEmpty, let percent = summary.weeklyLimitPercent, current(summary.weeklyResetAt) {
            weekly = [("Codex", percent)]
        } else {
            weekly = summary.rateLimits.compactMap { row in
                guard let window = row.weekly, current(window.resetsAt) else { return nil }
                return (row.provider.label, window.usedPercent)
            }
        }
    }
}

public struct Baseline: Codable {
    struct Row: Codable {
        let bot, name: String
        let busy, done: Bool
    }
    let rows: [String: Row]

    public init(_ snapshot: Snapshot) {
        rows = Dictionary(uniqueKeysWithValues: snapshot.sessions.map {
            ($0.id, Row(bot: $0.bot, name: $0.name, busy: $0.busy, done: $0.done))
        })
    }

    public func completions(after previous: Baseline?) -> [String] {
        guard let previous else { return [] }
        let finished = rows.keys.filter { rows[$0]?.done == true && previous.rows[$0]?.done == false }
        let busy = Set(rows.values.filter(\.busy).map(\.bot))
        let stopped = Set(finished.compactMap { previous.rows[$0]?.busy == true ? rows[$0]?.bot : nil }).subtracting(busy)
        return finished.sorted().map { "Session \(rows[$0]?.name ?? $0) finished" } + stopped.sorted().map { "\($0) finished working" }
    }
}
