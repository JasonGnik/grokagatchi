import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

// Load the same TS, JSON and SVG imports as the webview without opening a port.
const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { bots, preview } = await vite.ssrLoadModule("/src/model.ts");
const { busiest } = await vite.ssrLoadModule("/src/shell.ts");
const { device } = await vite.ssrLoadModule("/src/machine.ts");
const { deviceView, notification } = await vite.ssrLoadModule("/src/view.ts");

const now = Date.UTC(2026, 0, 1);
function run(state, bot = "Alpha Bot") {
  const live = ["working", "thinking", "idle"].includes(state);
  return {
    id: bot + state, bot, state, liveness: live ? "live" : "inactive",
    last_activity_ms: now - (live ? 0 : 600000), started_at: new Date(now - 900000).toISOString(),
    attention: state === "error" ? "error" : "none", recent_log: [], provider: "codex",
  };
}

const input = { now, device: device(), appearance: { characters: {} }, acked: new Set() };

test("live sessions win over ended sessions regardless of input order", () => {
  const states = ["working", "thinking", "idle", "error", "stopped", "done"];
  for (const [i, winner] of states.entries()) {
    const agents = states.slice(i).map(state => run(state));
    for (const order of [agents, agents.toReversed()]) {
      const [bot] = bots({ agents: order });
      assert.equal(preview(bot).state, winner);
      const charm = busiest({ summary: { agents: order } }, {}, now);
      assert.equal(charm.state, winner);
      assert.equal(charm.errors, Number(winner === "error"));
    }
  }
});

test("Home counts one working bot even with several sessions and a separate error card", () => {
  const agents = [run("stopped"), run("error"), run("thinking"), run("working"),
    run("error", "Beta Bot"), run("done", "Gamma Bot")];
  const snap = { summary: { agents } };
  const { sections } = deviceView(snap, input);
  assert.match(sections.head, /WORKING · 1 bot</);
  const cards = Object.values(sections);
  const alpha = cards.find(html => html.includes("Alpha Bot"));
  assert.match(alpha, /st-working/);
  assert.doesNotMatch(alpha, /alert err/);
  assert.match(cards.find(html => html.includes("Beta Bot")), /alert err/);
  assert.equal(busiest(snap, {}, now).count, 1);
});

test("stopped sessions have a neutral label and no notification", () => {
  const stopped = run("stopped");
  const snap = { summary: { agents: [stopped] } };
  assert.equal(notification(stopped), null);
  assert.equal(notification({ ...stopped, attention: "error" }), null);
  assert.equal(notification(run("error")).word, "Error");
  for (const screen of [
    { page: "sleeping" },
    { drill: true, bot: stopped.bot, panel: "history" },
    { drill: true, bot: stopped.bot, panel: "agent", selected: stopped.id },
  ]) {
    const { sections } = deviceView(snap, { ...input, device: { ...device(), ...screen } });
    assert.match(sections.body, /Stopped/);
    assert.doesNotMatch(sections.body, /alert |led-blink|Error/);
  }
});

test("unknown states fall back to idle or done", () => {
  for (const state of ["unknown", "future_state"]) {
    const agent = run(state);
    const snap = { summary: { agents: [agent] } };
    assert.equal(busiest(snap, {}, now).state, "done");
    agent.liveness = "live";
    assert.equal(busiest(snap, {}, now).state, "idle");
  }
});
