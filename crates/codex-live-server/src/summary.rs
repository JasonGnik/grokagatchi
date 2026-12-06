//! Merges per-source snapshots into the wire [`Summary`].

use crate::naming::BotMap;
use crate::source::{SessionSource, SnapshotRequest};
use crate::time::{iso_from_ms, parse_iso_ms};
use codex_live_types::active::active_ids;
use codex_live_types::{
    Agent, AgentState, Attention, BotSummary, Counts, Liveness, Provider, SessionOrigin, Summary,
    TokenSource, Tokens, SCHEMA_VERSION,
};
use std::collections::{BTreeMap, HashSet};

pub fn build_summary(
    sources: &[Box<dyn SessionSource>],
    req: &SnapshotRequest,
    bots: &BotMap,
) -> Summary {
    let mut agents = Vec::new();
    let mut processes = Vec::new();
    let mut statuses = Vec::new();
    let mut rate = None;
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
    limits.sort_by_key(|a| std::cmp::Reverse(a.0));
    if let Some((at, limit)) = limits.first() {
        rate = Some((*at, limit.clone()));
    }
    agents.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    fold_cloud_groups(&mut agents, req, bots);

    let (counts, bots) = fill_counts(&agents, threads_total);

    let mut rate_limits: Vec<_> = limits.into_iter().map(|(_, limit)| limit).collect();
    rate_limits.sort_by_key(|limit| limit.provider as u8);
    let weekly = rate.as_ref().and_then(|(_, r)| r.weekly.as_ref());
    Summary {
        schema_version: SCHEMA_VERSION,
        updated_at: iso_from_ms(req.now_ms),
        updated_at_ms: req.now_ms,
        weekly_limit_percent: weekly.map(|w| w.used_percent),
        weekly_reset_at: weekly.and_then(|w| w.resets_at.clone()),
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
        .agents
        .retain(|agent| !agent.id.starts_with("cloud:hub:") || !agent.children.is_empty());
    summary
}

const CLOUD_HUB_PREFIX: &str = "cloud:hub:";

/// Recent cloud runs fold under the Grok Bot/project (repo folder map), not the provider.
fn fold_cloud_groups(agents: &mut Vec<Agent>, req: &SnapshotRequest, bots: &BotMap) {
    let window_ms = req.window_ms.max(0);
    let mut rest = Vec::new();
    let mut by_project: BTreeMap<String, Vec<Agent>> = BTreeMap::new();
    for agent in agents.drain(..) {
        if agent.id.starts_with(CLOUD_HUB_PREFIX) {
            continue;
        }
        if agent.source != SessionOrigin::Cloud || agent.parent_id.is_some() {
            rest.push(agent);
            continue;
        }
        if agent.plain_activity.eq_ignore_ascii_case("archived") {
            continue;
        }
        if req.now_ms.saturating_sub(agent.last_activity_ms) > window_ms {
            continue;
        }
        let slug = cloud_repo_slug(&agent);
        let key = bots.bot_for_repo_slug(&slug);
        by_project.entry(key).or_default().push(agent);
    }
    for (bot_name, members) in by_project {
        attach_cloud_project(&mut rest, &bot_name, members, req, bots);
    }
    *agents = rest;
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
        Provider::Claude | Provider::Gemini | Provider::Unknown => "Cloud".into(),
    }
}

fn attach_cloud_project(
    rest: &mut Vec<Agent>,
    bot_name: &str,
    mut members: Vec<Agent>,
    req: &SnapshotRequest,
    _bots: &BotMap,
) {
    if members.is_empty() {
        return;
    }
    members.sort_by(|a, b| {
        a.started_at
            .cmp(&b.started_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    let slug = members
        .iter()
        .find_map(|m| m.worktree.clone())
        .unwrap_or_else(|| bot_name.to_ascii_lowercase().replace(' ', "-"));
    let hub_id = if let Some(idx) = rest.iter().position(|a| {
        a.parent_id.is_none() && a.source != SessionOrigin::Cloud && a.bot == bot_name
    }) {
        rest[idx].id.clone()
    } else {
        format!("{CLOUD_HUB_PREFIX}{slug}")
    };
    let merge_into_local = rest
        .iter()
        .any(|a| a.id == hub_id && a.source != SessionOrigin::Cloud);

    let mut child_ids = Vec::new();
    for mut member in members {
        member.parent_id = Some(hub_id.clone());
        member.depth = 1;
        member.children.clear();
        member.nickname = member
            .nickname
            .take()
            .or_else(|| cloud_title_nickname(&member))
            .or_else(|| legacy_cloud_bot_nickname(&member.bot, member.provider));
        member.worktree = Some(provider_cloud_label(member.provider));
        member.bot = bot_name.to_string();
        child_ids.push(member.id.clone());
        rest.push(member);
    }

    let refs: Vec<&Agent> = rest
        .iter()
        .filter(|agent| agent.parent_id.as_deref() == Some(hub_id.as_str()))
        .collect();
    let rollup = cloud_lead_fields(&refs, req.now_ms);
    if merge_into_local {
        if let Some(lead) = rest.iter_mut().find(|a| a.id == hub_id) {
            for id in child_ids {
                if !lead.children.contains(&id) {
                    lead.children.push(id);
                }
            }
            apply_cloud_rollup(lead, &rollup);
        }
    } else {
        let hub = synthesize_cloud_hub(&hub_id, bot_name, &refs, child_ids, &rollup);
        rest.push(hub);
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

struct CloudRollup {
    state: AgentState,
    status: String,
    plain_activity: String,
    current_activity: String,
    attention: Attention,
    liveness: Liveness,
    started_at: String,
    ended_at: Option<String>,
    last_activity_ms: i64,
    tokens: Tokens,
}

fn cloud_lead_fields(children: &[&Agent], now_ms: i64) -> CloudRollup {
    let pick = |pred: fn(&Agent) -> bool| -> Option<&Agent> {
        children
            .iter()
            .copied()
            .filter(|a| pred(a))
            .max_by_key(|a| a.last_activity_ms)
    };
    let working: Vec<&Agent> = children
        .iter()
        .copied()
        .filter(|a| matches!(a.state, AgentState::Working | AgentState::Thinking))
        .collect();
    let lead = if !working.is_empty() {
        working
            .iter()
            .copied()
            .max_by_key(|a| parse_iso_ms(&a.started_at).unwrap_or(0))
    } else {
        pick(|a| a.attention == Attention::Error || a.state == AgentState::Error)
            .or_else(|| children.iter().copied().max_by_key(|a| a.last_activity_ms))
    };
    let liveness = if children.iter().any(|a| a.liveness == Liveness::Live) {
        Liveness::Live
    } else if children.iter().any(|a| a.liveness == Liveness::Recent) {
        Liveness::Recent
    } else {
        Liveness::Inactive
    };
    let last_activity_ms = children
        .iter()
        .map(|a| a.last_activity_ms)
        .max()
        .unwrap_or(0);
    if let Some(lead) = lead {
        let (plain_activity, current_activity) = if working.iter().any(|c| c.id == lead.id) {
            let line = hub_title_and_step(lead);
            (line.clone(), line)
        } else if let Some(done) = children.iter().copied().max_by_key(|a| a.last_activity_ms) {
            let line = format!(
                "done {} ago",
                minutes_ago_duration(now_ms.saturating_sub(done.last_activity_ms))
            );
            (line.clone(), line)
        } else {
            (lead.plain_activity.clone(), lead.current_activity.clone())
        };
        let state = lead.state;
        let status = lead.status.clone();
        let started_at = if !working.is_empty() {
            working
                .iter()
                .filter_map(|a| parse_iso_ms(&a.started_at))
                .max()
                .map(iso_from_ms)
                .unwrap_or_else(|| lead.started_at.clone())
        } else {
            lead.started_at.clone()
        };
        let ended_at = if working.is_empty() {
            lead.ended_at.clone()
        } else {
            None
        };
        return CloudRollup {
            state,
            status,
            plain_activity,
            current_activity,
            attention: lead.attention,
            liveness,
            started_at,
            ended_at,
            last_activity_ms,
            tokens: sum_tokens(children),
        };
    }
    CloudRollup {
        state: AgentState::Done,
        status: AgentState::Done.as_status().to_string(),
        plain_activity: "Finished".into(),
        current_activity: "finished".into(),
        attention: Attention::None,
        liveness,
        started_at: String::new(),
        ended_at: None,
        last_activity_ms,
        tokens: sum_tokens(children),
    }
}

fn minutes_ago_duration(delta_ms: i64) -> String {
    let mins = (delta_ms / 60_000).max(0);
    if mins < 60 {
        format!("{mins}m")
    } else {
        let h = mins / 60;
        let m = mins % 60;
        if m == 0 {
            format!("{h}h")
        } else {
            format!("{h}h {m}m")
        }
    }
}

fn hub_title_and_step(lead: &Agent) -> String {
    let title = lead
        .nickname
        .as_deref()
        .or(lead.goal.as_deref())
        .filter(|s| !s.is_empty())
        .unwrap_or("Cloud run");
    let step = lead.plain_activity.trim();
    if step.is_empty() || step.eq_ignore_ascii_case("running in the cloud") {
        title.to_string()
    } else if step.contains('·') {
        step.to_string()
    } else {
        format!("{title} · {step}")
    }
}

fn apply_cloud_rollup(lead: &mut Agent, rollup: &CloudRollup) {
    let local_live = matches!(lead.state, AgentState::Working | AgentState::Thinking);
    let cloud_live = rollup.liveness == Liveness::Live;
    if local_live && !cloud_live {
        return;
    }
    lead.state = rollup.state;
    lead.status = rollup.status.clone();
    lead.plain_activity = rollup.plain_activity.clone();
    lead.current_activity = rollup.current_activity.clone();
    lead.attention = rollup.attention;
    lead.liveness = rollup.liveness;
    lead.started_at = rollup.started_at.clone();
    lead.ended_at = rollup.ended_at.clone();
    lead.last_activity_ms = rollup.last_activity_ms;
    lead.last_activity_at = iso_from_ms(rollup.last_activity_ms);
    lead.tokens = rollup.tokens.clone();
}

fn synthesize_cloud_hub(
    hub_id: &str,
    bot: &str,
    children: &[&Agent],
    child_ids: Vec<String>,
    rollup: &CloudRollup,
) -> Agent {
    let provider = children
        .first()
        .map(|c| c.provider)
        .unwrap_or(Provider::Grok);
    Agent {
        id: hub_id.to_string(),
        parent_id: None,
        provider,
        source: SessionOrigin::Cloud,
        color: None,
        server: None,
        bot: bot.to_string(),
        nickname: None,
        state: rollup.state,
        status: rollup.status.clone(),
        current_activity: rollup.current_activity.clone(),
        plain_activity: rollup.plain_activity.clone(),
        steps: Vec::new(),
        attention: rollup.attention,
        recent_log: Vec::new(),
        tokens: rollup.tokens.clone(),
        model: None,
        started_at: rollup.started_at.clone(),
        ended_at: rollup.ended_at.clone(),
        liveness: rollup.liveness,
        pid: None,
        cwd: String::new(),
        worktree: None,
        reasoning_effort: None,
        git_branch: None,
        pr_url: None,
        goal: None,
        agent_path: None,
        depth: 0,
        children: child_ids,
        last_activity_at: iso_from_ms(rollup.last_activity_ms),
        last_activity_ms: rollup.last_activity_ms,
    }
}

fn sum_tokens(children: &[&Agent]) -> Tokens {
    let mut out = Tokens {
        cached_input: 0,
        uncached_input: 0,
        output: 0,
        reasoning: 0,
        total: 0,
        context_window: None,
        last_turn_input: None,
        source: TokenSource::None,
        new_tokens: 0,
    };
    let mut any_rollout = false;
    for child in children {
        let t = &child.tokens;
        if t.source == TokenSource::Rollout {
            any_rollout = true;
        }
        out.cached_input = out.cached_input.saturating_add(t.cached_input);
        out.uncached_input = out.uncached_input.saturating_add(t.uncached_input);
        out.output = out.output.saturating_add(t.output);
        out.reasoning = out.reasoning.saturating_add(t.reasoning);
        out.total = out.total.saturating_add(t.total);
        out.new_tokens = out.new_tokens.saturating_add(t.new_tokens);
    }
    if any_rollout {
        out.source = TokenSource::Rollout;
    }
    out
}

fn fill_counts(agents: &[Agent], threads_total: u32) -> (Counts, Vec<BotSummary>) {
    let mut counts = Counts {
        agents: agents.len() as u32,
        threads_total,
        ..Counts::default()
    };
    let mut bots: BTreeMap<String, BotSummary> = BTreeMap::new();
    for a in agents {
        let s = &mut counts.by_state;
        match a.state {
            AgentState::Working => s.working += 1,
            AgentState::Thinking => s.thinking += 1,
            AgentState::Idle => s.idle += 1,
            AgentState::Done => s.done += 1,
            AgentState::Error => s.error += 1,
            AgentState::Unknown => s.idle += 1,
        }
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
    use codex_live_types::Attention;

    fn cloud_child(id: &str, slug: &str, title: &str, ms: i64, state: AgentState) -> Agent {
        Agent {
            id: format!("grok:{id}"),
            parent_id: None,
            provider: Provider::Grok,
            source: SessionOrigin::Cloud,
            color: None,
            server: None,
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
            git_branch: None,
            pr_url: None,
            goal: None,
            agent_path: None,
            depth: 0,
            children: vec![],
            last_activity_at: iso_from_ms(ms),
            last_activity_ms: ms,
        }
    }

    #[test]
    fn twelve_grok_cloud_agents_fold_to_grokagatchi() {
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
        assert_eq!(grokagatchi[0].agents, 14, "hub plus thirteen sub-agents");
        let hub = agents
            .iter()
            .find(|agent| agent.id == "cloud:hub:grokagatchi")
            .expect("hub");
        assert!(hub.parent_id.is_none());
        assert_eq!(hub.bot, "Grokagatchi");
        assert_eq!(hub.children.len(), 13);
        assert!(
            hub.plain_activity.contains("Cloud agent sources")
                && hub.plain_activity.contains("Editing summary.rs")
        );
        let subs: Vec<_> = agents
            .iter()
            .filter(|agent| agent.parent_id.as_deref() == Some("cloud:hub:grokagatchi"))
            .collect();
        assert_eq!(subs.len(), 13);
        assert!(subs
            .iter()
            .all(|agent| agent.worktree.as_deref() == Some("Grok Build")));
    }

    #[test]
    fn cloud_hub_started_at_is_latest_working_run() {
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
        let hub = agents
            .iter()
            .find(|agent| agent.id == "cloud:hub:grokagatchi")
            .expect("hub");
        assert_eq!(hub.started_at, new_start);
        assert!(!hub.started_at.contains(old_start));
    }

    #[test]
    fn cloud_children_merge_into_local_bot_with_same_name() {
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
        assert_eq!(tops.len(), 1, "one top-level Grokagatchi row");
        assert_eq!(tops[0].id, "grok:session-local");
        assert!(tops[0].children.iter().any(|id| id == "grok:bc-merge"));
        assert!(agents.iter().all(|a| !a.id.starts_with("cloud:hub:")));
    }

    #[test]
    fn cloud_hub_done_shows_ago_not_oldest_start() {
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
        let hub = agents
            .iter()
            .find(|agent| agent.id == "cloud:hub:grokagatchi")
            .expect("hub");
        assert!(hub.plain_activity.starts_with("done "));
        assert!(hub.plain_activity.contains("20m ago"));
    }
}
