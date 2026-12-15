//! Change detection for `/events`: hash the summary (ignoring `updated_at`) and each agent,
//! and emit only when something changed.

use codex_live_types::{Summary, SummaryDelta};
use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::hash::Hasher;

#[derive(Debug, Clone, PartialEq)]
pub enum FeedEvent {
    Summary(Box<Summary>),
    Delta(Box<SummaryDelta>),
}

impl FeedEvent {
    pub fn name(&self) -> &'static str {
        match self {
            FeedEvent::Summary(_) => "summary",
            FeedEvent::Delta(_) => "delta",
        }
    }
}

/// Per-connection state. The first observation is always a full `summary`.
#[derive(Debug, Default)]
pub struct ChangeTracker {
    delta: bool,
    globals: Option<u64>,
    agents: HashMap<String, u64>,
}

impl ChangeTracker {
    pub fn new(delta: bool) -> Self {
        Self {
            delta,
            ..Self::default()
        }
    }

    /// Returns the event to send, or `None` if nothing but the clock changed.
    pub fn observe(&mut self, mut summary: Summary) -> Option<FeedEvent> {
        let agents = std::mem::take(&mut summary.agents);
        let (updated_at, updated_at_ms) = (
            std::mem::take(&mut summary.updated_at),
            summary.updated_at_ms,
        );
        summary.updated_at_ms = 0;
        let globals = hash(&summary);
        summary.updated_at = updated_at;
        summary.updated_at_ms = updated_at_ms;

        let hashes: HashMap<String, u64> = agents.iter().map(|a| (a.id.clone(), hash(a))).collect();
        let first = self.globals.is_none();
        if !first && self.globals == Some(globals) && self.agents == hashes {
            return None;
        }

        let event = if first || !self.delta {
            summary.agents = agents;
            FeedEvent::Summary(Box::new(summary))
        } else {
            let upserted = agents
                .into_iter()
                .filter(|a| self.agents.get(&a.id) != hashes.get(&a.id))
                .collect();
            let current: HashSet<&String> = hashes.keys().collect();
            let mut removed: Vec<String> = self
                .agents
                .keys()
                .filter(|id| !current.contains(id))
                .cloned()
                .collect();
            removed.sort();
            FeedEvent::Delta(Box::new(SummaryDelta {
                schema_version: summary.schema_version,
                updated_at: summary.updated_at,
                updated_at_ms: summary.updated_at_ms,
                weekly_limit_percent: summary.weekly_limit_percent,
                weekly_reset_at: summary.weekly_reset_at,
                rate_limits: summary.rate_limits,
                counts: summary.counts,
                bots: summary.bots,
                processes: summary.processes,
                sources: summary.sources,
                upserted,
                removed,
            }))
        };
        self.globals = Some(globals);
        self.agents = hashes;
        Some(event)
    }
}

fn hash<T: Serialize>(value: &T) -> u64 {
    let mut h = DefaultHasher::new();
    h.write(&serde_json::to_vec(value).expect("serializable"));
    h.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_live_types::*;

    fn agent(id: &str, state: AgentState) -> Agent {
        Agent {
            id: id.into(),
            parent_id: None,
            provider: Provider::Codex,
            source: SessionOrigin::Cli,
            color: None,
            server: None,
            origin_key: None,
            bot: "Api Server".into(),
            nickname: None,
            state,
            status: state.as_status().into(),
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
            started_at: "2026-12-04T00:00:00.000Z".into(),
            ended_at: None,
            liveness: Liveness::Live,
            pid: None,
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
            depth: 0,
            children: vec![],
            last_activity_at: "2026-12-04T00:00:00.000Z".into(),
            last_activity_ms: 0,
        }
    }

    fn summary(now_ms: i64, agents: Vec<Agent>) -> Summary {
        Summary {
            schema_version: SCHEMA_VERSION,
            updated_at: format!("t{now_ms}"),
            updated_at_ms: now_ms,
            weekly_limit_percent: Some(94.0),
            weekly_reset_at: None,
            rate_limits: Vec::new(),
            counts: Counts::default(),
            bots: vec![],
            processes: vec![],
            agents,
            sources: vec![],
        }
    }

    #[test]
    fn first_is_full_then_silent_while_only_clock_moves() {
        let mut t = ChangeTracker::new(false);
        let a = || {
            vec![
                agent("a", AgentState::Thinking),
                agent("b", AgentState::Done),
            ]
        };
        assert!(matches!(
            t.observe(summary(1, a())),
            Some(FeedEvent::Summary(_))
        ));
        assert_eq!(t.observe(summary(2, a())), None);
        assert_eq!(t.observe(summary(3, a())), None);
    }

    #[test]
    fn full_mode_resends_summary_on_any_change() {
        let mut t = ChangeTracker::new(false);
        t.observe(summary(1, vec![agent("a", AgentState::Thinking)]));
        let ev = t
            .observe(summary(2, vec![agent("a", AgentState::Working)]))
            .unwrap();
        let FeedEvent::Summary(s) = ev else {
            panic!("expected summary")
        };
        assert_eq!(s.agents[0].state, AgentState::Working);
        assert_eq!(s.updated_at_ms, 2);

        let mut global = summary(3, vec![agent("a", AgentState::Working)]);
        global.weekly_limit_percent = Some(95.0);
        assert!(t.observe(global).is_some());
    }

    #[test]
    fn delta_mode_sends_only_changed_and_removed_agents() {
        let mut t = ChangeTracker::new(true);
        let first = t.observe(summary(
            1,
            vec![
                agent("a", AgentState::Thinking),
                agent("b", AgentState::Done),
                agent("c", AgentState::Done),
            ],
        ));
        assert!(matches!(first, Some(FeedEvent::Summary(_))));

        let ev = t
            .observe(summary(
                2,
                vec![
                    agent("a", AgentState::Working),
                    agent("b", AgentState::Done),
                    agent("d", AgentState::Thinking),
                ],
            ))
            .unwrap();
        assert_eq!(ev.name(), "delta");
        let FeedEvent::Delta(d) = ev else {
            panic!("expected delta")
        };
        let ids: Vec<&str> = d.upserted.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "d"]);
        assert_eq!(d.removed, vec!["c".to_string()]);
        assert_eq!(d.updated_at_ms, 2);
    }

    #[test]
    fn delta_with_only_global_change_has_no_agents() {
        let mut t = ChangeTracker::new(true);
        t.observe(summary(1, vec![agent("a", AgentState::Done)]));
        let mut s = summary(2, vec![agent("a", AgentState::Done)]);
        s.weekly_limit_percent = Some(96.0);
        let Some(FeedEvent::Delta(d)) = t.observe(s) else {
            panic!("expected delta")
        };
        assert!(d.upserted.is_empty() && d.removed.is_empty());
        assert_eq!(d.weekly_limit_percent, Some(96.0));
    }
}
