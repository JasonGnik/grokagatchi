//! Shared boundary for activity text. Match secrets before shortening or clipping text.
use regex::Regex;
use std::sync::LazyLock;

pub const MAX_TEXT_CHARS: usize = 80;
pub const LOG_LIMIT: usize = 116;
pub(crate) const SUMMARY_LIMIT: usize = 240;
const NOTE_LIMIT: usize = 400;

static RULES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        // Consume whole credentials before matching smaller shapes inside them.
        r"(?is)-----BEGIN [^-]*PRIVATE KEY-----.*",
        r#"(?i)\bauthorization["']?\s*[:=]\s*.*"#,
        r#"(?i)\b(?:docker\s+login|mysql(?:dump)?|sshpass)\b[^\n]*"#,
        r#"(?i)(?:-u|--user)\s*(?:"[^"]*:[^"]*"|'[^']*:[^']*'|\S*:\S+)"#,
        r#"(?i)(?:\b[a-z][a-z0-9+.-]*://[^\s"'<>]*[@?]|\S+:[^\s/]+@|[?&](?:token|access_token|sig|signature|x-(?:amz|goog)-[\w-]+)=)[^\s"'<>]*"#,
        // A flag can start after whitespace or punctuation, never inside a hyphenated word.
        r#"(?ix)\B--?(?:password|token|api[-_]key|key|secret|access-token)(?:\s+|=)\s*(?:bearer\s+)?
          (?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|(?:\\.|[^\s])+)"#,
        r#"(?ix)
          (?:
            \b(?:[\w-]*(?:key|token|secret|password|passwd|pat|auth|signature|credentials?)|private\skey|api\skey)["']?\s*[:=]
            | \b(?-i:[A-Z_][A-Z0-9_]*)\s*=
            | \bbearer\s+(?:is\s+)?
          )\s*(?:bearer\s+)?
          (?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|(?:\\.|[^\s])+)"#,
        // Without an assignment or flag, require a quoted or mixed alphanumeric
        // value. Ordinary prose like "token counts" is not a credential.
        r#"(?ix)\b(?:password|passwd|api[-_\s]?key|secret|(?:access[-_\s]?|refresh[-_\s]?)?token|private[-_\s]?key|credentials?)\s+(?:is\s+)?
          (?:"(?:\\.|[^"\\])*(?:"|$)|'[^']*(?:'|$)|(?:[a-z_+/-]+[0-9]|[0-9]+[a-z])\S*)"#,
        r"(?i)\S*(?:auth\.json|oauth_creds\.json|google_accounts\.json|\.codex[/\\]auth|\.env[\w.-]*|\.netrc|\.npmrc|\.ssh\b|[/\\]credentials\b|\bcredentials(?:\.json|[/\\])|id_rsa|id_ed25519|\.pem\b)\S*",
        r"eyJ[\w-]*\.[\w-]+\.[\w.-]+",
    ].into_iter().map(|s| Regex::new(s).expect("valid secret pattern")).collect()
});
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)
          \b(?:sk-|sk_(?:live|test)_|gh[pousr]_|github_pat_|AIza|xox\w*-|
               xai-|hf_|glpat-|AKIA|sb_(?:secret|publishable)_)[A-Za-z0-9_+/=-]+
          | [a-fA-F0-9]{32,}",
    )
    .unwrap()
});
static EMAIL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}").unwrap());
static OPAQUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-zA-Z0-9_+/-]{32,}=*").unwrap());

pub fn redact(text: &str) -> String {
    let mut out = text.to_string();
    for rule in RULES.iter() {
        if let std::borrow::Cow::Owned(masked) = rule.replace_all(&out, "[REDACTED]") {
            out = masked;
        }
    }
    let out = EMAIL.replace_all(&out, "[EMAIL]");
    let out = OPAQUE.replace_all(&out, |caps: &regex::Captures| {
        let s = &caps[0];
        if s.bytes().any(|b| b.is_ascii_uppercase())
            && s.bytes().any(|b| b.is_ascii_lowercase())
            && s.bytes().any(|b| b.is_ascii_digit())
        {
            "[REDACTED]".to_owned()
        } else {
            s.to_owned()
        }
    });
    TOKEN.replace_all(&out, "[REDACTED]").into_owned()
}

pub fn log_line(text: &str) -> String {
    truncate(&redact(text), LOG_LIMIT)
}

/// Collapses whitespace and truncates to `max` chars, appending `…` when cut.
pub fn truncate(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut out: String = flat.chars().take(max.saturating_sub(1)).collect();
    if let Some((at, suffix)) = out.rsplit_once('[') {
        if !suffix.ends_with(']')
            && ("REDACTED]".starts_with(suffix) || "EMAIL]".starts_with(suffix))
        {
            out.truncate(at.trim_end().len());
        }
    }
    out.push('…');
    out
}

/// Redact first (so a cut never exposes a partial secret), then flatten and truncate.
pub fn clean(text: &str) -> String {
    truncate(&redact(text), MAX_TEXT_CHARS)
}

/// Prefer whole words, with a character-safe fallback for a single long token.
pub(crate) fn words(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let prefix: String = flat.chars().take(max).collect();
    match prefix.rsplit_once(' ') {
        Some((head, _)) => format!("{head}…"),
        None => truncate(&flat, max),
    }
}

/// Redact before splitting sentences or shortening paths, even across line breaks.
fn plain_text(raw: &str) -> String {
    static PREFIX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^[ \t]*(?:(?:[-*]|[0-9]+\.|#{1,6})[ \t]+)+").unwrap());
    static STARS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\*\*([^*\n]+)\*\*|\*([^*\s](?:[^*\n]*[^*\s])?)\*").unwrap());
    static UNDERSCORES: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b(?:__(.+?)__|_(.+?)_)\b").unwrap());
    static PATH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"[^\s`"'()<>]*[/\\][^\s`"'()<>]*"#).unwrap());
    let safe = redact(raw);
    let plain = PREFIX.replace_all(&safe, "");
    let plain = STARS.replace_all(&plain, "$1$2");
    let plain = UNDERSCORES.replace_all(&plain, "$1$2");
    let plain = plain.replace('`', "");
    // Removing formatting can join fragments into a credential.
    let safe = if plain == safe { safe } else { redact(&plain) };
    PATH.replace_all(&safe, |cap: &regex::Captures| {
        let token = &cap[0];
        let path = token.trim_end_matches(['.', ',', '!', '?', ':', ';']);
        let file = crate::phrase::basename(path).unwrap_or_default();
        file + &token[path.len()..]
    })
    .into_owned()
}

pub(crate) fn note(raw: &str) -> Option<String> {
    let text = words(&plain_text(raw), NOTE_LIMIT);
    text.chars().any(char::is_alphanumeric).then_some(text)
}

pub(crate) fn sentence(raw: &str) -> Option<String> {
    let line = plain_text(raw);
    let mut end = 0;
    for word in line.split_inclusive(char::is_whitespace) {
        end += word.len();
        let bare = word
            .trim_end()
            .trim_end_matches(['"', '\'', '’', '”', ')', ']', '`']);
        if bare.ends_with(['.', '?', '!']) {
            break;
        }
    }
    let text = words(&line[..end], SUMMARY_LIMIT);
    text.chars().any(char::is_alphanumeric).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_keeps_a_long_first_sentence_within_240_characters() {
        let first = "Review token counts ".repeat(10) + "with sk-proj-fake123.";
        assert_eq!(
            sentence(&(first + " Next.")).unwrap(),
            "Review token counts ".repeat(10) + "with [REDACTED]."
        );
        let long = sentence(&"Review token counts ".repeat(14)).unwrap();
        assert_eq!(
            long,
            "Review token counts ".repeat(12).trim_end().to_owned() + "…"
        );
        assert_eq!(long.chars().count(), 240);
    }

    #[test]
    fn sentence_strips_markdown_before_finding_the_end() {
        for (raw, expected) in [
            (
                "- **Reverted** generic Home statuses. More.",
                "Reverted generic Home statuses.",
            ),
            (
                "* __Checked__ the *new page!* Next.",
                "Checked the new page!",
            ),
            ("1. _Ready?_ Later.", "Ready?"),
            (
                "Check 2 * 3 * 4 and fake_task.",
                "Check 2 * 3 * 4 and fake_task.",
            ),
            (
                "  ### **Updated `src/fake_file.rs`.** Next.",
                "Updated fake_file.rs.",
            ),
            (
                "12. Run `fake_task` on _test_data_ files.",
                "Run fake_task on test_data files.",
            ),
        ] {
            assert_eq!(sentence(raw).as_deref(), Some(expected), "{raw}");
        }
    }

    #[test]
    fn sentence_keeps_redaction_around_markdown() {
        assert_eq!(
            sentence("Removed sk`-`proj-fake1234 today. Next.").as_deref(),
            Some("Removed [REDACTED] today.")
        );
        assert_eq!(
            sentence("- **Removed** `sk-proj-fake1234` today. Next.").as_deref(),
            Some("Removed [REDACTED] today.")
        );
    }

    #[test]
    fn redacts_openai_keys() {
        let out = redact("curl -H x sk-proj-abcDEF1234567890 done");
        assert!(!out.contains("abcDEF1234567890"), "{out}");
        assert!(out.contains("[REDACTED]"));
    }

    #[test]
    fn redacts_github_tokens() {
        let out = redact("git clone https://ghp_ABCdef1234567890xyz@github.com/x/y");
        assert!(!out.contains("ABCdef1234567890xyz"), "{out}");
        let out = redact("token github_pat_11ABCDEFG0123456789_abcdef");
        assert!(!out.contains("11ABCDEFG"), "{out}");
    }

    #[test]
    fn redacts_bearer_headers() {
        let out = redact("curl -H 'Authorization: Bearer eyJhbGciOi.payload.sig' https://x");
        assert!(!out.contains("eyJhbGciOi"), "{out}");
        assert!(out.contains("[REDACTED]"), "{out}");
        assert!(!redact("authorization: bearer abc.def").contains("abc.def"));
    }

    #[test]
    fn redacts_the_shapes_pattern_matching_used_to_miss() {
        let marker = "H0ST1LE";
        let cases = [
            "curl -u user:H0ST1LEPASS https://example.com",
            "curl -H 'Authorization: Basic H0ST1LEBASIC' https://x",
            "psql postgres://u:H0ST1LEPG@localhost/db",
            "mysql -u root -pH0ST1LEMYSQL app",
            "mysql --password=H0ST1LEMYSQL2",
            "docker login -u user -p H0ST1LEDOCKER ghcr.io",
            "sshpass -p H0ST1LESSH ssh user@host",
            "GH_PAT=H0ST1LEPAT gh api user",
            "export AUTH=H0ST1LEAUTH",
            "export aws_secret_access_key=H0ST1LEAWS",
            "curl 'https://s3.amazonaws.com/b?X-Amz-Signature=H0ST1LESIG&X-Amz-Algorithm=AWS4'",
            "echo xai-H0ST1LEXAIKEY12",
            "echo sk_live_H0ST1LESKLIVE",
            "echo AIzaH0ST1LEGOOGLE1234567890",
            "echo hf_H0ST1LEHFTOKEN",
            "echo glpat-H0ST1LEGLPAT",
            "echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJIMFNLMUxFIn0.H0ST1LESIGJWT",
        ];
        for input in cases {
            let out = redact(input);
            assert!(!out.contains(marker), "{input} -> {out}");
        }
    }

    #[test]
    fn redacts_key_and_token_assignments() {
        for (input, leaked) in [
            ("OPENAI_API_KEY=abc123 cargo run", "abc123"),
            ("export GH_TOKEN=\"t0ken value\"", "t0ken value"),
            ("AWS_SECRET_ACCESS_KEY='zzz' x", "zzz"),
            ("psql password=hunter2 host=db", "hunter2"),
            ("{\"api_key\": \"k-998877\"}", "k-998877"),
            ("mysql --password=hunter2", "hunter2"),
        ] {
            let out = redact(input);
            assert!(!out.contains(leaked), "{input:?} -> {out:?}");
            assert!(out.contains("[REDACTED]"), "{input:?} -> {out:?}");
        }
    }

    #[test]
    fn redacts_emails() {
        let out = redact("git config user.email jason@example.com");
        assert!(!out.contains("jason@example.com"));
        assert!(out.contains("[EMAIL]"));
    }

    #[test]
    fn redacts_overlapping_labels_and_quoted_values() {
        for raw in [
            "secret --password hunter2",
            "--token 'hunter2 two'",
            "KEY=Bearer hunter2",
            "Authorization:\nBearer hunter2",
        ] {
            assert!(!redact(raw).contains("hunter2"));
        }
    }

    #[test]
    fn ordinary_activity_survives_redaction_and_sentence_extraction() {
        for text in [
            "Checking token counts and token budgets.",
            "Reviewing non-secret files and secret storage.",
            "The key is ready and the token is missing.",
            "Testing the API key parser and credential handling.",
            "The secret is in the key management guide.",
            "Checking password reset and access token expiry.",
            "Reading token_counts.rs and key-map-v2.json for v1.2.3.",
            "Updated commit abc1234.",
            "Tracking job 00000000-0000-4000-8000-000000000002.",
        ] {
            assert_eq!(redact(text), text);
            assert_eq!(sentence(text).as_deref(), Some(text));
        }
        assert_eq!(redact("src/key/v2/token.rs"), "src/key/v2/token.rs");
    }

    #[test]
    fn masks_credentials_even_in_otherwise_ordinary_activity() {
        let value = "Demo9".repeat(3);
        for secret in [
            format!("sk-{value}"),
            format!("ghp_{value}"),
            format!("xoxb-{value}"),
            format!("AKIA{}", "ABCD".repeat(4)),
            format!("eyJ{value}.payload.signature"),
            format!(
                "-----BEGIN {}-----\n{value}\n-----END PRIVATE KEY-----",
                "PRIVATE KEY"
            ),
            format!("Authorization: Bearer {value}"),
            format!("password={}", "example"),
            format!("password is {value}"),
            format!("secret \"{value} words\""),
            format!("api_key={}", "abcdef01".repeat(5)),
            format!("--token {}", "abcdef01".repeat(5)),
            format!("{}{}", "sk-", "abcdef01".repeat(5)),
            format!("--token {}", "example"),
            format!("-secret {}", "example"),
            format!("https://demo:{value}@example.org/"),
        ] {
            let input = format!("Checking token counts with {secret}");
            let expected = "Checking token counts with [REDACTED]";
            assert_eq!(redact(&input), expected);
            assert_eq!(sentence(&input).as_deref(), Some(expected));
        }
    }

    #[test]
    fn leaves_ordinary_commands_alone() {
        let cmd = "cargo test -p codex-live-server --all-features";
        assert_eq!(redact(cmd), cmd);
        assert_eq!(redact("rg -n 'max_tokens' src/"), "rg -n 'max_tokens' src/");
    }

    #[test]
    fn truncates_to_80_chars_with_ellipsis() {
        let long = "x".repeat(200);
        let out = clean(&long);
        assert_eq!(out.chars().count(), MAX_TEXT_CHARS);
        assert!(out.ends_with('…'));
        assert_eq!(clean("short"), "short");
    }

    #[test]
    fn truncation_is_char_safe_and_flattens_newlines() {
        let out = clean(&format!("line one\n\n  line two {}", "é".repeat(100)));
        assert!(out.starts_with("line one line two é"));
        assert_eq!(out.chars().count(), MAX_TEXT_CHARS);
    }

    #[test]
    fn secret_past_the_cut_is_still_redacted_before_truncation() {
        let input = format!("{} sk-abcdefghijklmnop", "a ".repeat(36));
        let out = clean(&input);
        assert!(!out.contains("abcdefghij"), "{out}");
    }
}
