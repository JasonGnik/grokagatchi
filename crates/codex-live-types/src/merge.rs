//! Merge summaries from more than one codex-live server into the one tree the popup draws.
//!
//! Parsers never do this. A single server keeps its original agent ids, matching
//! `GET /summary`. Two or more servers get a host label on each agent and
//! ids namespaced with a unit separator, so trees from different machines cannot collide.

use crate::{Agent, BotSummary, Counts, Liveness, Provider, RateLimits, RateWindow, Summary};
use std::collections::BTreeMap;

const SEP: char = '\u{1f}';

/// `http://127.0.0.1:8787/` → `127.0.0.1:8787`.
pub fn host_label(url: &str) -> String {
    let trimmed = url.trim_end_matches('/');
    trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed)
        .to_string()
}

fn tag(label: &str, id: &str) -> String {
    format!("{label}{SEP}{id}")
}

fn tag_agent(agent: &Agent, label: &str) -> Agent {
    let mut out = agent.clone();
    out.id = tag(label, &agent.id);
    out.parent_id = agent.parent_id.as_ref().map(|id| tag(label, id));
    out.children = agent.children.iter().map(|id| tag(label, id)).collect();
    out.server = Some(label.to_string());
    out
}

fn provider_ord(provider: Provider) -> u8 {
    match provider {
        Provider::Codex => 0,
        Provider::Claude => 1,
        Provider::Gemini => 2,
        Provider::Grok => 3,
        Provider::OpenCode => 4,
        Provider::Unknown => 5,
    }
}

fn latest_weekly(limits: &[RateLimits]) -> Option<&RateWindow> {
    limits
        .iter()
        .max_by_key(|r| &r.observed_at)?
        .weekly
        .as_ref()
}

fn current_limits(summary: &Summary) -> impl Iterator<Item = RateLimits> + '_ {
    summary
        .rate_limits
        .iter()
        .cloned()
        .map(|r| r.current_at(summary.updated_at_ms))
}

/// `multi` is true when the client is configured with more than one server, even if only one
/// has delivered a summary yet. That keeps the host tag stable as the others connect.
pub fn merge_summaries(parts: &[(String, Summary)], multi: bool) -> Option<Summary> {
    if parts.is_empty() {
        return None;
    }
    if !multi && parts.len() == 1 {
        let mut summary = parts[0].1.clone();
        if !summary.rate_limits.is_empty() {
            summary.rate_limits = current_limits(&parts[0].1).collect();
            let weekly = latest_weekly(&summary.rate_limits);
            summary.weekly_limit_percent = weekly.map(|w| w.used_percent);
            summary.weekly_reset_at = weekly.and_then(|w| w.resets_at.clone());
        } else if summary
            .weekly_reset_at
            .as_ref()
            .is_some_and(|reset| reset.has_elapsed(summary.updated_at_ms))
        {
            summary.weekly_limit_percent = None;
            summary.weekly_reset_at = None;
        }
        return Some(summary);
    }
    let newest = parts
        .iter()
        .max_by_key(|(_, summary)| summary.updated_at_ms)
        .map(|(_, summary)| summary)
        .expect("non-empty");
    let mut agents = Vec::new();
    let mut processes = Vec::new();
    let mut sources = Vec::new();
    let mut rate_limits = Vec::new();
    let mut threads_total = 0u32;
    for (url, summary) in parts {
        let label = host_label(url);
        agents.extend(summary.agents.iter().map(|agent| tag_agent(agent, &label)));
        processes.extend(summary.processes.iter().cloned());
        sources.extend(summary.sources.iter().cloned());
        rate_limits.extend(current_limits(summary));
        threads_total += summary.counts.threads_total;
    }
    agents.sort_by(|a, b| {
        b.last_activity_ms
            .cmp(&a.last_activity_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut counts = Counts {
        agents: agents.len() as u32,
        threads_total,
        ..Counts::default()
    };
    let mut bots: BTreeMap<String, BotSummary> = BTreeMap::new();
    for agent in &agents {
        counts.by_state.record(agent.state);
        let live = agent.liveness == Liveness::Live;
        counts.live += u32::from(live);
        counts.recent += u32::from(agent.liveness == Liveness::Recent);
        let bot = bots.entry(agent.bot.clone()).or_insert_with(|| BotSummary {
            bot: agent.bot.clone(),
            agents: 0,
            live: 0,
        });
        bot.agents += 1;
        bot.live += u32::from(live);
    }
    let mut bots: Vec<BotSummary> = bots.into_values().collect();
    bots.sort_by(|a, b| b.live.cmp(&a.live).then_with(|| a.bot.cmp(&b.bot)));
    let weekly = latest_weekly(&rate_limits).cloned();
    rate_limits.sort_by(|a, b| {
        provider_ord(a.provider)
            .cmp(&provider_ord(b.provider))
            .then_with(|| a.observed_at.cmp(&b.observed_at))
    });
    Some(Summary {
        schema_version: newest.schema_version,
        updated_at: newest.updated_at.clone(),
        updated_at_ms: newest.updated_at_ms,
        weekly_limit_percent: weekly.as_ref().map(|window| window.used_percent),
        weekly_reset_at: weekly.and_then(|window| window.resets_at),
        rate_limits,
        counts,
        bots,
        processes,
        agents,
        sources,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Summary {
        serde_json::from_str(include_str!("../../../samples/summary.fixtures.json")).unwrap()
    }

    #[test]
    fn one_server_keeps_ids_weekly_percent_and_omits_the_host() {
        let summary = sample();
        let id = summary.agents[0].id.clone();
        let weekly = summary.weekly_limit_percent;
        let limits = summary.rate_limits.len();
        let merged = merge_summaries(&[("http://127.0.0.1:8787".into(), summary)], false).unwrap();
        assert_eq!(merged.agents[0].id, id);
        assert_eq!(merged.agents[0].server, None);
        assert_eq!(merged.weekly_limit_percent, weekly);
        assert_eq!(merged.rate_limits.len(), limits);
        assert!(merged
            .rate_limits
            .iter()
            .any(|limit| limit.provider == Provider::Codex));
    }

    #[test]
    fn legacy_top_level_only_window_expires() {
        let mut summary = sample();
        summary.rate_limits.clear();
        summary.updated_at_ms = summary.weekly_reset_at.as_ref().unwrap().epoch * 1000;
        let merged = merge_summaries(&[("alpha".into(), summary)], false).unwrap();
        assert_eq!(merged.weekly_limit_percent, None);
        assert_eq!(merged.weekly_reset_at, None);
    }

    #[test]
    fn expired_newest_observation_supersedes_an_older_live_window() {
        let mut old = sample();
        old.rate_limits[0].observed_at = "2026-12-04T21:45:00.000Z".into();
        let mut latest = sample();
        latest.updated_at_ms = latest.weekly_reset_at.as_ref().unwrap().epoch * 1000;
        let mut parts = vec![("alpha".into(), latest)];
        for multi in [false, true] {
            if multi {
                parts.push(("beta".into(), old.clone()));
            }
            let merged = merge_summaries(&parts, multi).unwrap();
            assert_eq!(merged.weekly_limit_percent, None);
            assert_eq!(merged.weekly_reset_at, None);
            let row = merged.rate_limits.last().unwrap();
            assert!(row.weekly.is_none());
            assert_eq!(row.observed_at, parts[0].1.rate_limits[0].observed_at);
            assert_eq!(row.credits, parts[0].1.rate_limits[0].credits);
            if multi {
                assert!(merged.rate_limits[0].weekly.is_some());
            }
        }
    }

    #[test]
    fn two_servers_namespace_the_tree_and_keep_both_limit_rows() {
        let left = sample();
        let right = sample();
        let parent = left
            .agents
            .iter()
            .find(|agent| !agent.children.is_empty())
            .unwrap()
            .clone();
        let child_id = parent.children[0].clone();
        let merged = merge_summaries(
            &[
                ("http://127.0.0.1:8787".into(), left),
                ("http://10.0.0.8:8787/".into(), right),
            ],
            true,
        )
        .unwrap();
        let label = "127.0.0.1:8787";
        let tagged_parent = merged
            .agents
            .iter()
            .find(|agent| agent.id == format!("{label}\u{1f}{}", parent.id))
            .unwrap();
        assert_eq!(tagged_parent.server.as_deref(), Some(label));
        assert!(tagged_parent
            .children
            .iter()
            .any(|id| id == &format!("{label}\u{1f}{child_id}")));
        let tagged_child = merged
            .agents
            .iter()
            .find(|agent| agent.id == format!("{label}\u{1f}{child_id}"))
            .unwrap();
        assert_eq!(
            tagged_child.parent_id.as_deref(),
            Some(tagged_parent.id.as_str())
        );
        assert_eq!(tagged_child.server.as_deref(), Some(label));
        assert!(merged
            .agents
            .iter()
            .any(|agent| agent.server.as_deref() == Some("10.0.0.8:8787")));
        assert_eq!(merged.rate_limits.len(), 2);
        assert_eq!(merged.weekly_limit_percent, Some(94.0));
        assert_eq!(merged.counts.agents as usize, merged.agents.len());
    }
}
