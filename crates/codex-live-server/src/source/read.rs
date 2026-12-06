//! Shared file-edge helpers. Credential names are refused before a file is opened.

use std::fs;
use std::path::Path;

/// Largest transcript we'll read. Bigger files are skipped, not an error.
pub const MAX_BYTES: u64 = 16 * 1024 * 1024;

pub fn denied_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    matches!(
        n.as_str(),
        "auth.json"
            | ".credentials.json"
            | "credentials.json"
            | "oauth_creds.json"
            | "settings.json"
            | ".claude.json"
            | "google_accounts.json"
            | "system_prompt.txt"
            | "prompt_context.json"
            | "chat_history.jsonl"
            | "logs.json"
            | "tool_definitions.json"
    ) || n.contains("credential")
        || n.contains("oauth")
        || n.contains("secret")
        || n.starts_with("auth")
}

pub fn read_capped(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    if denied_name(name) {
        return None;
    }
    let len = path.metadata().ok()?.len();
    if len > MAX_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

pub fn mtime_ms(path: &Path) -> Option<i64> {
    let modified = path.metadata().ok()?.modified().ok()?;
    modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

pub fn u64_field(v: &serde_json::Value, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| {
        v.get(*k).and_then(|n| {
            n.as_u64()
                .or_else(|| n.as_i64().filter(|i| *i >= 0).map(|i| i as u64))
        })
    })
}

pub fn str_field(v: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| {
        v.get(*k)
            .and_then(|n| n.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}
