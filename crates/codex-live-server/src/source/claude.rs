//! Claude Code sessions: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
//!
//! Each line is one event (`type`, `timestamp`, `cwd`, `message`). Assistant `message.usage`
//! is per API call: `input_tokens` is fresh input, `cache_read_input_tokens` is cached input,
//! `cache_creation_input_tokens` is a cache write. Cache writes are not reported as cached
//! input and are not priced. Message text is never copied into the feed.
//!
//! Claude Code does not store a usage-limit window in these transcripts, so this source
//! reports token counts only.
//!
//! Layout checked against <https://code.claude.com/docs/en/sessions>.

use super::finish::{finish, Observed};
use super::read::{self, mtime_ms};
use super::{absent, SessionSource, SnapshotRequest, SourceHealth, SourceSnapshot};
use crate::naming::BotMap;
use crate::phrase::Observation;
use crate::procfs;
use crate::redact::clean;
use crate::state::LastEvent;
use crate::time::parse_iso_ms;
use codex_live_types::{
    LogEntry, LogKind, ProcessInfo, Provider, SourceStatus, TokenSource, Tokens,
};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct ClaudeSource {
    /// `~/.claude`, or `CLAUDE_DIR`.
    pub root: PathBuf,
    pub workspace: PathBuf,
    pub proc_root: Option<PathBuf>,
    pub bots: BotMap,
}

impl ClaudeSource {
    fn projects(&self) -> PathBuf {
        self.root.join("projects")
    }
}

impl SessionSource for ClaudeSource {
    fn provider(&self) -> Provider {
        Provider::Claude
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        let projects = self.projects();
        if !projects.is_dir() {
            return absent(Provider::Claude);
        }
        let (proc_ok, procs) = procfs::tool_processes(self.proc_root.as_deref(), &["claude"]);
        let mut rows = Vec::new();
        let mut files = 0u32;
        walk_jsonl(&projects, &mut |path| {
            files += 1;
            if let Some(row) = parse_file(path) {
                rows.push(row);
            }
        });
        assign_live(&mut rows, &procs);
        let agents = finish(
            Provider::Claude,
            rows,
            req,
            &self.bots,
            &self.workspace,
            proc_ok,
        );
        SourceSnapshot {
            present: true,
            threads_total: files,
            rate_limits: None,
            processes: procs
                .iter()
                .map(|(pid, cwd)| ProcessInfo {
                    provider: Provider::Claude,
                    pid: *pid,
                    cwd: Some(cwd.clone()),
                    elapsed_secs: None,
                })
                .collect(),
            status: SourceStatus {
                provider: Provider::Claude,
                source: codex_live_types::SessionOrigin::Cli,
                ok: true,
                process_scan: proc_ok,
                error: None,
            },
            agents,
        }
    }

    fn health(&self) -> SourceHealth {
        let dir = self.projects();
        SourceHealth {
            present: dir.is_dir(),
            store_readable: dir.is_dir(),
            sessions_dir: dir.is_dir(),
            process_scan: self.proc_root.as_deref().is_some_and(procfs::proc_readable),
            warning: None,
        }
    }
}

fn walk_jsonl(dir: &Path, visit: &mut dyn FnMut(&Path)) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if read::denied_name(name) {
            continue;
        }
        if path.is_dir() {
            walk_jsonl(&path, visit);
        } else if name.ends_with(".jsonl") {
            visit(&path);
        }
    }
}

struct Acc {
    id: String,
    cwd: String,
    branch: Option<String>,
    parent: Option<String>,
    nickname: Option<String>,
    model: Option<String>,
    started: Option<i64>,
    last: i64,
    log: Vec<LogEntry>,
    last_event: LastEvent,
    last_text: Option<String>,
    seen_msgs: HashSet<String>,
    cached: u64,
    fresh: u64,
    output: u64,
    reasoning: u64,
    last_context: Option<u64>,
    used: bool,
    observation: Observation,
}

fn parse_file(path: &Path) -> Option<Observed> {
    let text = read::read_capped(path)?;
    let fallback_id = path.file_stem()?.to_str()?.to_string();
    let mut acc = Acc {
        id: fallback_id,
        cwd: String::new(),
        branch: None,
        parent: None,
        nickname: None,
        model: None,
        started: None,
        last: 0,
        log: Vec::new(),
        last_event: LastEvent::None,
        last_text: None,
        seen_msgs: HashSet::new(),
        cached: 0,
        fresh: 0,
        output: 0,
        reasoning: 0,
        last_context: None,
        used: false,
        observation: Observation::default(),
    };
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if !v.is_object() {
            continue;
        }
        if let Some(id) = read::str_field(&v, &["sessionId"]) {
            acc.id = id;
        }
        if let Some(cwd) = read::str_field(&v, &["cwd"]) {
            acc.cwd = cwd;
        }
        if acc.branch.is_none() {
            acc.branch = read::str_field(&v, &["gitBranch"]);
        }
        if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            if acc.parent.is_none() {
                acc.parent = read::str_field(&v, &["parentSessionId"]);
            }
            if acc.nickname.is_none() {
                acc.nickname = read::str_field(&v, &["agentId"]);
            }
        }
        let ts = read::str_field(&v, &["timestamp"]).unwrap_or_default();
        let ms = parse_iso_ms(&ts).unwrap_or(0);
        if ms > 0 {
            acc.started = Some(acc.started.unwrap_or(ms).min(ms));
            acc.last = acc.last.max(ms);
        }
        if v.get("type").and_then(Value::as_str) == Some("assistant") {
            note_usage(&mut acc, v.get("message"));
        }
        if let Some(content) = v.pointer("/message/content") {
            note_content(&mut acc, content, &ts);
        }
    }
    if acc.cwd.is_empty() || acc.last == 0 {
        return None;
    }
    let mtime = mtime_ms(path).filter(|m| *m > 0);
    Some(Observed {
        id: acc.id,
        parent_id: acc.parent,
        cwd: acc.cwd,
        nickname: acc.nickname.map(|n| clean(&n)),
        model: acc.model,
        git_branch: acc.branch,
        started_ms: acc.started.unwrap_or(acc.last),
        last_activity_ms: acc.last,
        mtime_ms: mtime,
        last_event: acc.last_event,
        last_text: acc.last_text,
        log: acc.log,
        observation: acc.observation,
        tokens: if acc.used {
            Tokens {
                cached_input: acc.cached,
                uncached_input: acc.fresh,
                output: acc.output,
                reasoning: acc.reasoning,
                total: acc.cached + acc.fresh + acc.output,
                context_window: None,
                last_turn_input: acc.last_context,
                source: TokenSource::Rollout,
                new_tokens: 0,
            }
            .finish()
        } else {
            empty_tokens()
        },
        live: false,
        pid: None,
    })
}

fn note_usage(acc: &mut Acc, message: Option<&Value>) {
    let Some(message) = message else {
        return;
    };
    let Some(usage) = message.get("usage").filter(|u| u.is_object()) else {
        return;
    };
    if acc.model.is_none() {
        acc.model = read::str_field(message, &["model"]);
    }
    let id = read::str_field(message, &["id"]).unwrap_or_default();
    if !id.is_empty() && !acc.seen_msgs.insert(id) {
        return;
    }
    let fresh = read::u64_field(usage, &["input_tokens"]).unwrap_or(0);
    let cached = read::u64_field(usage, &["cache_read_input_tokens"]).unwrap_or(0);
    let created = read::u64_field(usage, &["cache_creation_input_tokens"]).unwrap_or(0);
    let output = read::u64_field(usage, &["output_tokens"]).unwrap_or(0);
    let reasoning = usage
        .pointer("/output_tokens_details/thinking_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    acc.fresh += fresh;
    acc.cached += cached;
    acc.output += output;
    acc.reasoning += reasoning;
    acc.last_context = Some(fresh + cached + created);
    acc.used = true;
}

fn note_content(acc: &mut Acc, content: &Value, ts: &str) {
    let Value::Array(blocks) = content else {
        return;
    };
    for block in blocks {
        let kind = block.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "tool_use" => {
                let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
                let input = block.get("input").cloned().unwrap_or(Value::Null);
                acc.observation.note_tool(Provider::Claude, name, &input);
                let text = crate::runline::tool_line(name, &input);
                acc.push(LogKind::Tool, &text, ts, LastEvent::ToolRunning);
            }
            "tool_result" => {
                acc.observation.note_thinking();
                acc.push(LogKind::ToolResult, "done", ts, LastEvent::ToolFinished);
            }
            "thinking" => {
                acc.observation.note_thinking();
                acc.push(LogKind::Reasoning, "thinking", ts, LastEvent::Reasoning);
            }
            "text" => {
                acc.observation.note_thinking();
                acc.push(LogKind::Message, "reply", ts, LastEvent::AssistantMessage);
            }
            _ => {}
        }
    }
}

impl Acc {
    fn push(&mut self, kind: LogKind, text: &str, ts: &str, event: LastEvent) {
        let text = clean(text);
        if event == LastEvent::ToolRunning {
            self.last_text = Some(text.clone());
        }
        self.last_event = event;
        if ts.is_empty() {
            return;
        }
        self.log.push(LogEntry {
            ts: ts.to_string(),
            kind,
            text,
        });
    }
}

fn assign_live(rows: &mut [Observed], procs: &[(u32, String)]) {
    for (pid, cwd) in procs {
        let wanted = trim_slash(cwd);
        let best = rows
            .iter_mut()
            .filter(|r| r.parent_id.is_none() && trim_slash(&r.cwd) == wanted)
            .max_by_key(|r| r.last_activity_ms);
        if let Some(row) = best {
            row.live = true;
            row.pid = Some(*pid);
        }
    }
}

fn trim_slash(p: &str) -> &str {
    p.trim_end_matches(['/', '\\'])
}

fn empty_tokens() -> Tokens {
    Tokens {
        cached_input: 0,
        uncached_input: 0,
        output: 0,
        reasoning: 0,
        total: 0,
        context_window: None,
        last_turn_input: None,
        source: TokenSource::None,
        new_tokens: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::SnapshotRequest;

    fn req() -> SnapshotRequest {
        SnapshotRequest {
            now_ms: 1_796_421_000_000,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        }
    }

    fn source(root: &Path) -> ClaudeSource {
        let proc = tempfile::tempdir().unwrap();
        ClaudeSource {
            root: root.to_path_buf(),
            workspace: PathBuf::from("/workspace"),
            proc_root: Some(proc.path().to_path_buf()),
            bots: BotMap::defaults(),
        }
    }

    #[test]
    fn missing_dir_is_absent() {
        let snap = source(Path::new("/no/such/claude")).snapshot(&req());
        assert!(!snap.present);
        assert!(snap.agents.is_empty());
        assert!(snap.status.ok);
        assert!(snap.status.error.is_none());
        assert!(snap.rate_limits.is_none());
    }

    #[test]
    fn fixture_counts_usage_and_drops_prompts() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/claude");
        let snap = source(&root).snapshot(&req());
        assert!(snap.present && snap.status.ok);
        assert!(
            snap.rate_limits.is_none(),
            "claude transcripts have no limit window"
        );
        let main = snap
            .agents
            .iter()
            .find(|a| a.id == "11111111-1111-4111-8111-111111111111")
            .expect("main session");
        assert_eq!(main.provider, Provider::Claude);
        assert_eq!(main.bot, "Redwood RAG");
        assert_eq!(main.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(main.git_branch.as_deref(), Some("main"));
        assert_eq!(main.tokens.cached_input, 1900);
        assert_eq!(main.tokens.uncached_input, 120);
        assert_eq!(main.tokens.output, 50);
        assert_eq!(main.tokens.total, 1900 + 120 + 50);
        assert_eq!(main.tokens.last_turn_input, Some(20 + 1000));
        assert!(main.tokens.reasoning == 0);
        let child = snap
            .agents
            .iter()
            .find(|a| a.nickname.as_deref() == Some("searcher"))
            .expect("sidechain");
        assert_eq!(
            child.parent_id.as_deref(),
            Some("11111111-1111-4111-8111-111111111111")
        );
        let json = serde_json::to_string(&snap.agents).unwrap();
        assert!(!json.contains("do-not-read"));
        assert!(!json.contains("cache_creation"));
        assert!(main.recent_log.iter().any(|l| l.kind == LogKind::Read));
    }
}
