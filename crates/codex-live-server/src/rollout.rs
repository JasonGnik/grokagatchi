//! Rollout JSONL boundary. Checks fork metadata, then reads a bounded tail and maps a whitelist of event
//! types into typed data. Prompts and tool output text never enter the summary.
//! Tool outcomes provide only numeric status and test counts.

mod exec;

use crate::phrase::Observation;
use crate::redact::clean;
use crate::state::{LastEvent, TurnState};
use crate::time::{iso_from_ms, parse_iso_ms, timestamp_from_epoch};
use codex_live_types::{Credits, LogEntry, LogKind, Provider, RateLimits, RateWindow};
use serde_json::Value;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const TAIL_BYTES: u64 = 256 * 1024;
pub const LOG_CAP: usize = crate::phrase::ACTIVITY_CAP;
const DEDUPE_WINDOW_MS: i64 = 5_000;
const WEEKLY_MINUTES: u64 = 10_080;
const FIVE_HOUR_MINUTES: u64 = 300;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TokenUsage {
    pub input: u64,
    pub cached_input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub total: u64,
    pub context_window: Option<u64>,
    pub last_turn_input: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RateObservation {
    pub at_ms: i64,
    pub limits: RateLimits,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RolloutSummary {
    pub log: Vec<LogEntry>,
    pub turn: TurnState,
    pub last_event: LastEvent,
    pub last_event_ms: Option<i64>,
    /// Newest redacted text relevant to the current state (tool command, message, error).
    pub last_text: Option<String>,
    pub usage: Option<TokenUsage>,
    pub rate: Option<RateObservation>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mtime_ms: Option<i64>,
    /// Latest event, reduced to a tool name, a command, and file basenames.
    pub observation: Observation,
    pub(crate) assignments: HashMap<String, String>,
}

/// True for `rollout-*.jsonl` file names; anything else is refused before opening.
pub fn is_rollout_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl"))
}

#[derive(Debug, PartialEq)]
struct Version {
    len: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    identity: (u64, u64, i64, i64),
}

impl Version {
    fn of(meta: &std::fs::Metadata) -> Option<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Some(Self {
            len: meta.len(),
            modified: meta.modified().ok()?,
            #[cfg(unix)]
            identity: (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec()),
        })
    }
}

type Entries = HashMap<PathBuf, (Version, RolloutSummary)>;

/// Keep only parsed summaries. Always reopen through the regular-file checks,
/// and never hold the cache lock while reading or parsing a rollout.
#[derive(Debug, Clone, Default)]
pub struct RolloutCache {
    entries: Arc<Mutex<Entries>>,
}

pub fn read_rollout(path: &Path) -> std::io::Result<RolloutSummary> {
    read_cached(path, None)
}

pub(crate) fn read_cached(
    path: &Path,
    cache: Option<&RolloutCache>,
) -> std::io::Result<RolloutSummary> {
    if !is_rollout_file(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a rollout-*.jsonl file",
        ));
    }
    let mut file = crate::source::read::regular_file(path)?;
    let meta = file.metadata()?;
    let version = Version::of(&meta);
    if let (Some(cache), Some(version)) = (cache, &version) {
        let entries = cache.entries.lock().unwrap();
        if let Some((saved, summary)) = entries.get(path) {
            if saved == version {
                return Ok(summary.clone());
            }
        }
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64);
    let len = meta.len();
    // Ordinals count records after the fork's first metadata row. Locate the
    // boundary in bytes before seeking, never relative to the truncated tail.
    let mut reader = BufReader::new(&mut file);
    let mut head = Vec::new();
    reader
        .by_ref()
        .take(crate::source::read::MAX_BYTES)
        .read_until(b'\n', &mut head)?;
    if !head.ends_with(b"\n") && len > head.len() as u64 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "oversized rollout header",
        ));
    }
    let mut start = 0;
    if let Some(n) = history_count(&head) {
        for _ in 0..n {
            if reader.skip_until(b'\n')? == 0 {
                break;
            }
        }
        start = reader.stream_position()?;
    }
    let tail = len.saturating_sub(TAIL_BYTES);
    if tail > start {
        reader.seek(SeekFrom::Start(tail - 1))?;
        reader.skip_until(b'\n')?;
    } else {
        reader.seek(SeekFrom::Start(start))?;
    }
    let mut buf = Vec::new();
    let remaining = len.saturating_sub(reader.stream_position()?);
    reader.take(remaining).read_to_end(&mut buf)?;
    let mut summary = parse_body(
        String::from_utf8_lossy(&buf).lines(),
        start > 0 && start >= tail,
    );
    summary.mtime_ms = mtime_ms;
    if let (Some(cache), Some(version)) = (cache, version) {
        // A writer may have appended while we parsed the tail.
        if Version::of(&file.metadata()?).as_ref() == Some(&version) {
            let mut entries = cache.entries.lock().unwrap();
            if entries.len() >= 512 && !entries.contains_key(path) {
                let old = entries.keys().next().unwrap().clone();
                entries.remove(&old);
            }
            entries.insert(path.to_owned(), (version, summary.clone()));
        }
    }
    Ok(summary)
}

struct Event {
    ms: i64,
    ts: String,
    line_no: usize,
    value: Value,
}

pub fn parse_lines<'a>(lines: impl Iterator<Item = &'a str>) -> RolloutSummary {
    let mut lines = lines.peekable();
    if let Some(n) = lines.peek().and_then(|line| history_count(line.as_bytes())) {
        lines.next();
        return parse_body(lines.skip(n), true);
    }
    parse_body(lines, false)
}

fn history_count(head: &[u8]) -> Option<usize> {
    let meta: Value = serde_json::from_slice(head).ok()?;
    if meta["type"] != "session_meta" {
        return None;
    }
    usize::try_from(meta["payload"]["subagent_history_start_ordinal"].as_u64()?).ok()
}

fn parse_body<'a>(lines: impl Iterator<Item = &'a str>, at_fork: bool) -> RolloutSummary {
    let mut events: Vec<Event> = lines
        .enumerate()
        .filter_map(|(line_no, line)| {
            let value: Value = serde_json::from_str(line).ok()?;
            let ms = parse_iso_ms(value.get("timestamp")?.as_str()?)?;
            Some(Event {
                ms,
                ts: iso_from_ms(ms),
                line_no,
                value,
            })
        })
        .collect();
    events.sort_by_key(|e| (e.ms, e.line_no));

    let mut acc = Accumulator::default();
    for e in &events {
        acc.apply(e);
    }
    // Only infer this when we saw the entire child portion of the file.
    if at_fork && acc.turn == TurnState::Unknown {
        acc.turn = TurnState::NotStarted;
    }
    acc.finish()
}

#[derive(Default)]
struct Accumulator {
    log: Vec<LogEntry>,
    log_ms: Vec<i64>,
    turn: TurnState,
    last_event: Option<LastEvent>,
    last_event_ms: Option<i64>,
    last_text: Option<String>,
    // Indices stay stable until finish trims the log.
    pending_calls: HashMap<String, usize>,
    wrapper: Option<String>,
    anonymous_pending: Vec<usize>,
    usage: Option<TokenUsage>,
    rate: Option<RateObservation>,
    model: Option<String>,
    effort: Option<String>,
    observation: Observation,
    assignments: HashMap<String, String>,
}

enum Step {
    Log(LogKind, String),
    Ignore,
}

impl Accumulator {
    fn apply(&mut self, e: &Event) {
        let kind = str_at(&e.value, &["type"]).unwrap_or_default();
        let payload = e.value.get("payload").unwrap_or(&Value::Null);
        let ptype = str_at(payload, &["type"]).unwrap_or_default();
        let step = match kind {
            "session_meta" => {
                self.mark(e, LastEvent::None, None);
                Step::Log(LogKind::SessionStart, "session started".into())
            }
            "turn_context" => self.turn_context(e, payload),
            "event_msg" => self.event_msg(e, ptype, payload),
            "response_item" => self.response_item(e, ptype, payload),
            _ => Step::Ignore,
        };
        if let Step::Log(kind, text) = step {
            self.push_log(e, kind, text);
        }
    }

    fn mark(&mut self, e: &Event, event: LastEvent, text: Option<String>) {
        // The bounded tail can begin inside an open turn.
        if self.turn == TurnState::Unknown
            && matches!(
                event,
                LastEvent::ToolRunning
                    | LastEvent::ToolFinished
                    | LastEvent::Reasoning
                    | LastEvent::AssistantMessage
            )
        {
            self.turn = TurnState::Open;
        }
        // Late cleanup can update the timestamp without replacing a terminal outcome.
        if self.turn == TurnState::Finished
            && !matches!(event, LastEvent::TurnComplete | LastEvent::Aborted)
        {
            self.last_event_ms = Some(e.ms);
            return;
        }
        if event != LastEvent::None || self.last_event.is_none() {
            self.last_event = Some(event);
        }
        self.last_event_ms = Some(e.ms);
        if text.is_some() {
            self.last_text = text;
        }
    }

    fn tool_started(&mut self, e: &Event, call_id: Option<&str>, text: String) -> Step {
        self.mark(e, LastEvent::ToolRunning, Some(text.clone()));
        match call_id {
            Some(id) => {
                if self.pending_calls.contains_key(id) {
                    return Step::Ignore;
                }
                self.pending_calls.insert(id.to_string(), self.log.len());
            }
            None => self.anonymous_pending.push(self.log.len()),
        }
        Step::Log(LogKind::Tool, text)
    }

    fn tool_finished(&mut self, e: &Event, call_id: Option<&str>) -> Option<usize> {
        let index = match call_id {
            Some(id) => self.pending_calls.remove(id),
            None => self.anonymous_pending.pop(),
        };
        if call_id == self.wrapper.as_deref() {
            self.wrapper = None;
        }
        let still_running = !self.pending_calls.is_empty() || !self.anonymous_pending.is_empty();
        let event = if still_running {
            LastEvent::ToolRunning
        } else {
            LastEvent::ToolFinished
        };
        self.mark(e, event, None);
        index
    }

    fn result(&mut self, e: &Event, p: &Value) -> Step {
        let text = p
            .get("command")
            .map(|cmd| shell_line(&command_text(Some(cmd))));
        self.complete(e, p, p["call_id"].as_str(), text)
    }

    fn turn_context(&mut self, e: &Event, p: &Value) -> Step {
        let model = str_at(p, &["model"]).map(clean);
        let effort = str_at(p, &["effort"]).map(clean);
        if model.is_some() {
            self.model = model.clone();
        }
        if effort.is_some() {
            self.effort = effort.clone();
        }
        self.mark(e, LastEvent::AwaitingModel, None);
        let text = match (model, effort) {
            (Some(m), Some(eff)) => format!("turn · {m} ({eff})"),
            (Some(m), None) => format!("turn · {m}"),
            _ => "turn".into(),
        };
        Step::Log(LogKind::Turn, text)
    }

    fn event_msg(&mut self, e: &Event, ptype: &str, p: &Value) -> Step {
        match ptype {
            "token_count" => self.token_count(e, p),
            "task_started" | "turn_started" => {
                self.turn = TurnState::Open;
                self.pending_calls.clear();
                self.wrapper = None;
                self.anonymous_pending.clear();
                self.observation = Observation {
                    note: self.observation.note.take(),
                    ..Default::default()
                };
                self.mark(e, LastEvent::AwaitingModel, None);
                Step::Log(LogKind::Turn, "task started".into())
            }
            "task_complete" | "turn_complete" => {
                self.turn = TurnState::Finished;
                self.observation.note_settled();
                self.observation.summary = p["last_agent_message"]
                    .as_str()
                    .and_then(crate::redact::sentence);
                self.mark(e, LastEvent::TurnComplete, None);
                Step::Log(LogKind::Complete, "task complete".into())
            }
            "turn_aborted" => {
                self.turn = TurnState::Finished;
                self.observation.note_settled();
                self.observation.summary = None;
                let reason = str_at(p, &["reason"]).map(clean);
                let text = match reason {
                    Some(r) => format!("turn aborted: {r}"),
                    None => "turn aborted".into(),
                };
                self.mark(e, LastEvent::Aborted, Some(text.clone()));
                Step::Log(LogKind::Aborted, text)
            }
            "error" => {
                self.observation.note_settled();
                let text = str_at(p, &["message"])
                    .map(clean)
                    .unwrap_or_else(|| "error".into());
                self.mark(e, LastEvent::Error, Some(text.clone()));
                Step::Log(LogKind::Error, text)
            }
            "stream_error" => {
                let text = str_at(p, &["message"]).map(clean).unwrap_or_default();
                Step::Log(LogKind::Error, format!("stream retry {text}").trim().into())
            }
            "agent_message" => match str_at(p, &["message"]) {
                Some(m) => {
                    if p["phase"] == "commentary" {
                        if let Some(note) = crate::redact::note(m) {
                            self.observation.record_note(note, e.ms);
                        }
                    }
                    let text = clean(m);
                    self.observation.note_thinking();
                    self.mark(e, LastEvent::AssistantMessage, Some(text.clone()));
                    Step::Log(LogKind::Message, text)
                }
                None => Step::Ignore,
            },
            "agent_reasoning" | "agent_reasoning_raw_content" => {
                self.observation.note_thinking();
                self.mark(e, LastEvent::Reasoning, None);
                Step::Ignore
            }
            "exec_approval_request" | "apply_patch_approval_request" | "request_user_input" => {
                self.observation
                    .note_tool(Provider::Codex, ptype, &Value::Null);
                self.mark(
                    e,
                    LastEvent::AwaitingModel,
                    Some("waiting for approval".into()),
                );
                Step::Log(LogKind::Turn, "waiting for approval".into())
            }
            "item_completed" if p["item"]["type"] == "AgentMessage" => {
                let item = &p["item"];
                if item["phase"] == "commentary" {
                    let at_ms = p["completed_at_ms"].as_i64().unwrap_or(e.ms);
                    let text = item["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|part| part["type"] == "Text")
                        .filter_map(|part| part["text"].as_str())
                        .collect::<Vec<_>>()
                        .join(" ");
                    if let Some(text) = crate::redact::note(&text) {
                        self.observation.record_note(text, at_ms);
                        self.observation.note_thinking();
                        self.mark(e, LastEvent::AssistantMessage, None);
                    }
                }
                Step::Ignore
            }
            "item_started" | "item_completed" => self.item(e, &p["item"], ptype == "item_started"),
            "exec_command_begin" => {
                let cmd = command_text(p.get("command"));
                self.observation
                    .note_command(Provider::Codex, "exec_command", &cmd);
                let text = shell_line(&cmd);
                self.tool_started(e, str_at(p, &["call_id"]), text)
            }
            "exec_command_end" => self.result(e, p),
            _ => Step::Ignore,
        }
    }

    fn item(&mut self, e: &Event, item: &Value, started: bool) -> Step {
        let text = match str_at(item, &["type"]) {
            Some("CommandExecution" | "command_execution" | "commandExecution") => {
                let cmd = command_text(item.get("command"));
                if cmd.is_empty() {
                    return if started {
                        Step::Ignore
                    } else {
                        self.complete(e, item, item["id"].as_str(), None)
                    };
                }
                self.observation
                    .note_command(Provider::Codex, "exec_command", &cmd);
                shell_line(&cmd)
            }
            Some("FileChange" | "file_change" | "fileChange") => {
                let files: Vec<_> = item["changes"]
                    .as_object()
                    .into_iter()
                    .flat_map(|changes| changes.keys())
                    .filter_map(|path| crate::phrase::basename(path))
                    .collect();
                self.observation.note_tool(
                    Provider::Codex,
                    "apply_patch",
                    &serde_json::json!({"files":files}),
                );
                tool_text("apply_patch", &files.join(", "))
            }
            Some("SubAgentActivity") if !started => {
                let Some(id) = item["agent_thread_id"].as_str().filter(|id| !id.is_empty()) else {
                    return Step::Ignore;
                };
                if let Some(task) = item["agent_path"].as_str().and_then(helper_task) {
                    self.assignments.insert(id.to_owned(), task);
                }
                let tool = match item["kind"].as_str() {
                    Some("started") => {
                        self.observation
                            .helpers
                            .entry(id.to_owned())
                            .or_insert(false);
                        "spawn_agent"
                    }
                    Some("completed") => {
                        self.observation.helpers.insert(id.to_owned(), true);
                        if self.observation.helpers.values().all(|done| *done) {
                            self.observation.note_thinking();
                            self.mark(e, LastEvent::ToolFinished, None);
                            return Step::Ignore;
                        }
                        "wait_agent"
                    }
                    Some("interacted") => "wait_agent",
                    _ => return Step::Ignore,
                };
                self.observation
                    .note_tool(Provider::Codex, tool, &Value::Null);
                self.mark(e, LastEvent::ToolFinished, None);
                return Step::Log(LogKind::Tool, tool.to_string());
            }
            _ => return Step::Ignore,
        };
        let id = str_at(item, &["id"]);
        if started {
            return self.tool_started(e, id, text);
        }
        self.complete(e, item, id, Some(text))
    }

    fn complete(
        &mut self,
        e: &Event,
        item: &Value,
        id: Option<&str>,
        text: Option<String>,
    ) -> Step {
        let index = self.tool_finished(e, id).or_else(|| {
            // An exec wrapper can emit a CommandExecution with a different id
            // before its own output. Reuse its row for the first matching action.
            let text = text.as_ref()?;
            let &i = self.pending_calls.get(self.wrapper.as_ref()?)?;
            let prior = &self.log[i];
            if prior.text != *text && prior.text != "shell: Ran a command" {
                return None;
            }
            self.wrapper = None;
            Some(i)
        });
        let detail = parsed_action(item).or(text);
        let index = match (index, detail) {
            (Some(i), detail) => {
                if let Some(text) = detail {
                    self.log[i].text = text;
                }
                i
            }
            (None, Some(text)) => {
                self.push_log(e, LogKind::Tool, text);
                self.log.len() - 1
            }
            (None, None) => {
                // The bounded tail may start after the corresponding command.
                return match item["exit_code"].as_i64() {
                    Some(code) if code != 0 => {
                        Step::Log(LogKind::Error, format!("Command failed, exit {code}"))
                    }
                    _ => Step::Ignore,
                };
            }
        };
        crate::outcome::complete(&mut self.log[index], item, item["status"] == "failed");
        Step::Ignore
    }

    fn response_item(&mut self, e: &Event, ptype: &str, p: &Value) -> Step {
        match ptype {
            "message" if str_at(p, &["role"]) == Some("assistant") => {
                let text = p
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|part| matches!(part["type"].as_str(), Some("output_text" | "text")))
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                if p["phase"] == "commentary" {
                    if let Some(note) = crate::redact::note(&text) {
                        self.observation.record_note(note, e.ms);
                    }
                }
                let text = clean(&text);
                if text.is_empty() {
                    return Step::Ignore;
                }
                self.observation.note_thinking();
                self.mark(e, LastEvent::AssistantMessage, Some(text.clone()));
                Step::Log(LogKind::Message, text)
            }
            "reasoning" => {
                self.observation.note_thinking();
                self.mark(e, LastEvent::Reasoning, None);
                Step::Ignore
            }
            "function_call" => {
                let name = str_at(p, &["name"]).unwrap_or("tool");
                let args = &p["arguments"];
                let decoded = args
                    .as_str()
                    .and_then(|raw| serde_json::from_str::<Value>(raw).ok());
                let parsed = decoded.as_ref().unwrap_or(args);
                self.observation.note_tool(Provider::Codex, name, parsed);
                let text = if crate::runline::is_shell_tool(name) {
                    shell_line(&crate::runline::command_blob(parsed).unwrap_or_default())
                } else {
                    crate::redact::log_line(&crate::runline::tool_line(name, parsed))
                };
                self.tool_started(e, str_at(p, &["call_id"]), text)
            }
            "custom_tool_call" => {
                let name = str_at(p, &["name"]).unwrap_or("tool");
                let input = str_at(p, &["input"]).unwrap_or_default();

                let text = if name == "exec" {
                    self.wrapper = p["call_id"].as_str().map(str::to_owned);
                    exec::observe(input, &mut self.observation)
                } else {
                    self.observation.note_patch(Provider::Codex, name, input);
                    tool_text(
                        name,
                        &patch_files(input)
                            .filter_map(crate::phrase::basename)
                            .collect::<Vec<_>>()
                            .join(", "),
                    )
                };
                self.tool_started(e, str_at(p, &["call_id"]), text)
            }
            "local_shell_call" => {
                let cmd = command_text(p.get("action").and_then(|a| a.get("command")));
                self.observation
                    .note_command(Provider::Codex, "shell", &cmd);
                let text = tool_text("shell", &cmd);
                self.tool_started(e, str_at(p, &["call_id"]), text)
            }
            "web_search_call" => {
                self.mark(e, LastEvent::ToolFinished, Some("web_search".into()));
                Step::Log(LogKind::Tool, "web_search".into())
            }
            "function_call_output" | "custom_tool_call_output" => self.result(e, p),
            _ => Step::Ignore,
        }
    }

    fn token_count(&mut self, e: &Event, p: &Value) -> Step {
        if let Some(rl) = p.get("rate_limits").filter(|v| v.is_object()) {
            if self.rate.as_ref().is_none_or(|r| r.at_ms <= e.ms) {
                self.rate = Some(RateObservation {
                    at_ms: e.ms,
                    limits: parse_rate_limits(rl, &e.ts),
                });
            }
        }
        let Some(info) = p.get("info").filter(|v| v.is_object()) else {
            return Step::Ignore;
        };
        let total = info.get("total_token_usage").unwrap_or(&Value::Null);
        let usage = TokenUsage {
            input: u64_at(total, "input_tokens"),
            cached_input: u64_at(total, "cached_input_tokens"),
            output: u64_at(total, "output_tokens"),
            reasoning: u64_at(total, "reasoning_output_tokens"),
            total: u64_at(total, "total_tokens"),
            context_window: info.get("model_context_window").and_then(Value::as_u64),
            last_turn_input: info
                .get("last_token_usage")
                .and_then(|l| l.get("input_tokens"))
                .and_then(Value::as_u64),
        };
        self.usage = Some(usage);
        self.mark(e, LastEvent::None, None);
        if self.last_event == Some(LastEvent::None) {
            self.last_event = Some(LastEvent::AwaitingModel);
        }
        Step::Ignore
    }

    fn push_log(&mut self, e: &Event, kind: LogKind, text: String) {
        // Never collapse concurrent calls with identical text before their results arrive.
        if kind != LogKind::Tool {
            if let Some(i) = self.log.iter().rposition(|l| l.kind == kind) {
                if self.log[i].text == text && e.ms - self.log_ms[i] <= DEDUPE_WINDOW_MS {
                    return;
                }
            }
        }
        self.log.push(LogEntry {
            ts: e.ts.clone(),
            kind,
            text,
        });
        self.log_ms.push(e.ms);
    }

    fn finish(mut self) -> RolloutSummary {
        let excess = self.log.len().saturating_sub(LOG_CAP);
        self.log.drain(..excess);
        RolloutSummary {
            log: self.log,
            turn: self.turn,
            last_event: self.last_event.unwrap_or(LastEvent::None),
            last_event_ms: self.last_event_ms,
            last_text: self.last_text,
            usage: self.usage,
            rate: self.rate,
            model: self.model,
            effort: self.effort,
            mtime_ms: None,
            observation: self.observation,
            assignments: self.assignments,
        }
    }
}

pub(crate) fn helper_task(path: &str) -> Option<String> {
    let leaf = path.trim_end_matches('/').rsplit('/').next()?;
    if leaf == "root" {
        return None;
    }
    crate::redact::sentence(leaf)
}

fn parse_rate_limits(rl: &Value, observed_at: &str) -> RateLimits {
    let windows: Vec<RateWindow> = ["primary", "secondary"]
        .iter()
        .filter_map(|k| rl.get(*k).filter(|w| w.is_object()))
        .filter_map(|w| {
            Some(RateWindow {
                used_percent: w.get("used_percent")?.as_f64()?,
                window_minutes: w.get("window_minutes")?.as_u64()?,
                resets_at: w
                    .get("resets_at")
                    .and_then(Value::as_i64)
                    .map(timestamp_from_epoch),
            })
        })
        .collect();
    let pick = |minutes| {
        windows
            .iter()
            .find(|w| w.window_minutes == minutes)
            .cloned()
    };
    let credits = rl
        .get("credits")
        .filter(|c| c.is_object())
        .map(|c| Credits {
            has_credits: c.get("has_credits").and_then(Value::as_bool),
            unlimited: c.get("unlimited").and_then(Value::as_bool),
            balance: c.get("balance").and_then(|b| match b {
                Value::String(s) => Some(clean(s)),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            }),
        });
    RateLimits {
        provider: Provider::Codex,
        plan_type: str_at(rl, &["plan_type"]).map(clean),
        observed_at: observed_at.to_string(),
        weekly: pick(WEEKLY_MINUTES),
        five_hour: pick(FIVE_HOUR_MINUTES),
        credits,
    }
}

fn shell_line(command: &str) -> String {
    format!("shell: {}", crate::runline::feed_text(command))
}

fn tool_text(name: &str, detail: &str) -> String {
    if crate::runline::is_shell_tool(name) {
        return shell_line(detail);
    }
    if detail.is_empty() {
        clean(name)
    } else {
        clean(&format!("{name}: {detail}"))
    }
}

/// Shell commands as a single line; `bash -lc "<script>"` shows just the script.
fn command_text(cmd: Option<&Value>) -> String {
    match cmd {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => crate::runline::flatten_argv(parts),
        _ => String::new(),
    }
}

/// For apply_patch-style inputs, list touched files only.
fn patch_files(input: &str) -> impl Iterator<Item = &str> {
    input.lines().filter_map(|l| {
        ["*** Add File: ", "*** Update File: ", "*** Delete File: "]
            .iter()
            .find_map(|p| l.strip_prefix(p))
    })
}

/// Prefer structured metadata over shell syntax, never the raw parsed command.
fn parsed_action(item: &Value) -> Option<String> {
    let actions = item["parsed_cmd"].as_array()?;
    let first = actions.first()?;
    match first["type"].as_str()? {
        "read" => {
            let files = actions
                .iter()
                .filter(|a| a["type"] == "read")
                .filter_map(|a| a["path"].as_str().or_else(|| a["name"].as_str()))
                .filter_map(crate::phrase::basename)
                .collect::<Vec<_>>();
            (!files.is_empty()).then(|| tool_text("read", &files.join(", ")))
        }
        "search" if first["query"].is_string() => Some(crate::runline::tool_line("search", first)),
        _ => None,
    }
}

fn str_at<'a>(v: &'a Value, path: &[&str]) -> Option<&'a str> {
    path.iter().try_fold(v, |v, k| v.get(*k))?.as_str()
}

fn u64_at(v: &Value, key: &str) -> u64 {
    v.get(key).and_then(Value::as_u64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(ts: &str, kind: &str, payload: Value) -> String {
        json!({"timestamp": ts, "type": kind, "payload": payload}).to_string()
    }

    fn parse(lines: &[String]) -> RolloutSummary {
        parse_lines(lines.iter().map(String::as_str))
    }

    fn token_count(ts: &str, total: u64, weekly_label: &str) -> String {
        let weekly =
            json!({"used_percent": 42.0, "window_minutes": 10080, "resets_at": 1796895398});
        let five_hour =
            json!({"used_percent": 7.0, "window_minutes": 300, "resets_at": 1796000000});
        let (primary, secondary) = if weekly_label == "secondary" {
            (five_hour, weekly)
        } else {
            (weekly, Value::Null)
        };
        line(
            ts,
            "event_msg",
            json!({"type": "token_count",
                "info": {"total_token_usage": {"input_tokens": 1000, "cached_input_tokens": 800,
                    "output_tokens": 50, "reasoning_output_tokens": 20, "total_tokens": total},
                    "last_token_usage": {"input_tokens": 300}, "model_context_window": 475000},
                "rate_limits": {"primary": primary, "secondary": secondary, "plan_type": "pro",
                    "credits": {"has_credits": false, "unlimited": false, "balance": "0"}}}),
        )
    }

    #[test]
    fn never_emits_user_developer_or_system_text() {
        let lines = vec![
            line(
                "2026-12-04T10:00:00.000Z",
                "session_meta",
                json!({"id": "x", "base_instructions": {"text": "SECRET INSTRUCTIONS"}}),
            ),
            line(
                "2026-12-04T10:00:01.000Z",
                "response_item",
                json!({"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "DEV PROMPT"}]}),
            ),
            line(
                "2026-12-04T10:00:02.000Z",
                "response_item",
                json!({"type": "message", "role": "user", "content": [{"type": "input_text", "text": "USER PROMPT"}]}),
            ),
            line(
                "2026-12-04T10:00:03.000Z",
                "response_item",
                json!({"type": "message", "role": "system", "content": [{"type": "input_text", "text": "SYSTEM PROMPT"}]}),
            ),
            line(
                "2026-12-04T10:00:04.000Z",
                "event_msg",
                json!({"type": "user_message", "message": "USER PROMPT"}),
            ),
            line(
                "2026-12-04T10:00:05.000Z",
                "response_item",
                json!({"type": "function_call", "name": "spawn_agent", "arguments": "{\"prompt\":\"SUBAGENT PROMPT\",\"message\":\"HIDDEN\"}", "call_id": "c1"}),
            ),
            line(
                "2026-12-04T10:00:06.000Z",
                "response_item",
                json!({"type": "function_call_output", "call_id": "c1", "output": "TOOL OUTPUT BODY"}),
            ),
            line(
                "2026-12-04T10:00:07.000Z",
                "response_item",
                json!({"type": "reasoning", "summary": [{"type": "summary_text", "text": "PRIVATE REASONING"}]}),
            ),
        ];
        let s = parse(&lines);
        let dump = serde_json::to_string(&s.log).unwrap() + &format!("{:?}", s.last_text);
        for needle in ["SECRET", "PROMPT", "HIDDEN", "OUTPUT BODY", "PRIVATE"] {
            assert!(!dump.contains(needle), "leaked {needle}: {dump}");
        }
        assert!(s
            .log
            .iter()
            .any(|l| l.kind == LogKind::Tool && l.text == "spawn_agent"));
    }

    #[test]
    fn custom_exec_shows_flags_and_file_names() {
        let inputs = [
            "await eval(load(''))(`cargo test --workspace`)",
            "text(await tools.apply_patch(`*** Begin Patch\n*** Update File: backend/src/x.py\n+FAKESECRET\n*** Add File: src/y.rs\n*** End Patch`))",
            "text(await tools.write_stdin({session_id:20477,chars:'FAKESECRET'}))",
            "for(const w of [1])image(await tools.view_image({path:`/tmp/FAKESECRET.png`}))",
        ];
        let lines = inputs.iter().enumerate().map(|(i,input)| line(
            &format!("2026-12-04T10:00:0{i}.000Z"), "response_item",
            json!({"type":"custom_tool_call","name":"exec","input":input,"call_id":format!("c{i}")}),
        )).collect::<Vec<_>>();
        let s = parse(&lines);
        assert_eq!(s.log[1].text, "apply_patch: x.py, y.rs");
        let recent = crate::phrase::activity_log(s.log);
        assert_eq!(
            recent
                .iter()
                .map(|e| (e.kind, e.text.as_str()))
                .collect::<Vec<_>>(),
            [
                (LogKind::Run, "Ran cargo test --workspace"),
                (LogKind::Edit, "Edited x.py, y.rs"),
                (LogKind::Run, "Checked a running command"),
                (LogKind::Read, "Viewed an image"),
            ]
        );
    }

    #[test]
    fn tool_calls_show_name_and_redacted_truncated_command() {
        let args = json!({"command": ["bash", "-lc", format!("OPENAI_API_KEY=sk-live1234567890 curl -H 'Authorization: Bearer abc.def' https://api.example.com/{}", "p".repeat(100))]}).to_string();
        let s = parse(&[line(
            "2026-12-04T10:00:00.000Z",
            "response_item",
            json!({"type": "function_call", "name": "shell", "arguments": args, "call_id": "c1"}),
        )]);
        let entry = s.log.last().unwrap();
        assert_eq!(entry.kind, LogKind::Tool);
        assert_eq!(entry.text, "shell: Ran curl");
        assert!(!entry.text.contains("sk-live"));
        assert!(!entry.text.contains("OPENAI"));
        assert!(entry.text.chars().count() <= 80);
        assert_eq!(s.last_event, LastEvent::ToolRunning);
    }

    #[test]
    fn assistant_message_is_first_80_chars() {
        let msg = format!(
            "Done. Pushed with token ghp_abcdefghijklmnop1234 and {}",
            "z".repeat(200)
        );
        let s = parse(&[line(
            "2026-12-04T10:00:00.000Z",
            "response_item",
            json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": msg}]}),
        )]);
        let entry = s.log.last().unwrap();
        assert_eq!(entry.kind, LogKind::Message);
        assert!(entry.text.chars().count() <= 80);
        assert!(entry.text.starts_with("Done. Pushed with [REDACTED]"));
        assert_eq!(s.last_event, LastEvent::AssistantMessage);
    }

    #[test]
    fn outcomes_follow_call_ids_and_never_include_output() {
        let mut lines = Vec::new();
        let ts = "2026-12-04T10:00:00Z";
        let cases = [
            ("cargo test -p server", json!({"metadata":{"exit_code":0},"output":"PRIVATE\ntest result: ok. 170 passed; 0 failed\ntest result: ok. 3 passed; 0 failed"}).to_string(), "Ran cargo test -p server, 173 passed"),
            ("node --test", "Tests 12 passed\nPRIVATE".into(), "Ran node --test, 12 passed"),
            ("python3 -m pytest", "Process exited with code 1\nPRIVATE\n10 passed, 2 failed".into(), "Ran pytest, 2 failed, exit 1"),
            ("curl -u user:PRIVATE https://example.org", "Exit code: 1\nTests 45 passed".into(), "Ran curl, failed, exit 1"),
            ("git status", "Exit code: 0\nTests 45 passed".into(), "Ran git status"),
        ];
        for (id, (cmd, _, _)) in cases.iter().enumerate() {
            lines.push(line(
                ts,
                "response_item",
                json!({
                    "type":"function_call","name":"exec_command","call_id":id.to_string(),
                    "arguments":json!({"cmd":cmd}).to_string()
                }),
            ));
        }
        for (id, (_, output, _)) in cases.iter().enumerate().rev() {
            lines.push(line(
                ts,
                "response_item",
                json!({"type":"function_call_output","call_id":id.to_string(),"output":output}),
            ));
        }
        let parsed = parse(&lines);
        assert!(!format!("{parsed:?}").contains("PRIVATE"));
        let log = crate::phrase::activity_log(parsed.log);
        assert_eq!(
            log.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(),
            cases.map(|(_, _, expected)| expected)
        );
    }

    #[test]
    fn command_items_enrich_the_wrapper_once_and_keep_file_metadata() {
        let ts = "2026-12-04T10:00:00Z";
        let events = [
            line(
                ts,
                "response_item",
                json!({"type":"custom_tool_call","name":"exec","input":"tools.exec_command({cmd:'npm test'})","call_id":"outer"}),
            ),
            line(
                ts,
                "event_msg",
                json!({"type":"item_completed","item":{"type":"CommandExecution","id":"inner","command":["bash","-lc","npm test"],"aggregated_output":"ℹ pass 96 ℹ fail 0\nPRIVATE","exit_code":0}}),
            ),
            line(
                ts,
                "response_item",
                json!({"type":"custom_tool_call_output","call_id":"outer","output":[{"type":"input_text","text":"ℹ pass 96 ℹ fail 0"}]}),
            ),
            line(
                ts,
                "event_msg",
                json!({"type":"item_completed","item":{"type":"CommandExecution","command":"cat src/foo.rs","parsed_cmd":[{"type":"read","path":"src/foo.rs"}],"aggregated_output":"PRIVATE","exit_code":0}}),
            ),
            line(
                ts,
                "event_msg",
                json!({"type":"item_completed","item":{"type":"CommandExecution","command":"rg ordinary","parsed_cmd":[{"type":"search","query":"ordinary"}],"exit_code":0}}),
            ),
            line(
                ts,
                "event_msg",
                json!({"type":"exec_command_begin","call_id":"cmd","command":["cargo","test"]}),
            ),
            line(
                ts,
                "event_msg",
                json!({"type":"exec_command_end","call_id":"cmd","exit_code":101,"output":"test result: FAILED. 0 passed; 2 failed\nPRIVATE"}),
            ),
        ];
        let log = crate::phrase::activity_log(parse(&events).log);
        assert_eq!(
            log.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(),
            [
                "Ran npm test, 96 passed",
                "Read foo.rs",
                "Searched for \"ordinary\"",
                "Ran cargo test, 2 failed, exit 101"
            ]
        );
    }

    #[test]
    fn keeps_thirty_actions_across_token_and_result_events() {
        let ts = "2026-12-04T10:00:00Z";
        let mut lines = vec![];
        for i in 0..35 {
            lines.push(line(
                ts,
                "response_item",
                json!({
                    "type":"function_call","name":"read_file","call_id":i.to_string(),
                    "arguments":json!({"path":format!("src/file{i}.rs")}).to_string()
                }),
            ));
            lines.push(token_count(ts, 100, "primary"));
            lines.push(line(
                ts,
                "response_item",
                json!({"type":"function_call_output","call_id":i.to_string(),"output":"PRIVATE"}),
            ));
        }
        let log = crate::phrase::activity_log(parse(&lines).log);
        assert_eq!(log.len(), 30);
        assert_eq!(log[0].text, "Read file5.rs");
        assert_eq!(log[29].text, "Read file34.rs");
    }

    #[test]
    fn pending_tool_survives_token_count_until_output() {
        let call = line(
            "2026-12-04T10:00:00.000Z",
            "response_item",
            json!({"type": "function_call", "name": "shell", "arguments": "{\"command\":[\"cargo\",\"test\"]}", "call_id": "c1"}),
        );
        let tc = token_count("2026-12-04T10:00:01.000Z", 1050, "primary");
        let out = line(
            "2026-12-04T10:00:09.000Z",
            "response_item",
            json!({"type": "function_call_output", "call_id": "c1", "output": "Exit code: 101\nOutput: lots"}),
        );
        let running = parse(&[call.clone(), tc.clone()]);
        assert_eq!(running.last_event, LastEvent::ToolRunning);
        assert_eq!(running.last_text.as_deref(), Some("shell: Ran cargo test"));
        let finished = parse(&[call, tc, out]);
        assert_eq!(finished.last_event, LastEvent::ToolFinished);
        let recent = crate::phrase::activity_log(finished.log);
        assert_eq!(recent.len(), 1);
        assert_eq!(recent[0].text, "Ran cargo test, failed, exit 101");
    }

    #[test]
    fn weekly_window_is_chosen_by_minutes_not_label() {
        let s = parse(&[token_count("2026-12-04T10:00:00.000Z", 1050, "secondary")]);
        let rl = s.rate.unwrap().limits;
        let weekly = rl.weekly.unwrap();
        assert_eq!(weekly.window_minutes, 10080);
        assert_eq!(weekly.used_percent, 42.0);
        assert_eq!(weekly.resets_at.unwrap().epoch, 1796895398);
        assert_eq!(rl.five_hour.unwrap().used_percent, 7.0);
    }

    #[test]
    fn usage_splits_cached_and_uncached() {
        let s = parse(&[token_count("2026-12-04T10:00:00.000Z", 1050, "primary")]);
        let u = s.usage.unwrap();
        assert_eq!(
            (u.input, u.cached_input, u.output, u.reasoning),
            (1000, 800, 50, 20)
        );
        assert_eq!(u.last_turn_input, Some(300));
    }

    #[test]
    fn unsorted_lines_are_ordered_by_timestamp() {
        let s = parse(&[
            token_count("2026-12-04T10:00:05.000Z", 2000, "primary"),
            token_count("2026-12-04T10:00:01.000Z", 1000, "primary"),
        ]);
        assert_eq!(s.usage.unwrap().total, 2000);
    }

    #[test]
    fn errors_and_aborts_set_last_event() {
        let err = line(
            "2026-12-04T10:00:00.000Z",
            "event_msg",
            json!({"type": "error", "message": "stream disconnected password=hunter2"}),
        );
        let s = parse(&[err]);
        assert_eq!(s.last_event, LastEvent::Error);
        assert!(!s.last_text.unwrap().contains("hunter2"));
        let ab = line(
            "2026-12-04T10:00:00.000Z",
            "event_msg",
            json!({"type": "turn_aborted", "reason": "interrupted"}),
        );
        assert_eq!(parse(&[ab]).last_event, LastEvent::Aborted);
    }

    #[test]
    fn late_command_completion_preserves_turn_outcome_until_next_start() {
        for (end, expected) in [
            ("turn_aborted", LastEvent::Aborted),
            ("task_complete", LastEvent::TurnComplete),
        ] {
            let mut events = vec![
                line(
                    "2026-12-04T10:00:00.000Z",
                    "event_msg",
                    json!({"type": end}),
                ),
                line(
                    "2026-12-04T10:00:00.004Z",
                    "event_msg",
                    json!({"type": "item_completed", "item": {
                        "type": "CommandExecution", "id": "test", "command": "cargo test",
                        "status": "failed"
                    }}),
                ),
            ];
            let result = parse(&events);
            assert_eq!(result.last_event, expected);
            let entry = result.log.last().unwrap();
            assert_eq!(entry.kind, LogKind::Run);
            assert_eq!(entry.text, "Ran cargo test, failed");

            events.push(line(
                "2026-12-04T10:00:01.000Z",
                "event_msg",
                json!({"type": "task_started"}),
            ));
            assert_eq!(parse(&events).last_event, LastEvent::AwaitingModel);
        }
    }

    #[test]
    fn duplicate_message_from_event_and_response_item_is_logged_once() {
        let a = line(
            "2026-12-04T10:00:00.000Z",
            "event_msg",
            json!({"type": "agent_message", "message": "All tests pass."}),
        );
        let b = line(
            "2026-12-04T10:00:00.100Z",
            "response_item",
            json!({"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "All tests pass."}]}),
        );
        assert_eq!(parse(&[a, b]).log.len(), 1);
    }

    #[test]
    fn apply_patch_lists_files_only() {
        let s = parse(&[line(
            "2026-12-04T10:00:00.000Z",
            "response_item",
            json!({"type": "custom_tool_call", "name": "apply_patch", "call_id": "p", "input": "*** Begin Patch\n*** Update File: src/main.rs\n+let key = \"sk-secret\";\n*** Add File: README.md\n*** End Patch"}),
        )]);
        assert_eq!(s.log[0].text, "apply_patch: main.rs, README.md");
    }

    #[test]
    fn log_is_capped_newest_last() {
        let lines: Vec<String> = (0..40)
            .map(|i| {
                line(
                    &format!("2026-12-04T10:00:{i:02}.000Z"),
                    "event_msg",
                    json!({"type": "agent_message", "message": format!("msg {i}")}),
                )
            })
            .collect();
        let s = parse(&lines);
        assert_eq!(s.log.len(), LOG_CAP);
        assert_eq!(s.log[0].text, "msg 10");
        assert_eq!(s.log.last().unwrap().text, "msg 39");
    }

    #[test]
    fn cached_rollouts_follow_changes_and_still_require_a_readable_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rollout-test.jsonl");
        let cache = RolloutCache::default();
        let read = || read_cached(&path, Some(&cache));
        let event = |kind| line("2026-12-04T10:00:00Z", "event_msg", json!({"type": kind}));
        let start = event("task_started");
        std::fs::write(&path, &start).unwrap();
        let first = read().unwrap();
        assert_eq!(cache.entries.lock().unwrap().len(), 1);
        assert_eq!(read().unwrap(), first);

        let end = event("task_complete");
        std::fs::write(&path, format!("{start}\n{end}")).unwrap();
        assert_eq!(read().unwrap().turn, TurnState::Finished);
        std::fs::write(&path, start).unwrap();
        assert_eq!(read().unwrap().turn, first.turn);
        std::fs::remove_file(&path).unwrap();
        assert!(read().is_err());
    }

    #[test]
    fn refuses_non_rollout_files() {
        assert!(read_rollout(Path::new("/home/box/.codex/auth.json")).is_err());
        assert!(!is_rollout_file(Path::new("runs/p/t/prompt.md")));
    }
}

#[cfg(test)]
mod fork_tests {
    use super::*;
    use serde_json::json;

    fn record(kind: &str, payload: Value) -> String {
        format!(
            "{}\n",
            json!({"timestamp":"2026-12-01T00:00:00Z","type":kind,"payload":payload})
        )
    }

    #[test]
    fn fork_boundary_is_absolute_even_in_a_partial_tail() {
        let meta = record("session_meta", json!({"subagent_history_start_ordinal":4}));
        let inherited = record(
            "response_item",
            json!({"type":"function_call","name":"spawn_agent"}),
        ) + &record(
            "response_item",
            json!({"type":"function_call","name":"update_plan","arguments":"{\"plan\":[{\"step\":\"Old\",\"status\":\"pending\"}]}"}),
        ) + &record(
            "event_msg",
            json!({"type":"turn_aborted","reason":"interrupted"}),
        );
        let own = record("event_msg", json!({"type":"task_started"}));
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("rollout-fork.jsonl");
        for padding in [0, TAIL_BYTES as usize + 12] {
            let data = meta.clone()
                + &record("ignored", json!({"pad":"x".repeat(padding)}))
                + &inherited
                + &own;
            std::fs::write(&file, &data).unwrap();
            for result in [read_rollout(&file).unwrap(), parse_lines(data.lines())] {
                assert_eq!(result.turn, TurnState::Open);
                assert_eq!(result.log.len(), 1);
                assert!(result.observation.steps.is_empty());
            }
        }
        std::fs::write(
            &file,
            meta + "\n"
                + &inherited
                + &own
                + &" ".repeat(TAIL_BYTES as usize)
                + "\n"
                + &record("event_msg", json!({"type":"task_complete"})),
        )
        .unwrap();
        assert_eq!(read_rollout(&file).unwrap().turn, TurnState::Finished);
    }

    #[test]
    fn completed_items_survive_usage_without_copying_outputs() {
        for (item, expected) in [
            (
                json!({"type":"commandExecution","command":"cargo test","output":"discard"}),
                "Running tests",
            ),
            (
                json!({"type":"FileChange","changes":{"/workspace/demo/feed.rs":{"type":"update","unified_diff":"discard","move_path":null}}}),
                "Editing feed.rs",
            ),
            (
                json!({"type":"SubAgentActivity","kind":"started","id":"demo","agent_thread_id":"00000000-0000-4000-8000-000000000001","agent_path":"/root/verifier","model":null,"reasoning_effort":null}),
                "Spawning a subagent",
            ),
            (
                json!({"type":"SubAgentActivity","kind":"interacted","id":"demo","agent_thread_id":"00000000-0000-4000-8000-000000000001","agent_path":"/root/verifier","model":null,"reasoning_effort":null}),
                "Waiting for subagents",
            ),
        ] {
            let data = record("event_msg", json!({"type":"item_completed","item":item}))
                + &record("event_msg", json!({"type":"token_count","info":{}}));
            let result = parse_lines(data.lines());
            assert_eq!(result.turn, TurnState::Open);
            assert_eq!(
                crate::phrase::describe(
                    Provider::Codex,
                    &result.observation,
                    codex_live_types::AgentState::Thinking
                )
                .0,
                expected
            );
            assert!(!format!("{result:?}").contains("discard"));
        }
    }

    #[test]
    fn inherited_activity_cannot_start_the_child_even_with_a_large_header() {
        let meta = record(
            "session_meta",
            json!({"subagent_history_start_ordinal":1, "pad":"x".repeat(TAIL_BYTES as usize)}),
        );
        let data = meta + &record("event_msg", json!({"type":"task_started"}));
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("rollout-fork.jsonl");
        std::fs::write(&file, &data).unwrap();
        for result in [read_rollout(&file).unwrap(), parse_lines(data.lines())] {
            assert_eq!(result.turn, TurnState::NotStarted);
            assert!(result.log.is_empty());
            assert!(result.last_event_ms.is_none());
        }
    }

    #[test]
    fn counts_preserve_actions_and_terminals() {
        let count = record("event_msg", json!({"type":"token_count","info":{}}));
        for (payload, expected) in [
            (
                json!({"type":"function_call","name":"spawn_agent"}),
                "Spawning a subagent",
            ),
            (
                json!({"type":"function_call","name":"wait_agent"}),
                "Waiting for subagents",
            ),
            (
                json!({"type":"custom_tool_call","name":"exec","input":"tools.exec_command({cmd:'cargo test'})"}),
                "Running tests",
            ),
            (
                json!({"type":"custom_tool_call","name":"apply_patch","input":"*** Update File: dir/lib.rs"}),
                "Editing lib.rs",
            ),
        ] {
            let result = parse_lines((record("response_item", payload) + &count).lines());
            assert_eq!(
                crate::phrase::describe(
                    Provider::Codex,
                    &result.observation,
                    codex_live_types::AgentState::Working
                )
                .0,
                expected
            );
        }
        for end in ["task_complete", "turn_aborted"] {
            assert_eq!(
                parse_lines((record("event_msg", json!({"type":end})) + &count).lines()).turn,
                TurnState::Finished
            );
        }
    }
}
