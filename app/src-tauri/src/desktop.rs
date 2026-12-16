//! The OS boundary for the floating widget.
//!
//! The webview asks for four things: the current record, a placement, launch-at-login,
//! a drag, and a size. Everything else — panel level, Spaces, transparency, showing on
//! launch — is applied from [`crate::window::desktop_policy`] inside this module.

use crate::window::{self, DesktopPolicy, Frame, WindowChrome};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Runtime, WebviewWindow, Window};

// `panel!` resolves these traits at this call site: `NSObjectProtocol` for the
// class, `ClassType::class` for the AppKit types, and `Message::retain` for the delegate.
#[cfg(target_os = "macos")]
use tauri::Manager;
#[cfg(target_os = "macos")]
use tauri_nspanel::objc2::{ClassType, Message};
#[cfg(target_os = "macos")]
use tauri_nspanel::objc2_foundation::NSObjectProtocol;

pub fn initial_origin(window: &WebviewWindow, frame: Frame) -> Option<(i32, i32)> {
    let monitor = window.primary_monitor().ok().flatten()?;
    let scale = monitor.scale_factor();
    let size = monitor.size().to_logical::<f64>(scale);
    let pos = monitor.position().to_logical::<f64>(scale);
    let x = (pos.x + size.width - frame.width as f64 - 24.0).round() as i32;
    let y = (pos.y + 48.0).round() as i32;
    Some((x, y))
}

fn err(error: impl ToString) -> String {
    error.to_string()
}

/// Show, size, and stack the window from the policy and the saved chrome.
pub fn present(window: &WebviewWindow, chrome: &WindowChrome) -> Result<(), String> {
    let policy = window::desktop_policy();
    apply_common(window, &policy)?;
    resize(window, chrome.frame())?;
    if let (Some(x), Some(y)) = (chrome.x, chrome.y) {
        window
            .set_position(LogicalPosition::new(x as f64, y as f64))
            .map_err(err)?;
    }
    #[cfg(target_os = "macos")]
    apply_panel(window, &policy)?;
    apply_native_resize(window, chrome)?;
    if policy.open_on_launch {
        show_window(window)?;
    }
    Ok(())
}

fn apply_common(window: &WebviewWindow, policy: &DesktopPolicy) -> Result<(), String> {
    window.set_decorations(policy.decorations).map_err(err)?;
    window.set_shadow(policy.shadow).map_err(err)?;
    window
        .set_always_on_top(policy.always_on_top)
        .map_err(err)?;
    // Windows reports this as unsupported. The call is still the right request on
    // macOS and Linux; a refusal must not stop the widget from opening.
    let _ = window.set_visible_on_all_workspaces(policy.all_spaces);
    window.set_skip_taskbar(policy.skip_taskbar).map_err(err)?;
    if policy.transparent {
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    }
    Ok(())
}

pub fn resize(window: &WebviewWindow, frame: Frame) -> Result<(), String> {
    window
        .set_size(LogicalSize::new(frame.width as f64, frame.height as f64))
        .map_err(err)
}

pub fn fit(window: &WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    let (width, height) = window::clamp_frame(width, height);
    window
        .set_size(LogicalSize::new(width, height))
        .map_err(err)
}

pub fn show_window(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if show_panel(window) {
        let _ = window.emit_to(window.label(), "popup-visible", true);
        return Ok(());
    }
    window.show().map_err(err)?;
    let _ = window.emit_to(window.label(), "popup-visible", true);
    Ok(())
}

pub fn hide_window(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if hide_panel(window) {
        let _ = window.emit_to(window.label(), "popup-visible", false);
        return Ok(());
    }
    window.hide().map_err(err)?;
    let _ = window.emit_to(window.label(), "popup-visible", false);
    Ok(())
}

pub fn drag(window: &WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(err)
}

/// Min, max, aspect, and whether the grip can resize. The charm stays fixed.
/// The egg keeps 400:500. Screen-only scales from its width and lets the page set the height.
pub fn apply_resize_policy<R: Runtime>(
    window: &WebviewWindow<R>,
    chrome: &WindowChrome,
) -> Result<(), String> {
    let collapsed = chrome.placement == window::Placement::Collapsed;
    window.set_resizable(!collapsed).map_err(err)?;
    if collapsed {
        let frame = window::Placement::Collapsed.frame();
        let size = LogicalSize::new(frame.width as f64, frame.height as f64);
        window.set_min_size(Some(size)).map_err(err)?;
        window.set_max_size(Some(size)).map_err(err)?;
        return Ok(());
    }
    if chrome.screen {
        window
            .set_min_size(Some(LogicalSize::new(
                window::SCREEN_W * window::SCREEN_SCALE_MIN,
                72.0 * window::SCREEN_SCALE_MIN,
            )))
            .map_err(err)?;
        window
            .set_max_size(Some(LogicalSize::new(
                window::SCREEN_W * window::SCREEN_SCALE_MAX,
                1200.0,
            )))
            .map_err(err)?;
    } else {
        window
            .set_min_size(Some(LogicalSize::new(
                window::SHELL_W * window::SHELL_SCALE_MIN,
                window::SHELL_H * window::SHELL_SCALE_MIN,
            )))
            .map_err(err)?;
        window
            .set_max_size(Some(LogicalSize::new(
                window::SHELL_W * window::SHELL_SCALE_MAX,
                window::SHELL_H * window::SHELL_SCALE_MAX,
            )))
            .map_err(err)?;
    }
    Ok(())
}

/// Min, max, and resizable for any runtime, plus the NSPanel aspect and mask on macOS.
/// The mock-window test calls [`prepare_resize`], which stops before the panel.
pub fn apply_native_resize(window: &WebviewWindow, chrome: &WindowChrome) -> Result<(), String> {
    apply_resize_policy(window, chrome)?;
    #[cfg(target_os = "macos")]
    {
        let collapsed = chrome.placement == window::Placement::Collapsed;
        if collapsed || chrome.screen {
            set_content_aspect(window, 0.0, 0.0)?;
        } else {
            set_content_aspect(window, window::SHELL_W, window::SHELL_H)?;
        }
        if !collapsed {
            add_resizable_mask(window)?;
        }
    }
    Ok(())
}

/// Make the window resizable, then the webview starts the south-east drag.
/// A browser build never reaches this: the bridge has no such command, and the grip falls back to CSS.
#[cfg(test)]
pub fn prepare_resize<R: Runtime>(
    window: &WebviewWindow<R>,
    chrome: &WindowChrome,
) -> Result<(), String> {
    apply_resize_policy(window, chrome)
}

#[cfg(target_os = "macos")]
fn set_content_aspect(window: &WebviewWindow, width: f64, height: f64) -> Result<(), String> {
    use tauri_nspanel::{objc2_foundation::NSSize, WebviewWindowExt};
    let panel = window.to_panel::<LiveWidget>().map_err(err)?;
    panel
        .as_panel()
        .setContentAspectRatio(NSSize::new(width, height));
    Ok(())
}

#[cfg(target_os = "macos")]
fn add_resizable_mask(window: &WebviewWindow) -> Result<(), String> {
    use tauri_nspanel::{StyleMask, WebviewWindowExt};
    let panel = window.to_panel::<LiveWidget>().map_err(err)?;
    panel
        .add_style_mask(StyleMask::empty().resizable().value())
        .map_err(err)?;
    Ok(())
}

pub fn sync_login(app: &AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let auto = app.autolaunch();
    if enabled {
        auto.enable().map_err(err)
    } else {
        auto.disable().map_err(err)
    }
}

/// Top-left of a move event, in logical pixels.
pub fn logical_origin(window: &Window, position: tauri::PhysicalPosition<i32>) -> (i32, i32) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let logical = position.to_logical::<f64>(scale);
    (logical.x.round() as i32, logical.y.round() as i32)
}

/// macOS only: an NSPanel at status level with
/// `canJoinAllSpaces | stationary | fullScreenAuxiliary`.
/// The bits come from [`DesktopPolicy`], which `fullscreen_policy` and
/// `nspanel_bits_match_policy` both lock. A Linux test can check the numbers.
/// Seeing the widget over a full-screen app still takes a Mac.
#[cfg(target_os = "macos")]
pub(crate) fn apply_panel(window: &WebviewWindow, policy: &DesktopPolicy) -> Result<(), String> {
    use tauri_nspanel::{StyleMask, WebviewWindowExt};
    let panel = if window.label() == "alert" {
        window.to_panel::<GrokagatchiAlert>()
    } else {
        window.to_panel::<LiveWidget>()
    }
    .map_err(err)?;
    panel.set_level(policy.window_level);
    panel.set_floating_panel(policy.panel);
    panel.set_hides_on_deactivate(policy.hide_on_blur);
    panel.set_opaque(!policy.transparent);
    panel.set_transparent(policy.transparent);
    panel.set_has_shadow(policy.shadow);
    let behavior = tauri_nspanel::objc2_app_kit::NSWindowCollectionBehavior::from_bits_truncate(
        usize::try_from(policy.collection_behavior).unwrap_or(0),
    );
    panel.set_collection_behavior(behavior);
    if policy.nonactivating {
        panel
            .add_style_mask(StyleMask::empty().nonactivating_panel().value())
            .map_err(err)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn show_panel(window: &WebviewWindow) -> bool {
    use tauri_nspanel::ManagerExt;
    let Ok(panel) = window.app_handle().get_webview_panel(window.label()) else {
        return false;
    };
    panel.show();
    panel.order_front_regardless();
    panel.set_hides_on_deactivate(false);
    true
}

#[cfg(target_os = "macos")]
fn hide_panel(window: &WebviewWindow) -> bool {
    use tauri_nspanel::ManagerExt;
    let Ok(panel) = window.app_handle().get_webview_panel(window.label()) else {
        return false;
    };
    panel.hide();
    true
}

#[cfg(target_os = "macos")]
tauri_nspanel::panel! {
    LiveWidget {
        config: {
            can_become_key_window: true,
            is_floating_panel: true,
        }
    }
}

#[cfg(target_os = "macos")]
tauri_nspanel::panel! {
    GrokagatchiAlert {
        config: {
            can_become_key_window: false,
            can_become_main_window: false,
            is_floating_panel: true,
        }
    }
}

pub fn alert_window(main: &WebviewWindow) -> Result<WebviewWindow, String> {
    use tauri::Manager;
    let app = main.app_handle();
    let popup = if let Some(window) = app.get_webview_window("alert") {
        window
    } else {
        let url = tauri::WebviewUrl::App("index.html?panel=alert".into());
        let window = tauri::WebviewWindowBuilder::new(app, "alert", url)
            .title("Grokagatchi Alert")
            .inner_size(window::ALERT_WIDTH, window::ALERT_HEIGHT)
            .visible(false)
            .focused(false)
            .focusable(false)
            .accept_first_mouse(true)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .visible_on_all_workspaces(true)
            .build()
            .map_err(err)?;
        #[cfg(target_os = "macos")]
        apply_panel(&window, &window::desktop_policy())?;
        window
    };
    Ok(popup)
}

pub fn position_alert(
    main: &WebviewWindow,
    popup: &WebviewWindow,
    attached: bool,
) -> Result<window::AlertFrame, String> {
    let visible =
        attached && main.is_visible().unwrap_or(false) && !main.is_minimized().unwrap_or(false);
    let primary = main.primary_monitor().ok().flatten();
    let monitor = if visible {
        main.current_monitor().ok().flatten()
    } else {
        main.cursor_position().ok().and_then(|p| {
            #[cfg(target_os = "macos")]
            let p = p.to_logical::<f64>(primary.as_ref()?.scale_factor());
            main.monitor_from_point(p.x, p.y).ok().flatten()
        })
    }
    .or(primary)
    .ok_or("no monitor")?;
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let origin = area.position.to_logical::<f64>(scale);
    let size = area.size.to_logical::<f64>(scale);
    let device = if visible {
        let pos = main.outer_position().map_err(err)?.to_logical::<f64>(scale);
        let frame = main.outer_size().map_err(err)?.to_logical::<f64>(scale);
        Some(window::Rect {
            x: pos.x,
            y: pos.y,
            width: frame.width,
            height: frame.height,
        })
    } else {
        None
    };
    let frame = window::alert_frame(
        device,
        window::Rect {
            x: origin.x,
            y: origin.y,
            width: size.width,
            height: size.height,
        },
    );
    let position = LogicalPosition::new(frame.x, frame.y);
    #[cfg(not(target_os = "macos"))]
    let position = position.to_physical::<i32>(scale);
    popup.set_position(position).map_err(err)?;
    Ok(frame)
}
