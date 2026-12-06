//! SQLite boundary. Opens the Codex thread DB read-only, selects an explicit allowlist of
//! columns, and returns typed rows. Prompt-bearing and PII columns are never selected.

use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Columns that must never appear in a query.
pub const FORBIDDEN_COLUMNS: &[&str] = &[
    "title",
    "first_user_message",
    "preview",
    "name",
    "creator_user_id",
    "creator_account_id",
];

const REQUIRED_COLUMNS: &[&str] = &["id", "rollout_path", "created_at", "updated_at", "cwd"];
const OPTIONAL_COLUMNS: &[&str] = &[
    "created_at_ms",
    "updated_at_ms",
    "source",
    "model",
    "reasoning_effort",
    "tokens_used",
    "agent_nickname",
    "agent_path",
    "thread_source",
    "git_branch",
    "archived",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnInfo {
    pub parent_thread_id: Option<String>,
    pub depth: Option<u32>,
    pub agent_nickname: Option<String>,
    pub agent_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ThreadRow {
    pub id: String,
    pub rollout_path: String,
    pub created_ms: i64,
    pub updated_ms: i64,
    pub cwd: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub tokens_used: u64,
    pub agent_nickname: Option<String>,
    pub agent_path: Option<String>,
    pub is_subagent: bool,
    pub git_branch: Option<String>,
    pub archived: bool,
    pub spawn: Option<SpawnInfo>,
}

#[derive(Debug, Clone, Default)]
pub struct DbSnapshot {
    pub threads: Vec<ThreadRow>,
    /// (parent_thread_id, child_thread_id)
    pub edges: Vec<(String, String)>,
}

#[derive(Debug)]
pub struct DbError(pub String);

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Reads a fresh snapshot. If the read-only open fails (e.g. WAL `-shm` not accessible),
/// copies db + `-wal` + `-shm` into a temp dir and reads the copy instead.
pub fn read_snapshot(path: &Path) -> Result<DbSnapshot, DbError> {
    if !path.is_file() {
        return Err(DbError(format!("db not found: {}", path.display())));
    }
    match open_read_only(path).and_then(|c| query(&c)) {
        Ok(snap) => Ok(snap),
        Err(direct) => read_via_copy(path).map_err(|e| DbError(format!("{direct}; {e}"))),
    }
}

/// Reads a private temp copy of db + `-wal` + `-shm`; the original is never opened for writing.
pub fn read_via_copy(path: &Path) -> Result<DbSnapshot, DbError> {
    let dir = tempfile::tempdir().map_err(|e| DbError(e.to_string()))?;
    let copy = copy_with_wal(path, dir.path()).map_err(|e| DbError(e.to_string()))?;
    let conn = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| DbError(format!("copy open failed: {e}")))?;
    conn.busy_timeout(Duration::from_secs(2)).ok();
    query(&conn).map_err(|e| DbError(format!("copy read failed: {e}")))
}

pub fn is_readable(path: &Path) -> bool {
    open_read_only(path)
        .and_then(|c| {
            c.query_row("SELECT COUNT(*) FROM threads", [], |r| r.get::<_, i64>(0))
                .map_err(|e| DbError(e.to_string()))
        })
        .is_ok()
}

fn open_read_only(path: &Path) -> Result<Connection, DbError> {
    let uri = format!("file:{}?mode=ro", uri_escape(&path.to_string_lossy()));
    let conn = Connection::open_with_flags(
        uri,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| DbError(e.to_string()))?;
    conn.busy_timeout(Duration::from_secs(2))
        .map_err(|e| DbError(e.to_string()))?;
    Ok(conn)
}

fn uri_escape(path: &str) -> String {
    path.replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23")
}

fn copy_with_wal(path: &Path, dir: &Path) -> std::io::Result<PathBuf> {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let dest = dir.join(&name);
    std::fs::copy(path, &dest)?;
    for suffix in ["-wal", "-shm"] {
        let src = PathBuf::from(format!("{}{suffix}", path.display()));
        if src.is_file() {
            std::fs::copy(&src, dir.join(format!("{name}{suffix}")))?;
        }
    }
    Ok(dest)
}

/// Builds the SELECT from the allowlist; optional columns missing in older schemas become NULL.
pub fn thread_select_sql(present: &HashSet<String>) -> String {
    let cols: Vec<String> = REQUIRED_COLUMNS
        .iter()
        .map(|c| c.to_string())
        .chain(OPTIONAL_COLUMNS.iter().map(|c| {
            if present.contains(*c) {
                c.to_string()
            } else {
                format!("NULL AS {c}")
            }
        }))
        .collect();
    format!("SELECT {} FROM threads", cols.join(", "))
}

fn table_columns(conn: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    let mut stmt = conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?;
    let cols = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(cols)
}

fn query(conn: &Connection) -> Result<DbSnapshot, DbError> {
    let err = |e: rusqlite::Error| DbError(e.to_string());
    let present = table_columns(conn, "threads").map_err(err)?;
    if let Some(missing) = REQUIRED_COLUMNS.iter().find(|c| !present.contains(**c)) {
        return Err(DbError(format!("threads table missing column {missing}")));
    }
    let mut stmt = conn.prepare(&thread_select_sql(&present)).map_err(err)?;
    let threads = stmt
        .query_map([], |r| {
            let created_s: i64 = r.get("created_at")?;
            let updated_s: i64 = r.get("updated_at")?;
            let source: Option<String> = r.get("source")?;
            let thread_source: Option<String> = r.get("thread_source")?;
            let spawn = source.as_deref().and_then(parse_spawn);
            Ok(ThreadRow {
                id: r.get("id")?,
                rollout_path: r.get("rollout_path")?,
                created_ms: r
                    .get::<_, Option<i64>>("created_at_ms")?
                    .unwrap_or(created_s * 1000),
                updated_ms: r
                    .get::<_, Option<i64>>("updated_at_ms")?
                    .unwrap_or(updated_s * 1000),
                cwd: r.get("cwd")?,
                model: r.get("model")?,
                reasoning_effort: r.get("reasoning_effort")?,
                tokens_used: r.get::<_, Option<i64>>("tokens_used")?.unwrap_or(0).max(0) as u64,
                agent_nickname: r.get("agent_nickname")?,
                agent_path: r.get("agent_path")?,
                is_subagent: thread_source.as_deref() == Some("subagent") || spawn.is_some(),
                git_branch: r.get("git_branch")?,
                archived: r.get::<_, Option<i64>>("archived")?.unwrap_or(0) != 0,
                spawn,
            })
        })
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;

    let edges = if table_columns(conn, "thread_spawn_edges")
        .map_err(err)?
        .is_empty()
    {
        Vec::new()
    } else {
        // MappedRows borrows `stmt`, so the Vec has to be bound before `stmt` drops.
        #[allow(clippy::let_and_return)]
        {
            let mut stmt = conn
                .prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges")
                .map_err(err)?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(err)?;
            rows
        }
    };
    Ok(DbSnapshot { threads, edges })
}

/// `source` is either a bare string (`exec`) or JSON, possibly JSON-encoded as a string.
pub fn parse_spawn(source: &str) -> Option<SpawnInfo> {
    let mut v: Value = serde_json::from_str(source).ok()?;
    if let Value::String(inner) = &v {
        v = serde_json::from_str(inner).ok()?;
    }
    let spawn = v.get("subagent")?.get("thread_spawn")?;
    let s = |k: &str| spawn.get(k).and_then(Value::as_str).map(str::to_string);
    Some(SpawnInfo {
        parent_thread_id: s("parent_thread_id"),
        depth: spawn.get("depth").and_then(Value::as_u64).map(|d| d as u32),
        agent_nickname: s("agent_nickname"),
        agent_path: s("agent_path"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn select_never_names_forbidden_columns() {
        let all: HashSet<String> = REQUIRED_COLUMNS
            .iter()
            .chain(OPTIONAL_COLUMNS)
            .chain(FORBIDDEN_COLUMNS)
            .map(|s| s.to_string())
            .collect();
        let sql = thread_select_sql(&all);
        assert!(!sql.contains('*'));
        let selected: Vec<&str> = sql
            .trim_start_matches("SELECT ")
            .trim_end_matches(" FROM threads")
            .split(", ")
            .map(|c| c.rsplit(' ').next().unwrap())
            .collect();
        for bad in FORBIDDEN_COLUMNS {
            assert!(!selected.contains(bad), "{bad} selected in {sql}");
        }
    }

    #[test]
    fn missing_optional_columns_become_null() {
        let present: HashSet<String> = REQUIRED_COLUMNS.iter().map(|s| s.to_string()).collect();
        assert!(thread_select_sql(&present).contains("NULL AS model"));
    }

    /// A writer holds uncheckpointed changes in `-wal`; both read paths must see them.
    #[test]
    fn reads_uncheckpointed_wal_data_directly_and_via_copy() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("state_5.sqlite");
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/state_fixture.sqlite");
        std::fs::copy(fixture, &db).unwrap();
        let writer = Connection::open(&db).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
                 UPDATE threads SET tokens_used = 4242 WHERE id LIKE '01a23e52%';",
            )
            .unwrap();
        assert!(dir.path().join("state_5.sqlite-wal").is_file());

        let tokens = |snap: DbSnapshot| {
            snap.threads
                .into_iter()
                .find(|t| t.id.starts_with("01a23e52"))
                .unwrap()
                .tokens_used
        };
        assert_eq!(tokens(read_snapshot(&db).unwrap()), 4242);
        assert_eq!(tokens(read_via_copy(&db).unwrap()), 4242);
        drop(writer);
    }

    #[test]
    fn read_only_open_refuses_writes() {
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/state_fixture.sqlite");
        let conn = open_read_only(&fixture).unwrap();
        assert!(conn
            .execute("UPDATE threads SET tokens_used = 0", [])
            .is_err());
    }

    #[test]
    fn parses_spawn_source_leniently() {
        let raw = r#"{"subagent":{"thread_spawn":{"parent_thread_id":"p1","depth":1,"agent_path":"/root/verify","agent_nickname":"Epicurus","agent_role":null}}}"#;
        let s = parse_spawn(raw).unwrap();
        assert_eq!(s.parent_thread_id.as_deref(), Some("p1"));
        assert_eq!(s.agent_nickname.as_deref(), Some("Epicurus"));
        let quoted = serde_json::to_string(raw).unwrap();
        assert_eq!(parse_spawn(&quoted).unwrap().depth, Some(1));
        assert!(parse_spawn("exec").is_none());
        assert!(parse_spawn("\"exec\"").is_none());
    }
}
