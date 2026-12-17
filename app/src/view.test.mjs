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
  assert.equal(input.device.selected, "child");
  assert.ok(view().body.includes(helperHtml));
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

test("Bot rows omit models while Session and log headers escape each run's own model and omit empty labels", () => {
  const session = { ...root, model: "<astra>", reasoning_effort: "a&b" };
  const child = { ...root, id: "child", parent_id: root.id, nickname: "Spark", model: "sonnet" };
  const snap = { summary: { agents: [session, child] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
  const body = () => deviceView(snap, input).sections.body;
  const sessionLabel = /class="model-label one">&#60;astra&#62; · a&#38;b<\/span>/;
  press("open");
  const bot = input.device;
  assert.doesNotMatch(body(), /model-label|astra|sonnet/);
  press("open");
  assert.equal(input.device.panel, "agent");
  assert.match(body(), sessionLabel);
  session.model = null;
  assert.doesNotMatch(body(), /model-label|goal-heading/);
  input.device = bot;
  assert.doesNotMatch(body(), /model-label/);
  press("down");
  press("open");
  assert.equal(input.device.selected, child.id);
  assert.match(body(), /class="model-label one">sonnet<\/span>/);
  press("open");
  assert.equal(input.device.log, child.id);
  assert.match(body(), /class="model-label one">sonnet<\/span>/);
  child.model = null;
  assert.doesNotMatch(body(), /model-label/);
});

test("Bot reserves space for the overflow count while scrolling through helpers", () => {
  const children = Array.from({ length: 15 }, (_, i) => ({
    ...root, id: "helper-" + i, parent_id: root.id, nickname: "Spark " + i,
  }));
  const snap = { summary: { agents: [{ ...root, model: "astra" }, ...children] } };
  for (const [wide, visible] of [[false, 6], [true, 13]]) {
    const input = { now, wide, device: device(), appearance: { characters: {} }, acked: new Set() };
    const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
    press("open");
    const helpers = controlContext(snap, input).helpers;
    assert.equal(helpers.length, children.length);
    for (const id of helpers) {
      press("down");
      const { body } = deviceView(snap, input).sections;
      assert.equal(input.device.helper, id);
      assert.ok(body.includes(`data-child="${id}"`));
      assert.equal(body.match(/data-child=/g)?.length, visible);
      assert.ok(body.includes(`+${children.length - visible} more`));
    }
    press("open");
    assert.equal(input.device.selected, helpers.at(-1));
    press("open");
    assert.equal(input.device.log, helpers.at(-1));
  }
});

test("narrow Bot fits two sessions and four helpers even when both sessions have models", () => {
  const agents = ["first", "second"].flatMap(id => [
    { ...root, id, model: "astra", reasoning_effort: "medium" },
    ...[1, 2].map(i => ({ ...root, id: id + i, parent_id: id, nickname: "Spark " + i })),
  ]);
  const snap = { summary: { agents } };
  const input = { now, wide: false, device: device(), appearance: { characters: {} }, acked: new Set() };
  input.device = applyControl(input.device, "open", controlContext(snap, input)).device;
  const { body } = deviceView(snap, input).sections;
  assert.equal(body.match(/class="ag-row\b/g)?.length, 2);
  assert.equal(body.match(/data-child=/g)?.length, 4);
  assert.doesNotMatch(body, /model-label|astra|medium/);
});

function sessionPage(agents, wide = false) {
  const snap = { summary: { agents } };
  const input = { now, wide, device: device(), appearance: { characters: {} }, acked: new Set() };
  const context = () => controlContext(snap, input);
  const press = key => input.device = applyControl(input.device, key, context()).device;
  press("open");
  press("open");
  return { press, context, body: () => deviceView(snap, input).sections.body };
}

test("NEXT covers every character of Now, long words and all 30 actions, then wraps", () => {
  const text = ("Read rollout.rs and ran cargo test, 173 passed. " + "MapTile".repeat(48)).slice(0, 300);
  const recent_log = Array.from({ length: 30 }, (_, i) => ({
    kind: "message", text: "Checked " + i + " files", ts: new Date(now - (30 - i) * 60000).toISOString(),
  }));
  for (const wide of [false, true]) {
    const ui = sessionPage([{ ...root, note: { text, at_ms: now }, recent_log }], wide);
    const top = ui.body();
    let note = "";
    const events = new Set();
    for (let i = 0; i <= ui.context().maxOffset; i++) {
      const html = ui.body();
      const sentence = html.match(/class="sentence">(.+?)<\/div>/)?.[1] ?? "";
      assert.doesNotMatch(sentence, / one|…/);
      note += sentence.replace(/<[^>]+>/g, "");
      for (const match of html.matchAll(/Checked (\d+) files/g)) events.add(Number(match[1]));
      if (!ui.press("page").offset) break;
    }
    assert.equal(ui.body(), top);
    assert.equal(note, text);
    assert.deepEqual([...events], Array.from({ length: 30 }, (_, i) => 29 - i));
  }
});

test("nested sessions use their own status, activity and exact token splits", () => {
  const tokens = (uncached_input, output, cached_input) => ({ source: "rollout", uncached_input, output, cached_input });
  const child = { ...root, id: "child", nickname: "Spark", parent_id: "root", tokens: tokens(80000, 8000, 1200000),
    note: { text: "Checking orbit.ts", at_ms: now }, progress: { kind: "steps", done: 1, total: 3 },
    recent_log: [{ kind: "run", text: "Ran cargo test, 173 passed" }, { kind: "read", text: "Read rollout.rs" }] };
  const leaf = { ...root, id: "leaf", parent_id: "child", plain_activity: "Drawing rings", tokens: tokens(15000, 7000, 400000) };
  const ui = sessionPage([{ ...root, tokens: tokens(140000, 2000, 1200000) }, child, leaf], true);
  assert.match(ui.body(), /this run 142k new · 1.2M cached.*subagents 110k new · 1.6M cached/s);
  assert.match(ui.body(), /Spark.*Checking orbit.ts.*88k new · 1.2M cached.*Drawing rings.*22k new · 400k cached/s);
  assert.doesNotMatch(ui.body(), /[$€£]/);
  const selected = ui.press("down");
  assert.equal(selected.helper, child.id);
  assert.equal(ui.press("open").selected, child.id);
  assert.match(ui.body(), /GOAL.*NOW.*Checking orbit.ts.*PROGRESS.*1 of 3.*TOKENS.*this run 88k new.*subagents 22k new.*SUBAGENTS.*Drawing rings.*ACTIVITY.*Read rollout.rs.*Ran cargo test, 173 passed/s);
  assert.deepEqual(ui.press("back"), selected);
  assert.equal(ui.press("down").helper, leaf.id);
  assert.equal(ui.press("open").selected, leaf.id);
  assert.doesNotMatch(ui.body(), /SUBAGENTS|Checking orbit/);
  assert.deepEqual(ui.press("home"), device());
});

test("short legacy notes and generic commands remain readable without a token breakdown", () => {
  const ui = sessionPage([{ ...root, note: { text: "Checking", at_ms: now },
    recent_log: [{ kind: "run", text: "Ran a command", ts: new Date(now - 120000).toISOString() }] }]);
  assert.match(ui.body(), /NOW.*Checking.*ACTIVITY.*2m.*Ran a command/s);
  assert.doesNotMatch(ui.body(), /TOKENS|SUBAGENTS|model-label/);
});

test("long goals, action lines and child notes share the LCD widths without limiting Now", () => {
  const file = "Orbit".repeat(20) + ".rs";
  const text = "Read " + file;
  const ui = sessionPage([{ ...root, goal_source: "codex_goal", goal: "Review " + file,
    recent_log: [{ kind: "read", text }] },
    { ...root, id: "helper", parent_id: root.id, note: { text, at_ms: now } }], true);
  const parts = selector => ui.body().split('class="' + selector + '">')[1].split("</div>")[0];
  assert.equal(parts("big-goal").match(/text-line/g).length, 3);
  assert.equal(parts("event-text").match(/text-line/g).length, 2);
  assert.equal(parts("hl2").split("</button>")[0].match(/text-line/g).length, 2);
  ui.press("down");
  ui.press("open");
  const sentence = parts("sentence");
  assert.equal(sentence.replace(/<[^>]+>/g, ""), text);
  assert.doesNotMatch(sentence, / one|…/);
});

test("incomplete and estimated splits cannot create a subagent total", () => {
  const tokens = { source: "rollout", uncached_input: 12, output: 5, cached_input: 9 };
  for (const missing of [undefined, { ...tokens, cached_input: undefined }, { ...tokens, source: "opencode_estimate" }]) {
    const ui = sessionPage([{ ...root, tokens }, { ...root, id: "a", parent_id: root.id, tokens },
      { ...root, provider: "opencode", id: "b", parent_id: root.id, tokens: missing }], true);
    assert.match(ui.body(), /this run 17 new · 9 cached/);
    assert.doesNotMatch(ui.body(), /subagents \d|NaN/);
    assert.equal(ui.body().match(/child-tokens/g).length, 1);
  }
});

test("cached bots sleep through Home, drill-in, detail and logs without changing navigation", () => {
  const summary = { agents: [root, { ...root, id: "helper", parent_id: root.id }] };
  const live = { status: "live", summary };
  const cached = { status: "connecting", reconnecting: true, reconnecting_since_ms: now - 12_000, summary, error: "refused" };
  const input = { now, device: device(), appearance: { characters: {} } };
  const html = snap => Object.values(deviceView(snap, input).sections).join("");
  const ids = deviceView(live, input).gridIds;
  assert.deepEqual(ids, ["root"]);
  assert.deepEqual(deviceView(cached, input).gridIds, ids);
  for (const marker of [/data-bot="Test"/, /class="branches"/, /data-agent="root"/, /class="lg-h"/]) {
    for (const elapsed of [0, 1_000, 11_999]) {
      assert.equal(html({ ...cached, reconnecting_since_ms: now - elapsed }), html(live));
    }
    const sleeping = html(cached);
    assert.equal(html({ ...cached, reconnecting_since_ms: now - 179_999 }), sleeping);
    assert.match(sleeping, marker);
    assert.match(sleeping, /zzz resting…/);
    assert.doesNotMatch(sleeping, /Can't reach|refused|OFFLINE|CONNECTING|reconnecting…/);
    const faces = sleeping.match(/spr st-\w+/g);
    assert.ok(faces?.length && faces.every(face => face === "spr st-done"));
    assert.match(html(live), /spr st-(working|thinking)/);
    assert.doesNotMatch(html(live), /zzz resting/);
    input.device = applyControl(input.device, "open", controlContext(cached, input)).device;
  }
});

test("resting screen keeps connection details off the LCD and offers all three actions", async () => {
  const { offlineView } = await vite.ssrLoadModule("/src/view.ts");
  const { head, body } = offlineView({ status: "offline", server: "https://secret", error: "ECONNREFUSED" });
  assert.match(head, />RESTING</);
  assert.match(body, /spr st-done/);
  assert.match(body, /class="t1">Bots are resting</);
  assert.ok(body.includes("Can't reach your server. Is Tailscale on? Your bot's computer may be asleep. Retrying…"));
  assert.doesNotMatch(head + body, /secret|https?:|ECONNREFUSED|OFFLINE|st-error/);
  for (const action of ['data-act="retry"', 'data-nav="settings"', 'data-act="advanced"']) assert.ok(body.includes(action));
});

test("local transport errors are confined to the Advanced test result", async () => {
  const { offlineView, advancedHtml } = await vite.ssrLoadModule("/src/view.ts");
  const error = "ECONNREFUSED http://127.0.0.1";
  const { body } = offlineView({ status: "offline", links: [{ error }], error }, false, true);
  assert.match(body, /Local server offline/);
  assert.doesNotMatch(body, /ECONNREFUSED|127\.0\.0\.1|Tailscale/);
  assert.ok(advancedHtml("", "", "", false, error).includes(error));
});
