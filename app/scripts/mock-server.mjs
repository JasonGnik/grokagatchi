// Stand-in for codex-live-server when the real box isn't reachable: same routes, same SSE shape.
//   node scripts/mock-server.mjs [--file <summary.json>] [--port 8787]   serve a summary file (re-sent on change)
//   node scripts/mock-server.mjs --demo                                  six bots in every state, live changes
//   node scripts/mock-server.mjs --down                                  503 on every route (offline UI)
import { glanceCast } from "./glance-cast.mjs";
import { createServer } from "node:http";
import { readFileSync, watchFile } from "node:fs";
import { parseArgs } from "node:util";

const { values: opt } = parseArgs({
  options: {
    file: { type: "string", default: new URL("../../samples/summary.fixtures-live.json", import.meta.url).pathname },
    port: { type: "string", default: "8787" },
    demo: { type: "boolean", default: false },
    laptop: { type: "boolean", default: false },
    down: { type: "boolean", default: false },
  },
});

const clients = new Set();
let summary = opt.laptop ? laptop() : opt.demo ? demo(0) : JSON.parse(readFileSync(opt.file, "utf8"));
let hold = false;

function push() {
  for (const client of clients) {
    const body = client.active ? applyActive(summary) : summary;
    client.res.write(`event: summary\ndata: ${JSON.stringify(body)}\n\n`);
  }
}

if (opt.demo) {
  let step = 0;
  setInterval(() => {
    if (hold) return;
    summary = demo(++step);
    push();
  }, 3000);
} else {
  watchFile(opt.file, { interval: 500 }, () => {
    summary = JSON.parse(readFileSync(opt.file, "utf8"));
    push();
  });
}

createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const path = url.pathname;
  const active = url.searchParams.get("active") === "true";
  const body = () => JSON.stringify(active ? applyActive(summary) : summary);
  if (opt.down) return res.writeHead(503).end("mock server is down");
  if (path === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, db_readable: true, sessions_dir: true, process_scan: true, now_ms: Date.now(), version: "mock" }));
  }
  if (path === "/summary") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(body());
  }
  if (path === "/cast" && req.method === "POST") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      if (payload.layout === "alerts" && (!opt.demo || !["working", "done", "stopped", "error", "needs_you", "idle"].includes(payload.state))) {
        return res.writeHead(400).end();
      }
      hold = true;
      summary = payload.layout === "alerts" ? demo(2, payload)
        : payload.layout === "demo" ? demo(2) : payload.layout === "glance" ? glanceCast(Date.now(), payload.finishedOnly) : payload.layout === "overview" ? overviewSummary(payload.poll) : payload.layout === "stress"
        ? stressSummary(payload.attention === "error" ? "error" : "needs_you", payload.reason !== false, payload.activity)
        : castSummary(Number(payload.count));
      if (payload.indexed !== undefined) {
        summary = applyActive({ ...summary, agents: [] });
        summary.counts.threads_total = payload.indexed;
      }
      push();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, agents: summary.agents.length }));
    });
    return;
  }
  if (path === "/cast" && req.method === "DELETE") {
    hold = false;
    if (opt.demo) summary = demo(0);
    push();
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (path === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(`event: summary\ndata: ${body()}\n\n`);
    const client = { res, active };
    clients.add(client);
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), 15000);
    req.on("close", () => (clients.delete(client), clearInterval(keepalive)));
    return;
  }
  res.writeHead(404).end();
}).listen(Number(opt.port), "127.0.0.1", () => console.log(`mock codex-live on http://127.0.0.1:${opt.port}`));

// Same predicate as crates/codex-live-types/src/active.rs: a live pid, or a session
// written within 120s, plus every sub-agent of an active parent.
function applyActive(summary, windowMs = 120_000) {
  const now = summary.updated_at_ms;
  const ids = new Set();
  for (const agent of summary.agents) {
    if (agent.pid != null || now - agent.last_activity_ms <= windowMs) ids.add(agent.id);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const agent of summary.agents) {
      if (agent.parent_id && ids.has(agent.parent_id) && !ids.has(agent.id)) {
        ids.add(agent.id);
        grew = true;
      }
    }
  }
  const agents = summary.agents
    .filter((agent) => ids.has(agent.id))
    .map((agent) => ({ ...agent, children: (agent.children ?? []).filter((id) => ids.has(id)) }));
  const by = (state) => agents.filter((agent) => agent.state === state).length;
  const names = [...new Set(agents.map((agent) => agent.bot))];
  const pids = new Set(agents.map((agent) => agent.pid).filter((pid) => pid != null));
  return {
    ...summary,
    agents,
    bots: names.map((bot) => ({
      bot,
      agents: agents.filter((agent) => agent.bot === bot).length,
      live: agents.filter((agent) => agent.bot === bot && agent.liveness === "live").length,
    })),
    processes: (summary.processes ?? []).filter((process) => pids.has(process.pid)),
    counts: {
      ...summary.counts,
      agents: agents.length,
      live: agents.filter((agent) => agent.liveness === "live").length,
      recent: agents.filter((agent) => agent.liveness === "recent").length,
      by_state: { working: by("working"), thinking: by("thinking"), idle: by("idle"), done: by("done"), stopped: by("stopped"), error: by("error") },
    },
  };
}

// ---- demo data: synthetic sample cast, shaped like a real Summary. Not real usage.

function demo(step, transition) {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const agents = [];
  const agent = (id, bot, state, tok, extra = {}) => {
    const [cached, fresh, output, reasoning] = tok;
    const live = state !== "done" && state !== "stopped" && state !== "error";
    const a = {
      id, parent_id: null, provider: "codex", bot, display_label: bot, nickname: null, state, status: state,
      current_activity: { working: "running exec_command: cargo test", thinking: "reasoning", idle: "idle for 3m", done: "finished", stopped: "stopped", error: "error: exit 101" }[state],
      plain_activity: { working: "Working", thinking: "Thinking", idle: "", done: "Finished", stopped: "Stopped", error: "Error" }[state],
      steps: [],
      attention: state === "done" ? "finished" : state === "error" ? "error" : "none",
      recent_log: [],
      tokens: { cached_input: cached, uncached_input: fresh, output, reasoning, total: cached + fresh + output, context_window: 475000, last_turn_input: Math.round(fresh / 2), source: "rollout", new_tokens: fresh + output },
      model: "gpt-6.3-astra", started_at: iso(now - 14 * 60e3 - 32e3), ended_at: state === "done" || state === "stopped" ? iso(now - 60e3) : null,
      liveness: live ? "live" : "recent", pid: live ? 4242 : null, cwd: `/workspace/${bot.toLowerCase().replace(/ /g, "-")}`,
      worktree: "wt-demo", reasoning_effort: "high", git_branch: "demo", agent_path: null, depth: 0, children: [],
      last_activity_at: iso(now - agents.length * 1000), last_activity_ms: now - agents.length * 1000,
      ...extra,
    };
    agents.push(a);
    return a;
  };
  const sub = (parent, n, nickname, state, total, startOffset, activity = "") => {
    const a = agent(`${parent.id}-${n}`, parent.bot, state, [Math.round(total * 0.9), Math.round(total * 0.08), Math.round(total * 0.02), Math.round(total * 0.01)], {
      reasoning_effort: "low", parent_id: parent.id, nickname, depth: 1, agent_path: `/root/${nickname}`, started_at: iso(now - 13 * 60e3 + startOffset * 1000),
      plain_activity: activity,
      goal: ["Review test output", "Fix the parser", "Check date filters", "Review the changes"][n - 1],
      goal_source: "helper_task",
      note: activity ? { text: activity + (nickname === "worker-1" ? " to keep the newest entry on duplicate dates" : ""), at_ms: now - 12000 } : null,
      progress: state === "done" ? { kind: "finished" } : { kind: "steps", done: 1, total: 3, current: activity },
      recent_log: feed([[3, "read", "Read filter.rs"], [1, "run", "Ran cargo test, 28 passed"]]),
    });
    parent.children.push(a.id);
    return a;
  };

  const stamp = (mins) => iso(now - mins * 60e3 - (mins === 0 ? 8000 : 0));
  const feed = (rows) => rows.map(([mins, kind, text]) => ({ ts: stamp(mins), kind, text }));
  const web = agent("demo-web", "Web App", "working", [2105900, 188700, 54210, 40630], {
    reasoning_effort: "medium", current_activity: "running exec_command: cargo test -p swarm",
    plain_activity: "Running tests",
    goal: "Web App weekly digest filters", goal_source: "codex_goal",
    note: { text: "Running tests on the weekly digest. The parser now keeps the first matching post when several arrive with the same date. I am checking the last two failing cases against a fresh batch of sample posts and comparing the saved digest with the preview before I send the change to the reviewer for a final look.", at_ms: now - 8000 },
    attention: "none",
    steps: [
      { label: "Read the feed", status: "done" },
      { label: "Edit the parser", status: "done" },
      { label: "Run the tests", status: "current" },
      { label: "Open the PR", status: "todo" },
      { label: "Ship it", status: "todo" },
    ],
  });
  const longNote = "the weekly summary of filtered posts for the review packet plus the follow-up notes for the team";
  web.recent_log = feed([
    [21, "write", "w".repeat(90)],
    [20, "write", longNote],
    [19, "reasoning", "thinking about box.local"],
    [18, "start", ""],
    [17, "read", "12 job posts"],
    [16, "write", "Wrote digest.md"],
    [15, "search", "the feed"],
    [14, "plan", "the parser change"],
    [13, "edit", "the job filter"],
    [12, "lint", ""],
    [11, "spawn", "explorer"],
    [10, "spawn", "drafter"],
    [9, "edit", "feed.rs"],
    [8, "run", "cargo test, 2 failed"],
    [7, "fix", "2 failing tests"],
    [6, "edit", "job_filter.rs"],
    [5, "retry", ""],
    [4, "run", "Ran a command"],
    [3, "tokens", "1200 tokens"],
    [2, "read", "Read rollout.rs"],
    [1, "edit", "Edited alloc.rs"],
    [0, "run", "Ran cargo test, 173 passed"],
  ]);
  sub(web, 1, "explorer", "done", 312400, 0, "Reading test output");
  sub(web, 2, "worker-1", "working", 401900, 60, "Editing the parser");
  sub(web, 3, "worker-2", step % 4 === 3 ? "thinking" : "working", 358300, 120, "");
  if (step % 6 >= 2) sub(web, 4, "reviewer", "working", 136210 + step * 1000, 600, "Writing the summary");

  const apiQuiet = now - 31 * 60e3;
  const api = agent("demo-api", "Api Server", "working", [1284300, 96420, 31870, 18240], {
    plain_activity: "Waiting for approval",
    progress: { kind: "helpers", done: 1, total: 2 },
    attention: "needs_you",
    last_activity_at: iso(apiQuiet),
    last_activity_ms: apiQuiet,
  });
  api.recent_log = feed([
    [6, "read", "the brief"],
    [4, "spawn", "drafter"],
    [2, "ask", "approve the reply"],
    [0, "edit", "the reply"],
  ]);
  sub(api, 1, "researcher", "done", 402300, 0, "Reading the brief").goal = "Review the brief";
  api.goal = "Prepare a reply";
  api.goal_source = "codex_goal";
  const drafter = sub(api, 2, "drafter", "thinking", 188900, 60, "Drafting the reply");
  drafter.goal = "Draft a reply";
  drafter.started_at = iso(now - 4 * 60e3);
  drafter.recent_log = feed([
    [3, "read", "the brief"],
    [1, "write", "the reply"],
    [0, "edit", "the reply"],
  ]);
  const docs = agent("demo-docs", "Docs Bot", "thinking", [842100, 61300, 22410, 9870], {
    model: "claude-sonnet-4.5", reasoning_effort: null,
    plain_activity: "Editing README.md",
  });
  const indexer = sub(docs, 1, "indexer", "working", 301400, 0, "Reading the index");
  indexer.goal = "Check the reference index";
  indexer.note = {
    text: "Checking the generated reference for WeeklyDigestSubscriptionNotificationPreferences. The old index linked to the editor twice and skipped the preview.",
    at_ms: now - 12000,
  };
  indexer.recent_log = feed([[2, "read", "Read WeeklyDigestSubscriptionNotificationPreferences.ts"], [1, "run", "Ran npm test, 42 passed"]]);
  agent("demo-time", "Time Tracker", "idle", [476000, 39500, 14300, 7700]);
  const quiet = now - 30 * 60e3;
  const asleep = { last_activity_at: iso(quiet), last_activity_ms: quiet, liveness: "inactive", pid: null, ended_at: iso(quiet) };
  agent("demo-data", "Data Tools", "done", [310400, 24100, 8900, 3200], {
    ...asleep,
    started_at: iso(now - 22 * 60e3),
    recent_log: feed([
      [18, "edit", "the chorus"],
      [0, "finish", ""],
    ]),
  });
  agent("demo-mail", "Mail Client", "error", [198600, 17800, 6100, 2050], {
    ...asleep,
    model: "gpt-6.3-astra-long-context-research-preview",
    plain_activity: "Error",
    reason_plain: "Login failed on the CRM",
    started_at: iso(now - 31 * 60e3),
    steps: [
      { label: "Open the CRM", status: "done" },
      { label: "Sign in", status: "done" },
      { label: "Load contacts", status: "done" },
      { label: "Send the note", status: "current" },
    ],
    recent_log: feed([
      [8, "run", "the import"],
      [4, "error", "Build failed on CI"],
      [1, "ask", "approve the push"],
      [0, "error", "Login failed on the CRM"],
    ]),
  });
  agent("demo-owl", "Night Owl", "idle", [0, 0, 0, 0], {
    tokens: { cached_input: 0, uncached_input: 0, output: 0, reasoning: 0, total: 96000, context_window: null, last_turn_input: null, source: "db_total", new_tokens: 0 },
    plain_activity: "",
    steps: [],
    attention: "none",
    started_at: "",
    recent_log: feed([[0, "start", ""]]),
  });

  if (transition) {
    const target = agents.find(a => a.id === (transition.child ? "demo-web-2" : "demo-web"));
    const state = transition.state === "needs_you" ? "working" : transition.state;
    const ended = state === "done" || state === "stopped";
    Object.assign(target, {
      state, status: state, ended_at: ended ? iso(now) : null, liveness: ended ? "recent" : "live",
      pid: ended ? null : 4242, last_activity_at: iso(now), last_activity_ms: now,
      attention: state === "done" ? "finished" : ["error", "needs_you"].includes(transition.state) ? transition.state : "none",
      plain_activity: {
        stopped: "Stopped the preview build", needs_you: "Review the new filters",
        error: "Preview build failed", idle: "Waiting for feedback",
      }[transition.state] ?? state,
      current_activity: state, note: null,
      progress: state === "done" ? { kind: "finished", summary: "Added digest filters" } : null,
    });
  }
  agents.sort((a, b) => b.last_activity_ms - a.last_activity_ms || a.id.localeCompare(b.id));
  const by = (s) => agents.filter((a) => a.state === s).length;
  const botsList = [...new Set(agents.map((a) => a.bot))].map((bot) => ({
    bot, agents: agents.filter((a) => a.bot === bot).length, live: agents.filter((a) => a.bot === bot && a.liveness === "live").length,
  }));
  const reset = { epoch: Math.floor(now / 1000) + 2 * 86400 + 17 * 3600, iso: "" };
  reset.iso = new Date(reset.epoch * 1000).toISOString();
  return {
    schema_version: 6, updated_at: iso(now), updated_at_ms: now,
    weekly_limit_percent: 62, weekly_reset_at: reset,
    rate_limits: [{ provider: "codex", plan_type: "pro", observed_at: iso(now), weekly: { used_percent: 62, window_minutes: 10080, resets_at: reset }, five_hour: null, credits: null }],
    counts: { agents: agents.length, threads_total: agents.length, live: agents.filter((a) => a.liveness === "live").length, recent: 0, by_state: { working: by("working"), thinking: by("thinking"), idle: by("idle"), done: by("done"), stopped: by("stopped"), error: by("error") } },
    bots: botsList, processes: [], agents,
    sources: [{ provider: "codex", ok: true, process_scan: true, error: null }],
  };
}

/**
 * One awake bot with the longest built-in name, plus a helper.
 * Needs-you or error, so the badge and a long `[A] Next:` hint share the screen.
 */
function stressSummary(attention, withReason = true, activity) {
  const base = demo(0);
  const now = Date.now();
  const clock = base.agents.find((agent) => agent.bot === "Time Tracker" && !agent.parent_id);
  const error = attention === "error";
  clock.state = error ? "error" : "working";
  clock.status = clock.state;
  clock.attention = error ? "error" : "needs_you";
  clock.plain_activity = error ? "Error" : "Waiting for approval";
  clock.liveness = "live";
  clock.pid = 4242;
  clock.started_at = new Date(now - 31 * 60e3).toISOString();
  clock.last_activity_at = new Date(now - 1000).toISOString();
  clock.last_activity_ms = now - 1000;
  clock.ended_at = null;
  clock.reason_plain = error && withReason ? "Login failed on the CRM" : "";
  clock.steps = error
    ? [
        { label: "Open the CRM", status: "done" },
        { label: "Sign in", status: "done" },
        { label: "Load contacts", status: "done" },
        { label: "Send the note", status: "current" },
      ]
    : [];
  clock.recent_log = [
    { ts: new Date(now - 8 * 60e3).toISOString(), kind: "run", text: "the import" },
    { ts: new Date(now - 4 * 60e3).toISOString(), kind: "error", text: "Build failed on CI" },
    { ts: new Date(now - 60e3).toISOString(), kind: "ask", text: "approve the push" },
    { ts: new Date(now - 8000).toISOString(), kind: "error", text: "Login failed on the CRM" },
  ];
  const helper = structuredClone(clock);
  helper.id = `${clock.id}-scout`;
  helper.parent_id = clock.id;
  helper.nickname = "scout";
  helper.depth = 1;
  helper.attention = "none";
  helper.state = "working";
  helper.status = "working";
  helper.plain_activity = typeof activity === "string" && activity ? activity : "Writing the draft";
  helper.steps = [];
  helper.children = [];
  helper.reason_plain = "";
  helper.started_at = new Date(now - 4 * 60e3).toISOString();
  helper.recent_log = [
    { ts: new Date(now - 3 * 60e3).toISOString(), kind: "read", text: "the brief" },
    { ts: new Date(now - 60e3).toISOString(), kind: "write", text: "the reply" },
  ];
  if (error) {
    clock.provider = "claude";
    clock.progress = { kind: "steps", done: 3, total: 4, current: "Send the note" };
  }
  clock.children = [helper.id];
  base.agents.push(helper);
  for (const agent of base.agents) {
    if (agent.parent_id || agent.id === clock.id) continue;
    agent.state = "idle";
    agent.status = "idle";
    agent.attention = "none";
    agent.plain_activity = "";
    agent.liveness = "inactive";
    agent.pid = null;
  }
  return base;
}

/** A frozen cast for layout checks. `count` is how many bots stay awake. */
function castSummary(count) {
  const base = demo(0);
  const tops = base.agents.filter((agent) => !agent.parent_id);
  const seeds = ["Api Server", "Web App", "Docs Bot", "Mail Client"];
  const web = tops.find((agent) => agent.bot === "Web App");
  for (let i = seeds.length; i < count; i++) {
    const clone = structuredClone(web);
    clone.id = `cast-${i}`;
    clone.display_label = clone.bot = `Cast ${i + 1}`;
    clone.children = [];
    clone.attention = "none";
    clone.state = "working";
    clone.status = "working";
    clone.plain_activity = i % 2 ? "Reading feed.rs" : "Running tests";
    clone.started_at = new Date(Date.now() - (i + 1) * 60_000).toISOString();
    base.agents.push(clone);
  }
  const awake = new Set(seeds.slice(0, count));
  for (let i = seeds.length; i < count; i++) awake.add(`Cast ${i + 1}`);
  for (const agent of base.agents) {
    if (agent.parent_id || awake.has(agent.bot)) continue;
    agent.state = "idle";
    agent.status = "idle";
    agent.attention = "none";
    agent.plain_activity = "";
  }
  return base;
}

/** A second machine: one Claude session and no usage-limit window. */
function laptop() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const agent = {
    id: "laptop-field", parent_id: null, provider: "claude", bot: "Field Kit", nickname: null,
    state: "thinking", status: "thinking", current_activity: "reasoning",
    plain_activity: "Thinking", steps: [], attention: "none",
    recent_log: [{ ts: iso(now - 4000), kind: "reasoning", text: "reasoning" }],
    tokens: { cached_input: 100, uncached_input: 20, output: 8, reasoning: 2, total: 128, context_window: null, last_turn_input: 120, source: "rollout", new_tokens: 28 },
    model: "claude-sonnet-4-5", started_at: iso(now - 60e3), ended_at: null,
    liveness: "live", pid: 7, cwd: "/workspace/field-kit", worktree: null, reasoning_effort: null,
    git_branch: null, agent_path: null, depth: 0, children: [],
    last_activity_at: iso(now - 4000), last_activity_ms: now - 4000,
  };
  return {
    schema_version: 6, updated_at: iso(now), updated_at_ms: now,
    weekly_limit_percent: null, weekly_reset_at: null, rate_limits: [],
    counts: { agents: 1, threads_total: 1, live: 1, recent: 0, by_state: { working: 0, thinking: 1, idle: 0, done: 0, stopped: 0, error: 0 } },
    bots: [{ bot: "Field Kit", agents: 1, live: 1 }], processes: [], agents: [agent],
    sources: [{ provider: "claude", ok: true, process_scan: true, error: null }],
  };
}
// A frozen clock keeps identities and start order unchanged across simulated polls.
const overviewClock = Date.now();
function overviewSummary(poll) {
  const base = demo(0);
  const seed = base.agents.find(agent => agent.id === "demo-web");
  const now = overviewClock;
  const labels = ["live-tree", "auth-retry", "add-search", "release", "old-task", "add-index", "fix-layout", "test-cache", "update-guide"];
  const names = ["Bitbug", "Quillbit", "Zipzap", "Coglet", "Looplet", "Sparko"];
  const tasks = ["Providers", "Drafts", "Forms", "Scores", "Reports", "CLI"];
  const agents = [];
  let child = 0;
  for (const [index, label] of labels.entries()) {
    const id = "session-" + index;
    const finished = index >= 4;
    const last = Date.now() - (index === poll ? 12000 : 30000);
    const run = {
      ...seed, id, goal: null, goal_source: null, note: null, bot: "Api Server", display_label: label, git_branch: "feat/" + label,
      started_at: new Date(now - (finished ? 30 + index : 5 - index) * 60000).toISOString(),
      last_activity_ms: last, last_activity_at: new Date(last).toISOString(),
      state: finished ? "done" : "thinking", status: finished ? "done" : "thinking",
      plain_activity: finished ? "Finished" : index === poll ? "Reviewing changes" : "Running tests",
      children: [], steps: [], liveness: finished ? "recent" : "live",
      ended_at: finished ? new Date(now).toISOString() : null,
    };
    agents.push(run);
    for (let j = 0; j < [3, 2, 1, 0, 0][index]; j++, child++) {
      const sub = { ...run, id: "sidekick-" + child, parent_id: id, depth: 1,
        nickname: names[child], agent_task: tasks[child], agent_path: "/root/" + tasks[child].toLowerCase(),
        display_label: null, children: [] };
      run.children.push(sub.id);
      agents.push(sub);
    }
  }
  agents.push({ ...agents[1], id: "finished-child", nickname: "Tickbit", state: "done", status: "done",
    agent_task: "Checks", started_at: new Date(now - 4 * 60000).toISOString(), liveness: "recent", ended_at: new Date(now).toISOString() });
  agents[0].children.push("finished-child");
  base.agents = poll ? agents.reverse() : agents;
  return base;
}
