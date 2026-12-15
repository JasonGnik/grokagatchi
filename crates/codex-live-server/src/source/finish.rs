//! Shared tail of every non-Codex parser: liveness, bot name, and the [`Agent`] value.
//! Parsers hand over records that already contain no prompt text.

use super::SnapshotRequest;
use crate::naming::BotMap;
use crate::phrase::Observation;
use crate::state::{current_activity, derive_state, LastEvent, StateInput};
use crate::time::iso_from_ms;
use codex_live_types::{Agent, Liveness, LogEntry, Provider, SessionOrigin, Tokens};
use std::collections::{HashMap, HashSet};
use std::path::Path;

const LOG_CAP: usize = 20;

#[derive(Debug, Clone)]
pub struct Observed {
    pub id: String,
    pub parent_id: Option<String>,
    pub cwd: String,
    pub nickname: Option<String>,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub started_ms: i64,
    pub last_activity_ms: i64,
    pub mtime_ms: Option<i64>,
    pub last_event: LastEvent,
    pub last_text: Option<String>,
    pub log: Vec<LogEntry>,
    /// Tool, command, and file names already stripped of prompt text.
    pub observation: Observation,
    pub tokens: Tokens,
    /// Set when a running process's cwd is this session's cwd.
    pub live: bool,
    pub pid: Option<u32>,
}

pub fn finish(
    provider: Provider,
    mut rows: Vec<Observed>,
    req: &SnapshotRequest,
    bots: &BotMap,
    workspace: &Path,
    proc_available: bool,
) -> Vec<Agent> {
    // A fresh checkout stamps files after a pinned clock. That mtime is not
    // the session being updated. Codex already drops those; do the same here.
    for row in &mut rows {
        match row.mtime_ms {
            Some(m) if m > req.now_ms => row.mtime_ms = None,
            Some(m) if m > 0 => row.last_activity_ms = row.last_activity_ms.max(m),
            _ => {}
        }
    }
    if !proc_available {
        for row in &mut rows {
            if req.now_ms.saturating_sub(row.last_activity_ms) <= req.subagent_live_ms {
                row.live = true;
            }
        }
    }
    propagate_parents(&mut rows, req);
    let mut keep: HashSet<String> = rows
        .iter()
        .filter(|r| r.live || req.now_ms.saturating_sub(r.last_activity_ms) <= req.window_ms)
        .map(|r| r.id.clone())
        .collect();
    loop {
        let extra: Vec<String> = rows
            .iter()
            .filter(|r| keep.contains(&r.id))
            .filter_map(|r| r.parent_id.clone())
            .filter(|id| !keep.contains(id))
            .collect();
        if extra.is_empty() {
            break;
        }
        keep.extend(extra);
    }
    rows.retain(|r| keep.contains(&r.id));

    let known: HashSet<&str> = rows.iter().map(|r| r.id.as_str()).collect();
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    for row in &rows {
        if let Some(parent) = row.parent_id.as_deref().filter(|p| known.contains(p)) {
            children
                .entry(parent.to_string())
                .or_default()
                .push(row.id.clone());
        }
    }

    let mut agents: Vec<Agent> = rows
        .into_iter()
        .map(|row| to_agent(provider, row, req, bots, workspace, &mut children))
        .collect();
    inherit_projects(&mut agents);
    agents.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    agents
}

/// Walk from roots so nested subagents inherit the same project regardless of
/// row order. Their cwd and worktree remain session-specific.
pub(super) fn inherit_projects(agents: &mut [Agent]) {
    let mut indices: HashMap<_, _> = agents
        .iter()
        .enumerate()
        .map(|(i, a)| (a.id.clone(), i))
        .collect();
    let mut pending: Vec<_> = agents
        .iter()
        .enumerate()
        .filter(|(_, a)| {
            a.parent_id
                .as_ref()
                .is_none_or(|id| !indices.contains_key(id))
        })
        .map(|(i, _)| i)
        .collect();
    while let Some(i) = pending.pop() {
        for id in &agents[i].children {
            if let Some(child) = indices.remove(id) {
                agents[child].origin_key = agents[i].origin_key.clone();
                agents[child].bot = agents[i].bot.clone();
                agents[child].color = agents[i].color.clone();
                pending.push(child);
            }
        }
    }
}

fn propagate_parents(rows: &mut [Observed], req: &SnapshotRequest) {
    loop {
        let live: HashSet<String> = rows
            .iter()
            .filter(|r| r.live)
            .map(|r| r.id.clone())
            .collect();
        let mut changed = false;
        for row in rows.iter_mut().filter(|r| !r.live) {
            let Some(parent) = row.parent_id.as_ref() else {
                continue;
            };
            if !live.contains(parent) {
                continue;
            }
            if row
                .mtime_ms
                .is_some_and(|m| req.now_ms.saturating_sub(m) <= req.subagent_live_ms)
            {
                row.live = true;
                changed = true;
            }
        }
        if !changed {
            return;
        }
    }
}

fn to_agent(
    provider: Provider,
    mut row: Observed,
    req: &SnapshotRequest,
    bots: &BotMap,
    workspace: &Path,
    children: &mut HashMap<String, Vec<String>>,
) -> Agent {
    let names = bots.resolve(&row.cwd, workspace);
    let quiet_secs = req.now_ms.saturating_sub(row.last_activity_ms) / 1000;
    let state = derive_state(StateInput {
        live: row.live,
        last_event: row.last_event,
        quiet_secs,
        idle_after_secs: req.idle_after_secs,
    });
    let liveness = if row.live {
        Liveness::Live
    } else if req.now_ms.saturating_sub(row.last_activity_ms) <= req.recent_ms {
        Liveness::Recent
    } else {
        Liveness::Inactive
    };
    let excess = row.log.len().saturating_sub(LOG_CAP);
    row.log.drain(..excess);
    let kids = children.remove(&row.id).unwrap_or_default();
    let parent_id = row.parent_id.filter(|p| p != &row.id);
    let depth = u32::from(parent_id.is_some());
    let (plain_activity, steps, attention, progress) =
        row.observation
            .describe_session(provider, state, row.last_event, row.live, row.started_ms);
    Agent {
        id: row.id,
        parent_id,
        provider,
        source: SessionOrigin::Cli,
        color: names.color,
        server: None,
        origin_key: names.origin_key,
        bot: names.bot,
        nickname: row.nickname,
        state,
        status: state.as_status().to_string(),
        current_activity: current_activity(
            state,
            row.last_event,
            row.last_text.as_deref(),
            quiet_secs,
        ),
        task_summary: None,
        plain_activity,
        steps,
        attention,
        recent_log: crate::phrase::activity_log(row.log),
        tokens: row.tokens,
        model: row.model,
        started_at: iso_from_ms(row.started_ms),
        ended_at: (!row.live).then(|| iso_from_ms(row.last_activity_ms)),
        liveness,
        pid: row.pid,
        cwd: row.cwd,
        worktree: names.worktree,
        reasoning_effort: None,
        display_label: None,
        agent_task: None,
        git_branch: row.git_branch,
        pr_url: None,
        note: row.observation.note,
        progress: Some(progress),
        goal_source: None,
        goal: None,
        agent_path: None,
        depth,
        children: kids,
        last_activity_at: iso_from_ms(row.last_activity_ms),
        last_activity_ms: row.last_activity_ms,
    }
}
