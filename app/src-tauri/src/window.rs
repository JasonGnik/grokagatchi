//! Where the floating widget sits, and whether it is the egg or the charm.
//!
//! This is the only record of that. The OS window is never minimized: `collapsed`
//! is a small charm the shell draws, and `expanded` is the device. Position is the
//! window's top-left in logical pixels. Launch-at-login is the same record so a
//! relaunch restores one thing, not three.

use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// `canJoinAllSpaces`. The window is on every Space.
pub const JOIN_ALL_SPACES: u64 = 1 << 0;
/// `stationary`. Mission Control does not sweep the widget away.
pub const STATIONARY: u64 = 1 << 4;
/// `fullScreenAuxiliary`. The window may share a Space with a full-screen app.
pub const FULL_SCREEN_AUXILIARY: u64 = 1 << 8;
/// `NSStatusWindowLevel`. A panel level, above `NSFloatingWindowLevel` (4).
pub const STATUS_LEVEL: i64 = 25;

/// What we ask the desktop for. Platform code applies this; it does not invent a second policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopPolicy {
    /// Show the widget when the process starts. The tray is a later hide/show.
    pub open_on_launch: bool,
    /// Losing focus must not hide the widget.
    pub hide_on_blur: bool,
    pub decorations: bool,
    pub transparent: bool,
    pub shadow: bool,
    pub always_on_top: bool,
    pub all_spaces: bool,
    pub skip_taskbar: bool,
    /// macOS `ActivationPolicy::Accessory`: no Dock icon. Other desktops skip the taskbar.
    pub accessory: bool,
    /// Convert the macOS window to an NSPanel. That is what full-screen Spaces actually honor.
    pub panel: bool,
    /// `NSWindowStyleMaskNonactivatingPanel`: clicks do not pull the app to the foreground.
    pub nonactivating: bool,
    /// `NSWindowCollectionBehavior` bits. See the constants above.
    pub collection_behavior: u64,
    /// `NSWindow` level. `25` is `NSStatusWindowLevel`.
    pub window_level: i64,
}

pub fn desktop_policy() -> DesktopPolicy {
    DesktopPolicy {
        open_on_launch: true,
        hide_on_blur: false,
        decorations: false,
        transparent: true,
        shadow: false,
        always_on_top: true,
        all_spaces: true,
        skip_taskbar: true,
        accessory: true,
        panel: true,
        nonactivating: true,
        collection_behavior: JOIN_ALL_SPACES | STATIONARY | FULL_SCREEN_AUXILIARY,
        window_level: STATUS_LEVEL,
    }
}

/// Logical size of the window for one placement. The shell fills this rect.
/// Pixels outside the egg stay transparent, so the window's rectangle is not a black box.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frame {
    pub width: u32,
    pub height: u32,
}

/// Expanded is the device. Collapsed is the charm. There is no OS minimize.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    #[default]
    Expanded,
    Collapsed,
}

impl Placement {
    pub fn frame(self) -> Frame {
        match self {
            // The Tamagotchi shell is 400×500. The charm window is 84×100.
            // CSS uses the same numbers, and `window_state` reports them.
            Placement::Expanded => Frame {
                width: 400,
                height: 500,
            },
            Placement::Collapsed => Frame {
                width: 84,
                height: 100,
            },
        }
    }
}

pub const ALERT_WIDTH: f64 = 180.0;
pub const ALERT_HEIGHT: f64 = 54.0;

#[derive(Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize)]
pub struct AlertFrame {
    pub x: f64,
    pub y: f64,
    pub side: Option<&'static str>,
}

pub fn alert_frame(main: Option<Rect>, area: Rect) -> AlertFrame {
    let right = area.x + area.width;
    let clamp_x = |x: f64| x.min(right - ALERT_WIDTH).max(area.x);
    let clamp_y = |y: f64| y.min(area.y + area.height - ALERT_HEIGHT).max(area.y);
    let Some(main) = main else {
        return AlertFrame {
            x: clamp_x(right - ALERT_WIDTH - 16.0),
            y: clamp_y(area.y + 16.0),
            side: None,
        };
    };

    let center = main.x + main.width / 2.0;
    let shoulder = main.y + main.height * 0.22;
    let y = clamp_y(shoulder - ALERT_HEIGHT);
    let offset = ((y + ALERT_HEIGHT - shoulder) * 0.5).clamp(0.0, 16.0) - 2.0;
    let right_x = center + offset;
    let left_x = center - offset - ALERT_WIDTH;
    let (side, x) = if right_x + ALERT_WIDTH <= right || right - center >= center - area.x {
        ("right", right_x)
    } else {
        ("left", left_x)
    };
    AlertFrame {
        x: clamp_x(x),
        y,
        side: Some(side),
    }
}

fn login_on_by_default() -> bool {
    true
}

/// The window's size as one value: 1.00 is the base frame, 2.00 is the largest.
/// The egg multiplies 400×500 by this. Screen-only multiplies its own base by it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Scale(f64);

impl Scale {
    pub fn new(value: f64) -> Self {
        Self::or(value, 1.0)
    }

    pub fn or(value: f64, fallback: f64) -> Self {
        let fallback = if fallback.is_finite() { fallback } else { 1.0 };
        let value = if value.is_finite() { value } else { fallback };
        let min = SHELL_SCALE_MIN.min(SCREEN_SCALE_MIN);
        let max = SHELL_SCALE_MAX.max(SCREEN_SCALE_MAX);
        Self(((value * 100.0).round() / 100.0).clamp(min, max))
    }

    pub fn get(self) -> f64 {
        self.0
    }
}

impl PartialEq<f64> for Scale {
    fn eq(&self, other: &f64) -> bool {
        (self.0 - other).abs() < 0.001
    }
}

/// The persisted widget. `width` and `height` are not stored; they come from [`Placement::frame`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowChrome {
    pub placement: Placement,
    #[serde(default)]
    pub x: Option<i32>,
    #[serde(default)]
    pub y: Option<i32>,
    #[serde(default = "login_on_by_default")]
    pub launch_at_login: bool,
    /// Uniform scale of the egg. 1 is 400×500. The charm ignores this.
    #[serde(default = "shell_scale_default")]
    pub scale: Scale,
    /// The LCD fills the window, with no shell around it.
    #[serde(default)]
    pub screen: bool,
    /// Uniform scale of the screen-only window. 1.75 is the first open.
    /// The webview then reflows and `fit_window` matches the page height.
    #[serde(default = "screen_scale_default")]
    pub screen_scale: Scale,
}

pub const SHELL_W: f64 = 400.0;
pub const SHELL_H: f64 = 500.0;
/// Screen-only frame before the page reflows: 300px LCD plus the 8px padding.
pub const SCREEN_W: f64 = 316.0;
pub const SCREEN_H: f64 = 300.0;
pub const SHELL_SCALE_MIN: f64 = 0.6;
pub const SHELL_SCALE_MAX: f64 = 2.0;
pub const SCREEN_SCALE_MIN: f64 = 0.6;
pub const SCREEN_SCALE_MAX: f64 = 2.0;

fn shell_scale_default() -> Scale {
    Scale::new(1.0)
}

fn screen_scale_default() -> Scale {
    Scale::or(1.75, 1.75)
}

impl Default for WindowChrome {
    fn default() -> Self {
        Self {
            placement: Placement::Expanded,
            x: None,
            y: None,
            launch_at_login: true,
            scale: shell_scale_default(),
            screen: false,
            screen_scale: screen_scale_default(),
        }
    }
}

/// What the webview reads. Size is derived so the shell and the window cannot disagree.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WindowSnapshot {
    pub placement: Placement,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub launch_at_login: bool,
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub screen: bool,
    pub screen_scale: f64,
}

impl WindowChrome {
    /// The window size. Collapsed is always the charm. Otherwise the egg or the
    /// screen-only LCD, scaled uniformly so the picture keeps its aspect ratio.
    pub fn frame(&self) -> Frame {
        if self.placement == Placement::Collapsed {
            return Placement::Collapsed.frame();
        }
        if self.screen {
            let scale = self.screen_scale.get();
            return Frame {
                width: (SCREEN_W * scale).round() as u32,
                height: (SCREEN_H * scale).round() as u32,
            };
        }
        let scale = self.scale.get();
        Frame {
            width: (SHELL_W * scale).round() as u32,
            height: (SHELL_H * scale).round() as u32,
        }
    }

    pub fn snapshot(&self) -> WindowSnapshot {
        let frame = self.frame();
        WindowSnapshot {
            placement: self.placement,
            x: self.x,
            y: self.y,
            launch_at_login: self.launch_at_login,
            width: frame.width,
            height: frame.height,
            scale: self.scale.get(),
            screen: self.screen,
            screen_scale: self.screen_scale.get(),
        }
    }

    /// A live resize. `changed` means the saved scale moved. `snap` is the size to
    /// apply once the drag has settled, so `set_size` does not cancel the drag.
    pub fn note_resize(&mut self, logical_w: f64, logical_h: f64) -> (bool, Option<Frame>) {
        if self.placement == Placement::Collapsed {
            let frame = Placement::Collapsed.frame();
            let off = (logical_w - frame.width as f64).abs() > 1.0
                || (logical_h - frame.height as f64).abs() > 1.0;
            return (false, if off { Some(frame) } else { None });
        }
        if !logical_w.is_finite() || !logical_h.is_finite() || logical_w < 40.0 {
            return (false, None);
        }
        if self.screen {
            let scale = Scale::or(logical_w / SCREEN_W, 1.75);
            let changed = (self.screen_scale.get() - scale.get()).abs() > 0.001;
            self.screen_scale = scale;
            let width = (SCREEN_W * scale.get()).round();
            let height = logical_h.clamp(72.0, 1200.0).round();
            let snap = if (logical_w - width).abs() > 0.5 {
                Some(Frame {
                    width: width as u32,
                    height: height as u32,
                })
            } else {
                None
            };
            return (changed, snap);
        }
        // The smaller axis wins, so a drag that shortens either side shrinks
        // and the snap never grows the window back.
        let scale = Scale::new((logical_w / SHELL_W).min(logical_h / SHELL_H));
        let changed = (self.scale.get() - scale.get()).abs() > 0.001;
        self.scale = scale;
        let width = (SHELL_W * scale.get()).round();
        let height = (SHELL_H * scale.get()).round();
        let snap = if (logical_w - width).abs() > 0.5 || (logical_h - height).abs() > 0.5 {
            Some(Frame {
                width: width as u32,
                height: height as u32,
            })
        } else {
            None
        };
        (changed, snap)
    }

    /// Remember a top-left in logical pixels. Returns whether it changed.
    pub fn note_position(&mut self, x: i32, y: i32) -> bool {
        let next = (Some(x), Some(y));
        if (self.x, self.y) == next {
            return false;
        }
        self.x = Some(x);
        self.y = Some(y);
        true
    }
}

/// A bad or missing file is the default widget: expanded, unplaced, login on.
pub fn parse(text: &str) -> WindowChrome {
    let mut chrome: WindowChrome = serde_json::from_str(text).unwrap_or_default();
    chrome.scale = Scale::new(chrome.scale.get());
    chrome.screen_scale = Scale::or(chrome.screen_scale.get(), 1.75);
    chrome
}

pub fn load_path(path: &Path) -> WindowChrome {
    std::fs::read_to_string(path)
        .map(|text| parse(&text))
        .unwrap_or_default()
}

pub fn save_path(path: &Path, chrome: &WindowChrome) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_string_pretty(chrome).expect("window chrome serializes");
    std::fs::write(path, json + "\n")
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("window.json"))
}

pub fn load(app: &AppHandle) -> WindowChrome {
    path(app).map(|p| load_path(&p)).unwrap_or_default()
}

pub fn save(app: &AppHandle, chrome: &WindowChrome) -> Result<(), String> {
    let path = path(app).ok_or("no app config dir")?;
    save_path(&path, chrome).map_err(|err| format!("can't write {}: {err}", path.display()))
}

/// Reject a measurement that is not a real shell size. Non-finite numbers fall back to the egg.
pub fn clamp_frame(width: f64, height: f64) -> (f64, f64) {
    if !width.is_finite() || !height.is_finite() {
        let frame = Placement::Expanded.frame();
        return (frame.width as f64, frame.height as f64);
    }
    (
        width.clamp(72.0, 900.0).round(),
        height.clamp(72.0, 1200.0).round(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alert_placement() {
        #[derive(Deserialize)]
        struct Case {
            name: String,
            main: Option<Rect>,
            area: Rect,
            expected: serde_json::Value,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../src/alert-placement.cases.json")).unwrap();
        for case in cases {
            let frame = alert_frame(case.main, case.area);
            let expected = case.expected;
            assert_eq!(
                serde_json::json!(frame.side),
                expected["side"],
                "{}",
                case.name
            );
            for (key, value) in [("x", frame.x), ("y", frame.y)] {
                assert!(
                    (value - expected[key].as_f64().unwrap()).abs() < 0.001,
                    "{} {key}: {value}",
                    case.name
                );
            }
        }
    }

    #[test]
    fn fullscreen_policy() {
        let policy = desktop_policy();
        assert!(policy.open_on_launch);
        assert!(!policy.hide_on_blur);
        assert!(!policy.decorations);
        assert!(policy.transparent);
        assert!(!policy.shadow);
        assert!(policy.always_on_top);
        assert!(policy.all_spaces);
        assert!(policy.skip_taskbar);
        assert!(policy.accessory);
        assert!(policy.panel);
        assert!(policy.nonactivating);
        assert_eq!(policy.window_level, STATUS_LEVEL, "NSStatusWindowLevel");
        assert_eq!(
            policy.collection_behavior & JOIN_ALL_SPACES,
            JOIN_ALL_SPACES
        );
        assert_eq!(
            policy.collection_behavior & FULL_SCREEN_AUXILIARY,
            FULL_SCREEN_AUXILIARY
        );
        assert_eq!(policy.collection_behavior & STATIONARY, STATIONARY);
        assert_eq!(
            policy.collection_behavior,
            JOIN_ALL_SPACES | STATIONARY | FULL_SCREEN_AUXILIARY
        );
    }

    #[test]
    fn frames_match_the_shell() {
        assert_eq!(
            Placement::Expanded.frame(),
            Frame {
                width: 400,
                height: 500
            }
        );
        assert_eq!(
            Placement::Collapsed.frame(),
            Frame {
                width: 84,
                height: 100
            }
        );
        let snap = WindowChrome::default().snapshot();
        assert_eq!((snap.width, snap.height), (400, 500));
        assert!(snap.launch_at_login);
        assert_eq!(snap.placement, Placement::Expanded);
        assert_eq!((snap.x, snap.y), (None, None));
    }

    #[test]
    fn chrome_roundtrip() {
        let dir = std::env::temp_dir().join(format!("codex-live-window-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("window.json");

        assert_eq!(load_path(&path), WindowChrome::default());
        assert_eq!(parse("not json"), WindowChrome::default());
        // A file from before launch-at-login existed stays on.
        let partial: WindowChrome = parse(r#"{"placement":"collapsed","x":12,"y":-4}"#);
        assert!(partial.launch_at_login);
        assert_eq!(partial.placement, Placement::Collapsed);
        assert_eq!((partial.x, partial.y), (Some(12), Some(-4)));

        let mut chrome = WindowChrome::default();
        assert!(chrome.note_position(320, 48));
        assert!(!chrome.note_position(320, 48));
        chrome.placement = Placement::Collapsed;
        chrome.launch_at_login = false;
        save_path(&path, &chrome).unwrap();
        let loaded = load_path(&path);
        assert_eq!(loaded, chrome);
        assert_eq!(loaded.snapshot().width, 84);
        assert_eq!(loaded.scale, 1.0);
        assert!(!loaded.screen);
        assert_eq!(loaded.screen_scale, 1.75);

        chrome.placement = Placement::Expanded;
        chrome.scale = Scale::new(1.5);
        chrome.screen = true;
        chrome.screen_scale = Scale::new(2.0);
        save_path(&path, &chrome).unwrap();
        let scaled = load_path(&path);
        assert_eq!(scaled.snapshot().width, 632);
        assert_eq!(scaled.snapshot().height, 600);
        assert_eq!(
            WindowChrome {
                screen: false,
                ..scaled.clone()
            }
            .frame(),
            Frame {
                width: 600,
                height: 750
            }
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resize_keeps_ratio_and_bounds() {
        let mut chrome = WindowChrome::default();
        let (changed, snap) = chrome.note_resize(460.0, 560.0);
        assert!(changed);
        assert_eq!(chrome.scale, 1.12);
        assert_eq!(
            snap,
            Some(Frame {
                width: 448,
                height: 560
            })
        );
        let (again, _) = chrome.note_resize(448.0, 560.0);
        assert!(!again);
        chrome.note_resize(900.0, 2000.0);
        assert_eq!(chrome.scale, 2.0);
        assert_eq!(chrome.frame().width, 800);
        assert_eq!(chrome.frame().height, 1000);
        chrome.note_resize(100.0, 100.0);
        assert_eq!(chrome.scale, 0.6);
        chrome.placement = Placement::Collapsed;
        let (changed, snap) = chrome.note_resize(200.0, 200.0);
        assert!(!changed);
        assert_eq!(chrome.scale, 0.6);
        assert_eq!(
            snap,
            Some(Frame {
                width: 84,
                height: 100
            })
        );
        chrome.placement = Placement::Expanded;
        chrome.screen = true;
        chrome.screen_scale = Scale::new(1.0);
        let (changed, snap) = chrome.note_resize(500.0, 640.0);
        assert!(changed);
        assert_eq!(chrome.screen_scale, 1.58);
        assert_eq!(snap.unwrap().height, 640);
        let (_, none) = chrome.note_resize(0.0, 0.0);
        assert!(none.is_none());
        assert_eq!(chrome.screen_scale, 1.58);
    }

    #[test]
    fn scale_shrinks_from_150_and_stops_at_the_minimum() {
        let mut chrome = WindowChrome {
            scale: Scale::new(1.5),
            ..WindowChrome::default()
        };
        chrome.note_resize(520.0, 700.0);
        assert!(chrome.scale.get() < 1.5, "{}", chrome.scale.get());
        assert!(chrome.scale.get() >= SHELL_SCALE_MIN);
        let frame = chrome.frame();
        assert!(frame.width < 600, "{}", frame.width);
        assert_eq!(frame.width * 5, frame.height * 4);
        chrome.note_resize(80.0, 90.0);
        assert_eq!(chrome.scale, 0.6);
        assert_eq!(chrome.frame().width, 240);

        let mut screen = WindowChrome {
            screen: true,
            screen_scale: Scale::new(1.5),
            ..WindowChrome::default()
        };
        screen.note_resize(400.0, 500.0);
        assert!(
            screen.screen_scale.get() < 1.5,
            "{}",
            screen.screen_scale.get()
        );
        assert!(screen.screen_scale.get() >= SCREEN_SCALE_MIN);
        screen.note_resize(100.0, 400.0);
        assert_eq!(screen.screen_scale, 0.6);
    }

    #[test]
    fn clamp_rejects_nonsense() {
        assert_eq!(clamp_frame(400.2, 499.6), (400.0, 500.0));
        assert_eq!(clamp_frame(10.0, 9_999.0), (72.0, 1200.0));
        assert_eq!(clamp_frame(f64::NAN, 10.0), (400.0, 500.0));
    }

    /// The integers `apply_panel` passes to AppKit are the ones `fullscreen_policy` locks.
    /// This runs on a Mac, where the nspanel types exist, and fails if those builders drift.
    #[cfg(target_os = "macos")]
    #[test]
    fn nspanel_bits_match_policy() {
        let policy = desktop_policy();
        let behavior = tauri_nspanel::CollectionBehavior::new()
            .can_join_all_spaces()
            .stationary()
            .full_screen_auxiliary();
        assert_eq!(behavior.value().bits() as u64, policy.collection_behavior);
        assert_eq!(
            tauri_nspanel::PanelLevel::Status.value(),
            policy.window_level
        );
    }
}
