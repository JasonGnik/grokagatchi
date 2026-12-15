//! Merges per-source snapshots into the wire [`Summary`].

use crate::naming::BotMap;
use crate::source::{SessionSource, SnapshotRequest};
use crate::time::iso_from_ms;
use codex_live_types::active::active_ids;
use codex_live_types::{
    Agent, BotSummary, Counts, Liveness, Provider, SessionOrigin, Summary, SCHEMA_VERSION,
};
use std::collections::{BTreeMap, HashSet};

/// Prefer the latest concrete action over generic activity categories.
fn task_summary(log: &[codex_live_types::LogEntry]) -> String {
    use codex_live_types::LogKind;
    let mut actions = Vec::new();
    for entry in log.iter().rev() {
        let text = entry.text.trim();
        if matches!(
            entry.kind,
            LogKind::Edit
                | LogKind::Write
                | LogKind::Read
                | LogKind::Search
                | LogKind::Run
                | LogKind::Spawn
        ) && !matches!(
            text,
            "Ran a command"
                | "Checked a running command"
                | "Viewed an image"
                | "Spawned a helper"
                | "Spawned a subagent"
                | "Edited"
                | "Wrote"
                | "Read"
                | "Searched"
        ) && crate::task::meaningful(text)
        {
            return crate::task::short(text);
        }
        let label = match entry.kind {
            LogKind::Edit | LogKind::Write => "Editing files",
            LogKind::Read => "Reading files",
            LogKind::Search => "Searching code",
            LogKind::Run => "Running commands",
            LogKind::Lint => "Checking code",
            LogKind::Fix => "Fixing issues",
            LogKind::Spawn => "Delegating work",
            LogKind::OpenPr => "Opening a pull request",
            LogKind::Deploy => "Deploying changes",
            LogKind::Plan => "Planning work",
            _ => continue,
        };
        if actions.len() < 2 && !actions.contains(&label) {
            actions.push(label);
        }
    }
    if actions.is_empty() {
        actions.push("Coding task");
    }
    crate::redact::truncate(&crate::redact::redact(&actions.join(" · ")), 80)
}

fn scratch(cwd: &str) -> bool {
    [
        "/tmp",
        "/var/tmp",
        "/private/tmp",
        "/private/var/tmp",
        "/var/folders",
        "/private/var/folders",
    ]
    .iter()
    .any(|root| std::path::Path::new(cwd).starts_with(root))
}

pub fn build_summary(
    sources: &[Box<dyn SessionSource>],
    req: &SnapshotRequest,
    bots: &BotMap,
) -> Summary {
    let mut agents = Vec::new();
    let mut processes = Vec::new();
    let mut statuses = Vec::new();
    let mut threads_total = 0;

    let mut limits = Vec::new();
    for source in sources {
        let snap = source.snapshot(req);
        if !snap.present {
            continue;
        }
        agents.extend(snap.agents);
        processes.extend(snap.processes);
        statuses.push(snap.status);
        threads_total += snap.threads_total;
        if let Some((at, limit)) = snap.rate_limits {
            limits.push((at, limit));
        }
    }
    agents.retain(|a| a.source == SessionOrigin::Cloud || !scratch(&a.cwd));
    let ids: HashSet<_> = agents.iter().map(|a| a.id.clone()).collect();
    for agent in &mut agents {
        agent.children.retain(|id| ids.contains(id));
        // Final common boundary for local and cloud sources, including SSE.
        for line in &mut agent.recent_log {
            // Reserve space for the recorded duration on long cloud finishes.
            line.text = match line.text.rsplit_once(" · Finished in ") {
                Some((subjects, duration))
                    if line.kind == codex_live_types::LogKind::Finish && duration.len() < 24 =>
                {
                    let suffix = format!(" · Finished in {}", crate::redact::clean(duration));
                    let limit = crate::redact::LOG_LIMIT.saturating_sub(suffix.chars().count());
                    crate::redact::truncate(&crate::redact::redact(subjects), limit) + &suffix
                }
                _ => crate::redact::log_line(&line.text),
            };
        }
        agent.task_summary = Some(
            agent
                .task_summary
                .as_deref()
                .map(crate::task::short)
                .filter(|s| crate::task::meaningful(s))
                .unwrap_or_else(|| task_summary(&agent.recent_log)),
        );
    }
    agents.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    fold_cloud_groups(&mut agents, req, bots);
    group_origins(&mut agents);

    let (counts, bots) = fill_counts(&agents, threads_total);

    limits.sort_by_key(|a| std::cmp::Reverse(a.0));
    let mut rate_limits: Vec<_> = limits
        .into_iter()
        .map(|(_, limit)| limit.current_at(req.now_ms))
        .collect();
    let weekly = rate_limits.first().and_then(|r| r.weekly.clone());
    rate_limits.sort_by_key(|limit| limit.provider as u8);
    Summary {
        schema_version: SCHEMA_VERSION,
        updated_at: iso_from_ms(req.now_ms),
        updated_at_ms: req.now_ms,
        weekly_limit_percent: weekly.as_ref().map(|w| w.used_percent),
        weekly_reset_at: weekly.and_then(|w| w.resets_at),
        rate_limits,
        counts,
        bots,
        processes,
        agents,
        sources: statuses,
    }
}

/// Drops agents that are not working right now. Rate limits, weekly usage, and
/// source health stay, so the header still shows the account limit.
pub fn restrict_active(mut summary: Summary, now_ms: i64, window_ms: i64) -> Summary {
    let ids = active_ids(&summary.agents, now_ms, window_ms);
    summary.agents.retain(|agent| ids.contains(&agent.id));
    for agent in &mut summary.agents {
        agent.children.retain(|id| ids.contains(id));
    }
    let threads_total = summary.counts.threads_total;
    let (counts, bots) = fill_counts(&summary.agents, threads_total);
    summary.counts = counts;
    summary.bots = bots;
    let pids: HashSet<u32> = summary
        .agents
        .iter()
        .filter_map(|agent| agent.pid)
        .collect();
    summary
        .processes
        .retain(|process| pids.contains(&process.pid));
    summary
}

/// Recent cloud runs fold under the Grok Bot/project (repo folder map), not the provider.
/// They remain sibling agents: only real local spawn edges create sub-agents.
fn fold_cloud_groups(agents: &mut Vec<Agent>, req: &SnapshotRequest, bots: &BotMap) {
    let window_ms = req.window_ms.max(0);
    let mut kept = Vec::new();
    for agent in agents.drain(..) {
        if agent.source != SessionOrigin::Cloud {
            kept.push(agent);
            continue;
        }
        if req.now_ms.saturating_sub(agent.last_activity_ms) > window_ms {
            continue;
        }
        kept.push(normalize_cloud_agent(agent, bots));
    }
    *agents = kept;
}

fn normalize_cloud_agent(mut agent: Agent, bots: &BotMap) -> Agent {
    let slug = cloud_repo_slug(&agent);
    let bot = bots.bot_for_repo_slug(&slug);
    agent.parent_id = None;
    agent.depth = 0;
    agent.children.clear();
    agent.nickname = agent
        .nickname
        .take()
        .or_else(|| cloud_title_nickname(&agent))
        .or_else(|| legacy_cloud_bot_nickname(&agent.bot, agent.provider));
    agent.worktree = Some(provider_cloud_label(agent.provider));
    agent.bot = bot;
    agent
}

fn cloud_repo_slug(agent: &Agent) -> String {
    if let Some(slug) = agent.worktree.as_deref().filter(|s| !s.is_empty()) {
        return slug.to_string();
    }
    let bot = agent.bot.trim();
    if bot.is_empty() {
        return "unknown".into();
    }
    if bot.contains('·') {
        return "unknown".into();
    }
    bot.to_string()
}

fn provider_cloud_label(provider: Provider) -> String {
    match provider {
        Provider::Grok => "Grok Build".into(),
        Provider::Codex => "Codex Cloud".into(),
        Provider::OpenCode => "OpenCode".into(),
        Provider::Claude | Provider::Gemini | Provider::Unknown => "Cloud".into(),
    }
}

fn cloud_title_nickname(agent: &Agent) -> Option<String> {
    agent.goal.clone().filter(|title| !title.is_empty())
}

fn legacy_cloud_bot_nickname(bot: &str, provider: Provider) -> Option<String> {
    let base = provider_cloud_label(provider);
    if bot == base {
        return None;
    }
    let prefix = format!("{base} · ");
    if let Some(rest) = bot.strip_prefix(&prefix) {
        return (!rest.is_empty()).then(|| rest.to_string());
    }
    None
}

// The wire format and older clients group by display name. Pick one style per
// origin and distinguish unrelated origins only when their labels collide.
fn group_origins(agents: &mut [Agent]) {
    let mut groups = BTreeMap::new();
    for agent in agents.iter() {
        let Some(key) = &agent.origin_key else {
            continue;
        };
        let default = crate::naming::title_case_slug(key.rsplit('/').next().unwrap_or(key));
        let style = groups
            .entry(key.clone())
            .or_insert_with(|| (default.clone(), None));
        if agent.bot != default || agent.color.is_some() {
            *style = (agent.bot.clone(), agent.color.clone());
        }
    }
    let mut used = HashSet::new();
    for (name, _) in groups.values_mut() {
        let base = name.clone();
        let mut n = 1;
        while !used.insert(name.clone()) {
            n += 1;
            *name = format!("{base} ({n})");
        }
    }
    for agent in agents {
        if let Some(key) = agent.origin_key.take() {
            (agent.bot, agent.color) = groups[&key].clone();
        }
    }
}

fn fill_counts(agents: &[Agent], threads_total: u32) -> (Counts, Vec<BotSummary>) {
    let mut counts = Counts {
        agents: agents.len() as u32,
        threads_total,
        ..Counts::default()
    };
    let mut bots: BTreeMap<String, BotSummary> = BTreeMap::new();
    for a in agents {
        counts.by_state.record(a.state);
        let live = a.liveness == Liveness::Live;
        counts.live += u32::from(live);
        counts.recent += u32::from(a.liveness == Liveness::Recent);
        let bot = bots.entry(a.bot.clone()).or_insert_with(|| BotSummary {
            bot: a.bot.clone(),
            agents: 0,
            live: 0,
        });
        bot.agents += 1;
        bot.live += u32::from(live);
    }
    let mut bots: Vec<BotSummary> = bots.into_values().collect();
    bots.sort_by(|a, b| b.live.cmp(&a.live).then_with(|| a.bot.cmp(&b.bot)));
    (counts, bots)
}

#[cfg(test)]
mod tests {
    use super::*;
    use codex_live_types::{AgentState, Attention, TokenSource, Tokens};

    fn cloud_child(id: &str, slug: &str, title: &str, ms: i64, state: AgentState) -> Agent {
        Agent {
            id: format!("grok:{id}"),
            parent_id: None,
            provider: Provider::Grok,
            source: SessionOrigin::Cloud,
            color: None,
            server: None,
            origin_key: None,
            bot: slug.to_string(),
            nickname: Some(title.to_string()),
            worktree: Some(slug.to_string()),
            state,
            status: state.as_status().to_string(),
            current_activity: if state == AgentState::Working {
                "Editing summary.rs".into()
            } else {
                "finished".into()
            },
            task_summary: None,
            plain_activity: if state == AgentState::Working {
                "Editing summary.rs".into()
            } else {
                "Finished".into()
            },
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
            started_at: "2026-12-05T10:00:00.000Z".into(),
            ended_at: Some("2026-12-05T11:00:00.000Z".into()),
            liveness: Liveness::Inactive,
            pid: None,
            cwd: String::new(),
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
            last_activity_at: iso_from_ms(ms),
            last_activity_ms: ms,
        }
    }

    #[test]
    fn group_clones_and_deleted_worktrees_but_separate_unrelated_origins() {
        let temp = tempfile::tempdir().unwrap();
        let ws = temp.path();
        let mut agents = Vec::new();
        for (folder, remote) in [
            ("project/repo", "https://user:secret@HOST/team/my-app.git/"),
            ("clone", "git@host:team/my-app.git"),
            ("deleted", "ssh://user@host/team/my-app"),
            ("other", "https://host/other/my-app"),
        ] {
            let cwd = ws.join(folder);
            if folder != "deleted" {
                std::fs::create_dir_all(cwd.join(".git")).unwrap();
                std::fs::write(
                    cwd.join(".git/config"),
                    format!("[remote \"origin\"]\nurl = {remote}"),
                )
                .unwrap();
            }
            let names = BotMap::defaults().resolve_with_origin(
                cwd.to_str().unwrap(),
                ws,
                (folder == "deleted").then_some(remote),
            );
            let mut agent = cloud_child(folder, &names.bot, "test", 0, AgentState::Working);
            agent.source = SessionOrigin::Cli;
            agent.origin_key = names.origin_key;
            agents.push(agent);
        }
        let mut clones = agents[..3].to_vec();
        group_origins(&mut clones);
        let (_, bots) = fill_counts(&clones, 3);
        assert_eq!(bots.len(), 1);
        assert_eq!(bots[0].bot, "My App");
        assert_eq!(bots[0].agents, 3);
        assert!(!serde_json::to_string(&clones).unwrap().contains("secret"));
        group_origins(&mut agents);
        assert_eq!(fill_counts(&agents, 4).1.len(), 2);
    }

    #[test]
    fn task_labels_ignore_messages_and_use_concrete_actions() {
        use codex_live_types::{LogEntry, LogKind};
        let line = |kind| LogEntry {
            ts: String::new(),
            kind,
            text: if kind == LogKind::Message {
                "PRIVATE_CANARY"
            } else {
                "Ran cargo test -p codex-live-server"
            }
            .into(),
        };
        assert_eq!(task_summary(&[line(LogKind::Message)]), "Coding task");
        for text in ["Spawned a helper", "Spawned a subagent"] {
            let mut spawn = line(LogKind::Spawn);
            spawn.text = text.into();
            assert_eq!(task_summary(&[spawn]), "Delegating work");
        }
        assert_eq!(
            task_summary(&[
                line(LogKind::Edit),
                line(LogKind::Run),
                line(LogKind::Run),
                line(LogKind::Finish)
            ]),
            "Ran cargo test -p codex-live-server"
        );
    }

    #[test]
    fn scratch_roots_are_component_bounded() {
        for path in ["/tmp", "/var/tmp/agent", "/private/tmp/x"] {
            assert!(scratch(path));
        }
        for path in ["/tmp-project", "/workspace/tmp", "/workspace/ui-kit"] {
            assert!(!scratch(path));
        }
    }

    #[test]
    fn twelve_grok_cloud_agents_roll_into_grokagatchi_as_siblings() {
        let bots = BotMap::defaults();
        let req = SnapshotRequest {
            now_ms: 1_000_000_000_000,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        };
        let mut agents: Vec<Agent> = (0..12)
            .map(|i| {
                cloud_child(
                    &format!("bc-{i}"),
                    "grokagatchi",
                    &format!("Task {i}"),
                    req.now_ms - i * 60_000,
                    AgentState::Done,
                )
            })
            .collect();
        agents.push(cloud_child(
            "bc-live",
            "grokagatchi",
            "Cloud agent sources",
            req.now_ms - 5_000,
            AgentState::Working,
        ));
        fold_cloud_groups(&mut agents, &req, &bots);
        let (_, bot_rows) = fill_counts(&agents, 0);
        let grokagatchi: Vec<_> = bot_rows
            .iter()
            .filter(|row| row.bot == "Grokagatchi")
            .collect();
        assert_eq!(
            grokagatchi.len(),
            1,
            "expected a single Grokagatchi bot row"
        );
        assert_eq!(grokagatchi[0].agents, 13, "cloud runs stay sibling agents");
        assert_eq!(agents.len(), 13);
        assert!(agents.iter().all(|agent| agent.parent_id.is_none()));
        assert!(agents.iter().all(|agent| agent.children.is_empty()));
        assert!(agents.iter().all(|agent| agent.bot == "Grokagatchi"));
        assert!(agents
            .iter()
            .all(|agent| agent.worktree.as_deref() == Some("Grok Build")));
    }

    #[test]
    fn cloud_sibling_runs_keep_their_own_start_times() {
        let bots = BotMap::defaults();
        let req = SnapshotRequest {
            now_ms: 1_800_000_000_000,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        };
        let old_start = "2026-12-01T08:00:00.000Z";
        let new_start = "2026-12-05T14:00:00.000Z";
        let mut older = cloud_child(
            "old",
            "grokagatchi",
            "Older",
            req.now_ms - 60_000,
            AgentState::Working,
        );
        older.started_at = old_start.into();
        let mut newer = cloud_child(
            "new",
            "grokagatchi",
            "Newer",
            req.now_ms - 30_000,
            AgentState::Working,
        );
        newer.started_at = new_start.into();
        let mut agents = vec![older, newer];
        fold_cloud_groups(&mut agents, &req, &bots);
        assert_eq!(agents.len(), 2);
        assert!(agents.iter().any(|agent| agent.started_at == old_start));
        assert!(agents.iter().any(|agent| agent.started_at == new_start));
        assert!(agents.iter().all(|agent| agent.parent_id.is_none()));
    }

    #[test]
    fn cloud_runs_do_not_merge_into_local_bot_with_same_name() {
        let bots = BotMap::defaults();
        let req = SnapshotRequest {
            now_ms: 1_800_000_000_000,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        };
        let mut local = cloud_child(
            "local",
            "grokagatchi",
            "Local session",
            req.now_ms - 120_000,
            AgentState::Idle,
        );
        local.id = "grok:session-local".into();
        local.source = SessionOrigin::Cli;
        local.provider = Provider::Grok;
        local.parent_id = None;
        local.bot = "Grokagatchi".into();
        let cloud = cloud_child(
            "bc-merge",
            "grokagatchi",
            "Cloud pass",
            req.now_ms - 30_000,
            AgentState::Working,
        );
        let mut agents = vec![local, cloud];
        fold_cloud_groups(&mut agents, &req, &bots);
        let tops: Vec<_> = agents.iter().filter(|a| a.parent_id.is_none()).collect();
        assert_eq!(tops.len(), 2, "local and cloud runs are sibling agents");
        assert!(tops.iter().any(|agent| agent.id == "grok:session-local"));
        assert!(tops.iter().any(|agent| agent.id == "grok:bc-merge"));
        assert!(tops.iter().all(|agent| agent.children.is_empty()));
        assert!(agents.iter().all(|a| !a.id.starts_with("cloud:hub:")));
    }

    #[test]
    fn finished_cloud_run_remains_its_own_row() {
        let bots = BotMap::defaults();
        let finished_at = 1_799_999_000_000_i64;
        let req = SnapshotRequest {
            now_ms: finished_at + 20 * 60_000,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        };
        let mut done = cloud_child(
            "done",
            "grokagatchi",
            "Wrap-up",
            finished_at,
            AgentState::Done,
        );
        done.started_at = "2026-12-01T08:00:00.000Z".into();
        done.last_activity_ms = finished_at;
        let mut agents = vec![done];
        fold_cloud_groups(&mut agents, &req, &bots);
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0].id, "grok:done");
        assert_eq!(agents[0].bot, "Grokagatchi");
        assert_eq!(agents[0].plain_activity, "Finished");
        assert!(agents[0].parent_id.is_none());
    }
}
