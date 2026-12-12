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
    ...summary.agents[0], id, parent_id, bot: "Example", nickname: null, state: "done", attention: "none",
    started_at: new Date(now - 840000).toISOString(), ended_at: new Date(now).toISOString(),
    last_activity_ms: now, task_summary: "Editing files",
  });
  summary.agents = [run("b"), run("child", "a"), run("grandchild", "child"),
    run("orphan", "missing"), run("a"), run("cycle", "cycle")];
  const snap = { status: "live", summary };
  const input = {
    device: { page: "main", drill: "a", row: 0, index: 0 }, appearance: { characters: {} },
    acked: new Set(), now, wide: false, scale: 1,
  };
  assert.deepEqual(controlContext(snap, input).rows, ["a", "b", "child", "grandchild"]);
  const render = row => {
    input.device.row = row;
    return deviceView(snap, input).sections.body;
  };
  const first = render(0);
  assert.match(first, /2 sessions.*SESSIONS.*data-id="a".*Editing files.*Done.*Today .*14m.*data-id="child".*data-id="grandchild"/);
  assert.doesNotMatch(first, /orphan|cycle/);
  assert.doesNotMatch(render(1), /Subagent|class="hr/);
  assert.match(render(3), /data-id="a".*class="hr sel" data-row="3" data-id="grandchild"/);
});
