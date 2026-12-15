import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { applyControl, device } = await vite.ssrLoadModule("/src/machine.ts");
const { controlContext, deviceView } = await vite.ssrLoadModule("/src/view.ts");
const { glance } = await vite.ssrLoadModule("/src/glance.ts");

const now = Date.UTC(2026, 0, 1);
const root = { id: "root", bot: "Grid", state: "working", provider: "codex",
  started_at: new Date(now - 900000).toISOString(), last_activity_ms: now };

function popup(summary) {
  const snap = { summary };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const context = () => controlContext(snap, input);
  return {
    context,
    sections: () => deviceView(snap, input).sections,
    press: key => input.device = applyControl(input.device, key, context()).device,
  };
}

test("before the first summary, Home has no selection or open action", () => {
  const ui = popup(null);
  assert.deepEqual(ui.context().ids, []);
  assert.deepEqual(ui.press("open"), device());
  assert.doesNotMatch(ui.sections().foot, /Enter/);
});

test("empty feeds and zero-session metadata offer no bot to open", () => {
  for (const threads_total of [0, 12]) {
    const ui = popup({ agents: [], bots: [{ bot: root.bot, agents: 0, live: 0 }], counts: { threads_total } });
    assert.match(ui.sections().scene, threads_total ? /No recent sessions.*12 indexed/ : /0 sleeping/);
    assert.doesNotMatch(ui.sections().foot, /Enter/);
    assert.deepEqual(ui.context().ids, []);
    assert.deepEqual(ui.press("open"), device());
    ui.press("page");
    assert.match(ui.sections().body, /Nobody is sleeping/);
    assert.deepEqual(ui.context().ids, []);
    assert.equal(ui.press("open").drill, null);
  }
});

test("empty History and Live panels only advertise the available toggle", () => {
  for (const state of ["working", "done"]) {
    const ui = popup({ agents: [{ ...root, state }], counts: { threads_total: 1 } });
    if (state === "done") ui.press("page");
    const entry = ui.press("open");
    const empty = ui.press("page");
    assert.deepEqual(ui.context().rows, []);
    assert.deepEqual(ui.press("open"), empty);
    assert.match(ui.sections().foot, state === "done" ? /NEXT: history/ : /NEXT: live/);
    assert.doesNotMatch(ui.sections().foot, /Enter/);
    assert.deepEqual(ui.press("page"), entry);
  }
});

test("unnamed helpers use the same fallback in the row, footer and log", () => {
  for (const [fields, label] of [[{ agent_task: "Coverage" }, "Coverage"], [{ nickname: "" }, "child"]]) {
    const helper = { ...root, id: "child", parent_id: root.id, ...fields };
    const ui = popup({ agents: [root, helper] });
    ui.press("open");
    ui.press("down");
    assert.ok(ui.sections().body.includes(`class="grow one">${label}<`));
    assert.ok(ui.sections().foot.includes(`Enter: open ${label}`));
    assert.equal(ui.press("open").selected, helper.id);
    assert.ok(ui.sections().body.includes(`class="one pet-name" title="Grid">${label}<`));
    assert.equal(ui.press("open").log, helper.id);
    assert.ok(ui.sections().body.includes(`class="lg-nm">${label.toUpperCase()}<`));
  }
});

test("legacy terminal runs use the end clock even when a stale note remains", () => {
  for (const state of ["done", "stopped"]) {
    const run = { ...root, state, ended_at: new Date(now - 90000).toISOString(),
      note: { text: "Pending", at_ms: now - 600000 } };
    const g = glance(run, now);
    assert.equal(g.short, "1m");
    assert.equal(g.refreshAt, now + 30000);
  }
});
