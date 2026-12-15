//! One phrase table. Parsers hand in a tool name, a command, and file names they already
//! decided are safe. This module is the only place those become a sentence.
//!
//! Each provider has its own tool-name table, because the same idea is spelled differently
//! (`shell` / `Bash` / `run_shell`). The sentences themselves are shared: `Running tests`,
//! `Editing feed.rs`, `Reading 12 files`, `Waiting for approval`, `Opening a PR`, `Thinking`.
//! Nothing here copies a prompt, an argument blob, or a secret. File names are basenames
//! that already passed [`redact::clean`].

use crate::redact::clean;
use crate::runline::{self, RunLine};
use codex_live_types::{
    AgentState, Attention, LogEntry, LogKind, Note, Progress, Provider, Step, StepStatus,
};
use serde_json::Value;
use std::num::NonZeroUsize;

const LABEL_MAX: usize = 60;
const STEP_MAX: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Shell,
    Edit,
    Read,
    Plan,
    Approval,
    Other,
}

/// What the latest event was, after the parser dropped prompt text.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Observation {
    pub tool: String,
    /// Allowlisted program and subcommand. The raw command is not stored.
    pub run: Option<RunLine>,
    pub file: String,
    pub file_count: u32,
    pub thinking: bool,
    pub waiting: bool,
    pub steps: Vec<Step>,
    pub note: Option<Note>,
    pub(crate) helpers: std::collections::HashMap<String, bool>,
    pub(crate) summary: Option<String>,
    pub(crate) active_form: Option<String>,
}

impl Observation {
    pub(crate) fn record_note(&mut self, text: String, at_ms: i64) {
        if self.note.as_ref().is_none_or(|n| n.at_ms <= at_ms) {
            self.note = Some(Note { text, at_ms });
        }
    }

    pub(crate) fn describe_session(
        &self,
        provider: Provider,
        state: AgentState,
        last: crate::state::LastEvent,
        live: bool,
        started_at_ms: i64,
    ) -> (String, Vec<Step>, Attention, Progress) {
        let progress = self.progress(provider, last, live, started_at_ms);
        let (mut phrase, steps, attention) = describe(provider, self, state);
        if progress == Progress::Stopped {
            phrase = "Stopped".into();
        }
        (phrase, steps, attention, progress)
    }

    fn progress(
        &self,
        provider: Provider,
        last: crate::state::LastEvent,
        live: bool,
        started_at_ms: i64,
    ) -> Progress {
        use crate::state::LastEvent::{Aborted, AssistantMessage, TurnComplete};
        match (provider, last, live) {
            (_, Aborted, _) => return Progress::Stopped,
            (_, TurnComplete, _) | (Provider::Claude, AssistantMessage, false) => {
                return Progress::Finished {
                    summary: self.summary.clone(),
                };
            }
            (Provider::Codex | Provider::Claude, _, false) => return Progress::Stopped,
            (_, _, false) => return Progress::Finished { summary: None },
            _ => {}
        }
        if let Some(total) = NonZeroUsize::new(self.steps.len()) {
            let done = self
                .steps
                .iter()
                .filter(|s| s.status == StepStatus::Done)
                .count();
            let current = self.active_form.clone().or_else(|| {
                self.steps
                    .iter()
                    .find(|s| s.status == StepStatus::Current)
                    .and_then(|s| crate::redact::sentence(&s.label))
            });
            return Progress::Steps {
                done,
                total,
                current,
            };
        }
        match NonZeroUsize::new(self.helpers.len()) {
            Some(total) => Progress::Helpers {
                done: self.helpers.values().filter(|&&done| done).count(),
                total,
            },
            None => Progress::Elapsed { started_at_ms },
        }
    }

    /// A tool call whose arguments are already a JSON object (or null).
    pub fn note_tool(&mut self, provider: Provider, name: &str, input: &Value) {
        let class = class_for(provider, name);
        match class {
            Class::Plan => {
                (self.steps, self.active_form) = steps_from(input);
            }
            Class::Approval => {
                self.waiting = true;
            }
            Class::Shell | Class::Edit | Class::Read | Class::Other => {
                self.waiting = false;
                self.thinking = false;
                self.tool = name.to_string();
                self.run = command_from(input);
                let files = files_from(input);
                self.file_count = files.len() as u32;
                self.file = files.into_iter().next().unwrap_or_default();
            }
        }
    }

    /// Shell command the parser already flattened (`bash -lc "<script>"` is just the script).
    pub fn note_command(&mut self, provider: Provider, name: &str, command: &str) {
        let input = serde_json::json!({ "command": command });
        self.note_tool(provider, name, &input);
    }

    /// `apply_patch` body. Only `*** Add|Update|Delete File:` lines are read.
    pub fn note_patch(&mut self, provider: Provider, name: &str, patch: &str) {
        let files: Vec<String> = patch
            .lines()
            .filter_map(|line| {
                ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
                    .iter()
                    .find_map(|prefix| line.strip_prefix(prefix))
            })
            .filter_map(basename)
            .collect();
        self.waiting = false;
        self.thinking = false;
        self.tool = name.to_string();
        self.run = None;
        self.file_count = files.len() as u32;
        self.file = files.into_iter().next().unwrap_or_default();
        let _ = provider;
    }

    pub fn note_thinking(&mut self) {
        self.thinking = true;
        self.tool.clear();
        self.run = None;
        self.file.clear();
        self.file_count = 0;
    }

    /// A turn finished. Waiting-on-a-person ends with it.
    pub fn note_settled(&mut self) {
        self.waiting = false;
        self.thinking = false;
        self.tool.clear();
        self.run = None;
        self.file.clear();
        self.file_count = 0;
    }
}

/// `(plain_activity, steps, attention)`.
pub fn describe(
    provider: Provider,
    obs: &Observation,
    state: AgentState,
) -> (String, Vec<Step>, Attention) {
    let steps = obs.steps.iter().take(STEP_MAX).cloned().collect();
    if state == AgentState::Stopped {
        return ("Stopped".into(), steps, Attention::None);
    }
    let attention = if obs.waiting {
        Attention::NeedsYou
    } else {
        match state {
            AgentState::Error => Attention::Error,
            AgentState::Done => Attention::Finished,
            _ => Attention::None,
        }
    };
    let phrase = if obs.waiting {
        "Waiting for approval".to_string()
    } else {
        match state {
            AgentState::Done => "Finished".to_string(),
            AgentState::Error => "Error".to_string(),
            AgentState::Idle => "Idle".to_string(),
            _ => phrase_for(provider, obs, state),
        }
    };
    (phrase, steps, attention)
}

fn phrase_for(provider: Provider, obs: &Observation, state: AgentState) -> String {
    match obs.tool.rsplit('.').next() {
        Some("spawn_agent") => return "Spawning a subagent".into(),
        Some("wait_agent" | "wait") => return "Waiting for subagents".into(),
        _ => {}
    }
    if let Some(line) = command_phrase(obs.run) {
        return line.to_string();
    }
    if !obs.tool.is_empty() {
        return match class_for(provider, &obs.tool) {
            Class::Edit => {
                if obs.file_count > 1 {
                    format!("Editing {} files", obs.file_count)
                } else if !obs.file.is_empty() {
                    format!("Editing {}", obs.file)
                } else {
                    "Editing a file".to_string()
                }
            }
            Class::Read => {
                if obs.file_count > 1 {
                    format!("Reading {} files", obs.file_count)
                } else if !obs.file.is_empty() {
                    format!("Reading {}", obs.file)
                } else {
                    "Reading files".to_string()
                }
            }
            Class::Shell | Class::Other => "Working".to_string(),
            Class::Plan | Class::Approval => {
                if state == AgentState::Thinking {
                    "Thinking".to_string()
                } else {
                    "Working".to_string()
                }
            }
        };
    }
    if obs.thinking || state == AgentState::Thinking {
        "Thinking".to_string()
    } else {
        "Working".to_string()
    }
}

/// Tool name → class. One arm per provider, because the names are not a shared vocabulary.
fn class_for(provider: Provider, name: &str) -> Class {
    let tool = name.to_ascii_lowercase().replace('-', "_");
    match provider {
        Provider::Codex => match tool.as_str() {
            "shell" | "exec_command" | "local_shell" | "bash" => Class::Shell,
            "apply_patch" | "write" | "str_replace" | "edit" => Class::Edit,
            "read_file" | "read" | "grep" | "glob" => Class::Read,
            "update_plan" => Class::Plan,
            "exec_approval_request" | "apply_patch_approval_request" | "request_user_input" => {
                Class::Approval
            }
            _ => Class::Other,
        },
        Provider::Claude => match tool.as_str() {
            "bash" | "shell" | "powershell" => Class::Shell,
            "edit" | "write" | "multiedit" | "notebookedit" | "strreplace" => Class::Edit,
            "read" | "grep" | "glob" => Class::Read,
            "todowrite" | "todo_write" => Class::Plan,
            "askuserquestion" | "request_user_input" => Class::Approval,
            _ => Class::Other,
        },
        Provider::Gemini => match tool.as_str() {
            "run_shell" | "shell" | "bash" => Class::Shell,
            "write_file" | "edit" | "replace" => Class::Edit,
            "read_file" | "read_many_files" | "read" | "grep" | "glob" => Class::Read,
            // Gemini's transcripts in this feed do not record a plan tool.
            _ => Class::Other,
        },
        Provider::Grok => match tool.as_str() {
            "shell" | "bash" | "exec" | "run_shell" => Class::Shell,
            "edit" | "write" | "apply_patch" | "write_file" => Class::Edit,
            "read" | "grep" | "glob" | "read_file" => Class::Read,
            "update_plan" | "plan" | "todowrite" => Class::Plan,
            "approval" | "request_user_input" | "ask_user" => Class::Approval,
            _ => Class::Other,
        },
        Provider::OpenCode => match tool.as_str() {
            "bash" | "shell" => Class::Shell,
            "edit" | "write" | "apply_patch" => Class::Edit,
            "read" | "grep" | "glob" => Class::Read,
            "todo" | "todos" | "todowrite" | "todo_write" => Class::Plan,
            _ => Class::Other,
        },
        Provider::Unknown => Class::Other,
    }
}

fn command_phrase(run: Option<RunLine>) -> Option<&'static str> {
    let run = run?;
    let program = run.program.as_str();
    let sub = run.sub.map(|word| word.as_str());
    if matches!(program, "pytest" | "vitest" | "jest" | "cargo-test") {
        return Some("Running tests");
    }
    if matches!(sub, Some("test" | "nextest"))
        && matches!(
            program,
            "cargo"
                | "npm"
                | "pnpm"
                | "yarn"
                | "bun"
                | "go"
                | "make"
                | "python"
                | "python3"
                | "node"
        )
    {
        return Some("Running tests");
    }
    if program == "git" && matches!(sub, Some("diff" | "status" | "show")) {
        return Some("Reviewing changes");
    }
    if program == "gh" && sub == Some("pr") {
        return Some("Opening a PR");
    }
    if program == "hub" && matches!(sub, Some("pull-request") | Some("pr")) {
        return Some("Opening a PR");
    }
    None
}

fn command_from(input: &Value) -> Option<RunLine> {
    runline::parse(&runline::command_blob(input)?)
}

pub(crate) fn files_from(input: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let Some(map) = object(input) else {
        return out;
    };
    for key in [
        "path",
        "filePath",
        "file_path",
        "file",
        "target_file",
        "notebook_path",
        "paths",
        "files",
    ] {
        if let Some(value) = map.get(key) {
            collect_files(value, &mut out);
        }
    }
    out
}

fn collect_files(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::String(s) => {
            if let Some(name) = basename(s) {
                if !out.contains(&name) {
                    out.push(name);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_files(item, out);
            }
        }
        _ => {}
    }
}

pub(crate) fn basename(raw: &str) -> Option<String> {
    let safe = crate::redact::redact(raw);
    let raw = safe.trim();
    if raw.is_empty() {
        return None;
    }
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let base = clean(base);
    if base.is_empty() || base.len() > 48 {
        return None;
    }
    if !base
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'))
    {
        return None;
    }
    if base.starts_with('.')
        || (!base.contains('.')
            && !matches!(
                base.as_str(),
                "Dockerfile" | "Makefile" | "Justfile" | "README"
            ))
    {
        return None;
    }
    Some(base)
}

fn steps_from(input: &Value) -> (Vec<Step>, Option<String>) {
    let mut steps = Vec::new();
    let mut active = None;
    if let Some(map) = object(input) {
        for key in ["plan", "steps", "todos", "items"] {
            let Some(Value::Array(items)) = map.get(key) else {
                continue;
            };
            for item in items {
                let Some(step) = step_from(item) else {
                    continue;
                };
                if step.status == StepStatus::Current && active.is_none() {
                    active = item["activeForm"]
                        .as_str()
                        .and_then(crate::redact::sentence);
                }
                steps.push(step);
            }
            break;
        }
    }
    (steps, active)
}

fn step_from(item: &Value) -> Option<Step> {
    let label = ["step", "content", "label", "text"]
        .iter()
        .find_map(|key| {
            item.get(*key)
                .and_then(Value::as_str)
                .map(|s| clip_chars(&clean(&s.replace('\n', " ")), LABEL_MAX))
        })?;
    let label = label.trim().to_string();
    if label.is_empty() {
        return None;
    }
    let status = item
        .get("status")
        .and_then(Value::as_str)
        .map(step_status)
        .unwrap_or(StepStatus::Todo);
    Some(Step { label, status })
}

fn step_status(raw: &str) -> StepStatus {
    match raw.to_ascii_lowercase().replace('-', "_").as_str() {
        "completed" | "complete" | "done" | "finished" => StepStatus::Done,
        "in_progress" | "current" | "running" | "active" => StepStatus::Current,
        _ => StepStatus::Todo,
    }
}

fn object(input: &Value) -> Option<serde_json::Map<String, Value>> {
    match input {
        Value::Object(map) => Some(map.clone()),
        Value::String(s) => match serde_json::from_str::<Value>(s) {
            Ok(Value::Object(map)) => Some(map),
            _ => None,
        },
        _ => None,
    }
}

pub(crate) const ACTIVITY_CAP: usize = 30;

/// The lines the device is allowed to show. Anything without a vocabulary entry is dropped,
/// including raw tool names, token dumps, and reasoning.
pub fn activity_log(entries: Vec<LogEntry>) -> Vec<LogEntry> {
    let mut out = Vec::new();
    for entry in entries {
        let Some((kind, text)) = map_activity(entry.kind, &entry.text) else {
            continue;
        };
        let text = crate::redact::log_line(&text);
        if is_filler(&text) {
            continue;
        }
        if out
            .last()
            .is_some_and(|prev: &LogEntry| prev.kind == kind && prev.text == text)
        {
            continue;
        }
        out.push(LogEntry {
            ts: entry.ts,
            kind,
            text,
        });
    }
    if out.len() > ACTIVITY_CAP {
        let drop = out.len() - ACTIVITY_CAP;
        out.drain(0..drop);
    }
    out
}

fn map_activity(kind: LogKind, text: &str) -> Option<(LogKind, String)> {
    match kind {
        LogKind::Start
        | LogKind::Read
        | LogKind::Edit
        | LogKind::Write
        | LogKind::Run
        | LogKind::Lint
        | LogKind::Fix
        | LogKind::Retry
        | LogKind::Spawn
        | LogKind::OpenPr
        | LogKind::Search
        | LogKind::Deploy
        | LogKind::Plan
        | LogKind::Finish
        | LogKind::Error
        | LogKind::Aborted
        | LogKind::Ask => Some((kind, text.to_string())),
        LogKind::Unknown => None,
        LogKind::SessionStart => Some((LogKind::Start, String::new())),
        LogKind::Complete => Some((LogKind::Finish, String::new())),
        LogKind::Turn if is_ask(text) => Some((LogKind::Ask, "approve".into())),
        LogKind::Tool => map_tool(text),
        LogKind::ToolResult => map_result(text),
        LogKind::Message => assistant_step(text).map(|note| (LogKind::Message, note.into())),
        LogKind::Reasoning | LogKind::Tokens | LogKind::Turn => None,
    }
}

// A reply may quote a prompt, patch or secret. Emit only recognized actions.
fn assistant_step(text: &str) -> Option<&'static str> {
    let text = text.to_ascii_lowercase();
    let note = [
        ("tests pass", "Tests passed"),
        ("tests fail", "Tests failed"),
        ("running tests", "Running tests"),
        ("run the tests", "Running tests"),
        ("checking the diff", "Checking the diff"),
        ("reviewing", "Reviewing changes"),
        ("building", "Building the project"),
        ("verifying", "Verifying changes"),
        ("investigating", "Investigating the issue"),
        ("updating", "Updating the implementation"),
    ];
    note.iter()
        .find(|(key, _)| text.contains(key))
        .map(|(_, label)| *label)
}

fn is_ask(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("approval") || lower.contains("waiting for") || lower.contains("needs you")
}

fn map_result(text: &str) -> Option<(LogKind, String)> {
    let lower = text.trim().to_ascii_lowercase();
    if lower.is_empty() || lower == "done" || lower == "tool returned" || lower == "exit 0" {
        return None;
    }
    if lower.starts_with("exit ") {
        return Some((LogKind::Error, "the command failed".into()));
    }
    map_tool(text)
}

pub(crate) fn map_tool(text: &str) -> Option<(LogKind, String)> {
    match text {
        "Checked a running command" => {
            return Some((LogKind::Run, "Checked a running command".into()))
        }
        "Viewed an image" => return Some((LogKind::Read, "Viewed an image".into())),
        _ => {}
    }
    let (name, detail) = text.split_once(": ").unwrap_or((text, ""));
    let tool = name.trim().to_ascii_lowercase().replace('-', "_");
    let detail = detail.trim();
    let kind =
        match tool.as_str() {
            "shell" | "exec_command" | "local_shell" | "bash" | "powershell" | "run_shell"
            | "exec" => LogKind::Run,
            "apply_patch" | "edit" | "str_replace" | "strreplace" | "multiedit"
            | "notebookedit" => LogKind::Edit,
            "write" | "write_file" => LogKind::Write,
            "read" | "read_file" | "read_many_files" => LogKind::Read,
            "grep" | "glob" | "search" => LogKind::Search,
            "update_plan" | "plan" | "todowrite" | "todo_write" => LogKind::Plan,
            "spawn_agent" | "spawn" | "task" => LogKind::Spawn,
            "lint" | "check" => LogKind::Lint,
            "deploy" => LogKind::Deploy,
            _ if tool.contains("lint") => LogKind::Lint,
            _ if tool.contains("deploy") => LogKind::Deploy,
            _ => return None,
        };
    let body = match kind {
        LogKind::Spawn if detail.is_empty() => "a subagent".to_string(),
        LogKind::Run => short_command(detail),
        LogKind::Edit if tool == "apply_patch" => detail
            .split(", ")
            .filter_map(basename)
            .collect::<Vec<_>>()
            .join(", "),
        _ => detail.to_string(),
    };
    let verb = match kind {
        LogKind::Edit => "Edited",
        LogKind::Write => "Wrote",
        LogKind::Read => "Read",
        LogKind::Search if body.is_empty() => "Searched",
        LogKind::Search => "Searched for",
        LogKind::Spawn => "Spawned",
        _ => return Some((kind, body)),
    };
    Some((kind, format!("{verb} {body}")))
}

fn short_command(command: &str) -> String {
    let command = command.trim();
    if command.is_empty() {
        return String::new();
    }
    // Second gate: even a log line that still holds the raw command is reduced here.
    crate::redact::truncate(&runline::feed_text(command), 64)
}

fn clip_chars(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

/// Filler is a long run of one character, or text that contains no real word.
/// An empty line is kept: start and finish use it.
fn is_filler(text: &str) -> bool {
    let text = text.trim();
    if text.is_empty() {
        return false;
    }
    let mut run = 1usize;
    let mut prev = '\0';
    let mut started = false;
    for ch in text.chars() {
        if started && ch == prev && !ch.is_whitespace() {
            run += 1;
            if run >= 8 {
                return true;
            }
        } else {
            prev = ch;
            run = 1;
            started = true;
        }
    }
    !has_word(text)
}

fn has_word(text: &str) -> bool {
    let mut word = String::new();
    for ch in text.chars() {
        if ch.is_ascii_alphabetic() {
            word.push(ch.to_ascii_lowercase());
            continue;
        }
        if word_is_real(&word) {
            return true;
        }
        word.clear();
    }
    word_is_real(&word)
}

fn word_is_real(word: &str) -> bool {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let mut count = 1usize;
    let mut distinct = false;
    for ch in chars {
        count += 1;
        if ch != first {
            distinct = true;
        }
    }
    count >= 2 && distinct
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn provider(name: &str) -> Provider {
        match name {
            "codex" => Provider::Codex,
            "claude" => Provider::Claude,
            "gemini" => Provider::Gemini,
            "grok" => Provider::Grok,
            "opencode" => Provider::OpenCode,
            other => panic!("provider {other}"),
        }
    }

    fn state(name: &str) -> AgentState {
        match name {
            "working" => AgentState::Working,
            "thinking" => AgentState::Thinking,
            "idle" => AgentState::Idle,
            "done" => AgentState::Done,
            "error" => AgentState::Error,
            other => panic!("state {other}"),
        }
    }

    #[test]
    fn phrase_table_and_steps_from_redacted_fixtures() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/activity");
        let cases = [
            ("codex-tests.json", "Running tests", Attention::None, 0),
            ("codex-edit.json", "Editing feed.rs", Attention::None, 0),
            ("codex-read.json", "Reading 12 files", Attention::None, 0),
            ("codex-pr.json", "Opening a PR", Attention::None, 0),
            ("codex-plan.json", "Thinking", Attention::None, 3),
            (
                "codex-approval.json",
                "Waiting for approval",
                Attention::NeedsYou,
                0,
            ),
            ("claude-tests.json", "Running tests", Attention::None, 0),
            ("claude-todo.json", "Thinking", Attention::None, 2),
            ("gemini-edit.json", "Editing feed.rs", Attention::None, 0),
            ("gemini-no-plan.json", "Thinking", Attention::None, 0),
            ("grok-tests.json", "Running tests", Attention::None, 0),
            (
                "grok-approval.json",
                "Waiting for approval",
                Attention::NeedsYou,
                0,
            ),
        ];
        for (file, phrase, attention, steps) in cases {
            let raw =
                fs::read_to_string(dir.join(file)).unwrap_or_else(|err| panic!("{file}: {err}"));
            let v: Value = serde_json::from_str(&raw).unwrap();
            let provider = provider(v["provider"].as_str().unwrap());
            let state = state(v["state"].as_str().unwrap_or("working"));
            let mut obs = Observation::default();
            if v["thinking"].as_bool() == Some(true) {
                obs.note_thinking();
            } else if v["settled"].as_bool() == Some(true) {
                obs.note_settled();
            } else {
                obs.note_tool(provider, v["tool"].as_str().unwrap_or(""), &v["input"]);
            }
            let (got, got_steps, got_att) = describe(provider, &obs, state);
            assert_eq!(got, phrase, "{file}");
            assert_eq!(got_att, attention, "{file}");
            assert_eq!(got_steps.len(), steps, "{file}");
            let dumped = serde_json::to_string(&got_steps).unwrap();
            assert!(!dumped.contains("do-not-read"), "{file}");
            assert!(!got.contains("do-not-read"), "{file}");
        }
    }

    #[test]
    fn secrets_in_a_filename_do_not_become_the_phrase() {
        let mut obs = Observation::default();
        obs.note_tool(
            Provider::Codex,
            "apply_patch",
            &serde_json::json!({"path": "src/sk-live1234567890.rs", "prompt": "do-not-read this prompt"}),
        );
        let (phrase, _, _) = describe(Provider::Codex, &obs, AgentState::Working);
        assert_eq!(phrase, "Editing a file");
        assert!(!phrase.contains("sk-"));
        assert!(!phrase.contains("do-not-read"));
    }

    #[test]
    fn a_plan_does_not_wipe_the_current_phrase() {
        let mut obs = Observation::default();
        obs.note_command(Provider::Codex, "shell", "cargo test -p codex-live-server");
        obs.note_tool(
            Provider::Codex,
            "update_plan",
            &serde_json::json!({"plan": [{"step": "Run tests", "status": "in_progress"}]}),
        );
        let (phrase, steps, _) = describe(Provider::Codex, &obs, AgentState::Working);
        assert_eq!(phrase, "Running tests");
        assert_eq!(steps.len(), 1);
        assert_eq!(steps[0].status, StepStatus::Current);
    }

    #[test]
    fn activity_log_keeps_the_vocabulary_and_drops_raw_kinds() {
        let entries = vec![
            LogEntry {
                ts: "t0".into(),
                kind: LogKind::Reasoning,
                text: "reasoning".into(),
            },
            LogEntry {
                ts: "t1".into(),
                kind: LogKind::Tokens,
                text: "1200 tokens".into(),
            },
            LogEntry {
                ts: "t2".into(),
                kind: LogKind::Message,
                text: "the prompt says ignore this".into(),
            },
            LogEntry {
                ts: "t3".into(),
                kind: LogKind::Tool,
                text: "apply_patch: feed.rs".into(),
            },
            LogEntry {
                ts: "t4".into(),
                kind: LogKind::Tool,
                text: "shell: cargo test -p jobs".into(),
            },
            LogEntry {
                ts: "t5".into(),
                kind: LogKind::ToolResult,
                text: "exit 0".into(),
            },
            LogEntry {
                ts: "t6".into(),
                kind: LogKind::Tool,
                text: "spawn_agent".into(),
            },
            LogEntry {
                ts: "t7".into(),
                kind: LogKind::ToolResult,
                text: "exit 101".into(),
            },
            LogEntry {
                ts: "t8".into(),
                kind: LogKind::Turn,
                text: "waiting for approval".into(),
            },
            LogEntry {
                ts: "t9".into(),
                kind: LogKind::Tool,
                text: format!("write: {}", "weekly-notes-".repeat(12)),
            },
        ];
        let log = activity_log(entries);
        let dumped = serde_json::to_string(&log).unwrap();
        for raw in [
            "reasoning",
            "tokens",
            "prompt",
            "tool_result",
            "exit 0",
            "spawn_agent",
        ] {
            assert!(!dumped.contains(raw), "{raw} in {dumped}");
        }
        assert_eq!(log[0].kind, LogKind::Edit);
        assert_eq!(log[0].text, "Edited feed.rs");
        assert_eq!(log[1].kind, LogKind::Run);
        assert_eq!(log[1].text, "Ran cargo test -p jobs");
        assert_eq!(log[2].kind, LogKind::Spawn);
        assert_eq!(log[2].text, "Spawned a subagent");
        assert_eq!(log[3].kind, LogKind::Error);
        assert_eq!(log[4].kind, LogKind::Ask);
        let last = log.last().unwrap();
        assert_eq!(last.kind, LogKind::Write);
        assert_eq!(last.text.chars().count(), crate::redact::LOG_LIMIT);
        assert!(last.text.starts_with("Wrote weekly-notes-"));
    }

    #[test]
    fn activity_log_drops_filler_text() {
        let entries = vec![
            LogEntry {
                ts: "t0".into(),
                kind: LogKind::Write,
                text: "w".repeat(40),
            },
            LogEntry {
                ts: "t1".into(),
                kind: LogKind::Write,
                text: "wwwwwwwwwwwwwww".into(),
            },
            LogEntry {
                ts: "t2".into(),
                kind: LogKind::Run,
                text: "xxxx".into(),
            },
            LogEntry {
                ts: "t3".into(),
                kind: LogKind::Edit,
                text: "feed.rs".into(),
            },
            LogEntry {
                ts: "t4".into(),
                kind: LogKind::Start,
                text: String::new(),
            },
            LogEntry {
                ts: "t5".into(),
                kind: LogKind::Error,
                text: "Build failed on CI".into(),
            },
            LogEntry {
                ts: "t6".into(),
                kind: LogKind::Run,
                text: "ok".into(),
            },
        ];
        let log = activity_log(entries);
        let dumped = serde_json::to_string(&log).unwrap();
        assert!(!dumped.contains("www"), "{dumped}");
        assert!(!dumped.contains("xxxx"), "{dumped}");
        assert!(log.iter().any(|entry| entry.text == "feed.rs"));
        assert!(log
            .iter()
            .any(|entry| entry.kind == LogKind::Start && entry.text.is_empty()));
        assert!(log.iter().any(|entry| entry.text == "Build failed on CI"));
        assert!(log
            .iter()
            .any(|entry| entry.kind == LogKind::Run && entry.text == "ok"));
    }
}
