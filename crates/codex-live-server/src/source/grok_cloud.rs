//! Grok Build cloud agents: `GET https://api.cursor.com/v1/agents`.
//!
//! Auth is `GROK_DASHBOARD_API_KEY` (a Grok Dashboard user API key). A missing key
//! skips this source quietly: nothing is logged and nothing is invented. The list
//! is polled every 15s. An ACTIVE agent also gets `GET /v1/agents/{id}` and its
//! latest run. `GET /v1/agents/{id}/usage` is slower and is not called on every
//! poll. `429` honors `Retry-After`.
//!
//! Mapped onto the shared [`Agent`] (`source = cloud`, id `grok:` + the bc- id):
//!
//! | Cloud field | Agent field |
//! |---|---|
//! | run `CREATING` / `RUNNING` / `WAITING_FOR_BACKGROUND_WORK` | `state = working` |
//! | last run `FINISHED` and agent `IDLE` | `state = done` |
//! | run `ERROR` | `state = error` |
//! | `CANCELLED` / `EXPIRED` / `ARCHIVED` | `state = done` |
//! | latest run `createdAt` | `started_at` (this run, not the agent's first launch) |
//! | `git.branches[].prUrl` (first) | `pr_url` |
//! | `git.branches[].branch` (first) | `git_branch` |
//! | short agent `name`, else `repos[].url` or `repoUrl` | `bot`: `Grok Build · {name}`, else the repo, else `Grok Build` |
//! | `usage.cacheReadTokens` | `tokens.cached_input` |
//! | `usage.outputTokens` | `tokens.output` |
//! | `usage.totalTokens` | `tokens.total` |
//! | — | `uncached_input` stays 0. `new_tokens` is output only, so cache is not spend |
//! | — | `pid` stays null. `model` stays unset. `needs_you` stays unused |
//! | — | `parent_id` and `children` stay empty. A cloud agent is not a helper |
//!
//! `plain_activity` is a status phrase (`Running in the cloud`, `Waiting on background work`,
//! `Opened a pull request`). A short agent name may label the tile. Prompt-like names
//! and run `result` text are not copied. `recent_log` is one row per run, newest last
//! (the log screen shows the latest run first). The row is the commit subjects pushed
//! during that run, plus `Finished in 14 min`, `Failed`, `Cancelled`, or `Still running`.
//! A running row names the current step when the run stream has a tool call (`Editing src/app.ts`,
//! `Running tests`, `Ran cargo`). Runs are fetched only for ACTIVE agents and agents updated in
//! the last 24 hours, and the list is cached until `updatedAt` changes. Commit subjects come
//! from GitHub and are cached per run. The pull request title is `goal`.
//! Token counts use `tokens.source = rollout` so the current LCD shows this run's
//! tokens apart from cache. The numbers come from the usage endpoint, not a rollout file.

use super::cloud_activity::{self, CloudRunSummary, CommitPoint, RepoRef, RunOutcome};
use super::cloud_http::{self, basic_authorization, CloudGet, GithubGet};
use super::{SessionSource, SnapshotRequest, SourceHealth, SourceSnapshot};
use crate::time::{iso_from_ms, parse_iso_ms};
use codex_live_types::{
    Agent, AgentState, Attention, Liveness, LogEntry, LogKind, Provider, SessionOrigin,
    SourceStatus, TokenSource, Tokens,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

const LIST_LIMIT: u32 = 100;
const MAX_ACTIVE_DETAILS: usize = 20;
const MAX_USAGE_PER_POLL: usize = 4;
const MAX_RUN_LISTS: usize = 8;
const MAX_RUNS: usize = crate::phrase::ACTIVITY_CAP;
const RUN_HISTORY_MS: i64 = 24 * 3_600_000;

pub const REJECTED: &str = "grok cloud rejected the API key";
pub const RATE_LIMITED: &str = "grok cloud rate limited";
pub const UNREADABLE: &str = "grok cloud returned unreadable JSON";

#[derive(Clone)]
pub struct GrokCloudSource {
    poll: super::cloud_poll::Poll,
    key: Option<String>,
    base: String,
    poll_ms: i64,
    usage_ms: i64,
    http: Arc<dyn CloudGet>,
    github: Arc<dyn GithubGet>,
    /// GitHub bearer token. Never logged and never sent to the Cloud Agents API.
    github_token: Option<String>,
    /// `https://api.github.com`, or a loopback stand-in for tests.
    github_base: String,
    cache: Arc<Mutex<Cache>>,
}

struct Cache {
    retry_until_ms: i64,
    agents: Vec<Agent>,
    threads_total: u32,
    error: Option<String>,
    runs: HashMap<String, RunView>,
    /// Run list keyed by agent id. The stamp is the agent `updatedAt` it was fetched for.
    run_lists: HashMap<String, (i64, Vec<RunView>)>,
    usage: HashMap<String, (i64, Tokens)>,
    logged: Option<String>,
    /// Safe commit subjects for a finished run. A running run is recomputed from `branch_github`.
    run_subjects: HashMap<String, Vec<String>>,
    /// Latest safe step for a run, and when the stream was read.
    run_steps: HashMap<String, (i64, String)>,
    /// GitHub commits payload per branch, and when that branch was last fetched.
    branch_github: HashMap<String, BranchGithubState>,
    /// Terminal runs that were matched against a fetched branch and stayed empty.
    run_subject_sweeps: HashMap<String, i64>,
    pr_titles: HashMap<String, String>,
    /// Do not call GitHub before this instant. Unauthenticated traffic stays near 60/hour.
    github_not_before_ms: i64,
    /// Do not open a run stream before this instant after a stream `429`.
    stream_not_before_ms: i64,
}

/// Cached GitHub commits for one branch.
#[derive(Clone, Debug)]
struct BranchGithubState {
    fetched_at_ms: i64,
    quiet_until_ms: i64,
    points: Vec<CommitPoint>,
}

const BRANCH_GITHUB_TTL_MS: i64 = 60_000;

#[derive(Clone)]
struct RunView {
    id: String,
    status: String,
    created_ms: Option<i64>,
    updated_ms: Option<i64>,
    duration_ms: Option<i64>,
    branch: Option<String>,
    pr_url: Option<String>,
    repo_url: Option<String>,
}

struct Listed {
    id: String,
    status: String,
    created_ms: Option<i64>,
    updated_ms: Option<i64>,
    latest_run_id: Option<String>,
    repo_urls: Vec<String>,
    /// Short display name from the list payload. Used only when it is a safe label.
    name: Option<String>,
}

impl GrokCloudSource {
    pub fn new(
        key: Option<String>,
        base: String,
        poll_ms: i64,
        usage_ms: i64,
        http: Arc<dyn CloudGet>,
    ) -> Self {
        Self {
            key: key.filter(|k| !k.trim().is_empty()),
            base: base.trim().trim_end_matches('/').to_string(),
            poll_ms: poll_ms.max(1_000),
            usage_ms: usage_ms.max(poll_ms.max(1_000)),
            http,
            github: Arc::new(EmptyGithub),
            github_token: None,
            github_base: "https://api.github.com".to_string(),
            poll: Default::default(),
            cache: Arc::new(Mutex::new(Cache {
                retry_until_ms: 0,
                agents: Vec::new(),
                threads_total: 0,
                error: None,
                runs: HashMap::new(),
                run_lists: HashMap::new(),
                usage: HashMap::new(),
                logged: None,
                run_subjects: HashMap::new(),
                run_steps: HashMap::new(),
                branch_github: HashMap::new(),
                run_subject_sweeps: HashMap::new(),
                pr_titles: HashMap::new(),
                github_not_before_ms: 0,
                stream_not_before_ms: 0,
            })),
        }
    }

    pub fn with_github(mut self, github: Arc<dyn GithubGet>, token: Option<String>) -> Self {
        self.github = github;
        self.github_token = token.filter(|token| !token.trim().is_empty());
        self
    }

    pub fn with_github_base(mut self, base: impl Into<String>) -> Self {
        let base = base.into();
        let base = base.trim().trim_end_matches('/').to_string();
        if base == "https://api.github.com"
            || base.starts_with("http://127.0.0.1:")
            || base.starts_with("http://localhost:")
        {
            self.github_base = base;
        }
        self
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Cache> {
        self.cache.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn log_once(cache: &mut Cache, msg: &str) {
        if cache.logged.as_deref() != Some(msg) {
            cloud_http::note(msg);
            cache.logged = Some(msg.to_string());
        }
    }

    fn refresh(&self, req: &SnapshotRequest) {
        let Some(key) = &self.key else {
            return;
        };
        let now = req.now_ms;
        let auth = basic_authorization(key);
        let list_url = format!("{}/v1/agents?limit={LIST_LIMIT}", self.base);
        let listed = self.http.get(&list_url, &auth);
        if listed.status == 429 {
            let wait = listed.retry_after_secs.unwrap_or(60).clamp(1, 900) as i64 * 1000;
            let mut cache = self.lock();
            cache.retry_until_ms = now.saturating_add(wait);
            cache.error = Some(RATE_LIMITED.into());
            Self::log_once(&mut cache, RATE_LIMITED);
            return;
        }
        if listed.status == 401 || listed.status == 403 {
            let mut cache = self.lock();
            cache.agents.clear();
            cache.threads_total = 0;
            cache.error = Some(REJECTED.into());
            Self::log_once(&mut cache, REJECTED);
            return;
        }
        if listed.status != 200 {
            let msg = if listed.status == 0 {
                "grok cloud list failed".to_string()
            } else {
                format!("grok cloud list failed (HTTP {})", listed.status)
            };
            let mut cache = self.lock();
            cache.error = Some(msg.clone());
            Self::log_once(&mut cache, &msg);
            return;
        }
        let page: Value = match serde_json::from_str(&listed.body) {
            Ok(v) => v,
            Err(_) => {
                let mut cache = self.lock();
                cache.error = Some(UNREADABLE.into());
                Self::log_once(&mut cache, UNREADABLE);
                return;
            }
        };
        let items = page
            .get("items")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut listed_agents = Vec::new();
        for item in &items {
            if let Some(row) = parse_listed(item) {
                listed_agents.push(row);
            }
        }
        let threads_total = listed_agents.len() as u32;
        let mut usage_left = MAX_USAGE_PER_POLL;
        let mut runs = HashMap::new();
        let mut run_lists = HashMap::new();
        let mut usage = HashMap::new();
        {
            let cache = self.lock();
            runs.clone_from(&cache.runs);
            run_lists.clone_from(&cache.run_lists);
            usage.clone_from(&cache.usage);
        }
        let mut history: Vec<&Listed> = listed_agents
            .iter()
            .filter(|row| wants_run_history(row, now))
            .collect();
        history.sort_by(|a, b| {
            let rank = |row: &Listed| {
                if row.status.eq_ignore_ascii_case("ACTIVE") {
                    0
                } else {
                    1
                }
            };
            rank(a)
                .cmp(&rank(b))
                .then(b.updated_ms.unwrap_or(0).cmp(&a.updated_ms.unwrap_or(0)))
        });
        let mut lists_left = MAX_RUN_LISTS;
        let mut lists_fresh: HashSet<String> = HashSet::new();
        for row in &history {
            let stamp = row.updated_ms.unwrap_or(0);
            if run_lists.get(&row.id).is_some_and(|(at, _)| *at == stamp) {
                lists_fresh.insert(row.id.clone());
                continue;
            }
            if lists_left == 0 {
                continue;
            }
            lists_left -= 1;
            match self.fetch(
                &format!("/v1/agents/{}/runs?limit={MAX_RUNS}", row.id),
                &auth,
            ) {
                Fetch::Limited(secs) => {
                    self.limited(now, secs);
                    return;
                }
                Fetch::Body(body) => {
                    run_lists.insert(row.id.clone(), (stamp, parse_run_list(&body)));
                }
                Fetch::Miss => {}
            }
        }
        let mut detail_ids = Vec::new();
        for row in &listed_agents {
            let active = row.status.eq_ignore_ascii_case("ACTIVE");
            if active && detail_ids.len() < MAX_ACTIVE_DETAILS {
                detail_ids.push(row.id.clone());
            }
            let list_fresh = lists_fresh.contains(&row.id);
            let tracked = detail_ids.iter().any(|id| id == &row.id);
            if wants_run_history(row, now)
                && row.latest_run_id.is_some()
                && (tracked || !list_fresh)
            {
                if let Some(id) = row.latest_run_id.as_deref().filter(|id| safe_id(id)) {
                    // A detail cached for a previous updatedAt must not cover the new list.
                    if !list_fresh {
                        runs.remove(id);
                    }
                    if !runs.contains_key(id) {
                        match self.fetch(&format!("/v1/agents/{}/runs/{id}", row.id), &auth) {
                            Fetch::Limited(secs) => {
                                self.limited(now, secs);
                                return;
                            }
                            Fetch::Body(body) => {
                                if let Some(mut run) = parse_run(&body) {
                                    if run.id.is_empty() {
                                        run.id = id.to_string();
                                    }
                                    runs.insert(id.to_string(), run);
                                }
                            }
                            Fetch::Miss => {}
                        }
                    }
                }
            }
            let stale = usage
                .get(&row.id)
                .map(|(at, _)| now.saturating_sub(*at) >= self.usage_ms)
                .unwrap_or(true);
            if stale && usage_left > 0 && !row.status.eq_ignore_ascii_case("ARCHIVED") {
                usage_left -= 1;
                match self.fetch(&format!("/v1/agents/{}/usage", row.id), &auth) {
                    Fetch::Limited(secs) => {
                        self.limited(now, secs);
                        return;
                    }
                    Fetch::Body(body) => {
                        if let Some(tokens) = usage_tokens(&body) {
                            usage.insert(row.id.clone(), (now, tokens));
                        }
                    }
                    Fetch::Miss => {}
                }
            }
        }
        let mut repos: HashMap<String, Vec<String>> = HashMap::new();
        for id in &detail_ids {
            match self.fetch(&format!("/v1/agents/{id}"), &auth) {
                Fetch::Limited(secs) => {
                    self.limited(now, secs);
                    return;
                }
                Fetch::Body(full) => {
                    if let Some(parsed) = parse_listed(&full) {
                        repos.insert(id.clone(), parsed.repo_urls);
                    }
                }
                Fetch::Miss => {}
            }
        }
        let mut subjects = HashMap::new();
        let mut steps = HashMap::new();
        let mut titles = HashMap::new();
        let mut branch_github = HashMap::new();
        let mut sweeps = HashMap::new();
        let mut github_not_before;
        let mut stream_not_before;
        {
            let cache = self.lock();
            subjects.clone_from(&cache.run_subjects);
            steps.clone_from(&cache.run_steps);
            titles.clone_from(&cache.pr_titles);
            branch_github.clone_from(&cache.branch_github);
            sweeps.clone_from(&cache.run_subject_sweeps);
            github_not_before = cache.github_not_before_ms;
            stream_not_before = cache.stream_not_before_ms;
        }
        self.fill_activity(
            now,
            &auth,
            &listed_agents,
            &run_lists,
            &runs,
            &mut GithubHold {
                subjects: &mut subjects,
                steps: &mut steps,
                titles: &mut titles,
                branch_github: &mut branch_github,
                sweeps: &mut sweeps,
                github_not_before: &mut github_not_before,
                stream_not_before: &mut stream_not_before,
            },
        );
        let agents = listed_agents
            .iter()
            .filter_map(|row| {
                let history = history_for(row, &run_lists, &runs);
                let run = row
                    .latest_run_id
                    .as_ref()
                    .and_then(|id| runs.get(id).cloned())
                    .or_else(|| {
                        history
                            .iter()
                            .find(|run| row.latest_run_id.as_deref() == Some(run.id.as_str()))
                            .cloned()
                    });
                let extra = repos.get(&row.id);
                let mut item = row.clone_meta();
                if let Some(urls) = extra {
                    if !urls.is_empty() {
                        item.repo_urls = urls.clone();
                    }
                }
                let tokens = usage.get(&row.id).map(|(_, t)| t.clone());
                let goal = run
                    .as_ref()
                    .and_then(|run| run.pr_url.as_ref())
                    .and_then(|url| titles.get(url))
                    .cloned();
                map_one(
                    &item,
                    run.as_ref(),
                    &history,
                    tokens.as_ref(),
                    Shown {
                        subjects: &subjects,
                        steps: &steps,
                        goal,
                    },
                    req,
                )
            })
            .collect();
        let mut cache = self.lock();
        cache.retry_until_ms = 0;
        cache.agents = agents;
        cache.threads_total = threads_total;
        cache.error = None;
        cache.logged = None;
        cache.runs = runs;
        cache.run_lists = run_lists;
        cache.usage = usage;
        cache.run_subjects = subjects;
        cache.run_steps = steps;
        cache.branch_github = branch_github;
        cache.run_subject_sweeps = sweeps;
        cache.pr_titles = titles;
        cache.github_not_before_ms = github_not_before;
        cache.stream_not_before_ms = stream_not_before;
    }

    /// Fills commit subjects, the current step, and pull request titles.
    /// Stream `429` backs off only the stream. GitHub commit work always runs and is cached.
    fn fill_activity(
        &self,
        now: i64,
        auth: &str,
        listed: &[Listed],
        lists: &HashMap<String, (i64, Vec<RunView>)>,
        details: &HashMap<String, RunView>,
        hold: &mut GithubHold<'_>,
    ) {
        let GithubHold {
            subjects,
            steps,
            titles,
            branch_github,
            sweeps,
            github_not_before,
            stream_not_before,
        } = hold;
        let mut streamed = false;
        let mut wanted_pr: Option<(String, String)> = None;
        for row in listed {
            if !wants_run_history(row, now) {
                continue;
            }
            let history = history_for(row, lists, details);
            for run in &history {
                if run.id.is_empty() {
                    continue;
                }
                let live = run_is_live(run);
                if live
                    && !streamed
                    && now >= **stream_not_before
                    && row.latest_run_id.as_deref() == Some(run.id.as_str())
                {
                    let fresh = steps
                        .get(&run.id)
                        .is_some_and(|(at, _)| now.saturating_sub(*at) < 15_000);
                    if !fresh {
                        streamed = true;
                        match self.http.get_events(
                            &format!("{}/v1/agents/{}/runs/{}/stream", self.base, row.id, run.id),
                            auth,
                        ) {
                            cloud_http::GetResponse {
                                status: 429,
                                retry_after_secs,
                                ..
                            } => {
                                let wait =
                                    retry_after_secs.unwrap_or(60).clamp(1, 900) as i64 * 1000;
                                **stream_not_before = now.saturating_add(wait);
                            }
                            cloud_http::GetResponse {
                                status: 200, body, ..
                            } => {
                                if let Some(label) = cloud_activity::step_from_stream(&body) {
                                    steps.insert(run.id.clone(), (now, label));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                let Some(repo) = cloud_activity::repo_branch(
                    run.repo_url
                        .as_deref()
                        .or_else(|| row.repo_urls.first().map(String::as_str)),
                    run.branch.as_deref(),
                    run.pr_url.as_deref(),
                ) else {
                    continue;
                };
                if let (Some(url), Some(pull)) =
                    (run.pr_url.clone(), repo.pull_url(&self.github_base))
                {
                    if !titles.contains_key(&url) {
                        wanted_pr = Some((url, pull));
                    }
                }
            }
        }
        let pick_ctx = BranchPick {
            listed,
            lists,
            details,
            subjects,
            sweeps,
            branches: branch_github,
            now,
        };
        let wanted = pick_branch_github_fetch(pick_ctx);
        let authed = self.github_token.is_some();
        let pace_ms: i64 = if authed { 15_000 } else { 60_000 };
        if now >= **github_not_before {
            let mut used = 0i64;
            let mut stopped = false;
            if let Some(repo) = wanted {
                let key = repo.key();
                let mut state = BranchGithubState {
                    fetched_at_ms: now,
                    quiet_until_ms: 0,
                    points: Vec::new(),
                };
                match self.github.get(
                    &repo.commits_url(&self.github_base),
                    self.github_token.as_deref(),
                ) {
                    cloud_http::GetResponse {
                        status: 429 | 403,
                        retry_after_secs,
                        ..
                    } => {
                        let wait = retry_after_secs.unwrap_or(60).clamp(1, 900) as i64 * 1000;
                        state.quiet_until_ms = now.saturating_add(wait);
                        **github_not_before = now.saturating_add(wait);
                        stopped = true;
                    }
                    cloud_http::GetResponse {
                        status: 200, body, ..
                    } => {
                        if let Ok(value) = serde_json::from_str::<Value>(&body) {
                            state.points = cloud_activity::commit_points(&value);
                        }
                        if state.points.is_empty() {
                            if let Some(pull) = repo.pull_commits_url(&self.github_base) {
                                if let cloud_http::GetResponse {
                                    status: 200, body, ..
                                } = self.github.get(&pull, self.github_token.as_deref())
                                {
                                    if let Ok(value) = serde_json::from_str::<Value>(&body) {
                                        state.points = cloud_activity::commit_points(&value);
                                    }
                                    used += 1;
                                }
                            }
                        }
                        clear_sweeps_for_branch(sweeps, listed, lists, details, &key, now);
                        used += 1;
                    }
                    _ => {
                        state.quiet_until_ms = now.saturating_add(pace_ms);
                        used += 1;
                    }
                }
                branch_github.insert(key, state);
            }
            if !stopped {
                let defer_pr = pick_branch_github_pass(
                    &BranchPick {
                        listed,
                        lists,
                        details,
                        subjects,
                        sweeps,
                        branches: branch_github,
                        now,
                    },
                    false,
                )
                .is_some();
                if !defer_pr {
                    if let Some((page, pull)) = wanted_pr.clone() {
                        match self.github.get(&pull, self.github_token.as_deref()) {
                            cloud_http::GetResponse {
                                status: 429 | 403,
                                retry_after_secs,
                                ..
                            } => {
                                let wait =
                                    retry_after_secs.unwrap_or(60).clamp(1, 900) as i64 * 1000;
                                **github_not_before = now.saturating_add(wait);
                                stopped = true;
                            }
                            cloud_http::GetResponse {
                                status: 200, body, ..
                            } => {
                                if let Ok(value) = serde_json::from_str::<Value>(&body) {
                                    if let Some(title) = cloud_activity::pr_title(&value) {
                                        titles.insert(page, title);
                                    }
                                }
                                used += 1;
                            }
                            _ => {
                                used += 1;
                            }
                        }
                    }
                }
            }
            if used > 0 && !stopped {
                **github_not_before = now.saturating_add(pace_ms.saturating_mul(used));
            }
        }
        for row in listed {
            if !wants_run_history(row, now) {
                continue;
            }
            for run in history_for(row, lists, details) {
                if run.id.is_empty() || terminal_subjects_locked(subjects, sweeps, &run.id, now) {
                    continue;
                }
                let Some(repo) = cloud_activity::repo_branch(
                    run.repo_url
                        .as_deref()
                        .or_else(|| row.repo_urls.first().map(String::as_str)),
                    run.branch.as_deref(),
                    run.pr_url.as_deref(),
                ) else {
                    continue;
                };
                let Some(state) = branch_github.get(&repo.key()) else {
                    continue;
                };
                let Some(start) = run.created_ms else {
                    continue;
                };
                let live = run_is_live(&run);
                let end = cloud_activity::run_window_end(
                    start,
                    run.duration_ms,
                    run.updated_ms,
                    live,
                    now,
                );
                let found = cloud_activity::subjects_in_window(&state.points, start, end);
                if live {
                    if !found.is_empty() {
                        subjects.insert(run.id.clone(), found);
                    } else {
                        subjects.remove(&run.id);
                    }
                } else if !found.is_empty() {
                    subjects.insert(run.id.clone(), found);
                } else {
                    sweeps.insert(run.id.clone(), now);
                    subjects.remove(&run.id);
                }
            }
        }
    }

    fn fetch(&self, path: &str, auth: &str) -> Fetch {
        let resp = self.http.get(&format!("{}{path}", self.base), auth);
        if resp.status == 429 {
            return Fetch::Limited(resp.retry_after_secs.unwrap_or(60));
        }
        if resp.status != 200 {
            return Fetch::Miss;
        }
        match serde_json::from_str(&resp.body) {
            Ok(v) => Fetch::Body(v),
            Err(_) => Fetch::Miss,
        }
    }

    fn limited(&self, now: i64, secs: u64) {
        let wait = secs.clamp(1, 900) as i64 * 1000;
        let mut cache = self.lock();
        cache.retry_until_ms = now.saturating_add(wait);
        cache.error = Some(RATE_LIMITED.into());
        Self::log_once(&mut cache, RATE_LIMITED);
    }
}

enum Fetch {
    Body(Value),
    Limited(u64),
    Miss,
}

struct EmptyGithub;

impl GithubGet for EmptyGithub {
    fn get(&self, _url: &str, _bearer: Option<&str>) -> cloud_http::GetResponse {
        cloud_http::GetResponse {
            status: 404,
            retry_after_secs: None,
            body: String::new(),
        }
    }
}

impl Listed {
    fn clone_meta(&self) -> Listed {
        Listed {
            id: self.id.clone(),
            status: self.status.clone(),
            created_ms: self.created_ms,
            updated_ms: self.updated_ms,
            latest_run_id: self.latest_run_id.clone(),
            repo_urls: self.repo_urls.clone(),
            name: self.name.clone(),
        }
    }
}

impl SessionSource for GrokCloudSource {
    fn provider(&self) -> Provider {
        Provider::Grok
    }

    fn refresh_cloud(&self, req: &SnapshotRequest) -> Option<std::thread::JoinHandle<()>> {
        if self.key.is_none() || req.now_ms < self.lock().retry_until_ms {
            return None;
        }
        let source = self.clone();
        let request = *req;
        self.poll.start(req.now_ms, self.poll_ms, move || {
            source.refresh(&request);
            source.lock().error.is_none()
        })
    }

    fn snapshot(&self, req: &SnapshotRequest) -> SourceSnapshot {
        if self.key.is_none() {
            return super::absent(Provider::Grok);
        }
        self.refresh_cloud(req);
        let cache = self.lock();
        let ok = cache.error.is_none();
        SourceSnapshot {
            present: true,
            agents: cache.agents.clone(),
            threads_total: cache.threads_total,
            rate_limits: None,
            processes: Vec::new(),
            status: SourceStatus {
                provider: Provider::Grok,
                source: SessionOrigin::Cloud,
                ok,
                process_scan: false,
                error: cache.error.clone(),
            },
        }
    }

    fn health(&self) -> SourceHealth {
        let warning = self.lock().error.clone();
        SourceHealth {
            present: false,
            store_readable: true,
            sessions_dir: true,
            process_scan: None,
            warning,
        }
    }
}

fn wants_run_history(row: &Listed, now: i64) -> bool {
    if row.status.eq_ignore_ascii_case("ARCHIVED") {
        return false;
    }
    if row.status.eq_ignore_ascii_case("ACTIVE") {
        return true;
    }
    row.updated_ms
        .is_some_and(|at| now.saturating_sub(at) <= RUN_HISTORY_MS)
}

fn history_for(
    row: &Listed,
    lists: &HashMap<String, (i64, Vec<RunView>)>,
    details: &HashMap<String, RunView>,
) -> Vec<RunView> {
    let mut runs = lists
        .get(&row.id)
        .map(|(_, runs)| runs.clone())
        .unwrap_or_default();
    if let Some(id) = &row.latest_run_id {
        if let Some(detail) = details.get(id) {
            if let Some(slot) = runs.iter_mut().find(|run| &run.id == id) {
                *slot = detail.clone();
            } else {
                runs.insert(0, detail.clone());
            }
        }
    }
    runs
}

struct GithubHold<'a> {
    subjects: &'a mut HashMap<String, Vec<String>>,
    steps: &'a mut HashMap<String, (i64, String)>,
    titles: &'a mut HashMap<String, String>,
    branch_github: &'a mut HashMap<String, BranchGithubState>,
    sweeps: &'a mut HashMap<String, i64>,
    github_not_before: &'a mut i64,
    stream_not_before: &'a mut i64,
}

fn branch_github_fresh(state: &BranchGithubState, now: i64) -> bool {
    now.saturating_sub(state.fetched_at_ms) < BRANCH_GITHUB_TTL_MS
}

fn branch_github_quiet(state: &BranchGithubState, now: i64) -> bool {
    now < state.quiet_until_ms
}

struct BranchPick<'a> {
    listed: &'a [Listed],
    lists: &'a HashMap<String, (i64, Vec<RunView>)>,
    details: &'a HashMap<String, RunView>,
    subjects: &'a HashMap<String, Vec<String>>,
    sweeps: &'a HashMap<String, i64>,
    branches: &'a HashMap<String, BranchGithubState>,
    now: i64,
}

fn pick_branch_github_fetch(ctx: BranchPick<'_>) -> Option<RepoRef> {
    pick_branch_github_pass(&ctx, false).or_else(|| pick_branch_github_pass(&ctx, true))
}

fn pick_branch_github_pass(ctx: &BranchPick<'_>, live_only: bool) -> Option<RepoRef> {
    let BranchPick {
        listed,
        lists,
        details,
        subjects,
        sweeps,
        branches,
        now,
    } = *ctx;
    let mut pick: Option<(RepoRef, i64)> = None;
    for row in listed {
        if !wants_run_history(row, now) {
            continue;
        }
        for run in history_for(row, lists, details) {
            if run.id.is_empty() {
                continue;
            }
            let live = run_is_live(&run);
            if live_only != live {
                continue;
            }
            if !live && terminal_subjects_locked(subjects, sweeps, &run.id, now) {
                continue;
            }
            let Some(repo) = cloud_activity::repo_branch(
                run.repo_url
                    .as_deref()
                    .or_else(|| row.repo_urls.first().map(String::as_str)),
                run.branch.as_deref(),
                run.pr_url.as_deref(),
            ) else {
                continue;
            };
            let key = repo.key();
            let Some(state) = branches.get(&key) else {
                let rank = -1_i64;
                match &pick {
                    None => pick = Some((repo, rank)),
                    Some((_, best)) if rank < *best => pick = Some((repo, rank)),
                    _ => {}
                }
                continue;
            };
            if branch_github_quiet(state, now) || branch_github_fresh(state, now) {
                continue;
            }
            let rank = state.fetched_at_ms;
            match &pick {
                None => pick = Some((repo, rank)),
                Some((_, best)) if rank < *best => pick = Some((repo, rank)),
                _ => {}
            }
        }
    }
    pick.map(|(repo, _)| repo)
}

struct Shown<'a> {
    subjects: &'a HashMap<String, Vec<String>>,
    steps: &'a HashMap<String, (i64, String)>,
    goal: Option<String>,
}

fn map_one(
    item: &Listed,
    run: Option<&RunView>,
    history: &[RunView],
    usage: Option<&Tokens>,
    shown: Shown<'_>,
    req: &SnapshotRequest,
) -> Option<Agent> {
    let Shown {
        subjects,
        steps,
        goal,
    } = shown;
    let (state, phrase, attention_kind) = classify(
        &item.status,
        run.map(|r| r.status.as_str()),
        run.and_then(|r| r.pr_url.as_deref()).is_some(),
    );
    let last_ms = [item.updated_ms, run.and_then(|r| r.updated_ms)]
        .into_iter()
        .flatten()
        .max()
        .unwrap_or(req.now_ms);
    let age = req.now_ms.saturating_sub(last_ms);
    if !matches!(state, AgentState::Working | AgentState::Thinking) && age > req.window_ms {
        return None;
    }
    let attention = match attention_kind {
        AttentionKind::None => Attention::None,
        AttentionKind::Error => Attention::Error,
        AttentionKind::FinishedIfRecent if age <= req.recent_ms => Attention::Finished,
        AttentionKind::FinishedIfRecent => Attention::None,
    };
    let liveness = if state == AgentState::Error {
        Liveness::Inactive
    } else if matches!(state, AgentState::Working | AgentState::Thinking) {
        Liveness::Live
    } else if age <= req.recent_ms {
        Liveness::Recent
    } else {
        Liveness::Inactive
    };
    let repo = item
        .repo_urls
        .iter()
        .find_map(|u| short_repo(u))
        .or_else(|| run.and_then(|r| r.repo_url.as_deref()).and_then(short_repo));
    let live = matches!(state, AgentState::Working | AgentState::Thinking);
    let step = run
        .and_then(|r| steps.get(&r.id))
        .map(|(_, label)| label.clone());
    let phrase = if live {
        step.clone().unwrap_or_else(|| phrase.to_string())
    } else {
        phrase.to_string()
    };
    let started_ms = run.and_then(|r| r.created_ms).or(item.created_ms);
    let ended_ms = if live {
        None
    } else {
        Some(
            match (
                run.and_then(|r| r.created_ms),
                run.and_then(|r| r.duration_ms),
            ) {
                (Some(start), Some(dur)) => start.saturating_add(dur.max(0)),
                _ => last_ms,
            },
        )
    };
    Some(Agent {
        id: format!("grok:{}", item.id),
        parent_id: None,
        provider: Provider::Grok,
        source: SessionOrigin::Cloud,
        color: None,
        server: None,
        origin_key: None,
        bot: repo.clone().unwrap_or_else(|| "grokagatchi".to_string()),
        nickname: cloud_task_title(item.name.as_deref(), goal.as_deref()),
        worktree: repo,
        state,
        status: state.as_status().to_string(),
        current_activity: phrase.clone(),
        task_summary: None,
        plain_activity: phrase,
        steps: Vec::new(),
        attention,
        recent_log: run_log(history, subjects, steps, req.now_ms),
        tokens: usage.cloned().unwrap_or_else(empty_tokens).finish(),
        model: None,
        started_at: started_ms.map(iso_from_ms).unwrap_or_default(),
        ended_at: ended_ms.map(iso_from_ms),
        liveness,
        pid: None,
        cwd: String::new(),
        reasoning_effort: None,
        display_label: None,
        agent_task: None,
        git_branch: run.and_then(|r| r.branch.clone()),
        pr_url: run.and_then(|r| r.pr_url.clone()),
        note: None,
        progress: super::cloud_progress(live, state, started_ms),
        goal_source: goal
            .as_ref()
            .map(|_| codex_live_types::GoalSource::PullRequest),
        goal,
        agent_path: None,
        depth: 0,
        children: Vec::new(),
        last_activity_at: iso_from_ms(last_ms),
        last_activity_ms: last_ms,
    })
}

enum AttentionKind {
    None,
    Error,
    FinishedIfRecent,
}

fn classify(
    agent_status: &str,
    run_status: Option<&str>,
    has_pr: bool,
) -> (AgentState, &'static str, AttentionKind) {
    let agent = agent_status.to_ascii_uppercase();
    let run = run_status.unwrap_or("").to_ascii_uppercase();
    if agent == "ARCHIVED" || run == "ARCHIVED" {
        return (AgentState::Done, "Archived", AttentionKind::None);
    }
    match run.as_str() {
        "CREATING" | "RUNNING" => (
            AgentState::Working,
            "Running in the cloud",
            AttentionKind::None,
        ),
        "WAITING_FOR_BACKGROUND_WORK" => (
            AgentState::Working,
            "Waiting on background work",
            AttentionKind::None,
        ),
        "ERROR" => (AgentState::Error, "Run failed", AttentionKind::Error),
        "CANCELLED" => (AgentState::Done, "Cancelled", AttentionKind::None),
        "EXPIRED" => (AgentState::Done, "Expired", AttentionKind::None),
        "FINISHED" if agent == "ACTIVE" => (
            AgentState::Working,
            "Running in the cloud",
            AttentionKind::None,
        ),
        "FINISHED" => {
            let phrase = if has_pr {
                "Opened a pull request"
            } else {
                "Finished"
            };
            (AgentState::Done, phrase, AttentionKind::FinishedIfRecent)
        }
        _ if agent == "ACTIVE" => (
            AgentState::Working,
            "Running in the cloud",
            AttentionKind::None,
        ),
        _ => (
            AgentState::Done,
            "Finished",
            AttentionKind::FinishedIfRecent,
        ),
    }
}

fn parse_listed(v: &Value) -> Option<Listed> {
    let id = v.get("id").and_then(|s| s.as_str()).unwrap_or("").trim();
    if !safe_id(id) {
        return None;
    }
    Some(Listed {
        id: id.to_string(),
        status: v
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        created_ms: time_field(v, &["createdAt", "created_at"]),
        updated_ms: time_field(v, &["updatedAt", "updated_at"]),
        latest_run_id: text_field(v, &["latestRunId", "latest_run_id"]).filter(|id| safe_id(id)),
        repo_urls: repo_urls(v),
        name: text_field(v, &["name"]),
    })
}

fn cloud_task_title(name: Option<&str>, goal: Option<&str>) -> Option<String> {
    if let Some(name) = name.map(str::trim).filter(|n| safe_label(n)) {
        return Some(name.to_string());
    }
    goal.map(str::trim)
        .filter(|g| !g.is_empty())
        .map(str::to_string)
}

fn safe_label(name: &str) -> bool {
    let t = name.trim();
    if t.is_empty() || t.chars().count() > 40 || t.contains('\n') || t.contains('\r') {
        return false;
    }
    if t.split_whitespace().count() > 6 {
        return false;
    }
    let lower = t.to_ascii_lowercase();
    !(lower.contains("you are")
        || lower.contains("ignore ")
        || lower.contains("instruction")
        || lower.contains("do not ")
        || lower.contains("sk-")
        || lower.contains("bearer ")
        || lower.contains("api_key")
        || lower.contains("token"))
}

fn parse_run_list(v: &Value) -> Vec<RunView> {
    let items = v
        .get("items")
        .and_then(|v| v.as_array())
        .or_else(|| v.as_array());
    let Some(items) = items else {
        return Vec::new();
    };
    items.iter().filter_map(parse_run).take(MAX_RUNS).collect()
}

fn parse_run(v: &Value) -> Option<RunView> {
    let id = text_field(v, &["id"]).unwrap_or_default();
    if !id.is_empty() && !safe_id(&id) {
        return None;
    }
    let (branch, pr_url, repo_url) = best_git_branch(v);
    Some(RunView {
        id,
        status: v
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string(),
        created_ms: time_field(v, &["createdAt", "created_at"]),
        updated_ms: time_field(v, &["updatedAt", "updated_at"]),
        duration_ms: json_u64(v, "durationMs")
            .or_else(|| json_u64(v, "duration_ms"))
            .map(|n| n as i64),
        branch,
        pr_url,
        repo_url,
    })
}

/// Newest last, one row per run. Result text is never copied.
fn run_log(
    runs: &[RunView],
    subjects: &HashMap<String, Vec<String>>,
    steps: &HashMap<String, (i64, String)>,
    now_ms: i64,
) -> Vec<LogEntry> {
    let mut ordered: Vec<&RunView> = runs.iter().filter(|run| !run.id.is_empty()).collect();
    ordered.sort_by_key(|run| (run.created_ms.unwrap_or(0), run.id.as_str()));
    if ordered.len() > MAX_RUNS {
        ordered = ordered.split_off(ordered.len() - MAX_RUNS);
    }
    let mut lines = Vec::new();
    for run in ordered {
        let live = run_is_live(run);
        let outcome = match run.status.to_ascii_uppercase().as_str() {
            "ERROR" => RunOutcome::Failed,
            "CANCELLED" | "CANCELED" => RunOutcome::Cancelled,
            "FINISHED" | "EXPIRED" => RunOutcome::Finished {
                duration_ms: run.duration_ms,
            },
            _ if live => RunOutcome::StillRunning,
            _ => continue,
        };
        let at = if live {
            run.created_ms.unwrap_or(now_ms)
        } else {
            run.updated_ms
                .or_else(|| match (run.created_ms, run.duration_ms) {
                    (Some(start), Some(dur)) => Some(start.saturating_add(dur.max(0))),
                    _ => run.created_ms,
                })
                .unwrap_or(now_ms)
        };
        let summary = CloudRunSummary {
            at_ms: at,
            outcome,
            subjects: subjects.get(&run.id).cloned().unwrap_or_default(),
            step: steps.get(&run.id).map(|(_, label)| label.clone()),
        };
        let (kind, text) = cloud_activity::legacy_log_entry(&summary);
        lines.push(log_line(at, kind, &text));
    }
    lines
}

const SUBJECT_SWEEP_LOCK_MS: i64 = 15 * 60_000;

fn terminal_subjects_locked(
    subjects: &HashMap<String, Vec<String>>,
    sweeps: &HashMap<String, i64>,
    run_id: &str,
    now: i64,
) -> bool {
    if subjects.get(run_id).is_some_and(|rows| !rows.is_empty()) {
        return true;
    }
    sweeps
        .get(run_id)
        .is_some_and(|at| now.saturating_sub(*at) < SUBJECT_SWEEP_LOCK_MS)
}

fn best_git_branch(v: &Value) -> (Option<String>, Option<String>, Option<String>) {
    let Some(branches) = v.pointer("/git/branches").and_then(|b| b.as_array()) else {
        return (None, None, None);
    };
    let mut branch = None;
    let mut pr_url = None;
    let mut repo_url = None;
    let mut with_pr = None;
    for entry in branches {
        let br = text_of(entry, "branch").filter(|s| !s.is_empty());
        let pr = text_field(entry, &["prUrl", "pr_url"])
            .filter(|s| s.starts_with("https://") || s.starts_with("http://"));
        let repo = text_field(entry, &["repoUrl", "repo_url"]);
        if branch.is_none() {
            branch = br.clone();
            pr_url = pr.clone();
            repo_url = repo.clone();
        }
        if pr.is_some() && br.is_some() {
            with_pr = Some((br, pr, repo));
        }
    }
    if let Some(triple) = with_pr {
        return triple;
    }
    (branch, pr_url, repo_url)
}

fn clear_sweeps_for_branch(
    sweeps: &mut HashMap<String, i64>,
    listed: &[Listed],
    lists: &HashMap<String, (i64, Vec<RunView>)>,
    details: &HashMap<String, RunView>,
    want: &str,
    now: i64,
) {
    for row in listed {
        if !wants_run_history(row, now) {
            continue;
        }
        for run in history_for(row, lists, details) {
            let Some(repo) = cloud_activity::repo_branch(
                run.repo_url
                    .as_deref()
                    .or_else(|| row.repo_urls.first().map(String::as_str)),
                run.branch.as_deref(),
                run.pr_url.as_deref(),
            ) else {
                continue;
            };
            if repo.key() == want {
                sweeps.remove(&run.id);
            }
        }
    }
}

fn run_is_live(run: &RunView) -> bool {
    matches!(
        run.status.to_ascii_uppercase().as_str(),
        "CREATING" | "RUNNING" | "WAITING_FOR_BACKGROUND_WORK"
    )
}

fn log_line(ms: i64, kind: LogKind, text: &str) -> LogEntry {
    LogEntry {
        ts: iso_from_ms(ms),
        kind,
        text: text.to_string(),
    }
}

pub(crate) fn usage_tokens(v: &Value) -> Option<Tokens> {
    let obj = v.get("totalUsage").filter(|v| v.is_object())?;
    Some(
        Tokens {
            cached_input: json_u64(obj, "cacheReadTokens").unwrap_or(0),
            uncached_input: 0,
            output: json_u64(obj, "outputTokens").unwrap_or(0),
            reasoning: 0,
            total: json_u64(obj, "totalTokens").unwrap_or(0),
            context_window: None,
            last_turn_input: None,
            source: TokenSource::Rollout,
            new_tokens: 0,
        }
        .finish(),
    )
}

fn empty_tokens() -> Tokens {
    Tokens {
        cached_input: 0,
        uncached_input: 0,
        output: 0,
        reasoning: 0,
        total: 0,
        context_window: None,
        last_turn_input: None,
        source: TokenSource::None,
        new_tokens: 0,
    }
}

fn repo_urls(v: &Value) -> Vec<String> {
    v.get("repos")
        .and_then(|r| r.as_array())
        .map(|repos| {
            repos
                .iter()
                .filter_map(|r| text_field(r, &["url"]))
                .collect()
        })
        .unwrap_or_default()
}

fn short_repo(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches('/').trim_end_matches(".git");
    let name = trimmed.rsplit(['/', ':']).next().unwrap_or("").trim();
    if name.is_empty()
        || name.len() > 60
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        return None;
    }
    Some(name.to_string())
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn text_of(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(|s| s.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn text_field(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| text_of(v, k))
}

fn time_field(v: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|k| {
        let value = v.get(*k)?;
        if let Some(n) = value.as_i64() {
            return Some(if n > 10_000_000_000 { n } else { n * 1000 });
        }
        value.as_str().and_then(parse_iso_ms)
    })
}

fn json_u64(v: &Value, key: &str) -> Option<u64> {
    let n = v.get(key)?;
    n.as_u64()
        .or_else(|| n.as_i64().filter(|i| *i >= 0).map(|i| i as u64))
        .or_else(|| {
            n.as_f64()
                .filter(|f| f.is_finite() && *f >= 0.0)
                .map(|f| f as u64)
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::cloud_http::GetResponse;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const NOW: i64 = 1_796_421_000_000;
    const KEY: &str = "fixture-dashboard-key-9f3c";
    const GH: &str = "gh-fixture-9f3c";

    fn req() -> SnapshotRequest {
        SnapshotRequest {
            now_ms: NOW,
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        }
    }

    fn fixture(name: &str) -> String {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../fixtures/cloud/grok")
            .join(name);
        fs::read_to_string(path).unwrap()
    }

    struct Script {
        hits: Mutex<Vec<String>>,
        list_failures: AtomicUsize,
        bump_working: std::sync::atomic::AtomicBool,
    }

    impl CloudGet for Script {
        fn get(&self, url: &str, authorization: &str) -> GetResponse {
            assert!(authorization.starts_with("Basic "), "auth scheme");
            assert!(!authorization.contains(KEY), "raw key in the header value");
            self.hits.lock().unwrap().push(path_of(url));
            let path = path_of(url);
            if path == "/v1/agents" && self.list_failures.load(Ordering::SeqCst) > 0 {
                self.list_failures.fetch_sub(1, Ordering::SeqCst);
                return GetResponse {
                    status: 429,
                    retry_after_secs: Some(30),
                    body: format!("leaked {KEY} and a prompt"),
                };
            }
            let file = match path.as_str() {
                "/v1/agents" => "list.json",
                "/v1/agents/bc-working" => "agent-working.json",
                "/v1/agents/bc-working/runs" => "runs-working.json",
                "/v1/agents/bc-done/runs" => "runs-done.json",
                "/v1/agents/bc-error/runs" => "runs-error.json",
                "/v1/agents/bc-working/runs/run-working" => "run-working.json",
                "/v1/agents/bc-working/runs/run-working/stream" => "stream-working.txt",
                "/v1/agents/bc-done/runs/run-done" => "run-done.json",
                "/v1/agents/bc-error/runs/run-error" => "run-error.json",
                "/v1/agents/bc-working/usage" => "usage-working.json",
                _ => {
                    return GetResponse {
                        status: 404,
                        retry_after_secs: None,
                        body: "{}".into(),
                    };
                }
            };
            let mut body = fixture(file);
            if path == "/v1/agents" && self.bump_working.load(Ordering::SeqCst) {
                body = body.replacen(
                    "\"updatedAt\": \"2026-12-04T21:35:00.000Z\"",
                    "\"updatedAt\": \"2026-12-04T21:49:00.000Z\"",
                    1,
                );
            }
            GetResponse {
                status: 200,
                retry_after_secs: None,
                body,
            }
        }
    }

    fn path_of(url: &str) -> String {
        let rest = url.split("://").nth(1).unwrap_or(url);
        let path = rest.split_once('/').map(|(_, p)| p).unwrap_or("");
        format!("/{}", path.split('?').next().unwrap_or(""))
            .trim_end_matches('/')
            .to_string()
    }

    struct GithubScript;

    impl GithubGet for GithubScript {
        fn get(&self, url: &str, bearer: Option<&str>) -> crate::source::cloud_http::GetResponse {
            assert_eq!(bearer, Some(GH));
            assert!(!url.contains(KEY));
            let file = if url.contains("done-work") {
                "commits-done.json"
            } else if url.ends_with("/pulls/7") {
                "pull-7.json"
            } else {
                return crate::source::cloud_http::GetResponse {
                    status: 404,
                    retry_after_secs: None,
                    body: "[]".into(),
                };
            };
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../fixtures/cloud/github")
                .join(file);
            crate::source::cloud_http::GetResponse {
                status: 200,
                retry_after_secs: None,
                body: fs::read_to_string(path).unwrap(),
            }
        }
    }

    fn settled(src: &GrokCloudSource, req: &SnapshotRequest) -> SourceSnapshot {
        if let Some(worker) = src.refresh_cloud(req) {
            worker.join().unwrap();
        }
        src.snapshot(req)
    }

    fn source(script: Arc<Script>) -> GrokCloudSource {
        GrokCloudSource::new(
            Some(KEY.into()),
            "http://127.0.0.1:9".into(),
            12_000,
            300_000,
            script,
        )
        .with_github(Arc::new(GithubScript), Some(GH.into()))
    }

    #[test]
    fn empty_terminal_subjects_stay_unlocked_until_swept() {
        let subjects = HashMap::new();
        let mut sweeps = HashMap::new();
        assert!(!terminal_subjects_locked(&subjects, &sweeps, "run", NOW));
        sweeps.insert("run".into(), NOW);
        assert!(terminal_subjects_locked(&subjects, &sweeps, "run", NOW));
        let mut subjects = HashMap::new();
        subjects.insert("run".into(), vec!["Reduce every shell command".into()]);
        assert!(terminal_subjects_locked(
            &subjects,
            &HashMap::new(),
            "run",
            NOW
        ));
    }

    #[test]
    fn missing_key_skips_without_a_call() {
        let script = Arc::new(Script {
            hits: Mutex::new(Vec::new()),
            list_failures: AtomicUsize::new(0),
            bump_working: std::sync::atomic::AtomicBool::new(false),
        });
        let src = GrokCloudSource::new(
            None,
            "https://api.cursor.com".into(),
            12_000,
            300_000,
            script.clone(),
        );
        let snap = settled(&src, &req());
        assert!(!snap.present);
        assert!(snap.agents.is_empty());
        assert!(script.hits.lock().unwrap().is_empty());
        assert!(src.health().warning.is_none());
    }

    #[test]
    fn maps_status_usage_and_drops_prompt_text() {
        let script = Arc::new(Script {
            hits: Mutex::new(Vec::new()),
            list_failures: AtomicUsize::new(0),
            bump_working: std::sync::atomic::AtomicBool::new(false),
        });
        let src = source(script.clone());
        let snap = settled(&src, &req());
        assert!(snap.present && snap.status.ok, "{:?}", snap.status.error);
        let by = |id: &str| snap.agents.iter().find(|a| a.id == id).unwrap().clone();
        let working = by("grok:bc-working");
        assert_eq!(working.source, SessionOrigin::Cloud);
        assert_eq!(working.state, AgentState::Working);
        assert_eq!(working.bot, "grokagatchi");
        assert_eq!(working.plain_activity, "Editing src/app.ts");
        assert_eq!(working.git_branch.as_deref(), Some("cursor/cloud-feed"));
        assert!(working.pr_url.is_none());
        assert!(working.pid.is_none());
        assert!(working.model.is_none());
        assert_eq!(working.started_at, "2026-12-04T21:35:00.000Z");
        assert!(working.ended_at.is_none());
        assert_eq!(working.recent_log.len(), 2, "one row per run");
        let live_row = working.recent_log.last().unwrap();
        assert_eq!(live_row.kind, LogKind::Edit);
        assert_eq!(live_row.text, "src/app.ts");
        assert!(working.recent_log.iter().any(|line| {
            line.kind == LogKind::Finish
                && line
                    .text
                    .starts_with("Finished · no code changes · Finished in 14 min")
        }));
        assert_eq!(working.tokens.cached_input, 42600);
        assert_eq!(working.tokens.output, 3110);
        assert_eq!(working.tokens.total, 76390);
        assert_eq!(working.tokens.uncached_input, 0);
        assert_eq!(working.tokens.new_tokens, 3110);
        assert_eq!(working.tokens.source, TokenSource::Rollout);
        assert_eq!(working.status, "working");
        assert!(working.parent_id.is_none());
        assert!(working.children.is_empty());
        let done = by("grok:bc-done");
        assert_eq!(done.state, AgentState::Done);
        assert_eq!(done.bot, "grokagatchi");
        assert_eq!(done.plain_activity, "Opened a pull request");
        assert_eq!(
            done.pr_url.as_deref(),
            Some("https://github.com/example/grokagatchi/pull/7")
        );
        assert_eq!(done.attention, Attention::Finished);
        assert_eq!(done.started_at, "2026-12-04T21:35:50.000Z");
        assert_eq!(done.ended_at.as_deref(), Some("2026-12-04T21:49:50.000Z"));
        assert_eq!(done.recent_log.len(), 1, "one row for the finished run");
        let done_row = done.recent_log.last().unwrap();
        assert_eq!(done_row.kind, LogKind::Finish);
        assert!(done_row
            .text
            .starts_with("Finished · Check the cloud run clock on the device."));
        assert!(done_row.text.contains("Finished in 14 min"));
        assert_eq!(
            done.goal.as_deref(),
            Some("Show the cloud run on the device")
        );
        assert_eq!(
            done.goal_source,
            Some(codex_live_types::GoalSource::PullRequest)
        );
        let err = by("grok:bc-error");
        assert_eq!(err.state, AgentState::Error);
        assert_eq!(err.bot, "grokagatchi");
        assert_eq!(err.nickname.as_deref(), Some("Runner"));
        assert_eq!(err.status, "error");
        assert!(err.children.is_empty());
        assert_eq!(err.attention, Attention::Error);
        assert_eq!(err.liveness, Liveness::Inactive);
        assert_eq!(err.plain_activity, "Run failed");
        assert!(err
            .recent_log
            .iter()
            .any(|line| line.kind == LogKind::Error && line.text == "Failed"));
        let archived = by("grok:bc-archived");
        assert_eq!(archived.state, AgentState::Done);
        assert_eq!(archived.plain_activity, "Archived");
        assert_eq!(archived.attention, Attention::None);
        let body = serde_json::to_string(&snap.agents).unwrap();
        for leaked in [
            "must never be copied",
            "Do not copy",
            "inputTokens",
            "cacheWriteTokens",
            "PROMPT_LEAK",
            KEY,
            GH,
        ] {
            assert!(!body.contains(leaked), "{leaked} in {body}");
        }
        let hits = script.hits.lock().unwrap().clone();
        assert!(hits.iter().all(|p| !p.to_lowercase().contains("post")));
        assert!(hits.iter().any(|p| p == "/v1/agents"));
        assert!(hits.iter().any(|p| p.ends_with("/usage")));
        assert!(hits.iter().any(|p| p == "/v1/agents/bc-working/runs"));
        assert!(hits.iter().all(|p| !p.contains("bc-stale/runs")));
        assert!(hits.iter().all(|p| !p.contains("bc-archived/runs")));
        assert!(snap.agents.iter().all(|agent| agent.id != "grok:bc-stale"));
        let usage_hits = hits.iter().filter(|p| p.ends_with("/usage")).count();
        let again = settled(&src, &req());
        assert_eq!(again.agents.len(), snap.agents.len());
        let hits_after = script.hits.lock().unwrap().len();
        assert_eq!(
            hits_after,
            hits.len(),
            "a second poll inside 12s must not call"
        );
        let mut later = req();
        later.now_ms = NOW + 20_000;
        let titled = settled(&src, &later);
        let titled_done = titled
            .agents
            .iter()
            .find(|agent| agent.id == "grok:bc-done")
            .unwrap();
        assert_eq!(
            titled_done.goal.as_deref(),
            Some("Show the cloud run on the device")
        );
        let titled_body = serde_json::to_string(&titled.agents).unwrap();
        assert!(!titled_body.contains("PROMPT_LEAK"));
        assert!(!titled_body.contains(GH));
        let after_cache = script.hits.lock().unwrap().clone();
        let run_calls = |paths: &[String]| {
            paths
                .iter()
                .filter(|p| p.contains("/runs") && !p.ends_with("/stream"))
                .count()
        };
        assert_eq!(
            run_calls(&after_cache),
            run_calls(&hits),
            "an unchanged updatedAt must not refetch runs"
        );
        script.bump_working.store(true, Ordering::SeqCst);
        let mut bumped = req();
        bumped.now_ms = NOW + 40_000;
        let _ = settled(&src, &bumped);
        let after_bump = script.hits.lock().unwrap().clone();
        let working_runs = |paths: &[String]| {
            paths
                .iter()
                .filter(|p| *p == "/v1/agents/bc-working/runs")
                .count()
        };
        assert_eq!(
            working_runs(&after_bump),
            working_runs(&hits) + 1,
            "a new updatedAt refetches that agent's runs"
        );
        assert!(usage_hits >= 1);
        assert!(src.health().warning.is_none());
        let wire = serde_json::to_string(&snap.agents).unwrap();
        assert!(
            !wire.contains("\"activity\""),
            "summary must not emit the activity log kind"
        );
    }

    #[test]
    fn cold_snapshot_and_health_do_not_wait_for_http() {
        use std::sync::mpsc;
        use std::time::Duration;
        struct SlowList(Mutex<mpsc::Receiver<()>>);
        impl CloudGet for SlowList {
            fn get(&self, _: &str, _: &str) -> GetResponse {
                self.0
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(3))
                    .unwrap();
                GetResponse {
                    status: 503,
                    retry_after_secs: None,
                    body: String::new(),
                }
            }
        }
        let (release, blocked) = mpsc::channel();
        let src = GrokCloudSource::new(
            Some(KEY.into()),
            String::new(),
            1000,
            1000,
            Arc::new(SlowList(Mutex::new(blocked))),
        );
        let (ready, check) = mpsc::channel();
        std::thread::spawn(move || {
            let cold = src.snapshot(&req());
            assert!(cold.agents.is_empty());
            assert!(src.health().warning.is_none());
            assert!(src.refresh_cloud(&req()).is_none());
            ready.send(src).unwrap();
        });
        let src = check.recv_timeout(Duration::from_secs(2)).unwrap();
        release.send(()).unwrap();
        let start = std::time::Instant::now();
        while src.health().warning.is_none() {
            assert!(start.elapsed() < Duration::from_secs(2));
            std::thread::sleep(Duration::from_millis(1));
        }
        let later = SnapshotRequest {
            now_ms: NOW + 2000,
            ..req()
        };
        assert!(src.refresh_cloud(&later).is_none());
    }

    #[test]
    fn rate_limit_backs_off_and_does_not_keep_the_body() {
        let script = Arc::new(Script {
            hits: Mutex::new(Vec::new()),
            list_failures: AtomicUsize::new(1),
            bump_working: std::sync::atomic::AtomicBool::new(false),
        });
        let src = source(script.clone());
        let first = settled(&src, &req());
        assert_eq!(first.status.error.as_deref(), Some(RATE_LIMITED));
        assert!(first.agents.is_empty());
        let text = serde_json::to_string(&first.status).unwrap();
        assert!(!text.contains(KEY));
        let mid = req();
        let mut mid = mid;
        mid.now_ms = NOW + 1_000;
        let _ = settled(&src, &mid);
        assert_eq!(
            script.hits.lock().unwrap().len(),
            1,
            "still inside Retry-After"
        );
        let mut later = req();
        later.now_ms = NOW + 31_000;
        let third = settled(&src, &later);
        assert!(third.status.ok, "{:?}", third.status.error);
        assert!(third.agents.iter().any(|a| a.id == "grok:bc-working"));
    }

    #[test]
    fn status_phrases() {
        let cases = [
            (
                "ACTIVE",
                Some("CREATING"),
                AgentState::Working,
                "Running in the cloud",
            ),
            (
                "ACTIVE",
                Some("RUNNING"),
                AgentState::Working,
                "Running in the cloud",
            ),
            (
                "ACTIVE",
                Some("WAITING_FOR_BACKGROUND_WORK"),
                AgentState::Working,
                "Waiting on background work",
            ),
            ("IDLE", Some("FINISHED"), AgentState::Done, "Finished"),
            ("IDLE", Some("ERROR"), AgentState::Error, "Run failed"),
            ("IDLE", Some("CANCELLED"), AgentState::Done, "Cancelled"),
            ("IDLE", Some("EXPIRED"), AgentState::Done, "Expired"),
            ("ARCHIVED", None, AgentState::Done, "Archived"),
        ];
        for (agent, run, state, phrase) in cases {
            let item = Listed {
                id: "bc-x".into(),
                status: agent.into(),
                created_ms: Some(NOW - 3_600_000),
                updated_ms: Some(NOW - 1_000),
                latest_run_id: None,
                repo_urls: Vec::new(),
                name: None,
            };
            let run_view = run.map(|status| RunView {
                id: "run".into(),
                status: status.into(),
                created_ms: None,
                updated_ms: Some(NOW - 1_000),
                duration_ms: None,
                branch: None,
                pr_url: None,
                repo_url: None,
            });
            let mapped = map_one(
                &item,
                run_view.as_ref(),
                &[],
                None,
                Shown {
                    subjects: &HashMap::new(),
                    steps: &HashMap::new(),
                    goal: None,
                },
                &req(),
            )
            .unwrap();
            assert_eq!(mapped.state, state, "{agent} {run:?}");
            assert_eq!(mapped.status, state.as_status(), "{agent} {run:?}");
            assert_eq!(mapped.plain_activity, phrase, "{agent} {run:?}");
            assert!(mapped.children.is_empty(), "{agent} {run:?}");
            assert_ne!(mapped.attention, Attention::NeedsYou);
        }
    }

    #[test]
    fn safe_name_is_its_own_tile() {
        let run = RunView {
            id: "run".into(),
            status: "RUNNING".into(),
            created_ms: None,
            updated_ms: Some(NOW - 1_000),
            duration_ms: None,
            branch: None,
            pr_url: None,
            repo_url: None,
        };
        let named = Listed {
            id: "bc-x".into(),
            status: "ACTIVE".into(),
            created_ms: Some(NOW - 3_600_000),
            updated_ms: Some(NOW - 1_000),
            latest_run_id: None,
            repo_urls: Vec::new(),
            name: Some("Sidebar".into()),
        };
        let tile = map_one(
            &named,
            Some(&run),
            &[],
            None,
            Shown {
                subjects: &HashMap::new(),
                steps: &HashMap::new(),
                goal: None,
            },
            &req(),
        )
        .unwrap();
        assert_eq!(tile.bot, "grokagatchi");
        assert_eq!(tile.nickname.as_deref(), Some("Sidebar"));
        assert!(tile.parent_id.is_none());
        assert!(tile.children.is_empty());
        let hidden = Listed {
            name: Some("Do not copy this name".into()),
            repo_urls: vec!["https://github.com/example/grokagatchi".into()],
            ..named
        };
        let dropped = map_one(
            &hidden,
            Some(&run),
            &[],
            None,
            Shown {
                subjects: &HashMap::new(),
                steps: &HashMap::new(),
                goal: None,
            },
            &req(),
        )
        .unwrap();
        assert_eq!(dropped.bot, "grokagatchi");
        assert!(!dropped.plain_activity.contains("Do not copy"));
    }

    #[test]
    fn usage_leaves_uncached_unset() {
        let v = serde_json::from_str::<Value>(&fixture("usage-working.json")).unwrap();
        let tokens = usage_tokens(&v).unwrap();
        assert_eq!(tokens.cached_input, 42600);
        assert_eq!(tokens.uncached_input, 0);
        assert_eq!(tokens.output, 3110);
        assert_eq!(tokens.new_tokens, 3110);
        assert_eq!(tokens.total, 76390);
        assert_eq!(
            json_u64(v.get("totalUsage").unwrap(), "inputTokens"),
            Some(12480)
        );
    }

    struct TrackingGithub {
        urls: Mutex<Vec<String>>,
    }

    impl GithubGet for TrackingGithub {
        fn get(&self, url: &str, bearer: Option<&str>) -> GetResponse {
            assert_eq!(bearer, Some(GH));
            self.urls.lock().unwrap().push(url.to_string());
            let file = if url.contains("update-guide") {
                "commits-feed-empty.json"
            } else if url.contains("auth-retry") {
                "commits-retry.json"
            } else if url.contains("done-work") {
                "commits-done.json"
            } else {
                return GetResponse {
                    status: 404,
                    retry_after_secs: None,
                    body: "[]".into(),
                };
            };
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../fixtures/cloud/github")
                .join(file);
            GetResponse {
                status: 200,
                retry_after_secs: None,
                body: fs::read_to_string(path).unwrap(),
            }
        }
    }

    struct SubjectPollScript {
        hits: Mutex<Vec<String>>,
        list_fixture: &'static str,
        stream_429: bool,
    }

    impl CloudGet for SubjectPollScript {
        fn get(&self, url: &str, authorization: &str) -> GetResponse {
            assert!(authorization.starts_with("Basic "), "auth scheme");
            self.hits.lock().unwrap().push(path_of(url));
            let path = path_of(url);
            if path.ends_with("/stream") && self.stream_429 {
                return GetResponse {
                    status: 429,
                    retry_after_secs: Some(120),
                    body: "{}".into(),
                };
            }
            let file = match path.as_str() {
                "/v1/agents" => self.list_fixture,
                "/v1/agents/bc-working/runs" => "runs-working.json",
                "/v1/agents/bc-working/runs/run-working" => "run-working.json",
                "/v1/agents/bc-working/runs/run-working/stream" => "stream-working.txt",
                "/v1/agents/bc-feed/runs" => "runs-feed.json",
                "/v1/agents/bc-security/runs" => "runs-security.json",
                _ => {
                    return GetResponse {
                        status: 404,
                        retry_after_secs: None,
                        body: "{}".into(),
                    };
                }
            };
            GetResponse {
                status: 200,
                retry_after_secs: None,
                body: fixture(file),
            }
        }
    }

    fn subject_source(
        script: Arc<SubjectPollScript>,
        github: Arc<TrackingGithub>,
    ) -> GrokCloudSource {
        GrokCloudSource::new(
            Some(KEY.into()),
            "http://127.0.0.1:9".into(),
            12_000,
            300_000,
            script,
        )
        .with_github(github, Some(GH.into()))
    }

    fn subject_now() -> i64 {
        parse_iso_ms("2026-12-05T18:00:00.000Z").unwrap()
    }

    fn subject_req() -> SnapshotRequest {
        SnapshotRequest {
            now_ms: subject_now(),
            window_ms: 24 * 3_600_000,
            recent_ms: 600_000,
            idle_after_secs: 120,
            subagent_live_ms: 120_000,
        }
    }

    fn runline_row(agent: &Agent) -> bool {
        agent
            .recent_log
            .iter()
            .any(|line| line.text.contains("retry"))
    }

    #[test]
    fn security_finished_run_lists_runline_after_one_poll() {
        let script = Arc::new(SubjectPollScript {
            hits: Mutex::new(Vec::new()),
            list_fixture: "list-security-only.json",
            stream_429: false,
        });
        let github = Arc::new(TrackingGithub {
            urls: Mutex::new(Vec::new()),
        });
        let src = subject_source(script, github.clone());
        let snap = settled(&src, &subject_req());
        assert!(snap.status.ok, "{:?}", snap.status.error);
        let security = snap
            .agents
            .iter()
            .find(|agent| agent.id == "grok:bc-security")
            .expect("security agent");
        assert!(
            runline_row(security),
            "log {:?}",
            security
                .recent_log
                .iter()
                .map(|l| &l.text)
                .collect::<Vec<_>>()
        );
        assert!(github
            .urls
            .lock()
            .unwrap()
            .iter()
            .any(|url| url.contains("auth-retry")));
    }

    #[test]
    fn live_stream_429_still_attaches_other_branch_subjects() {
        let script = Arc::new(SubjectPollScript {
            hits: Mutex::new(Vec::new()),
            list_fixture: "list-stream-and-security.json",
            stream_429: true,
        });
        let github = Arc::new(TrackingGithub {
            urls: Mutex::new(Vec::new()),
        });
        let src = subject_source(script, github.clone());
        let snap = settled(&src, &subject_req());
        assert!(snap.status.ok, "{:?}", snap.status.error);
        let security = snap
            .agents
            .iter()
            .find(|agent| agent.id == "grok:bc-security")
            .unwrap();
        assert!(runline_row(security), "stream 429 must not skip commits");
        assert!(github
            .urls
            .lock()
            .unwrap()
            .iter()
            .any(|url| url.contains("auth-retry")));
        let again = settled(&src, &subject_req());
        let again_security = again
            .agents
            .iter()
            .find(|agent| agent.id == "grok:bc-security")
            .unwrap();
        assert!(
            runline_row(again_security),
            "subjects must stay cached when the poll would have returned early on stream backoff"
        );
    }

    #[test]
    fn github_fetch_rotates_after_empty_feed_branch_sweep() {
        let script = Arc::new(SubjectPollScript {
            hits: Mutex::new(Vec::new()),
            list_fixture: "list-subject-branches.json",
            stream_429: false,
        });
        let github = Arc::new(TrackingGithub {
            urls: Mutex::new(Vec::new()),
        });
        let src = subject_source(script, github.clone());
        let first = settled(&src, &subject_req());
        assert!(first.status.ok);
        let feed = first
            .agents
            .iter()
            .find(|agent| agent.id == "grok:bc-feed")
            .unwrap();
        assert!(
            feed.recent_log.iter().any(|line| {
                line.kind == LogKind::Finish && line.text.starts_with("Finished · no code changes")
            }),
            "feed branch had no commits in the window"
        );
        let urls = github.urls.lock().unwrap().clone();
        let feed_fetches = urls
            .iter()
            .filter(|url| url.contains("update-guide"))
            .count();
        assert_eq!(
            feed_fetches, 1,
            "first poll must mark the feed branch fetched"
        );
        assert!(
            !urls.iter().any(|url| url.contains("auth-retry")),
            "second branch must wait until feed runs are swept"
        );
        let mut later = subject_req();
        later.now_ms = subject_now() + 20_000;
        let second = settled(&src, &later);
        let security = second
            .agents
            .iter()
            .find(|agent| agent.id == "grok:bc-security")
            .unwrap();
        assert!(
            runline_row(security),
            "second poll must fetch the other branch"
        );
        let urls = github.urls.lock().unwrap();
        assert!(
            urls.iter().any(|url| url.contains("auth-retry")),
            "fetched {urls:?}"
        );
        assert_eq!(
            urls.iter()
                .filter(|url| url.contains("update-guide"))
                .count(),
            1,
            "must not refetch the feed branch while it is fresh and swept"
        );
    }
}
