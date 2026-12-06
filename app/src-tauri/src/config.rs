//! Saved server list (`<app config dir>/config.json`).
//!
//! Version 2 is the file this build writes. Older shapes are read once, at load:
//! an unversioned `servers` array in this directory or in the previous bundle
//! directory `dev.jasongnik.codexlive`, and — when a previous launch left
//! `window.json` or `settings.json` but never wrote a URL — the address those
//! builds connected to without saving it.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

pub const VERSION: u32 = 2;
const PREVIOUS_BUNDLE: &str = "dev.jasongnik.codexlive";
/// What builds before the empty default connected to when nobody had saved a list.
const PREVIOUS_SERVER: &str = "https://codex-live-box.tail380a71.ts.net";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Config {
    /// `2` is this build. Older files omit it.
    #[serde(default)]
    pub version: u32,
    /// One URL per line. Empty until someone pastes an address, or a previous install is migrated.
    pub servers: Vec<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: VERSION,
            servers: Vec::new(),
        }
    }
}

#[derive(Deserialize)]
struct RawConfig {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    servers: Vec<String>,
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

/// Read every older shape in `dir` once and return version 2.
/// A directory with no previous files is an empty list, and that empty list is
/// stamped so a later `window.json` is not treated as an upgrade.
pub fn load_dir(dir: &Path) -> Config {
    let file = dir.join("config.json");
    if let Some(raw) = read_raw(&file) {
        if raw.version >= VERSION {
            return Config {
                version: VERSION,
                servers: kept(raw.servers),
            };
        }
        let servers = kept(raw.servers);
        if !servers.is_empty() {
            return store(dir, servers);
        }
    }
    let legacy = dir
        .parent()
        .map(|parent| parent.join(PREVIOUS_BUNDLE))
        .filter(|legacy| legacy != dir);
    if let Some(legacy) = &legacy {
        if let Some(raw) = read_raw(&legacy.join("config.json")) {
            let servers = kept(raw.servers);
            if !servers.is_empty() {
                return store(dir, servers);
            }
        }
    }
    let used = prior_install(dir) || legacy.as_ref().is_some_and(|dir| prior_install(dir));
    if used {
        return store(dir, vec![PREVIOUS_SERVER.into()]);
    }
    let fresh = Config::default();
    if !file.is_file() {
        let _ = write(&file, &fresh);
    }
    fresh
}

/// A missing file is the empty default. A file that already has URLs is returned as saved.
pub fn load_path(path: &Path) -> Config {
    path.parent().map(load_dir).unwrap_or_default()
}

fn read_raw(path: &Path) -> Option<RawConfig> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn prior_install(dir: &Path) -> bool {
    dir.join("window.json").is_file() || dir.join("settings.json").is_file()
}

fn store(dir: &Path, servers: Vec<String>) -> Config {
    let config = Config {
        version: VERSION,
        servers,
    };
    let _ = write(&dir.join("config.json"), &config);
    config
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

/// Trims, drops blanks and duplicates, and requires absolute http(s) URLs.
pub fn normalize(servers: Vec<String>) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for s in servers {
        let s = s.trim().trim_end_matches('/').to_string();
        if s.is_empty() || out.contains(&s) {
            continue;
        }
        let u = url::Url::parse(&s).map_err(|e| format!("{s}: {e}"))?;
        if !matches!(u.scheme(), "http" | "https") || u.host().is_none() {
            return Err(format!("{s}: must be an http:// or https:// URL"));
        }
        out.push(s);
    }
    if out.is_empty() {
        return Err("add at least one server URL".into());
    }
    Ok(out)
}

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
        assert_eq!(migrated.servers, vec![PREVIOUS_SERVER.to_string()]);
        assert!(migrated.version >= VERSION);
        let written = std::fs::read_to_string(app.join("config.json")).unwrap();
        assert!(written.contains(PREVIOUS_SERVER));
        std::fs::remove_file(app.join("window.json")).unwrap();
        assert_eq!(load_dir(&app).servers, vec![PREVIOUS_SERVER.to_string()]);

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
        let _ = std::fs::remove_dir_all(&root);
    }
}
