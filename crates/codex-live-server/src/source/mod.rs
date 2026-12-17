//! Session sources.
//!
//! Each provider is one module. Its parser is the edge: it reads that tool's on-disk sessions
//! and emits a [`SourceSnapshot`] of shared [`Agent`]s. It does not see other providers, the
//! HTTP layer, or the popup. `summary::build_summary` merges those snapshots into one feed.
//! The popup merges feeds from more than one server and is the only place a server tag is set.
//!
//! | Module | Provider | On disk (missing directory = absent, not an error) |
//! |---|---|---|
//! | `codex` | Codex (desktop app or CLI) | `$CODEX_HOME/state_5.sqlite` + `sessions/**/*.jsonl` |
//! | `claude` | Claude Code (CLI or Claude desktop app’s Code tab) | `$CLAUDE_DIR/projects/**/*.jsonl` (`~/.claude`) |
//! | `gemini` | Gemini CLI | `$GEMINI_DIR/tmp/**/chats/session-*.jsonl` (`~/.gemini`) |
//! | `grok` | Grok Build | `$GROK_HOME/sessions/<cwd>/<id>/{summary,usage,updates}.json` (`~/.grok`) |
//! | `opencode` | OpenCode | `$OPENCODE_DB_PATH`, otherwise `~/.local/share/opencode/opencode.db` |
//! | `grok_cloud` | Grok Build cloud | `GET https://api.cursor.com/v1/agents` when `GROK_DASHBOARD_API_KEY` is set |
//! | `codex_cloud` | Codex cloud | `codex cloud list --json` |
//!
//! Cloud adapters sit at this edge. They emit the same [`Agent`] with `source = cloud`.
//! The popup only renders the merged snapshot. These adapters are GET-only: they never
//! start, steer, follow up, cancel, or apply a cloud agent.
//!
//! Credential files (`auth.json`, `.credentials.json`, oauth tokens, settings that hold keys)
//! are never opened. Rate-limit rows are emitted only when the tool records a window. Codex
//! does, in rollout `token_count` events. Claude Code, Gemini CLI, and Grok Build do not record
//! a usage-limit window in the session files above, so they contribute token counts only.

pub mod claude;
mod cloud_activity;
pub mod cloud_http;
mod cloud_poll;
pub mod codex;
pub mod codex_cloud;
mod finish;
pub mod gemini;
pub mod grok;
pub mod grok_cloud;
pub mod opencode;
pub(crate) mod read;

use codex_live_types::{Agent, ProcessInfo, Provider, RateLimits, SessionOrigin, SourceStatus};

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SnapshotRequest {
    pub now_ms: i64,
    /// Include agents active within this window (live agents are always included).
    pub window_ms: i64,
    /// Not-live agents active within this are `recent`.
    pub recent_ms: i64,
    /// Live agents quiet for longer than this are `idle`.
    pub idle_after_secs: i64,
    /// A sub-agent of a live parent counts as live if its rollout changed within this.
    pub subagent_live_ms: i64,
}

#[derive(Debug, Clone)]
pub struct SourceSnapshot {
    /// False when the provider's directory is not on disk. The merge drops these.
    pub present: bool,
    pub agents: Vec<Agent>,
    pub threads_total: u32,
    /// Newest rate-limit observation and its event time (epoch ms).
    pub rate_limits: Option<(i64, RateLimits)>,
    pub processes: Vec<ProcessInfo>,
    pub status: SourceStatus,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SourceHealth {
    /// The provider's store exists. Absent providers are not errors.
    /// Cloud sources stay false so a missing CLI does not fail `/health`.
    pub present: bool,
    pub store_readable: bool,
    pub sessions_dir: bool,
    /// None for providers that do not scan processes.
    pub process_scan: Option<bool>,
    /// Non-secret setup or cloud problem surfaced on `/health`.
    pub warning: Option<String>,
}

pub trait SessionSource: Send + Sync {
    fn provider(&self) -> Provider;
    /// Never fails: a missing directory is `present: false`; a broken store is `status.ok = false`.
    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot;
    fn health(&self) -> SourceHealth;
    /// The server detaches refreshes. A one-shot report needs the initial result.
    fn refresh_cloud(&self, _req: &SnapshotRequest) -> Option<std::thread::JoinHandle<()>> {
        None
    }
}

pub(crate) fn absent(provider: Provider) -> SourceSnapshot {
    SourceSnapshot {
        present: false,
        agents: Vec::new(),
        threads_total: 0,
        rate_limits: None,
        processes: Vec::new(),
        status: SourceStatus {
            provider,
            source: SessionOrigin::Cli,
            ok: true,
            process_scan: false,
            error: None,
        },
    }
}

fn cloud_progress(
    live: bool,
    state: codex_live_types::AgentState,
    started: Option<i64>,
) -> Option<codex_live_types::Progress> {
    use codex_live_types::{AgentState, Progress};
    if live {
        started.map(|started_at_ms| Progress::Elapsed { started_at_ms })
    } else if state == AgentState::Done {
        Some(Progress::Finished { summary: None })
    } else {
        None
    }
}
