import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import { glanceCast } from "../scripts/glance-cast.mjs";

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { glance, modelLabel, normalizeFeed } = await vite.ssrLoadModule("/src/glance.ts");
const { splitBots } = await vite.ssrLoadModule("/src/model.ts");
const { deviceView, controlContext } = await vite.ssrLoadModule("/src/view.ts");
const { device, applyControl } = await vite.ssrLoadModule("/src/machine.ts");
const now = Date.UTC(2026, 1, 1);
const firstRow = view => Object.entries(view.sections).find(([key]) => key.startsWith("tile-"))?.[1];
const snap = normalizeFeed({ summary: glanceCast(now) });
const run = id => snap.summary.agents.find(agent => agent.id === id);
const project = run("trip");

test("goal sources and fallback use only trusted words", () => {
  for (const goal_source of ["codex_goal", "helper_task", "claude_task", "pull_request", "guess", null]) {
    const g = glance({ ...project, goal_source, goal: "Find train times" }, now);
    assert.equal(g.goal, !goal_source || goal_source === "guess" ? "Working on Trip Planner" : "Find train times");
  }
  assert.equal(glance({ ...project, display_label: "worktrees/Planner-20261201" }, now).goal, "Working on Planner");
});

test("the sentence owns the clock, including 5 minutes and the exact escalation boundary", () => {
  for (const [ms, kind, icon] of [[119999, "fresh", "dot"], [120000, "aging", "clock"], [300000, "aging", "clock"],
    [599999, "aging", "clock"], [600000, "stale", "warn"], [1499999, "stale", "warn"], [1500000, "stale", "warn"]]) {
    const note = { text: "Checking fares", at_ms: now - ms };
    const g = glance({ ...project, note, last_activity_ms: now }, now);
    assert.deepEqual([g.kind, g.icon, g.text], [kind, icon, note.text]);
    assert.equal(g.age, "Last update " + Math.floor(ms / 60000) + " min ago");
    assert.equal(g.warning, ms >= 1500000 ? "No news. It may be stuck." : "");
    assert.equal(g.face === "worried", kind === "stale");
  }
  const waiting = glance(run("recipe"), now + 3600000);
  assert.deepEqual([waiting.kind, waiting.text, waiting.icon, waiting.warning], ["waiting", "WAITING FOR YOU", "ask", ""]);
});

test("older or malformed additions fall back independently", () => {
  for (const progress of [undefined, { kind: "future" }, { kind: "steps", done: 2, total: 0 }]) {
    const raw = { ...project, note: { text: "broken", at_ms: "today" }, progress, steps: [{ status: "current" }] };
    const agent = normalizeFeed({ summary: { agents: [raw] } }).summary.agents[0];
    const g = glance(agent, now);
    assert.deepEqual([g.text, g.age, g.progress.label], ["Thinking", "Last activity 16 min ago", "Running 19 min"]);
    assert.equal(glance({ ...agent, started_at: "" }, now).progress, null);
  }
});

test("progress never estimates and uses the actual end of stopped runs", () => {
  for (const done of [0, 3, 4, 5, 6, 7, 10]) {
    const progress = { kind: "steps", done, total: 10 };
    const g = glance({ ...run("pet"), progress }, now);
    assert.equal(g.progress.halfway, done >= 4 && done <= 6);
    assert.equal(g.progress.label, done + " of 10");
  }
  assert.equal(glance(run("tax"), now).progress.label, "Running 1 hr 12 min");
  assert.equal(glance(run("garden"), now).progress.label, "2 of 4 subagents done");
  assert.equal(glance(run("gift"), now).age, "Done 12 min ago");
  assert.equal(glance(run("tester"), now).text, "Finished");
  assert.equal(glance(run("sync"), now + 3600000).age, "Ran 22 min");
});

test("helpers progress keeps the wire kind and displays the subagent count", () => {
  const progress = { kind: "helpers", done: 3, total: 5 };
  const g = glance({ ...project, progress }, now);
  assert.equal(g.progress.kind, "helpers");
  assert.equal(g.progress.label, "3 of 5 subagents done");
});

test("old helper totals fall back to known direct children in the tree and detail", () => {
  const parent = { ...run("garden"), children: ["verifier", "tester", "explorer", "missing"],
    progress: { kind: "helpers", done: 0, total: 1 } };
  const agents = [parent, { ...run("verifier"), ended_at: null },
    { ...run("tester"), state: "stopped", ended_at: null }, run("explorer"),
    { ...run("writer"), parent_id: "explorer" }];
  const feed = { summary: { ...snap.summary, agents } };
  const g = glance(parent, now, agents);
  assert.equal(g.progress.label, "2 of 3 subagents done");
  assert.deepEqual(g.progress.segments, ["lit", "lit", "empty"]);
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  for (const panel of ["tree", "detail"]) {
    input.device = applyControl(input.device, "open", controlContext(feed, input)).device;
    assert.match(deviceView(feed, input).sections.body, /2 of 3 subagents done/, panel);
  }
  const ended = { ...run("explorer"), state: "error", ended_at: new Date(now).toISOString() };
  assert.equal(glance(parent, now, [agents[1], ended]).progress.label, "2 of 2 subagents done");
  assert.equal(glance(parent, now, [ended]).progress.label, "0 of 1 subagents done");
  assert.equal(glance(parent, now).progress.label, "0 of 1 subagents done");
});

test("Home pages and Enter use the same ordering and never open a log", () => {
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
  const html = () => Object.values(deviceView(snap, input).sections).join("");
  assert.deepEqual(controlContext(snap, input).ids, ["recipe", "tax", "invoice", "garden", "trip", "pet"]);
  assert.match(html(), /2 ses · 2 sub/);
  assert.doesNotMatch(html(), /About halfway|Button too small|Started 4 subagents|class="lg"|goal|sentence|progress|Gift Shop|Notes Sync/);
  press("down"); press("right"); press("right"); press("open"); press("open");
  assert.match(html(), /Found 3 broken buttons/);
  assert.match(html(), /About halfway/);
  assert.match(html(), /Button too small/);
  press("home"); press("right"); press("open"); press("open");
  assert.match(html(), /Last update 27 min ago/);
  assert.match(html(), /No news. It may be stuck./);
});

test("HOME opens the highlighted tile like Enter and BACK restores the selection", () => {
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
  press("right");
  const grid = input.device;
  press("home");
  assert.equal(input.device.drill, "tax");
  const opened = input.device;
  press("back");
  assert.deepEqual(input.device, grid);
  press("open");
  assert.deepEqual(input.device, opened);
  press("home");
  assert.deepEqual(input.device, device());
});

test("HOME and Enter open the rendered selection across an elapsed-minute boundary", () => {
  const agents = ["Alpha", "Beta"].map((bot, i) => ({
    ...run("pet"), id: "tile-" + i, bot, started_at: new Date(now - (49 + i * 10) * 1000).toISOString(),
  }));
  const feed = { summary: { agents } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const view = deviceView(feed, input);
  assert.match(firstRow(view), / sel"\s+data-id="tile-0"/);
  assert.match(view.sections.foot, /Click or Enter: Alpha/);
  const later = { ...input, now: now + 1000 };
  assert.equal(controlContext(feed, later).ids[0], "tile-1");
  for (const key of ["home", "open"]) {
    const opened = applyControl(input.device, key, controlContext(feed, later, view.gridIds)).device;
    assert.equal(opened.drill, "tile-0");
    assert.equal(opened.bot, "Alpha");
  }
});

test("the Home footer offers click and Enter for the highlighted tile", () => {
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const foot = () => deviceView(snap, input).sections.foot;
  assert.ok(foot().includes(`>Click or Enter: ${run("recipe").bot}</p>`));
  input.device = applyControl(input.device, "right", controlContext(snap, input)).device;
  assert.ok(foot().includes(`>Click or Enter: ${run("tax").bot}</p>`));
});

test("nine tiles per sheet, with a live count for every bot", () => {
  const agents = Array.from({ length: 10 }, (_, i) => ({ ...run("pet"), id: "pet-" + i, bot: "Shop " + i }));
  const feed = { summary: { agents } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  for (const count of [9, 1]) {
    const rows = Object.entries(deviceView(feed, input).sections).filter(([key]) => key.startsWith("tile-")).map(([, row]) => row);
    assert.equal(rows.length, count);
    assert.ok(rows.every(row => !row.includes('class="pips"')));
    for (const row of rows) assert.match(row, /1 ses · 0 sub/);
    input.device = applyControl(input.device, "page", controlContext(feed, input)).device;
  }
  assert.equal(input.device.page, "sleeping");
});

test("recent outcomes alone leave Home empty and both bots in Sleeping", () => {
  const feed = { summary: { ...snap.summary, agents: [run("gift"), run("sync")] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const { sections } = deviceView(feed, input);
  assert.match(sections.scene, /No bots working right now/);
  assert.match(sections.foot, /class="hint"><\/p>/);
  assert.match(sections.scene, /2 sleeping/);
  assert.doesNotMatch(sections.scene, /Last:|Gift Shop/);
  assert.doesNotMatch(Object.values(sections).join(""), /class="vtl|Finished:|Gift notes|Stopped|Save failed/);
  const ctx = controlContext(feed, input);
  assert.deepEqual(ctx.ids, []);
  assert.deepEqual(applyControl(input.device, "home", ctx).device, input.device);
  input.device = applyControl(input.device, "page", ctx).device;
  assert.equal(input.device.page, "sleeping");
  assert.deepEqual(controlContext(feed, input).ids, ["gift", "sync"]);
});

test("a recent finish stays off Home while another bot works", () => {
  const feed = { summary: { ...snap.summary, agents: [run("gift"), run("tax")] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  assert.deepEqual(controlContext(feed, input).ids, ["tax"]);
  const html = Object.values(deviceView(feed, input).sections).join("");
  assert.equal(html.match(/class="vtl\b/g).length, 1);
  assert.doesNotMatch(html, /Looking up local taxes|Gift notes/);
});

for (const [id, index, status, age] of [
  ["gift", 0, /Finished: Gift notes now show on receipts/, /Done 12 min ago/],
  ["sync", 1, /Stopped/, /Ran 22 min/],
]) {
  test(id + " opens from Sleeping in History and returns from detail", () => {
    const older = { ...run(id), id: "older", started_at: new Date(now - 3600000).toISOString(),
      ended_at: new Date(now - 3000000).toISOString() };
    const feed = { summary: { ...snap.summary, agents: [...snap.summary.agents, older] } };
    const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
    const ctx = () => controlContext(feed, input);
    const press = key => { input.device = applyControl(input.device, key, ctx()).device; };
    const view = () => deviceView(feed, input).sections;
    press("page");
    for (let i = 0; i < index; i++) press("down");
    press("open");
    assert.equal(input.device.panel, "history");
    assert.deepEqual(ctx().rows, [id, "older"]);
    assert.match(view().foot, /NEXT: live/);
    assert.match(view().body, /class="ag-row sel"/);
    assert.match(view().body, status);
    press("open");
    assert.equal(input.device.panel, "agent");
    assert.equal(input.device.selected, id);
    assert.match(view().body, age);
    press("back");
    assert.equal(input.device.panel, "history");
    assert.deepEqual(ctx().rows, [id, "older"]);
    assert.match(view().body, status);
    press("back");
    assert.equal(input.device.index, index);
    assert.equal(input.device.drill, null);
  });
}

test("a waiting session takes priority and its goal is escaped on Bot", () => {
  const waiting = { ...run("recipe"), bot: "Garden Planner", goal: "Fix <checkout> & receipts", state: "idle" };
  const feed = { summary: { agents: [run("garden"), waiting, run("pet")] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  assert.equal(controlContext(feed, input).ids[0], "recipe");
  assert.doesNotMatch(firstRow(deviceView(feed, input)), /checkout|WAITING FOR YOU/);
  input.device = applyControl(input.device, "open", controlContext(feed, input)).device;
  const html = deviceView(feed, input).sections.body;
  assert.match(html, /Fix &#60;checkout&#62; &#38; receipts/);
  assert.match(html, /WAITING FOR YOU/);
  assert.doesNotMatch(html, /<checkout>|pips/);
});

test("plain actions and legacy Activity hide commands and paths", () => {
  const run = { ...project, plain_activity: "Editing src/example.ts", recent_log: [
    { kind: "run", text: "cargo test -p pretend", ts: new Date(now).toISOString() },
    { kind: "message", text: "Finished 30% using exec_command", ts: new Date(now).toISOString() },
  ] };
  const input = { now, device: { ...device(), drill: run.id, selected: run.id, bot: run.bot, panel: "agent" },
    appearance: { characters: {} }, acked: new Set() };
  const html = deviceView({ summary: { agents: [run] } }, input).sections.body;
  assert.match(html, /Editing a file/);
  assert.match(html, /Ran tests/);
  assert.doesNotMatch(html, /cargo|pretend|exec_command|30%|example\.ts/);
});

test("large lists disclose omitted marks while keeping exact counts and the current item", () => {
  for (const kind of ["steps", "helpers"]) {
    const progress = { kind, done: 75, total: 100, current: "Test" };
    const g = glance({ ...run("pet"), progress }, now);
    assert.match(g.progress.label, /^75 of 100/);
    assert.equal(g.progress.segments.at(0), "more");
    assert.equal(g.progress.segments.at(-1), "more");
    assert.ok(g.progress.segments.includes("lit"));
    assert.ok(g.progress.segments.includes("empty"));
    assert.equal(g.progress.segments.includes("current"), kind === "steps");
  }
});

test("new notes leave the Home tile unchanged", () => {
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const tile = text => firstRow(deviceView({ summary: { agents: [{ ...project, note: { text, at_ms: now } }] } }, input));
  assert.equal(tile("Started"), tile("Testing"));
});

test("the quiet feed refresh follows the note clock across a minute boundary", () => {
  const agent = { ...run("garden"), note: { text: "Checking the form", at_ms: now - 119999 } };
  const before = glance(agent, now);
  assert.equal(before.refreshAt, now + 1);
  assert.equal(glance(agent, before.refreshAt).kind, "aging");
});

test("recent local outcomes stay asleep and ages use whole days", () => {
  const gift = run("gift");
  const feed = { summary: { ...snap.summary, agents: [gift, run("sync"), project] } };
  const day = 86400000;
  const ended = Date.parse(gift.ended_at);
  assert.deepEqual(splitBots(feed.summary, ended + day - 1).awake.map(bot => bot.bot), ["Trip Planner"]);
  assert.deepEqual(splitBots(feed.summary, ended + day).awake.map(bot => bot.bot), ["Trip Planner"]);
  assert.equal(glance(gift, ended + day).age, "Done 1 day ago");
});

test("empty Home omits the last bot, age and output", () => {
  const agents = [run("gift"), run("sync")].map(agent => ({
    ...agent, note: { text: "Private note " + agent.id, at_ms: agent.last_activity_ms },
  }));
  const feed = { summary: { ...snap.summary, agents } };
  const input = { now: now + 10 * 86400000, device: device(), appearance: { characters: {} }, acked: new Set() };
  const home = splitBots(feed.summary, input.now);
  assert.equal(home.awake.length, 0);
  assert.equal(home.asleep.length, 2);
  const { sections } = deviceView(feed, input);
  assert.match(sections.scene, /No bots working right now/);
  assert.doesNotMatch(sections.scene, /Last:|Gift Shop|10d ago/);
  assert.doesNotMatch(Object.values(sections).join(""), /Finished:|Gift notes|Private note|Save failed|Done 10 days ago/);
  const ctx = controlContext(feed, input);
  assert.deepEqual(ctx.ids, []);
  assert.deepEqual(applyControl(input.device, "home", ctx).device, input.device);
  assert.equal(applyControl(input.device, "open", ctx).device.drill, null);
  assert.equal(applyControl(input.device, "page", ctx).device.page, "sleeping");
});

test("live cloud work stays grouped while completed cloud and old local runs sleep", () => {
  const cloud = { ...project, source: "cloud", bot: "Cloud", last_activity_ms: now - 2 * 86400000 };
  const agents = [cloud, { ...cloud, id: "other" }, { ...run("gift"), source: "cloud" },
    { ...run("sync"), ended_at: new Date(now - 86400000).toISOString() }];
  const { awake, asleep } = splitBots({ agents }, now);
  assert.equal(awake.length, 1);
  assert.equal(awake[0].live.sessions.length, 2);
  assert.deepEqual(asleep.map(bot => bot.bot).sort(), ["Gift Shop", "Notes Sync"]);
});

test("an ended error keeps its reason and run time off Home", () => {
  const mail = { ...project, bot: "Mail Client", display_label: "Mail Client", state: "error", liveness: "inactive",
    started_at: new Date(now - 31 * 60000).toISOString(), ended_at: new Date(now - 30 * 60000).toISOString(),
    last_activity_ms: now - 30 * 60000, reason_plain: "Login failed on the CRM" };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const feed = { summary: { agents: [mail] } };
  const row = firstRow(deviceView(feed, input));
  assert.match(row, /Mail Client/);
  assert.doesNotMatch(row, /Login failed|Ran 1 min/);
  input.device = applyControl(input.device, "open", controlContext(feed, input)).device;
  input.device = applyControl(input.device, "page", controlContext(feed, input)).device;
  assert.match(deviceView(feed, input).sections.body, /Login failed on the CRM/);
});

test("the whole session scrolls through all helpers to Activity and back", () => {
  const input = { now, device: { ...device(), drill: "garden", selected: "garden", bot: run("garden").bot, panel: "agent" },
    appearance: { characters: {} }, acked: new Set() };
  const body = () => deviceView(snap, input).sections.body;
  const first = body();
  assert.match(first, /Fix the login bug.*Found 2 failing checks.*2 of 4 subagents done.*SUBAGENTS.*Ada/s);
  assert.doesNotMatch(first, /Turing/);
  const ctx = () => controlContext(snap, input);
  const press = key => input.device = applyControl(input.device, key, ctx()).device;
  const seen = new Set();
  const limit = ctx().maxOffset + ctx().helpers.length + 1;
  for (let i = 0; i < limit; i++) {
    press("down");
    if (input.device.helper) {
      seen.add(input.device.helper);
      assert.ok(body().includes('data-child="' + input.device.helper + '"'));
    }
  }
  assert.deepEqual([...seen], ctx().helpers);
  assert.match(body(), /Turing.*ACTIVITY.*Found 2 failing checks.*Checked the sign-in form.*Started 4 subagents/s);
  assert.doesNotMatch(body(), /Fix the login bug/);
  for (let i = 0; i < limit; i++) press("up");
  assert.equal(body(), first);
});

test("model labels require a model and preserve only supplied, trimmed values", () => {
  assert.equal(modelLabel({ model: " gpt-6.3-astra ", reasoning_effort: " medium " }), "gpt-6.3-astra · medium");
  assert.equal(modelLabel({ model: "claude-sonnet-4.5" }), "claude-sonnet-4.5");
  assert.equal(modelLabel({}), "");
  assert.equal(modelLabel({ reasoning_effort: "high" }), "");
  for (const absent of [null, undefined, "", "  \t"]) {
    assert.equal(modelLabel({ model: absent, reasoning_effort: "low" }), "");
    assert.equal(modelLabel({ model: " atlas ", reasoning_effort: absent }), "atlas");
  }
  assert.equal(modelLabel({ model: "<atlas>", reasoning_effort: "x&y" }), "<atlas> · x&y");
});
