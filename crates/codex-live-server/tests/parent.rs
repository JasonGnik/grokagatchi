use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn server_lives_until_parent_pipe_closes() {
    let home = tempfile::tempdir().unwrap();
    for enabled in [false, true] {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codex-live-server"));
        #[cfg(unix)]
        command.env_clear();
        command
            .args(["--bind", "127.0.0.1:0"])
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("PROC_ROOT", home.path())
            .env("BOTS_PATH", home.path().join("bots.json"))
            .env("CODEX_CLOUD", "off")
            .env_remove("EXIT_ON_STDIN_EOF")
            .env_remove("GROK_DASHBOARD_API_KEY_FILE")
            .env_remove("GROK_DASHBOARD_API_KEY")
            .stdin(Stdio::piped());
        if enabled {
            command.env("EXIT_ON_STDIN_EOF", "1");
        }

        // On Unix, block a real summary write instead of requiring a TCP listener.
        // The watcher must work even when the main thread cannot make progress.
        #[cfg(unix)]
        let _reader = block_output(&mut command);

        let mut child = command.spawn().unwrap();
        std::thread::sleep(Duration::from_millis(350));
        assert!(child.try_wait().unwrap().is_none());
        drop(child.stdin.take());
        if !enabled {
            std::thread::sleep(Duration::from_millis(350));
            assert!(child.try_wait().unwrap().is_none(), "EOF must be opt-in");
            child.kill().unwrap();
            child.wait().unwrap();
            continue;
        }
        let until = Instant::now() + Duration::from_secs(4);
        while Instant::now() < until {
            if let Some(status) = child.try_wait().unwrap() {
                assert!(status.success());
                return;
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        let _ = child.kill();
        let _ = child.wait();
        panic!("server survived EOF");
    }
}

#[cfg(unix)]
fn block_output(command: &mut Command) -> std::os::fd::OwnedFd {
    use rustix::fs::{fcntl_setfl, OFlags};
    use std::io::{ErrorKind, Write};
    let (reader, writer) = rustix::pipe::pipe().unwrap();
    let mut writer = std::fs::File::from(writer);
    fcntl_setfl(&writer, OFlags::NONBLOCK).unwrap();
    loop {
        match writer.write(&[0; 4096]) {
            Ok(0) => panic!("closed output"),
            Ok(_) => continue,
            Err(err) if err.kind() == ErrorKind::WouldBlock => break,
            Err(err) => panic!("{err}"),
        }
    }
    fcntl_setfl(&writer, OFlags::empty()).unwrap();
    command.arg("--once").stdout(writer);
    reader
}
