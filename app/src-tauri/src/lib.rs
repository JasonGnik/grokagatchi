//! Grokagatchi widget. A frameless transparent window, shown on launch, with a menu-bar
//! tray as a second way to show, hide, and quit. The webview only renders the
//! [`feed::FeedSnapshot`] it is sent; feed networking is in `feed.rs`. Window and login
//! calls stay in [`desktop`]. The crate name stays `codex-live-app`.

mod config;
mod desktop;
mod feed;
mod friends;
mod local_server;
mod settings;
mod updater;
mod urls;
mod window;

use config::Config;
use settings::LocalSettings;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::sync::watch;
use window::{Placement, WindowChrome, WindowSnapshot};

struct AppState {
    config: Mutex<Config>,
    local: local_server::Controller,
    /// `true` (the default) is the last 24 hours, so the nap zone can list sleepers.
    /// `false` asks the server for active agents only.
    recent: watch::Sender<bool>,
    retry: Arc<feed::WakeSignal>,
    feed: feed::Shared,
    /// Expanded or collapsed, the last logical position, and launch-at-login.
    chrome: Mutex<WindowChrome>,
    alert: Mutex<Option<serde_json::Value>>,
    /// Selected shell id and the bot-to-character map. Not the window.
    appearance: Mutex<LocalSettings>,
    /// Bumps on every resize event so only the last one snaps the window.
    resize_gen: AtomicU64,
}

#[tauri::command]
fn get_config(state: State<AppState>) -> Config {
    state.config.lock().unwrap().clone()
}

#[tauri::command]
fn set_servers(
    app: AppHandle,
    state: State<AppState>,
    servers: Vec<String>,
) -> Result<Config, String> {
    let config = Config {
        servers: config::normalize(servers)?,
        ..Config::default()
    };
    save_connection(app, state, config)
}

#[tauri::command]
fn set_mode(app: AppHandle, state: State<AppState>, mode: config::Mode) -> Result<Config, String> {
    let config = Config {
        mode,
        ..state.config.lock().unwrap().clone()
    };
    save_connection(app, state, config)
}

fn save_connection(
    app: AppHandle,
    state: State<AppState>,
    config: Config,
) -> Result<Config, String> {
    let mut saved = state.config.lock().unwrap();
    config::save(&app, &config)?;
    *saved = config.clone();
    state.local.select(&config);
    let _ = app.emit("config", &config);
    Ok(config)
}

/// One try of the pasted URL. Returns within 9s: `Connected`, `HTTP <status>`, or the connection diagnostic.
/// The address itself stays out of the sentence.
#[tauri::command]
async fn test_server(url: String) -> Result<String, String> {
    let servers = config::normalize(vec![url])?;
    let url = servers
        .into_iter()
        .next()
        .ok_or("add at least one server URL")?;
    Ok(feed::probe(&url).await)
}

#[tauri::command]
fn feed_snapshot(state: State<AppState>) -> feed::FeedSnapshot {
    state.feed.lock().unwrap().clone()
}

#[tauri::command]
fn retry_now(state: State<AppState>) {
    state.local.retry();
    state.retry.poke();
}

#[tauri::command]
fn set_recent(state: State<AppState>, recent: bool) {
    state.recent.send_replace(recent);
}

#[tauri::command]
fn quit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> LocalSettings {
    state.appearance.lock().unwrap().clone()
}

#[tauri::command]
fn set_appearance(
    app: AppHandle,
    state: State<AppState>,
    settings: LocalSettings,
) -> Result<LocalSettings, String> {
    let settings = settings::store(&app, settings)?;
    *state.appearance.lock().unwrap() = settings.clone();
    Ok(settings)
}

#[tauri::command]
fn alert_snapshot(state: State<AppState>) -> Option<serde_json::Value> {
    state.alert.lock().unwrap().clone()
}

#[tauri::command]
fn show_alert(
    app: AppHandle,
    state: State<AppState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    let main = app.get_webview_window("main").ok_or("no main window")?;
    if !payload.is_object() {
        return Err("expected an alert object".into());
    }
    let popup = desktop::alert_window(&main)?;
    let frame = desktop::position_alert(&main, &popup, payload["side"].is_string())?;
    update_alert(&app, &state, Some(payload), frame)?;
    desktop::show_window(&popup)
}

fn update_alert(
    app: &AppHandle,
    state: &AppState,
    new: Option<serde_json::Value>,
    frame: window::AlertFrame,
) -> Result<(), String> {
    let side = serde_json::json!(frame.side);
    let mut alert = state.alert.lock().unwrap();
    if let Some(payload) = new {
        *alert = Some(payload);
    } else if alert.as_ref().is_some_and(|a| a["side"] == side) {
        return Ok(());
    }
    let Some(payload) = alert.as_mut() else {
        return Ok(());
    };
    payload["side"] = side;
    let payload = payload.clone();
    drop(alert);
    app.emit_to("alert", "alert-update", payload)
        .map_err(|e| e.to_string())
}

fn follow_alert(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.alert.lock().unwrap().is_none() {
        return;
    }
    let (Some(main), Some(popup)) = (
        app.get_webview_window("main"),
        app.get_webview_window("alert"),
    ) else {
        return;
    };
    let attached = state.chrome.lock().unwrap().placement == Placement::Collapsed;
    if !attached && main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(false) {
        let _ = hide_alert(app.clone(), state);
        return;
    }
    if let Ok(frame) = desktop::position_alert(&main, &popup, attached) {
        let _ = update_alert(app, &state, None, frame);
    }
}

#[tauri::command]
fn hide_alert(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    state.alert.lock().unwrap().take();
    if let Some(popup) = app.get_webview_window("alert") {
        desktop::hide_window(&popup)?;
        app.emit_to("alert", "alert-update", ())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn dismiss_alert(app: AppHandle, key: String) -> Result<(), String> {
    app.emit_to("main", "alert-dismiss", key)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_alert_session(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    key: String,
) -> Result<(), String> {
    let main = app.get_webview_window("main").ok_or("no main window")?;
    let chrome = if state.chrome.lock().unwrap().placement == Placement::Collapsed {
        set_placement(app.clone(), state.clone(), Placement::Expanded)?
    } else {
        window_state(state.clone())
    };
    if main.is_minimized().unwrap_or(false) {
        main.unminimize().map_err(|e| e.to_string())?;
    }
    desktop::show_window(&main)?;
    if alert_snapshot(state.clone()).is_some_and(|alert| alert["key"] == key) {
        hide_alert(app.clone(), state)?;
    }
    app.emit_to(
        "main",
        "alert-open",
        serde_json::json!({ "id": id, "key": key, "chrome": chrome }),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn window_state(state: State<AppState>) -> WindowSnapshot {
    state.chrome.lock().unwrap().snapshot()
}

#[tauri::command]
fn set_placement(
    app: AppHandle,
    state: State<AppState>,
    placement: Placement,
) -> Result<WindowSnapshot, String> {
    let snapshot = {
        let mut chrome = state.chrome.lock().unwrap();
        chrome.placement = placement;
        window::save(&app, &chrome)?;
        chrome.snapshot()
    };
    sync_window(&app, &snapshot)?;
    Ok(snapshot)
}

fn sync_window(app: &AppHandle, snapshot: &WindowSnapshot) -> Result<(), String> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    let chrome = app.state::<AppState>().chrome.lock().unwrap().clone();
    desktop::apply_native_resize(&window, &chrome)?;
    desktop::resize(&window, snapshot_frame(snapshot))?;
    follow_alert(app);
    Ok(())
}

fn snapshot_frame(snapshot: &WindowSnapshot) -> window::Frame {
    window::Frame {
        width: snapshot.width,
        height: snapshot.height,
    }
}

#[tauri::command]
fn set_scale(app: AppHandle, state: State<AppState>, scale: f64) -> Result<WindowSnapshot, String> {
    let snapshot = {
        let mut chrome = state.chrome.lock().unwrap();
        if chrome.placement != Placement::Collapsed {
            if chrome.screen {
                chrome.screen_scale = window::Scale::or(scale, 1.75);
            } else {
                chrome.scale = window::Scale::new(scale);
            }
            window::save(&app, &chrome)?;
        }
        chrome.snapshot()
    };
    sync_window(&app, &snapshot)?;
    Ok(snapshot)
}

/// The only window that shows the server URL. The device LCD never does.
#[tauri::command]
fn open_advanced(app: AppHandle) -> Result<serde_json::Value, String> {
    if let Some(window) = app.get_webview_window("advanced") {
        let _ = window.unminimize();
        desktop::show_window(&window)?;
        let _ = window.set_focus();
        return Ok(serde_json::json!({ "inline": false }));
    }
    let url = tauri::WebviewUrl::App("index.html?panel=advanced".into());
    let window = tauri::WebviewWindowBuilder::new(&app, "advanced", url)
        .visible(false)
        .title("Grokagatchi Advanced")
        .inner_size(360.0, 420.0)
        .min_inner_size(320.0, 360.0)
        .resizable(true)
        .decorations(true)
        .always_on_top(true)
        .build()
        .map_err(|err| err.to_string())?;
    #[cfg(target_os = "macos")]
    desktop::apply_panel(
        &window,
        &window::DesktopPolicy {
            nonactivating: false,
            transparent: false,
            shadow: true,
            ..window::desktop_policy()
        },
    )?;
    desktop::show_window(&window)?;
    let _ = window.set_focus();
    Ok(serde_json::json!({ "inline": false }))
}

#[tauri::command]
fn set_screen(
    app: AppHandle,
    state: State<AppState>,
    enabled: bool,
) -> Result<WindowSnapshot, String> {
    let snapshot = {
        let mut chrome = state.chrome.lock().unwrap();
        chrome.screen = enabled;
        if enabled && chrome.placement == Placement::Collapsed {
            chrome.placement = Placement::Expanded;
        }
        window::save(&app, &chrome)?;
        chrome.snapshot()
    };
    sync_window(&app, &snapshot)?;
    Ok(snapshot)
}

/// The grip asks for this before it starts a native south-east resize.
/// The browser bridge does not implement it, so that build keeps the CSS drag.
#[tauri::command]
fn prepare_resize(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    let chrome = state.chrome.lock().unwrap().clone();
    let window = app.get_webview_window("main").ok_or("no main window")?;
    desktop::apply_native_resize(&window, &chrome)
}

#[tauri::command]
fn set_launch_at_login(
    app: AppHandle,
    state: State<AppState>,
    enabled: bool,
) -> Result<WindowSnapshot, String> {
    desktop::sync_login(&app, enabled)?;
    let mut chrome = state.chrome.lock().unwrap();
    chrome.launch_at_login = enabled;
    window::save(&app, &chrome)?;
    Ok(chrome.snapshot())
}

#[tauri::command]
fn drag_window(app: AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("no main window")?;
    desktop::drag(&window)
}

#[tauri::command]
fn fit_window(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("no main window")?;
    desktop::fit(&window, width, height)
}

#[cfg(target_os = "macos")]
fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let quit = MenuItem::with_id(app, "quit", "Quit Grokagatchi", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&quit])?;
    TrayIconBuilder::with_id("main")
        .icon_templated(tauri::image::Image::from_bytes(include_bytes!(
            "../icons/tray-template.png"
        ))?)
        .tooltip("Grokagatchi")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            if event.id() == "quit" {
                app.exit(0);
            }
        })
        .on_tray_icon_event(|tray, event| {
            let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            else {
                return;
            };
            let app = tray.app_handle();
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            // The tray does not move the widget. Position is the saved one.
            if window.is_visible().unwrap_or(false) {
                let _ = desktop::hide_window(&window);
            } else {
                let _ = desktop::show_window(&window);
            }
            follow_alert(app);
        })
        .build(app)?;
    Ok(())
}

fn friends_authorize_url(project: &str, challenge: &str) -> Result<url::Url, String> {
    let host = project
        .strip_prefix("https://")
        .and_then(|v| v.strip_suffix(".supabase.co"))
        .ok_or("Invalid project")?;
    if host.is_empty()
        || !host
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        || challenge.len() != 43
        || !challenge
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err("Invalid authorization parameters".into());
    }
    let mut url =
        url::Url::parse(&format!("{project}/auth/v1/authorize")).map_err(|_| "Invalid URL")?;
    // Supabase adds user:email for GitHub identity. Public metrics need no extra scopes.
    url.query_pairs_mut()
        .append_pair("provider", "github")
        .append_pair("redirect_to", "grokagatchi://auth/callback")
        .append_pair("code_challenge_method", "s256")
        .append_pair("code_challenge", challenge);
    Ok(url)
}

#[test]
fn friends_authorization_requests_only_provider_defaults() {
    let challenge = "a".repeat(43);
    let url = friends_authorize_url("https://example.supabase.co", &challenge).unwrap();
    assert_eq!(
        url.as_str(),
        format!("https://example.supabase.co/auth/v1/authorize?provider=github&redirect_to=grokagatchi%3A%2F%2Fauth%2Fcallback&code_challenge_method=s256&code_challenge={challenge}")
    );
}

#[tauri::command]
fn friends_authorize(project: String, challenge: String) -> Result<(), String> {
    let url = friends_authorize_url(&project, &challenge)?;
    #[cfg(not(target_os = "macos"))]
    let _ = url;
    #[cfg(target_os = "macos")]
    {
        if std::process::Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
            .is_ok_and(|s| s.success())
        {
            return Ok(());
        }
    }
    Err("Open GitHub sign-in on macOS".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updater::Updates::default())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());

    builder
        .invoke_handler(tauri::generate_handler![
            updater::update_status,
            updater::install_update,
            updater::dismiss_update,
            get_config,
            set_servers,
            set_mode,
            test_server,
            feed_snapshot,
            retry_now,
            set_recent,
            quit,
            get_settings,
            set_appearance,
            alert_snapshot,
            show_alert,
            hide_alert,
            dismiss_alert,
            open_alert_session,
            window_state,
            set_placement,
            set_launch_at_login,
            drag_window,
            fit_window,
            set_scale,
            set_screen,
            prepare_resize,
            open_advanced,
            friends::friends_session,
            friends_authorize
        ])
        .setup(|app| {
            let config = config::load(app.handle());
            let (servers, rx) = watch::channel(Ok(Vec::new()));
            let local = local_server::Controller::new(servers);
            local.select(&config);
            let (recent_tx, recent_rx) = watch::channel(true);
            let lead = config
                .active_servers()
                .first()
                .map(String::as_str)
                .unwrap_or("");
            let shared: feed::Shared = Arc::new(Mutex::new(feed::initial(lead)));
            let retry = Arc::new(feed::WakeSignal::new());

            let window = app.get_webview_window("main").expect("main window");
            let mut chrome = window::load(app.handle());
            if chrome.x.is_none() || chrome.y.is_none() {
                if let Some((x, y)) = desktop::initial_origin(&window, chrome.frame()) {
                    chrome.x = Some(x);
                    chrome.y = Some(y);
                    let _ = window::save(app.handle(), &chrome);
                }
            }
            let launch_at_login = chrome.launch_at_login;
            let appearance = settings::ensure(app.handle());
            app.manage(AppState {
                config: Mutex::new(config),
                local,
                recent: recent_tx,
                retry: retry.clone(),
                feed: shared.clone(),
                chrome: Mutex::new(chrome.clone()),
                alert: Mutex::new(None),
                appearance: Mutex::new(appearance),
                resize_gen: AtomicU64::new(0),
            });
            tauri::async_runtime::spawn(updater::run(app.handle().clone()));
            tauri::async_runtime::spawn(feed::run(
                app.handle().clone(),
                rx,
                recent_rx,
                retry,
                shared,
            ));

            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                build_tray(app)?;
            }
            desktop::present(&window, &chrome).map_err(
                |message| -> Box<dyn std::error::Error> { std::io::Error::other(message).into() },
            )?;
            // A missing login item must not keep the widget from opening.
            if let Err(err) = desktop::sync_login(app.handle(), launch_at_login) {
                eprintln!("codex-live: launch at login: {err}");
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            _ if window.label() != "main" => {}
            WindowEvent::Moved(position) => {
                let (x, y) = desktop::logical_origin(window, *position);
                let state = window.state::<AppState>();
                let changed = {
                    let mut chrome = state.chrome.lock().unwrap();
                    chrome.note_position(x, y)
                };
                if changed {
                    let chrome = state.chrome.lock().unwrap().clone();
                    let _ = window::save(window.app_handle(), &chrome);
                }
                follow_alert(window.app_handle());
            }
            WindowEvent::ScaleFactorChanged { .. } => follow_alert(window.app_handle()),
            WindowEvent::Resized(size) => {
                let factor = window.scale_factor().unwrap_or(1.0);
                let logical_w = size.width as f64 / factor;
                let logical_h = size.height as f64 / factor;
                let state = window.state::<AppState>();
                let (changed, snap) = {
                    let mut chrome = state.chrome.lock().unwrap();
                    chrome.note_resize(logical_w, logical_h)
                };
                if changed {
                    let chrome = state.chrome.lock().unwrap().clone();
                    let _ = window::save(window.app_handle(), &chrome);
                    let _ = window.emit("chrome", chrome.snapshot());
                }
                follow_alert(window.app_handle());
                let Some(frame) = snap else {
                    return;
                };
                let gen = state.resize_gen.fetch_add(1, Ordering::SeqCst) + 1;
                let handle = window.app_handle().clone();
                let label = window.label().to_string();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(170)).await;
                    if handle.state::<AppState>().resize_gen.load(Ordering::SeqCst) != gen {
                        return;
                    }
                    if let Some(win) = handle.get_webview_window(&label) {
                        let _ = desktop::resize(&win, frame);
                    }
                });
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building Grokagatchi")
        .run(|_app, _event| {
            if matches!(
                _event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                _app.state::<AppState>().local.shutdown();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                for url in urls {
                    if let Some(code) = urls::callback_code(&url) {
                        let _ = _app.emit_to("main", "friends-code", code);
                    }
                }
            }
        });
}

#[cfg(test)]
mod resize_drag {
    use super::*;
    use tauri::Manager;

    /// `prepare_resize` arms min, max, and resizable. The drag itself is Tauri's
    /// `Window::start_resize_dragging` for the south-east corner. The mock runtime
    /// accepts that call; a Mac still has to confirm the live NSPanel drag.
    #[test]
    fn south_east_resize_starts_on_the_mock_window() {
        let app = tauri::test::mock_app();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default())
            .inner_size(400.0, 500.0)
            .build()
            .expect("mock window");
        desktop::prepare_resize(&webview, &WindowChrome::default()).expect("resize policy");
        let window = app.get_window("main").expect("window");
        window
            .start_resize_dragging(tauri_runtime::ResizeDirection::SouthEast)
            .expect("south-east drag");
    }
}
