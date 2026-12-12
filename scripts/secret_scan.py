#!/usr/bin/env python3
"""Fail if committed fixtures / samples / schema contain secrets, PII or prompt text.

Usage: python3 scripts/secret_scan.py [paths...]   (defaults to fixtures/ samples/ schema/docs)
Exit code 1 on any finding.
"""

import json
import re
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_TARGETS = [
    "fixtures",
    "samples",
    "crates/codex-live-types/schema.json",
    "README.md",
]

SECRET_PATTERNS = {
    "openai key (sk-)": re.compile(rb"\bsk-[A-Za-z0-9_\-]{6,}"),
    "github token": re.compile(rb"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{6,}|\bgithub_pat_[A-Za-z0-9_]{6,}"),
    "bearer token": re.compile(rb"(?i)\bBearer\s+[A-Za-z0-9._~+/=\-]{6,}"),
    "slack token": re.compile(rb"\bxox[abprs]-[A-Za-z0-9\-]{6,}"),
    "aws access key": re.compile(rb"\bAKIA[0-9A-Z]{16}\b"),
    "private key": re.compile(rb"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    "email address": re.compile(rb"[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}"),
    "key/token assignment": re.compile(
        rb"(?i)\b[A-Za-z0-9_]*(?:API_KEY|SECRET|PASSWORD|_TOKEN)\"?\s*[=:]\s*\"?[A-Za-z0-9_\-]{8,}"
    ),
}

# Keys that appear in ~/.codex/auth.json and nowhere legitimate in our outputs.
AUTH_MARKERS = [
    b'"refresh_token"',
    b'"id_token"',
    b'"access_token"',
    b'"OPENAI_API_KEY"',
    b'"last_refresh"',
    b'"account_id"',
]

# Rollout content that may carry prompts / model I/O; fixtures must not contain any.
PROMPT_MARKERS = [
    b'"response_item"',
    b'"user_message"',
    b'"agent_message"',
    b'"agent_reasoning"',
    b'"role"',
    b'"base_instructions"',
    b'"user_instructions"',
    b'"developer_instructions"',
    b'"instructions"',
    b'"first_user_message"',
    b'"title"',
    b'"preview"',
]

ALLOWED_ROLLOUT_TYPES = {"session_meta", "turn_context", "event_msg"}
SAFE_SESSION_META_KEYS = {
    "id", "session_id", "timestamp", "cwd", "originator", "cli_version", "source",
    "thread_source", "model_provider", "context_window", "history_mode",
}
SAFE_TURN_CONTEXT_KEYS = {"cwd", "model", "effort", "approval_policy"}
PROMPT_COLUMNS_EMPTY = ["title", "first_user_message", "preview"]
PII_COLUMNS_NULL = ["name", "creator_user_id", "creator_account_id"]
FORBIDDEN_OUTPUT_KEYS = set(PROMPT_COLUMNS_EMPTY + PII_COLUMNS_NULL)

findings: list[str] = []


def report(path: Path, msg: str) -> None:
    findings.append(f"{path.relative_to(ROOT)}: {msg}")


def scan_bytes(path: Path, data: bytes) -> None:
    for label, pattern in SECRET_PATTERNS.items():
        m = pattern.search(data)
        if m:
            report(path, f"{label}: {m.group(0)[:12]!r}...")
    for marker in AUTH_MARKERS:
        if marker in data:
            report(path, f"auth.json marker {marker.decode()}")


def scan_rollout(path: Path, data: bytes) -> None:
    for marker in PROMPT_MARKERS:
        if marker in data:
            report(path, f"prompt-bearing marker {marker.decode()}")
    for n, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            report(path, f"line {n}: not JSON")
            continue
        kind = obj.get("type")
        payload = obj.get("payload") or {}
        if kind not in ALLOWED_ROLLOUT_TYPES:
            report(path, f"line {n}: disallowed rollout type {kind!r}")
        elif kind == "event_msg" and payload.get("type") != "token_count":
            report(path, f"line {n}: disallowed event_msg {payload.get('type')!r}")
        elif kind == "session_meta" and set(payload) - SAFE_SESSION_META_KEYS:
            report(path, f"line {n}: unsafe session_meta keys {sorted(set(payload) - SAFE_SESSION_META_KEYS)}")
        elif kind == "turn_context" and set(payload) - SAFE_TURN_CONTEXT_KEYS:
            report(path, f"line {n}: unsafe turn_context keys {sorted(set(payload) - SAFE_TURN_CONTEXT_KEYS)}")


def scan_sqlite(path: Path) -> None:
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        if con.execute("PRAGMA freelist_count").fetchone()[0]:
            report(path, "sqlite has free pages (deleted rows may linger); VACUUM it")
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        extra = tables - {"threads", "thread_spawn_edges"}
        if extra:
            report(path, f"unexpected tables {sorted(extra)}")
        cols = {r[1] for r in con.execute("PRAGMA table_info(threads)")}
        for col in PROMPT_COLUMNS_EMPTY:
            if col in cols:
                n = con.execute(f"SELECT COUNT(*) FROM threads WHERE COALESCE({col}, '') != ''").fetchone()[0]
                if n:
                    report(path, f"{n} rows with non-empty {col}")
        for col in PII_COLUMNS_NULL:
            if col in cols:
                n = con.execute(f"SELECT COUNT(*) FROM threads WHERE {col} IS NOT NULL").fetchone()[0]
                if n:
                    report(path, f"{n} rows with non-null {col}")
    finally:
        con.close()


def walk_keys(obj, path: Path, where: str = "$") -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in FORBIDDEN_OUTPUT_KEYS:
                report(path, f"forbidden key {k!r} at {where}")
            walk_keys(v, path, f"{where}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            walk_keys(v, path, f"{where}[{i}]")


def provider_transcript(path: Path) -> bool:
    return bool({"claude", "gemini", "grok"} & set(path.parts))


def scan_provider_transcript(path: Path, data: bytes) -> None:
    """Provider fixtures are not Codex rollouts. Still reject prompt text and prices."""
    for marker in PROMPT_MARKERS:
        if marker in data:
            report(path, f"prompt-bearing marker {marker.decode()}")
    for marker in (b"costUsd", b"cost_usd", b'"price"'):
        if marker in data:
            report(path, f"price field {marker.decode()}")


def scan_file(path: Path) -> None:
    data = path.read_bytes()
    scan_bytes(path, data)
    if path.suffix == ".jsonl" and provider_transcript(path):
        scan_provider_transcript(path, data)
    elif path.suffix == ".jsonl":
        scan_rollout(path, data)
    elif path.suffix in {".sqlite", ".db"}:
        scan_sqlite(path)
    elif path.suffix == ".json" and "samples" in path.parts:
        walk_keys(json.loads(data), path)


def selftest() -> int:
    """Plant known-bad files in a temp dir under the repo and require each to be flagged."""
    import tempfile

    fake_key = "sk-" + "A1b2C3d4E5f6G7h8"
    cases = {
        "key.jsonl": '{"timestamp":"t","type":"event_msg","payload":{"type":"token_count","k":"' + fake_key + '"}}\n',
        "prompt.jsonl": '{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"user"}}\n',
        "auth.json": '{"tokens":{"refresh_token":"x"}}',
        "gh.json": '{"t":"ghp_' + "Z" * 20 + '"}',
        "bearer.json": '{"h":"Authorization: Bearer ' + "q" * 20 + '"}',
        "mail.json": '{"e":"someone' + "@" + 'example.org"}',
    }
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        failed = []
        for name, body in cases.items():
            p = Path(d) / name
            p.write_text(body)
            findings.clear()
            scan_file(p)
            if not findings:
                failed.append(name)
    findings.clear()
    if failed:
        print(f"secret scan selftest FAILED: not flagged: {failed}")
        return 1
    print(f"secret scan selftest OK ({len(cases)} planted cases flagged)")
    return 0


def main(argv: list[str]) -> int:
    if argv == ["--selftest"]:
        return selftest()
    targets = [ROOT / t for t in (argv or DEFAULT_TARGETS)]
    files = []
    for t in targets:
        if t.is_dir():
            files.extend(p for p in sorted(t.rglob("*")) if p.is_file())
        elif t.is_file():
            files.append(t)
        else:
            findings.append(f"{t}: missing scan target")
    for f in files:
        scan_file(f)
    if findings:
        print("secret scan FAILED:")
        for line in findings:
            print(f"  - {line}")
        return 1
    print(f"secret scan OK ({len(files)} files)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
