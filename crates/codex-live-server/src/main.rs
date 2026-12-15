use codex_live_server::api::{router, AppState};
use codex_live_server::config::{Config, Overrides};
#[tokio::main]
async fn main() -> std::io::Result<()> {
    let config = Config::load();
    if config.exit_on_stdin_eof {
        std::thread::Builder::new()
            .name("parent-pipe".into())
            .spawn(|| {
                let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                std::process::exit(0);
            })?;
    }
    let sources = config.sources();
    let state = AppState::new(config.clone(), sources);

    if config.once {
        let summary = state.summary(Overrides::default()).await;
        println!(
            "{}",
            serde_json::to_string_pretty(&summary).expect("summary serializes")
        );
        return Ok(());
    }

    let listener = tokio::net::TcpListener::bind(config.bind).await?;
    eprintln!("codex-live-server listening on http://{}", config.bind);
    axum::serve(listener, router(state))
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
}
