//! Saved server list (`<app config dir>/config.json`).
//!
//! Servers mode with an empty list opens setup.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

pub const LEGACY_LOCAL: &str = "http://127.0.0.1:8787";
pub const VERSION: u32 = 2;
const PREVIOUS_BUNDLE: &str = "dev.jasongnik.codexlive";

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    #[default]
    Servers,
    Demo,
    Local,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Config {
    /// `2` is this build. Older files omit it.
    #[serde(default)]
    pub version: u32,
    /// One URL per line. Empty until someone pastes an address, or a previous install is migrated.
    #[serde(default)]
    pub servers: Vec<String>,
    #[serde(default)]
    pub mode: Mode,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: VERSION,
            servers: Vec::new(),
            mode: Mode::Servers,
        }
    }
}

impl Config {
    pub fn active_servers(&self) -> &[String] {
        match self.mode {
            Mode::Demo | Mode::Local => &[],
            Mode::Servers => &self.servers,
        }
    }
}

fn path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("config.json"))
}

pub fn load(app: &AppHandle) -> Config {
    path(app).as_deref().map(load_path).unwrap_or_default()
}

/// Prefer the current file, including an intentionally empty list.
pub fn load_dir(dir: &Path) -> Config {
    let file = dir.join("config.json");
    let source = if file.exists() {
        file.clone()
    } else {
        dir.parent()
            .unwrap_or(dir)
            .join(PREVIOUS_BUNDLE)
            .join("config.json")
    };
    let mut config = std::fs::read_to_string(&source)
        .ok()
        .and_then(|text| serde_json::from_str::<Config>(&text).ok())
        .unwrap_or_default();
    let legacy = config.mode == Mode::Servers && config.servers == [LEGACY_LOCAL];
    if legacy {
        config.mode = Mode::Local;
        config.servers.clear();
    }
    config.servers = kept(config.servers);
    if legacy || source != file || config.version < VERSION {
        config.version = VERSION;
        let _ = write(&file, &config);
    }
    config
}

/// A missing file is the empty default. A file that already has URLs is returned as saved.
pub fn load_path(path: &Path) -> Config {
    path.parent().map(load_dir).unwrap_or_default()
}

/// Keep the URLs [`normalize`] would accept, and skip the rest.
/// One bad line in an old file must not drop the addresses next to it.
fn kept(servers: Vec<String>) -> Vec<String> {
    if let Ok(servers) = normalize(servers.clone()) {
        return servers;
    }
    servers
        .into_iter()
        .filter_map(|url| normalize(vec![url]).ok())
        .flatten()
        .collect()
}

pub fn save(app: &AppHandle, config: &Config) -> Result<(), String> {
    let file = path(app).ok_or("no app config dir")?;
    write(&file, config).map_err(|e| format!("can't write {}: {e}", file.display()))
}

fn write(path: &Path, config: &Config) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let json = serde_json::to_string_pretty(config).expect("config serializes");
    std::fs::write(path, json + "\n")
}

pub use crate::urls::normalize;

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("grokagatchi-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn normalize_trims_dedups_and_validates() {
        let got = normalize(vec![
            " http://127.0.0.1:8787/ ".into(),
            "".into(),
            "http://127.0.0.1:8787".into(),
            "https://box.ts.net".into(),
        ])
        .unwrap();
        assert_eq!(got, vec!["http://127.0.0.1:8787", "https://box.ts.net"]);
        assert!(normalize(vec!["ftp://x".into()]).is_err());
        assert!(normalize(vec!["box.ts.net".into()]).is_err());
        assert!(normalize(vec!["  ".into()]).is_err());
    }

    #[test]
    fn fresh_config_has_no_host() {
        let fresh = Config::default();
        assert!(fresh.servers.is_empty());
        let dumped = format!("{fresh:?}");
        assert!(!dumped.contains("http"));
        assert!(!dumped.contains("ts.net"));
        assert!(!dumped.contains("tail"));
        let dir = scratch("cfg");
        let path = dir.join("config.json");
        let missing = load_path(&path);
        assert!(missing.servers.is_empty(), "{missing:?}");
        let stamped = std::fs::read_to_string(&path).unwrap();
        assert!(stamped.contains("\"version\": 2"));
        assert!(!stamped.contains("ts.net"));
        let saved = Config {
            servers: vec!["https://bots.example".into()],
            ..Config::default()
        };
        write(&path, &saved).unwrap();
        let loaded = load_path(&path);
        assert_eq!(loaded, saved);
        let on_disk = std::fs::read_to_string(&path).unwrap();
        assert!(on_disk.contains("https://bots.example"));
        assert!(!on_disk.contains("ts.net"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn previous_build_keeps_its_server_and_a_fresh_install_does_not() {
        let root = scratch("migrate");
        let app = root.join("dev.jasongnik.grokagatchi");
        let old = root.join(PREVIOUS_BUNDLE);
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&old).unwrap();

        // A fresh directory has no server, so the device stays on Setup.
        let fresh = load_dir(&app);
        assert!(fresh.servers.is_empty(), "{fresh:?}");
        std::fs::write(app.join("window.json"), "{}\n").unwrap();
        let again = load_dir(&app);
        assert!(
            again.servers.is_empty(),
            "a window saved by this build must not invent a server: {again:?}"
        );

        // Start over as an upgrade: the previous build wrote a window and no URL.
        let _ = std::fs::remove_dir_all(&app);
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(app.join("window.json"), "{\"placement\":\"expanded\"}\n").unwrap();
        let migrated = load_dir(&app);
        assert!(migrated.servers.is_empty());
        std::fs::write(app.join("config.json"), r#"{"servers":["  "]} "#).unwrap();
        assert_eq!(load_dir(&app), Config::default());

        // An address the previous build actually saved wins over that default.
        let _ = std::fs::remove_dir_all(&app);
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            app.join("config.json"),
            "{\"servers\":[\"https://bots.example\"]}\n",
        )
        .unwrap();
        std::fs::write(app.join("settings.json"), "{}\n").unwrap();
        let saved = load_dir(&app);
        assert_eq!(saved.servers, vec!["https://bots.example".to_string()]);
        assert!(!saved.servers.iter().any(|url| url.contains("ts.net")));

        // The same list, written under the old bundle id, is the list too.
        let _ = std::fs::remove_dir_all(&app);
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(
            old.join("config.json"),
            "{\"servers\":[\"https://old.example/\"]}\n",
        )
        .unwrap();
        let from_old = load_dir(&app);
        assert_eq!(from_old.servers, vec!["https://old.example".to_string()]);
        let demo = Config {
            mode: Mode::Demo,
            ..from_old.clone()
        };
        write(&app.join("config.json"), &demo).unwrap();
        let mut loaded = load_dir(&app);
        assert!(loaded.active_servers().is_empty());
        loaded.mode = Mode::Servers;
        assert_eq!(loaded, from_old);
        write(&app.join("config.json"), &Config::default()).unwrap();
        assert!(load_dir(&app).servers.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migrate_only_exact_saved_local_choice() {
        let dir = scratch("local-mode");
        let file = dir.join("config.json");
        for (mode, servers, expected) in [
            (Mode::Servers, vec![LEGACY_LOCAL], Mode::Local),
            (Mode::Demo, vec![LEGACY_LOCAL], Mode::Demo),
            (Mode::Servers, vec!["https://remote.example"], Mode::Servers),
            (
                Mode::Servers,
                vec![LEGACY_LOCAL, "https://remote.example"],
                Mode::Servers,
            ),
            (Mode::Servers, vec!["http://127.0.0.1:9999"], Mode::Servers),
        ] {
            write(
                &file,
                &Config {
                    mode,
                    servers: servers.into_iter().map(String::from).collect(),
                    ..Config::default()
                },
            )
            .unwrap();
            assert_eq!(load_dir(&dir).mode, expected);
            assert_eq!(load_dir(&dir).mode, expected);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
