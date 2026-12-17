use crate::naming::BotMap;
use crate::source::claude::ClaudeSource;
use crate::source::cloud_http::{self, UreqGet};
use crate::source::codex::CodexSource;
use crate::source::codex_cloud::CodexCloudSource;
use crate::source::gemini::GeminiSource;
use crate::source::grok::GrokSource;
use crate::source::grok_cloud::GrokCloudSource;
use crate::source::opencode::OpenCodeSource;
use crate::source::read::{bounded_text, regular_file};
use crate::source::{SessionSource, SnapshotRequest};
use clap::Parser;
use std::fmt;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;

/// Public GitHub, or a loopback stand-in. Any other host is ignored so a token cannot be sent there.
fn github_base() -> String {
    let Ok(value) = std::env::var("GROK_GITHUB_API") else {
        return "https://api.github.com".to_string();
    };
    let value = value.trim().trim_end_matches('/').to_string();
    if value == "https://api.github.com"
        || value.starts_with("http://127.0.0.1:")
        || value.starts_with("http://localhost:")
    {
        value
    } else {
        "https://api.github.com".to_string()
    }
}

/// `GITHUB_TOKEN` or `GH_TOKEN`. The value is never logged.
fn github_token() -> Option<String> {
    for name in ["GITHUB_TOKEN", "GH_TOKEN"] {
        let Ok(value) = std::env::var(name) else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() || value.len() > 300 || value.chars().any(|c| c.is_whitespace()) {
            continue;
        }
        return Some(value.to_string());
    }
    None
}

fn loopback_address(value: &str) -> Result<SocketAddr, &'static str> {
    value
        .parse::<SocketAddr>()
        .ok()
        .filter(|addr| addr.ip().is_loopback())
        .ok_or("expected a loopback address and port")
}

fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn default_codex_home() -> PathBuf {
    home_dir().join(".codex")
}

fn default_claude_dir() -> PathBuf {
    home_dir().join(".claude")
}

fn default_gemini_dir() -> PathBuf {
    home_dir().join(".gemini")
}

fn default_grok_home() -> PathBuf {
    home_dir().join(".grok")
}

fn default_opencode_db_path() -> PathBuf {
    home_dir()
        .join(".local")
        .join("share")
        .join("opencode")
        .join("opencode.db")
}

fn default_bots_path() -> PathBuf {
    home_dir().join(".grokagatchi").join("bots.json")
}

/// Every environment argument sets `hide_env_values` so `--help` prints the
/// variable name and never the value. The dashboard key has no CLI flag.
#[derive(Debug, Clone, Parser)]
#[command(
    name = "codex-live-server",
    version,
    about = "Read-only JSON/SSE feed of local Codex sessions"
)]
pub struct Config {
    #[arg(
        long,
        env = "CODEX_HOME",
        hide_env_values = true,
        default_value_os_t = default_codex_home()
    )]
    pub codex_home: PathBuf,
    /// Claude Code home. Sessions are `<dir>/projects/**/*.jsonl`.
    #[arg(
        long,
        env = "CLAUDE_DIR",
        hide_env_values = true,
        default_value_os_t = default_claude_dir()
    )]
    pub claude_dir: PathBuf,
    /// Gemini CLI home. Chats are `<dir>/tmp/**/chats/`.
    #[arg(
        long,
        env = "GEMINI_DIR",
        hide_env_values = true,
        default_value_os_t = default_gemini_dir()
    )]
    pub gemini_dir: PathBuf,
    /// Grok Build home. Sessions are `<dir>/sessions/`.
    #[arg(
        long,
        env = "GROK_HOME",
        hide_env_values = true,
        default_value_os_t = default_grok_home()
    )]
    pub grok_home: PathBuf,
    /// OpenCode SQLite store. Opened read-only with `mode=ro`.
    #[arg(
        long,
        env = "OPENCODE_DB_PATH",
        hide_env_values = true,
        default_value_os_t = default_opencode_db_path()
    )]
    pub opencode_db_path: PathBuf,
    #[arg(skip = BotMap::defaults())]
    pub bots: BotMap,
    /// Fallback file for folder names and optional colors.
    #[arg(
        long,
        env = "BOTS_PATH",
        hide_env_values = true,
        default_value_os_t = default_bots_path()
    )]
    pub bots_path: PathBuf,
    #[arg(
        long,
        env = "WORKSPACE",
        hide_env_values = true,
        default_value = "/workspace"
    )]
    pub workspace: PathBuf,
    #[arg(
        long,
        env = "RUNS_DIR",
        hide_env_values = true,
        default_value = "/workspace/playbooks/software-factory/runs"
    )]
    pub runs_dir: PathBuf,
    #[arg(
        long,
        env = "BIND",
        value_parser = loopback_address,
        hide_env_values = true,
        default_value = "127.0.0.1:8787"
    )]
    pub bind: SocketAddr,
    /// Defaults to $CODEX_HOME/state_5.sqlite.
    #[arg(long, env = "DB_PATH", hide_env_values = true)]
    pub db_path: Option<PathBuf>,
    /// Defaults to $CODEX_HOME/sessions.
    #[arg(long, env = "SESSIONS_DIR", hide_env_values = true)]
    pub sessions_dir: Option<PathBuf>,
    #[arg(
        long,
        env = "PROC_ROOT",
        hide_env_values = true,
        default_value = "/proc"
    )]
    pub proc_root: PathBuf,
    #[arg(
        long,
        env = "WINDOW_HOURS",
        hide_env_values = true,
        default_value_t = 24.0
    )]
    pub window_hours: f64,
    #[arg(
        long,
        env = "RECENT_SECS",
        hide_env_values = true,
        default_value_t = 600
    )]
    pub recent_secs: i64,
    #[arg(long, env = "IDLE_SECS", hide_env_values = true, default_value_t = 120)]
    pub idle_secs: i64,
    /// A session this fresh counts as active when no process check matched.
    #[arg(
        long,
        env = "ACTIVE_SECS",
        hide_env_values = true,
        default_value_t = 120
    )]
    pub active_secs: i64,
    #[arg(
        long,
        env = "SUBAGENT_LIVE_SECS",
        hide_env_values = true,
        default_value_t = 120
    )]
    pub subagent_live_secs: i64,
    #[arg(
        long,
        env = "EVENTS_INTERVAL_MS",
        hide_env_values = true,
        default_value_t = 2000
    )]
    pub events_interval_ms: u64,
    /// SSE keepalive comment period while nothing changes.
    #[arg(
        long,
        env = "EVENTS_KEEPALIVE_SECS",
        hide_env_values = true,
        default_value_t = 15
    )]
    pub events_keepalive_secs: u64,
    /// Pin "now" (epoch ms) for reproducible output against fixtures.
    #[arg(long, env = "NOW_MS", hide_env_values = true)]
    pub now_ms: Option<i64>,
    /// Grok Dashboard user API key for Cloud Agents. Not an xAI model key.
    /// There is no CLI flag: the key comes from `GROK_DASHBOARD_API_KEY` or the key file.
    /// Empty skips that source. The environment variable wins over the file.
    #[arg(env = "GROK_DASHBOARD_API_KEY", hide = true, hide_env_values = true)]
    pub grok_dashboard_api_key: Option<SecretString>,
    /// One-line key file, used only when `GROK_DASHBOARD_API_KEY` is unset.
    #[arg(long, env = "GROK_DASHBOARD_API_KEY_FILE", hide_env_values = true)]
    pub grok_dashboard_api_key_file: Option<PathBuf>,
    /// Cloud Agents API origin. Tests point this at a local fixture server.
    #[arg(
        long,
        env = "GROK_DASHBOARD_API_BASE",
        hide_env_values = true,
        default_value = "https://api.cursor.com"
    )]
    pub grok_dashboard_api_base: String,
    /// List poll for Grok Build cloud. Default is 15 seconds.
    #[arg(
        long,
        env = "GROK_CLOUD_POLL_SECS",
        hide_env_values = true,
        default_value_t = 15
    )]
    pub grok_cloud_poll_secs: u64,
    /// How often to call `GET /v1/agents/{id}/usage`. Not on every list poll.
    #[arg(
        long,
        env = "GROK_CLOUD_USAGE_SECS",
        hide_env_values = true,
        default_value_t = 300
    )]
    pub grok_cloud_usage_secs: u64,
    /// `auto` runs `codex cloud list` when the CLI is there. `off` skips it.
    #[arg(
        long,
        env = "CODEX_CLOUD",
        hide_env_values = true,
        default_value = "auto"
    )]
    pub codex_cloud: String,
    /// Executable for `codex cloud list --json`.
    #[arg(
        long,
        env = "CODEX_CLOUD_BIN",
        hide_env_values = true,
        default_value = "codex"
    )]
    pub codex_cloud_bin: PathBuf,
    /// List poll for Codex cloud. Default sits inside the 15–30s window.
    #[arg(
        long,
        env = "CODEX_CLOUD_POLL_SECS",
        hide_env_values = true,
        default_value_t = 20
    )]
    pub codex_cloud_poll_secs: u64,
    /// Stop when the desktop parent closes its pipe.
    #[arg(long, env = "EXIT_ON_STDIN_EOF", hide_env_values = true, value_parser = clap::builder::BoolishValueParser::new())]
    pub exit_on_stdin_eof: bool,
    /// Print one /summary JSON document to stdout and exit.
    #[arg(long)]
    pub once: bool,
    /// Extra `Host` names, comma-separated. Loopback and `*.ts.net` are always allowed.
    #[arg(
        long,
        env = "ALLOWED_HOSTS",
        hide_env_values = true,
        value_delimiter = ','
    )]
    pub allowed_hosts: Vec<String>,
    /// Optional `Tailscale-User-Login` allowlist, comma-separated. Empty allows any login.
    #[arg(
        long,
        env = "ALLOWED_LOGINS",
        hide_env_values = true,
        value_delimiter = ','
    )]
    pub allowed_logins: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, serde::Deserialize)]
pub struct Overrides {
    pub window_hours: Option<f64>,
    pub recent_secs: Option<i64>,
    pub idle_secs: Option<i64>,
    /// `?active=true` keeps agents that are working right now.
    /// Absent or false returns the full window so other clients can debug.
    pub active: Option<bool>,
    /// Override [`Config::active_secs`] for this request.
    pub active_secs: Option<i64>,
    /// `/events` only: send `delta` events after the first full `summary`.
    pub delta: Option<bool>,
    /// Legacy desktop builds require a v5 envelope on delta streams.
    pub schema: Option<u32>,
}

impl Config {
    /// Resolve the local overrides once, before constructing any providers.
    pub fn load() -> Self {
        let mut config = Self::parse();
        config.bots = BotMap::configured(
            std::env::var_os("GROKAGATCHI_BOTS")
                .as_deref()
                .map(std::path::Path::new),
            std::env::var("BOT_MAP").ok().as_deref(),
            &config.bots_path,
        );
        config
    }

    pub fn sources(&self) -> Vec<Box<dyn SessionSource>> {
        let bots = self.bots.clone();
        let proc = Some(self.proc_root.clone());
        vec![
            Box::new(self.codex_source(bots.clone())),
            Box::new(ClaudeSource {
                root: self.claude_dir.clone(),
                workspace: self.workspace.clone(),
                proc_root: proc.clone(),
                bots: bots.clone(),
            }),
            Box::new(GeminiSource {
                root: self.gemini_dir.clone(),
                workspace: self.workspace.clone(),
                proc_root: proc.clone(),
                bots: bots.clone(),
            }),
            Box::new(GrokSource {
                root: self.grok_home.clone(),
                workspace: self.workspace.clone(),
                proc_root: proc,
                bots: bots.clone(),
            }),
            Box::new(OpenCodeSource {
                cache: Default::default(),
                db_path: self.opencode_db_path.clone(),
                workspace: self.workspace.clone(),
                bots,
            }),
            Box::new(
                GrokCloudSource::new(
                    self.grok_key(),
                    self.grok_dashboard_api_base.clone(),
                    secs_to_ms(self.grok_cloud_poll_secs),
                    secs_to_ms(self.grok_cloud_usage_secs),
                    Arc::new(UreqGet::new()),
                )
                .with_github(Arc::new(cloud_http::UreqGithub::new()), github_token())
                .with_github_base(github_base()),
            ),
            Box::new(CodexCloudSource::with_process(
                codex_cloud_enabled(&self.codex_cloud),
                self.codex_cloud_bin.clone(),
                secs_to_ms(self.codex_cloud_poll_secs),
            )),
        ]
    }

    /// Flag or env, else the optional file. An empty value is the same as unset.
    pub fn grok_key(&self) -> Option<String> {
        resolve_secret(
            self.grok_dashboard_api_key.as_ref().map(|s| s.0.as_str()),
            None,
        )
        .or_else(|| {
            let file = regular_file(self.grok_dashboard_api_key_file.as_deref()?).ok()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if file.metadata().ok()?.mode() & 0o077 != 0 {
                    return None;
                }
            }
            resolve_secret(None, bounded_text(file, 4096))
        })
    }

    pub fn codex_source(&self, bots: BotMap) -> CodexSource {
        CodexSource {
            cache: Default::default(),
            rollouts: Default::default(),
            db_path: self
                .db_path
                .clone()
                .unwrap_or_else(|| self.codex_home.join("state_5.sqlite")),
            sessions_dir: self
                .sessions_dir
                .clone()
                .unwrap_or_else(|| self.codex_home.join("sessions")),
            workspace: self.workspace.clone(),
            runs_dir: self.runs_dir.clone(),
            proc_root: Some(self.proc_root.clone()),
            bots,
        }
    }

    pub fn request(&self, o: Overrides) -> SnapshotRequest {
        let hours = o
            .window_hours
            .unwrap_or(self.window_hours)
            .clamp(0.0, 24.0 * 365.0);
        SnapshotRequest {
            now_ms: self.now_ms.unwrap_or_else(crate::time::now_ms),
            window_ms: (hours * 3_600_000.0) as i64,
            recent_ms: o.recent_secs.unwrap_or(self.recent_secs).max(0) * 1000,
            idle_after_secs: o.idle_secs.unwrap_or(self.idle_secs).max(0),
            subagent_live_ms: self.subagent_live_secs.max(0) * 1000,
        }
    }
}

/// A key that debug output will not print.
#[derive(Clone)]
pub struct SecretString(pub String);

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretString([redacted])")
    }
}

impl FromStr for SecretString {
    type Err = std::convert::Infallible;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Ok(SecretString(s.to_string()))
    }
}

/// `flag` (env or CLI) wins. Otherwise the first non-empty line of `file_text`.
pub fn resolve_secret(flag: Option<&str>, file_text: Option<String>) -> Option<String> {
    let from_flag = flag.map(str::trim).filter(|s| !s.is_empty());
    if from_flag.is_some() {
        return from_flag.map(str::to_string);
    }
    file_text.and_then(|text| {
        text.lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_string)
    })
}

pub fn codex_cloud_enabled(mode: &str) -> bool {
    !matches!(
        mode.trim().to_ascii_lowercase().as_str(),
        "off" | "0" | "false" | "no"
    )
}

fn secs_to_ms(secs: u64) -> i64 {
    i64::try_from(secs.saturating_mul(1000)).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_debug_hides_the_value() {
        let shown = format!("{:?}", SecretString("super-secret-value".into()));
        assert!(!shown.contains("super-secret-value"));
    }

    #[test]
    fn env_key_wins_over_the_file() {
        assert_eq!(
            resolve_secret(Some("from-env"), Some("from-file\n".into())).as_deref(),
            Some("from-env")
        );
        assert_eq!(
            resolve_secret(Some("  "), Some("from-file\n".into())).as_deref(),
            Some("from-file")
        );
        assert_eq!(resolve_secret(None, None), None);
    }

    #[test]
    fn api_key_is_not_a_cli_flag() {
        let err = Config::try_parse_from([
            "codex-live-server",
            "--grok-dashboard-api-key",
            "should-not-be-accepted",
        ]);
        let message = err.expect_err("the key flag is gone").to_string();
        assert!(!message.contains("should-not-be-accepted"), "{message}");
    }

    #[test]
    fn debug_output_does_not_include_a_configured_key() {
        let cfg = Config::try_parse_from(["codex-live-server"]).expect("parse");
        let shown = format!("{cfg:?}");
        if let Some(key) = cfg.grok_key() {
            assert!(!shown.contains(&key), "{shown}");
        }
        assert!(!shown.contains("super-secret-value"));
    }

    #[test]
    fn codex_cloud_off_switch() {
        assert!(codex_cloud_enabled("auto"));
        assert!(codex_cloud_enabled("on"));
        assert!(!codex_cloud_enabled("off"));
        assert!(!codex_cloud_enabled("false"));
    }
}
