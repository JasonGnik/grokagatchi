import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { AlertTracker, AlertQueue } = await vite.ssrLoadModule("/src/alerts.ts");
const { popupHtml, alertLine, popupChange, alertSurface, alertDelivery } = await vite.ssrLoadModule("/src/popup.ts");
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

test("live turn completion stays silent across repeated turns", () => {
  const tracker = new AlertTracker();
  for (const [ms, state] of ["working", "idle", "working", "idle"].entries()) {
    assert.deepEqual(tracker.update(feed([run(state, { attention: ms === 3 ? "finished" : "none" })], ms)), []);
  }
});

test("an hour of quiet idle stays silent until explicit attention fires once", () => {
  const tracker = new AlertTracker();
  for (let minute = 0; minute <= 60; minute++) {
    assert.deepEqual(tracker.update(feed([run("idle")], minute * 60000)), []);
  }
  const request = run("idle", { attention: "needs_you" });
  assert.deepEqual(tracker.update(feed([request], 3600001)).map(event => event.kind), ["needs_you"]);
  assert.deepEqual(tracker.update(feed([request], 3600002)), []);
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
  for (const [at, kind] of ["finished", "finished", "finished", "error", "needs_you", "stopped", "error"].entries()) {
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

const popup = {
  key: "a", bot: "<Star & Moon>", label: "Stopped", kind: "stopped",
  side: null, count: 4, line: "Tests <failed>", shell: "lemon-pop", at: now,
};

test("popup escapes the bot and outcome, omits art and shows only additional pending alerts", () => {
  const html = popupHtml(popup);
  assert.match(html, /alert-label stopped">Stopped</);
  assert.match(html, /--ac:#ff993b/);
  assert.match(html, /&#60;Star &#38; Moon&#62;/);
  assert.match(html, /class="alert-line one">Tests &#60;failed&#62;<\/span>/);
  assert.match(html, /<span>\+3<\/span>/);
  assert.doesNotMatch(html, /charm|badge|sprite|alert-face|<time|more/);
  assert.doesNotMatch(popupHtml({ ...popup, count: 1, line: "" }), /\+1|alert-line/);
});

test("alerts move between the device, charm and hidden fallback", () => {
  assert.equal(alertSurface("expanded", true), "inline");
  assert.equal(alertSurface("collapsed", true), "attached");
  for (const placement of ["expanded", "collapsed"]) assert.equal(alertSurface(placement, false), "fallback");
});

test("muting sound keeps the queued popup and skips only the chirp", () => {
  const queue = new AlertQueue();
  const muted = alertDelivery(popup, undefined, false);
  assert.equal(muted.chirp, null);
  assert.equal(alertDelivery(popup, undefined, true).chirp, "stopped");
  queue.push(muted.pending);
  assert.match(popupHtml({ ...queue.current(), count: queue.count }), /alert-label stopped/);
});

test("popup only uses cleaned single-line outcomes, never goals or prompts", () => {
  const agent = { goal: "private", prompt: "private", current_activity: "private" };
  assert.equal(alertLine(agent), "");
  agent.note = { text: "Ran npm test --private" };
  assert.equal(alertLine(agent), "Ran tests");
  agent.plain_activity = "Edited src/file.ts";
  assert.equal(alertLine(agent), "Edited a file");
  agent.progress = { kind: "finished", summary: "   " };
  assert.equal(alertLine(agent), "Edited a file");
  agent.progress.summary = "Fixed\n   the filters";
  assert.equal(alertLine(agent), "Fixed the filters");
});

test("popup follows the current key and count, and clears on empty or disabled", () => {
  assert.equal(popupChange(null, null, true), undefined);
  assert.deepEqual(popupChange(null, popup, true), { command: "show_alert", payload: popup });
  assert.equal(popupChange(popup, { ...popup }, true), undefined);
  for (const next of [{ ...popup, count: 5 }, { ...popup, key: "b" }, { ...popup, side: "right" }, { ...popup, shell: "smoke" }]) {
    assert.deepEqual(popupChange(popup, next, true), { command: "show_alert", payload: next });
  }
  assert.deepEqual(popupChange(popup, null, true), { command: "hide_alert" });
  assert.deepEqual(popupChange(popup, popup, false), { command: "hide_alert" });
  assert.equal(popupChange(null, popup, false), undefined);
});

test("alert line keeps link text and drops markdown marks from a finished summary", () => {
  const run = { progress: { kind: "finished", summary: "Merged [the filter change]() into main at **[abc1234](https://example.test)**." } };
  assert.equal(alertLine(run), "Merged the filter change into main at abc1234.");
});

test("a bot finishing during a feed drop becomes the new baseline on recovery", () => {
  for (const duration of [3000, 179999, 190000]) {
    const tracker = new AlertTracker();
    const cached = feed([run("working")]);
    assert.deepEqual(tracker.update(cached), []);
    for (let elapsed = 0; elapsed < duration; elapsed += 3000) {
      const reconnecting = elapsed < 180000;
      assert.deepEqual(tracker.update({ ...cached, status: reconnecting ? "connecting" : "offline", reconnecting }), []);
    }
    assert.deepEqual(tracker.update(feed([run("done")], duration)), []);
    assert.deepEqual(tracker.update(feed([run("done")], duration + 1)), []);
    assert.deepEqual(tracker.update(feed([run("working")], duration + 2)), []);
    assert.equal(tracker.update(feed([run("done")], duration + 3))[0].kind, "finished");
  }
});

test("only attached alerts have a tail and neither surface draws a charm", () => {
  for (const side of ["left", "right"]) {
    const html = popupHtml({ ...popup, side });
    assert.ok(html.includes(`data-side="${side}"`));
    assert.match(html, /class="alert-tail"/);
    assert.doesNotMatch(html, /charm|badge|alert-face/);
  }
  assert.doesNotMatch(popupHtml({ ...popup, side: null }), /alert-tail|data-side|charm|badge/);
});
