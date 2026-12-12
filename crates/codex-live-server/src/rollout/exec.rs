//! Recognize literal arguments in Codex's JavaScript wrappers without evaluating JS.
use super::{patch_files, shell_line, tool_text};
use crate::{phrase::basename, runline};
use regex::Regex;
use std::sync::LazyLock;

// Consume comments and strings as whole tokens so stored helper definitions,
// shell text and patch bodies cannot be mistaken for additional tool calls.
static JS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?xs)
        //[^\n]* | /\*.*?\*/ |
        `(?:\\.|[^`\\])*` | "(?:\\.|[^"\\])*" | '(?:\\.|[^'\\])*' |
        \beval\s*\(\s*load\s*\(\s*['"][\w-]*['"]\s*\)\s*\)\s*\( |
        \btools\.(?:exec_command\s*\(\s*\{|(?:apply_patch|write_stdin|view_image)\s*\() |
        \bcmd\s*: | [^\s]
    "#,
    )
    .expect("valid wrapper tokens")
});

fn literal(token: &str) -> Option<String> {
    if token.len() < 2 || !token.starts_with(['\'', '"', '`']) {
        return None;
    }
    let mut chars = token[1..token.len() - 1].chars();
    let mut value = String::new();
    while let Some(c) = chars.next() {
        value.push(if c == '\\' {
            match chars.next()? {
                'n' => '\n',
                'r' => '\r',
                't' => '\t',
                '\n' => continue,
                escaped => escaped,
            }
        } else {
            c
        });
    }
    Some(value)
}

pub(super) fn summary(input: &str) -> String {
    let mut tokens = JS
        .find_iter(input)
        .map(|m| m.as_str())
        .filter(|s| !s.starts_with("//") && !s.starts_with("/*"));
    let mut fallback = None;
    let mut object_depth = 0usize;
    while let Some(token) = tokens.next() {
        if token.starts_with("tools.exec_command") {
            object_depth = 1;
        } else if token == "{" && object_depth > 0 {
            object_depth += 1;
        } else if token == "}" {
            object_depth = object_depth.saturating_sub(1);
        } else if token.starts_with("eval") || (object_depth == 1 && token.starts_with("cmd")) {
            if let Some(script) = tokens.next().and_then(literal) {
                if let Some(command) = first_command(&script) {
                    return shell_line(command);
                }
            }
        } else if token.starts_with("tools.apply_patch") {
            if let Some(patch) = tokens.next().and_then(literal) {
                let files = patch_files(&patch).filter_map(basename).collect::<Vec<_>>();
                return tool_text("apply_patch", &files.join(", "));
            }
        } else if token.starts_with("tools.write_stdin") {
            fallback = Some("Checked a running command");
        } else if token.starts_with("tools.view_image") {
            fallback = Some("Viewed an image");
        }
    }
    fallback
        .map(str::to_owned)
        .unwrap_or_else(|| shell_line(""))
}

// Skip quoted text and escaped delimiters when scanning for shell separators.
// Keep prefix handling local to exec so other rollout formats retain their labels.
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

fn first_command(script: &str) -> Option<&str> {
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
        if runline::parse(command).is_some() {
            return Some(command);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_literal_calls_in_order() {
        for (input, expected) in [
            ("await eval(load(''))(`cargo test --workspace`,10)", "shell: Ran cargo test"),
            ("store('','async (cmd,o={})=>{let r=await tools.exec_command({cmd,...o});text(r.output)}');await eval(load('r'))(`git status -sb`);text(await 0)", "shell: Ran git status"),
            ("// @exec: {\"yield_time_ms\":75000}\ntext(await tools.exec_command({cmd:`npm run build`}))", "shell: Ran npm run build"),
            (r#"text((await tools.exec_command({cmd:'source \'a;b\'; python3 -m pytest'})))"#,"shell: Ran pytest"),
            (r#"tools.exec_command({workdir:"/tmp", cmd: "cd \"a;b\" && git diff"})"#,"shell: Ran git diff"),
            (r#"await eval(load(""))(`echo \`date\`; cargo check`)"#, "shell: Ran cargo check"),
            ("const r=await Promise.allSettled([tools.exec_command({cmd:'unknown'}), tools.exec_command({cmd:'rg x'}), tools.exec_command({cmd:'ls'})])", "shell: Ran rg"),
            ("// tools.exec_command({cmd:'ls'})\nconst x={cmd:'git push'}", "shell: Ran a command"),
            ("tools.exec_command(options); const x={cmd:'git push'}", "shell: Ran a command"),
            ("tools.exec_command({options:{cmd:'git push'}, cmd:'ls'})", "shell: Ran ls"),
            ("tools.exec_command({cmd:dynamic})", "shell: Ran a command"),
            ("await eval(load(''))(`git push", "shell: Ran a command"),
        ] {
            assert_eq!(summary(input), expected);
        }
    }

    #[test]
    fn skips_setup_and_command_prefixes() {
        for script in [
            "source x; set -e\n(cd dir && timeout 20s cargo test)",
            "d=$(cat file); unset DISPLAY; env A=x nice -n 5 time nohup cargo test",
            "unknown || /usr/bin/timeout 3 cargo test",
            "cd dir&&cargo test; ls",
            "env -i timeout 1m cargo test",
            "env X='a b' nice cargo test",
        ] {
            assert_eq!(
                summary(&format!("eval(load(''))(`{script}`)")),
                "shell: Ran cargo test"
            );
        }
    }

    #[test]
    fn only_allowlisted_words_leave_shell_calls() {
        for (script, expected) in [
            (
                "export GITHUB_TOKEN=ghp_FAKEFAKEFAKE123; cargo test",
                "shell: Ran cargo test",
            ),
            (
                r#"curl -H "Authorization: Bearer sk-FAKE123" https://user:FAKEPASS@example.com"#,
                "shell: Ran curl",
            ),
            ("cat ~/.codex/auth.json", "shell: Ran cat"),
            (
                "unknown https://user:FAKEPASS@example.com",
                "shell: Ran a command",
            ),
            (
                "echo 'tools.apply_patch(*** Begin Patch\n*** Update File: fake.rs)'",
                "shell: Ran a command",
            ),
        ] {
            let text = summary(&format!("tools.exec_command({{cmd:`{script}`}})"));
            assert_eq!(text, expected);
            assert!(!text.contains("FAKE") && !text.contains("auth.json"));
        }
    }
}
