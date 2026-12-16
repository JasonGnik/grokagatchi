//! Local appearance (`<app config dir>/settings.json`).
//!
//! Which shell is selected, and which pixel character each bot uses. The drawings
//! live in the webview catalog. This file only stores the ids. Window placement
//! and position stay in `window.json`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// Lemon Pop is the default shell. Smoke and Bubble are the other catalog ids.
/// An unknown id is kept so a later catalog can resolve it.
pub const DEFAULT_SHELL: &str = "lemon-pop";

fn default_shell() -> String {
    DEFAULT_SHELL.to_string()
}

fn default_true() -> bool {
    true
}

/// `shell` is a catalog id. `characters` maps a bot's display name to a pool key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalSettings {
    #[serde(default = "default_shell")]
    pub shell: String,
    #[serde(default)]
    pub characters: BTreeMap<String, String>,
    #[serde(default = "default_true")]
    pub notifications: bool,
    #[serde(default = "default_true")]
    pub alert_sound: bool,
}

impl Default for LocalSettings {
    fn default() -> Self {
        Self {
            shell: default_shell(),
            characters: BTreeMap::new(),
            notifications: true,
            alert_sound: true,
        }
    }
}

fn normalize(mut settings: LocalSettings) -> LocalSettings {
    let shell = settings.shell.trim();
    settings.shell = if shell.is_empty() {
        default_shell()
    } else {
        shell.to_string()
    };
    settings
}

/// A bad or missing file is Lemon Pop and an empty character map.
pub fn parse(text: &str) -> LocalSettings {
    normalize(serde_json::from_str(text).unwrap_or_default())
}

pub fn load_path(path: &Path) -> LocalSettings {
    std::fs::read_to_string(path)
        .map(|text| parse(&text))
        .unwrap_or_default()
}

pub fn save_path(path: &Path, settings: &LocalSettings) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_string_pretty(settings).expect("settings serialize");
    std::fs::write(path, json + "\n")
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|dir| dir.join("settings.json"))
}

/// Load settings, and write the default file when it is not there yet so the
/// empty character map exists on disk.
/// Replace the file and return the normalized settings.
pub fn store(app: &AppHandle, settings: LocalSettings) -> Result<LocalSettings, String> {
    let settings = normalize(settings);
    let path = path(app).ok_or("no app config dir")?;
    save_path(&path, &settings).map_err(|err| format!("can't write {}: {err}", path.display()))?;
    Ok(settings)
}

pub fn ensure(app: &AppHandle) -> LocalSettings {
    let Some(path) = path(app) else {
        return LocalSettings::default();
    };
    if path.is_file() {
        return load_path(&path);
    }
    let settings = LocalSettings::default();
    let _ = save_path(&path, &settings);
    settings
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alert_sound_defaults_on_for_existing_settings() {
        assert!(LocalSettings::default().alert_sound);
        assert!(parse("{}").alert_sound);
        let old = parse(r#"{"notifications":false}"#);
        assert!(!old.notifications);
        assert!(old.alert_sound);
        let muted = parse(r#"{"alert_sound":false}"#);
        assert!(muted.notifications);
        assert!(!muted.alert_sound);
    }

    #[test]
    fn settings_roundtrip() {
        let dir = std::env::temp_dir().join(format!("codex-live-settings-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        assert_eq!(load_path(&path), LocalSettings::default());
        assert_eq!(parse("not json"), LocalSettings::default());
        assert_eq!(parse("{}").shell, DEFAULT_SHELL);
        assert!(parse("{}").characters.is_empty());
        assert!(parse("{}").notifications);
        assert!(LocalSettings::default().notifications);
        assert_eq!(parse(r#"{"shell":"  "}"#).shell, DEFAULT_SHELL);

        // A shell id the catalog does not know yet is kept for the next drawings.
        let later = parse(r#"{"shell":"smoke","characters":{"zeta":"pip","alpha":"bit"}}"#);
        assert_eq!(later.shell, "smoke");
        assert_eq!(
            later
                .characters
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str()))
                .collect::<Vec<_>>(),
            vec![("alpha", "bit"), ("zeta", "pip")]
        );

        let mut settings = LocalSettings::default();
        assert_eq!(settings.shell, "lemon-pop");
        assert!(settings.characters.is_empty());
        settings.characters.insert("web-app".into(), "pip".into());
        settings.alert_sound = false;
        save_path(&path, &settings).unwrap();
        assert_eq!(load_path(&path), settings);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
