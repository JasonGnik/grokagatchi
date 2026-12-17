//! Gemini CLI chats: `~/.gemini/tmp/<project>/chats/`.
//!
//! Current sessions are JSONL. The first line is metadata (`sessionId`, `startTime`,
//! `lastUpdated`, `kind`, `directories`). Later lines are messages. `type: "gemini"` carries
//! `tokens` (`input` is promptTokenCount, which includes `cached`) and `toolCalls[].name`.
//! Legacy `session-*.json` is one `ConversationRecord` with a `messages` array.
//! Subagent transcripts live at `chats/<agent>/<id>.jsonl` with `kind: "subagent"` and attach
//! to that project's single main session.
//!
//! `logs.json` is the prompt history and is never opened. Gemini CLI does not record a
//! usage-limit window in these chat files, so this source reports token counts only.
//!
//! Checked against google-gemini/gemini-cli `chatRecordingTypes.ts` and `chatRecordingService.ts`.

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
pub struct GeminiSource {
    /// `~/.gemini`, or `GEMINI_DIR`.
    pub root: PathBuf,
    pub workspace: PathBuf,
    pub proc_root: Option<PathBuf>,
    pub bots: BotMap,
}

impl GeminiSource {
    fn tmp(&self) -> PathBuf {
        self.root.join("tmp")
    }
}

impl SessionSource for GeminiSource {
    fn provider(&self) -> Provider {
        Provider::Gemini
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        let tmp = self.tmp();
        if !tmp.is_dir() {
            return absent(Provider::Gemini);
        }
        let (proc_ok, procs) = procfs::tool_processes(self.proc_root.as_deref(), &["gemini"]);
        let mut rows = Vec::new();
        let Ok(projects) = fs::read_dir(&tmp) else {
            return absent(Provider::Gemini);
        };
        for project in projects.flatten() {
            let dir = project.path();
            if !dir.is_dir() {
                continue;
            }
            let mut found = parse_project(&dir);
            link_subagents(&mut found);
            rows.extend(found);
        }
        assign_live(&mut rows, &procs);
        let threads_total = rows.len() as u32;
        let observed = rows.into_iter().map(|d| d.row).collect();
        let agents = finish(
            Provider::Gemini,
            observed,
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
                    provider: Provider::Gemini,
                    pid: *pid,
                    cwd: Some(cwd.clone()),
                    elapsed_secs: None,
                })
                .collect(),
            status: SourceStatus {
                provider: Provider::Gemini,
                source: codex_live_types::SessionOrigin::Cli,
                ok: true,
                process_scan: proc_ok,
                error: None,
            },
        }
    }

    fn health(&self) -> SourceHealth {
        let dir = self.tmp();
        SourceHealth {
            present: dir.is_dir(),
            store_readable: dir.is_dir(),
            sessions_dir: dir.is_dir(),
            process_scan: Some(self.proc_root.as_deref().is_some_and(procfs::proc_readable)),
            warning: None,
        }
    }
}

struct Draft {
    row: Observed,
    kind: String,
}

fn parse_project(project: &Path) -> Vec<Draft> {
    let chats = project.join("chats");
    if !chats.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    collect(&chats, &mut out);
    out
}

fn collect(dir: &Path, out: &mut Vec<Draft>) {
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
            collect(&path, out);
            continue;
        }
        let parsed = if name.ends_with(".jsonl") {
            parse_jsonl(&path)
        } else if name.starts_with("session-") && name.ends_with(".json") {
            parse_legacy(&path)
        } else {
            None
        };
        if let Some((row, kind)) = parsed {
            out.push(Draft { row, kind });
        }
    }
}

fn parse_jsonl(path: &Path) -> Option<(Observed, String)> {
    let text = read::read_capped(path)?;
    let mut meta: Option<Value> = None;
    let mut messages = Vec::new();
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if v.get("sessionId").is_some() && v.get("type").is_none() {
            meta = Some(v);
        } else if v.get("type").is_some() {
            messages.push(v);
        }
    }
    let meta = meta?;
    build(path, &meta, &messages)
}

fn parse_legacy(path: &Path) -> Option<(Observed, String)> {
    let text = read::read_capped(path)?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let messages = v
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    build(path, &v, &messages)
}

fn build(path: &Path, meta: &Value, messages: &[Value]) -> Option<(Observed, String)> {
    let id = read::str_field(meta, &["sessionId"])?;
    let kind = read::str_field(meta, &["kind"]).unwrap_or_else(|| "main".into());
    let cwd = meta
        .get("directories")
        .and_then(Value::as_array)
        .and_then(|a| a.iter().find_map(|v| v.as_str()))
        .map(str::to_string)
        .filter(|s| s.starts_with('/') || s.contains('\\') || s.contains(':'))
        .unwrap_or_else(|| {
            path.parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.file_name())
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default()
        });
    let started = read::str_field(meta, &["startTime"])
        .and_then(|s| parse_iso_ms(&s))
        .unwrap_or(0);
    let mut last = read::str_field(meta, &["lastUpdated"])
        .and_then(|s| parse_iso_ms(&s))
        .unwrap_or(started);
    let mut model = None;
    let mut log = Vec::new();
    let mut last_event = LastEvent::None;
    let mut last_text = None;
    let mut observation = Observation::default();
    let mut cached = 0u64;
    let mut prompt = 0u64;
    let mut output = 0u64;
    let mut thoughts = 0u64;
    let mut total = 0u64;
    let mut used = false;
    let mut last_prompt = None;
    for msg in messages {
        let ts = read::str_field(msg, &["timestamp"]).unwrap_or_default();
        if let Some(ms) = parse_iso_ms(&ts) {
            last = last.max(ms);
        }
        let ty = msg.get("type").and_then(Value::as_str).unwrap_or("");
        if ty != "gemini" {
            continue;
        }
        if model.is_none() {
            model = read::str_field(msg, &["model"]);
        }
        if let Some(tokens) = msg.get("tokens").filter(|t| t.is_object()) {
            let input = read::u64_field(tokens, &["input"]).unwrap_or(0);
            cached += read::u64_field(tokens, &["cached"]).unwrap_or(0);
            prompt += input;
            output += read::u64_field(tokens, &["output"]).unwrap_or(0);
            thoughts += read::u64_field(tokens, &["thoughts"]).unwrap_or(0);
            total += read::u64_field(tokens, &["total"]).unwrap_or(0);
            last_prompt = Some(input);
            used = true;
        }
        if let Some(calls) = msg.get("toolCalls").and_then(Value::as_array) {
            for call in calls {
                let name = call.get("name").and_then(Value::as_str).unwrap_or("tool");
                let args = call
                    .get("args")
                    .or_else(|| call.get("arguments"))
                    .cloned()
                    .unwrap_or(Value::Null);
                observation.note_tool(Provider::Gemini, name, &args);
                let status = call.get("status").and_then(Value::as_str).unwrap_or("");
                let running = matches!(status, "in_progress" | "pending" | "executing");
                let event = if running {
                    LastEvent::ToolRunning
                } else {
                    LastEvent::ToolFinished
                };
                let text = clean(&crate::runline::tool_line(name, &args));
                if running {
                    last_text = Some(text.clone());
                }
                last_event = event;
                if !ts.is_empty() {
                    log.push(LogEntry {
                        ts: ts.clone(),
                        kind: if running {
                            LogKind::Tool
                        } else {
                            LogKind::ToolResult
                        },
                        text,
                    });
                }
            }
        } else if last_event != LastEvent::ToolRunning {
            observation.note_thinking();
            last_event = LastEvent::AssistantMessage;
        }
    }
    let nickname = nickname_from_path(path);
    let mtime = mtime_ms(path);
    let row = Observed {
        id,
        parent_id: None,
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
        tokens: if used {
            let fresh = prompt.saturating_sub(cached);
            Tokens {
                cached_input: cached,
                uncached_input: fresh,
                output,
                reasoning: thoughts,
                total: if total > 0 {
                    total
                } else {
                    fresh + cached + output
                },
                context_window: None,
                last_turn_input: last_prompt,
                source: TokenSource::Rollout,
                new_tokens: 0,
            }
            .finish()
        } else {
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
        },
        live: false,
        pid: None,
    };
    Some((row, kind))
}

/// `chats/<agent>/<file>` → agent directory name. `chats/session-*.jsonl` has no nickname.
fn nickname_from_path(path: &Path) -> Option<String> {
    let parent = path.parent()?;
    let name = parent.file_name()?.to_str()?;
    if name == "chats" {
        return None;
    }
    Some(clean(name))
}

fn link_subagents(found: &mut [Draft]) {
    let mains: Vec<String> = found
        .iter()
        .filter(|d| d.kind != "subagent")
        .map(|d| d.row.id.clone())
        .collect();
    if mains.len() != 1 {
        return;
    }
    let parent = mains[0].clone();
    for draft in found.iter_mut() {
        if draft.kind == "subagent" && draft.row.parent_id.is_none() {
            draft.row.parent_id = Some(parent.clone());
        }
    }
}

fn assign_live(rows: &mut [Draft], procs: &[(u32, String)]) {
    for (pid, cwd) in procs {
        let wanted = cwd.trim_end_matches(['/', '\\']);
        let best = rows
            .iter_mut()
            .filter(|d| {
                d.row.parent_id.is_none() && d.row.cwd.trim_end_matches(['/', '\\']) == wanted
            })
            .max_by_key(|d| d.row.last_activity_ms);
        if let Some(draft) = best {
            draft.row.live = true;
            draft.row.pid = Some(*pid);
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
        let snap = GeminiSource {
            root: PathBuf::from("/no/such/gemini"),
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
    fn fixture_splits_cached_prompt_and_drops_user_text() {
        let proc = tempfile::tempdir().unwrap();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/gemini");
        let snap = GeminiSource {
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
        assert_eq!(main.provider, Provider::Gemini);
        assert_eq!(main.bot, "Data Tools");
        assert_eq!(main.model.as_deref(), Some("gemini-2.5-pro"));
        assert_eq!(main.tokens.cached_input, 150);
        assert_eq!(main.tokens.uncached_input, 50);
        assert_eq!(main.tokens.output, 30);
        assert_eq!(main.tokens.reasoning, 8);
        assert_eq!(main.tokens.total, 238);
        let child = snap
            .agents
            .iter()
            .find(|a| a.nickname.as_deref() == Some("reviewer"))
            .expect("subagent");
        assert_eq!(child.parent_id.as_deref(), Some(main.id.as_str()));
        let json = serde_json::to_string(&snap.agents).unwrap();
        assert!(!json.contains("ping"));
        assert!(!json.contains("do-not-read"));
        assert!(main.recent_log.iter().any(|l| l.kind == LogKind::Write));
        let log = serde_json::to_string(&main.recent_log).unwrap();
        assert!(!log.contains("write_file"), "{log}");
    }
}
