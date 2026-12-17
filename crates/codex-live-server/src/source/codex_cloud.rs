//! Codex cloud tasks via the official CLI: `codex cloud list --json`.
//!
//! The command is experimental, so unknown fields are ignored. A missing CLI or a
//! logged-out CLI records a fixed, non-secret error and does not invent an agent.
//! This module only runs that list command. It does not open credential files and
//! it does not talk to an HTTP API.
//!
//! Mapped onto the shared [`Agent`] (`source = cloud`, id `codex:` + the task id):
//!
//! | CLI field | Agent field |
//! |---|---|
//! | `pending` / `running` / `in_progress` | `state = working` |
//! | `ready` / `applied` / `finished` | `state = done` |
//! | `error` | `state = error` |
//! | `updated_at` | `last_activity_at` |
//! | `created_at` / `started_at`, when a later payload has one | `started_at` |
//! | `title`, when it is a short label | `plain_activity` |
//! | — | no tokens, model, repo, or `pr_url` |
//!
//! `summary` is never copied. A title that looks like prompt text is dropped.

use super::cloud_http;
use super::{absent, SessionSource, SnapshotRequest, SourceHealth, SourceSnapshot};
use crate::time::{iso_from_ms, parse_iso_ms};
use codex_live_types::{
    Agent, AgentState, Attention, Liveness, Provider, SessionOrigin, SourceStatus, TokenSource,
    Tokens,
};
use serde_json::Value;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const CLI_MISSING: &str = "codex cloud CLI is not installed";
pub const NOT_LOGGED_IN: &str = "codex cloud is not logged in";
pub const LIST_FAILED: &str = "codex cloud list failed";

#[derive(Clone)]
pub struct CodexCloudSource {
    poll: super::cloud_poll::Poll,
    enabled: bool,
    bin: PathBuf,
    poll_ms: i64,
    runner: Arc<dyn CloudList>,
    cache: Arc<Mutex<Cache>>,
}

struct Cache {
    agents: Vec<Agent>,
    threads_total: u32,
    error: Option<String>,
    probed: bool,
    logged: Option<String>,
}

pub(crate) enum ListResult {
    Ok(String),
    Missing,
    NotLoggedIn,
    Failed,
}

pub(crate) trait CloudList: Send + Sync {
    fn list_json(&self, bin: &Path) -> ListResult;
}

pub struct ProcessList;

impl CloudList for ProcessList {
    fn list_json(&self, bin: &Path) -> ListResult {
        let mut child = match Command::new(bin)
            .args(["cloud", "list", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env_remove("GROK_DASHBOARD_API_KEY")
            .env_remove("GROK_DASHBOARD_API_KEY_FILE")
            .spawn()
        {
            Ok(child) => child,
            Err(err) if err.kind() == ErrorKind::NotFound => return ListResult::Missing,
            Err(_) => return ListResult::Failed,
        };
        let started = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if started.elapsed() > Duration::from_secs(15) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return ListResult::Failed;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(30)),
                Err(_) => return ListResult::Failed,
            }
        };
        let stdout = child.stdout.take().map(read_capped).unwrap_or_default();
        let stderr = child.stderr.take().map(read_capped).unwrap_or_default();
        if status.success() {
            ListResult::Ok(stdout)
        } else if logged_out(&stdout) || logged_out(&stderr) {
            ListResult::NotLoggedIn
        } else {
            ListResult::Failed
        }
    }
}

fn read_capped(stream: impl Read) -> String {
    let mut buf = Vec::new();
    let _ = stream.take(1_000_000).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn logged_out(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not logged in")
        || lower.contains("codex login")
        || lower.contains("sign in")
        || lower.contains("unauthorized")
        || lower.contains("authentication required")
}

impl CodexCloudSource {
    pub fn with_process(enabled: bool, bin: PathBuf, poll_ms: i64) -> Self {
        Self::new(enabled, bin, poll_ms, Arc::new(ProcessList))
    }

    pub(crate) fn new(
        enabled: bool,
        bin: PathBuf,
        poll_ms: i64,
        runner: Arc<dyn CloudList>,
    ) -> Self {
        Self {
            enabled,
            bin,
            poll_ms: poll_ms.max(1_000),
            runner,
            poll: Default::default(),
            cache: Arc::new(Mutex::new(Cache {
                agents: Vec::new(),
                threads_total: 0,
                error: None,
                probed: false,
                logged: None,
            })),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Cache> {
        self.cache.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn refresh(&self, req: &SnapshotRequest) {
        let result = match self.runner.list_json(&self.bin) {
            ListResult::Ok(body) => serde_json::from_str::<Value>(&body)
                .map(|value| (map_tasks(&value, req), task_count(&value)))
                .map_err(|_| LIST_FAILED),
            ListResult::Missing => Err(CLI_MISSING),
            ListResult::NotLoggedIn => Err(NOT_LOGGED_IN),
            ListResult::Failed => Err(LIST_FAILED),
        };
        let mut cache = self.lock();
        cache.probed = true;
        match result {
            Ok((agents, count)) => {
                cache.threads_total = count;
                cache.agents = agents;
                cache.error = None;
                cache.logged = None;
            }
            Err(message) => {
                if message != LIST_FAILED {
                    cache.agents.clear();
                    cache.threads_total = 0;
                }
                cache.error = Some(message.into());
                log_once(&mut cache, message);
            }
        }
    }
}

fn log_once(cache: &mut Cache, msg: &str) {
    if cache.logged.as_deref() != Some(msg) {
        cloud_http::note(msg);
        cache.logged = Some(msg.to_string());
    }
}

impl SessionSource for CodexCloudSource {
    fn provider(&self) -> Provider {
        Provider::Codex
    }

    fn refresh_cloud(&self, req: &SnapshotRequest) -> Option<std::thread::JoinHandle<()>> {
        if !self.enabled {
            return None;
        }
        let source = self.clone();
        let request = *req;
        self.poll.start(req.now_ms, self.poll_ms, move || {
            source.refresh(&request);
            source.lock().error.is_none()
        })
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        if !self.enabled {
            return absent(Provider::Codex);
        }
        self.refresh_cloud(req);
        let cache = self.lock();
        if !cache.probed {
            return absent(Provider::Codex);
        }
        SourceSnapshot {
            present: true,
            agents: cache.agents.clone(),
            threads_total: cache.threads_total,
            rate_limits: None,
            processes: Vec::new(),
            status: SourceStatus {
                provider: Provider::Codex,
                source: SessionOrigin::Cloud,
                ok: cache.error.is_none(),
                process_scan: false,
                error: cache.error.clone(),
            },
        }
    }

    fn health(&self) -> SourceHealth {
        let warning = self.lock().error.clone();
        SourceHealth {
            present: false,
            store_readable: true,
            sessions_dir: true,
            process_scan: None,
            warning,
        }
    }
}

fn task_count(value: &Value) -> u32 {
    tasks_of(value).len() as u32
}

fn tasks_of(value: &Value) -> Vec<&Value> {
    if let Some(arr) = value.as_array() {
        return arr.iter().collect();
    }
    value
        .get("tasks")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().collect())
        .unwrap_or_default()
}

pub(crate) fn map_tasks(value: &Value, req: &SnapshotRequest) -> Vec<Agent> {
    tasks_of(value)
        .into_iter()
        .filter_map(|task| map_task(task, req))
        .collect()
}

fn map_task(task: &Value, req: &SnapshotRequest) -> Option<Agent> {
    let id = text(task, &["id", "task_id"])?;
    if !usable_id(&id) {
        return None;
    }
    let status = text(task, &["status"]).unwrap_or_default();
    let title = text(task, &["title"]).filter(|t| usable_title(t));
    let (state, phrase, attention_kind) = classify(&status, title.as_deref());
    let updated = time_of(task, &["updated_at", "updatedAt"]).unwrap_or(req.now_ms);
    let started = time_of(
        task,
        &["created_at", "createdAt", "started_at", "startedAt"],
    );
    let age = req.now_ms.saturating_sub(updated);
    if !matches!(state, AgentState::Working | AgentState::Thinking) && age > req.window_ms {
        return None;
    }
    let attention = match attention_kind {
        AttentionKind::None => Attention::None,
        AttentionKind::Error => Attention::Error,
        AttentionKind::FinishedIfRecent if age <= req.recent_ms => Attention::Finished,
        AttentionKind::FinishedIfRecent => Attention::None,
    };
    let live = matches!(state, AgentState::Working | AgentState::Thinking);
    let liveness = if state == AgentState::Error {
        Liveness::Inactive
    } else if live {
        Liveness::Live
    } else if age <= req.recent_ms {
        Liveness::Recent
    } else {
        Liveness::Inactive
    };
    let repo = text(task, &["repository"])
        .filter(|slug| {
            usable_title(slug)
                && slug
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
        .unwrap_or_else(|| "codex-cloud".into());
    Some(Agent {
        id: format!("codex:{id}"),
        parent_id: None,
        provider: Provider::Codex,
        source: SessionOrigin::Cloud,
        color: None,
        server: None,
        origin_key: None,
        bot: repo.clone(),
        nickname: title.clone(),
        worktree: Some(repo),
        state,
        status: state.as_status().to_string(),
        current_activity: phrase.clone(),
        task_summary: None,
        plain_activity: phrase,
        steps: Vec::new(),
        attention,
        recent_log: Vec::new(),
        tokens: Tokens {
            cached_input: 0,
            uncached_input: 0,
            output: 0,
            reasoning: 0,
            total: 0,
            context_window: None,
            last_turn_input: None,
            source: TokenSource::None,
            new_tokens: 0,
        },
        model: None,
        started_at: started.map(iso_from_ms).unwrap_or_default(),
        ended_at: (!live).then(|| iso_from_ms(updated)),
        liveness,
        pid: None,
        cwd: String::new(),
        reasoning_effort: None,
        display_label: None,
        agent_task: None,
        git_branch: None,
        pr_url: None,
        note: None,
        progress: super::cloud_progress(live, state, started),
        goal_source: None,
        goal: None,
        agent_path: None,
        depth: 0,
        children: Vec::new(),
        last_activity_at: iso_from_ms(updated),
        last_activity_ms: updated,
    })
}

enum AttentionKind {
    None,
    Error,
    FinishedIfRecent,
}

fn classify(status: &str, title: Option<&str>) -> (AgentState, String, AttentionKind) {
    let key = status.trim().to_ascii_lowercase().replace('-', "_");
    let (state, word, kind) = match key.as_str() {
        "pending" | "running" | "in_progress" | "creating" | "working" | "queued" | "active" => {
            (AgentState::Working, "Running", AttentionKind::None)
        }
        "error" | "failed" | "failure" => (AgentState::Error, "Error", AttentionKind::Error),
        "ready" => (AgentState::Done, "Ready", AttentionKind::FinishedIfRecent),
        "applied" => (AgentState::Done, "Applied", AttentionKind::FinishedIfRecent),
        "cancelled" | "canceled" => (AgentState::Done, "Cancelled", AttentionKind::None),
        "expired" => (AgentState::Done, "Expired", AttentionKind::None),
        "archived" => (AgentState::Done, "Archived", AttentionKind::None),
        "finished" | "done" | "complete" | "completed" | "idle" | "" => (
            AgentState::Done,
            "Finished",
            AttentionKind::FinishedIfRecent,
        ),
        _ => (AgentState::Done, "Finished", AttentionKind::None),
    };
    let phrase = match title {
        Some(title) if state == AgentState::Working => format!("Running: {title}"),
        Some(title) if state == AgentState::Error => format!("Error: {title}"),
        Some(title) => format!("{word}: {title}"),
        None if state == AgentState::Working => "Running in the cloud".into(),
        None if state == AgentState::Error => "Run failed".into(),
        None => word.to_string(),
    };
    (state, phrase, kind)
}

fn usable_title(title: &str) -> bool {
    let t = title.trim();
    if t.is_empty() || t.chars().count() > 60 || t.contains('\n') || t.contains('\r') {
        return false;
    }
    if t.split_whitespace().count() > 12 {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    !(lower.contains("you are")
        || lower.contains("ignore ")
        || lower.contains("instruction")
        || lower.contains("system prompt")
        || lower.contains("sk-")
        || lower.contains("bearer ")
        || lower.contains("api_key")
        || lower.contains("token"))
}

fn usable_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 200
        && !id
            .chars()
            .any(|c| c.is_whitespace() || c == '/' || c == '\\' || c == ':')
}

fn text(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        v.get(*key)
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

fn time_of(v: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|key| {
        let value = v.get(*key)?;
        if let Some(n) = value.as_i64() {
            return Some(if n > 10_000_000_000 { n } else { n * 1000 });
        }
        value.as_str().and_then(parse_iso_ms)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_796_421_000_000;
    const SECRET: &str = "sk-TESTSECRETSHOULDNOTLEAK";

    fn req() -> SnapshotRequest {
        SnapshotRequest {
            now_ms: NOW,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        }
    }

    struct Script {
        mode: Mutex<&'static str>,
        hits: Mutex<usize>,
    }

    impl CloudList for Script {
        fn list_json(&self, bin: &Path) -> ListResult {
            *self.hits.lock().unwrap() += 1;
            assert_eq!(bin, Path::new("codex"));
            match *self.mode.lock().unwrap() {
                "missing" => ListResult::Missing,
                "logged-out" => ListResult::NotLoggedIn,
                "bad" => ListResult::Ok(format!("not-json {SECRET}")),
                _ => ListResult::Ok(fs_list()),
            }
        }
    }

    fn fs_list() -> String {
        std::fs::read_to_string(
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/cloud/codex/list.json"),
        )
        .unwrap()
    }

    fn settled(src: &CodexCloudSource, req: &SnapshotRequest) -> SourceSnapshot {
        if let Some(worker) = src.refresh_cloud(req) {
            worker.join().unwrap();
        }
        src.snapshot(req)
    }

    fn source(script: Arc<Script>) -> CodexCloudSource {
        CodexCloudSource::new(true, PathBuf::from("codex"), 20_000, script)
    }

    #[test]
    fn off_skips_without_a_call() {
        let script = Arc::new(Script {
            mode: Mutex::new("ok"),
            hits: Mutex::new(0),
        });
        let src = CodexCloudSource::new(false, PathBuf::from("codex"), 20_000, script.clone());
        let snap = settled(&src, &req());
        assert!(!snap.present);
        assert_eq!(*script.hits.lock().unwrap(), 0);
    }

    #[test]
    fn maps_tasks_and_drops_summary_and_prompt_titles() {
        let value: Value = serde_json::from_str(&fs_list()).unwrap();
        let agents = map_tasks(&value, &req());
        let pending = agents
            .iter()
            .find(|a| a.id == "codex:task-pending")
            .unwrap();
        assert_eq!(pending.provider, Provider::Codex);
        assert_eq!(pending.source, SessionOrigin::Cloud);
        assert_eq!(pending.state, AgentState::Working);
        assert_eq!(pending.bot, "grokagatchi");
        assert_eq!(pending.nickname.as_deref(), Some("Fix the feed"));
        assert_eq!(pending.status, "working");
        assert!(pending.parent_id.is_none());
        assert!(pending.children.is_empty());
        assert_eq!(pending.tokens.new_tokens, 0);
        assert_eq!(pending.plain_activity, "Running: Fix the feed");
        assert!(pending.model.is_none());
        assert!(pending.pr_url.is_none());
        assert!(pending.git_branch.is_none());
        assert_eq!(pending.tokens.total, 0);
        assert_eq!(pending.tokens.source, TokenSource::None);
        assert!(pending.pid.is_none());
        assert!(pending.started_at.is_empty());
        let ready = agents.iter().find(|a| a.id == "codex:task-ready").unwrap();
        assert_eq!(ready.bot, "grokagatchi");
        assert_eq!(ready.state, AgentState::Done);
        assert_eq!(ready.plain_activity, "Ready");
        assert_eq!(ready.attention, Attention::Finished);
        let body = serde_json::to_string(&agents).unwrap();
        assert!(!body.contains("hidden prompt"));
        assert!(!body.contains("thirteen"));
        assert!(!body.contains("files_changed"));
    }

    #[test]
    fn missing_and_logged_out_are_fixed_errors() {
        let script = Arc::new(Script {
            mode: Mutex::new("missing"),
            hits: Mutex::new(0),
        });
        let src = source(script.clone());
        let snap = settled(&src, &req());
        assert!(snap.present);
        assert!(snap.agents.is_empty());
        assert_eq!(snap.status.error.as_deref(), Some(CLI_MISSING));
        assert_eq!(src.health().warning.as_deref(), Some(CLI_MISSING));
        *script.mode.lock().unwrap() = "logged-out";
        let mut later = req();
        later.now_ms = NOW + 21_000;
        let again = settled(&src, &later);
        assert_eq!(again.status.error.as_deref(), Some(NOT_LOGGED_IN));
        let shown = format!("{:?}", again.status.error);
        assert!(!shown.contains(SECRET));
    }

    #[test]
    fn blocked_list_serves_cached_agents_and_allows_only_one_worker() {
        let script = Arc::new(Script {
            mode: Mutex::new("ok"),
            hits: Mutex::new(0),
        });
        let src = source(script.clone());
        let first = settled(&src, &req());
        assert!(!first.agents.is_empty());
        let mut mode = script.mode.lock().unwrap();
        *mode = "bad";
        let later = SnapshotRequest {
            now_ms: NOW + 21_000,
            ..req()
        };
        let worker = src.refresh_cloud(&later).unwrap();
        let cached = src.snapshot(&later);
        assert_eq!(cached.agents, first.agents);
        assert!(src.health().warning.is_none());
        assert!(src.refresh_cloud(&later).is_none());
        drop(mode);
        worker.join().unwrap();
        let failed = src.snapshot(&later);
        assert_eq!(failed.agents, first.agents);
        assert_eq!(failed.status.error.as_deref(), Some(LIST_FAILED));
        assert_eq!(*script.hits.lock().unwrap(), 2);
    }

    #[test]
    fn poll_interval_and_unreadable_json() {
        let script = Arc::new(Script {
            mode: Mutex::new("ok"),
            hits: Mutex::new(0),
        });
        let src = source(script.clone());
        assert!(settled(&src, &req()).status.ok);
        assert_eq!(*script.hits.lock().unwrap(), 1);
        let _ = settled(&src, &req());
        assert_eq!(*script.hits.lock().unwrap(), 1);
        *script.mode.lock().unwrap() = "bad";
        let mut later = req();
        later.now_ms = NOW + 21_000;
        let bad = settled(&src, &later);
        assert_eq!(bad.status.error.as_deref(), Some(LIST_FAILED));
        let shown = format!(
            "{} {}",
            bad.status.error.unwrap_or_default(),
            serde_json::to_string(&bad.agents).unwrap()
        );
        assert!(!shown.contains(SECRET));
    }

    #[test]
    fn logged_out_phrase_does_not_keep_stderr() {
        assert!(logged_out(&format!("Not logged in. token {SECRET}")));
        assert!(!NOT_LOGGED_IN.contains(SECRET));
    }
}
