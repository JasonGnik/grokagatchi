use axum::body::Body;
use axum::http::{Request, StatusCode};
use clap::Parser;
use codex_live_server::api::{router, AppState};
use codex_live_server::config::Config;
use codex_live_server::naming::BotMap;
use codex_live_server::source::codex::CodexSource;
use std::path::{Path, PathBuf};
use tower::ServiceExt;

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn state_with(hosts: &[&str], logins: &[&str]) -> AppState {
    let proc = tempfile::tempdir().unwrap();
    // Leak the temp dir for the life of the test process. The handler only needs the path.
    let proc_path = proc.keep();
    let mut cfg = Config::parse_from(["codex-live-server"]);
    cfg.db_path = Some(repo().join("fixtures/state_fixture.sqlite"));
    cfg.sessions_dir = Some(repo().join("fixtures/sessions"));
    cfg.proc_root = proc_path;
    cfg.now_ms = Some(1_796_421_000_000);
    cfg.events_interval_ms = 1_000;
    cfg.allowed_hosts = hosts.iter().map(|s| (*s).to_string()).collect();
    cfg.allowed_logins = logins.iter().map(|s| (*s).to_string()).collect();
    let src = CodexSource {
        cache: Default::default(),
        rollouts: Default::default(),
        db_path: cfg.db_path.clone().unwrap(),
        sessions_dir: cfg.sessions_dir.clone().unwrap(),
        workspace: PathBuf::from("/workspace"),
        runs_dir: PathBuf::from("/nonexistent/runs"),
        proc_root: Some(cfg.proc_root.clone()),
        bots: BotMap::defaults(),
    };
    AppState::new(cfg, vec![Box::new(src)])
}

fn request(path: &str, host: &str, login: Option<&str>) -> Request<Body> {
    let mut builder = Request::get(path).header("host", host);
    if let Some(login) = login {
        builder = builder.header("tailscale-user-login", login);
    }
    builder.body(Body::empty()).unwrap()
}

fn request_with_origin(path: &str, host: &str, origin: &str) -> Request<Body> {
    Request::get(path)
        .header("host", host)
        .header("origin", origin)
        .body(Body::empty())
        .unwrap()
}

async fn status(state: AppState, host: &str, login: Option<&str>) -> u16 {
    router(state)
        .oneshot(request("/health", host, login))
        .await
        .unwrap()
        .status()
        .as_u16()
}

#[tokio::test]
async fn evil_host_is_forbidden_and_tailnet_host_is_ok() {
    let state = state_with(&[], &[]);
    assert_eq!(
        status(state.clone(), "evil.example", None).await,
        StatusCode::FORBIDDEN.as_u16()
    );
    assert_eq!(
        status(state.clone(), "attacker.example", None).await,
        StatusCode::FORBIDDEN.as_u16()
    );
    assert_eq!(status(state.clone(), "box.tailnet.ts.net", None).await, 200);
    assert_eq!(
        status(state.clone(), "box.tailnet.ts.net:443", None).await,
        200
    );
    assert_eq!(status(state.clone(), "127.0.0.1:9", None).await, 200);
    assert_eq!(status(state, "localhost:8787", None).await, 200);
}

#[tokio::test]
async fn allowed_hosts_and_logins_are_exact() {
    let state = state_with(&["friend.example"], &["me@tailnet.ts.net"]);
    assert_eq!(
        status(state.clone(), "friend.example", Some("me@tailnet.ts.net")).await,
        200
    );
    assert_eq!(
        status(
            state.clone(),
            "friend.example",
            Some("other@tailnet.ts.net")
        )
        .await,
        StatusCode::FORBIDDEN.as_u16()
    );
    assert_eq!(
        status(state.clone(), "friend.example", None).await,
        StatusCode::FORBIDDEN.as_u16()
    );
    assert_eq!(
        status(state, "evil.example", Some("me@tailnet.ts.net")).await,
        StatusCode::FORBIDDEN.as_u16()
    );
}

#[tokio::test]
async fn foreign_origin_is_forbidden() {
    let state = state_with(&[], &[]);
    let ok = router(state.clone())
        .oneshot(request_with_origin(
            "/summary",
            "box.tailnet.ts.net",
            "https://box.tailnet.ts.net",
        ))
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    let bad = router(state)
        .oneshot(request_with_origin(
            "/summary",
            "box.tailnet.ts.net",
            "https://evil.example",
        ))
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn events_stops_after_sixteen_streams() {
    let state = state_with(&[], &[]);
    let mut held = Vec::new();
    for _ in 0..16 {
        let resp = router(state.clone())
            .oneshot(request("/events", "127.0.0.1", None))
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        held.push(resp);
    }
    let refused = router(state)
        .oneshot(request("/events", "127.0.0.1", None))
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::SERVICE_UNAVAILABLE);
    drop(held);
}

#[test]
fn help_never_prints_an_env_value() {
    let bin = env!("CARGO_BIN_EXE_codex-live-server");
    let home = "help-must-not-print-codex-home-9f3c";
    let key = "help-must-not-print-dashboard-key-9f3c";
    let out = std::process::Command::new(bin)
        .arg("--help")
        .env("GROK_DASHBOARD_API_KEY", key)
        .env("CODEX_HOME", home)
        .env("BIND", "10.9.8.7:1")
        .env("ALLOWED_HOSTS", "secret-host.example")
        .output()
        .expect("run --help");
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(out.status.success(), "{text}");
    assert!(!text.contains(home), "{text}");
    assert!(!text.contains(key), "{text}");
    assert!(!text.contains("10.9.8.7"), "{text}");
    assert!(!text.contains("secret-host.example"), "{text}");
    assert!(
        !text.lines().any(|line| {
            let line = line.trim();
            line.starts_with("--grok-dashboard-api-key ")
                || line.starts_with("--grok-dashboard-api-key<")
                || line == "--grok-dashboard-api-key"
        }),
        "{text}"
    );
}
