//! A mode change invalidates pending probes before they can spawn or publish.
use crate::config::{Config, Mode, LEGACY_LOCAL};
use std::{
    net::{SocketAddr, TcpListener},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{sleep, Instant},
};

pub type Targets = Result<Vec<String>, &'static str>;

struct Owned(Child);
impl Drop for Owned {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

enum LocalServer {
    Idle,
    Starting,
    Waiting(Owned),
    Reused,
    Ready(Owned),
    Failed,
    Closed,
}

struct State {
    generation: u64,
    local: LocalServer,
    targets: watch::Sender<Targets>,
}

#[derive(Clone)]
pub struct Controller(Arc<Mutex<State>>);

impl Controller {
    pub fn new(targets: watch::Sender<Targets>) -> Self {
        Self(Arc::new(Mutex::new(State {
            generation: 0,
            local: LocalServer::Idle,
            targets,
        })))
    }

    pub fn select(&self, config: &Config) {
        let mut state = self.0.lock().unwrap();
        if matches!(state.local, LocalServer::Closed) {
            return;
        }
        if config.mode == Mode::Local {
            if matches!(state.local, LocalServer::Idle | LocalServer::Failed) {
                self.start(&mut state);
            }
        } else {
            state.generation += 1;
            state.local = LocalServer::Idle;
            let _ = state
                .targets
                .send_replace(Ok(config.active_servers().to_vec()));
        }
    }

    pub fn shutdown(&self) {
        let mut state = self.0.lock().unwrap();
        state.generation += 1;
        state.local = LocalServer::Closed;
    }

    pub fn retry(&self) {
        let mut state = self.0.lock().unwrap();
        if matches!(state.local, LocalServer::Failed) {
            self.start(&mut state);
        }
    }

    fn start(&self, state: &mut State) {
        state.generation += 1;
        state.local = LocalServer::Starting;
        let _ = state.targets.send_replace(Ok(vec![]));
        let generation = state.generation;
        let controller = self.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(reason) = controller.run(generation).await {
                let mut state = controller.0.lock().unwrap();
                if state.generation == generation {
                    state.local = LocalServer::Failed;
                    let _ = state.targets.send_replace(Err(reason));
                }
            }
        });
    }

    async fn run(&self, generation: u64) -> Result<(), &'static str> {
        let client = crate::urls::feed_client()
            .no_proxy()
            .timeout(Duration::from_millis(900))
            .build()
            .map_err(|_| "Health check unavailable")?;
        let reuse = probe(&client, LEGACY_LOCAL).await;
        let url = {
            let mut state = self.0.lock().unwrap();
            if state.generation != generation {
                return Ok(());
            }
            if reuse {
                state.local = LocalServer::Reused;
                let _ = state.targets.send_replace(Ok(vec![LEGACY_LOCAL.into()]));
                return Ok(());
            }
            let addr = TcpListener::bind(("127.0.0.1", 0))
                .and_then(|l| l.local_addr())
                .map_err(|_| "No free local port")?;
            state.local = LocalServer::Waiting(spawn(addr)?);
            format!("http://{addr}")
        };
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let healthy = probe(&client, &url).await;
            {
                let mut state = self.0.lock().unwrap();
                if state.generation != generation {
                    return Ok(());
                }
                let LocalServer::Waiting(child) = &mut state.local else {
                    return Ok(());
                };
                child.check()?;
                if healthy {
                    if let LocalServer::Waiting(child) =
                        std::mem::replace(&mut state.local, LocalServer::Idle)
                    {
                        state.local = LocalServer::Ready(child);
                        let _ = state.targets.send_replace(Ok(vec![url]));
                    }
                    break;
                }
            }
            if Instant::now() >= deadline {
                return Err("Local server timed out");
            }
            sleep(Duration::from_millis(250)).await;
        }
        loop {
            sleep(Duration::from_secs(1)).await;
            let mut state = self.0.lock().unwrap();
            if state.generation != generation {
                return Ok(());
            }
            let LocalServer::Ready(child) = &mut state.local else {
                return Ok(());
            };
            child.check()?;
        }
    }
}

impl Owned {
    fn check(&mut self) -> Result<(), &'static str> {
        match self.0.try_wait() {
            Ok(None) => Ok(()),
            _ => Err("Local server stopped"),
        }
    }
}

fn spawn(addr: SocketAddr) -> Result<Owned, &'static str> {
    let mut path = std::env::current_exe().map_err(|_| "Server path unavailable")?;
    path.set_file_name(format!("codex-live-server{}", std::env::consts::EXE_SUFFIX));
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd.arg("--bind")
        .arg(addr.to_string())
        .env("EXIT_ON_STDIN_EOF", "1")
        .env("CODEX_CLOUD", "off")
        .env_remove("GROK_DASHBOARD_API_KEY")
        .env_remove("GROK_DASHBOARD_API_KEY_FILE")
        .env_remove("GITHUB_TOKEN")
        .env_remove("GH_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(Owned)
        .map_err(|_| "Cannot start local server")
}

async fn probe(client: &reqwest::Client, url: &str) -> bool {
    let Ok(mut res) = client.get(format!("{url}/health")).send().await else {
        return false;
    };
    if res.status() != reqwest::StatusCode::OK {
        return false;
    }
    let mut body = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(chunk)) if body.len() + chunk.len() <= 65536 => body.extend_from_slice(&chunk),
            Ok(None) => return valid_health(&body),
            _ => return false,
        }
    }
}

fn valid_health(body: &[u8]) -> bool {
    serde_json::from_slice::<codex_live_types::Health>(body)
        .is_ok_and(|h| h.ok && !h.version.trim().is_empty())
}

#[test]
fn requires_healthy_feed_shape() {
    assert!(!valid_health(br#"{"ok":true}"#));
    assert!(valid_health(br#"{"ok":true,"version":"1","now_ms":0,"sessions_dir":false,"db_readable":false,"process_scan":false}"#));
}

#[test]
fn remote_and_demo_never_start_children_and_shutdown_is_final() {
    let (tx, rx) = watch::channel(Ok(vec![]));
    let controller = Controller::new(tx);
    let mut config = Config {
        servers: vec![LEGACY_LOCAL.into()],
        ..Config::default()
    };
    controller.select(&config);
    assert_eq!(*rx.borrow(), Ok(config.servers.clone()));
    config.mode = Mode::Demo;
    controller.select(&config);
    assert_eq!(*rx.borrow(), Ok(vec![]));
    controller.shutdown();
    config.mode = Mode::Local;
    controller.select(&config);
    assert!(matches!(
        controller.0.lock().unwrap().local,
        LocalServer::Closed
    ));
}

#[cfg(unix)]
#[test]
fn mode_switch_and_shutdown_stop_owned_children_even_during_startup() {
    use std::io::Read;
    for starting in [true, false] {
        let mut child = Command::new("cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        // Keep the input open: only explicit shutdown should end the process.
        let input = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap();
        let (tx, _) = watch::channel(Ok(vec![]));
        let controller = Controller::new(tx);
        if starting {
            controller.0.lock().unwrap().local = LocalServer::Waiting(Owned(child));
            controller.select(&Config::default());
        } else {
            controller.0.lock().unwrap().local = LocalServer::Ready(Owned(child));
            controller.shutdown();
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = tx.send(output.read(&mut [0]));
        });
        assert_eq!(rx.recv_timeout(Duration::from_secs(2)).unwrap().unwrap(), 0);
        drop(input);
    }
}
