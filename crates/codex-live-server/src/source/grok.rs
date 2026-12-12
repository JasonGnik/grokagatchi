//! Grok Build sessions: `$GROK_HOME/sessions/<encoded-cwd>/<session-id>/`.
//!
//! `GROK_HOME` defaults to `~/.grok`. Each session directory holds `summary.json` (id, cwd,
//! model, timestamps, parent, agent name), `usage.json` (token totals from `grok usage`),
//! `signals.json` (context-window size), and `updates.jsonl` (ACP session updates). Activity
//! comes from `sessionUpdate` plus tool `kind` / `name` / `status`. Message text, `title`,
//! `rawInput`, `chat_history.jsonl`, and `system_prompt.txt` are never read.
//!
//! `usage.json` may also carry `costUsdTicks`. That field is a price, so it is ignored.
//! Grok Build's account usage limit is shown in the TUI and is not part of these session
//! files, so this source reports token counts only.
//!
//! Checked against xai-org/grok-build `docs/user-guide/17-sessions.md` and
//! `session/storage/jsonl`.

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
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct GrokSource {
    /// `~/.grok`, or `GROK_HOME`.
    pub root: PathBuf,
    pub workspace: PathBuf,
    pub proc_root: Option<PathBuf>,
    pub bots: BotMap,
}

impl GrokSource {
    fn sessions(&self) -> PathBuf {
        if self.root.file_name().and_then(|s| s.to_str()) == Some("sessions") {
            self.root.clone()
        } else {
            self.root.join("sessions")
        }
    }
}

impl SessionSource for GrokSource {
    fn provider(&self) -> Provider {
        Provider::Grok
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        let sessions = self.sessions();
        if !sessions.is_dir() {
            return absent(Provider::Grok);
        }
        let (proc_ok, procs) = procfs::tool_processes(self.proc_root.as_deref(), &["grok"]);
        let mut rows = Vec::new();
        let Ok(groups) = fs::read_dir(&sessions) else {
            return absent(Provider::Grok);
        };
        for group in groups.flatten() {
            let dir = group.path();
            if !dir.is_dir() {
                continue;
            }
            let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if read::denied_name(name) {
                continue;
            }
            let group_cwd = group_cwd(&dir);
            let Ok(kids) = fs::read_dir(&dir) else {
                continue;
            };
            for kid in kids.flatten() {
                let session = kid.path();
                if session.is_dir() {
                    if let Some(row) = parse_session(&session, group_cwd.as_deref()) {
                        rows.push(row);
                    }
                }
            }
        }
        assign_live(&mut rows, &procs);
        let threads_total = rows.len() as u32;
        let agents = finish(
            Provider::Grok,
            rows,
            req,
            &self.bots,
            &self.workspace,
            proc_ok,
        );
        SourceSnapshot {
            present: true,
            agents,
            threads_total,
            rate_limits: None,
            processes: procs
                .iter()
                .map(|(pid, cwd)| ProcessInfo {
                    provider: Provider::Grok,
                    pid: *pid,
                    cwd: Some(cwd.clone()),
                    elapsed_secs: None,
                })
                .collect(),
            status: SourceStatus {
                provider: Provider::Grok,
                source: codex_live_types::SessionOrigin::Cli,
                ok: true,
                process_scan: proc_ok,
                error: None,
            },
        }
    }

    fn health(&self) -> SourceHealth {
        let dir = self.sessions();
        SourceHealth {
            present: dir.is_dir(),
            store_readable: dir.is_dir(),
            sessions_dir: dir.is_dir(),
            process_scan: self.proc_root.as_deref().is_some_and(procfs::proc_readable),
            warning: None,
        }
    }
}

fn group_cwd(dir: &Path) -> Option<String> {
    if let Some(text) = read::read_capped(&dir.join(".cwd")) {
        let line = text.lines().next().unwrap_or("").trim();
        if !line.is_empty() {
            return Some(line.to_string());
        }
    }
    dir.file_name()
        .and_then(|n| n.to_str())
        .map(percent_decode)
        .filter(|s| s.starts_with('/') || s.contains('\\'))
}

fn parse_session(dir: &Path, group_cwd: Option<&str>) -> Option<Observed> {
    let summary = read::read_capped(&dir.join("summary.json"))
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let usage = read::read_capped(&dir.join("usage.json"))
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let signals = read::read_capped(&dir.join("signals.json"))
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let updates = read::read_capped(&dir.join("updates.jsonl"));
    if summary.is_none() && updates.is_none() {
        return None;
    }
    let summary = summary.unwrap_or(Value::Null);
    let id = nested_str(&summary, &["info", "id"])
        .or_else(|| read::str_field(&summary, &["id", "sessionId", "session_id"]))
        .or_else(|| dir.file_name().and_then(|n| n.to_str()).map(str::to_string))?;
    let cwd = nested_str(&summary, &["info", "cwd"])
        .or_else(|| read::str_field(&summary, &["cwd"]))
        .or_else(|| group_cwd.map(str::to_string))
        .unwrap_or_default();
    if cwd.is_empty() {
        return None;
    }
    let model = read::str_field(&summary, &["current_model_id", "currentModelId"]);
    let parent = read::str_field(&summary, &["parent_session_id", "parentSessionId"]);
    let nickname = read::str_field(&summary, &["agent_name", "agentName"]).map(|n| clean(&n));
    let started = time_field(&summary, &["created_at", "createdAt"]).unwrap_or(0);
    let mut last = time_field(&summary, &["updated_at", "updatedAt"]).unwrap_or(started);
    let (log, last_event, last_text, update_ms, observation) = match updates {
        Some(text) => parse_updates(&text),
        None => (
            Vec::new(),
            LastEvent::None,
            None,
            None,
            Observation::default(),
        ),
    };
    if let Some(ms) = update_ms {
        last = last.max(ms);
    }
    let mtime =
        mtime_ms(&dir.join("summary.json")).or_else(|| mtime_ms(&dir.join("updates.jsonl")));
    let tokens = usage_tokens(usage.as_ref(), signals.as_ref());
    Some(Observed {
        id,
        parent_id: parent,
        cwd,
        nickname,
        model,
        git_branch: None,
        started_ms: if started == 0 { last } else { started },
        last_activity_ms: last,
        mtime_ms: mtime,
        last_event,
        last_text,
        log,
        observation,
        tokens,
        live: false,
        pid: None,
    })
}

fn parse_updates(
    text: &str,
) -> (
    Vec<LogEntry>,
    LastEvent,
    Option<String>,
    Option<i64>,
    Observation,
) {
    let mut log = Vec::new();
    let mut last_event = LastEvent::None;
    let mut observation = Observation::default();
    let mut last_text = None;
    let mut last_ms = None;
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some(ms) = event_ms(&v) else {
            continue;
        };
        last_ms = Some(last_ms.unwrap_or(ms).max(ms));
        let Some(update) = v.pointer("/params/update") else {
            continue;
        };
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        let ts = crate::time::iso_from_ms(ms);
        match kind {
            "user_message_chunk" => {}
            "agent_thought_chunk" => {
                observation.note_thinking();
                last_event = LastEvent::Reasoning;
                log.push(entry(&ts, LogKind::Reasoning, "thinking"));
            }
            "agent_message_chunk" => {
                if last_event != LastEvent::ToolRunning {
                    observation.note_thinking();
                    last_event = LastEvent::AssistantMessage;
                }
                log.push(entry(&ts, LogKind::Message, "reply"));
            }
            "tool_call" | "tool_call_update" => {
                let name = update
                    .get("kind")
                    .or_else(|| update.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                let input = safe_tool_input(update);
                observation.note_tool(Provider::Grok, name, &input);
                let status = update.get("status").and_then(Value::as_str).unwrap_or("");
                let running = matches!(status, "in_progress" | "pending");
                let text = clean(&crate::runline::tool_line(name, &input));
                if running {
                    last_event = LastEvent::ToolRunning;
                    last_text = Some(text.clone());
                    log.push(entry(&ts, LogKind::Tool, &text));
                } else {
                    last_event = LastEvent::ToolFinished;
                    log.push(entry(&ts, LogKind::ToolResult, &text));
                }
            }
            "turn_completed" => {
                observation.note_settled();
                last_event = LastEvent::TurnComplete;
                log.push(entry(&ts, LogKind::Complete, "turn complete"));
            }
            _ => {}
        }
    }
    (log, last_event, last_text, last_ms, observation)
}

/// Command, path, and plan keys only. `rawInput`, `title`, and message text stay out.
fn safe_tool_input(update: &Value) -> Value {
    let mut input = serde_json::Map::new();
    for key in [
        "command",
        "cmd",
        "plan",
        "steps",
        "todos",
        "path",
        "file_path",
        "file",
        "paths",
        "files",
    ] {
        if let Some(value) = update.get(key) {
            input.insert(key.to_string(), value.clone());
        }
    }
    Value::Object(input)
}

fn entry(ts: &str, kind: LogKind, text: &str) -> LogEntry {
    LogEntry {
        ts: ts.to_string(),
        kind,
        text: clean(text),
    }
}

fn event_ms(v: &Value) -> Option<i64> {
    if let Some(ms) = v
        .pointer("/params/_meta/agentTimestampMs")
        .and_then(Value::as_i64)
    {
        return Some(ms);
    }
    let t = v.get("timestamp")?.as_i64()?;
    if t > 1_000_000_000_000 {
        Some(t)
    } else {
        Some(t.saturating_mul(1000))
    }
}

/// Token counts from `usage.json`'s `session` object. Cost fields are ignored.
fn usage_tokens(usage: Option<&Value>, signals: Option<&Value>) -> Tokens {
    let session = usage
        .and_then(|u| u.get("session"))
        .filter(|s| s.is_object());
    let input = session
        .and_then(|s| read::u64_field(s, &["inputTokens", "input_tokens"]))
        .unwrap_or(0);
    let output = session
        .and_then(|s| read::u64_field(s, &["outputTokens", "output_tokens"]))
        .unwrap_or(0);
    let cached = session
        .and_then(|s| {
            read::u64_field(
                s,
                &[
                    "cachedInputTokens",
                    "cached_input_tokens",
                    "cacheReadTokens",
                ],
            )
        })
        .unwrap_or(0);
    let reasoning = session
        .and_then(|s| read::u64_field(s, &["reasoningTokens", "reasoning_tokens"]))
        .unwrap_or(0);
    let total = session
        .and_then(|s| read::u64_field(s, &["totalTokens", "total_tokens"]))
        .unwrap_or(input + output);
    let context =
        signals.and_then(|s| read::u64_field(s, &["contextWindowTokens", "context_window_tokens"]));
    if session.is_none() {
        return Tokens {
            cached_input: 0,
            uncached_input: 0,
            output: 0,
            reasoning: 0,
            total: 0,
            context_window: context,
            last_turn_input: None,
            source: TokenSource::None,
            new_tokens: 0,
        };
    }
    Tokens {
        cached_input: cached,
        uncached_input: input,
        output,
        reasoning,
        total,
        context_window: context,
        last_turn_input: None,
        source: TokenSource::Rollout,
        new_tokens: 0,
    }
    .finish()
}

fn nested_str(v: &Value, path: &[&str]) -> Option<String> {
    let mut cur = v;
    for key in path {
        cur = cur.get(*key)?;
    }
    cur.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn time_field(v: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        let Some(value) = v.get(*key) else {
            continue;
        };
        if let Some(s) = value.as_str() {
            if let Some(ms) = parse_iso_ms(s) {
                return Some(ms);
            }
        }
        if let Some(n) = value.as_i64() {
            return Some(if n > 1_000_000_000_000 {
                n
            } else {
                n.saturating_mul(1000)
            });
        }
    }
    None
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(b) = u8::from_str_radix(hex, 16) {
                    out.push(b);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn assign_live(rows: &mut [Observed], procs: &[(u32, String)]) {
    for (pid, cwd) in procs {
        let wanted = cwd.trim_end_matches(['/', '\\']);
        let best = rows
            .iter_mut()
            .filter(|r| r.parent_id.is_none() && r.cwd.trim_end_matches(['/', '\\']) == wanted)
            .max_by_key(|r| r.last_activity_ms);
        if let Some(row) = best {
            row.live = true;
            row.pid = Some(*pid);
        }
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

    #[test]
    fn missing_dir_is_absent() {
        let snap = GrokSource {
            root: PathBuf::from("/no/such/grok"),
            workspace: PathBuf::from("/workspace"),
            proc_root: None,
            bots: BotMap::defaults(),
        }
        .snapshot(&req());
        assert!(!snap.present);
        assert!(snap.status.ok && snap.status.error.is_none());
        assert!(snap.rate_limits.is_none());
    }

    #[test]
    fn fixture_reads_usage_not_cost_or_prompts() {
        let proc = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/grok");
        let snap = GrokSource {
            root,
            workspace: PathBuf::from("/workspace"),
            proc_root: Some(proc.path().to_path_buf()),
            bots: BotMap::defaults(),
        }
        .snapshot(&req());
        assert!(snap.present);
        assert!(snap.rate_limits.is_none());
        let main = snap
            .agents
            .iter()
            .find(|a| a.parent_id.is_none())
            .expect("main");
        assert_eq!(main.provider, Provider::Grok);
        assert_eq!(main.bot, "Dyson Swarm");
        assert_eq!(main.model.as_deref(), Some("grok-4"));
        assert_eq!(main.tokens.uncached_input, 1200);
        assert_eq!(main.tokens.cached_input, 0);
        assert_eq!(main.tokens.output, 300);
        assert_eq!(main.tokens.total, 1500);
        assert_eq!(main.tokens.context_window, Some(128_000));
        assert!(main.recent_log.iter().any(|l| l.kind == LogKind::Run));
        let child = snap
            .agents
            .iter()
            .find(|a| a.parent_id.is_some())
            .expect("child");
        assert_eq!(child.parent_id.as_deref(), Some(main.id.as_str()));
        let json = serde_json::to_string(&snap.agents).unwrap();
        assert!(!json.contains("do-not-read"));
        assert!(!json.contains("cost"));
        assert!(!json.contains("Usd"));
    }

    #[test]
    fn percent_decode_cwd() {
        assert_eq!(
            percent_decode("%2Fworkspace%2Fdyson-swarm"),
            "/workspace/dyson-swarm"
        );
    }
}
