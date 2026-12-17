//! HTTP layer: `/health`, `/summary`, `/events` (SSE). All handlers are read-only.
//!
//! Host allow (see [`crate::host`]):
//!
//! ```text
//! Host: loopback (any port) | *.ts.net | ALLOWED_HOSTS → continue
//! anything else, including Host: attacker.example      → 403
//! Origin, when present, must be one of those same hosts.
//! ALLOWED_LOGINS set, Tailscale-User-Login not listed  → 403
//! ```
//!
//! `/events` takes one of [`crate::host::EVENTS_CONNECTIONS`] permits and reads one shared
//! snapshot. A single task rebuilds that snapshot; every stream observes it.

use crate::config::{Config, Overrides};
use crate::events::{ChangeTracker, FeedEvent};
use crate::host::{self, EVENTS_CONNECTIONS};
use crate::source::SessionSource;
use crate::summary::{build_summary, restrict_active};
use axum::extract::{Query, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::Response;
use axum::routing::get;
use axum::{Json, Router};
use codex_live_types::{Health, Provider, Summary};
use futures_util::stream::{self, Stream};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub sources: Arc<Vec<Box<dyn SessionSource>>>,
    events_limit: Arc<Semaphore>,
    snapshots: Arc<watch::Sender<Option<Arc<Summary>>>>,
    hub_started: Arc<AtomicBool>,
}

impl AppState {
    pub fn new(config: Config, sources: Vec<Box<dyn SessionSource>>) -> Self {
        let (snapshots, _) = watch::channel(None);
        Self {
            config: Arc::new(config),
            sources: Arc::new(sources),
            events_limit: Arc::new(Semaphore::new(EVENTS_CONNECTIONS)),
            snapshots: Arc::new(snapshots),
            hub_started: Arc::new(AtomicBool::new(false)),
        }
    }

    pub async fn summary(&self, o: Overrides) -> Summary {
        let state = self.clone();
        tokio::task::spawn_blocking(move || {
            let req = state.config.request(o);
            let summary = build_summary(&state.sources, &req, &state.config.bots);
            if o.active == Some(true) {
                let window = o.active_secs.unwrap_or(state.config.active_secs).max(0) * 1000;
                restrict_active(summary, req.now_ms, window)
            } else {
                summary
            }
        })
        .await
        .expect("summary task panicked")
    }

    /// One poller per process. Every `/events` stream reads what it publishes.
    fn ensure_feed(&self) {
        if self
            .hub_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let state = self.clone();
        tokio::spawn(async move {
            let period = Duration::from_millis(state.config.events_interval_ms.max(250));
            let mut interval = tokio::time::interval(period);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let summary = Arc::new(state.summary(Overrides::default()).await);
                let _ = state.snapshots.send_replace(Some(summary));
            }
        });
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/summary", get(summary))
        .route("/events", get(events))
        .layer(middleware::from_fn_with_state(state.clone(), allow_host))
        .with_state(state)
}

async fn allow_host(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, StatusCode> {
    let host = request
        .headers()
        .get(axum::http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if !host::host_allowed(host, &state.config.allowed_hosts) {
        return Err(StatusCode::FORBIDDEN);
    }
    let origin = request
        .headers()
        .get(axum::http::header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if !host::origin_allowed(origin, &state.config.allowed_hosts) {
        return Err(StatusCode::FORBIDDEN);
    }
    let login = request
        .headers()
        .get("tailscale-user-login")
        .and_then(|value| value.to_str().ok());
    if !host::login_allowed(login, &state.config.allowed_logins) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(next.run(request).await)
}

async fn health(State(state): State<AppState>) -> Json<Health> {
    let sources = state.sources.clone();
    let checks =
        tokio::task::spawn_blocking(move || sources.iter().map(|s| s.health()).collect::<Vec<_>>())
            .await
            .unwrap_or_default();
    // Missing Codex inputs matter for setup, but an empty feed is healthy.
    let ok = !checks.is_empty() && checks.iter().all(|h| !h.present || h.store_readable);
    let inputs: Vec<_> = state
        .sources
        .iter()
        .zip(&checks)
        .filter(|(s, h)| s.provider() == Provider::Codex || h.present)
        .map(|(_, h)| h)
        .collect();
    let all = |f: fn(&crate::source::SourceHealth) -> bool| {
        !inputs.is_empty() && inputs.iter().all(|h| f(h))
    };
    let warnings = checks.iter().filter_map(|h| h.warning.clone()).collect();
    Json(Health {
        ok,
        db_readable: all(|h| h.store_readable),
        sessions_dir: all(|h| h.sessions_dir),
        process_scan: inputs
            .iter()
            .filter_map(|h| h.process_scan)
            .reduce(|a, b| a && b)
            .unwrap_or(false),
        now_ms: state.config.now_ms.unwrap_or_else(crate::time::now_ms),
        version: env!("CARGO_PKG_VERSION").to_string(),
        warnings,
    })
}

async fn summary(State(state): State<AppState>, Query(o): Query<Overrides>) -> Json<Summary> {
    Json(state.summary(o).await)
}

struct EventsLoop {
    rx: watch::Receiver<Option<Arc<Summary>>>,
    tracker: ChangeTracker,
    _permit: OwnedSemaphorePermit,
    overrides: Overrides,
    config: Arc<Config>,
    primed: bool,
}

/// Sends a full `summary` immediately, then the shared snapshot whenever it changes: a full
/// `summary`, or a `delta` with `?delta=true`. While nothing changes, a `: keepalive` comment
/// goes out every `EVENTS_KEEPALIVE_SECS`. The 17th open stream is refused.
async fn events(
    State(state): State<AppState>,
    Query(o): Query<Overrides>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, StatusCode> {
    let permit = state
        .events_limit
        .clone()
        .try_acquire_owned()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    state.ensure_feed();
    let keepalive = Duration::from_secs(state.config.events_keepalive_secs.max(1));
    let loop_state = EventsLoop {
        rx: state.snapshots.subscribe(),
        tracker: ChangeTracker::new(o.delta.unwrap_or(false)),
        _permit: permit,
        overrides: o,
        config: state.config.clone(),
        primed: false,
    };
    let stream = stream::unfold(loop_state, move |mut events| async move {
        loop {
            let summary = next_snapshot(&mut events).await?;
            let summary = project(summary, &events.overrides, &events.config);
            if let Some(feed) = events.tracker.observe(summary) {
                let event = Event::default().event(feed.name());
                let event = match &feed {
                    FeedEvent::Summary(s) => event.json_data(s),
                    FeedEvent::Delta(d) => event.json_data(d),
                }
                .unwrap_or_else(|_| Event::default().event("error").data("serialize failed"));
                return Some((Ok(event), events));
            }
        }
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(keepalive).text("keepalive")))
}

async fn next_snapshot(events: &mut EventsLoop) -> Option<Arc<Summary>> {
    if !events.primed {
        events.primed = true;
        if let Some(summary) = events.rx.borrow_and_update().clone() {
            return Some(summary);
        }
    }
    loop {
        if events.rx.changed().await.is_err() {
            return None;
        }
        if let Some(summary) = events.rx.borrow().clone() {
            return Some(summary);
        }
    }
}

/// The shared snapshot is built with the server's window. `?active=true` narrows it per stream.
fn project(summary: Arc<Summary>, o: &Overrides, config: &Config) -> Summary {
    let mut summary = (*summary).clone();
    if o.delta == Some(true) && o.schema.is_none() {
        summary.schema_version = 5;
    }
    if o.active != Some(true) {
        return summary;
    }
    let window = o.active_secs.unwrap_or(config.active_secs).max(0) * 1000;
    let now = summary.updated_at_ms;
    restrict_active(summary, now, window)
}
