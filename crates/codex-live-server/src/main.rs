use codex_live_server::api::{router, AppState};
use codex_live_server::config::{Config, Overrides};
#[tokio::main]
async fn main() -> std::io::Result<()> {
    let mut config = Config::load();
    let once = config.once;
    let (closed, parent) = tokio::sync::oneshot::channel();
    if config.exit_on_stdin_eof {
        std::thread::Builder::new()
            .name("parent-pipe".into())
            .spawn(move || {
                let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                // A one-shot report can be blocked writing to stdout.
                if once {
                    std::process::exit(0);
                }
                let _ = closed.send(());
            })?;
    }
    let sources = config.sources();
    if config.once {
        let req = config.request(Overrides::default());
        config.now_ms = Some(req.now_ms);
        let workers: Vec<_> = sources
            .iter()
            .filter_map(|s| s.refresh_cloud(&req))
            .collect();
        for worker in workers {
            let _ = worker.join();
        }
        let state = AppState::new(config, sources);
        let summary = state.summary(Overrides::default()).await;
        drop(state);
        println!(
            "{}",
            serde_json::to_string_pretty(&summary).expect("summary serializes")
        );
        return Ok(());
    }
    let state = AppState::new(config.clone(), sources);

    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    eprintln!("codex-live-server listening on http://{}", config.bind);
    let server = axum::serve(listener, router(state)).with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    });
    // Drop the runtime and its private SQLite snapshots even with SSE clients connected.
    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let shutdown = terminate.recv();
    #[cfg(not(unix))]
    let shutdown = std::future::pending::<()>();
    tokio::select! {
        result = server => result,
        _ = parent, if config.exit_on_stdin_eof => Ok(()),
        _ = shutdown => Ok(()),
    }
}
