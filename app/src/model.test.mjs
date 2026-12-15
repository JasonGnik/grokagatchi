import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

// Load the same TS, JSON and SVG imports as the webview without opening a port.
const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { bots, preview, limits, providerUsage } = await vite.ssrLoadModule("/src/model.ts");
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

test("local is explicit and independent of saved server URLs", async () => {
  const { connection } = await vite.ssrLoadModule("/src/model.ts");
  const servers = ["http://127.0.0.1:8787"];
  assert.equal(connection({ mode: "servers", servers }), "remote");
  assert.equal(connection({ mode: "demo", servers }), "demo");
  assert.equal(connection({ mode: "local", servers: [] }), "local");
  assert.equal(connection({ mode: "servers", servers: [] }), "setup");
});

test("local errors and update choices fit the existing screen roles", async () => {
  const { offlineView, updateHeader, setupView } = await vite.ssrLoadModule("/src/view.ts");
  assert.match(setupView(1, "").body, /built-in server/);
  const body = offlineView({ status: "offline", error: "Local server stopped" }, false, true).body;
  assert.match(body, /Local server stopped/);
  assert.doesNotMatch(body, /Tailscale/);
  assert.match(updateHeader("1.2.3", false), /1\.2\.3.*Yes.*Later/);
  assert.doesNotMatch(updateHeader("1.2.3", true), /button/);
});

for (const enabled of [false, true]) {
  test(`NEXT cycles only Home pages with Friends enabled=${enabled}`, async t => {
    const build = await createServer({
      configFile: false,
      define: { "import.meta.env.VITE_FRIENDS_ENABLED": JSON.stringify(String(enabled)) },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    t.after(() => build.close());
    assert.equal((await build.ssrLoadModule("/src/friends.ts")).FRIENDS_ENABLED, enabled);
    const { PAGE_ORDER, applyControl, device } = await build.ssrLoadModule("/src/machine.ts");
    const { controlContext, deviceView } = await build.ssrLoadModule("/src/view.ts");
    const pages = ["main", "sleeping", "friends", "settings"];
    assert.deepEqual(PAGE_ORDER, pages);
    const agents = [run("done"), run("done", "Beta Bot")];
    agents[0].recent_log = [{ kind: "run", text: "fixture check", ts: new Date(now).toISOString() }];
    const snap = { summary: { agents, counts: { threads_total: 2, live: 0 } } };
    const screen = { ...input, device: device() };
    const press = key => {
      screen.device = applyControl(screen.device, key, controlContext(snap, screen)).device;
    };
    const home = deviceView(snap, screen);
    assert.match(home.sections.scene, /No bots working/);
    assert.deepEqual(deviceView(snap, { ...screen, device: { ...device(), page: "log", log: agents[0].id } }), home);
    for (const page of [...pages, "main"]) {
      assert.equal(screen.device.page, page);
      assert.equal(screen.device.log, null);
      const view = deviceView(snap, screen);
      assert.doesNotMatch(view.mode, /vlog/);
      assert.doesNotMatch(Object.values(view.sections).join(""), /fixture check|>LOG</);
      press("page");
    }
    press("open"); // Sleeping bot
    press("open"); // Session
    press("open"); // Activity
    assert.equal(screen.device.log, agents[0].id);
    assert.match(deviceView(snap, screen).sections.body, /fixture check/);
    press("back");
    assert.equal(screen.device.log, null);
  });
}

test("Codex ring, tooltip and charm expire together at the weekly reset", () => {
  const reset = { epoch: now / 1000 };
  const row = {
    provider: "codex", observed_at: "2025-12-31T23:30:00Z",
    weekly: { used_percent: 37, resets_at: reset },
  };
  const summary = { agents: [run("working")], rate_limits: [row], weekly_limit_percent: 37, weekly_reset_at: reset };
  const snap = { summary };
  const head = now => deviceView(snap, { ...input, now }).sections.head;
  assert.equal(limits(summary, now - 1)[0].percent, 37);
  assert.equal(providerUsage(summary, now - 1)[0].state, "live");
  assert.equal(busiest(snap, {}, now - 1).left, 63);
  assert.match(head(now - 1), /class="u-ring"/);
  assert.match(head(now - 1), /Codex - 63% left this week\nresets Wed 18:00 CT\nlast reading Wed 17:30 CT/);
  const older = { ...row, observed_at: "2025-12-31T22:00:00Z", weekly: { used_percent: 10 } };
  for (const rows of [[row], [row, older], [older, { ...row, weekly: null }]]) {
    summary.rate_limits = rows;
    assert.equal(limits(summary, now)[0].percent, null);
    assert.equal(providerUsage(summary, now)[0].state, "reset");
    assert.equal(busiest(snap, {}, now).left, null);
    assert.doesNotMatch(head(now), /u-ring|% left/);
    assert.match(head(now), /Codex - usage reset, no new reading yet\nlast reading Wed 17:30 CT/);
  }
  summary.rate_limits = [];
  assert.equal(busiest(snap, {}, now - 1).left, 63);
  assert.equal(busiest(snap, {}, now).left, null);
  summary.weekly_limit_percent = null;
  summary.weekly_reset_at = null;
  assert.equal(providerUsage(summary, now)[0].state, "none");
  assert.match(head(now), /Codex - No limit reported/);
});
