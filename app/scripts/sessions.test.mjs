import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { createServer } from "vite";

test("bot navigation keeps nested runs under their own session and hides missing parents", async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false, envFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { deviceView, controlContext } = await vite.ssrLoadModule("/src/view.ts");
  const summary = JSON.parse(readFileSync(new URL("../../samples/summary.fixtures-live.json", import.meta.url)));
  const now = summary.updated_at_ms;
  const run = (id, parent_id = null) => ({
    ...summary.agents[0], display_label: null, worktree: null, git_branch: null, plain_activity: "", id, parent_id, bot: "Example", nickname: null, state: "done", attention: "none",
    started_at: new Date(now - 840000).toISOString(), ended_at: new Date(now).toISOString(),
    last_activity_ms: now, task_summary: "Editing files",
  });
  summary.agents = [run("b"), run("child", "a"), run("grandchild", "child"),
    run("orphan", "missing"), run("a"), run("cycle", "cycle")];
  const snap = { status: "live", summary };
  const input = {
    device: { page: "main", bot: "Example", drill: "a", panel: "history", row: 0, index: 0 }, appearance: { characters: {} },
    acked: new Set(), now, wide: false, scale: 1,
  };
  const { bots } = await vite.ssrLoadModule("/src/model.ts");
  const [bot] = bots(summary);
  assert.equal(bot.live.sessions.length, 0);
  assert.deepEqual(controlContext(snap, input).rows, ["b", "a"]);
  assert.deepEqual(bot.history[1].descendants.map(({run, depth}) => [run.id, depth]), [["child", 1], ["grandchild", 2]]);
  const render = () => deviceView(snap, input).sections.body;
  assert.match(render(), /2 total.*Editing files.*Today .*2 sub/s);
  assert.doesNotMatch(render(), /orphan|cycle/);
  input.device.panel = "agent";
  input.device.selected = "b";
  assert.doesNotMatch(render(), /class="hr/);
  input.device.selected = "a";
  input.device.helper = "grandchild";
  assert.match(render(), /data-agent="a".*14m.*SUBAGENTS \(2\).*data-child="child".*class="hr sel".*data-child="grandchild"/s);
  const find = id => summary.agents.find(run => run.id === id);
  for (const id of ["b", "child", "grandchild", "a", "orphan", "cycle"]) find(id).state = "thinking";
  const liveIds = () => bots(summary)[0].live.sessions.map(s => [s.run.id, s.active.map(child => child.run.id)]);
  const expected = [["a", ["child", "grandchild"]], ["b", []]];
  assert.deepEqual(liveIds(), expected);
  assert.deepEqual(bots(summary)[0].history, []);
  summary.agents.reverse();
  find("b").last_activity_ms += 10000;
  assert.deepEqual(liveIds(), expected);
  find("child").state = "done";
  assert.equal(bots(summary)[0].live.subagents, 1);
  assert.deepEqual(liveIds(), [["a", ["grandchild"]], ["b", []]]);
});

test("Demo uses live feed navigation and keeps active and waiting agents out of History", async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false, envFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { bots, connection, LOCAL_SERVER, shortBranch } = await vite.ssrLoadModule("/src/model.ts");
  const { demoSnapshot } = await vite.ssrLoadModule("/src/demo.ts");
  assert.equal(connection({ servers: [] }), "setup");
  assert.equal(connection({ servers: [LOCAL_SERVER] }), "local");
  assert.equal(connection({ servers: ["https://box.example"] }), "remote");
  assert.equal(connection({ mode: "demo", servers: [LOCAL_SERVER] }), "demo");
  const start = Date.now();
  const { summary } = demoSnapshot(start, start);
  assert.deepEqual(bots(summary).map(b => b.live.sessions.length).sort(), [1, 2]);
  const run = summary.agents[0];
  assert.notDeepEqual(demoSnapshot(start, start + 5000).summary.agents[0].recent_log, run.recent_log);
  run.state = "idle";
  const past = () => bots(summary).find(b => b.bot === run.bot).history.map(s => s.run.git_branch);
  assert.deepEqual(past(), ["feat/cache", "fix/timeout"]);
  run.state = "done";
  run.liveness = "recent";
  run.ended_at = new Date(start).toISOString();
  assert.deepEqual(past(), ["feat/live-tree", "feat/cache", "fix/timeout"]);
  assert.equal(shortBranch("codex-runs/worktrees/feat/live-tree-20261213"), "feat/live-tree");
  assert.equal(shortBranch("codex/fix/auth-retry-2026-12-13"), "fix/auth-retry");
  assert.equal(shortBranch("docs/readme-refresh"), "docs/readme-refresh");
  assert.equal(shortBranch("fix/codex/issue-1234"), "fix/codex/issue-1234");
});
