/* Generated from crates/codex-live-types/schema.json by `npm run gen:types`. Do not edit. */

/**
 * What the pet should call out for this agent. `none` is quiet.
 *
 * `finished`, `error`, and `needs_you` are the only values that raise an alert. The client acknowledges an alert locally; the server keeps reporting the fact.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Attention".
 */
export type Attention = "none" | "finished" | "error" | "needs_you" | "unknown";
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "GoalSource".
 */
export type GoalSource = "codex_goal" | "claude_task" | "helper_task" | "pull_request";
/**
 * Coarse recency bucket from the spec's live/active rule; independent of [`AgentState`].
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Liveness".
 */
export type Liveness = ("inactive" | "unknown") | "live" | "recent";
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Progress".
 */
export type Progress =
  | {
      current?: string | null;
      done: number;
      kind: "steps";
      total: number;
    }
  | {
      done: number;
      kind: "helpers";
      total: number;
    }
  | {
      kind: "finished";
      summary?: string | null;
    }
  | {
      kind: "stopped";
    }
  | {
      kind: "elapsed";
      started_at_ms: number;
    };
/**
 * Where an agent's session came from. One parser per variant. A missing install is omitted from the feed, not reported as an error.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Provider".
 */
export type Provider = "codex" | "claude" | "gemini" | "grok" | "opencode" | "unknown";
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "LogKind".
 */
export type LogKind =
  | (
      | "session_start"
      | "turn"
      | "tool"
      | "tool_result"
      | "reasoning"
      | "message"
      | "tokens"
      | "complete"
      | "aborted"
      | "error"
      | "read"
      | "edit"
      | "write"
      | "run"
      | "lint"
      | "fix"
      | "retry"
      | "spawn"
      | "open_pr"
      | "search"
      | "deploy"
      | "plan"
      | "finish"
      | "unknown"
    )
  | "start"
  | "ask";
/**
 * Where the session was observed. Local files are `cli`. A cloud API or `codex cloud` task is `cloud`. Absent on the wire means `cli`.
 *
 * Liveness for `cloud` comes from that source. The 120s local window does not apply.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "SessionOrigin".
 */
export type SessionOrigin = "cli" | "cloud" | "unknown";
/**
 * What the agent is doing right now, derived from rollout events plus process liveness.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "AgentState".
 */
export type AgentState = "unknown" | "working" | "thinking" | "idle" | "done" | "stopped" | "error";
/**
 * Where a plan or checklist item sits. Providers that do not record a plan send no steps.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "StepStatus".
 */
export type StepStatus = "done" | "current" | "todo" | "unknown";
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "TokenSource".
 */
export type TokenSource = ("none" | "unknown") | "rollout" | "db_total";

export interface CodexLiveFeed {
  health: Health;
  summary: Summary;
  summary_delta: SummaryDelta;
}
/**
 * Body of `GET /health`.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Health".
 */
export interface Health {
  db_readable: boolean;
  now_ms: number;
  ok: boolean;
  process_scan: boolean;
  sessions_dir: boolean;
  version: string;
  /**
   * Codex setup hints and cloud-source problems. Omitted when empty.
   */
  warnings?: string[];
}
/**
 * Body of `GET /summary` and of each `summary` event on `GET /events`.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Summary".
 */
export interface Summary {
  /**
   * Flat list, newest activity first. Build the tree with `parent_id` / `children`.
   */
  agents: Agent[];
  bots: BotSummary[];
  counts: Counts;
  processes: ProcessInfo[];
  /**
   * One entry per provider account that actually records a limit window. Empty when none do. Counts only — never a price. Cached tokens are not folded into a spend figure.
   */
  rate_limits: RateLimits[];
  schema_version: number;
  sources: SourceStatus[];
  /**
   * ISO-8601 UTC.
   */
  updated_at: string;
  updated_at_ms: number;
  /**
   * Weekly window used percent from the newest token_count event.
   */
  weekly_limit_percent?: number | null;
  weekly_reset_at?: Timestamp | null;
}
/**
 * One normalized agent (top-level session or sub-agent).
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Agent".
 */
export interface Agent {
  agent_path?: string | null;
  /**
   * Human-readable leaf of a spawned agent's path.
   */
  agent_task?: string | null;
  /**
   * Finished, failed, or waiting on a person. `none` otherwise.
   */
  attention?: Attention & string;
  /**
   * Display name derived from the first folder under WORKSPACE.
   */
  bot: string;
  children: string[];
  /**
   * Hex color from the user's folder map, when they set one. Defaults have no color.
   */
  color?: string | null;
  /**
   * One short line describing what the agent is doing. May include a redacted command.
   */
  current_activity: string;
  cwd: string;
  depth: number;
  /**
   * Short branch or worktree name for a top-level session.
   */
  display_label?: string | null;
  /**
   * ISO-8601 UTC of the last activity; null while live.
   */
  ended_at?: string | null;
  git_branch?: string | null;
  /**
   * Explicit objective, helper assignment or pull request title.
   */
  goal?: string | null;
  goal_source?: GoalSource | null;
  id: string;
  /**
   * ISO-8601 UTC of the newest of: last rollout event, rollout mtime, DB updated_at.
   */
  last_activity_at: string;
  last_activity_ms: number;
  liveness: Liveness;
  model?: string | null;
  /**
   * Sub-agent nickname (e.g. "Epicurus"); null for top-level sessions.
   */
  nickname?: string | null;
  /**
   * Latest status in the agent's own words, timestamped at the source.
   */
  note?: Note | null;
  /**
   * Parent agent id; null for top-level sessions.
   */
  parent_id?: string | null;
  pid?: number | null;
  /**
   * One plain-English line from the latest event (`Running tests`, `Editing feed.rs`). Never a prompt, a secret, or the raw command. Falls back to a state word.
   */
  plain_activity?: string;
  /**
   * Pull request URL from a cloud run. Local sessions leave this unset.
   */
  pr_url?: string | null;
  progress?: Progress | null;
  provider: Provider;
  reasoning_effort?: string | null;
  /**
   * Up to 20 redacted entries, newest last.
   */
  recent_log: LogEntry[];
  /**
   * Host of the codex-live server this agent was read from. Set when a client merges more than one server. A single server leaves it unset.
   */
  server?: string | null;
  /**
   * `cli` for a local session, `cloud` for Grok Build cloud or Codex cloud. Omitted on the wire when `cli`, so older snapshots still parse.
   */
  source?: SessionOrigin;
  /**
   * ISO-8601 UTC.
   */
  started_at: string;
  state: AgentState;
  /**
   * `working`, `thinking`, `idle`, `done`, `stopped`, or `error`. Present on sub-agents too.
   */
  status: string;
  /**
   * Plan or checklist items, newest plan wins. Empty when this provider recorded none.
   */
  steps?: Step[];
  /**
   * Single-line task label from activity kinds only. Absent on older feeds.
   */
  task_summary?: string | null;
  tokens: Tokens;
  /**
   * Path below the bot folder, e.g. "wt-live-tree".
   */
  worktree?: string | null;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Note".
 */
export interface Note {
  at_ms: number;
  text: string;
}
/**
 * One redacted, truncated line of agent activity. Never contains prompt or instruction text.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "LogEntry".
 */
export interface LogEntry {
  kind: LogKind;
  /**
   * Secrets redacted. Most lines are about 80 characters. A cloud activity row can be longer so a few commit subjects fit.
   */
  text: string;
  /**
   * ISO-8601 UTC event timestamp from the rollout.
   */
  ts: string;
}
/**
 * One checklist line. `label` is a short redacted step, never a prompt.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Step".
 */
export interface Step {
  label: string;
  status: StepStatus;
}
/**
 * Cumulative token counts for one session. Counts only, never prices.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Tokens".
 */
export interface Tokens {
  /**
   * Input tokens served from the prompt cache (not billed as fresh input).
   */
  cached_input: number;
  context_window?: number | null;
  /**
   * Input tokens of the most recent model call (context fill).
   */
  last_turn_input?: number | null;
  /**
   * This run's new tokens: uncached input plus output. Cached input is not included. Zero when `source` is not `rollout`, because a database total does not split cache.
   */
  new_tokens: number;
  /**
   * Output tokens, including reasoning.
   */
  output: number;
  /**
   * Reasoning tokens; a subset of `output`.
   */
  reasoning: number;
  source: TokenSource;
  /**
   * `total_tokens` as reported by Codex (or DB `tokens_used` fallback).
   */
  total: number;
  /**
   * Input tokens not served from cache (`input_tokens - cached_input_tokens`).
   */
  uncached_input: number;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "BotSummary".
 */
export interface BotSummary {
  agents: number;
  bot: string;
  live: number;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Counts".
 */
export interface Counts {
  /**
   * Agents included in this summary (within the window, or live).
   */
  agents: number;
  by_state: StateCounts;
  live: number;
  recent: number;
  /**
   * All threads known to the sources, regardless of window.
   */
  threads_total: number;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "StateCounts".
 */
export interface StateCounts {
  done: number;
  error: number;
  idle: number;
  stopped?: number;
  thinking: number;
  working: number;
}
/**
 * A running agent process. Only pid, cwd and elapsed time; never the command line.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "ProcessInfo".
 */
export interface ProcessInfo {
  cwd?: string | null;
  elapsed_secs?: number | null;
  pid: number;
  provider: Provider;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "RateLimits".
 */
export interface RateLimits {
  credits?: Credits | null;
  /**
   * Window with `window_minutes == 300`.
   */
  five_hour?: RateWindow | null;
  /**
   * Timestamp of the token_count event these limits were read from.
   */
  observed_at: string;
  plan_type?: string | null;
  provider: Provider;
  /**
   * Window with `window_minutes == 10080`, regardless of primary/secondary label.
   */
  weekly?: RateWindow | null;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Credits".
 */
export interface Credits {
  balance?: string | null;
  has_credits?: boolean | null;
  unlimited?: boolean | null;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "RateWindow".
 */
export interface RateWindow {
  resets_at?: Timestamp | null;
  used_percent: number;
  window_minutes: number;
}
/**
 * A point in time as both epoch seconds and ISO-8601 UTC.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "Timestamp".
 */
export interface Timestamp {
  epoch: number;
  iso: string;
}
/**
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "SourceStatus".
 */
export interface SourceStatus {
  error?: string | null;
  ok: boolean;
  /**
   * False off Linux or when /proc is unreadable; liveness then falls back to recent activity.
   */
  process_scan: boolean;
  provider: Provider;
  /**
   * `cloud` when this row is the cloud API or CLI, not the local session files. Omitted on the wire for local sources.
   */
  source?: SessionOrigin;
}
/**
 * Body of a `delta` event on `GET /events?delta=true`, sent after an initial full `summary`.
 *
 * Apply it by replacing every global field, upserting `upserted` agents by `id`, dropping `removed` ids, then re-sorting agents by `last_activity_ms` desc, `id` asc.
 *
 * This interface was referenced by `CodexLiveFeed`'s JSON-Schema
 * via the `definition` "SummaryDelta".
 */
export interface SummaryDelta {
  bots: BotSummary[];
  counts: Counts;
  processes: ProcessInfo[];
  /**
   * Replaces the previous list. Same shape as [`Summary::rate_limits`].
   */
  rate_limits: RateLimits[];
  /**
   * Ids of agents no longer present.
   */
  removed: string[];
  schema_version: number;
  sources: SourceStatus[];
  updated_at: string;
  updated_at_ms: number;
  /**
   * Agents that are new or changed since the previous event (full objects).
   */
  upserted: Agent[];
  weekly_limit_percent?: number | null;
  weekly_reset_at?: Timestamp | null;
}
