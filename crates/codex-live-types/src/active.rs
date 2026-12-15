//! One definition of "working right now".
//!
//! A local agent is active when a process check found it (`pid` is set) or its
//! session was written within `window_ms`. A cloud agent is active while its
//! run or task is `working` or `thinking`. The 120s window does not apply to
//! cloud: a running cloud agent stays active after that, and a finished one
//! does not become active just because it updated. Every sub-agent of an active
//! parent is active too, including grandchildren. Callers that want the last day
//! pass the full summary instead of filtering.

use std::collections::HashSet;

use crate::{Agent, AgentState, SessionOrigin};

/// Ids that should appear in an active-only view.
pub fn active_ids(agents: &[Agent], now_ms: i64, window_ms: i64) -> HashSet<String> {
    let window_ms = window_ms.max(0);
    let mut ids: HashSet<String> = agents
        .iter()
        .filter(|agent| locally_or_cloud_active(agent, now_ms, window_ms))
        .map(|agent| agent.id.clone())
        .collect();
    // Descendants follow the parent. A stale child of a live parent stays;
    // a stale parent is not revived by a child.
    loop {
        let before = ids.len();
        for agent in agents {
            if let Some(parent) = &agent.parent_id {
                if ids.contains(parent) {
                    ids.insert(agent.id.clone());
                } else if locally_or_cloud_active(agent, now_ms, window_ms) {
                    ids.insert(parent.clone());
                }
            }
        }
        if ids.len() == before {
            break;
        }
    }
    ids
}

fn locally_or_cloud_active(agent: &Agent, now_ms: i64, window_ms: i64) -> bool {
    if agent.source == SessionOrigin::Cloud {
        return matches!(agent.state, AgentState::Working | AgentState::Thinking);
    }
    agent.pid.is_some() || now_ms.saturating_sub(agent.last_activity_ms) <= window_ms
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Attention, Liveness, Provider, TokenSource, Tokens};

    fn agent(id: &str, parent: Option<&str>, pid: Option<u32>, age_ms: i64) -> Agent {
        Agent {
            id: id.into(),
            parent_id: parent.map(str::to_string),
            provider: Provider::Codex,
            source: SessionOrigin::Cli,
            color: None,
            server: None,
            origin_key: None,
            bot: "Api Server".into(),
            nickname: None,
            state: AgentState::Done,
            status: AgentState::Done.as_status().into(),
            current_activity: "finished".into(),
            task_summary: None,
            plain_activity: "Finished".into(),
            steps: vec![],
            attention: Attention::Finished,
            recent_log: vec![],
            tokens: Tokens {
                cached_input: 0,
                uncached_input: 0,
                output: 0,
                reasoning: 0,
                total: 0,
                context_window: None,
                last_turn_input: None,
                source: TokenSource::None,
                new_tokens: 0,
            },
            model: None,
            started_at: "2026-12-04T21:00:00Z".into(),
            ended_at: None,
            liveness: if pid.is_some() {
                Liveness::Live
            } else {
                Liveness::Inactive
            },
            pid,
            cwd: "/workspace/api-server".into(),
            worktree: None,
            reasoning_effort: None,
            display_label: None,
            agent_task: None,
            git_branch: None,
            pr_url: None,
            note: None,
            progress: None,
            goal_source: None,
            goal: None,
            agent_path: None,
            depth: u32::from(parent.is_some()),
            children: vec![],
            last_activity_at: "2026-12-04T21:50:00Z".into(),
            last_activity_ms: 1_000_000 - age_ms,
        }
    }

    #[test]
    fn process_or_fresh_window_plus_descendants() {
        let now = 1_000_000;
        let agents = vec![
            agent("live", None, Some(4242), 10 * 60_000),
            agent("fresh", None, None, 30_000),
            agent("stale", None, None, 5 * 60_000),
            agent("child", Some("live"), None, 5 * 60_000),
            agent("grandchild", Some("child"), None, 5 * 60_000),
        ];
        let ids = active_ids(&agents, now, 120_000);
        for id in ["live", "fresh", "child", "grandchild"] {
            assert!(ids.contains(id), "{id}");
        }
        assert!(!ids.contains("stale"));
    }

    #[test]
    fn cloud_working_ignores_the_local_window() {
        let now = 1_000_000;
        let mut working = agent("grok:bc-working", None, None, 10 * 60_000);
        working.source = SessionOrigin::Cloud;
        working.state = AgentState::Working;
        let mut finished = agent("grok:bc-done", None, None, 5_000);
        finished.source = SessionOrigin::Cloud;
        finished.state = AgentState::Done;
        let ids = active_ids(&[working, finished], now, 120_000);
        assert!(ids.contains("grok:bc-working"));
        assert!(!ids.contains("grok:bc-done"));
    }
}
