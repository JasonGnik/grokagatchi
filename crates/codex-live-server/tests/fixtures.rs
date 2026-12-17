use axum::body::Body;
use axum::http::Request;
use clap::Parser;
use codex_live_server::api::{router, AppState};
use codex_live_server::config::Config;
use codex_live_server::events::{ChangeTracker, FeedEvent};
use codex_live_server::source::codex::CodexSource;
use codex_live_server::source::{SessionSource, SnapshotRequest};
use codex_live_server::summary::build_summary;
use codex_live_types::{AgentState, Attention, Liveness, LogKind, Summary, TokenSource};
use http_body_util::BodyExt;
use std::fs;
use std::path::{Path, PathBuf};
use tower::ServiceExt;

/// 2026-12-04T21:50:00Z, a few seconds after the newest fixture event.
const NOW_MS: i64 = 1_796_421_000_000;
const PARENT: &str = "01a24301-848a-75a1-9547-28be382988ea";
const HELMHOLTZ: &str = "01a24303-4d2e-7c33-90f0-b5190ebe78c6";
const EPICURUS: &str = "01a24305-1863-7031-80cd-046b3a98fa0f";

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn source(proc_root: Option<PathBuf>, sessions: Option<PathBuf>) -> CodexSource {
    CodexSource {
        cache: Default::default(),
        rollouts: Default::default(),
        db_path: repo().join("fixtures/state_fixture.sqlite"),
        sessions_dir: sessions.unwrap_or_else(|| repo().join("fixtures/sessions")),
        workspace: PathBuf::from("/workspace"),
        runs_dir: PathBuf::from("/nonexistent/runs"),
        proc_root,
        bots: codex_live_server::naming::BotMap::defaults(),
    }
}

fn request() -> SnapshotRequest {
    SnapshotRequest {
        now_ms: NOW_MS,
        window_ms: 24 * 3_600_000,
        recent_ms: 600_000,
        idle_after_secs: 120,
        subagent_live_ms: 120_000,
    }
}

fn summarize(src: CodexSource) -> Summary {
    let sources: Vec<Box<dyn SessionSource>> = vec![Box::new(src)];
    build_summary(
        &sources,
        &request(),
        &codex_live_server::naming::BotMap::defaults(),
    )
}

/// Empty proc dir: process scan "works" but finds nothing (a box with no codex running).
fn empty_proc() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

/// Fake /proc with one `codex exec` holding the parent's rollout and Epicurus' writer lock.
#[cfg(unix)]
fn fake_proc() -> tempfile::TempDir {
    use std::os::unix::fs::symlink;
    let root = tempfile::tempdir().unwrap();
    let p = root.path().join("4242");
    fs::create_dir_all(p.join("fd")).unwrap();
    #[cfg(target_os = "linux")]
    fs::copy("/proc/self/status", p.join("status")).unwrap();
    fs::write(
        p.join("cmdline"),
        b"/home/box/.local/bin/codex\0exec\0--json\0-\0",
    )
    .unwrap();
    fs::write(
        p.join("stat"),
        "4242 (codex) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100000 0 0",
    )
    .unwrap();
    fs::write(root.path().join("uptime"), "1500.00 100.00").unwrap();
    symlink("/workspace/api-server/wt-live-tree", p.join("cwd")).unwrap();
    symlink(
        format!("/home/box/.codex/sessions/2026/12/04/rollout-2026-12-04T15-41-43-{PARENT}.jsonl"),
        p.join("fd/7"),
    )
    .unwrap();
    symlink(
        format!("/home/box/.codex/thread-writer-locks/{EPICURUS}.lock"),
        p.join("fd/8"),
    )
    .unwrap();
    root
}

fn agent<'a>(s: &'a Summary, id: &str) -> &'a codex_live_types::Agent {
    s.agents
        .iter()
        .find(|a| a.id == id)
        .unwrap_or_else(|| panic!("agent {id} missing"))
}

#[test]
fn fixtures_summary_counts_and_rate_limits() {
    let proc = empty_proc();
    let s = summarize(source(Some(proc.path().into()), None));
    assert_eq!(s.counts.threads_total, 12);
    assert_eq!(s.counts.agents, 12);
    assert_eq!(s.counts.live, 0);
    assert_eq!(s.counts.by_state.done, 12);
    assert_eq!(s.weekly_limit_percent, Some(94.0));
    let reset = s.weekly_reset_at.as_ref().unwrap();
    assert_eq!(reset.epoch, 4_070_908_800);
    assert_eq!(reset.iso, "2099-01-01T00:00:00Z");
    let rl = s
        .rate_limits
        .iter()
        .find(|r| r.provider == codex_live_types::Provider::Codex)
        .unwrap();
    assert_eq!(rl.observed_at, "2026-12-04T21:49:53.755Z");
    assert_eq!(rl.plan_type.as_deref(), Some("prolite"));
    assert!(rl.five_hour.is_none());
    assert!(s.sources[0].ok && s.sources[0].process_scan);
}

#[test]
fn legacy_threads_without_origins_use_folder_or_other() {
    let dir = tempfile::tempdir().unwrap();
    let mut src = source(Some(dir.path().into()), None);
    src.db_path = dir.path().join("legacy.sqlite");
    rusqlite::Connection::open(&src.db_path).unwrap().execute_batch(
        "CREATE TABLE threads (id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT);
         INSERT INTO threads VALUES
         ('plain', '', 1796420999, 1796420999, '/workspace/plain-folder/docs'),
         ('unknown', '', 1796420999, 1796420999, NULL);"
    ).unwrap();
    let s = summarize(src);
    assert_eq!(agent(&s, "plain").bot, "Plain Folder");
    assert_eq!(agent(&s, "unknown").bot, "Other");
}

#[test]
fn deleted_worktree_and_its_subagents_share_the_origin_project() {
    let dir = tempfile::tempdir().unwrap();
    let mut src = source(Some(dir.path().into()), None);
    let path = dir.path().join("state.sqlite");
    fs::copy(&src.db_path, &path).unwrap();
    src.db_path = path;
    let db = rusqlite::Connection::open(&src.db_path).unwrap();
    db.execute("UPDATE threads SET cwd='/workspace/gg-sidecar', git_origin_url='https://fake-user@example.invalid/team/grokagatchi.git?fake-query' WHERE id=?1", [PARENT]).unwrap();
    db.execute("UPDATE threads SET cwd='', git_origin_url='git@example.invalid:team/another-project.git' WHERE id=?1", [EPICURUS]).unwrap();
    drop(db);

    let plain = summarize(src.clone());
    for id in [PARENT, HELMHOLTZ, EPICURUS] {
        assert_eq!(agent(&plain, id).bot, "Grokagatchi");
    }
    let wire = serde_json::to_string(&plain).unwrap();
    assert!(!wire.contains("example.invalid") && !wire.contains("fake-query"));

    let file = dir.path().join("bots.json");
    fs::write(
        &file,
        r##"{"grokagatchi":{"name":"Project GG","color":"#abc"},"gg-*":"Scratch"}"##,
    )
    .unwrap();
    src.bots = codex_live_server::naming::BotMap::load(&file);
    let styled = summarize(src);
    for id in [PARENT, HELMHOLTZ, EPICURUS] {
        let a = agent(&styled, id);
        assert_eq!(a.bot, "Project GG");
        assert_eq!(a.color.as_deref(), Some("#abc"));
    }
}

#[test]
fn fixtures_subagent_tree() {
    let proc = empty_proc();
    let s = summarize(source(Some(proc.path().into()), None));
    let parent = agent(&s, PARENT);
    assert_eq!(parent.parent_id, None);
    assert_eq!(parent.nickname, None);
    let mut kids = parent.children.clone();
    kids.sort();
    assert_eq!(kids, vec![HELMHOLTZ.to_string(), EPICURUS.to_string()]);
    let epicurus = agent(&s, EPICURUS);
    assert_eq!(epicurus.parent_id.as_deref(), Some(PARENT));
    assert_eq!(epicurus.nickname.as_deref(), Some("Epicurus"));
    assert_eq!(epicurus.agent_path.as_deref(), Some("/root/verify"));
    assert_eq!(epicurus.depth, 1);
    assert_eq!(epicurus.tokens.total, 857_555);
    assert_eq!(agent(&s, HELMHOLTZ).tokens.total, 1_393_883);
    assert_eq!(epicurus.status, epicurus.state.as_status());
    assert!(!epicurus.plain_activity.is_empty());
    assert!(!epicurus.started_at.is_empty());
    let tops = s.agents.iter().filter(|a| a.parent_id.is_none()).count();
    assert_eq!(tops, 8);
}

#[test]
fn fixtures_tokens_and_names() {
    let proc = empty_proc();
    let s = summarize(source(Some(proc.path().into()), None));
    let p = agent(&s, PARENT);
    assert_eq!(p.bot, "Api Server");
    assert_eq!(p.worktree.as_deref(), Some("wt-live-tree"));
    assert_eq!(p.provider, codex_live_types::Provider::Codex);
    assert_eq!(p.model.as_deref(), Some("gpt-6.2-sol"));
    let t = &p.tokens;
    assert_eq!(t.source, TokenSource::Rollout);
    assert_eq!(t.cached_input, 4_751_872);
    assert_eq!(t.uncached_input, 4_848_383 - 4_751_872);
    assert_eq!(t.output, 14_938);
    assert_eq!(t.reasoning, 3_415);
    assert_eq!(t.total, 4_863_321);
    assert_eq!(t.context_window, Some(475_000));
    assert_eq!(t.last_turn_input, Some(109_112));
    assert_eq!(t.new_tokens, t.uncached_input + t.output);
    assert_ne!(t.new_tokens, t.total);
    assert_eq!(t.new_tokens + t.cached_input, t.total);
    assert!(!p.recent_log.is_empty() && p.recent_log.len() <= 20);
    assert_eq!(p.ended_at.as_deref(), Some("2026-12-04T21:49:53.755Z"));

    let db_only = agent(&s, "01a2424d-e934-7e50-bdf2-4af2ee348e53");
    assert_eq!(db_only.tokens.source, TokenSource::DbTotal);
    assert_eq!(db_only.tokens.total, 7_534_560);
    assert_eq!(db_only.tokens.new_tokens, 0);
    let none = agent(&s, "01a23e52-8d0c-72d2-9f99-6ddc463d4b3d");
    assert_eq!(none.bot, "Docs Bot");
    assert_eq!(none.tokens.source, TokenSource::None);
    assert_eq!(none.tokens.new_tokens, 0);
}

#[cfg(unix)]
#[test]
fn fd_liveness_from_fake_proc() {
    let proc = fake_proc();
    let s = summarize(source(Some(proc.path().into()), None));
    let p = agent(&s, PARENT);
    assert_eq!(p.liveness, Liveness::Live);
    assert_eq!(p.pid, Some(4242));
    assert_eq!(p.state, AgentState::Thinking);
    assert_eq!(p.ended_at, None);
    let e = agent(&s, EPICURUS);
    assert_eq!(e.liveness, Liveness::Live);
    assert_eq!(
        e.state,
        AgentState::Idle,
        "quiet 194s > 120s idle threshold"
    );
    assert_eq!(agent(&s, HELMHOLTZ).state, AgentState::Done);
    assert_eq!(s.processes.len(), 1);
    assert_eq!(s.processes[0].elapsed_secs, Some(500));
    assert_eq!(s.counts.live, 2);
}

#[cfg(unix)]
#[test]
fn live_worktree_stays_working_after_origin_grouping() {
    let proc = fake_proc();
    let dir = tempfile::tempdir().unwrap();
    let mut src = source(Some(proc.path().into()), Some(dir.path().into()));
    let db_path = dir.path().join("state.sqlite");
    fs::copy(&src.db_path, &db_path).unwrap();
    src.db_path = db_path;
    rusqlite::Connection::open(&src.db_path).unwrap().execute(
        "UPDATE threads SET git_origin_url='https://example.invalid/team/backend.git' WHERE id=?1",
        [PARENT],
    ).unwrap();
    let event = serde_json::json!({
        "timestamp": "2026-12-04T21:49:58.000Z", "type": "response_item",
        "payload": {"type": "function_call", "name": "shell", "arguments": "{}", "call_id": "c9"}
    });
    let rollout = dir
        .path()
        .join(format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl"));
    fs::write(rollout, format!("{event}\n")).unwrap();

    let summary = summarize(src);
    let parent = agent(&summary, PARENT);
    assert_eq!(parent.bot, "Backend");
    assert_eq!(agent(&summary, EPICURUS).bot, parent.bot);
    assert_eq!(parent.worktree.as_deref(), Some("wt-live-tree"));
    assert_eq!(parent.liveness, Liveness::Live);
    assert_eq!(parent.state, AgentState::Working);
    assert_eq!(parent.status, "working");
}

#[test]
fn no_proc_falls_back_to_recent_activity() {
    let s = summarize(source(None, None));
    assert!(!s.sources[0].process_scan);
    assert_eq!(agent(&s, PARENT).liveness, Liveness::Live);
    assert_eq!(agent(&s, EPICURUS).liveness, Liveness::Recent);
}

fn write_event(sessions: &Path, name: &str, payload: serde_json::Value) {
    let event = serde_json::json!({
        "timestamp": "2026-12-04T21:48:00.000Z", "type": "event_msg", "payload": payload
    });
    fs::write(sessions.join(name), format!("{event}\n")).unwrap();
}

#[test]
fn newest_rollout_wins_even_when_its_windows_expire() {
    let sessions = tempfile::tempdir().unwrap();
    let proc = empty_proc();
    let reset = NOW_MS / 1000;
    let event = |used, epoch| {
        serde_json::json!({
            "type": "token_count", "rate_limits": {
                "primary": {"window_minutes": 10080, "used_percent": used, "resets_at": epoch},
                "secondary": {"window_minutes": 300, "used_percent": 12, "resets_at": reset - 1}
            }
        })
    };
    let older = "rollout-2026-12-04T14-02-01-01a242a6-3db3-7423-a843-bb93a871a56f.jsonl";
    write_event(sessions.path(), older, event(20, reset + 3600));
    let snapshot = |now_ms| {
        let src = source(Some(proc.path().into()), Some(sessions.path().into()));
        build_summary(
            &[Box::new(src)],
            &SnapshotRequest {
                now_ms,
                ..request()
            },
            &codex_live_server::naming::BotMap::defaults(),
        )
    };
    assert_eq!(snapshot(NOW_MS).weekly_limit_percent, Some(20.0));
    let latest = serde_json::json!({
        "timestamp": "2026-12-04T21:49:00.000Z", "type": "event_msg", "payload": event(40, reset)
    });
    fs::write(
        sessions
            .path()
            .join(format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl")),
        format!("{latest}\n"),
    )
    .unwrap();
    let live = snapshot(NOW_MS - 1);
    assert_eq!(live.weekly_limit_percent, Some(40.0));
    assert_eq!(live.weekly_reset_at.as_ref().unwrap().epoch, reset);
    assert!(live.rate_limits[0].five_hour.is_none());
    let mut tracker = ChangeTracker::new(true);
    assert!(matches!(tracker.observe(live), Some(FeedEvent::Summary(_))));
    for now in [NOW_MS, NOW_MS + 1] {
        let expired = snapshot(now);
        assert_eq!(expired.weekly_limit_percent, None);
        assert_eq!(expired.weekly_reset_at, None);
        let row = &expired.rate_limits[0];
        assert_eq!(row.provider, codex_live_types::Provider::Codex);
        assert_eq!(row.observed_at, "2026-12-04T21:49:00.000Z");
        assert!(row.weekly.is_none());
        let change = tracker.observe(expired);
        if now == NOW_MS {
            let Some(FeedEvent::Delta(delta)) = change else {
                panic!("expected an expiry delta");
            };
            assert!(delta.weekly_limit_percent.is_none());
            assert!(delta.weekly_reset_at.is_none());
            assert!(delta.rate_limits[0].weekly.is_none());
        } else {
            assert!(change.is_none());
        }
    }
}

#[test]
fn ended_rollouts_distinguish_stops_from_failures() {
    let proc = empty_proc();
    let sessions = tempfile::tempdir().unwrap();
    let name = format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl");
    let summary = || {
        summarize(source(
            Some(proc.path().into()),
            Some(sessions.path().into()),
        ))
    };
    for reason in ["interrupted", "timeout", "killed"] {
        write_event(
            sessions.path(),
            &name,
            serde_json::json!({"type":"turn_aborted", "reason":reason}),
        );
        let s = summary();
        let run = agent(&s, PARENT);
        assert_eq!(run.state, AgentState::Stopped);
        assert_eq!(run.status, "stopped");
        assert_eq!(run.current_activity, "stopped");
        assert_eq!(run.plain_activity, "Stopped");
        assert_eq!(run.attention, Attention::None);
        assert_eq!(run.recent_log.last().unwrap().kind, LogKind::Aborted);
        assert_eq!(s.counts.by_state.stopped, 1);
        assert_eq!(s.counts.by_state.error, 0);
    }
    write_event(
        sessions.path(),
        &name,
        serde_json::json!({"type":"error", "message":"Test failure"}),
    );
    let s = summary();
    let run = agent(&s, PARENT);
    assert_eq!(run.state, AgentState::Error);
    assert_eq!(run.attention, Attention::Error);
    assert_eq!(s.counts.by_state.error, 1);
    assert_eq!(s.counts.by_state.stopped, 0);
}

#[cfg(unix)]
#[test]
fn pending_tool_call_makes_agent_working_end_to_end() {
    let sessions = tempfile::tempdir().unwrap();
    let name = format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl");
    let mut body = fs::read_to_string(repo().join("fixtures/sessions").join(&name)).unwrap();
    let args = serde_json::json!({"command": ["bash", "-lc", "GITHUB_TOKEN=abc123 cargo test --workspace"]}).to_string();
    body.push_str(&serde_json::json!({"timestamp": "2026-12-04T21:49:58.000Z", "type": "response_item",
        "payload": {"type": "function_call", "name": "shell", "arguments": args, "call_id": "call_1"}}).to_string());
    body.push('\n');
    fs::write(sessions.path().join(&name), body).unwrap();

    let older = "rollout-2026-12-04T14-02-01-01a242a6-3db3-7423-a843-bb93a871a56f.jsonl";
    write_event(
        sessions.path(),
        older,
        serde_json::json!({"type":"turn_aborted", "reason":"interrupted"}),
    );
    let proc = fake_proc();
    let s = summarize(source(
        Some(proc.path().into()),
        Some(sessions.path().into()),
    ));
    let p = agent(&s, PARENT);
    let stopped = s
        .agents
        .iter()
        .find(|a| a.state == AgentState::Stopped)
        .unwrap();
    assert_eq!(stopped.bot, p.bot);
    assert!(stopped.last_activity_ms < p.last_activity_ms);
    let counts = &serde_json::to_value(&s).unwrap()["counts"]["by_state"];
    assert_eq!(counts["working"], 1);
    assert_eq!(counts["stopped"], 1);
    assert_eq!(counts["error"], 0);
    assert_eq!(p.state, AgentState::Working);
    assert_eq!(p.current_activity, "Ran cargo test --workspace");
    assert_eq!(p.plain_activity, "Running tests");
    assert!(p.steps.is_empty());
    assert_eq!(p.attention, codex_live_types::Attention::None);
    let last = p.recent_log.last().unwrap();
    assert_eq!(last.kind, codex_live_types::LogKind::Run);
    assert_eq!(last.text, "Ran cargo test --workspace");
    assert!(!last.text.contains("shell:"));
    assert!(!last.text.contains("GITHUB"));
    assert!(!serde_json::to_string(&s).unwrap().contains("abc123"));
}

#[cfg(unix)]
#[test]
fn output_never_contains_forbidden_fields() {
    let proc = fake_proc();
    let json = serde_json::to_string(&summarize(source(Some(proc.path().into()), None))).unwrap();
    for needle in [
        "first_user_message",
        "\"title\"",
        "\"preview\"",
        "creator_",
        "auth.json",
        "sk-",
        "Bearer ",
    ] {
        assert!(!json.contains(needle), "found {needle}");
    }
}

fn http_state(proc_root: &Path) -> AppState {
    let mut cfg = Config::parse_from(["codex-live-server"]);
    cfg.now_ms = Some(NOW_MS);
    cfg.events_interval_ms = 250;
    let src = source(Some(proc_root.into()), None);
    AppState::new(cfg, vec![Box::new(src)])
}

fn loopback(uri: &str) -> Request<Body> {
    Request::get(uri)
        .header("host", "127.0.0.1")
        .body(Body::empty())
        .unwrap()
}

async fn get(state: AppState, uri: &str) -> (u16, String, String) {
    let resp = router(state).oneshot(loopback(uri)).await.unwrap();
    let status = resp.status().as_u16();
    let ctype = resp
        .headers()
        .get("content-type")
        .map(|v| v.to_str().unwrap().to_string())
        .unwrap_or_default();
    if ctype.starts_with("text/event-stream") {
        let mut body = resp.into_body();
        let frame = body.frame().await.unwrap().unwrap();
        let chunk = String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap();
        return (status, ctype, chunk);
    }
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, ctype, String::from_utf8(bytes.to_vec()).unwrap())
}

#[tokio::test]
async fn health_distinguishes_missing_codex_inputs_from_a_broken_index() {
    let tmp = empty_proc();
    let home = tmp.path().join("missing");
    let mut src = source(Some(tmp.path().into()), Some(home.join("sessions")));
    src.db_path = home.join("state_5.sqlite");
    let check = || async {
        let state = AppState::new(Config::parse_from(["server"]), vec![Box::new(src.clone())]);
        let (_, _, body) = get(state, "/health").await;
        serde_json::from_str::<codex_live_types::Health>(&body).unwrap()
    };
    let h = check().await;
    assert!(h.ok && !h.db_readable && !h.sessions_dir);
    assert!(h.warnings[0].contains("Start a Codex session"));
    fs::create_dir_all(&src.sessions_dir).unwrap();
    let h = check().await;
    assert!(h.ok && !h.db_readable && h.sessions_dir);
    fs::write(&src.db_path, "invalid").unwrap();
    let h = check().await;
    assert!(!h.ok && !h.db_readable);
    assert!(h.warnings[0].contains("Cannot read"));
}

#[tokio::test]
async fn health_counts_only_sources_that_scan_processes() {
    use codex_live_server::source::opencode::OpenCodeSource;

    let proc = empty_proc();
    for available in [true, false] {
        let codex = source(available.then(|| proc.path().into()), None);
        let opencode = OpenCodeSource {
            cache: Default::default(),
            db_path: proc.path().join("opencode.db"),
            workspace: codex.workspace.clone(),
            bots: codex.bots.clone(),
        };
        assert!(opencode.health().present);
        let state = AppState::new(
            Config::parse_from(["server"]),
            vec![Box::new(codex), Box::new(opencode)],
        );
        let (_, _, body) = get(state, "/health").await;
        let health: codex_live_types::Health = serde_json::from_str(&body).unwrap();
        assert_eq!(health.process_scan, available);
    }
}

#[tokio::test]
async fn http_health_summary_and_events() {
    let proc = empty_proc();
    let (status, _, body) = get(http_state(proc.path()), "/health").await;
    assert_eq!(status, 200);
    let health: codex_live_types::Health = serde_json::from_str(&body).unwrap();
    assert!(health.ok && health.db_readable && health.sessions_dir);

    let (status, _, body) = get(http_state(proc.path()), "/summary?window_hours=6").await;
    assert_eq!(status, 200);
    let summary: Summary = serde_json::from_str(&body).unwrap();
    assert!(
        summary.agents.len() < 12,
        "window_hours query param narrows the window"
    );

    let (status, ctype, chunk) = get(http_state(proc.path()), "/events").await;
    assert_eq!(status, 200);
    assert!(ctype.starts_with("text/event-stream"));
    assert!(chunk.starts_with("event: summary\ndata: {"), "{chunk}");
    let data = chunk.trim_start_matches("event: summary\ndata: ").trim();
    let _: Summary = serde_json::from_str(data).unwrap();
}

#[tokio::test]
async fn active_query_keeps_the_live_tree_and_the_weekly_limit() {
    let proc = empty_proc();
    let state = http_state(proc.path());
    let (_, _, full_body) = get(state.clone(), "/summary").await;
    let full: Summary = serde_json::from_str(&full_body).unwrap();
    let (_, _, body) = get(state.clone(), "/summary?active=true").await;
    let active: Summary = serde_json::from_str(&body).unwrap();
    let mut ids: Vec<_> = active.agents.iter().map(|a| a.id.as_str()).collect();
    ids.sort_unstable();
    let mut want = vec![PARENT, HELMHOLTZ, EPICURUS];
    want.sort_unstable();
    assert_eq!(ids, want, "fresh parent, its children, and nobody stale");
    assert!(full.agents.len() > active.agents.len());
    assert!(full.agents.iter().any(|a| a.bot == "Docs Bot"));
    assert!(active.agents.iter().all(|a| a.bot != "Docs Bot"));
    assert_eq!(active.weekly_limit_percent, full.weekly_limit_percent);
    assert!(active.weekly_limit_percent.is_some());
    assert_eq!(active.counts.threads_total, full.counts.threads_total);
    assert_eq!(active.counts.agents as usize, active.agents.len());
    assert_eq!(active.rate_limits, full.rate_limits);

    let (_, _, chunk) = get(state, "/events?active=true").await;
    let data = chunk.trim_start_matches("event: summary\ndata: ").trim();
    let streamed: Summary = serde_json::from_str(data).unwrap();
    assert_eq!(streamed.agents.len(), active.agents.len());
}

#[cfg(unix)]
async fn next_frame(body: &mut Body, wait: std::time::Duration) -> Option<String> {
    let frame = tokio::time::timeout(wait, body.frame()).await.ok()??.ok()?;
    Some(String::from_utf8(frame.into_data().ok()?.to_vec()).unwrap())
}

#[cfg(unix)]
async fn sse_only_sends_on_change(query: &str, change_event: &str) -> String {
    use std::time::{Duration, Instant};
    let sessions = tempfile::tempdir().unwrap();
    for f in fs::read_dir(repo().join("fixtures/sessions")).unwrap() {
        let f = f.unwrap().path();
        fs::copy(&f, sessions.path().join(f.file_name().unwrap())).unwrap();
    }
    let proc = fake_proc();
    let mut cfg = Config::parse_from(["codex-live-server"]);
    cfg.now_ms = Some(NOW_MS);
    cfg.events_interval_ms = 250;
    cfg.events_keepalive_secs = 1;
    let src = source(Some(proc.path().into()), Some(sessions.path().into()));
    let state = AppState::new(cfg, vec![Box::new(src)]);
    let resp = router(state)
        .oneshot(loopback(&format!("/events{query}")))
        .await
        .unwrap();
    let mut body = resp.into_body();

    let first = next_frame(&mut body, Duration::from_secs(2)).await.unwrap();
    assert!(first.starts_with("event: summary\n"), "{first}");

    // Nothing changes on disk: ~10 polls must produce only keepalive comments.
    let quiet_until = Instant::now() + Duration::from_millis(2600);
    let mut keepalives = 0;
    while let Some(frame) = next_frame(
        &mut body,
        quiet_until.saturating_duration_since(Instant::now()),
    )
    .await
    {
        assert_eq!(frame, ": keepalive\n\n", "unexpected frame while unchanged");
        keepalives += 1;
    }
    assert!(
        keepalives >= 2,
        "expected keepalive comments, got {keepalives}"
    );

    let rollout = sessions
        .path()
        .join(format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl"));
    let mut text = fs::read_to_string(&rollout).unwrap();
    text.push_str(&serde_json::json!({"timestamp": "2026-12-04T21:49:58.000Z", "type": "response_item",
        "payload": {"type": "function_call", "name": "shell", "arguments": "{\"command\":[\"cargo\",\"test\"]}", "call_id": "c9"}}).to_string());
    text.push('\n');
    // Replace the rollout in one step. A truncate-then-write can be observed mid-update
    // and emit a second summary before the new line is complete.
    let tmp = sessions.path().join(format!(".{PARENT}.rollout.tmp"));
    fs::write(&tmp, text).unwrap();
    fs::rename(&tmp, &rollout).unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let frame = next_frame(
            &mut body,
            deadline.saturating_duration_since(Instant::now()),
        )
        .await
        .expect("no event after the rollout changed");
        if frame.starts_with(':') {
            continue;
        }
        let prefix = format!("event: {change_event}\ndata: ");
        assert!(frame.starts_with(&prefix), "{frame}");
        // Exactly one event per change: the next frames are keepalives again.
        if let Some(after) = next_frame(&mut body, Duration::from_millis(1200)).await {
            assert_eq!(after, ": keepalive\n\n");
        }
        return frame[prefix.len()..].trim().to_string();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn events_full_mode_sends_only_on_change() {
    let data = sse_only_sends_on_change("", "summary").await;
    let s: Summary = serde_json::from_str(&data).unwrap();
    assert_eq!(agent(&s, PARENT).state, AgentState::Working);
    assert_eq!(s.agents.len(), 12);
}

#[cfg(unix)]
#[tokio::test]
async fn events_delta_mode_sends_only_changed_agents() {
    let data = sse_only_sends_on_change("?delta=true", "delta").await;
    let d: codex_live_types::SummaryDelta = serde_json::from_str(&data).unwrap();
    assert_eq!(d.upserted.len(), 1);
    assert_eq!(d.upserted[0].id, PARENT);
    assert_eq!(d.upserted[0].state, AgentState::Working);
    assert!(d.removed.is_empty());
    assert_eq!(d.counts.by_state.working, 1);
}

#[test]
fn committed_samples_are_current() {
    let proc = empty_proc();
    let empty = (
        "samples/summary.fixtures.json",
        summarize(source(Some(proc.path().into()), None)),
    );
    #[cfg(unix)]
    let samples = {
        let live = fake_proc();
        vec![
            empty,
            (
                "samples/summary.fixtures-live.json",
                summarize(source(Some(live.path().into()), None)),
            ),
        ]
    };
    #[cfg(not(unix))]
    let samples = vec![empty];
    for (rel, summary) in samples {
        let path = repo().join(rel);
        let generated = serde_json::to_string_pretty(&summary).unwrap() + "\n";
        if std::env::var_os("UPDATE_SAMPLES").is_some() {
            fs::write(&path, &generated).unwrap();
            continue;
        }
        // Git may check the sample out with CRLF on Windows. The bytes on disk in git are LF.
        let committed = fs::read_to_string(&path)
            .unwrap_or_default()
            .replace("\r\n", "\n");
        assert_eq!(
            committed, generated,
            "{rel} is stale; run `UPDATE_SAMPLES=1 cargo test`"
        );
    }
}

#[tokio::test]
async fn summary_shows_actions_without_outputs_or_credentials() {
    use serde_json::json;
    let sessions = tempfile::tempdir().unwrap();
    let name = format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl");
    let mut body = fs::read_to_string(repo().join("fixtures/sessions").join(&name)).unwrap();
    let shell = |cmd: &str| json!({"type":"function_call","name":"exec_command","arguments":json!({"cmd":cmd}).to_string()});
    for payload in [
        shell("cd app && npm run build -- --password HIDDEN1"),
        shell("API_KEY=HIDDEN2 git -C /workspace status"),
        shell("cargo test -- --token HIDDEN3"),
        json!({"type":"function_call_output","output":"Bearer HIDDEN4"}),
        json!({"type":"custom_tool_call","name":"apply_patch","input":"*** Update File: src/panel.ts\n+HIDDEN5"}),
        json!({"type":"function_call","name":"read_file","arguments":json!({"path":"/tmp/.codex/auth.json"}).to_string()}),
        json!({"type":"message","role":"user","content":[{"type":"text","text":"HIDDEN6"}]}),
        json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":"Tests passed. password: HIDDEN7"}]}),
    ] {
        body.push_str(&json!({"timestamp":"2026-12-04T21:49:58.000Z","type":"response_item","payload":payload}).to_string());
        body.push('\n');
    }
    for message in [
        "Bearer HIDDEN8",
        "password='HIDDEN9 with spaces'",
        "-----BEGIN PRIVATE KEY-----\nHIDDEN10",
        "MY_SECRET=HIDDEN11",
        "sk-proj-HIDDEN12",
        "ghp_HIDDEN13",
        "/tmp/.env.local",
    ] {
        body.push_str(&json!({"timestamp":"2026-12-04T21:49:59.000Z","type":"event_msg","payload":{"type":"stream_error","message":message}}).to_string());
        body.push('\n');
    }
    fs::write(sessions.path().join(name), body).unwrap();
    let mut cfg = Config::parse_from(["codex-live-server"]);
    cfg.now_ms = Some(NOW_MS);
    let proc = empty_proc();
    let src = source(Some(proc.path().into()), Some(sessions.path().into()));
    let (status, _, wire) = get(AppState::new(cfg, vec![Box::new(src)]), "/summary").await;
    assert_eq!(status, 200);
    let summary: Summary = serde_json::from_str(&wire).unwrap();
    let log = &agent(&summary, PARENT).recent_log;
    for action in [
        "Ran npm run build",
        "Ran git -C /workspace status",
        "Ran cargo test",
        "panel.ts",
        "Tests passed",
    ] {
        assert!(
            log.iter().any(|line| line.text.contains(action)),
            "missing {action}: {log:?}"
        );
    }
    for forbidden in ["HIDDEN", "auth.json", ".env.local", "PRIVATE KEY"] {
        assert!(!wire.contains(forbidden), "leaked {forbidden}");
    }
}

#[test]
fn only_sanitized_thread_goals_enter_task_summaries() {
    let proc = empty_proc();
    let tmp = tempfile::tempdir().unwrap();
    let mut src = source(Some(proc.path().into()), None);
    let db = tmp.path().join("threads.sqlite");
    fs::copy(&src.db_path, &db).unwrap();
    src.db_path = db.clone();
    let conn = rusqlite::Connection::open(db).unwrap();
    let hostile = [
        "You are implementing task 42 (search form) in /workspace/sample-app. PRIVATE_PROSE_CANARY",
        "API_KEY=HIDDEN_VALUE",
        "Bearer HIDDEN_TOKEN",
        "ghp_HIDDEN_ACCOUNT",
        "sk-proj-HIDDEN_CREDENTIAL",
        "/tmp/private/.codex/auth.json",
    ]
    .join(" ");
    conn.execute("UPDATE threads SET title = ?1", [&hostile])
        .unwrap();
    drop(conn);
    let changed = summarize(src);
    let wire = serde_json::to_string(&changed).unwrap();
    assert!(!changed.agents.is_empty());
    assert!(
        !wire.contains("PRIVATE_PROSE_CANARY")
            && !wire.contains("HIDDEN")
            && !wire.contains("auth.json")
    );
    for run in changed.agents {
        let label = run.task_summary.unwrap();
        assert_eq!(label, "task 42 (search form)");
    }
}

#[tokio::test]
async fn delta_stream_supports_legacy_and_current_desktops() {
    let proc = empty_proc();
    for (url, version) in [
        ("/events?delta=true", 5),
        ("/events?delta=true&schema=6", 6),
    ] {
        let (_, _, chunk) = get(http_state(proc.path()), url).await;
        let s: Summary =
            serde_json::from_str(chunk.split_once("data: ").unwrap().1.trim()).unwrap();
        assert_eq!(s.schema_version, version);
        assert!(s.agents.iter().all(|a| a.task_summary.is_some()));
    }
}

#[test]
fn untitled_subagent_uses_its_latest_concrete_action() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let mut src = source(None, Some(dir.path().into()));
    let db = dir.path().join("threads.sqlite");
    fs::copy(&src.db_path, &db).unwrap();
    src.db_path = db.clone();
    let name = format!("rollout-2026-12-04T15-41-43-{EPICURUS}.jsonl");
    let conn = rusqlite::Connection::open(db).unwrap();
    conn.execute(
        "UPDATE threads SET title = '', rollout_path = ?1 WHERE id = ?2",
        [&name, EPICURUS],
    )
    .unwrap();
    drop(conn);
    let mut events = String::new();
    for (name, args) in [
        (
            "shell",
            json!({"command":["bash","-lc","cd /workspace/project && cargo test -p codex-live-server"]}),
        ),
        (
            "exec_command",
            json!({"cmd":"git push origin feat/live-tree"}),
        ),
        ("read_file", json!({"path":"src/summary.rs"})),
        (
            "grep",
            json!({"pattern":"friends_authorize","path":"/workspace/project/app/src"}),
        ),
        (
            "spawn_agent",
            json!({"nickname":"Ada","message":"PRIVATE_PROMPT"}),
        ),
        ("edit", json!({"files":["src/rollout.rs","src/phrase.rs"]})),
    ] {
        events.push_str(&json!({"timestamp":"2026-12-04T21:49:58.000Z","type":"response_item","payload":{"type":"function_call","name":name,"arguments":args.to_string()}}).to_string());
        events.push('\n');
    }
    fs::write(dir.path().join(name), events).unwrap();
    let summary = summarize(src);
    let child = agent(&summary, EPICURUS);
    assert_eq!(
        child.task_summary.as_deref(),
        Some("Edited rollout.rs, phrase.rs")
    );
    assert_eq!(
        child
            .recent_log
            .iter()
            .map(|l| l.text.as_str())
            .collect::<Vec<_>>(),
        [
            "Ran cargo test -p codex-live-server",
            "Ran git push origin feat/live-tree",
            "Read summary.rs",
            "Searched for \"friends_authorize\" in app/src",
            "Spawned Ada",
            "Edited rollout.rs, phrase.rs",
        ]
    );
    assert!(!serde_json::to_string(child)
        .unwrap()
        .contains("PRIVATE_PROMPT"));
}

#[cfg(unix)]
#[test]
fn local_home_without_proc_reads_sessions_and_prefers_the_named_file() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("Users/example");
    let codex = home.join(".codex");
    let sessions = codex.join("sessions");
    fs::create_dir_all(&sessions).unwrap();
    let db = codex.join("state_5.sqlite");
    fs::copy(repo().join("fixtures/state_fixture.sqlite"), &db).unwrap();
    let conn = rusqlite::Connection::open(&db).unwrap();
    conn.execute(
        "UPDATE threads SET cwd=replace(cwd, '/workspace/', '/Users/example/code/')",
        [],
    )
    .unwrap();
    drop(conn);
    for entry in fs::read_dir(repo().join("fixtures/sessions")).unwrap() {
        let file = entry.unwrap();
        if file.path().is_file() {
            fs::copy(file.path(), sessions.join(file.file_name())).unwrap();
        }
    }
    let names = tmp.path().join("names.json");
    fs::write(&names, r#"{"api-server":"Backend"}"#).unwrap();
    let mut bin = std::process::Command::new(env!("CARGO_BIN_EXE_codex-live-server"));
    bin.env_clear()
        .env("HOME", &home)
        .env("WORKSPACE", "/Users/example/code")
        .env("PROC_ROOT", tmp.path().join("missing"))
        .env("RUNS_DIR", tmp.path().join("runs"))
        .env("NOW_MS", NOW_MS.to_string())
        .env("CODEX_CLOUD", "off")
        .arg("--once");
    for expected in ["Api Server", "Inline", "Backend"] {
        if expected == "Inline" {
            bin.env("BOT_MAP", "api-server=Inline");
        }
        if expected == "Backend" {
            bin.env("GROKAGATCHI_BOTS", &names);
        }
        let output = bin.output().unwrap();
        assert!(output.status.success());
        let summary: Summary = serde_json::from_slice(&output.stdout).unwrap();
        assert!(summary.agents.iter().any(|a| a.bot == expected
            && a.liveness == Liveness::Live
            && !a.recent_log.is_empty()));
    }
}

fn glance_rollout(dir: &Path, payloads: &[serde_json::Value]) {
    let lines = payloads
        .iter()
        .map(|payload| {
            let kind = if payload["type"] == "function_call" {
                "response_item"
            } else {
                "event_msg"
            };
            serde_json::json!({"type":kind,"timestamp":"2026-12-04T21:49:59Z","payload":payload})
                .to_string()
        })
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(
        dir.join(format!("rollout-2026-12-04T15-41-43-{PARENT}.jsonl")),
        lines,
    )
    .unwrap();
}

#[test]
fn commentary_keeps_its_time_while_file_activity_changes() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let note = json!({"type":"item_completed","completed_at_ms":NOW_MS-600_000,"item":{
        "type":"AgentMessage","phase":"commentary","content":[{"type":"Text","text":"Checking   /workspace/demo/feed.rs\nwith sk-testFAKE123. Testing next."}]}});
    let answer = json!({"type":"item_completed","item":{"type":"AgentMessage","phase":"final_answer",
        "content":[{"type":"Text","text":"Discard final."}]}});
    let edit = json!({"type":"item_completed","item":{"type":"FileChange","changes":{
        "/workspace/demo/feed.rs":{"type":"update","unified_diff":"Discard diff","move_path":null}}}});
    glance_rollout(dir.path(), &[note, answer, edit]);
    let s = summarize(source(None, Some(dir.path().into())));
    let row = agent(&s, PARENT);
    let wire = json!(row);
    assert_eq!(
        wire["note"],
        json!({"text":"Checking feed.rs with [REDACTED]. Testing next.","at_ms":NOW_MS-600_000})
    );
    assert_eq!(
        wire["progress"],
        json!({"kind":"elapsed","started_at_ms":codex_live_server::time::parse_iso_ms(&row.started_at).unwrap()})
    );
    assert_eq!(row.plain_activity, "Editing feed.rs");
    for forbidden in ["Discard", "sk-test", "/workspace/demo"] {
        assert!(!wire.to_string().contains(forbidden));
    }
}

#[test]
fn helper_progress_survives_a_partial_rollout_tail_and_child_exit() {
    use codex_live_server::rollout::TAIL_BYTES;
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let mut src = source(None, Some(dir.path().into()));
    src.db_path = dir.path().join("state_5.sqlite");
    let db = rusqlite::Connection::open(&src.db_path).unwrap();
    db.execute_batch(
        "CREATE TABLE threads(id TEXT, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, cwd TEXT);
         CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);",
    ).unwrap();
    let event = |payload| {
        json!({"type":"event_msg","timestamp":"2026-12-04T21:49:59Z","payload":payload}).to_string()
    };
    let start = |id| {
        event(json!({"type":"item_completed","item":{
        "type":"SubAgentActivity","kind":"started","agent_thread_id":id}}))
    };
    let padding = event(json!({"type":"ignored","data":"x".repeat(TAIL_BYTES as usize)}));
    let parent = [start("a"), start("b"), padding, start("c")].join("\n");
    for (id, body) in [
        ("parent", parent.clone()),
        ("a", event(json!({"type":"task_complete"}))),
        ("b", event(json!({"type":"turn_aborted"}))),
        ("c", event(json!({"type":"task_started"}))),
    ] {
        let name = format!("rollout-{id}.jsonl");
        fs::write(dir.path().join(&name), body).unwrap();
        db.execute(
            "INSERT INTO threads VALUES (?1, ?2, ?3, ?3, '/workspace/demo')",
            rusqlite::params![id, name, NOW_MS / 1000],
        )
        .unwrap();
        if id != "parent" {
            db.execute("INSERT INTO thread_spawn_edges VALUES ('parent', ?1)", [id])
                .unwrap();
        }
    }
    let check = |done| {
        let summary = summarize(src.clone());
        let row = agent(&summary, "parent");
        assert_eq!(row.children.len(), 3);
        assert_eq!(
            json!(row.progress),
            json!({"kind":"helpers","done":done,"total":3})
        );
    };
    check(2);
    fs::write(
        dir.path().join("rollout-c.jsonl"),
        event(json!({"type":"task_complete"})),
    )
    .unwrap();
    check(3);
    // A new turn clears the parent's observations, but the same children remain.
    fs::write(
        dir.path().join("rollout-parent.jsonl"),
        format!("{parent}\n{}", event(json!({"type":"turn_started"}))),
    )
    .unwrap();
    check(3);
}

#[test]
fn distinct_helpers_yield_to_plans_and_terminal_events() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let read = |items: &[_]| {
        glance_rollout(dir.path(), items);
        summarize(source(None, Some(dir.path().into())))
    };
    let helper = |id: &str, kind: &str| {
        json!({"type":"item_completed","item":{
        "type":"SubAgentActivity","id":"demo","kind":kind,"agent_thread_id":id,"agent_path":"/root/verifier",
        "model":null,"reasoning_effort":null}})
    };
    let mut items = vec![
        helper(EPICURUS, "started"),
        helper(HELMHOLTZ, "started"),
        helper("00000000-0000-4000-8000-000000000001", "started"),
        helper(EPICURUS, "completed"),
        helper(EPICURUS, "completed"),
        helper(HELMHOLTZ, "completed"),
    ];
    let s = read(&items);
    let parent = agent(&s, PARENT);
    assert_eq!(
        json!(parent.progress),
        json!({"kind":"helpers","done":2,"total":3})
    );
    assert_eq!(parent.plain_activity, "Waiting for subagents");
    let child = agent(&s, EPICURUS);
    assert_eq!(child.goal.as_deref(), Some("verifier"));
    assert_eq!(json!(child.goal_source), "helper_task");
    items.push(json!({"type":"function_call","name":"update_plan","arguments":json!({"plan":[
        {"step":"Read","status":"completed"},{"step":"Test","status":"in_progress"}]}).to_string()}));
    assert_eq!(
        json!(agent(&read(&items), PARENT).progress),
        json!({"kind":"steps","done":1,"total":2,"current":"Test"})
    );
    items.push(json!({"type":"task_complete","last_agent_message":"Updated /workspace/demo/feed.rs. Discard this."}));
    assert_eq!(
        json!(agent(&read(&items), PARENT).progress),
        json!({"kind":"finished","summary":"Updated feed.rs."})
    );
    items.push(json!({"type":"turn_aborted","reason":"interrupted"}));
    let s = read(&items);
    assert_eq!(json!(agent(&s, PARENT).progress), json!({"kind":"stopped"}));
    assert_eq!(agent(&s, PARENT).plain_activity, "Stopped");
}

#[test]
fn dead_turn_does_not_inherit_an_earlier_completion() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let proc = empty_proc();
    glance_rollout(
        dir.path(),
        &[
            json!({"type":"task_complete","last_agent_message":"Old."}),
            json!({"type":"turn_started"}),
            json!({"type":"agent_reasoning"}),
        ],
    );
    let s = summarize(source(Some(proc.path().into()), Some(dir.path().into())));
    let row = agent(&s, PARENT);
    assert_eq!(json!(row.progress), json!({"kind":"stopped"}));
    assert_eq!(row.plain_activity, "Stopped");
}

#[test]
fn goals_are_explicit_read_only_and_take_priority_over_helper_names() {
    use rusqlite::Connection;
    let dir = tempfile::tempdir().unwrap();
    let mut src = source(None, Some(dir.path().into()));
    let db = dir.path().join("state_5.sqlite");
    fs::copy(&src.db_path, &db).unwrap();
    src.db_path = db.clone();
    Connection::open(&db)
        .unwrap()
        .execute(
            "UPDATE threads SET title='Demo title', first_user_message='Discard prompt'",
            [],
        )
        .unwrap();
    let goals = dir.path().join("goals_1.sqlite");
    let check = || {
        let s = summarize(src.clone());
        assert!(s.sources[0].ok);
        assert!(agent(&s, PARENT).goal.is_none());
        assert!(agent(&s, PARENT).goal_source.is_none());
    };
    check();
    assert!(!goals.exists());
    let conn = Connection::open(&goals).unwrap();
    check();
    conn.execute_batch(
        "CREATE TABLE thread_goals(thread_id TEXT PRIMARY KEY,objective TEXT,status TEXT)",
    )
    .unwrap();
    conn.execute("INSERT INTO thread_goals VALUES (?1,'Review /workspace/demo/feed.rs with sk-testFAKE. Discard this.','active')",[EPICURUS]).unwrap();
    drop(conn);
    let before = fs::read(&goals).unwrap();
    let s = summarize(src);
    let row = agent(&s, EPICURUS);
    assert_eq!(row.goal.as_deref(), Some("Review feed.rs with [REDACTED]."));
    assert_eq!(serde_json::json!(row.goal_source), "codex_goal");
    assert_eq!(fs::read(goals).unwrap(), before);
    assert!(!serde_json::to_string(&s).unwrap().contains("Discard"));
}

#[test]
fn claude_links_task_descriptions_and_reports_current_and_final_text() {
    use codex_live_server::source::claude::ClaudeSource;
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("projects/demo");
    let children = project.join("root/subagents");
    fs::create_dir_all(&children).unwrap();
    let event = |content, ts: &str| {
        json!({"type":"assistant","sessionId":"root","cwd":"/workspace/demo","timestamp":ts,"message":{"content":content}}).to_string()
    };
    let tasks = event(
        json!([
            {"type":"text","text":"Starting."},
            {"type":"tool_use","name":"Agent","id":"a","input":{"description":"Other job","prompt":"Discard"}},
            {"type":"tool_use","name":"Task","id":"b","input":{"description":"Check /workspace/demo/feed.rs. Discard.","prompt":"Discard","subagent_type":"demo"}}
        ]),
        "2026-12-04T21:49:30Z",
    );
    let plan = event(
        json!([{"type":"tool_use","name":"TodoWrite","input":{"todos":[
        {"content":"One","status":"completed"},{"content":"Two","status":"completed"},
        {"content":"Three","status":"in_progress","activeForm":"Testing /workspace/demo/feed.rs"},
        {"content":"Four","status":"pending"}]}}]),
        "2026-12-04T21:49:59Z",
    );
    fs::write(project.join("root.jsonl"), format!("{tasks}\n{plan}")).unwrap();
    fs::write(
        children.join("agent-demo.meta.json"),
        r#"{"toolUseId":"b","agentType":"demo"}"#,
    )
    .unwrap();
    fs::write(children.join("agent-demo.jsonl"),r#"{"type":"assistant","sessionId":"root","cwd":"/workspace/demo","timestamp":"2026-12-04T21:49:59Z","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"Checked sk-testFAKE. All done."}]}}"#).unwrap();
    let bots = codex_live_server::naming::BotMap::defaults();
    let src = ClaudeSource {
        root: dir.path().into(),
        workspace: "/workspace".into(),
        proc_root: None,
        bots: bots.clone(),
    };
    let snapshot = || build_summary(&[Box::new(src.clone())], &request(), &bots);
    let s = snapshot();
    let parent = agent(&s, "root");
    assert_eq!(
        json!(parent.progress),
        json!({"kind":"steps","done":2,"total":4,"current":"Testing feed.rs"})
    );
    assert_eq!(
        json!(parent.note),
        json!({"text":"Testing feed.rs","at_ms":NOW_MS-1000})
    );
    assert!(parent.goal.is_none());
    let child = agent(&s, "root:demo");
    assert_eq!(child.goal.as_deref(), Some("Check feed.rs."));
    assert_eq!(json!(child.goal_source), "claude_task");
    assert_eq!(
        json!(child.progress),
        json!({"kind":"finished","summary":"Checked [REDACTED]."})
    );
    assert_eq!(
        child.note.as_ref().unwrap().text,
        "Checked [REDACTED]. All done."
    );
    assert!(!json!(s).to_string().contains("Discard"));

    fs::write(
        children.join("agent-demo.meta.json"),
        r#"{"agentType":"other"}"#,
    )
    .unwrap();
    let ambiguous = snapshot();
    assert!(agent(&ambiguous, "root:demo").goal.is_none());
}

#[test]
fn long_plan_counts_every_step_and_note_clips_on_a_character_boundary() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let note = json!({"type":"item_completed","item":{"type":"AgentMessage","phase":"commentary",
        "content":[{"type":"Text","text":"é".repeat(440)}]}});
    let mut steps = vec![json!({"step":"Demo check","status":"completed"}); 12];
    steps.push(json!({"step":"Verify","status":"in_progress"}));
    let plan = json!({"type":"function_call","name":"update_plan",
        "arguments":json!({"plan":steps}).to_string()});
    glance_rollout(dir.path(), &[note, plan]);
    let s = summarize(source(None, Some(dir.path().into())));
    let row = agent(&s, PARENT);
    assert_eq!(row.steps.len(), 12);
    assert_eq!(
        json!(row.progress),
        json!({"kind":"steps","done":12,"total":13,"current":"Verify"})
    );
    assert_eq!(row.note.as_ref().unwrap().text, "é".repeat(399) + "…");
}

#[test]
fn now_keeps_complete_sentences_and_redacts_before_word_wrapping() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let prefix = "The initial review is complete. I am checking token counts and the ordinary password reset flow before running the remaining integration tests";
    let check = |text: String| {
        glance_rollout(
            dir.path(),
            &[json!({"type":"item_completed","item":{
                "type":"AgentMessage","phase":"commentary","content":[{"type":"Text","text":text}]
            }})],
        );
        let s = summarize(source(None, Some(dir.path().into())));
        agent(&s, PARENT).note.as_ref().unwrap().text.clone()
    };
    assert_eq!(
        check(format!("{prefix} with sk-proj-fake123456. More soon.")),
        format!("{prefix} with [REDACTED]. More soon.")
    );
    assert_eq!(
        check("word ".repeat(79) + "final"),
        "word ".repeat(79) + "final"
    );
    assert_eq!(
        check("word ".repeat(79) + "longer ending"),
        "word ".repeat(79).trim_end().to_owned() + "…"
    );
}

#[test]
fn claude_matches_concurrent_results_and_keeps_only_safe_metadata() {
    use codex_live_server::source::claude::ClaudeSource;
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("projects/demo");
    fs::create_dir_all(&project).unwrap();
    let event = |role, content| {
        json!({"type":role, "sessionId":"demo", "cwd":"/workspace/demo",
        "timestamp":"2026-12-04T21:49:59Z","message":{"content":content}})
        .to_string()
    };
    let calls = event(
        "assistant",
        json!([
            {"type":"tool_use","id":"a","name":"Bash","input":{"command":"node --test"}},
            {"type":"tool_use","id":"b","name":"Bash","input":{"command":"cargo check --token fakeValue123"}},
            {"type":"tool_use","id":"c","name":"Read","input":{"file_path":"src/rollout.rs"}},
            {"type":"tool_use","id":"d","name":"Edit","input":{"files":["src/phrase.rs","src/redact.rs"],"new_string":"PRIVATE"}},
            {"type":"tool_use","id":"e","name":"Grep","input":{"pattern":"ordinary"}}
        ]),
    );
    let results = event(
        "user",
        json!([
            {"type":"tool_result","tool_use_id":"b","is_error":true,"content":"Exit code 1\nPRIVATE"},
            {"type":"tool_result","tool_use_id":"a","content":[{"type":"text","text":"PRIVATE\nℹ pass 96\nℹ fail 0"}]},
            {"type":"tool_result","tool_use_id":"c","content":"PRIVATE\nTests 50 passed"},
            {"type":"text","text":"PRIVATE"}
        ]),
    );
    fs::write(project.join("demo.jsonl"), format!("{calls}\n{results}")).unwrap();
    let bots = codex_live_server::naming::BotMap::defaults();
    let src = ClaudeSource {
        root: dir.path().into(),
        workspace: "/workspace".into(),
        proc_root: None,
        bots: bots.clone(),
    };
    let s = build_summary(&[Box::new(src)], &request(), &bots);
    let row = agent(&s, "demo");
    assert_eq!(
        row.recent_log
            .iter()
            .map(|e| e.text.as_str())
            .collect::<Vec<_>>(),
        [
            "Ran node --test, 96 passed",
            "Ran cargo check [REDACTED], failed, exit 1",
            "Read rollout.rs",
            "Edited phrase.rs, redact.rs",
            "Searched for \"ordinary\""
        ]
    );
    let wire = json!(row).to_string();
    assert!(!wire.contains("PRIVATE") && !wire.contains("fakeValue123"));
}
