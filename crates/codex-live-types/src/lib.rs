//! Wire types for the codex-live feed (`GET /summary`, `GET /events`, `GET /health`).
//!
//! These are plain serde structs so any UI (Tauri, egui, Iced, Swift via `schema.json`) can
//! consume the feed without depending on the server. Token fields are counts only: the server
//! never computes prices, and cached input is reported separately because it is not billed spend.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const SCHEMA_VERSION: u32 = 6;

/// Where an agent's session came from. One parser per variant. A missing install is omitted
/// from the feed, not reported as an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Provider {
    Codex,
    Claude,
    Gemini,
    Grok,
    #[serde(rename = "opencode")]
    OpenCode,
    #[serde(other)]
    Unknown,
}

/// Where the session was observed. Local files are `cli`. A cloud API or
/// `codex cloud` task is `cloud`. Absent on the wire means `cli`.
///
/// Liveness for `cloud` comes from that source. The 120s local window does not apply.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionOrigin {
    #[default]
    Cli,
    Cloud,
    #[serde(other)]
    Unknown,
}

impl SessionOrigin {
    pub fn is_cli(origin: &Self) -> bool {
        *origin == Self::Cli
    }
}

/// What the pet should call out for this agent. `none` is quiet.
///
/// `finished`, `error`, and `needs_you` are the only values that raise an alert.
/// The client acknowledges an alert locally; the server keeps reporting the fact.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Attention {
    #[default]
    None,
    Finished,
    Error,
    NeedsYou,
    #[serde(other)]
    Unknown,
}

/// Where a plan or checklist item sits. Providers that do not record a plan send no steps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum StepStatus {
    Done,
    Current,
    Todo,
    #[serde(other)]
    Unknown,
}

/// One checklist line. `label` is a short redacted step, never a prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Step {
    pub label: String,
    pub status: StepStatus,
}

/// What the agent is doing right now, derived from rollout events plus process liveness.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentState {
    /// Live, and the last event is a tool call / command still in progress.
    Working,
    /// Live, and the model is reasoning or the turn is waiting on the model.
    Thinking,
    /// Live, but no events for longer than the idle threshold (default 120 s).
    Idle,
    /// Process gone (or session ended normally).
    Done,
    /// The session ended with an aborted turn.
    Stopped,
    /// The last event was an error.
    Error,
    #[serde(other)]
    Unknown,
}

impl AgentState {
    /// The status word a row shows, including a sub-agent's own row.
    pub fn as_status(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Thinking => "thinking",
            Self::Idle => "idle",
            Self::Done => "done",
            Self::Stopped => "stopped",
            Self::Error => "error",
            Self::Unknown => "idle",
        }
    }
}

/// Coarse recency bucket from the spec's live/active rule; independent of [`AgentState`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum Liveness {
    /// Rollout open in a running process (or sub-agent of a live parent with a fresh rollout).
    Live,
    /// Not live, but touched within the recent threshold (default 10 min).
    Recent,
    Inactive,
    #[serde(other)]
    Unknown,
}

/// A point in time as both epoch seconds and ISO-8601 UTC.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Timestamp {
    pub epoch: i64,
    pub iso: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum LogKind {
    SessionStart,
    Turn,
    Tool,
    ToolResult,
    Reasoning,
    Message,
    Tokens,
    Complete,
    Aborted,
    Error,
    /// The run began. The client prints "Starting up…".
    Start,
    Read,
    Edit,
    Write,
    Run,
    Lint,
    Fix,
    Retry,
    Spawn,
    OpenPr,
    Search,
    Deploy,
    Plan,
    Finish,
    /// Waiting on a person. The client prints "Needs you: {text}".
    Ask,
    #[serde(other)]
    Unknown,
}

/// One redacted, truncated line of agent activity. Never contains prompt or instruction text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct LogEntry {
    /// ISO-8601 UTC event timestamp from the rollout.
    pub ts: String,
    pub kind: LogKind,
    /// Secrets redacted. Most lines are about 80 characters. A cloud activity row can be longer so a few commit subjects fit.
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TokenSource {
    /// Breakdown from the newest rollout `token_count` event, or from a cloud
    /// usage payload mapped onto the same split (cached, output, total).
    /// `uncached_input` stays 0 when the API has not separated fresh input from cache.
    Rollout,
    /// Only the DB `tokens_used` total was available; breakdown fields are 0.
    DbTotal,
    None,
    #[serde(other)]
    Unknown,
}

/// Cumulative token counts for one session. Counts only, never prices.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Tokens {
    /// Input tokens served from the prompt cache (not billed as fresh input).
    pub cached_input: u64,
    /// Input tokens not served from cache (`input_tokens - cached_input_tokens`).
    pub uncached_input: u64,
    /// Output tokens, including reasoning.
    pub output: u64,
    /// Reasoning tokens; a subset of `output`.
    pub reasoning: u64,
    /// `total_tokens` as reported by Codex (or DB `tokens_used` fallback).
    pub total: u64,
    pub context_window: Option<u64>,
    /// Input tokens of the most recent model call (context fill).
    pub last_turn_input: Option<u64>,
    pub source: TokenSource,
    /// This run's new tokens: uncached input plus output. Cached input is not included.
    /// Zero when `source` is not `rollout`, because a database total does not split cache.
    pub new_tokens: u64,
}

impl Tokens {
    /// Fill `new_tokens` from the split. A non-rollout source stays at zero.
    pub fn finish(mut self) -> Self {
        self.new_tokens = if self.source == TokenSource::Rollout {
            self.uncached_input.saturating_add(self.output)
        } else {
            0
        };
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Note {
    pub text: String,
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Progress {
    Steps {
        done: usize,
        total: std::num::NonZeroUsize,
        current: Option<String>,
    },
    Helpers {
        done: usize,
        total: std::num::NonZeroUsize,
    },
    Finished {
        summary: Option<String>,
    },
    Stopped,
    Elapsed {
        started_at_ms: i64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GoalSource {
    CodexGoal,
    ClaudeTask,
    HelperTask,
    PullRequest,
}

/// One normalized agent (top-level session or sub-agent).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Agent {
    pub id: String,
    /// Parent agent id; null for top-level sessions.
    pub parent_id: Option<String>,
    /// Single-line task label from activity kinds only. Absent on older feeds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_summary: Option<String>,
    pub provider: Provider,
    /// `cli` for a local session, `cloud` for Grok Build cloud or Codex cloud.
    /// Omitted on the wire when `cli`, so older snapshots still parse.
    #[serde(default, skip_serializing_if = "SessionOrigin::is_cli")]
    pub source: SessionOrigin,
    /// Hex color from the user's folder map, when they set one. Defaults have no color.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Host of the codex-live server this agent was read from. Set when a client merges
    /// more than one server. A single server leaves it unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    /// Local grouping identity, discarded before publishing the summary.
    #[serde(skip)]
    pub origin_key: Option<String>,
    /// Display name derived from the first folder under WORKSPACE.
    pub bot: String,
    /// Sub-agent nickname (e.g. "Epicurus"); null for top-level sessions.
    pub nickname: Option<String>,
    pub state: AgentState,
    /// `working`, `thinking`, `idle`, `done`, `stopped`, or `error`. Present on sub-agents too.
    pub status: String,
    /// One short line describing what the agent is doing. May include a redacted command.
    pub current_activity: String,
    /// One plain-English line from the latest event (`Running tests`, `Editing feed.rs`).
    /// Never a prompt, a secret, or the raw command. Falls back to a state word.
    #[serde(default)]
    pub plain_activity: String,
    /// Plan or checklist items, newest plan wins. Empty when this provider recorded none.
    #[serde(default)]
    pub steps: Vec<Step>,
    /// Finished, failed, or waiting on a person. `none` otherwise.
    #[serde(default)]
    pub attention: Attention,
    /// Up to 20 redacted entries, newest last.
    pub recent_log: Vec<LogEntry>,
    pub tokens: Tokens,
    pub model: Option<String>,
    /// ISO-8601 UTC.
    pub started_at: String,
    /// ISO-8601 UTC of the last activity; null while live.
    pub ended_at: Option<String>,

    pub liveness: Liveness,
    pub pid: Option<u32>,
    pub cwd: String,
    /// Path below the bot folder, e.g. "wt-live-tree".
    pub worktree: Option<String>,
    pub reasoning_effort: Option<String>,
    pub git_branch: Option<String>,
    /// Short branch or worktree name for a top-level session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_label: Option<String>,
    /// Human-readable leaf of a spawned agent's path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_task: Option<String>,
    /// Pull request URL from a cloud run. Local sessions leave this unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr_url: Option<String>,
    /// Latest status in the agent's own words, timestamped at the source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<Note>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<Progress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_source: Option<GoalSource>,
    /// Explicit objective, helper assignment or pull request title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    pub agent_path: Option<String>,
    pub depth: u32,
    pub children: Vec<String>,
    /// ISO-8601 UTC of the newest of: last rollout event, rollout mtime, DB updated_at.
    pub last_activity_at: String,
    pub last_activity_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RateWindow {
    pub used_percent: f64,
    pub window_minutes: u64,
    pub resets_at: Option<Timestamp>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Credits {
    pub has_credits: Option<bool>,
    pub unlimited: Option<bool>,
    pub balance: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RateLimits {
    pub provider: Provider,
    pub plan_type: Option<String>,
    /// Timestamp of the token_count event these limits were read from.
    pub observed_at: String,
    /// Window with `window_minutes == 10080`, regardless of primary/secondary label.
    pub weekly: Option<RateWindow>,
    /// Window with `window_minutes == 300`.
    pub five_hour: Option<RateWindow>,
    pub credits: Option<Credits>,
}

impl Timestamp {
    fn has_elapsed(&self, now_ms: i64) -> bool {
        self.epoch <= now_ms.div_euclid(1000)
    }
}

impl RateLimits {
    /// Keep the observation even when both windows have elapsed.
    pub fn current_at(mut self, now_ms: i64) -> Self {
        for window in [&mut self.weekly, &mut self.five_hour] {
            if window
                .as_ref()
                .and_then(|w| w.resets_at.as_ref())
                .is_some_and(|reset| reset.has_elapsed(now_ms))
            {
                *window = None;
            }
        }
        self
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct StateCounts {
    pub working: u32,
    pub thinking: u32,
    pub idle: u32,
    pub done: u32,
    #[serde(default)]
    pub stopped: u32,
    pub error: u32,
}

impl StateCounts {
    pub fn record(&mut self, state: AgentState) {
        match state {
            AgentState::Working => self.working += 1,
            AgentState::Thinking => self.thinking += 1,
            AgentState::Idle | AgentState::Unknown => self.idle += 1,
            AgentState::Done => self.done += 1,
            AgentState::Stopped => self.stopped += 1,
            AgentState::Error => self.error += 1,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Counts {
    /// Agents included in this summary (within the window, or live).
    pub agents: u32,
    /// All threads known to the sources, regardless of window.
    pub threads_total: u32,
    pub live: u32,
    pub recent: u32,
    pub by_state: StateCounts,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BotSummary {
    pub bot: String,
    pub agents: u32,
    pub live: u32,
}

/// A running agent process. Only pid, cwd and elapsed time; never the command line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ProcessInfo {
    pub provider: Provider,
    pub pid: u32,
    pub cwd: Option<String>,
    pub elapsed_secs: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SourceStatus {
    pub provider: Provider,
    /// `cloud` when this row is the cloud API or CLI, not the local session files.
    /// Omitted on the wire for local sources.
    #[serde(default, skip_serializing_if = "SessionOrigin::is_cli")]
    pub source: SessionOrigin,
    pub ok: bool,
    /// False off Linux or when /proc is unreadable; liveness then falls back to recent activity.
    pub process_scan: bool,
    pub error: Option<String>,
}

/// Body of `GET /summary` and of each `summary` event on `GET /events`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Summary {
    pub schema_version: u32,
    /// ISO-8601 UTC.
    pub updated_at: String,
    pub updated_at_ms: i64,
    /// Weekly window used percent from the newest token_count event.
    pub weekly_limit_percent: Option<f64>,
    pub weekly_reset_at: Option<Timestamp>,
    /// One entry per provider account that actually records a limit window. Empty when none do.
    /// Counts only — never a price. Cached tokens are not folded into a spend figure.
    pub rate_limits: Vec<RateLimits>,
    pub counts: Counts,
    pub bots: Vec<BotSummary>,
    pub processes: Vec<ProcessInfo>,
    /// Flat list, newest activity first. Build the tree with `parent_id` / `children`.
    pub agents: Vec<Agent>,
    pub sources: Vec<SourceStatus>,
}

/// Body of a `delta` event on `GET /events?delta=true`, sent after an initial full `summary`.
///
/// Apply it by replacing every global field, upserting `upserted` agents by `id`, dropping
/// `removed` ids, then re-sorting agents by `last_activity_ms` desc, `id` asc.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SummaryDelta {
    pub schema_version: u32,
    pub updated_at: String,
    pub updated_at_ms: i64,
    pub weekly_limit_percent: Option<f64>,
    pub weekly_reset_at: Option<Timestamp>,
    /// Replaces the previous list. Same shape as [`Summary::rate_limits`].
    pub rate_limits: Vec<RateLimits>,
    pub counts: Counts,
    pub bots: Vec<BotSummary>,
    pub processes: Vec<ProcessInfo>,
    pub sources: Vec<SourceStatus>,
    /// Agents that are new or changed since the previous event (full objects).
    pub upserted: Vec<Agent>,
    /// Ids of agents no longer present.
    pub removed: Vec<String>,
}

/// Body of `GET /health`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Health {
    pub ok: bool,
    pub db_readable: bool,
    pub sessions_dir: bool,
    pub process_scan: bool,
    pub now_ms: i64,
    pub version: String,
    /// Codex setup hints and cloud-source problems. Omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

pub mod active;
pub mod merge;

/// JSON Schema for every wire type, as committed in `schema.json`.
pub fn schema_json() -> String {
    #[derive(JsonSchema)]
    #[allow(dead_code)]
    struct CodexLiveFeed {
        summary: Summary,
        summary_delta: SummaryDelta,
        health: Health,
    }
    let schema = schemars::schema_for!(CodexLiveFeed);
    let mut out = serde_json::to_string_pretty(&schema).expect("schema serializes");
    out.push('\n');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCHEMA_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/schema.json");

    #[test]
    fn committed_schema_is_current() {
        let generated = schema_json();
        if std::env::var_os("UPDATE_SCHEMA").is_some() {
            std::fs::write(SCHEMA_PATH, &generated).unwrap();
            return;
        }
        let committed = std::fs::read_to_string(SCHEMA_PATH).unwrap_or_default();
        assert_eq!(
            committed, generated,
            "schema.json is stale; run `UPDATE_SCHEMA=1 cargo test -p codex-live-types`"
        );
    }

    #[test]
    fn enums_serialize_snake_case() {
        assert_eq!(
            serde_json::to_string(&Provider::Codex).unwrap(),
            "\"codex\""
        );
        assert_eq!(
            serde_json::to_string(&Provider::Claude).unwrap(),
            "\"claude\""
        );
        assert_eq!(
            serde_json::to_string(&Provider::Gemini).unwrap(),
            "\"gemini\""
        );
        assert_eq!(serde_json::to_string(&Provider::Grok).unwrap(), "\"grok\"");
        assert_eq!(
            serde_json::to_string(&Provider::OpenCode).unwrap(),
            "\"opencode\""
        );
        assert_eq!(
            serde_json::to_string(&AgentState::Thinking).unwrap(),
            "\"thinking\""
        );
        assert_eq!(
            serde_json::to_string(&LogKind::ToolResult).unwrap(),
            "\"tool_result\""
        );
        assert_eq!(
            serde_json::to_string(&Attention::NeedsYou).unwrap(),
            "\"needs_you\""
        );
        assert_eq!(
            serde_json::to_string(&StepStatus::Current).unwrap(),
            "\"current\""
        );
    }

    #[test]
    fn summary_tolerates_unknown_wire_enums() {
        let json = r#"{
          "schema_version": 5,
          "updated_at": "2026-12-05T18:00:00.000Z",
          "updated_at_ms": 1,
          "counts": {
            "agents": 1,
            "threads_total": 0,
            "live": 0,
            "recent": 0,
            "by_state": { "working": 0, "thinking": 0, "idle": 1, "done": 0, "error": 0 }
          },
          "bots": [],
          "processes": [],
          "sources": [],
          "rate_limits": [],
          "agents": [{
            "id": "grok:bc-x",
            "provider": "future_provider",
            "source": "future_source",
            "bot": "Grok Build",
            "state": "future_state",
            "status": "idle",
            "current_activity": "idle",
            "plain_activity": "idle",
            "steps": [],
            "attention": "future_attention",
            "recent_log": [{
              "ts": "2026-12-05T18:00:00.000Z",
              "kind": "future_log_kind",
              "text": "safe"
            }],
            "tokens": {
              "cached_input": 0,
              "uncached_input": 0,
              "output": 0,
              "reasoning": 0,
              "total": 0,
              "source": "future_token_source",
              "new_tokens": 0
            },
            "started_at": "2026-12-05T18:00:00.000Z",
            "liveness": "future_liveness",
            "cwd": "",
            "depth": 0,
            "children": [],
            "last_activity_at": "2026-12-05T18:00:00.000Z",
            "last_activity_ms": 1
          }]
        }"#;
        let summary: Summary = serde_json::from_str(json).unwrap();
        assert_eq!(summary.counts.by_state.stopped, 0);
        let agent = &summary.agents[0];
        assert!(agent.note.is_none() && agent.progress.is_none() && agent.goal_source.is_none());
        assert_eq!(agent.provider, Provider::Unknown);
        assert_eq!(agent.source, SessionOrigin::Unknown);
        assert_eq!(agent.state, AgentState::Unknown);
        assert_eq!(agent.attention, Attention::Unknown);
        assert_eq!(agent.liveness, Liveness::Unknown);
        assert_eq!(agent.tokens.source, TokenSource::Unknown);
        assert_eq!(agent.recent_log[0].kind, LogKind::Unknown);
    }
}
