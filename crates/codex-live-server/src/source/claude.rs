//! Claude Code sessions: `~/.claude/projects/<encoded-cwd>/<session-id>.jsonl`.
//! Modern subagents live in `<session-id>/subagents/agent-<agentId>.jsonl` beside optional `.meta.json` files.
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
use serde::Deserialize;
use serde_json::{value::RawValue, Value};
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
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() && !dir.ends_with("subagents") {
            walk_jsonl(&path, visit);
        } else if kind.is_file() && name.ends_with(".jsonl") {
            visit(&path);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event<'a> {
    session_id: Option<String>,
    parent_session_id: Option<String>,
    agent_id: Option<String>,
    is_sidechain: Option<bool>,
    cwd: Option<String>,
    git_branch: Option<String>,
    timestamp: Option<String>,
    r#type: Option<String>,
    #[serde(borrow)]
    message: Option<Message<'a>>,
}

#[derive(Deserialize)]
struct Message<'a> {
    id: Option<String>,
    model: Option<String>,
    usage: Option<Value>,
    // Leave string messages untouched. Only decode arrays of activity blocks.
    #[serde(borrow)]
    content: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Block {
    r#type: String,
    name: Option<String>,
    #[serde(default)]
    input: Value,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentMeta {
    agent_type: Option<String>,
    parent_agent_id: Option<String>,
}

fn read_meta(path: &Path) -> Option<AgentMeta> {
    let file = read::regular_file(&path.with_extension("meta.json")).ok()?;
    let text = read::bounded_text(file, 64 * 1024)?;
    serde_json::from_str(&text).ok()
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

struct Identity {
    id: String,
    parent_id: Option<String>,
    nickname: Option<String>,
}

// Legacy sidechains have their own sessionId. In subagents/ it belongs to the root.
fn identity(
    path: &Path,
    session: Option<String>,
    parent: Option<String>,
    agent: Option<String>,
) -> Option<Identity> {
    let stem = path.file_stem()?.to_str()?;
    let dir = path.parent()?;
    if let Some(suffix) = stem
        .strip_prefix("agent-")
        .filter(|s| !s.is_empty() && dir.ends_with("subagents"))
    {
        let session = session.or_else(|| Some(dir.parent()?.file_name()?.to_str()?.to_owned()))?;
        let agent = agent.unwrap_or_else(|| suffix.to_owned());
        let meta = read_meta(path).unwrap_or_default();
        let parent_id = nonempty(meta.parent_agent_id)
            .filter(|p| p != &agent)
            .map(|p| format!("{session}:{p}"))
            .unwrap_or_else(|| session.clone());
        return Some(Identity {
            id: format!("{session}:{agent}"),
            parent_id: Some(parent_id),
            nickname: nonempty(meta.agent_type).or(Some(agent)),
        });
    }
    Some(Identity {
        id: session.unwrap_or_else(|| stem.to_owned()),
        parent_id: parent,
        nickname: agent,
    })
}

struct Acc {
    cwd: String,
    branch: Option<String>,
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
    let (mut session, mut parent, mut agent) = (None, None, None);
    let mut acc = Acc {
        cwd: String::new(),
        branch: None,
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
        let Ok(event) = serde_json::from_str::<Event>(line) else {
            continue;
        };
        session = nonempty(event.session_id).or(session);
        if let Some(cwd) = nonempty(event.cwd) {
            acc.cwd = cwd;
        }
        acc.branch = acc.branch.or_else(|| nonempty(event.git_branch));
        if event.is_sidechain == Some(true) {
            parent = parent.or_else(|| nonempty(event.parent_session_id));
            agent = agent.or_else(|| nonempty(event.agent_id));
        }
        let ts = event.timestamp.unwrap_or_default();
        let ms = parse_iso_ms(&ts).unwrap_or(0);
        if ms > 0 {
            acc.started = Some(acc.started.unwrap_or(ms).min(ms));
            acc.last = acc.last.max(ms);
        }
        if let Some(message) = event.message {
            if event.r#type.as_deref() == Some("assistant") {
                note_usage(&mut acc, &message);
            }
            if let Some(content) = message.content {
                note_content(&mut acc, content, &ts);
            }
        }
    }
    if acc.cwd.is_empty() || acc.last == 0 {
        return None;
    }
    let identity = identity(path, session, parent, agent)?;
    let mtime = mtime_ms(path).filter(|m| *m > 0);
    Some(Observed {
        id: identity.id,
        parent_id: identity.parent_id,
        cwd: acc.cwd,
        nickname: identity.nickname.map(|n| clean(&n)),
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

fn note_usage(acc: &mut Acc, message: &Message<'_>) {
    let Some(usage) = message.usage.as_ref().filter(|u| u.is_object()) else {
        return;
    };
    if acc.model.is_none() {
        acc.model = nonempty(message.model.clone());
    }
    if let Some(id) = nonempty(message.id.clone()) {
        if !acc.seen_msgs.insert(id) {
            return;
        }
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

fn note_content(acc: &mut Acc, content: &RawValue, ts: &str) {
    if !content.get().starts_with('[') {
        return;
    }
    let Ok(blocks) = serde_json::from_str::<Vec<Block>>(content.get()) else {
        return;
    };
    for block in blocks {
        match block.r#type.as_str() {
            "tool_use" => {
                let name = block.name.as_deref().unwrap_or("tool");
                let input = block.input;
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
    const DESKTOP: &str = "33333333-3333-4333-8333-333333333333";
    const CLI: &str = "44444444-4444-4444-8444-444444444444";

    #[test]
    fn desktop_and_cli_agents_form_distinct_trees() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/claude");
        let snap = source(&root).snapshot(&req());
        let agents: std::collections::HashMap<_, _> =
            snap.agents.iter().map(|a| (a.id.as_str(), a)).collect();
        assert_eq!(agents.len(), snap.agents.len());
        let child = format!("{DESKTOP}:a123456");
        let nested = format!("{DESKTOP}:b234567");
        let cli_child = format!("{CLI}:a123456");
        assert_eq!(agents[DESKTOP].children, [child.as_str()]);
        assert_eq!(agents[CLI].children, [cli_child.as_str()]);
        assert_eq!(agents[child.as_str()].children, [nested.as_str()]);
        for (id, parent, nickname, total) in [
            (&child, DESKTOP, "general-purpose", 36),
            (&nested, child.as_str(), "Explore", 57),
            (&cli_child, CLI, "a123456", 36),
        ] {
            let agent = agents[id.as_str()];
            assert_eq!(agent.parent_id.as_deref(), Some(parent));
            assert_eq!(agent.nickname.as_deref(), Some(nickname));
            assert_eq!(agent.tokens.total, total);
        }
        assert!(!serde_json::to_string(&snap.agents)
            .unwrap()
            .contains("private-demo-marker"));
    }

    #[test]
    fn without_process_scan_recent_tool_activity_expires() {
        use codex_live_types::{AgentState, Liveness};

        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/claude");
        let src = source(&root);
        let mut request = req();
        let snap = src.snapshot(&request);
        assert!(!snap.status.process_scan);
        let main = snap.agents.iter().find(|a| a.id == DESKTOP).unwrap();
        assert_eq!(main.liveness, Liveness::Live);
        assert_eq!(main.state, AgentState::Working);

        request.now_ms = main.last_activity_ms + request.subagent_live_ms + 1;
        let snap = src.snapshot(&request);
        let main = snap.agents.iter().find(|a| a.id == DESKTOP).unwrap();
        assert_eq!(main.liveness, Liveness::Recent);
        assert_eq!(main.state, AgentState::Done);
    }

    #[test]
    fn invalid_or_oversized_metadata_leaves_the_agent_visible() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("projects/demo/root/subagents");
        fs::create_dir_all(dir.join("workflows")).unwrap();
        let path = dir.join("agent-helper.jsonl");
        fs::write(&path, r#"{"sessionId":"root","agentId":"helper","isSidechain":true,"cwd":"/workspace/demo","timestamp":"2026-12-04T21:49:30Z","message":{"content":[{"type":"text","text":"private-demo-marker"}]}}"#).unwrap();
        fs::copy(&path, dir.join("workflows/other.jsonl")).unwrap();
        let meta = path.with_extension("meta.json");
        for data in [
            "{".to_owned(),
            format!(
                r#"{{"agentType":"ignored","description":"{}"}}"#,
                "x".repeat(65536)
            ),
        ] {
            fs::write(&meta, data).unwrap();
            let snap = source(tmp.path()).snapshot(&req());
            assert_eq!(snap.agents.len(), 1);
            let agent = &snap.agents[0];
            assert_eq!(agent.id, "root:helper");
            assert_eq!(agent.parent_id.as_deref(), Some("root"));
            assert_eq!(agent.nickname.as_deref(), Some("helper"));
            assert!(!serde_json::to_string(agent)
                .unwrap()
                .contains("private-demo-marker"));
        }
        fs::write(
            meta,
            r#"{"agentType":"demo   helper --token private-demo-marker"}"#,
        )
        .unwrap();
        let snap = source(tmp.path()).snapshot(&req());
        assert_eq!(
            snap.agents[0].nickname.as_deref(),
            Some("demo helper [REDACTED]")
        );
    }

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
        ClaudeSource {
            root: root.to_path_buf(),
            workspace: PathBuf::from("/workspace"),
            proc_root: None,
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
        assert_eq!(main.bot, "Docs Bot");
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
