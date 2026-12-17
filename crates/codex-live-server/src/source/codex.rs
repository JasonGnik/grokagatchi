//! Codex CLI source: `state_5.sqlite` threads + rollout tails + `/proc` liveness.

use super::{absent, SessionSource, SnapshotRequest, SourceHealth, SourceSnapshot};
use crate::db::{self, DbSnapshot, ThreadRow};
use crate::naming::BotMap;
use crate::procfs::{self, ProcScan};
use crate::redact::clean;
use crate::rollout::{self, RolloutSummary};
use crate::state::{current_activity, turn_state, LastEvent, StateInput, TurnState};
use crate::time::iso_from_ms;
use codex_live_types::{
    Agent, GoalSource, Liveness, ProcessInfo, Provider, SessionOrigin, SourceStatus, TokenSource,
    Tokens,
};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct CodexSource {
    pub db_path: PathBuf,
    pub sessions_dir: PathBuf,
    pub workspace: PathBuf,
    pub runs_dir: PathBuf,
    /// `None` disables the process scan (treated like a non-Linux host).
    pub proc_root: Option<PathBuf>,
    pub bots: BotMap,
    pub cache: db::CodexCache,
    pub rollouts: rollout::RolloutCache,
}

impl CodexSource {
    /// Maps a DB path to a rollout beneath the configured sessions directory.
    pub fn resolve_rollout(&self, rollout_path: &str) -> Option<PathBuf> {
        let original = Path::new(rollout_path);
        if !rollout::is_rollout_file(original) {
            return None;
        }
        let mut candidates = Vec::new();
        if let Ok(relative) = original.strip_prefix(&self.sessions_dir) {
            candidates.push(self.sessions_dir.join(relative));
        }
        if let Some((_, relative)) = rollout_path.rsplit_once("/sessions/") {
            let relative = Path::new(relative);
            if relative
                .components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
            {
                candidates.push(self.sessions_dir.join(relative));
            }
        }
        candidates.push(self.sessions_dir.join(original.file_name()?));
        let root = self.sessions_dir.canonicalize().ok()?;
        candidates.into_iter().find_map(|candidate| {
            let path = candidate.canonicalize().ok()?;
            (path.starts_with(&root) && path.is_file()).then_some(path)
        })
    }

    fn scan_processes(&self) -> ProcScan {
        self.proc_root
            .as_deref()
            .map(|root| procfs::scan(root, &self.runs_dir))
            .unwrap_or_default()
    }
}

impl SessionSource for CodexSource {
    fn provider(&self) -> Provider {
        Provider::Codex
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        if !self.installed() {
            return absent(Provider::Codex);
        }
        let procs = self.scan_processes();
        match self.cache.read(&self.db_path) {
            Ok(db) => assemble(
                &db,
                &procs,
                req,
                &self.workspace,
                &self.bots,
                &|row: &ThreadRow| {
                    self.resolve_rollout(&row.rollout_path)
                        .and_then(|p| rollout::read_cached(&p, Some(&self.rollouts)).ok())
                },
            ),
            Err(_) if !self.db_path.exists() => SourceSnapshot {
                present: true,
                agents: Vec::new(),
                threads_total: 0,
                rate_limits: None,
                processes: process_infos(&procs),
                status: SourceStatus {
                    provider: Provider::Codex,
                    source: codex_live_types::SessionOrigin::Cli,
                    ok: true,
                    process_scan: procs.available,
                    error: None,
                },
            },
            Err(e) => SourceSnapshot {
                present: true,
                agents: Vec::new(),
                threads_total: 0,
                rate_limits: None,
                processes: process_infos(&procs),
                status: SourceStatus {
                    provider: Provider::Codex,
                    source: codex_live_types::SessionOrigin::Cli,
                    ok: false,
                    process_scan: procs.available,
                    error: Some(clean(&e.to_string())),
                },
            },
        }
    }

    fn health(&self) -> SourceHealth {
        let present = self.db_path.try_exists().unwrap_or(true);
        let store_readable = present && db::is_readable(&self.db_path);
        let sessions_dir = self.sessions_dir.is_dir();
        let warning = if !present {
            Some(format!(
                "No Codex index at {}. Start a Codex session or check CODEX_HOME.",
                self.db_path.display()
            ))
        } else if !store_readable {
            Some(format!(
                "Cannot read Codex index at {}.",
                self.db_path.display()
            ))
        } else if !sessions_dir {
            Some(format!(
                "No Codex sessions directory at {}. Check CODEX_HOME.",
                self.sessions_dir.display()
            ))
        } else {
            None
        };
        SourceHealth {
            present,
            store_readable,
            sessions_dir,
            process_scan: Some(
                self.proc_root
                    .as_deref()
                    .is_some_and(crate::procfs::proc_readable),
            ),
            warning,
        }
    }
}

impl CodexSource {
    fn installed(&self) -> bool {
        self.db_path.is_file()
            || self.sessions_dir.is_dir()
            || self.db_path.parent().is_some_and(|p| p.is_dir())
            || self.sessions_dir.parent().is_some_and(|p| p.is_dir())
    }
}

fn process_infos(procs: &ProcScan) -> Vec<ProcessInfo> {
    procs
        .processes
        .iter()
        .map(|p| ProcessInfo {
            provider: Provider::Codex,
            pid: p.pid,
            cwd: p.cwd.clone(),
            elapsed_secs: p.elapsed_secs,
        })
        .collect()
}

struct Candidate<'a> {
    row: &'a ThreadRow,
    parent_id: Option<String>,
    rollout: Option<RolloutSummary>,
    last_activity_ms: i64,
    live: bool,
    pid: Option<u32>,
}

/// Core assembly over typed inputs. `read_rollout` is the only I/O and is injected.
pub fn assemble(
    db: &DbSnapshot,
    procs: &ProcScan,
    req: &SnapshotRequest,
    workspace: &Path,
    bots: &BotMap,
    read_rollout: &dyn Fn(&ThreadRow) -> Option<RolloutSummary>,
) -> SourceSnapshot {
    let now = req.now_ms;
    let mut parent_of: HashMap<&str, String> = db
        .edges
        .iter()
        .map(|(p, c)| (c.as_str(), p.clone()))
        .collect();
    for row in &db.threads {
        if let Some(p) = row.spawn.as_ref().and_then(|s| s.parent_thread_id.clone()) {
            parent_of.entry(row.id.as_str()).or_insert(p);
        }
    }
    let by_id: HashMap<&str, &ThreadRow> = db.threads.iter().map(|r| (r.id.as_str(), r)).collect();

    let cutoff = now - req.window_ms;
    let mut included: HashSet<&str> = db
        .threads
        .iter()
        .filter(|r| {
            procs.live_threads.contains_key(&r.id) || (!r.archived && r.updated_ms >= cutoff)
        })
        .map(|r| r.id.as_str())
        .collect();
    let mut frontier: Vec<&str> = included.iter().copied().collect();
    while let Some(id) = frontier.pop() {
        if let Some(parent) = parent_of.get(id).and_then(|p| by_id.get(p.as_str())) {
            if included.insert(parent.id.as_str()) {
                frontier.push(parent.id.as_str());
            }
        }
    }

    let mut cands: Vec<Candidate> = db
        .threads
        .iter()
        .filter(|r| included.contains(r.id.as_str()))
        .map(|row| {
            let rollout = read_rollout(row);
            let mtime_ms = rollout
                .as_ref()
                .and_then(|r| r.mtime_ms)
                .filter(|m| *m <= now);
            let last_event_ms = rollout.as_ref().and_then(|r| r.last_event_ms);
            let last_activity_ms = [Some(row.updated_ms), last_event_ms, mtime_ms]
                .into_iter()
                .flatten()
                .max()
                .unwrap_or(row.created_ms);
            let fd_pid = procs.live_threads.get(&row.id).copied();
            let quiet_ms = now - last_activity_ms;
            let child = parent_of.contains_key(row.id.as_str());
            let turn = rollout.as_ref().map_or(TurnState::Unknown, |r| r.turn);
            let live = if child {
                child_live(turn, fd_pid.is_some(), false, quiet_ms)
            } else {
                fd_pid.is_some() || (!procs.available && quiet_ms <= req.subagent_live_ms)
            };
            Candidate {
                row,
                parent_id: parent_of.get(row.id.as_str()).cloned(),
                rollout,
                last_activity_ms,
                live,
                pid: fd_pid.filter(|_| live),
            }
        })
        .collect();

    // A missing parent must never turn a spawned thread into a standalone session.
    cands.retain(|c| match &c.parent_id {
        Some(parent) => parent != &c.row.id && included.contains(parent.as_str()),
        None => !c.row.is_subagent,
    });
    apply_pid_file_hints(&mut cands, procs, req);
    propagate_subagent_liveness(&mut cands, req);

    let mut children: HashMap<&str, Vec<&Candidate>> = HashMap::new();
    for c in &cands {
        if let Some(p) = c.parent_id.as_deref() {
            children.entry(p).or_default().push(c);
        }
    }

    let assignments: HashMap<_, _> = cands
        .iter()
        .filter_map(|c| Some((c.row.id.as_str(), &c.rollout.as_ref()?.assignments)))
        .collect();
    let mut agents: Vec<Agent> = cands
        .iter()
        .map(|c| {
            to_agent(
                c,
                req,
                workspace,
                bots,
                children.get(c.row.id.as_str()).map_or(&[], Vec::as_slice),
                db.goals.get(&c.row.id),
                c.parent_id
                    .as_deref()
                    .and_then(|parent| assignments.get(parent)?.get(&c.row.id)),
            )
        })
        .collect();
    super::finish::inherit_projects(&mut agents);
    agents.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });

    let rate_limits = cands
        .iter()
        .filter_map(|c| c.rollout.as_ref()?.rate.as_ref())
        .max_by_key(|r| r.at_ms)
        .map(|r| (r.at_ms, r.limits.clone()));

    SourceSnapshot {
        present: true,
        agents,
        threads_total: db.threads.len() as u32,
        rate_limits,
        processes: process_infos(procs),
        status: SourceStatus {
            provider: Provider::Codex,
            source: codex_live_types::SessionOrigin::Cli,
            ok: true,
            process_scan: procs.available,
            error: None,
        },
    }
}

/// An alive factory pid whose cwd matches a top-level thread marks the most recently
/// active such thread live, if it was active within the recent window.
fn apply_pid_file_hints(cands: &mut [Candidate], procs: &ProcScan, req: &SnapshotRequest) {
    for (pid, cwd) in &procs.pid_file_cwds {
        let best = cands
            .iter_mut()
            .filter(|c| c.parent_id.is_none() && !c.row.is_subagent && &c.row.cwd == cwd)
            .max_by_key(|c| c.last_activity_ms);
        if let Some(c) = best {
            if !c.live && req.now_ms - c.last_activity_ms <= req.recent_ms {
                c.live = true;
                c.pid = Some(*pid);
            }
        }
    }
}

// A shared process can retain a finished child's file descriptor. Old
// rollouts without task markers still get the normal process idle timeout.
fn child_live(turn: TurnState, held: bool, parent_live: bool, quiet_ms: i64) -> bool {
    match turn {
        TurnState::NotStarted | TurnState::Finished => false,
        TurnState::Open => held || (parent_live && quiet_ms <= 300_000),
        TurnState::Unknown => held,
    }
}

fn propagate_subagent_liveness(cands: &mut [Candidate], req: &SnapshotRequest) {
    loop {
        let live: HashMap<String, Option<u32>> = cands
            .iter()
            .filter(|c| c.live)
            .map(|c| (c.row.id.clone(), c.pid))
            .collect();
        let mut changed = false;
        for c in cands.iter_mut().filter(|c| !c.live) {
            let Some(parent_pid) = c.parent_id.as_ref().and_then(|p| live.get(p)) else {
                continue;
            };
            let turn = c.rollout.as_ref().map_or(TurnState::Unknown, |r| r.turn);
            if child_live(turn, false, true, req.now_ms - c.last_activity_ms) {
                c.live = true;
                c.pid = *parent_pid;
                changed = true;
            }
        }
        if !changed {
            return;
        }
    }
}

fn to_agent(
    c: &Candidate,
    req: &SnapshotRequest,
    workspace: &Path,
    bots: &BotMap,
    children: &[&Candidate],
    objective: Option<&String>,
    assignment: Option<&String>,
) -> Agent {
    let row = c.row;
    let names = bots.resolve_with_origin(&row.cwd, workspace, row.origin_key.as_deref());
    let quiet_secs = (req.now_ms - c.last_activity_ms).max(0) / 1000;
    let last_event = c.rollout.as_ref().map_or(LastEvent::None, |r| r.last_event);
    let state = turn_state(
        StateInput {
            live: c.live,
            last_event,
            quiet_secs,
            idle_after_secs: req.idle_after_secs,
        },
        c.rollout.as_ref().map_or(TurnState::Unknown, |r| r.turn),
    );
    let last_text = c.rollout.as_ref().and_then(|r| r.last_text.as_deref());
    let liveness = if c.live {
        Liveness::Live
    } else if req.now_ms - c.last_activity_ms <= req.recent_ms {
        Liveness::Recent
    } else {
        Liveness::Inactive
    };
    let spawn = row.spawn.as_ref();
    let nickname = row
        .is_subagent
        .then(|| {
            row.agent_nickname
                .clone()
                .or_else(|| spawn.and_then(|s| s.agent_nickname.clone()))
        })
        .flatten()
        .map(|n| clean(&n));
    let depth = spawn
        .and_then(|s| s.depth)
        .unwrap_or(u32::from(c.parent_id.is_some()));
    let empty = crate::phrase::Observation::default();
    let mut observation =
        std::borrow::Cow::Borrowed(c.rollout.as_ref().map_or(&empty, |r| &r.observation));
    // The parent tail can lose starts and completions. Merge by thread ID after
    // liveness propagation, retaining events for children not yet in the index.
    // Index rows alone, with no activity on either side, don't imply a helper task.
    if !observation.helpers.is_empty() || children.iter().any(|c| c.live || c.rollout.is_some()) {
        for child in children {
            observation
                .to_mut()
                .helpers
                .insert(child.row.id.clone(), !child.live);
        }
    }
    let (plain_activity, steps, attention, progress) =
        observation.describe_session(Provider::Codex, state, last_event, c.live, row.created_ms);

    let agent_path = row
        .agent_path
        .as_deref()
        .or_else(|| spawn.and_then(|s| s.agent_path.as_deref()))
        .map(clean);
    let git_branch = row.git_branch.as_deref().map(clean);
    let (display_label, agent_task) = if c.parent_id.is_some() {
        (
            None,
            agent_path.as_deref().and_then(crate::task::agent_task),
        )
    } else {
        (
            crate::task::session_label(git_branch.as_deref(), names.worktree.as_deref()),
            None,
        )
    };
    let goal = objective
        .cloned()
        .map(|g| (g, GoalSource::CodexGoal))
        .or_else(|| {
            c.parent_id.as_ref()?;
            assignment
                .cloned()
                .or_else(|| agent_path.as_deref().and_then(rollout::helper_task))
                .map(|g| (g, GoalSource::HelperTask))
        });
    let (goal, goal_source) = goal.unzip();
    Agent {
        id: row.id.clone(),
        parent_id: c.parent_id.clone(),
        provider: Provider::Codex,
        source: SessionOrigin::Cli,
        color: names.color,
        server: None,
        origin_key: names.origin_key,
        bot: names.bot,
        nickname,
        state,
        status: state.as_status().to_string(),
        current_activity: current_activity(state, last_event, last_text, quiet_secs),
        task_summary: row.task_summary.clone(),
        plain_activity,
        steps,
        attention,
        recent_log: crate::phrase::activity_log(
            c.rollout
                .as_ref()
                .map(|r| r.log.clone())
                .unwrap_or_default(),
        ),
        tokens: tokens(row, c.rollout.as_ref()),
        model: row
            .model
            .clone()
            .or_else(|| c.rollout.as_ref().and_then(|r| r.model.clone())),
        started_at: iso_from_ms(row.created_ms),
        ended_at: (!c.live).then(|| iso_from_ms(c.last_activity_ms)),
        liveness,
        pid: c.pid,
        cwd: row.cwd.clone(),
        worktree: names.worktree,
        reasoning_effort: row
            .reasoning_effort
            .clone()
            .or_else(|| c.rollout.as_ref().and_then(|r| r.effort.clone())),
        git_branch,
        display_label,
        agent_task,
        pr_url: None,
        note: observation.note.clone(),
        progress: Some(progress),
        goal_source,
        goal,
        agent_path,
        depth,
        children: children.iter().map(|child| child.row.id.clone()).collect(),
        last_activity_at: iso_from_ms(c.last_activity_ms),
        last_activity_ms: c.last_activity_ms,
    }
}

fn tokens(row: &ThreadRow, rollout: Option<&RolloutSummary>) -> Tokens {
    match rollout.and_then(|r| r.usage.as_ref()) {
        Some(u) => Tokens {
            cached_input: u.cached_input,
            uncached_input: u.input.saturating_sub(u.cached_input),
            output: u.output,
            reasoning: u.reasoning,
            total: u.total,
            context_window: u.context_window,
            last_turn_input: u.last_turn_input,
            source: TokenSource::Rollout,
            new_tokens: 0,
        }
        .finish(),
        None => Tokens {
            cached_input: 0,
            uncached_input: 0,
            output: 0,
            reasoning: 0,
            total: row.tokens_used,
            context_window: None,
            last_turn_input: None,
            source: if row.tokens_used > 0 {
                TokenSource::DbTotal
            } else {
                TokenSource::None
            },
            new_tokens: 0,
        }
        .finish(),
    }
}

#[test]
fn child_turn_outweighs_shared_fd_and_uses_parent_grace() {
    use TurnState::*;
    assert!(!child_live(NotStarted, true, true, 0));
    assert!(!child_live(Finished, true, true, 0));
    assert!(child_live(Open, true, false, 900_000));
    assert!(child_live(Open, false, true, 300_000));
    assert!(!child_live(Open, false, true, 300_001));
    assert!(!child_live(Open, false, false, 0));
    assert_eq!(
        turn_state(
            StateInput {
                live: true,
                last_event: LastEvent::Reasoning,
                quiet_secs: 900,
                idle_after_secs: 120
            },
            Open
        ),
        codex_live_types::AgentState::Thinking
    );
}
