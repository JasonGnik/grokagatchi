//! Only the version crosses IPC. The plugin keeps the URL and verifies the download.
use crate::AppState;
use serde::Serialize;
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::time::sleep;

mod offer;
use offer::Offer;

pub struct Updates {
    offer: Mutex<Offer<Box<Update>>>,
}

impl Default for Updates {
    fn default() -> Self {
        Self {
            offer: Mutex::new(Offer::Empty),
        }
    }
}

#[derive(Clone, Serialize)]
pub struct Status {
    version: String,
}

fn valid_asset(url: &url::Url, signature: &str) -> bool {
    url.as_str()
        .starts_with("https://github.com/JasonGnik/grokagatchi/releases/download/")
        && !signature.trim().is_empty()
}

async fn check(app: &AppHandle) -> Result<(), ()> {
    let local = app.state::<AppState>().local.clone();
    let updater = app
        .updater_builder()
        .on_before_exit(move || local.shutdown())
        .build()
        .map_err(|_| ())?;
    if let Some(update) = updater.check().await.map_err(|_| ())? {
        if !valid_asset(&update.download_url, &update.signature) {
            return Err(());
        }
        let status = Status {
            version: update.version.clone(),
        };
        if app
            .state::<Updates>()
            .offer
            .lock()
            .unwrap()
            .publish(Box::new(update))
        {
            let _ = app.emit_to("main", "update-available", status);
        }
    }
    Ok(())
}

pub async fn run(app: AppHandle) {
    sleep(Duration::from_secs(10)).await;
    loop {
        if check(&app).await.is_err() {
            eprintln!("Update check failed");
        }
        sleep(Duration::from_secs(24 * 3600)).await;
    }
}

#[tauri::command]
pub fn update_status(state: State<Updates>) -> Option<Status> {
    match &*state.offer.lock().unwrap() {
        Offer::Available(update) => Some(Status {
            version: update.version.clone(),
        }),
        _ => None,
    }
}

#[tauri::command]
pub fn dismiss_update(state: State<Updates>) {
    state.offer.lock().unwrap().dismiss();
}

#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, Updates>) -> Result<(), String> {
    let update = state
        .offer
        .lock()
        .unwrap()
        .take()
        .ok_or("No update available")?;
    if update.download_and_install(|_, _| {}, || {}).await.is_err() {
        eprintln!("Update installation failed");
        *state.offer.lock().unwrap() = Offer::Available(update);
        return Err("Installation failed".into());
    }
    app.state::<AppState>().local.shutdown();
    app.restart()
}

#[test]
fn refuses_untrusted_or_unsigned_assets() {
    let url = "https://github.com/JasonGnik/grokagatchi/releases/download/v1/app"
        .parse()
        .unwrap();
    assert!(valid_asset(&url, "sig"));
    assert!(!valid_asset(&url, " "));
    assert!(!valid_asset(
        &"https://example.org/app".parse().unwrap(),
        "sig"
    ));
}
