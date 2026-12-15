//! The network edge: one SSE connection to `<server>/events?delta=true`, parsed into
//! `codex_live_types`, folded into a full `Summary`, and emitted to the webview as a
//! [`FeedSnapshot`]. The UI never talks HTTP and never sees a delta.

use codex_live_types::merge::{host_label, merge_summaries};
use codex_live_types::{Summary, SummaryDelta, SCHEMA_VERSION};
use futures_util::StreamExt;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::{watch, Notify};

pub const EVENT: &str = "feed";

const HTTP_TIMEOUT: Duration = Duration::from_secs(9);

fn retry_status(misses: u8) -> Status {
    if misses >= 3 {
        Status::Offline
    } else {
        Status::Connecting
    }
}

/// First wait after a drop, then 2s, 5s, 10s, and 15s from then on.
pub fn next_backoff(current: Duration) -> Duration {
    match current.as_secs() {
        0 | 1 => Duration::from_secs(2),
        2 => Duration::from_secs(5),
        5 => Duration::from_secs(10),
        _ => Duration::from_secs(15),
    }
}

/// Sleep pauses the monotonic clock and jumps the wall clock. That is the same
/// moment `NSWorkspaceDidWakeNotification` fires, so a jump of more than two
/// seconds is a wake and the link reconnects immediately.
pub fn clock_jumped(monotonic: Duration, wall: Duration) -> bool {
    wall > monotonic.saturating_add(Duration::from_secs(2))
}

/// Wakes every follower. `poke` sets a flag and notifies; a missed notify is
/// still seen because waiters also poll the flag.
pub struct WakeSignal {
    flag: AtomicBool,
    notify: Notify,
}

impl WakeSignal {
    pub fn new() -> Self {
        Self {
            flag: AtomicBool::new(false),
            notify: Notify::new(),
        }
    }

    pub fn poke(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.notify.notify_waiters();
    }

    fn take(&self) -> bool {
        self.flag.swap(false, Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Connecting,
    Live,
    Offline,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServerLink {
    pub url: String,
    pub label: String,
    pub status: Status,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FeedSnapshot {
    /// First configured URL. The badge and the offline screen name this one.
    pub server: String,
    /// Every configured server. The summary is the merge of the ones that have connected.
    pub links: Vec<ServerLink>,
    pub status: Status,
    pub error: Option<String>,
    /// When the next reconnect attempt happens (epoch ms), while offline.
    pub retry_at_ms: Option<i64>,
    /// Merged summary. Kept while a server is offline so the last screen can stay up.
    pub summary: Option<Summary>,
    /// True during the first two misses with a cached summary. The grid stays, with a small tag.
    pub reconnecting: bool,
}

#[derive(Debug, Clone)]
struct LinkState {
    url: String,
    status: Status,
    error: Option<String>,
    retry_at_ms: Option<i64>,
    summary: Option<Summary>,
}

impl LinkState {
    fn connecting(url: &str) -> Self {
        Self {
            url: url.into(),
            status: Status::Connecting,
            error: None,
            retry_at_ms: None,
            summary: None,
        }
    }
}

pub type Shared = Arc<Mutex<FeedSnapshot>>;

/// One request, nine seconds. A miss is a sentence with no address in it.
pub async fn probe(url: &str) -> String {
    let client = match crate::urls::feed_client().timeout(HTTP_TIMEOUT).build() {
        Ok(client) => client,
        Err(_) => return "Can't reach your server".into(),
    };
    match client.get(format!("{url}/health")).send().await {
        Ok(resp) if resp.status().is_success() => "Connected".into(),
        Ok(resp) => format!("HTTP {}", resp.status()),
        Err(_) => "Can't reach your server".into(),
    }
}

pub fn initial(server: &str) -> FeedSnapshot {
    snapshot_from(&[LinkState::connecting(server)])
}

fn snapshot_from(states: &[LinkState]) -> FeedSnapshot {
    let server = states.first().map(|s| s.url.clone()).unwrap_or_default();
    let links = states
        .iter()
        .map(|s| ServerLink {
            url: s.url.clone(),
            label: host_label(&s.url),
            status: s.status,
            error: s.error.clone(),
        })
        .collect();
    let status = if states.iter().any(|s| s.status == Status::Live) {
        Status::Live
    } else if states.iter().any(|s| s.status == Status::Connecting) {
        Status::Connecting
    } else {
        Status::Offline
    };
    let reconnecting = states
        .iter()
        .any(|s| s.status == Status::Connecting && s.summary.is_some());
    let error = if status == Status::Live {
        None
    } else {
        states.iter().find_map(|s| s.error.clone())
    };
    let retry_at_ms = if status == Status::Offline {
        states.iter().filter_map(|s| s.retry_at_ms).min()
    } else {
        None
    };
    let parts: Vec<(String, Summary)> = states
        .iter()
        .filter_map(|s| s.summary.clone().map(|summary| (s.url.clone(), summary)))
        .collect();
    FeedSnapshot {
        server,
        links,
        status,
        error,
        retry_at_ms,
        summary: merge_summaries(&parts, states.len() > 1),
        reconnecting,
    }
}

/// Splits an SSE byte stream into `(event, data)` pairs. Comments (keepalives) are dropped.
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
    event: String,
    data: String,
}

impl SseParser {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<(String, String)> {
        self.buf.extend_from_slice(chunk);
        let mut out = Vec::new();
        while let Some(nl) = self.buf.iter().position(|&b| b == b'\n') {
            let raw: Vec<u8> = self.buf.drain(..=nl).collect();
            let line = String::from_utf8_lossy(&raw);
            let line = line.trim_end_matches(['\n', '\r']);
            if line.is_empty() {
                if !self.data.is_empty() {
                    let event = std::mem::take(&mut self.event);
                    let event = if event.is_empty() {
                        "message".into()
                    } else {
                        event
                    };
                    out.push((event, std::mem::take(&mut self.data)));
                }
                self.event.clear();
            } else if let Some(v) = line.strip_prefix("event:") {
                self.event = v.trim_start().to_string();
            } else if let Some(v) = line.strip_prefix("data:") {
                if !self.data.is_empty() {
                    self.data.push('\n');
                }
                self.data.push_str(v.strip_prefix(' ').unwrap_or(v));
            }
        }
        out
    }
}

/// Folds a delta into the summary per the server's contract (see `SummaryDelta` docs).
pub fn apply_delta(s: &mut Summary, d: SummaryDelta) {
    s.schema_version = d.schema_version;
    s.updated_at = d.updated_at;
    s.updated_at_ms = d.updated_at_ms;
    s.weekly_limit_percent = d.weekly_limit_percent;
    s.weekly_reset_at = d.weekly_reset_at;
    s.rate_limits = d.rate_limits;
    s.counts = d.counts;
    s.bots = d.bots;
    s.processes = d.processes;
    s.sources = d.sources;
    s.agents
        .retain(|a| !d.removed.contains(&a.id) && !d.upserted.iter().any(|u| u.id == a.id));
    s.agents.extend(d.upserted);
    s.agents.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn error_chain(e: &dyn std::error::Error) -> String {
    let mut msg = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        let t = s.to_string();
        if !msg.contains(&t) {
            msg = format!("{msg}: {t}");
        }
        src = s.source();
    }
    msg
}

fn publish(app: &AppHandle, shared: &Shared, snap: FeedSnapshot) {
    let _ = app.emit(EVENT, &snap);
    *shared.lock().unwrap() = snap;
}

fn events_url(server: &str, recent: bool) -> String {
    // Active is the default. Show recent asks for the server's full window.
    if recent {
        format!("{server}/events?delta=true&schema={SCHEMA_VERSION}")
    } else {
        format!("{server}/events?delta=true&schema={SCHEMA_VERSION}&active=true")
    }
}

async fn stream(
    client: &reqwest::Client,
    server: &str,
    recent: bool,
    tx: &tokio::sync::mpsc::Sender<LinkState>,
    link: &mut LinkState,
    misses: &mut u8,
) -> String {
    let deadline = tokio::time::Instant::now() + HTTP_TIMEOUT;
    let request = client
        .get(events_url(server, recent))
        .header("accept", "text/event-stream")
        .send();
    let resp = match tokio::time::timeout_at(deadline, request).await {
        Ok(Ok(r)) if r.status().is_success() => r,
        Ok(Ok(r)) => return format!("HTTP {}", r.status()),
        Ok(Err(e)) => return error_chain(&e),
        Err(_) => return "Connection timed out".into(),
    };
    let mut body = resp.bytes_stream();
    let mut parser = SseParser::default();
    let mut fresh = false;
    loop {
        let next = if fresh {
            body.next().await
        } else {
            match tokio::time::timeout_at(deadline, body.next()).await {
                Ok(chunk) => chunk,
                Err(_) => return "Summary timed out".into(),
            }
        };
        let chunk = match next {
            Some(Ok(c)) => c,
            Some(Err(e)) => return error_chain(&e),
            None => return "server closed the stream".into(),
        };
        for (event, data) in parser.push(&chunk) {
            match event.as_str() {
                "summary" => match serde_json::from_str::<Summary>(&data) {
                    Ok(s) if matches!(s.schema_version, 5 | SCHEMA_VERSION) => {
                        link.summary = Some(s)
                    }
                    Ok(s) => {
                        return format!(
                            "server speaks schema v{}, this app expects v{SCHEMA_VERSION}",
                            s.schema_version
                        )
                    }
                    Err(e) => return format!("bad summary from server: {e}"),
                },
                "delta" => {
                    let (Some(s), Ok(d)) = (
                        link.summary.as_mut(),
                        serde_json::from_str::<SummaryDelta>(&data),
                    ) else {
                        return "bad delta from server".into();
                    };
                    if !fresh || !matches!(d.schema_version, 5 | SCHEMA_VERSION) {
                        return "unexpected delta from server".into();
                    }
                    apply_delta(s, d);
                }
                _ => continue,
            }
            fresh = true;
            *misses = 0;
            link.status = Status::Live;
            link.error = None;
            link.retry_at_ms = None;
            if tx.send(link.clone()).await.is_err() {
                return "stopped".into();
            }
        }
    }
}

async fn follow(
    client: reqwest::Client,
    mut link: LinkState,
    recent: bool,
    tx: tokio::sync::mpsc::Sender<LinkState>,
    wake: Arc<WakeSignal>,
) {
    let url = link.url.clone();
    let mut misses = 0u8;
    let mut backoff = Duration::from_secs(1);
    loop {
        let error = tokio::select! {
            result = stream(&client, &url, recent, &tx, &mut link, &mut misses) => result,
            _ = wait_for_wake(&wake) => {
                backoff = Duration::from_secs(1);
                continue;
            }
        };
        if misses == 0 {
            backoff = Duration::from_secs(1);
        }
        misses = misses.saturating_add(1);
        link.status = retry_status(misses);
        link.error = Some(error);
        link.retry_at_ms = Some(now_ms() + backoff.as_millis() as i64);
        if tx.send(link.clone()).await.is_err() {
            return;
        }
        tokio::select! {
            _ = wait_for_wake(&wake) => backoff = Duration::from_secs(1),
            _ = tokio::time::sleep(backoff) => backoff = next_backoff(backoff),
        }
    }
}

/// Resolves when something pokes the signal. Polls the flag so a notify that
/// landed before this wait still counts.
async fn wait_for_wake(wake: &WakeSignal) {
    loop {
        if wake.take() {
            return;
        }
        tokio::select! {
            _ = wake.notify.notified() => {
                if wake.take() {
                    return;
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(200)) => {}
        }
    }
}

/// Watches for a sleep/wake. The monotonic clock pauses while the wall clock jumps,
/// which is what a Mac does on `NSWorkspace` didWake.
async fn watch_clock(wake: Arc<WakeSignal>) {
    let mut mark = Instant::now();
    let mut wall = SystemTime::now();
    loop {
        tokio::time::sleep(Duration::from_millis(250)).await;
        let mono = mark.elapsed();
        let jumped = SystemTime::now()
            .duration_since(wall)
            .unwrap_or(Duration::ZERO);
        mark = Instant::now();
        wall = SystemTime::now();
        if clock_jumped(mono, jumped) {
            wake.poke();
        }
    }
}

/// Connects to every configured server and merges their summaries. One server is unchanged.
/// A config change restarts the set. `retry` wakes every backoff wait.
pub async fn run(
    app: AppHandle,
    mut servers: watch::Receiver<crate::local_server::Targets>,
    mut recent: watch::Receiver<bool>,
    retry: Arc<WakeSignal>,
    shared: Shared,
) {
    {
        let wake = retry.clone();
        tokio::spawn(async move { watch_clock(wake).await });
    }
    let client = crate::urls::feed_client()
        .connect_timeout(HTTP_TIMEOUT)
        // The server sends a keepalive every 15 s; three missed means the link is dead.
        .read_timeout(Duration::from_secs(45))
        .user_agent(concat!("codex-live-app/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("http client");
    let mut held: Vec<LinkState> = Vec::new();
    loop {
        let targets = servers.borrow_and_update().clone();
        let list = targets.as_deref().unwrap_or_default();
        let show_recent = *recent.borrow_and_update();
        if list.is_empty() {
            held.clear();
            let mut snap = initial("");
            if let Err(reason) = targets {
                snap.status = Status::Offline;
                snap.error = Some(reason.into());
                snap.links.clear();
            }
            publish(&app, &shared, snap);
            tokio::select! {
                _ = servers.changed() => {}
                _ = recent.changed() => {}
            }
            continue;
        }
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let mut tasks = Vec::new();
        let mut states: Vec<LinkState> = list
            .iter()
            .map(|url| {
                let mut link = LinkState::connecting(url);
                if let Some(prev) = held.iter().find(|state| state.url == *url) {
                    link.summary = prev.summary.clone();
                }
                link
            })
            .collect();
        for state in &states {
            let tx = tx.clone();
            let client = client.clone();
            let retry = retry.clone();
            let link = state.clone();
            tasks.push(tokio::spawn(async move {
                follow(client, link, show_recent, tx, retry).await;
            }));
        }
        drop(tx);
        publish(&app, &shared, snapshot_from(&states));
        loop {
            tokio::select! {
                _ = servers.changed() => break,
                _ = recent.changed() => break,
                msg = rx.recv() => {
                    let Some(msg) = msg else { break };
                    if let Some(slot) = states.iter_mut().find(|s| s.url == msg.url) {
                        *slot = msg;
                        publish(&app, &shared, snapshot_from(&states));
                    }
                }
            }
        }
        held = states;
        for task in tasks {
            task.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIVE: &str = include_str!("../../../samples/summary.fixtures-live.json");

    #[test]
    fn parser_handles_split_chunks_comments_and_crlf() {
        let mut p = SseParser::default();
        assert!(p.push(b": keepalive\n\nevent: sum").is_empty());
        let got = p.push(b"mary\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\nevent: delta\ndata: x\n");
        assert_eq!(got, vec![("summary".into(), "{\"a\":\n1}".into())]);
        assert_eq!(p.push(b"\n"), vec![("delta".into(), "x".into())]);
    }

    #[test]
    fn sample_summary_parses() {
        let s: Summary = serde_json::from_str(LIVE).unwrap();
        assert_eq!(s.schema_version, SCHEMA_VERSION);
        assert!(s.agents.iter().all(|a| a.task_summary.is_some()));
        assert!(!s.agents.is_empty());
    }

    #[test]
    fn delta_upserts_removes_and_resorts() {
        let mut s: Summary = serde_json::from_str(LIVE).unwrap();
        let n = s.agents.len();
        let mut changed = s.agents[n - 1].clone();
        changed.last_activity_ms = i64::MAX;
        let removed = s.agents[0].id.clone();
        let d = SummaryDelta {
            schema_version: s.schema_version,
            updated_at: "later".into(),
            updated_at_ms: s.updated_at_ms + 1,
            weekly_limit_percent: Some(95.0),
            weekly_reset_at: s.weekly_reset_at.clone(),
            rate_limits: s.rate_limits.clone(),
            counts: s.counts.clone(),
            bots: s.bots.clone(),
            processes: s.processes.clone(),
            sources: s.sources.clone(),
            upserted: vec![changed.clone()],
            removed: vec![removed.clone()],
        };
        apply_delta(&mut s, d);
        assert_eq!(s.agents.len(), n - 1);
        assert_eq!(s.agents[0].id, changed.id);
        assert!(s.agents.iter().all(|a| a.id != removed));
        assert_eq!(s.weekly_limit_percent, Some(95.0));
        assert_eq!(s.updated_at, "later");
    }

    #[test]
    fn backoff_steps_then_caps_at_15s() {
        assert_eq!(next_backoff(Duration::from_secs(1)).as_secs(), 2);
        assert_eq!(next_backoff(Duration::from_secs(2)).as_secs(), 5);
        assert_eq!(next_backoff(Duration::from_secs(5)).as_secs(), 10);
        assert_eq!(next_backoff(Duration::from_secs(10)).as_secs(), 15);
        assert_eq!(next_backoff(Duration::from_secs(15)).as_secs(), 15);
    }

    #[test]
    fn clock_jump_is_a_wake() {
        assert!(clock_jumped(
            Duration::from_millis(250),
            Duration::from_secs(8)
        ));
        assert!(!clock_jumped(
            Duration::from_millis(250),
            Duration::from_millis(400)
        ));
    }

    #[tokio::test]
    async fn cached_frames_do_not_reset_failures_but_fresh_data_does() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let valid = serde_json::to_string(&serde_json::from_str::<Summary>(LIVE).unwrap()).unwrap();
        let server = std::thread::spawn(move || {
            for data in ["invalid", "invalid", &valid, "invalid", "invalid"] {
                let (mut socket, _) = listener.accept().unwrap();
                let mut buf = [0; 2048];
                let _ = socket.read(&mut buf).unwrap();
                write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\nevent: summary\ndata: {data}\n\n").unwrap();
            }
        });
        let client = crate::urls::feed_client().no_proxy().build().unwrap();
        let mut link = LinkState::connecting(&url);
        link.summary = Some(serde_json::from_str(LIVE).unwrap());
        let wake = Arc::new(WakeSignal::new());
        let (tx, mut rx) = tokio::sync::mpsc::channel(8);
        let task = tokio::spawn(follow(client, link, false, tx, wake.clone()));
        use Status::*;
        for expected in [
            Connecting, Connecting, Live, Connecting, Connecting, Offline,
        ] {
            let msg = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(msg.status, expected);
            assert!(msg.summary.is_some());
            if expected == Connecting {
                wake.poke();
            }
        }
        task.abort();
        server.join().unwrap();
    }

    #[test]
    fn three_misses_keep_the_grid_then_go_offline() {
        let mut link = LinkState::connecting("https://example.invalid");
        link.summary = Some(serde_json::from_str(LIVE).unwrap());
        link.error = Some("timed out".into());
        for misses in 1..=4 {
            link.status = retry_status(misses);
            let snap = snapshot_from(std::slice::from_ref(&link));
            assert_eq!(
                snap.status,
                if misses < 3 {
                    Status::Connecting
                } else {
                    Status::Offline
                }
            );
            assert_eq!(snap.reconnecting, misses < 3);
            assert!(snap.summary.is_some());
            assert_eq!(snap.error.as_deref(), Some("timed out"));
        }
    }
}
