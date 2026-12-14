//! Process boundary: finds running `codex exec` processes via `/proc` and the thread ids of
//! rollouts they hold open, plus alive factory pid files. Never returns command lines.
//! Off Linux (no `/proc`) the scan reports `available = false` and callers degrade.

use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

const CLOCK_TICKS_PER_SEC: u64 = 100;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexProcess {
    pub pid: u32,
    pub cwd: Option<String>,
    pub elapsed_secs: Option<u64>,
    pub thread_ids: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ProcScan {
    pub available: bool,
    pub processes: Vec<CodexProcess>,
    /// thread id -> pid holding its rollout or writer lock open
    pub live_threads: HashMap<String, u32>,
    /// Alive pids from `RUNS_DIR/<project>/<task>/pid`, with their cwd.
    pub pid_file_cwds: Vec<(u32, String)>,
}

static THREAD_FD_RE: LazyLock<Regex> = LazyLock::new(|| {
    let uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
    Regex::new(&format!(
        r"(?:/rollout-[^/]*-({uuid})\.jsonl|/thread-writer-locks/({uuid})\.lock)$"
    ))
    .expect("valid regex")
});

pub fn proc_readable(proc_root: &Path) -> bool {
    proc_root.join("self").exists()
        || proc_root.join("1").exists()
        || fs::read_dir(proc_root).is_ok()
}

/// Running processes whose argv basename is one of `binaries`. `(available, pid+cwd)`.
/// A missing proc root is unavailable, except the default `/proc` on Windows, which uses
/// the native process list. Command lines are not returned.
pub fn tool_processes(proc_root: Option<&Path>, binaries: &[&str]) -> (bool, Vec<(u32, String)>) {
    let Some(root) = proc_root else {
        return (false, Vec::new());
    };
    if fs::read_dir(root).is_err() {
        return native_or_unavailable(root, binaries);
    }
    let mut out = Vec::new();
    let Ok(entries) = fs::read_dir(root) else {
        return (false, Vec::new());
    };
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        let dir = entry.path();
        if !owned_by_user(&dir) {
            continue;
        }
        let Ok(cmdline) = fs::read(dir.join("cmdline")) else {
            continue;
        };
        if !argv_has_binary(&cmdline, binaries) {
            continue;
        }
        if let Some(cwd) = read_link(&dir.join("cwd")) {
            out.push((pid, cwd));
        }
    }
    out.sort_by_key(|(pid, _)| *pid);
    (true, out)
}

fn argv_has_binary(cmdline: &[u8], binaries: &[&str]) -> bool {
    cmdline
        .split(|b| *b == 0)
        .filter(|arg| !arg.is_empty())
        .any(|arg| {
            let base = arg
                .rsplit(|b| *b == b'/' || *b == b'\\')
                .next()
                .unwrap_or(arg);
            let base = base
                .strip_suffix(b".exe")
                .or_else(|| base.strip_suffix(b".EXE"))
                .unwrap_or(base);
            binaries
                .iter()
                .any(|name| base.eq_ignore_ascii_case(name.as_bytes()))
        })
}

fn native_or_unavailable(proc_root: &Path, binaries: &[&str]) -> (bool, Vec<(u32, String)>) {
    #[cfg(windows)]
    if proc_root == Path::new("/proc") {
        return windows_tool_processes(binaries);
    }
    let _ = (proc_root, binaries);
    (false, Vec::new())
}

#[cfg(windows)]
fn windows_codex_scan() -> ProcScan {
    use sysinfo::{ProcessRefreshKind, RefreshKind, System};
    let system = System::new_with_specifics(
        RefreshKind::nothing().with_processes(ProcessRefreshKind::everything()),
    );
    let mut processes = Vec::new();
    for process in system.processes().values() {
        let joined = process
            .cmd()
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("\0");
        if !is_codex_exec(joined.as_bytes()) {
            continue;
        }
        processes.push(CodexProcess {
            pid: process.pid().as_u32(),
            cwd: process.cwd().map(|p| p.to_string_lossy().into_owned()),
            elapsed_secs: None,
            thread_ids: Vec::new(),
        });
    }
    processes.sort_by_key(|p| p.pid);
    ProcScan {
        available: true,
        processes,
        live_threads: HashMap::new(),
        pid_file_cwds: Vec::new(),
    }
}

#[cfg(windows)]
fn windows_tool_processes(binaries: &[&str]) -> (bool, Vec<(u32, String)>) {
    use sysinfo::{ProcessRefreshKind, RefreshKind, System};
    let system = System::new_with_specifics(
        RefreshKind::nothing().with_processes(ProcessRefreshKind::everything()),
    );
    let mut out = Vec::new();
    for process in system.processes().values() {
        let cmd = process.cmd();
        let joined = cmd
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("\0");
        if !argv_has_binary(joined.as_bytes(), binaries) {
            continue;
        }
        let Some(cwd) = process.cwd() else {
            continue;
        };
        out.push((process.pid().as_u32(), cwd.to_string_lossy().into_owned()));
    }
    out.sort_by_key(|(pid, _)| *pid);
    (true, out)
}

pub fn scan(proc_root: &Path, runs_dir: &Path) -> ProcScan {
    if fs::read_dir(proc_root).is_err() {
        #[cfg(windows)]
        if proc_root == Path::new("/proc") {
            return windows_codex_scan();
        }
        return ProcScan::default();
    }
    let Ok(entries) = fs::read_dir(proc_root) else {
        return ProcScan::default();
    };
    let uptime = read_uptime(proc_root);
    let mut matched: Vec<(CodexProcess, Option<u32>)> = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        let dir = entry.path();
        if !owned_by_user(&dir) {
            continue;
        }
        let Ok(cmdline) = fs::read(dir.join("cmdline")) else {
            continue;
        };
        if !is_codex_exec(&cmdline) {
            continue;
        }
        let (ppid, start_ticks) = read_stat(&dir.join("stat"));
        let elapsed_secs = match (uptime, start_ticks) {
            (Some(up), Some(start)) => Some(up.saturating_sub(start / CLOCK_TICKS_PER_SEC)),
            _ => None,
        };
        matched.push((
            CodexProcess {
                pid,
                cwd: read_link(&dir.join("cwd")),
                elapsed_secs,
                thread_ids: open_thread_ids(&dir.join("fd")),
            },
            ppid,
        ));
    }

    // A launcher wrapper and its native child both match; keep the wrapper only if it
    // holds rollouts itself or has no matched child.
    let pids: HashSet<u32> = matched.iter().map(|(p, _)| p.pid).collect();
    let parents_with_matched_child: HashSet<u32> = matched
        .iter()
        .filter_map(|(_, ppid)| ppid.filter(|pp| pids.contains(pp)))
        .collect();
    let mut processes: Vec<CodexProcess> = matched
        .into_iter()
        .map(|(p, _)| p)
        .filter(|p| !p.thread_ids.is_empty() || !parents_with_matched_child.contains(&p.pid))
        .collect();
    processes.sort_by_key(|p| p.pid);

    let mut live_threads = HashMap::new();
    for p in &processes {
        for id in &p.thread_ids {
            live_threads.entry(id.clone()).or_insert(p.pid);
        }
    }

    ProcScan {
        available: true,
        processes,
        live_threads,
        pid_file_cwds: alive_pid_files(proc_root, runs_dir),
    }
}

/// argv contains a codex binary immediately followed by `exec`.
/// `codex-code-mode-host` and other helpers are excluded.
pub fn is_codex_exec(cmdline: &[u8]) -> bool {
    let argv: Vec<&[u8]> = cmdline.split(|b| *b == 0).collect();
    argv.windows(2).any(|w| {
        let base = w[0].rsplit(|b| *b == b'/').next().unwrap_or_default();
        let is_codex = base == b"codex"
            || base == b"codex.js"
            || base.starts_with(b"codex-x86_64")
            || base.starts_with(b"codex-aarch64");
        is_codex && w[1] == b"exec"
    })
}

pub fn open_thread_ids(fd_dir: &Path) -> Vec<String> {
    let mut ids: Vec<String> = fs::read_dir(fd_dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| read_link(&e.path()))
        .filter_map(|target| {
            let caps = THREAD_FD_RE.captures(&target)?;
            caps.get(1)
                .or_else(|| caps.get(2))
                .map(|m| m.as_str().to_string())
        })
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Only files named exactly `pid` two levels below `runs_dir` are read (at most 32 bytes).
fn alive_pid_files(proc_root: &Path, runs_dir: &Path) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    for project in fs::read_dir(runs_dir).into_iter().flatten().flatten() {
        for task in fs::read_dir(project.path()).into_iter().flatten().flatten() {
            let pid_path = task.path().join("pid");
            let Some(pid) = read_small(&pid_path).and_then(|s| s.trim().parse::<u32>().ok()) else {
                continue;
            };
            let proc_dir = proc_root.join(pid.to_string());
            if let Some(cwd) = owned_by_user(&proc_dir)
                .then(|| read_link(&proc_dir.join("cwd")))
                .flatten()
            {
                out.push((pid, cwd));
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

#[cfg(target_os = "linux")]
fn owned_by_user(dir: &Path) -> bool {
    let Ok(status) = fs::read(dir.join("status")) else {
        return false;
    };
    // The process name can contain non-UTF8 bytes. Only parse the real UID.
    let uid = status
        .split(|&b| b == b'\n')
        .find_map(|line| line.strip_prefix(b"Uid:"))
        .and_then(|line| std::str::from_utf8(line).ok())
        .and_then(|line| line.split_whitespace().next())
        .and_then(|id| id.parse::<u32>().ok());
    // SAFETY: getuid has no preconditions.
    uid == Some(unsafe { libc::getuid() })
}

#[cfg(not(target_os = "linux"))]
fn owned_by_user(dir: &Path) -> bool {
    dir.is_dir()
}

fn read_small(path: &Path) -> Option<String> {
    use std::io::Read;
    let mut buf = [0u8; 32];
    let n = fs::File::open(path).ok()?.read(&mut buf).ok()?;
    std::str::from_utf8(&buf[..n]).ok().map(str::to_string)
}

fn read_link(path: &Path) -> Option<String> {
    fs::read_link(path)
        .ok()
        .map(|p| p.to_string_lossy().into_owned())
}

fn read_uptime(proc_root: &Path) -> Option<u64> {
    let s = fs::read_to_string(proc_root.join("uptime")).ok()?;
    s.split_whitespace()
        .next()?
        .parse::<f64>()
        .ok()
        .map(|f| f as u64)
}

/// Returns (ppid, starttime in clock ticks) from `/proc/<pid>/stat`.
fn read_stat(path: &Path) -> (Option<u32>, Option<u64>) {
    let Ok(s) = fs::read_to_string(path) else {
        return (None, None);
    };
    // comm (field 2) may contain spaces; fields after the closing paren start at field 3.
    let Some(rest) = s.rfind(')').map(|i| &s[i + 1..]) else {
        return (None, None);
    };
    let fields: Vec<&str> = rest.split_whitespace().collect();
    (
        fields.get(1).and_then(|f| f.parse().ok()),
        fields.get(19).and_then(|f| f.parse().ok()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    #[test]
    fn matches_codex_exec_only() {
        let argv = |parts: &[&str]| parts.join("\0").into_bytes();
        assert!(is_codex_exec(&argv(&[
            "/home/box/.local/lib/node_modules/@openai/codex/bin/codex",
            "exec",
            "--cd",
            "/w",
            "-"
        ])));
        assert!(is_codex_exec(&argv(&[
            "node",
            "/x/@openai/codex/bin/codex.js",
            "exec",
            "-"
        ])));
        assert!(is_codex_exec(&argv(&[
            "/x/vendor/codex-x86_64-unknown-linux-musl",
            "exec"
        ])));
        assert!(!is_codex_exec(&argv(&["/x/codex", "login"])));
        assert!(!is_codex_exec(&argv(&[
            "/x/codex-code-mode-host",
            "--listen",
            "grpc+stdio://"
        ])));
        assert!(!is_codex_exec(&argv(&["vim", "exec"])));
    }

    #[cfg(unix)]
    #[test]
    fn scans_fake_proc_tree() {
        let root = tempfile::tempdir().unwrap();
        let proc_root = root.path().join("proc");
        let p = proc_root.join("4242");
        fs::create_dir_all(p.join("fd")).unwrap();
        fs::write(p.join("cmdline"), b"/usr/bin/codex\0exec\0--json\0-\0").unwrap();
        fs::write(
            p.join("stat"),
            "4242 (codex exec) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1000 0 0",
        )
        .unwrap();
        fs::write(proc_root.join("uptime"), "100.00 50.00").unwrap();
        symlink("/workspace/api-server/wt", p.join("cwd")).unwrap();
        let parent = "01a24301-848a-75a1-9547-28be382988ea";
        let child = "01a24305-1863-7031-80cd-046b3a98fa0f";
        symlink(
            format!(
                "/home/box/.codex/sessions/2026/12/04/rollout-2026-12-04T15-41-43-{parent}.jsonl"
            ),
            p.join("fd/3"),
        )
        .unwrap();
        symlink(
            format!("/home/box/.codex/thread-writer-locks/{child}.lock"),
            p.join("fd/4"),
        )
        .unwrap();
        symlink("/dev/null", p.join("fd/0")).unwrap();

        let other = proc_root.join("77");
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("cmdline"), b"bash\0").unwrap();
        symlink("/workspace/web-app", other.join("cwd")).unwrap();

        let runs = root.path().join("runs");
        fs::create_dir_all(runs.join("proj/task1")).unwrap();
        fs::create_dir_all(runs.join("proj/task2")).unwrap();
        fs::write(runs.join("proj/task1/pid"), "77\n").unwrap();
        fs::write(runs.join("proj/task2/pid"), "99999\n").unwrap();

        #[cfg(target_os = "linux")]
        {
            let uid = unsafe { libc::getuid() };
            for dir in [&p, &other] {
                fs::write(
                    dir.join("status"),
                    format!("Uid:\t{uid}\t{uid}\t{uid}\t{uid}\n"),
                )
                .unwrap();
            }
            let foreign = proc_root.join("88");
            fs::create_dir(&foreign).unwrap();
            fs::write(foreign.join("cmdline"), b"codex\0exec\0").unwrap();
            symlink("/workspace/private", foreign.join("cwd")).unwrap();
            fs::create_dir(runs.join("proj/task3")).unwrap();
            fs::write(runs.join("proj/task3/pid"), "88").unwrap();
            for status in ["missing".to_string(), format!("Uid:\t{}\t{uid}", uid ^ 1)] {
                fs::write(foreign.join("status"), status).unwrap();
                assert_eq!(tool_processes(Some(&proc_root), &["codex"]).1.len(), 1);
            }
        }
        let scan = scan(&proc_root, &runs);
        assert!(scan.available);
        assert_eq!(scan.processes.len(), 1);
        let proc = &scan.processes[0];
        assert_eq!(proc.pid, 4242);
        assert_eq!(proc.cwd.as_deref(), Some("/workspace/api-server/wt"));
        assert_eq!(proc.elapsed_secs, Some(90));
        assert_eq!(scan.live_threads.get(parent), Some(&4242));
        assert_eq!(scan.live_threads.get(child), Some(&4242));
        assert_eq!(
            scan.pid_file_cwds,
            vec![(77, "/workspace/web-app".to_string())]
        );
    }

    #[test]
    fn missing_proc_degrades() {
        let scan = scan(Path::new("/definitely/not/proc"), Path::new("/nope"));
        assert!(!scan.available);
        assert!(scan.processes.is_empty());
    }
}
