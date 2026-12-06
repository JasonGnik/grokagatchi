//! Boundary for one cloud run.
//!
//! A run is one follow-up. It has its own window, the commit subjects pushed to its
//! branch during that window, and an outcome. This module is the only place a raw
//! Cloud Agents stream or a GitHub payload becomes feed text. Tool arguments, assistant
//! text, thinking, diffs, and the run result never leave here.

use crate::time::parse_iso_ms;
use codex_live_types::LogKind;
use serde_json::Value;

/// What one follow-up did, already reduced to safe strings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CloudRunSummary {
    pub at_ms: i64,
    pub outcome: RunOutcome,
    /// Commit subjects inside the run window, oldest first. At most three.
    pub subjects: Vec<String>,
    /// Current step while the run is active. Absent once it has ended.
    pub step: Option<String>,
}

/// How the follow-up ended, or that it is still going.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunOutcome {
    StillRunning,
    Finished { duration_ms: Option<i64> },
    Failed,
    Cancelled,
}

/// One public commit reduced to the time it landed and its subject line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitPoint {
    pub at_ms: i64,
    pub subject: String,
}

/// Extra time after a terminal run's clock so a rebased or force-pushed commit still lands.
pub const RUN_END_GRACE_MS: i64 = 45 * 60_000;

/// End of the run window for matching commits. Live runs use `now_ms`.
pub fn run_window_end(
    start_ms: i64,
    duration_ms: Option<i64>,
    updated_ms: Option<i64>,
    live: bool,
    now_ms: i64,
) -> i64 {
    if live {
        return now_ms;
    }
    let mut end = start_ms;
    if let Some(dur) = duration_ms {
        end = end.max(start_ms.saturating_add(dur.max(0)));
    }
    if let Some(updated) = updated_ms {
        end = end.max(updated);
    }
    end.saturating_add(RUN_END_GRACE_MS)
}

/// One log row: the subjects (or the current step, or "No changes pushed") and the outcome.
#[cfg_attr(not(test), allow(dead_code))]
pub fn summary_line(run: &CloudRunSummary) -> String {
    let outcome = outcome_text(run.outcome);
    let work = if run.subjects.is_empty() {
        match run.outcome {
            RunOutcome::StillRunning => run
                .step
                .clone()
                .unwrap_or_else(|| "No changes pushed".to_string()),
            _ => "no code changes".to_string(),
        }
    } else {
        run.subjects.join(" · ")
    };
    format!("{work} · {outcome}")
}

/// Maps a cloud run row onto kinds already-shipped apps understand.
pub fn legacy_log_entry(run: &CloudRunSummary) -> (LogKind, String) {
    match run.outcome {
        RunOutcome::StillRunning => step_to_legacy(run.step.as_deref()),
        RunOutcome::Failed => (LogKind::Error, outcome_text(RunOutcome::Failed)),
        RunOutcome::Cancelled => (LogKind::Finish, outcome_text(RunOutcome::Cancelled)),
        RunOutcome::Finished { duration_ms } => {
            let subjects = if run.subjects.is_empty() {
                "no code changes".to_string()
            } else {
                run.subjects.join(" · ")
            };
            (
                LogKind::Finish,
                format!("Finished · {subjects} · {}", finished_in(duration_ms)),
            )
        }
    }
}

fn step_to_legacy(step: Option<&str>) -> (LogKind, String) {
    let label = step.unwrap_or("");
    if let Some(path) = label.strip_prefix("Editing ") {
        return (LogKind::Edit, path.to_string());
    }
    if let Some(path) = label.strip_prefix("Reading ") {
        return (LogKind::Read, path.to_string());
    }
    if let Some(rest) = label.strip_prefix("Running ") {
        return (LogKind::Run, rest.to_string());
    }
    if let Some(rest) = label.strip_prefix("Ran ") {
        return (LogKind::Run, rest.to_string());
    }
    if label.is_empty() {
        (LogKind::Start, "Started a run".into())
    } else {
        (LogKind::Run, label.to_string())
    }
}

pub fn outcome_text(outcome: RunOutcome) -> String {
    match outcome {
        RunOutcome::StillRunning => "Still running".to_string(),
        RunOutcome::Failed => "Failed".to_string(),
        RunOutcome::Cancelled => "Cancelled".to_string(),
        RunOutcome::Finished { duration_ms } => finished_in(duration_ms),
    }
}

pub fn finished_in(duration_ms: Option<i64>) -> String {
    let Some(ms) = duration_ms.filter(|ms| *ms >= 0) else {
        return "Finished".to_string();
    };
    let mins = ms / 60_000;
    if mins < 1 {
        return "Finished".to_string();
    }
    if mins < 60 {
        return format!("Finished in {mins} min");
    }
    let hours = mins / 60;
    let rest = mins % 60;
    if rest == 0 {
        format!("Finished in {hours}h")
    } else {
        format!("Finished in {hours}h {rest}m")
    }
}

/// Latest safe step in an SSE body. Assistant, thinking, and result text are ignored.
pub fn step_from_stream(sse: &str) -> Option<String> {
    let mut event = String::new();
    let mut data = String::new();
    let mut latest = None;
    for raw in sse.split('\n') {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() {
            if event == "tool_call" {
                if let Some(label) = step_from_tool_json(data.trim()) {
                    latest = Some(label);
                }
            }
            event.clear();
            data.clear();
            continue;
        }
        if let Some(name) = line.strip_prefix("event:") {
            event = name.trim().to_string();
            data.clear();
        } else if let Some(chunk) = line.strip_prefix("data:") {
            if event == "tool_call" {
                if !data.is_empty() {
                    data.push('\n');
                }
                data.push_str(chunk.trim());
            }
        }
    }
    if event == "tool_call" {
        if let Some(label) = step_from_tool_json(data.trim()) {
            latest = Some(label);
        }
    }
    latest
}

fn step_from_tool_json(data: &str) -> Option<String> {
    let value: Value = serde_json::from_str(data).ok()?;
    let name = value.get("name").and_then(|n| n.as_str()).unwrap_or("");
    label_for_tool(name, value.get("args"))
}

fn label_for_tool(name: &str, args: Option<&Value>) -> Option<String> {
    let tool = name.to_ascii_lowercase().replace('-', "_");
    match tool.as_str() {
        "read_file" | "read" | "grep" | "glob" => Some(file_step("Reading", args)),
        "edit" | "write" | "str_replace" | "apply_patch" | "write_file" | "search_replace" => {
            Some(file_step("Editing", args))
        }
        "run_terminal_cmd" | "shell" | "bash" | "exec" | "run_shell" | "exec_command" => {
            Some(shell_step(args))
        }
        _ => None,
    }
}

fn file_step(verb: &str, args: Option<&Value>) -> String {
    path_from(args)
        .and_then(|path| relative_path(&path))
        .map(|path| format!("{verb} {path}"))
        .unwrap_or_else(|| format!("{verb} a file"))
}

fn path_from(args: Option<&Value>) -> Option<String> {
    let map = args?.as_object()?;
    for key in ["path", "file_path", "target_file", "file"] {
        if let Some(text) = map.get(key).and_then(|v| v.as_str()) {
            if !text.trim().is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// A repo-relative path. Absolute paths keep only the file name. `..`, URLs, and odd characters are dropped.
fn relative_path(raw: &str) -> Option<String> {
    let raw = raw.trim().trim_start_matches("./");
    if raw.is_empty()
        || raw.len() > 120
        || raw.contains("..")
        || raw.contains("://")
        || raw.contains('@')
        || raw.contains('\n')
    {
        return None;
    }
    let path = if raw.starts_with('/') || raw.contains(':') {
        raw.rsplit(['/', '\\']).next().unwrap_or("")
    } else {
        raw
    };
    if path.is_empty()
        || path.len() > 80
        || path.starts_with('.')
        || !path
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
    {
        return None;
    }
    Some(path.to_string())
}

fn shell_step(args: Option<&Value>) -> String {
    let Some(command) = command_from(args) else {
        return "Ran a command".to_string();
    };
    ran_line(&command)
}

fn command_from(args: Option<&Value>) -> Option<String> {
    let map = args?.as_object()?;
    for key in ["command", "cmd"] {
        match map.get(key) {
            Some(Value::String(text)) if !text.trim().is_empty() => return Some(text.clone()),
            Some(Value::Array(parts)) => {
                let text = parts
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" ");
                if !text.trim().is_empty() {
                    return Some(text);
                }
            }
            _ => {}
        }
    }
    None
}

/// Allowlisted program and one allowlisted subcommand. Argument text is not copied.
fn ran_line(command: &str) -> String {
    let peeled = peel_shell(command);
    let tokens = split_tokens(&peeled);
    let tokens = skip_assignments(&tokens);
    let Some(program_token) = tokens.first() else {
        return "Ran a command".to_string();
    };
    let Some(program) = lookup_program(&program_key(program_token)) else {
        return "Ran a command".to_string();
    };
    let sub = tokens
        .get(1)
        .and_then(|token| lookup_sub(program, &program_key(token)));
    if is_test(program, sub) {
        return "Running tests".to_string();
    }
    if program == "cargo" && sub == Some("build") {
        return "Running cargo build".to_string();
    }
    if program == "cargo" && sub == Some("check") {
        return "Running cargo check".to_string();
    }
    match sub {
        Some(sub) => format!("Ran {program} {sub}"),
        None => format!("Ran {program}"),
    }
}

fn is_test(program: &str, sub: Option<&str>) -> bool {
    matches!(program, "pytest" | "vitest" | "jest")
        || matches!(
            (program, sub),
            ("cargo", Some("test" | "nextest"))
                | ("npm" | "pnpm" | "yarn" | "bun" | "go", Some("test"))
        )
}

const PROGRAMS: &[(&str, &[&str])] = &[
    (
        "cargo",
        &["test", "nextest", "check", "build", "clippy", "fmt", "run"],
    ),
    ("npm", &["test", "run", "ci", "install"]),
    ("pnpm", &["test", "run", "install"]),
    ("yarn", &["test", "run"]),
    ("bun", &["test", "run"]),
    ("git", &["status", "diff", "add", "commit", "push"]),
    ("pytest", &[]),
    ("go", &["test", "build"]),
    ("vitest", &[]),
    ("jest", &[]),
    ("node", &[]),
    ("python", &[]),
    ("python3", &[]),
];

fn lookup_program(name: &str) -> Option<&'static str> {
    PROGRAMS
        .iter()
        .find(|(program, _)| program.eq_ignore_ascii_case(name))
        .map(|(program, _)| *program)
}

fn lookup_sub(program: &str, token: &str) -> Option<&'static str> {
    PROGRAMS
        .iter()
        .find(|(name, _)| *name == program)
        .and_then(|(_, subs)| {
            subs.iter()
                .find(|sub| sub.eq_ignore_ascii_case(token))
                .copied()
        })
}

fn program_key(token: &str) -> String {
    let token = token.trim().trim_matches(['"', '\'']);
    let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
    base.strip_suffix(".exe")
        .unwrap_or(base)
        .to_ascii_lowercase()
}

fn peel_shell(input: &str) -> String {
    let tokens = split_tokens(input.trim());
    let Some(first) = tokens.first() else {
        return input.to_string();
    };
    if !matches!(program_key(first).as_str(), "bash" | "sh" | "zsh" | "dash") {
        return input.trim().to_string();
    }
    let Some(idx) = tokens
        .iter()
        .position(|token| matches!(token.as_str(), "-c" | "-lc" | "-ic"))
    else {
        return input.trim().to_string();
    };
    let script = tokens[idx + 1..].join(" ");
    if script.trim().is_empty() {
        input.trim().to_string()
    } else {
        script
    }
}

fn skip_assignments(tokens: &[String]) -> &[String] {
    let mut i = 0;
    while i < tokens.len() && tokens[i].contains('=') && !tokens[i].starts_with('-') {
        let name = tokens[i].split('=').next().unwrap_or("");
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            break;
        }
        i += 1;
    }
    &tokens[i..]
}

fn split_tokens(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut buf = String::new();
    let mut quote = None;
    for c in input.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => buf.push(c),
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c.is_whitespace() => {
                if !buf.is_empty() {
                    out.push(std::mem::take(&mut buf));
                }
            }
            None => buf.push(c),
        }
    }
    if !buf.is_empty() {
        out.push(buf);
    }
    out
}

/// Commit subjects from a GitHub commits payload. The message body is dropped.
pub fn commit_points(body: &Value) -> Vec<CommitPoint> {
    let Some(items) = body.as_array() else {
        return Vec::new();
    };
    items.iter().filter_map(one_commit).collect()
}

fn one_commit(value: &Value) -> Option<CommitPoint> {
    let message = value.pointer("/commit/message")?.as_str()?;
    let subject = safe_line(message, 72)?;
    let author_ms = value
        .pointer("/commit/author/date")
        .and_then(|d| d.as_str())
        .and_then(parse_iso_ms);
    let committer_ms = value
        .pointer("/commit/committer/date")
        .and_then(|d| d.as_str())
        .and_then(parse_iso_ms);
    let at_ms = match (author_ms, committer_ms) {
        (Some(a), Some(c)) => a.max(c),
        (Some(a), None) => a,
        (None, Some(c)) => c,
        (None, None) => return None,
    };
    Some(CommitPoint { at_ms, subject })
}

/// Subjects whose committer time is inside `[start_ms, end_ms]`, oldest first, at most three.
pub fn subjects_in_window(points: &[CommitPoint], start_ms: i64, end_ms: i64) -> Vec<String> {
    let mut rows: Vec<&CommitPoint> = points
        .iter()
        .filter(|point| point.at_ms >= start_ms && point.at_ms <= end_ms)
        .collect();
    rows.sort_by_key(|point| point.at_ms);
    rows.into_iter()
        .map(|point| point.subject.clone())
        .take(3)
        .collect()
}

/// The pull request title, when it is a single safe line.
pub fn pr_title(body: &Value) -> Option<String> {
    safe_line(body.get("title")?.as_str()?, 80)
}

fn safe_line(text: &str, max: usize) -> Option<String> {
    let line = text.lines().next().unwrap_or("").trim();
    if line.is_empty() || line.chars().any(|c| c.is_control()) {
        return None;
    }
    let lower = line.to_ascii_lowercase();
    if lower.contains("ignore ")
        || lower.contains("you are")
        || lower.contains("sk-")
        || lower.contains("bearer ")
        || lower.contains("api_key")
        || lower.contains("prompt_leak")
        || lower.contains("must never")
        || line.contains("://")
    {
        return None;
    }
    let mut out = String::new();
    for ch in line.chars() {
        if out.chars().count() >= max {
            break;
        }
        out.push(ch);
    }
    let out = out.trim().to_string();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// `owner/repo` and branch from a cloud git branch, using the pull request URL when the repo is missing.
pub fn repo_branch(
    repo_url: Option<&str>,
    branch: Option<&str>,
    pr_url: Option<&str>,
) -> Option<RepoRef> {
    let (owner, repo) = repo_url
        .and_then(parse_repo)
        .or_else(|| pr_url.and_then(parse_repo))?;
    let branch = branch.filter(|b| safe_branch(b))?;
    Some(RepoRef {
        owner,
        repo,
        branch: branch.to_string(),
        pr: pr_url.and_then(pr_number),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRef {
    pub owner: String,
    pub repo: String,
    pub branch: String,
    pub pr: Option<u64>,
}

impl RepoRef {
    pub fn key(&self) -> String {
        format!("{}/{}/{}", self.owner, self.repo, self.branch)
    }

    pub fn commits_url(&self, base: &str) -> String {
        format!(
            "{base}/repos/{}/{}/commits?sha={}&per_page=100",
            self.owner,
            self.repo,
            encode_query_component(&self.branch)
        )
    }

    pub fn pull_url(&self, base: &str) -> Option<String> {
        self.pr
            .map(|n| format!("{base}/repos/{}/{}/pulls/{n}", self.owner, self.repo))
    }

    pub fn pull_commits_url(&self, base: &str) -> Option<String> {
        self.pr.map(|n| {
            format!(
                "{base}/repos/{}/{}/pulls/{n}/commits?per_page=100",
                self.owner, self.repo
            )
        })
    }
}

fn encode_query_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push(char::from_digit((byte >> 4) as u32, 16).unwrap_or('0'));
                out.push(char::from_digit((byte & 0xf) as u32, 16).unwrap_or('0'));
            }
        }
    }
    out
}

fn parse_repo(url: &str) -> Option<(String, String)> {
    let text = url.trim().trim_end_matches(".git");
    let text = text
        .trim_start_matches("https://")
        .trim_start_matches("http://");
    let text = text
        .strip_prefix("github.com/")
        .or_else(|| text.strip_prefix("api.github.com/repos/"))?;
    let mut parts = text.split('/').filter(|part| !part.is_empty());
    let owner = parts.next()?.to_string();
    let repo = parts.next()?.to_string();
    if !safe_github_name(&owner) || !safe_github_name(&repo) {
        return None;
    }
    Some((owner, repo))
}

fn pr_number(url: &str) -> Option<u64> {
    let text = url.trim().trim_end_matches('/');
    let rest = text
        .split("/pull/")
        .nth(1)
        .or_else(|| text.split("/pulls/").nth(1))?;
    rest.split(['/', '?', '#']).next()?.parse().ok()
}

fn safe_github_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 100
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn safe_branch(branch: &str) -> bool {
    !branch.is_empty()
        && branch.len() <= 200
        && !branch.contains("..")
        && branch
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::cloud_http::{GithubGet, UreqGithub};

    const LEAK: &str = "PROMPT_LEAK";

    #[test]
    fn stream_keeps_a_path_and_drops_prompt_and_arguments() {
        let sse = concat!(
            "event: assistant\n",
            "data: {\"text\":\"PROMPT_LEAK do not copy the user prompt\"}\n",
            "\n",
            "event: tool_call\n",
            "data: {\"callId\":\"c1\",\"name\":\"run_terminal_cmd\",\"status\":\"completed\",\"args\":{\"command\":\"cargo test -- --exact PROMPT_LEAK\"},\"result\":{\"stdout\":\"PROMPT_LEAK\"}}\n",
            "\n",
            "event: thinking\n",
            "data: {\"text\":\"PROMPT_LEAK thinking\"}\n",
            "\n",
            "event: tool_call\n",
            "data: {\"callId\":\"c2\",\"name\":\"edit\",\"status\":\"running\",\"args\":{\"path\":\"src/app.ts\",\"diff\":\"PROMPT_LEAK +++ secret\"}}\n",
            "\n",
        );
        let step = step_from_stream(sse).unwrap();
        assert_eq!(step, "Editing src/app.ts");
        assert_eq!(
            step_from_stream(&sse.replace('\n', "\r\n")).as_deref(),
            Some("Editing src/app.ts")
        );
        assert!(!step.contains(LEAK));
        assert!(!step.contains("--exact"));
        let only_test = step_from_stream(
            "event: tool_call\ndata: {\"name\":\"run_terminal_cmd\",\"status\":\"running\",\"args\":{\"command\":\"cargo test -- --exact PROMPT_LEAK\"}}\n\n",
        )
        .unwrap();
        assert_eq!(only_test, "Running tests");
        assert!(!only_test.contains(LEAK));
        let build = step_from_stream(
            "event: tool_call\ndata: {\"name\":\"shell\",\"args\":{\"command\":\"cargo build -p app --features PROMPT_LEAK\"}}\n\n",
        )
        .unwrap();
        assert_eq!(build, "Running cargo build");
        assert!(!build.contains(LEAK));
        let npm = ran_line("npm run build -- PROMPT_LEAK");
        assert_eq!(npm, "Ran npm run");
        assert!(!npm.contains(LEAK));
    }

    #[test]
    #[ignore = "live GitHub; run with GH_TOKEN or GITHUB_TOKEN set"]
    fn live_github_security_branch_commits_fit_run_window() {
        let token = std::env::var("GH_TOKEN")
            .or_else(|_| std::env::var("GITHUB_TOKEN"))
            .expect("GH_TOKEN");
        assert!(!token.trim().is_empty());
        let repo = RepoRef {
            owner: "JasonGnik".into(),
            repo: "grokagatchi".into(),
            branch: "cursor/security-feed-boundary-401e".into(),
            pr: None,
        };
        let github = UreqGithub::new();
        let url = repo.commits_url("https://api.github.com");
        let resp = github.get(&url, Some(token.trim()));
        assert_eq!(resp.status, 200, "github status");
        let body: Value = serde_json::from_str(&resp.body).expect("commits json");
        let points = commit_points(&body);
        let start = parse_iso_ms("2026-12-05T16:49:40Z").unwrap();
        let end = run_window_end(start, Some(18 * 60_000), None, false, 0);
        let subjects = subjects_in_window(&points, start, end);
        assert!(
            subjects.iter().any(|s| s.contains("RunLine")),
            "live commits: {subjects:?}"
        );
        let line = summary_line(&CloudRunSummary {
            at_ms: end,
            outcome: RunOutcome::Finished {
                duration_ms: Some(18 * 60_000),
            },
            subjects: subjects.clone(),
            step: None,
        });
        assert!(!line.contains("No changes pushed"));
        eprintln!("{line}");
    }

    #[test]
    fn recorded_security_branch_run_is_not_empty() {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures/cloud/github/commits-security-401e.json");
        let body: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let points = commit_points(&body);
        assert!(
            points.iter().any(|point| point.subject.contains("RunLine")),
            "fixture must include eda0a44"
        );
        let start = parse_iso_ms("2026-12-05T16:49:40Z").unwrap();
        let end = run_window_end(start, Some(18 * 60_000), None, false, 0);
        let subjects = subjects_in_window(&points, start, end);
        assert!(
            subjects.iter().any(|subject| subject.contains("RunLine")),
            "expected the 18 min security run to list eda0a44, got {subjects:?}"
        );
        let repo = RepoRef {
            owner: "JasonGnik".into(),
            repo: "grokagatchi".into(),
            branch: "cursor/security-feed-boundary-401e".into(),
            pr: None,
        };
        assert!(repo
            .commits_url("https://api.github.com")
            .contains("sha=cursor%2fsecurity-feed-boundary-401e"));
    }

    #[test]
    fn rebased_commit_matches_on_author_time() {
        let body = serde_json::json!([{
            "commit": {
                "message": "Check the cloud run clock on the device.",
                "author": {"date": "2026-12-05T16:49:40Z"},
                "committer": {"date": "2026-12-05T17:39:43Z"}
            }
        }]);
        let points = commit_points(&body);
        let start = parse_iso_ms("2026-12-05T16:49:40Z").unwrap();
        let end = run_window_end(start, Some(18 * 60_000), None, false, 0);
        let subjects = subjects_in_window(&points, start, end);
        assert_eq!(subjects, vec!["Check the cloud run clock on the device."]);
    }

    #[test]
    fn legacy_finish_row_matches_shipped_apps() {
        let summary = CloudRunSummary {
            at_ms: 0,
            outcome: RunOutcome::Finished {
                duration_ms: Some(840_000),
            },
            subjects: vec!["Alpha".into(), "Beta".into()],
            step: None,
        };
        let (kind, text) = legacy_log_entry(&summary);
        assert_eq!(kind, LogKind::Finish);
        assert!(text.starts_with("Finished · Alpha · Beta · Finished in 14 min"));
    }

    #[test]
    fn three_commits_in_the_window_are_one_row() {
        let body = serde_json::json!([
            {
                "sha": "aaa",
                "commit": {
                    "message": "This commit is outside the run.\n\nPROMPT_LEAK",
                    "committer": {"date": "2026-12-04T21:20:00.000Z"}
                }
            },
            {
                "sha": "bbb",
                "commit": {
                    "message": "Check the cloud run clock on the device.\n\nPROMPT_LEAK in the body",
                    "committer": {"date": "2026-12-04T21:36:00.000Z"}
                }
            },
            {
                "sha": "ccc",
                "commit": {
                    "message": "Fill the cloud log from the run list.",
                    "committer": {"date": "2026-12-04T21:40:00.000Z"}
                }
            },
            {
                "sha": "ddd",
                "commit": {
                    "message": "Keep the finished duration on the tile.",
                    "committer": {"date": "2026-12-04T21:45:00.000Z"}
                }
            }
        ]);
        let points = commit_points(&body);
        let start = parse_iso_ms("2026-12-04T21:35:50.000Z").unwrap();
        let end = parse_iso_ms("2026-12-04T21:49:50.000Z").unwrap();
        let subjects = subjects_in_window(&points, start, end);
        assert_eq!(
            subjects,
            vec![
                "Check the cloud run clock on the device.",
                "Fill the cloud log from the run list.",
                "Keep the finished duration on the tile.",
            ]
        );
        let line = summary_line(&CloudRunSummary {
            at_ms: end,
            outcome: RunOutcome::Finished {
                duration_ms: Some(840_000),
            },
            subjects,
            step: None,
        });
        assert_eq!(
            line,
            "Check the cloud run clock on the device. · Fill the cloud log from the run list. · Keep the finished duration on the tile. · Finished in 14 min"
        );
        assert!(!line.contains(LEAK));
        assert!(!line.contains("outside the run"));
        let title = pr_title(&serde_json::json!({
            "title": "Show the cloud run on the device",
            "body": "PROMPT_LEAK do not copy"
        }))
        .unwrap();
        assert_eq!(title, "Show the cloud run on the device");
        assert!(!title.contains(LEAK));
    }

    #[test]
    fn no_commits_says_so() {
        let line = summary_line(&CloudRunSummary {
            at_ms: 0,
            outcome: RunOutcome::Finished {
                duration_ms: Some(840_000),
            },
            subjects: vec![],
            step: None,
        });
        assert_eq!(line, "no code changes · Finished in 14 min");
        let failed = summary_line(&CloudRunSummary {
            at_ms: 0,
            outcome: RunOutcome::Failed,
            subjects: vec![],
            step: None,
        });
        assert_eq!(failed, "no code changes · Failed");
    }
}
