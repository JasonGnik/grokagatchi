use codex_live_server::db;
use rusqlite::Connection;

#[test]
fn closed_wal_store_stays_sidecar_free() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.sqlite");
    std::fs::copy(
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/state_fixture.sqlite"
        ),
        &path,
    )
    .unwrap();
    Connection::open(&path)
        .unwrap()
        .execute_batch("PRAGMA journal_mode=WAL")
        .unwrap();
    assert!(db::is_readable(&path));
    db::read_snapshot(&path).unwrap();
    assert_eq!(dir.path().read_dir().unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn dashboard_file_requires_private_permissions() {
    use clap::Parser;
    use codex_live_server::config::Config;
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("dashboard");
    std::fs::write(&path, "1").unwrap();
    let mut cfg = Config::try_parse_from(["test"]).unwrap();
    cfg.grok_dashboard_api_key = None;
    cfg.grok_dashboard_api_key_file = Some(path.clone());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
    assert!(cfg.grok_key().is_none());
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(cfg.grok_key().is_some());
    std::fs::write(&path, vec![b'1'; 4097]).unwrap();
    assert!(cfg.grok_key().is_none());
}

#[cfg(unix)]
#[test]
fn rollout_symlinks_are_skipped() {
    let dir = tempfile::tempdir().unwrap();
    let link = dir.path().join("rollout-link.jsonl");
    let empty = dir.path().join("empty");
    std::fs::write(&empty, []).unwrap();
    std::os::unix::fs::symlink(empty, &link).unwrap();
    assert!(codex_live_server::rollout::read_rollout(&link).is_err());
}

#[test]
fn direct_bind_is_loopback_only() {
    use clap::Parser;
    use codex_live_server::config::Config;
    let parse = |address| Config::try_parse_from(["test", "--bind", address]);
    assert!(parse("127.0.0.1:0").is_ok());
    assert!(parse("[::1]:0").is_ok());
    assert!(parse("0.0.0.0:0").is_err());
    assert!(parse("[::]:0").is_err());
}

#[cfg(unix)]
#[test]
fn database_allows_system_directory_alias_but_rejects_file_link() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let alias = dir.path().join("alias");
    let real = dir.path().join("real");
    std::fs::create_dir(&real).unwrap();
    symlink(&real, &alias).unwrap();
    std::fs::copy(
        concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fixtures/state_fixture.sqlite"
        ),
        real.join("state.db"),
    )
    .unwrap();
    assert!(db::is_readable(&alias.join("state.db")));
    symlink(real.join("state.db"), real.join("other.db")).unwrap();
    assert!(!db::is_readable(&alias.join("other.db")));
}
