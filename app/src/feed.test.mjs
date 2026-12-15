import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { bots, displayName, preview, splitBots } = await vite.ssrLoadModule("/src/model.ts");
const { normalizeFeed, glance } = await vite.ssrLoadModule("/src/glance.ts");

const now = Date.UTC(2026, 0, 1);
const root = {
  id: "root", bot: "Bot 0", provider: "codex", state: "working", status: "working", liveness: "live",
  started_at: new Date(now - 300000).toISOString(), last_activity_ms: now, last_activity_at: new Date(now).toISOString(),
  children: [], depth: 0, cwd: "", current_activity: "", recent_log: [],
  tokens: { source: "none", total: 0, cached_input: 0, uncached_input: 0, output: 0, reasoning: 0, new_tokens: 0 },
};

test("only rooted helpers appear, in depth-first order through inactive ancestors", () => {
  const child = (id, parent_id, state) => ({
    ...root, id, parent_id, state, status: state, liveness: state === "done" ? "inactive" : "live",
  });
  const agents = [
    child("d", "c", "thinking"), child("z", "root", "idle"), child("c", "b", "working"),
    child("b", "a", "done"), child("a", "root", "idle"), root,
    child("orphan", "missing", "working"), child("x", "y", "working"), child("y", "x", "working"),
  ];
  const groups = bots({ agents });
  assert.equal(groups.length, 1);
  const { sessions, subagents } = groups[0].live;
  assert.deepEqual(sessions.map(s => s.run.id), ["root"]);
  assert.deepEqual(sessions[0].descendants.map(({ run, depth }) => [run.id, depth]),
    [["a", 1], ["b", 2], ["c", 3], ["d", 4], ["z", 1]]);
  assert.deepEqual(sessions[0].active.map(child => child.run.id), ["c", "d"]);
  assert.equal(subagents, 2);
});

test("a waiting preview does not hide other work by the same bot from the working count", () => {
  const waiting = { ...root, id: "waiting", state: "idle", status: "idle", attention: "needs_you" };
  const agents = [waiting, root, { ...root, id: "second" }];
  const { awake, working } = splitBots({ agents }, now);
  assert.equal(awake.length, 1);
  assert.equal(preview(awake[0]).id, waiting.id);
  assert.equal(working, 1);
  assert.equal(splitBots({ agents: [waiting] }, now).working, 0);
});

test("a feed without optional agent fields uses the bot, ID and activity clock", () => {
  const { summary } = normalizeFeed({ summary: { agents: [root] } });
  const run = bots(summary)[0].live.sessions[0].run;
  const g = glance(run, now);
  assert.equal(displayName(run), root.id);
  assert.equal(g.goal, "Working on Bot 0");
  assert.equal(g.text, "Thinking");
  assert.equal(g.age, "Last activity just now");
  assert.deepEqual(g.progress, { kind: "elapsed", label: "Running 5 min" });
});

test("additive server fields leave known notes and progress usable", () => {
  const run = {
    ...root, future_agent: true,
    note: { text: "  Checking  ", at_ms: now - 60000, future_note: 7 },
    progress: { kind: "steps", done: 1, total: 3, future_step: ["extra"] },
  };
  const feed = normalizeFeed({ future_feed: {}, summary: { agents: [run], future_summary: 1 } });
  const g = glance(feed.summary.agents[0], now);
  assert.equal(g.text, "Checking");
  assert.equal(g.age, "Last update 1 min ago");
  assert.equal(g.progress.label, "1 of 3");
  assert.deepEqual(g.progress.segments, ["lit", "empty", "empty"]);
});
