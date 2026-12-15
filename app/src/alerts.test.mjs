import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { AlertTracker, AlertQueue } = await vite.ssrLoadModule("/src/alerts.ts");
const { alertBanner } = await vite.ssrLoadModule("/src/view.ts");
const { spriteByKey, spriteSvg } = await vite.ssrLoadModule("/src/sprites.ts");

const now = Date.UTC(2026, 1, 1);
const run = (state, extra = {}) => ({
  id: "a", bot: "Star Bot", state, attention: "none", liveness: "live", last_activity_ms: now,
  goal: "private", plain_activity: "private", ...extra,
});
const feed = (agents, ms = 0) => ({ status: "live", summary: { agents, updated_at_ms: now + ms } });

test("a first live summary baselines all old states, including sticky finished attention", () => {
  const tracker = new AlertTracker();
  const agents = ["done", "stopped", "error", "idle", "working"].map(state => run(state, {
    id: state, attention: state === "working" ? "needs_you" : "finished",
  }));
  assert.deepEqual(tracker.update({ status: "connecting", summary: null }), []);
  assert.deepEqual(tracker.update(feed(agents)), []);
  assert.deepEqual(tracker.update(feed(agents, 10)), []);
  assert.deepEqual(tracker.update(feed([], 20)), []);
  assert.deepEqual(tracker.update(feed(agents, 30)), []);
});

for (const [state, attention, kind, label, phrase] of [
  ["done", "none", "finished", "Finished", "finished"],
  ["stopped", "none", "stopped", "Stopped", "stopped"],
  ["error", "none", "error", "Error", "hit an error"],
  ["thinking", "error", "error", "Error", "hit an error"],
  ["working", "needs_you", "needs_you", "Needs you", "needs you"],
  ["idle", "finished", "waiting", "Waiting", "is waiting for you"],
]) {
  test(`working to ${state} with ${attention} attention emits one content-free ${kind} event`, () => {
    const tracker = new AlertTracker();
    tracker.update(feed([run("working")]));
    const agent = run(state, { attention });
    const events = tracker.update(feed([agent], 1));
    assert.deepEqual(events, [{ id: "a", bot: "Star Bot", kind, label, sentence: "Star Bot " + phrase,
      key: `a:${kind}:${now + 1}`, at: now + 1 }]);
    assert.deepEqual(tracker.update(feed([agent], 2)), []);
  });
}

test("waiting requires a live idle session after work", () => {
  const tracker = new AlertTracker();
  tracker.update(feed([run("thinking")]));
  assert.deepEqual(tracker.update(feed([run("idle", { liveness: "recent" }), run("idle", { id: "b" })])), []);
  tracker.update(feed([run("thinking")]));
  assert.equal(tracker.update(feed([run("idle")]))[0].kind, "waiting");
});

test("only descendant requests reach the root, once even if several helpers ask", () => {
  const tracker = new AlertTracker();
  const family = (state, attention = "none", parent = "none") => feed([
    run("working", { attention: parent }),
    run("working", { id: "child", parent_id: "a" }),
    run(state, { id: "leaf", bot: "Helper", parent_id: "child", attention }),
    run(state, { id: "orphan", parent_id: "missing", attention }),
  ]);
  tracker.update(family("working"));
  for (const state of ["done", "stopped", "error"]) assert.deepEqual(tracker.update(family(state)), []);
  const [event] = tracker.update(family("idle", "needs_you"));
  assert.equal(event.sentence, "Star Bot needs you");
  assert.equal(event.id, "a");
  assert.deepEqual(tracker.update(family("idle", "needs_you", "needs_you")), []);
  assert.equal(tracker.update(family("done", "finished", "error"))[0].kind, "error");
});

test("a session first seen ended must have a recent end or activity timestamp", () => {
  const tracker = new AlertTracker();
  tracker.update(feed([]));
  const agents = [
    run("done", { ended_at: new Date(now - 299000).toISOString() }),
    run("done", { id: "old", ended_at: new Date(now - 301000).toISOString() }),
    run("done", { id: "older", last_activity_ms: now - 301000 }),
    run("stopped", { id: "recent", ended_at: "invalid" }),
  ];
  assert.deepEqual(tracker.update(feed(agents)).map(e => e.id).sort(), ["a", "recent"]);
  assert.deepEqual(tracker.update(feed(agents, 10)), []);
});

test("two working turns can finish twice even with sticky attention", () => {
  const tracker = new AlertTracker();
  const turn = (state, ms) => tracker.update(feed([run(state, { attention: "finished" })], ms));
  assert.deepEqual(turn("working", 0), []);
  const [first] = turn("done", 1);
  assert.deepEqual(turn("working", 2), []);
  const [second] = turn("done", 3);
  assert.equal(first.kind, "finished");
  assert.equal(second.kind, "finished");
  assert.notEqual(first.key, second.key);
});

test("gaps, offline, reconnect, demo and disabled notifications reset the baseline", () => {
  for (const reason of ["gap", "offline", "connecting", "reconnecting", "demo", "disabled"]) {
    const tracker = new AlertTracker();
    tracker.update(feed([run("working")]));
    const end = feed([run("done")], reason === "gap" ? 121000 : 1);
    const status = ["offline", "connecting"].includes(reason) ? reason : "live";
    assert.deepEqual(tracker.update({ ...end, status, [reason]: true }, reason !== "disabled"), []);
    assert.deepEqual(tracker.update(end), []);
    assert.equal(tracker.update(feed([run("error")], end.summary.updated_at_ms - now + 1))[0]?.kind, "error");
  }
});

test("a returning server cannot replay sessions through another live link", () => {
  const tracker = new AlertTracker();
  const merged = (status, agents) => ({ ...feed(agents), links: [{ url: "one", status: "live" }, { url: "two", status }] });
  tracker.update(merged("live", [run("working")]));
  tracker.update(merged("offline", []));
  assert.deepEqual(tracker.update(merged("live", [run("done")])), []);
});

test("pending queue deduplicates keys, caps by priority and favors newest within a kind", () => {
  const queue = new AlertQueue(6);
  for (const [at, kind] of ["waiting", "waiting", "finished", "error", "needs_you", "stopped", "error"].entries()) {
    const event = { at, kind, key: String(at) };
    queue.push(event);
    queue.push(event);
  }
  assert.equal(queue.count, 6);
  for (const key of ["4", "6", "3", "5", "2", "1"]) {
    assert.equal(queue.current().key, key);
    queue.dismiss(key);
  }
  assert.equal(queue.current(), undefined);
  queue.push({ key: "again", kind: "error" });
  queue.dismissAll();
  assert.equal(queue.count, 0);
});

test("banner escapes the bot, uses its chosen character and shows only additional pending alerts", () => {
  const bot = "<Star & Moon>";
  const event = { bot, label: "Stopped", kind: "stopped" };
  const html = alertBanner(event, 4, { [bot]: "coin" });
  assert.match(html, /alert-banner stopped/);
  assert.match(html, /&#60;Star &#38; Moon&#62;/);
  assert.ok(html.includes(spriteSvg(spriteByKey("coin"), 60, "worried")));
  assert.match(html, />Stopped</);
  assert.match(html, /\+3 more/);
  assert.doesNotMatch(alertBanner(event, 1, {}), /more/);
});
