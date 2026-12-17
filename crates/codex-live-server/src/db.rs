//! SQLite boundary. Opens the Codex thread DB read-only, selects an explicit allowlist of
//! columns, and returns typed rows. Only a redacted goal is retained from title.

use crate::source::read::regular_file;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

/// Columns that must never appear in a query.
pub const FORBIDDEN_COLUMNS: &[&str] = &[
    "first_user_message",
    "preview",
    "name",
    "creator_user_id",
    "creator_account_id",
];

const REQUIRED_COLUMNS: &[&str] = &["id", "rollout_path", "created_at", "updated_at", "cwd"];
const OPTIONAL_COLUMNS: &[&str] = &[
    "title",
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
    "git_origin_url",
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
    pub task_summary: Option<String>,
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
    pub origin_key: Option<String>,
    pub git_branch: Option<String>,
    pub archived: bool,
    pub spawn: Option<SpawnInfo>,
}

#[derive(Debug, Clone, Default)]
pub struct DbSnapshot {
    pub goals: HashMap<String, String>,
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

#[derive(Debug, PartialEq, Eq)]
struct Stamp {
    len: u64,
    modified: SystemTime,
    // Same-size writes can share a timestamp. Include SQLite's change counter
    // (offset 24) or the WAL generation salts and header checksum.
    header: [u8; 32],
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl Stamp {
    fn of(file: &File) -> std::io::Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata()?;
        let mut header = [0; 32];
        let mut reader = file;
        reader.read_exact(&mut header[..m.len().min(32) as usize])?;
        reader.rewind()?;
        Ok(Self {
            len: m.len(),
            modified: m.modified()?,
            header,
            #[cfg(unix)]
            identity: (m.dev(), m.ino(), m.ctime(), m.ctime_nsec()),
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Fingerprint {
    path: PathBuf,
    db: Stamp,
    wal: Option<Stamp>,
}

struct Store {
    db: File,
    wal: Option<File>,
    key: Fingerprint,
}

impl Store {
    fn open(path: &Path) -> Result<Self, DbError> {
        let db = regular_file(path)?;
        let mut name = path.as_os_str().to_owned();
        name.push("-wal");
        let wal = match regular_file(Path::new(&name)) {
            Ok(file) => Some(file),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let key = Fingerprint {
            path: path.to_owned(),
            db: Stamp::of(&db)?,
            wal: wal.as_ref().map(Stamp::of).transpose()?,
        };
        Ok(Self { db, wal, key })
    }
}

impl Fingerprint {
    fn verify(&self) -> Result<(), DbError> {
        if Store::open(&self.path)?.key != *self {
            return Err(DbError("store changed during snapshot".into()));
        }
        Ok(())
    }
}

/// One parsed result per store. Serialize misses so concurrent feed and HTTP
/// requests share a single copy. Health never takes this lock.
#[derive(Debug, Default, Clone)]
pub struct SnapshotCache<T>(Arc<Mutex<Option<Entry<T>>>>);

#[derive(Debug)]
struct Entry<T> {
    key: Fingerprint,
    value: T,
    private: Option<tempfile::TempDir>,
}

impl<T: Clone> SnapshotCache<T> {
    pub(crate) fn read(
        &self,
        path: &Path,
        query: impl FnOnce(&Connection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        let mut entry = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let store = Store::open(path)?;
        if let Some(previous) = entry.as_ref() {
            if previous.key == store.key {
                return Ok(previous.value.clone());
            }
        }
        // Only reuse our own closed, read-only copy. A checkpoint or a
        // replacement of the main file invalidates the base image.
        let previous = entry
            .as_mut()
            .filter(|e| e.key.path == store.key.path && e.key.db == store.key.db)
            .and_then(|e| e.private.take());
        let conn = snapshot_connection(&store, false, previous)?;
        let value = query(&conn)?;
        if conn._dir.is_none() {
            store.key.verify()?;
        }
        drop(conn.conn);
        *entry = Some(Entry {
            key: store.key,
            value: value.clone(),
            private: conn._dir,
        });
        Ok(value)
    }
}

#[derive(Debug, Default, Clone)]
pub struct CodexCache {
    state: SnapshotCache<DbSnapshot>,
    titles: Arc<Mutex<Titles>>,
    goals: SnapshotCache<HashMap<String, String>>,
}

impl CodexCache {
    pub fn read(&self, path: &Path) -> Result<DbSnapshot, DbError> {
        let mut snapshot = self.state.read(path, |conn| {
            let mut titles = self.titles.lock().unwrap_or_else(|e| e.into_inner());
            query(conn, &mut titles)
        })?;
        snapshot.goals = self
            .goals
            .read(&path.with_file_name("goals_1.sqlite"), read_goals)
            .unwrap_or_default();
        Ok(snapshot)
    }
}

pub fn read_snapshot(path: &Path) -> Result<DbSnapshot, DbError> {
    CodexCache::default().read(path)
}

fn read_goals(conn: &Connection) -> Result<HashMap<String, String>, DbError> {
    let mut stmt = conn.prepare("SELECT thread_id, objective FROM thread_goals")?;
    let rows = stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let objective: String = row.get(1)?;
        Ok(crate::redact::sentence(&objective).map(|text| (id, text)))
    })?;
    Ok(rows.flatten().flatten().collect())
}

impl From<rusqlite::Error> for DbError {
    fn from(e: rusqlite::Error) -> Self {
        Self(e.to_string())
    }
}

pub fn read_via_copy(path: &Path) -> Result<DbSnapshot, DbError> {
    snapshot_connection(&Store::open(path)?, true, None).and_then(|c| query(&c, &mut Titles::new()))
}

pub fn is_readable(path: &Path) -> bool {
    // Schema and rows may still be in the WAL. Probe only the main header.
    let mut header = [0; 100];
    regular_file(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .is_ok()
        && header.starts_with(b"SQLite format 3\0")
}

// Drop the connection before removing the private WAL index on Windows.
pub(crate) struct SnapshotConnection {
    conn: Connection,
    _dir: Option<tempfile::TempDir>,
}

impl std::ops::Deref for SnapshotConnection {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        &self.conn
    }
}

#[cfg(test)]
pub(crate) fn open_read_only(path: &Path) -> Result<SnapshotConnection, DbError> {
    snapshot_connection(&Store::open(path)?, false, None)
}

impl From<std::io::Error> for DbError {
    fn from(_: std::io::Error) -> Self {
        Self("store unavailable".into())
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static SNAPSHOTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn private_dir() -> std::io::Result<tempfile::TempDir> {
    #[cfg(test)]
    SNAPSHOTS.set(SNAPSHOTS.get() + 1);
    let mut builder = tempfile::Builder::new();
    builder.prefix("grokagatchi-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir()
}

fn copy_snapshot(source: &File, dest: PathBuf) -> Result<(), DbError> {
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let size = source.metadata()?.len();
    if std::io::copy(&mut source.take(size), &mut options.open(dest)?)? != size {
        return Err(DbError("store changed during snapshot".into()));
    }
    Ok(())
}

// SQLite can recycle an existing WAL in place, even when its length
// grows. Compare the old bytes too, writing only changed blocks and the
// new tail. Never carry a WAL index across snapshots.
fn sync_wal(mut source: &File, dest: PathBuf, size: u64) -> Result<(), DbError> {
    let mut out = File::options().read(true).write(true).open(dest)?;
    let mut remaining = out.metadata()?.len().min(size);
    let mut old = [0; 16384];
    let mut new = [0; 16384];
    while remaining > 0 {
        let n = remaining.min(old.len() as u64) as usize;
        source.read_exact(&mut new[..n])?;
        out.read_exact(&mut old[..n])?;
        if old[..n] != new[..n] {
            out.seek_relative(-(n as i64))?;
            out.write_all(&new[..n])?;
        }
        remaining -= n as u64;
    }
    let tail = size - out.stream_position()?;
    if std::io::copy(&mut source.take(tail), &mut out)? != tail {
        return Err(DbError("store changed during snapshot".into()));
    }
    out.set_len(size)?;
    Ok(())
}

// Even mode=ro can create SQLite sidecars. Immutable reads ignore pending WAL
// frames, so give SQLite a private copy when there are frames to replay.
fn snapshot_connection(
    store: &Store,
    force_copy: bool,
    previous: Option<tempfile::TempDir>,
) -> Result<SnapshotConnection, DbError> {
    let frames = store.key.wal.as_ref().is_some_and(|w| w.len > 0);
    let dir = (force_copy || frames).then(private_dir).transpose()?;
    let uri = if let Some(dir) = &dir {
        let db = dir.path().join("snapshot.db");
        let wal = dir.path().join("snapshot.db-wal");
        if let (Some(prev), Some(source), Some(stamp)) = (previous, &store.wal, &store.key.wal) {
            std::fs::rename(prev.path().join("snapshot.db"), &db)?;
            std::fs::rename(prev.path().join("snapshot.db-wal"), &wal)?;
            sync_wal(source, wal, stamp.len)?;
        } else {
            copy_snapshot(&store.db, db)?;
            if let Some(source) = &store.wal {
                copy_snapshot(source, wal)?;
            }
        }
        store.key.verify()?;
        dir.path().join("snapshot.db")
    } else {
        store.key.path.clone()
    };
    // macOS exposes temporary roots via /var or /tmp aliases. Resolve just
    // the directory so SQLite still enforces NOFOLLOW on the final file.
    #[cfg(unix)]
    let uri = {
        let name = uri
            .file_name()
            .ok_or_else(|| DbError("invalid database path".into()))?;
        let parent = uri
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        parent.canonicalize()?.join(name)
    };
    let path = uri
        .to_str()
        .ok_or_else(|| DbError("invalid database path".into()))?;
    let suffix = if dir.is_none() { "&immutable=1" } else { "" };
    let conn = Connection::open_with_flags(
        format!("file:{}?mode=ro{suffix}", uri_escape(path)),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NOFOLLOW
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|_| DbError("cannot open database".into()))?;
    conn.busy_timeout(Duration::from_secs(2))
        .map_err(|e| DbError(e.to_string()))?;
    Ok(SnapshotConnection { conn, _dir: dir })
}

fn uri_escape(path: &str) -> String {
    path.replace('%', "%25")
        .replace('?', "%3f")
        .replace('#', "%23")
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

// Cache only digests and redacted output. A title can change without
// updated_at moving, and token updates need not invalidate a title.
type Titles = HashMap<[u8; 32], Option<String>>;

fn query(conn: &Connection, titles: &mut Titles) -> Result<DbSnapshot, DbError> {
    let err = |e: rusqlite::Error| DbError(e.to_string());
    let present = table_columns(conn, "threads").map_err(err)?;
    if let Some(missing) = REQUIRED_COLUMNS.iter().find(|c| !present.contains(**c)) {
        return Err(DbError(format!("threads table missing column {missing}")));
    }
    let mut stmt = conn.prepare(&thread_select_sql(&present)).map_err(err)?;
    let mut next = Titles::new();
    let threads = stmt
        .query_map([], |r| {
            let created_s: i64 = r.get("created_at")?;
            let updated_s: i64 = r.get("updated_at")?;
            let source: Option<String> = r.get("source")?;
            let thread_source: Option<String> = r.get("thread_source")?;
            let spawn = source.as_deref().and_then(parse_spawn);
            Ok(ThreadRow {
                task_summary: r.get_ref("title")?.as_str().ok().and_then(|raw| {
                    let key: [u8; 32] = ring::digest::digest(&ring::digest::SHA256, raw.as_bytes())
                        .as_ref()
                        .try_into()
                        .unwrap();
                    next.entry(key)
                        .or_insert_with(|| {
                            titles
                                .remove(&key)
                                .unwrap_or_else(|| crate::task::title(raw))
                        })
                        .clone()
                }),
                id: r.get("id")?,
                rollout_path: r.get("rollout_path")?,
                created_ms: r
                    .get::<_, Option<i64>>("created_at_ms")?
                    .unwrap_or(created_s * 1000),
                updated_ms: r
                    .get::<_, Option<i64>>("updated_at_ms")?
                    .unwrap_or(updated_s * 1000),
                cwd: r.get::<_, Option<String>>("cwd")?.unwrap_or_default(),
                origin_key: r
                    .get_ref("git_origin_url")?
                    .as_str()
                    .ok()
                    .and_then(crate::naming::normalized_origin),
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
    *titles = next;
    Ok(DbSnapshot {
        threads,
        edges,
        goals: HashMap::new(),
    })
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
        assert!(selected.contains(&"title"));
        for bad in FORBIDDEN_COLUMNS {
            assert!(!selected.contains(bad), "{bad} selected in {sql}");
        }
    }

    #[test]
    fn missing_optional_columns_become_null() {
        let present: HashSet<String> = REQUIRED_COLUMNS.iter().map(|s| s.to_string()).collect();
        assert!(thread_select_sql(&present).contains("NULL AS model"));
        assert!(thread_select_sql(&present).contains("NULL AS git_origin_url"));
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_is_private() {
        use std::os::unix::fs::MetadataExt;
        let fixture =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/state_fixture.sqlite");
        let conn = snapshot_connection(&Store::open(&fixture).unwrap(), true, None).unwrap();
        let dir = conn._dir.as_ref().unwrap().path();
        assert_eq!(dir.metadata().unwrap().mode() & 0o777, 0o700);
        assert_eq!(
            dir.join("snapshot.db").metadata().unwrap().mode() & 0o777,
            0o600
        );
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
    fn unchanged_store_skips_copy_and_query_and_changes_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("store.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE t(n); INSERT INTO t VALUES(1)")
            .unwrap();
        let calls = std::cell::Cell::new(0);
        let cache = SnapshotCache::default();
        let read = || {
            cache
                .read(&path, |conn| {
                    calls.set(calls.get() + 1);
                    Ok(conn.query_row("SELECT sum(n) FROM t", [], |r| r.get::<_, i64>(0))?)
                })
                .unwrap()
        };

        let start = SNAPSHOTS.get();
        assert!(is_readable(&path));
        assert_eq!(SNAPSHOTS.get(), start);
        assert_eq!(read(), 1);
        assert_eq!(read(), 1);
        assert_eq!(calls.get(), 1);
        assert_eq!(SNAPSHOTS.get(), start + 1);
        writer.execute_batch("INSERT INTO t VALUES(2)").unwrap();
        assert_eq!(read(), 3);
        assert_eq!(SNAPSHOTS.get(), start + 2);
        writer.execute_batch("PRAGMA journal_mode=DELETE").unwrap();
        assert_eq!(read(), 3);
        writer.execute_batch("INSERT INTO t VALUES(4)").unwrap();
        assert_eq!(read(), 7);
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn wal_updates_reuse_private_base_and_invalidate_by_title_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
            CREATE TABLE threads(id, rollout_path, created_at, updated_at, cwd, title, tokens_used);
            INSERT INTO threads VALUES('a','p',1,1,'/', 'First task',1)",
            )
            .unwrap();
        let cache = CodexCache::default();
        let read = || cache.read(&path).unwrap().threads.remove(0);
        assert_eq!(read().task_summary.as_deref(), Some("First task"));
        #[cfg(unix)]
        let base_inode = || {
            use std::os::unix::fs::MetadataExt;
            cache
                .state
                .0
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .private
                .as_ref()
                .unwrap()
                .path()
                .join("snapshot.db")
                .metadata()
                .unwrap()
                .ino()
        };
        #[cfg(unix)]
        let original = base_inode();
        writer
            .execute_batch("UPDATE threads SET tokens_used=2")
            .unwrap();
        let row = read();
        assert_eq!(row.tokens_used, 2);
        assert_eq!(row.task_summary.as_deref(), Some("First task"));
        #[cfg(unix)]
        assert_eq!(base_inode(), original);
        writer
            .execute_batch("UPDATE threads SET title='Second task'")
            .unwrap();
        assert_eq!(read().task_summary.as_deref(), Some("Second task"));
        assert_eq!(cache.titles.lock().unwrap().len(), 1);
        writer
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE); UPDATE threads SET title=NULL")
            .unwrap();
        assert_eq!(read().task_summary, None);
        assert!(cache.titles.lock().unwrap().is_empty());
        writer.execute_batch("DELETE FROM threads").unwrap();
        assert!(cache.read(&path).unwrap().threads.is_empty());
    }

    #[test]
    fn wal_sync_handles_in_place_rewrites_growth_and_truncation() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("src");
        let dest = dir.path().join("dest");
        std::fs::write(&dest, vec![0; 50000]).unwrap();
        for size in [51000, 51000, 20000, 1] {
            let mut bytes = vec![1; size];
            bytes[0] = std::fs::read(&dest).unwrap()[0] + 1;
            std::fs::write(&source, &bytes).unwrap();
            sync_wal(&File::open(&source).unwrap(), dest.clone(), size as u64).unwrap();
            assert!(std::fs::read(&dest).unwrap() == bytes);
        }
    }

    #[test]
    fn state_and_goals_refresh_independently() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.db");
        let state = Connection::open(&path).unwrap();
        state.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE threads(id, rollout_path, created_at, updated_at, cwd)").unwrap();
        let goals = Connection::open(dir.path().join("goals_1.sqlite")).unwrap();
        goals.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE thread_goals(thread_id, objective); INSERT INTO thread_goals VALUES('a','First')").unwrap();
        let cache = CodexCache::default();
        let start = SNAPSHOTS.get();
        assert_eq!(cache.read(&path).unwrap().goals["a"], "First");
        assert_eq!(cache.read(&path).unwrap().goals["a"], "First");
        assert_eq!(SNAPSHOTS.get(), start + 2);
        goals
            .execute_batch("UPDATE thread_goals SET objective='Second'")
            .unwrap();
        assert_eq!(cache.read(&path).unwrap().goals["a"], "Second");
        assert_eq!(SNAPSHOTS.get(), start + 3);
        state
            .execute_batch("INSERT INTO threads VALUES('a','p',1,1,'/')")
            .unwrap();
        assert_eq!(cache.read(&path).unwrap().threads.len(), 1);
        assert_eq!(SNAPSHOTS.get(), start + 4);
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
