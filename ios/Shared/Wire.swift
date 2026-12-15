// Schema 6. Keep unknown wire values intact for forward compatibility.
import Foundation

struct Agent: Decodable {
    var agentPath: String?
    var agentTask: String?
    var attention: Attention?
    var bot: String?
    var children: [String]
    var color: String?
    var currentActivity: String
    var cwd: String
    var depth: Int
    var displayLabel: String?
    var endedAt: String?
    var gitBranch: String?
    var goal: String?
    var goalSource: GoalSource?
    var id: String
    var lastActivityAt: String
    var lastActivityMs: Int
    var liveness: Liveness
    var model: String?
    var nickname: String?
    var note: Note?
    var parentId: String?
    var pid: Int?
    var plainActivity: String?
    var prUrl: String?
    var progress: Progress?
    var provider: Provider
    var reasoningEffort: String?
    var recentLog: [LogEntry]
    var server: String?
    var source: SessionOrigin?
    var startedAt: String
    var state: AgentState
    var status: String
    var steps: [Step]?
    var taskSummary: String?
    var tokens: Tokens
    var worktree: String?

    enum CodingKeys: String, CodingKey {
        case agentPath = "agent_path"
        case agentTask = "agent_task"
        case attention
        case bot
        case children
        case color
        case currentActivity = "current_activity"
        case cwd
        case depth
        case displayLabel = "display_label"
        case endedAt = "ended_at"
        case gitBranch = "git_branch"
        case goal
        case goalSource = "goal_source"
        case id
        case lastActivityAt = "last_activity_at"
        case lastActivityMs = "last_activity_ms"
        case liveness
        case model
        case nickname
        case note
        case parentId = "parent_id"
        case pid
        case plainActivity = "plain_activity"
        case prUrl = "pr_url"
        case progress
        case provider
        case reasoningEffort = "reasoning_effort"
        case recentLog = "recent_log"
        case server
        case source
        case startedAt = "started_at"
        case state
        case status
        case steps
        case taskSummary = "task_summary"
        case tokens
        case worktree
    }
}

enum AgentState: Decodable, Equatable {
    case working, thinking, idle, done, stopped, error
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "working": self = .working
        case "thinking": self = .thinking
        case "idle": self = .idle
        case "done": self = .done
        case "stopped": self = .stopped
        case "error": self = .error
        default: self = .unknown(value)
        }
    }

    var label: String {
        switch self {
        case .working: return "Working"
        case .thinking: return "Thinking"
        case .idle: return "Idle"
        case .done: return "Done"
        case .stopped: return "Stopped"
        case .error: return "Error"
        case .unknown: return "Unknown"
        }
    }
}

enum Attention: Decodable, Equatable {
    case none, finished, error, needsYou
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "none": self = .none
        case "finished": self = .finished
        case "error": self = .error
        case "needs_you": self = .needsYou
        default: self = .unknown(value)
        }
    }
}

struct BotSummary: Decodable {
    var agents: Int
    var bot: String
    var live: Int

    enum CodingKeys: String, CodingKey {
        case agents
        case bot
        case live
    }
}

struct Counts: Decodable {
    var agents: Int
    var byState: StateCounts
    var live: Int
    var recent: Int
    var threadsTotal: Int

    enum CodingKeys: String, CodingKey {
        case agents
        case byState = "by_state"
        case live
        case recent
        case threadsTotal = "threads_total"
    }
}

struct Credits: Decodable {
    var balance: String?
    var hasCredits: Bool?
    var unlimited: Bool?

    enum CodingKeys: String, CodingKey {
        case balance
        case hasCredits = "has_credits"
        case unlimited
    }
}

enum GoalSource: Decodable, Equatable {
    case codexGoal, claudeTask, helperTask, pullRequest
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "codex_goal": self = .codexGoal
        case "claude_task": self = .claudeTask
        case "helper_task": self = .helperTask
        case "pull_request": self = .pullRequest
        default: self = .unknown(value)
        }
    }
}

struct Health: Decodable {
    var dbReadable: Bool
    var nowMs: Int
    var ok: Bool
    var processScan: Bool
    var sessionsDir: Bool
    var version: String
    var warnings: [String]?

    enum CodingKeys: String, CodingKey {
        case dbReadable = "db_readable"
        case nowMs = "now_ms"
        case ok
        case processScan = "process_scan"
        case sessionsDir = "sessions_dir"
        case version
        case warnings
    }
}

enum Liveness: Decodable, Equatable {
    case inactive, live, recent
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "inactive": self = .inactive
        case "live": self = .live
        case "recent": self = .recent
        default: self = .unknown(value)
        }
    }
}

struct LogEntry: Decodable {
    var kind: LogKind
    var text: String
    var ts: String

    enum CodingKeys: String, CodingKey {
        case kind
        case text
        case ts
    }
}

enum LogKind: Decodable, Equatable {
    case sessionStart, turn, tool, toolResult, reasoning, message, tokens, complete, aborted, error, read, edit, write, run, lint, fix, retry, spawn, openPr, search, deploy, plan, finish, start, ask
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "session_start": self = .sessionStart
        case "turn": self = .turn
        case "tool": self = .tool
        case "tool_result": self = .toolResult
        case "reasoning": self = .reasoning
        case "message": self = .message
        case "tokens": self = .tokens
        case "complete": self = .complete
        case "aborted": self = .aborted
        case "error": self = .error
        case "read": self = .read
        case "edit": self = .edit
        case "write": self = .write
        case "run": self = .run
        case "lint": self = .lint
        case "fix": self = .fix
        case "retry": self = .retry
        case "spawn": self = .spawn
        case "open_pr": self = .openPr
        case "search": self = .search
        case "deploy": self = .deploy
        case "plan": self = .plan
        case "finish": self = .finish
        case "start": self = .start
        case "ask": self = .ask
        default: self = .unknown(value)
        }
    }
}

struct Note: Decodable {
    var atMs: Int
    var text: String

    enum CodingKeys: String, CodingKey {
        case atMs = "at_ms"
        case text
    }
}

struct AgentProcess: Decodable {
    var cwd: String?
    var elapsedSecs: UInt64?
    var pid: Int
    var provider: Provider

    enum CodingKeys: String, CodingKey {
        case cwd
        case elapsedSecs = "elapsed_secs"
        case pid
        case provider
    }
}

struct Progress: Decodable {
    let kind: ProgressKind
    let done, total, startedAtMs: Int?
    let current, summary: String?

    enum CodingKeys: String, CodingKey {
        case kind, done, total, current, summary
        case startedAtMs = "started_at_ms"
    }
}

enum Provider: Decodable, Equatable {
    case codex, claude, gemini, grok, opencode
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "codex": self = .codex
        case "claude": self = .claude
        case "gemini": self = .gemini
        case "grok": self = .grok
        case "opencode": self = .opencode
        default: self = .unknown(value)
        }
    }

    var label: String {
        switch self {
        case .codex: return "Codex"
        case .claude: return "Claude"
        case .gemini: return "Gemini"
        case .grok: return "Grok"
        case .opencode: return "Opencode"
        case .unknown: return "Unknown"
        }
    }
}

struct RateLimits: Decodable {
    var credits: Credits?
    var fiveHour: RateWindow?
    var observedAt: String
    var planType: String?
    var provider: Provider
    var weekly: RateWindow?

    enum CodingKeys: String, CodingKey {
        case credits
        case fiveHour = "five_hour"
        case observedAt = "observed_at"
        case planType = "plan_type"
        case provider
        case weekly
    }
}

struct RateWindow: Decodable {
    var resetsAt: Timestamp?
    var usedPercent: Double
    var windowMinutes: UInt64

    enum CodingKeys: String, CodingKey {
        case resetsAt = "resets_at"
        case usedPercent = "used_percent"
        case windowMinutes = "window_minutes"
    }
}

enum SessionOrigin: Decodable, Equatable {
    case cli, cloud
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "cli": self = .cli
        case "cloud": self = .cloud
        default: self = .unknown(value)
        }
    }
}

struct SourceStatus: Decodable {
    var error: String?
    var ok: Bool
    var processScan: Bool
    var provider: Provider
    var source: SessionOrigin?

    enum CodingKeys: String, CodingKey {
        case error
        case ok
        case processScan = "process_scan"
        case provider
        case source
    }
}

struct StateCounts: Decodable {
    var done: Int
    var error: Int
    var idle: Int
    var stopped: Int?
    var thinking: Int
    var working: Int

    enum CodingKeys: String, CodingKey {
        case done
        case error
        case idle
        case stopped
        case thinking
        case working
    }
}

struct Step: Decodable {
    var label: String
    var status: StepStatus

    enum CodingKeys: String, CodingKey {
        case label
        case status
    }
}

enum StepStatus: Decodable, Equatable {
    case done, current, todo
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "done": self = .done
        case "current": self = .current
        case "todo": self = .todo
        default: self = .unknown(value)
        }
    }

    var label: String {
        switch self {
        case .done: return "Done"
        case .current: return "Current"
        case .todo: return "Todo"
        case .unknown: return "Unknown"
        }
    }
}

struct Summary: Decodable {
    var agents: [Agent]
    var bots: [BotSummary]
    var counts: Counts
    var processes: [AgentProcess]
    var rateLimits: [RateLimits]
    var schemaVersion: Int
    var sources: [SourceStatus]
    var updatedAt: String
    var updatedAtMs: Int
    var weeklyLimitPercent: Double?
    var weeklyResetAt: Timestamp?

    enum CodingKeys: String, CodingKey {
        case agents
        case bots
        case counts
        case processes
        case rateLimits = "rate_limits"
        case schemaVersion = "schema_version"
        case sources
        case updatedAt = "updated_at"
        case updatedAtMs = "updated_at_ms"
        case weeklyLimitPercent = "weekly_limit_percent"
        case weeklyResetAt = "weekly_reset_at"
    }
}

struct SummaryDelta: Decodable {
    var bots: [BotSummary]
    var counts: Counts
    var processes: [AgentProcess]
    var rateLimits: [RateLimits]
    var removed: [String]
    var schemaVersion: Int
    var sources: [SourceStatus]
    var updatedAt: String
    var updatedAtMs: Int
    var upserted: [Agent]
    var weeklyLimitPercent: Double?
    var weeklyResetAt: Timestamp?

    enum CodingKeys: String, CodingKey {
        case bots
        case counts
        case processes
        case rateLimits = "rate_limits"
        case removed
        case schemaVersion = "schema_version"
        case sources
        case updatedAt = "updated_at"
        case updatedAtMs = "updated_at_ms"
        case upserted
        case weeklyLimitPercent = "weekly_limit_percent"
        case weeklyResetAt = "weekly_reset_at"
    }
}

struct Timestamp: Decodable {
    var epoch: Int
    var iso: String

    enum CodingKeys: String, CodingKey {
        case epoch
        case iso
    }
}

enum TokenSource: Decodable, Equatable {
    case none, rollout, dbTotal
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "none": self = .none
        case "rollout": self = .rollout
        case "db_total": self = .dbTotal
        default: self = .unknown(value)
        }
    }
}

struct Tokens: Decodable {
    var cachedInput: UInt64
    var contextWindow: UInt64?
    var lastTurnInput: UInt64?
    var newTokens: UInt64
    var output: UInt64
    var reasoning: UInt64
    var source: TokenSource
    var total: UInt64
    var uncachedInput: UInt64

    enum CodingKeys: String, CodingKey {
        case cachedInput = "cached_input"
        case contextWindow = "context_window"
        case lastTurnInput = "last_turn_input"
        case newTokens = "new_tokens"
        case output
        case reasoning
        case source
        case total
        case uncachedInput = "uncached_input"
    }
}

enum ProgressKind: Decodable, Equatable {
    case steps, helpers, finished, stopped, elapsed
    case unknown(String)

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer().decode(String.self)
        switch value {
        case "steps": self = .steps
        case "helpers": self = .helpers
        case "finished": self = .finished
        case "stopped": self = .stopped
        case "elapsed": self = .elapsed
        default: self = .unknown(value)
        }
    }
}
