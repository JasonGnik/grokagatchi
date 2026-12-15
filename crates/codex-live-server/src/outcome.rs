//! Reduce tool output to numeric status and test counts. Never retain output text.
use crate::{phrase, redact};
use codex_live_types::{LogEntry, LogKind};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

static EXIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?im)^\s*(?:process )?exit(?:ed with)? code:?\s*(-?[0-9]+)\b").unwrap()
});
static RUNNER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^Ran (?:cargo (?:test|nextest)|cargo-(?:test|nextest)|pytest|uv run pytest|node --test|(?:npm|pnpm|yarn|bun) (?:run )?test|(?:npx )?(?:vitest|jest))\b").unwrap()
});
static CARGO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*test result: (?:ok|FAILED)\. ([0-9]+) passed; ([0-9]+) failed\b").unwrap()
});
static TESTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^\s*(?:Tests\s+|=+\s*)?([0-9]+) (passed|failed)\b(?:[, |]+([0-9]+) (passed|failed)\b)?").unwrap()
});
static NODE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:ℹ|#)\s+(pass|fail)\s+([0-9]+)\b").unwrap());

#[derive(Default)]
struct Outcome {
    code: Option<i32>,
    passed: Option<u32>,
    failed: u32,
}

impl Outcome {
    fn count(&mut self, what: &str, n: &str) {
        let Ok(n) = n.parse::<u32>() else { return };
        if what.starts_with("pass") {
            self.passed = Some(self.passed.unwrap_or_default().saturating_add(n));
        } else {
            self.failed = self.failed.saturating_add(n);
        }
    }

    fn text(&mut self, text: &str, tests: bool) {
        if self.code.is_none() {
            self.code = EXIT.captures(text).and_then(|c| c[1].parse().ok());
        }
        if !tests {
            return;
        }
        // A cargo invocation can run multiple suites, including empty doc tests.
        for c in CARGO.captures_iter(text) {
            self.count("pass", &c[1]);
            self.count("fail", &c[2]);
        }
        for c in NODE.captures_iter(text) {
            self.count(&c[1], &c[2]);
        }
        for c in TESTS.captures_iter(text) {
            self.count(&c[2], &c[1]);
            if let Some(other) = c.get(3) {
                self.count(&c[4], other.as_str());
            }
        }
    }

    fn read(&mut self, value: &Value, tests: bool) {
        if self.code.is_some() && !tests {
            return;
        }
        match value {
            Value::String(s) => {
                // Older shells and custom exec wrappers serialize the result as JSON.
                if self.code.is_none() && s.trim_start().starts_with('{') {
                    if let Ok(obj) = serde_json::from_str::<Value>(s) {
                        self.read(&obj, tests);
                        return;
                    }
                }
                self.text(s, tests);
            }
            Value::Array(parts) => {
                for part in parts {
                    if let Some(text) = part.get("text") {
                        self.read(text, tests);
                    }
                }
            }
            Value::Object(_) => {
                if let Some(code) = value["exit_code"]
                    .as_i64()
                    .or_else(|| value["metadata"]["exit_code"].as_i64())
                {
                    self.code = i32::try_from(code).ok();
                }
                if let Some(field) = ["aggregated_output", "output", "stdout", "text"]
                    .iter()
                    .filter_map(|key| value.get(*key))
                    .find(|v| !v.is_null() && *v != "")
                {
                    self.read(field, tests);
                }
            }
            _ => {}
        }
    }

    fn suffix(&self, error: bool) -> String {
        let mut suffix = String::new();
        if self.failed > 0 {
            suffix = format!(", {} failed", self.failed);
        } else if let Some(n) = self.passed {
            suffix = format!(", {n} passed");
        }
        if let Some(code) = self.code.filter(|&c| c != 0) {
            if self.failed == 0 {
                suffix.push_str(", failed");
            }
            suffix.push_str(&format!(", exit {code}"));
        } else if error && self.failed == 0 {
            suffix.push_str(", failed");
        }
        suffix
    }
}

/// Resolve the allowlisted action before appending the suffix so another command
/// parsing pass cannot remove it (e.g. for curl) or interpret it as a filename.
pub(crate) fn complete(entry: &mut LogEntry, result: &Value, error: bool) {
    if entry.kind != LogKind::Tool {
        return;
    }
    let Some((kind, text)) = phrase::map_tool(&entry.text) else {
        return;
    };
    let mut outcome = Outcome::default();
    if kind == LogKind::Run {
        outcome.read(result, RUNNER.is_match(&text));
    } else {
        outcome.code = result
            .get("exit_code")
            .and_then(Value::as_i64)
            .and_then(|c| i32::try_from(c).ok());
    }
    let suffix = outcome.suffix(error);
    if suffix.is_empty() {
        return;
    }
    entry.text = redact::truncate(&text, redact::LOG_LIMIT.saturating_sub(suffix.len())) + &suffix;
    entry.kind = kind;
}
