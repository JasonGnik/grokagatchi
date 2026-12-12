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
  summary.agents.reverse();
  find("b").last_activity_ms += 10000;
  assert.deepEqual(liveIds(), expected);
  find("child").state = "done";
  assert.equal(bots(summary)[0].live.subagents, 1);
  assert.deepEqual(liveIds(), [["a", ["grandchild"]], ["b", []]]);
});
