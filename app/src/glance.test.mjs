import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";
import { glanceCast } from "../scripts/glance-cast.mjs";

const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { glance, normalizeFeed, homeBots } = await vite.ssrLoadModule("/src/glance.ts");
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
  assert.equal(glance(run("garden"), now).progress.label, "2 of 4 helpers done");
  assert.equal(glance(run("gift"), now).age, "Done 12 min ago");
  assert.equal(glance(run("tester"), now).text, "Finished");
  assert.equal(glance(run("sync"), now + 3600000).age, "Ran 22 min");
});

test("Home pages and Enter use the same ordering and never open a log", () => {
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const press = key => { input.device = applyControl(input.device, key, controlContext(snap, input)).device; };
  const html = () => Object.values(deviceView(snap, input).sections).join("");
  assert.deepEqual(homeBots(snap.summary).rows.map(row => row.run.id),
    ["recipe", "pet", "garden", "invoice", "trip", "tax", "gift", "sync"]);
  assert.equal(html().match(/class="pips"/g).length, 1);
  assert.doesNotMatch(html(), /About halfway|Button too small|Started 4 helpers|class="lg"/);
  press("down"); press("open"); press("open");
  assert.match(html(), /Found 3 broken buttons/);
  assert.match(html(), /About halfway/);
  assert.match(html(), /Button too small/);
  press("home"); press("page");
  assert.match(html(), /Finished: Gift notes/);
  assert.doesNotMatch(html(), /pips|may be stuck|Save failed/);
  press("down"); press("open"); press("open");
  assert.match(html(), /Last update 27 min ago/);
  assert.match(html(), /No news. It may be stuck./);
});

test("one bar per sheet, with the actual count for every checklist", () => {
  const agents = Array.from({ length: 5 }, (_, i) => ({ ...run("pet"), id: "pet-" + i, bot: "Shop " + i }));
  const feed = { summary: { agents } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  for (const count of [4, 1]) {
    const rows = Object.entries(deviceView(feed, input).sections).filter(([key]) => key.startsWith("tile-")).map(([, row]) => row);
    assert.equal(rows.length, count);
    assert.equal(rows.filter(row => row.includes('class="pips"')).length, 1);
    for (const row of rows) assert.match(row, /3 of 6/);
    input.device = applyControl(input.device, "page", controlContext(feed, input)).device;
  }
  assert.equal(input.device.page, "sleeping");
});

test("recent outcomes alone leave Home empty and both bots in Sleeping", () => {
  const feed = { summary: { ...snap.summary, agents: [run("gift"), run("sync")] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const { sections } = deviceView(feed, input);
  assert.match(sections.scene, /No bots working right now/);
  assert.match(sections.scene, /2 sleeping/);
  assert.match(sections.scene, /Last: Gift Shop, 12 min ago/);
  assert.doesNotMatch(Object.values(sections).join(""), /class="vtl|Finished:|Gift notes|Stopped|Save failed/);
  const ctx = controlContext(feed, input);
  assert.deepEqual(ctx.ids, []);
  input.device = applyControl(input.device, "page", ctx).device;
  assert.equal(input.device.page, "sleeping");
  assert.deepEqual(controlContext(feed, input).ids, ["gift", "sync"]);
});

test("older work stays ahead of a more recent finish on Home", () => {
  const feed = { summary: { ...snap.summary, agents: [run("gift"), run("tax")] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  assert.deepEqual(controlContext(feed, input).ids, ["tax", "gift"]);
  const html = Object.values(deviceView(feed, input).sections).join("");
  assert.equal(html.match(/class="vtl /g).length, 2);
  assert.match(html, /Looking up local taxes.*Finished: Gift notes/s);
});

for (const [id, index, status, age] of [
  ["gift", 6, /Finished: Gift notes now show on receipts/, /Done 12 min ago/],
  ["sync", 7, /Stopped/, /Ran 22 min/],
]) {
  test(id + " opens selected on Live, with detail, History and a return to the same Home row", () => {
    const older = { ...run(id), id: "older", started_at: new Date(now - 3600000).toISOString(),
      ended_at: new Date(now - 3000000).toISOString() };
    const feed = { summary: { ...snap.summary, agents: [...snap.summary.agents, older] } };
    const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
    const ctx = () => controlContext(feed, input);
    const press = key => { input.device = applyControl(input.device, key, ctx()).device; };
    const view = () => deviceView(feed, input).sections;
    press("page");
    for (let i = 4; i < index; i++) press("down");
    press("open");
    assert.equal(input.device.panel, undefined);
    assert.deepEqual(ctx().rows, [id]);
    assert.match(view().foot, /NEXT: history/);
    assert.match(view().head, /0 live/);
    assert.match(view().body, /class="ag-row sel"/);
    assert.match(view().body, status);
    press("open");
    assert.equal(input.device.panel, "agent");
    assert.equal(input.device.selected, id);
    assert.match(view().body, age);
    press("back"); press("page");
    assert.equal(input.device.panel, "history");
    assert.deepEqual(ctx().rows, [id, "older"]);
    assert.match(view().body, status);
    assert.match(view().foot, /NEXT: live/);
    press("back");
    assert.deepEqual(ctx().rows, [id]);
    press("back");
    assert.equal(input.device.index, index);
    assert.equal(input.device.drill, null);
  });
}

test("a waiting session takes priority inside its bot and Home escapes plain text", () => {
  const waiting = { ...run("recipe"), bot: "Garden Planner", goal: "Fix <checkout> & receipts", state: "idle" };
  const feed = { summary: { agents: [run("garden"), waiting, run("pet")] } };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  assert.equal(controlContext(feed, input).ids[0], "recipe");
  const html = firstRow(deviceView(feed, input));
  assert.match(html, /Fix &#60;checkout&#62; &#38; receipts/);
  assert.match(html, /WAITING FOR YOU/);
  assert.doesNotMatch(html, /<checkout>|pips/);
});

test("plain actions and Recent hide commands and paths", () => {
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

test("Home advances the refresh deadline without replacing unchanged tile markup", () => {
  const home = time => {
    const agent = { ...run("garden"), note: { text: "Checking the form", at_ms: time - 10000 } };
    const feed = { summary: { ...snap.summary, agents: [agent] } };
    return deviceView(feed, { now: time, device: device(), appearance: { characters: {} }, acked: new Set() });
  };
  const before = home(now);
  const after = home(now + 3000);
  assert.equal(before.refreshAt, now + 50000);
  assert.equal(after.refreshAt, now + 53000);
  assert.equal(after.sections["tile-garden"], before.sections["tile-garden"]);
});

test("the quiet feed refresh follows the note clock across a minute boundary", () => {
  const agent = { ...run("garden"), note: { text: "Checking the form", at_ms: now - 119999 } };
  const before = glance(agent, now);
  assert.equal(before.refreshAt, now + 1);
  assert.equal(glance(agent, before.refreshAt).kind, "aging");
});

test("recent local outcomes sleep at 24 hours and ages use whole days", () => {
  const gift = run("gift");
  const feed = { summary: { ...snap.summary, agents: [gift, run("sync"), project] } };
  const day = 86400000;
  const ended = Date.parse(gift.ended_at);
  assert.deepEqual(homeBots(feed.summary, ended + day - 1).rows.map(row => row.run.id), ["trip", "gift"]);
  assert.deepEqual(homeBots(feed.summary, ended + day).rows.map(row => row.run.id), ["trip"]);
  assert.equal(glance(gift, ended + day).age, "Done 1 day ago");
});

test("empty Home names the last bot and age without any bot output", () => {
  const agents = [run("gift"), run("sync")].map(agent => ({
    ...agent, note: { text: "Private note " + agent.id, at_ms: agent.last_activity_ms },
  }));
  const feed = { summary: { ...snap.summary, agents } };
  const input = { now: now + 10 * 86400000, device: device(), appearance: { characters: {} }, acked: new Set() };
  const home = homeBots(feed.summary, input.now);
  assert.equal(home.rows.length, 0);
  assert.equal(home.asleep.length, 2);
  const { sections } = deviceView(feed, input);
  assert.match(sections.scene, /No bots working right now/);
  assert.match(sections.scene, /Last: Gift Shop, 10d ago/);
  assert.doesNotMatch(Object.values(sections).join(""), /Finished:|Gift notes|Private note|Save failed|Done 10 days ago/);
  const ctx = controlContext(feed, input);
  assert.deepEqual(ctx.ids, []);
  assert.equal(applyControl(input.device, "open", ctx).device.drill, null);
  assert.equal(applyControl(input.device, "page", ctx).device.page, "sleeping");
});

test("live cloud work stays grouped while completed cloud and old local runs sleep", () => {
  const cloud = { ...project, source: "cloud", bot: "Cloud", last_activity_ms: now - 2 * 86400000 };
  const agents = [cloud, { ...cloud, id: "other" }, { ...run("gift"), source: "cloud" },
    { ...run("sync"), ended_at: new Date(now - 86400000).toISOString() }];
  const { rows, asleep } = homeBots({ agents }, now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bot.live.sessions.length, 2);
  assert.deepEqual(asleep.map(bot => bot.bot).sort(), ["Gift Shop", "Notes Sync"]);
});

test("an ended error keeps its reason and shows the actual run time on Home", () => {
  const mail = { ...project, bot: "Mail Client", display_label: "Mail Client", state: "error", liveness: "inactive",
    started_at: new Date(now - 31 * 60000).toISOString(), ended_at: new Date(now - 30 * 60000).toISOString(),
    last_activity_ms: now - 30 * 60000, reason_plain: "Login failed on the CRM" };
  const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };
  const feed = { summary: { agents: [mail] } };
  const row = firstRow(deviceView(feed, input));
  assert.match(row, /Working on Mail Client.*Login failed on the CRM.*30m.*Ran 1 min/s);
  input.device = applyControl(input.device, "open", controlContext(feed, input)).device;
  input.device = applyControl(input.device, "page", controlContext(feed, input)).device;
  assert.match(deviceView(feed, input).sections.body, /Login failed on the CRM/);
});

test("Recent scrolls through all helpers while keeping the session blocks in place", () => {
  const input = { now, device: { ...device(), drill: "garden", selected: "garden", bot: run("garden").bot, panel: "agent" },
    appearance: { characters: {} }, acked: new Set() };
  const body = () => deviceView(snap, input).sections.body;
  const first = body();
  assert.match(first, /Found 2 failing checks.*Helpers \(4\).*Ada/s);
  assert.doesNotMatch(first, /Turing/);
  const steps = controlContext(snap, input).maxOffset;
  for (let i = 0; i < steps; i++) input.device = applyControl(input.device, "down", controlContext(snap, input)).device;
  assert.match(body(), /Fix the login bug.*2 of 4 helpers done.*Turing/s);
  for (let i = 0; i < steps; i++) input.device = applyControl(input.device, "up", controlContext(snap, input)).device;
  assert.equal(body(), first);
});
