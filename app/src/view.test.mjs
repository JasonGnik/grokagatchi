import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { device, applyControl, openLog } = await vite.ssrLoadModule("/src/machine.ts");
const { deviceView, controlContext } = await vite.ssrLoadModule("/src/view.ts");

const now = Date.UTC(2026, 0, 1);
const root = { id: "root", bot: "Test", provider: "codex", state: "working", last_activity_ms: now,
  started_at: new Date(now).toISOString() };

test("long Unicode names stay intact for navigation and escaped in tiles, helper rows and logs", () => {
  const prefix = "🟠界".repeat(256);
  const bot = prefix + '<1&"2">';
  const nickname = prefix + '<3&"4">';
  const botHtml = prefix + "&#60;1&#38;&#34;2&#34;&#62;";
  const helperHtml = prefix + "&#60;3&#38;&#34;4&#34;&#62;";
  const agents = [{ ...root, bot }, { ...root, bot, id: "child", parent_id: root.id, nickname }];
  const snap = { summary: { agents } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
  const view = () => {
    const { sections } = deviceView(snap, input);
    assert.doesNotMatch(Object.values(sections).join(""), /<[13]&"/);
    return sections;
  };
  assert.ok(view()["tile-root"].includes(`data-bot="${botHtml}"`));
  press("open");
  assert.equal(input.device.bot, bot);
  assert.ok(view().body.includes(helperHtml));
  press("down");
  assert.ok(view().foot.includes(helperHtml));
  press("open");
  assert.equal(input.device.log, "child");
  const log = view().body;
  assert.ok(log.includes(helperHtml));
  assert.ok(log.includes(botHtml));
});

test("screen-only logs stay on the newest 15 entries and NEXT leaves the log", () => {
  const recent_log = Array.from({ length: 16 }, (_, i) => ({
    kind: "message", text: `Checked ${i} files`, ts: new Date(now - (16 - i) * 1000).toISOString(),
  }));
  const snap = { summary: { agents: [{ ...root, recent_log }] } };
  const input = { now, device: openLog(device(), root.id), wide: true, appearance: { characters: {} }, acked: new Set() };
  const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
  const { head, body, foot } = deviceView(snap, input).sections;
  assert.equal(controlContext(snap, input).logPages, 1);
  assert.equal(body.match(/class="lg-row\b/g)?.length, 15);
  assert.doesNotMatch(head, /v-pg/);
  assert.match(foot, /class="hint"[^>]*><\/p>/);
  assert.doesNotMatch(head, /data-log/);
  assert.deepEqual(body.match(/Checked \d+ files/g), recent_log.slice(1).reverse().map(entry => entry.text));
  press("down");
  assert.equal(input.device.logPage, 0);
  press("page");
  assert.equal(input.device.page, "sleeping");
  assert.equal(input.device.log, null);
});
