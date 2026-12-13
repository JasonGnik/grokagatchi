//! Only a redacted goal may cross the thread database boundary.
use crate::redact::{redact, truncate};
use regex::Regex;
use std::sync::LazyLock;

static LEAD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?ix)^\s*(?:
    you\s+are\s+working\s+in\s+[^\n]*?\.\s+ |
    /poteto-mode\b | (?:task|goal|context|objective|request)\s*: |
    (?:repo(?:sitory)?|branch|workspace|cwd)\s*:\s*\S+ |
    (?:you\s+are\s+)?(?:working\s+)?in\s+(?:worktree\s+)?\S+(?:\s+on\s+branch\s+\S+)? |
    you\s+are\s+(?:implementing\s+)? | please\s+ |
    \(branch\s+[^)]*\) | (?:on\s+)?branch\s+\S+ | (?:/|~/|\./|[\w.-]+/)\S+\s+
)[\s:.,—-]*",
    )
    .unwrap()
});

pub fn title(raw: &str) -> Option<String> {
    let safe = redact(raw);
    let mut goal = safe.trim();
    while let Some(prefix) = LEAD.find(goal) {
        goal = &goal[prefix.end()..];
    }
    let flat = goal.split_whitespace().collect::<Vec<_>>().join(" ");
    let goal = [". ", "; ", " in /", " on branch ", " in ~/", " — "]
        .into_iter()
        .fold(flat.as_str(), |s, sep| {
            s.split_once(sep).map_or(s, |(head, _)| head)
        });
    if goal.starts_with(['/', '~']) && !goal.contains(' ') {
        return None;
    }
    let line = short(goal.trim_end_matches('.'));
    meaningful(&line).then_some(line)
}

pub fn meaningful(line: &str) -> bool {
    let words = line.replace("[REDACTED]", "").replace("[EMAIL]", "");
    words.chars().filter(|c| c.is_alphanumeric()).count() > line.matches('[').count() * 3
}

pub fn short(text: &str) -> String {
    let mut line = truncate(&redact(text), 72);
    if line.ends_with('…') && !text.ends_with('…') {
        if let Some((head, _)) = line.rsplit_once(' ') {
            if head.chars().count() >= 48 {
                line = format!("{head}…");
            }
        }
    }
    line
}

pub fn session_label(branch: Option<&str>, worktree: Option<&str>) -> Option<String> {
    static DATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[-_]20[0-9]{2}[-_]?[0-9]{2}[-_]?[0-9]{2}$").unwrap());
    [branch, worktree].into_iter().flatten().find_map(|raw| {
        let mut label = raw.trim();
        while let Some((
            "refs" | "heads" | "astra" | "sol" | "codex" | "codex-runs" | "worktrees" | "feat"
            | "feature",
            rest,
        )) = label.split_once('/')
        {
            label = rest;
        }
        let label = DATE.replace(label.trim_start_matches("wt-"), "");
        let label = short(&label);
        (meaningful(&label) && !matches!(label.as_str(), "main" | "master" | "HEAD"))
            .then_some(label)
    })
}

pub fn agent_task(path: &str) -> Option<String> {
    let leaf = path.trim_end_matches('/').rsplit('/').next()?;
    if leaf == "root" {
        return None;
    }
    let words = short(&leaf.replace(['-', '_'], " "));
    let mut chars = words.chars();
    let first = chars.next()?;
    meaningful(&words).then(|| format!("{}{}", first.to_uppercase(), chars.as_str()))
}

#[test]
fn labels_from_git_and_agent_paths() {
    assert_eq!(
        session_label(Some("worktrees/codex-runs/feat/live-tree-2026-12-12"), None).as_deref(),
        Some("live-tree")
    );
    assert_eq!(
        session_label(Some("main"), Some("wt-forms-20261212")).as_deref(),
        Some("forms")
    );
    assert_eq!(agent_task("/root/providers").as_deref(), Some("Providers"));
    assert_eq!(
        agent_task("/root/a/form_tests/").as_deref(),
        Some("Form tests")
    );
    assert_eq!(agent_task("/root"), None);
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_the_first_goal_and_caps_it() {
        for raw in [
            "/poteto-mode\nRepo: /workspace/build\nBranch: feat/live-tree\nTASK: Fix the feed. Then ship it",
            "You are working in /workspace/build on branch codex/main. Context: Fix  the\nfeed",
            "You are in worktree /workspace/build (branch codex/main, from origin/main). Fix the feed",
            "codex/main — Task: Fix the feed; run checks",
            "You are implementing Fix the feed in /workspace/build",
        ] {
            assert_eq!(title(raw).as_deref(), Some("Fix the feed"));
        }
        for raw in [
            "",
            "Task: ",
            "sk-proj-hidden123",
            "KEY=value Bearer private",
            "/workspace/build",
        ] {
            assert_eq!(title(raw), None);
        }
        let goal = title(&"Review changes ".repeat(10)).unwrap();
        assert!(goal.ends_with("changes…") || goal.ends_with("Review…"));
        assert!(goal.chars().count() <= 72);
    }

    #[test]
    fn secrets_in_titles_and_command_arguments_are_fully_masked() {
        for secret in [
            "Bearer abc.def",
            "Authorization: Basic dXNlcjpwYXNz",
            "sk-hidden",
            "sk-proj-1234",
            "ghp_hidden",
            "gho_hidden",
            "ghu_hidden",
            "ghs_hidden",
            "ghr_hidden",
            "github_pat_12_hidden",
            "AIzaSecret123",
            "xoxb-123-hidden",
            "xai-secret",
            "hf_hidden",
            "glpat-hidden",
            "AKIAABCDEFGHIJKLMNOP",
            "sb_secret_abc",
            "sb_publishable_abc",
            "eyJabc.x.y",
            "1234567890abcdef1234567890abcdef",
            "aB1_aB1-aB1_aB1-aB1_aB1-aB1_aB1-",
            "aB1/aB1+aB1/aB1+aB1/aB1+aB1/aB1+==",
            "KEY=value",
            "OTHER_VAR='two words'",
            "password: hunter2",
            "--token private",
            "--password='secret words'",
            "--api-key hidden",
            "--secret=private",
            "~/.codex/auth.json",
            ".env",
            "src/.env.local",
            "~/.netrc",
            "~/.npmrc",
            "~/.ssh/config",
            "/tmp/id_rsa",
            "id_ed25519",
            "private.pem",
            "/tmp/credentials/db",
            "~/.aws/credentials",
            "https://user:pass@host/a",
            "user:pass@host",
            "https://host/?token=private",
            "https://host/?access_token=private",
            "https://host/?X-Amz-Signature=hidden",
            "https://host/?sig=hidden",
            "dev@example.com",
        ] {
            let marker = if secret == "dev@example.com" {
                "[EMAIL]"
            } else {
                "[REDACTED]"
            };
            assert_eq!(
                title(&format!("Task: Check config {secret}")).unwrap(),
                format!("Check config {marker}"),
                "{secret}"
            );
            let text = crate::runline::feed_text(&format!("cargo test {secret}"));
            let log = crate::phrase::activity_log(vec![codex_live_types::LogEntry {
                ts: String::new(),
                kind: codex_live_types::LogKind::Tool,
                text: format!("shell: {text}"),
            }]);
            assert_eq!(log[0].text, format!("Ran cargo test {marker}"), "{secret}");
        }
    }
}
