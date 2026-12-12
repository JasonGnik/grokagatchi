//! Shared file-edge helpers. Credential names are refused before a file is opened.

use std::fs;
use std::io::{self, Read};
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

pub(crate) fn regular_file(path: &Path) -> io::Result<fs::File> {
    let invalid = || io::Error::new(io::ErrorKind::InvalidInput, "expected a regular input file");
    if path
        .file_name()
        .and_then(|n| n.to_str())
        .is_none_or(denied_name)
        || !path.symlink_metadata()?.is_file()
    {
        return Err(invalid());
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(invalid());
    }
    Ok(file)
}

pub(crate) fn bounded_text(file: fs::File, limit: u64) -> Option<String> {
    if file.metadata().ok()?.len() > limit {
        return None;
    }
    let mut text = String::new();
    file.take(limit + 1).read_to_string(&mut text).ok()?;
    (text.len() as u64 <= limit).then_some(text)
}

pub fn read_capped(path: &Path) -> Option<String> {
    bounded_text(regular_file(path).ok()?, MAX_BYTES)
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
