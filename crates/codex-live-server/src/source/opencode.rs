//! OpenCode source: read-only `opencode.db` sessions, todos, and safe tool metadata.

use super::finish::{finish, Observed};
use super::{absent, SessionSource, SnapshotRequest, SourceHealth, SourceSnapshot};
use crate::db;
use crate::naming::BotMap;
use crate::phrase::Observation;
use crate::redact::clean;
use crate::runline;
use crate::state::LastEvent;
use codex_live_types::{
    LogEntry, LogKind, Provider, SessionOrigin, SourceStatus, Step, StepStatus, TokenSource, Tokens,
};
use rusqlite::Connection;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct OpenCodeSource {
    pub cache: db::SnapshotCache<Vec<Observed>>,
    pub db_path: PathBuf,
    pub workspace: PathBuf,
    pub bots: BotMap,
}

impl SessionSource for OpenCodeSource {
    fn provider(&self) -> Provider {
        Provider::OpenCode
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        if !self.installed() {
            return absent(Provider::OpenCode);
        }
        match self.cache.read(&self.db_path, read_rows) {
            Ok(rows) => SourceSnapshot {
                threads_total: rows.len() as u32,
                present: true,
                agents: finish(
                    Provider::OpenCode,
                    rows,
                    req,
                    &self.bots,
                    &self.workspace,
                    false,
                ),
                rate_limits: None,
                processes: Vec::new(),
                status: status(true, None),
            },
            Err(e) => SourceSnapshot {
                present: true,
                agents: Vec::new(),
                threads_total: 0,
                rate_limits: None,
                processes: Vec::new(),
                status: status(false, Some(clean(&e.to_string()))),
            },
        }
    }

    fn health(&self) -> SourceHealth {
        let present = self.installed();
        SourceHealth {
            present,
            store_readable: !self.db_path.try_exists().unwrap_or(true)
                || db::is_readable(&self.db_path),
            sessions_dir: true,
            process_scan: None,
            warning: None,
        }
    }
}

impl OpenCodeSource {
    fn installed(&self) -> bool {
        self.db_path.is_file() || self.db_path.parent().is_some_and(|p| p.is_dir())
    }
}

fn status(ok: bool, error: Option<String>) -> SourceStatus {
    SourceStatus {
        provider: Provider::OpenCode,
        source: SessionOrigin::Cli,
        ok,
        process_scan: false,
        error,
    }
}

fn read_rows(conn: &Connection) -> Result<Vec<Observed>, db::DbError> {
    let mut rows = sessions(conn)?;
    let todos = todos(conn)?;
    let parts = parts(conn)?;
    for row in &mut rows {
        if let Some(steps) = todos.get(&row.id) {
            row.observation.steps = steps.clone();
        }
        if let Some(events) = parts.get(&row.id) {
            apply_parts(row, events);
        }
    }
    Ok(rows)
}

fn sessions(conn: &Connection) -> rusqlite::Result<Vec<Observed>> {
    let mut stmt = conn.prepare(
        "SELECT id, parent_id, directory, model, agent, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write FROM session",
    )?;
    let rows = stmt.query_map([], |r| {
        let id: String = r.get(0)?;
        let parent_id: Option<String> = r.get(1)?;
        let cwd: String = r.get(2)?;
        let model: Option<String> = r.get(3)?;
        let nickname: Option<String> = r.get(4)?;
        let started_ms = time_ms(r.get(5)?);
        let updated_ms = time_ms(r.get(6)?);
        let input = nonneg(r.get::<_, i64>(7)?);
        let output = nonneg(r.get::<_, i64>(8)?);
        let reasoning = nonneg(r.get::<_, i64>(9)?);
        let cache_read = nonneg(r.get::<_, i64>(10)?);
        let cache_write = nonneg(r.get::<_, i64>(11)?);
        let uncached = input.saturating_sub(cache_read).saturating_sub(cache_write);
        Ok(Observed {
            id,
            parent_id,
            cwd,
            nickname,
            model,
            git_branch: None,
            started_ms,
            last_activity_ms: updated_ms,
            mtime_ms: None,
            last_event: LastEvent::AwaitingModel,
            last_text: None,
            log: Vec::new(),
            observation: Observation::default(),
            tokens: Tokens {
                cached_input: cache_read.saturating_add(cache_write),
                uncached_input: uncached,
                output,
                reasoning,
                total: input.saturating_add(output),
                context_window: None,
                last_turn_input: Some(input).filter(|n| *n > 0),
                source: TokenSource::Rollout,
                new_tokens: uncached.saturating_add(output),
            },
            live: false,
            pid: None,
        })
    })?;
    rows.collect()
}

fn todos(conn: &Connection) -> rusqlite::Result<HashMap<String, Vec<Step>>> {
    let mut stmt =
        conn.prepare("SELECT session_id, content, status FROM todo ORDER BY session_id, position")?;
    let mut out: HashMap<String, Vec<Step>> = HashMap::new();
    for row in stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
        ))
    })? {
        let (session, content, status) = row?;
        let label = clean(&content.replace('\n', " "));
        if label.trim().is_empty() {
            continue;
        }
        out.entry(session).or_default().push(Step {
            label: label.chars().take(60).collect(),
            status: step_status(&status),
        });
    }
    Ok(out)
}

#[derive(Debug, Clone)]
struct PartEvent {
    ms: i64,
    tool: String,
    input: Value,
    finished: bool,
}

fn parts(conn: &Connection) -> rusqlite::Result<HashMap<String, Vec<PartEvent>>> {
    let mut stmt =
        conn.prepare("SELECT session_id, time_updated, data FROM part ORDER BY time_updated")?;
    let mut out: HashMap<String, Vec<PartEvent>> = HashMap::new();
    for row in stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    })? {
        let (session, ts, data) = row?;
        let Some(event) = part_event(time_ms(ts), &data) else {
            continue;
        };
        out.entry(session).or_default().push(event);
    }
    Ok(out)
}

fn part_event(ms: i64, data: &str) -> Option<PartEvent> {
    let value: Value = serde_json::from_str(data).ok()?;
    if value.get("type").and_then(Value::as_str) != Some("tool") {
        return None;
    }
    let tool = value.get("tool")?.as_str()?.to_string();
    let state = value.get("state").and_then(Value::as_object);
    let status = state
        .and_then(|s| s.get("status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let input = state
        .and_then(|s| s.get("input"))
        .map(|raw| safe_input(&tool, raw))
        .unwrap_or(Value::Null);
    Some(PartEvent {
        ms,
        tool,
        input,
        finished: matches!(status, "completed" | "error" | "canceled"),
    })
}

fn safe_input(tool: &str, raw: &Value) -> Value {
    let mut out = serde_json::Map::new();
    let lower = tool.to_ascii_lowercase();
    if matches!(lower.as_str(), "bash" | "shell") {
        if let Some(command) = runline::command_blob(raw) {
            out.insert("command".into(), Value::String(command));
        }
        return Value::Object(out);
    }
    if let Some(obj) = raw.as_object() {
        for key in [
            "path",
            "filePath",
            "file_path",
            "file",
            "target_file",
            "notebook_path",
            "paths",
            "files",
        ] {
            if let Some(value) = obj.get(key) {
                out.insert(key.to_string(), value.clone());
            }
        }
        if matches!(lower.as_str(), "grep" | "glob" | "search") {
            if let Some(pattern) = obj.get("pattern").and_then(Value::as_str) {
                out.insert(
                    "pattern".into(),
                    Value::String(crate::redact::redact(pattern)),
                );
            }
        }
        if lower == "apply_patch" {
            if let Some(patch) = obj.get("patch").and_then(Value::as_str) {
                let files: Vec<Value> = patch
                    .lines()
                    .filter_map(|line| {
                        ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
                            .iter()
                            .find_map(|prefix| line.strip_prefix(prefix))
                    })
                    .map(|s| Value::String(s.to_string()))
                    .collect();
                out.insert("files".into(), Value::Array(files));
            }
        }
    }
    Value::Object(out)
}

fn apply_parts(row: &mut Observed, events: &[PartEvent]) {
    for event in events {
        row.last_activity_ms = row.last_activity_ms.max(event.ms);
        row.observation
            .note_tool(Provider::OpenCode, &event.tool, &event.input);
        let text = runline::tool_line(&event.tool, &event.input);
        row.last_text = Some(if runline::is_shell_tool(&event.tool) {
            text.split_once(": ")
                .map_or("Ran a command", |(_, command)| command)
                .to_owned()
        } else {
            crate::phrase::describe(
                Provider::OpenCode,
                &row.observation,
                codex_live_types::AgentState::Working,
            )
            .0
        });
        row.last_event = if event.finished {
            LastEvent::ToolFinished
        } else {
            LastEvent::ToolRunning
        };
        row.log.push(LogEntry {
            ts: crate::time::iso_from_ms(event.ms),
            kind: LogKind::Tool,
            text,
        });
    }
}

fn nonneg(value: i64) -> u64 {
    value.max(0) as u64
}

fn time_ms(value: i64) -> i64 {
    if value > 9_999_999_999 {
        value
    } else {
        value.saturating_mul(1000)
    }
}

fn step_status(raw: &str) -> StepStatus {
    match raw.to_ascii_lowercase().replace('-', "_").as_str() {
        "completed" | "complete" | "done" | "finished" => StepStatus::Done,
        "in_progress" | "current" | "running" | "active" => StepStatus::Current,
        _ => StepStatus::Todo,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::SnapshotRequest;
    use rusqlite::Connection;

    fn req() -> SnapshotRequest {
        SnapshotRequest {
            now_ms: 1_800_000_000_000,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        }
    }

    fn fixture_db() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("opencode.db");
        let conn = Connection::open(&db).unwrap();
        conn.execute_batch(
            "CREATE TABLE session (id text primary key, project_id text not null, workspace_id text, parent_id text, slug text not null, directory text not null, path text, title text not null, version text not null, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, metadata text, cost real default 0 not null, tokens_input integer default 0 not null, tokens_output integer default 0 not null, tokens_reasoning integer default 0 not null, tokens_cache_read integer default 0 not null, tokens_cache_write integer default 0 not null, revert text, permission text, agent text, model text, time_created integer not null, time_updated integer not null, time_compacting integer, time_archived integer);
             CREATE TABLE todo (session_id text not null, content text not null, status text not null, priority text not null, position integer not null, time_created integer not null, time_updated integer not null, primary key(session_id, position));
             CREATE TABLE part (id text primary key, message_id text not null, session_id text not null, time_created integer not null, time_updated integer not null, data text not null);",
        )
        .unwrap();
        conn.execute("INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, agent, model, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES ('s1','p',NULL,'main','/workspace/sample-app','DO NOT LEAK PROMPT','1','builder','opencode-model',1799999700000,1799999900000,1000,200,50,300,20)", []).unwrap();
        conn.execute("INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, agent, model, time_created, time_updated, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write) VALUES ('s2','p','s1','child','/workspace/sample-app','child prompt text','1','helper','opencode-model',1799999800000,1799999950000,100,20,0,10,0)", []).unwrap();
        conn.execute("INSERT INTO todo (session_id, content, status, priority, position, time_created, time_updated) VALUES ('s1','Fit the popup rows','in_progress','high',1,1799999800000,1799999800000)", []).unwrap();
        let part = serde_json::json!({"type":"tool","tool":"read","state":{"status":"completed","input":{"filePath":"/workspace/sample-app/app/src/view.ts","prompt":"secret prompt"},"title":"Read /workspace/sample-app/app/src/view.ts"}});
        conn.execute("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p1','m1','s1',1799999900000,1799999900000,?)", [part.to_string()]).unwrap();
        let bash = serde_json::json!({"type":"tool","tool":"bash","state":{"status":"running","input":{"command":"cargo test -- --secret should-not-leak"},"title":"cargo test -- --secret should-not-leak"}});
        conn.execute("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES ('p2','m2','s2',1799999950000,1799999950000,?)", [bash.to_string()]).unwrap();
        dir
    }

    #[test]
    fn health_skips_wal_and_snapshots_reuse_parsed_rows() {
        let dir = fixture_db();
        let source = OpenCodeSource {
            cache: Default::default(),
            db_path: dir.path().join("opencode.db"),
            workspace: "/workspace".into(),
            bots: BotMap::defaults(),
        };
        let writer = Connection::open(&source.db_path).unwrap();
        writer
            .execute_batch("PRAGMA journal_mode=WAL; DELETE FROM session WHERE id='s2'")
            .unwrap();
        let start = db::SNAPSHOTS.get();
        assert!(source.health().store_readable);
        assert_eq!(db::SNAPSHOTS.get(), start);
        assert_eq!(source.snapshot(&req()).threads_total, 1);
        let mut later = req();
        later.now_ms += 2 * later.window_ms;
        assert!(source.snapshot(&later).agents.is_empty());
        assert_eq!(db::SNAPSHOTS.get(), start + 1);
        writer.execute_batch("DELETE FROM session").unwrap();
        assert_eq!(source.snapshot(&req()).threads_total, 0);
        assert_eq!(db::SNAPSHOTS.get(), start + 2);
    }

    #[test]
    fn fixture_counts_usage_and_drops_prompts() {
        let dir = fixture_db();
        let source = OpenCodeSource {
            cache: Default::default(),
            db_path: dir.path().join("opencode.db"),
            workspace: "/workspace".into(),
            bots: BotMap::defaults(),
        };
        let snap = source.snapshot(&req());
        assert_eq!(snap.agents.len(), 2);
        let parent = snap.agents.iter().find(|a| a.id == "s1").unwrap();
        let child = snap.agents.iter().find(|a| a.id == "s2").unwrap();
        assert_eq!(parent.bot, "Sample App");
        assert_eq!(child.parent_id.as_deref(), Some("s1"));
        assert_eq!(parent.children, vec!["s2".to_string()]);
        assert_eq!(parent.steps[0].status, StepStatus::Current);
        assert_eq!(parent.tokens.cached_input, 320);
        assert_eq!(parent.tokens.new_tokens, 880);
        assert_eq!(parent.recent_log[0].text, "Read view.ts");
        let json = serde_json::to_string(&snap.agents).unwrap();
        assert!(json.contains("view.ts"));
        assert!(json.contains("Ran cargo test"));
        for forbidden in [
            "DO NOT LEAK",
            "secret prompt",
            "--secret",
            "should-not-leak",
        ] {
            assert!(!json.contains(forbidden), "leaked {forbidden}: {json}");
        }
    }

    #[test]
    fn read_only_open_refuses_missing_writes() {
        let dir = fixture_db();
        let path = dir.path().join("opencode.db");
        let conn = db::open_read_only(&path).unwrap();
        let err = conn
            .execute("CREATE TABLE should_fail (id integer)", [])
            .expect_err("read-only connection must not write");
        assert!(err.to_string().contains("readonly"), "{err}");
    }
}
