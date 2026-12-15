import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { applyControl, device, openLog, turnLog, turnSheet } = await vite.ssrLoadModule("/src/machine.ts");
const { controlContext, deviceView } = await vite.ssrLoadModule("/src/view.ts");
const press = (state, key, ctx) => applyControl(state, key, ctx).device;
const grid = count => ({ ids: Array.from({ length: count }, (_, i) => "bot-" + i), paged: count > 9 });

test("sheet buttons wrap, NEXT leaves after the last sheet, and arrows stay on real tiles", () => {
  for (const [count, last] of [[0, 0], [1, 0], [9, 0], [10, 9], [18, 9], [19, 18]]) {
    const ctx = grid(count);
    const end = turnSheet(device(), -1, count);
    assert.equal(end.index, last);
    assert.deepEqual(turnSheet(end, 1, count), device());
    assert.equal(press(end, "page", ctx).page, "sleeping");
    assert.equal(press(end, "left", ctx).index, last);
    assert.equal(press(end, "up", ctx).index, last);
    if (count <= last + 1) {
      assert.equal(press(end, "right", ctx).index, last);
      assert.equal(press(end, "down", ctx).index, last);
    }
  }
  const ctx = grid(14);
  const next = press(device(), "page", ctx);
  assert.equal(next.index, 9);
  const topRight = press(press(next, "right", ctx), "right", ctx);
  assert.equal(topRight.index, 11);
  assert.equal(press(topRight, "down", ctx).index, 11);
  assert.equal(press(topRight, "right", ctx).index, 11);
});

test("BACK restores the selected helper and tile on sheet two, HOME clears both", () => {
  const ctx = { ...grid(11), nameOf: id => id, rows: ["bot-10"], helpers: ["sub-1", "sub-2"], logPages: 2 };
  const tile = press(turnSheet(device(), 1, 11), "right", ctx);
  const bot = press(tile, "open", ctx);
  assert.equal(bot.drill, "bot-10");
  const selected = press(press(bot, "down", ctx), "down", ctx);
  assert.equal(selected.helper, "sub-2");
  assert.deepEqual(press(selected, "down", ctx), selected);
  const first = press(selected, "up", ctx);
  assert.equal(first.helper, "sub-1");
  assert.equal(press(first, "up", ctx).helper, undefined);
  const session = press(selected, "open", ctx);
  assert.equal(session.selected, "sub-2");
  assert.equal(session.helper, undefined);
  const log = press(press(session, "open", ctx), "page", ctx);
  assert.equal(log.log, "sub-2");
  assert.equal(log.logPage, 1);
  assert.deepEqual(press(log, "back", ctx), session);
  assert.deepEqual(press(session, "back", ctx), selected);
  assert.deepEqual(press(selected, "back", ctx), tile);
  assert.deepEqual(press(log, "home", ctx), device());
});

test("log buttons wrap, while arrows stop and NEXT exits on the last page", () => {
  const first = openLog(device(), "run");
  for (const pages of [0, 1]) assert.deepEqual(turnLog(first, -1, pages), first);
  const ctx = { logPages: 3 };
  const last = turnLog(first, -1, 3);
  assert.equal(last.logPage, 2);
  assert.deepEqual(turnLog(last, 1, 3), first);
  assert.deepEqual(press(first, "up", ctx), first);
  assert.equal(press(last, "up", ctx).logPage, 1);
  assert.deepEqual(press(last, "down", ctx), last);
  assert.equal(press(last, "page", ctx).page, "sleeping");
});

test("after a feed update shortens the log, arrows and NEXT act on the displayed page", () => {
  const now = Date.UTC(2026, 0, 1);
  const run = { id: "run", bot: "bot-1", provider: "codex", state: "working", liveness: "live",
    last_activity_ms: now, recent_log: Array.from({ length: 21 }, (_, i) =>
      ({ kind: "message", text: "Event " + i, ts: new Date(now).toISOString() })) };
  const snap = { summary: { agents: [run] } };
  const input = { now, appearance: { characters: {} }, device: openLog(device(), run.id) };
  input.device = turnLog(input.device, -1, controlContext(snap, input).logPages);
  assert.equal(input.device.logPage, 2);
  run.recent_log.pop();
  const ctx = controlContext(snap, input);
  assert.match(deviceView(snap, input).sections.head, /1\/2/);
  assert.equal(press(input.device, "up", ctx).logPage, 0);
  for (const key of ["down", "page"]) {
    const next = press(input.device, key, ctx);
    assert.equal(next.log, run.id);
    assert.equal(next.logPage, 1);
    assert.match(deviceView(snap, { ...input, device: next }).sections.head, /2\/2/);
  }
});
