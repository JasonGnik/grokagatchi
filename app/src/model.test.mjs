import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

// Load the same TS, JSON and SVG imports as the webview without opening a port.
const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { bots, preview, limits, providerUsage } = await vite.ssrLoadModule("/src/model.ts");
const { busiest } = await vite.ssrLoadModule("/src/shell.ts");
const { device, applyControl, canGoBack, jumpPage, openInlineAdvanced, openLog } = await vite.ssrLoadModule("/src/machine.ts");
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
  test(`NEXT and BACK follow enabled pages with Friends enabled=${enabled}`, async t => {
    const build = await createServer({
      configFile: false,
      define: {
        "import.meta.env.VITE_FRIENDS_ENABLED": JSON.stringify(String(enabled)),
        "import.meta.env.VITE_SUPABASE_URL": '"https://fixture.supabase.co"',
        "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": '"sb_publishable_fixture"',
      },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    t.after(() => build.close());
    assert.equal((await build.ssrLoadModule("/src/friends.ts")).FRIENDS_ENABLED, enabled);
    const { PAGE_ORDER, applyControl, canGoBack, device, jumpPage } = await build.ssrLoadModule("/src/machine.ts");
    const { controlContext, deviceView } = await build.ssrLoadModule("/src/view.ts");
    const pages = enabled ? ["main", "sleeping", "friends", "settings"] : ["main", "sleeping", "settings"];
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
      assert.equal(canGoBack(screen.device), page !== "main");
      const before = screen.device;
      press("back");
      assert.equal(screen.device.page, pages[Math.max(0, pages.indexOf(page) - 1)]);
      if (page === "main") assert.equal(screen.device, before);
      else press("page");
      assert.equal(screen.device.page, page);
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
    assert.equal(screen.device.panel, "agent");
    press("back");
    assert.equal(screen.device.panel, "history");
    const history = screen.device;
    press("page");
    assert.equal(screen.device.panel, undefined);
    press("back");
    assert.deepEqual(screen.device, history);
    press("back");
    assert.deepEqual(screen.device, jumpPage("sleeping"));

    if (!enabled) {
      assert.equal(jumpPage("friends").page, "main");
      return;
    }
    screen.social = { me: "", mode: { page: "list", index: 0 }, data: { people: [] } };
    for (const page of ["friends", "settings"]) {
      screen.device = jumpPage(page);
      if (page === "settings") {
        screen.device.index = controlContext(snap, screen).ids.indexOf("__sharing__");
        assert.ok(screen.device.index > 0);
      }
      const opener = structuredClone(screen.device);
      assert.match(deviceView(snap, screen).sections.body, /Sign in/);
      press("open");
      assert.match(deviceView(snap, screen).sections.head, /SIGN IN/);
      assert.equal(canGoBack(screen.device), true);
      press("back");
      assert.deepEqual(screen.device, opener);
      assert.doesNotMatch(deviceView(snap, screen).sections.head, /SIGN IN/);
    }
  });
}

test("BACK retraces helper, session and bot, HOME clears every level", () => {
  const ctx = { ids: ["one", "two"], nameOf: id => id, rows: ["first", "second"], helpers: [], maxOffset: 3 };
  const press = (state, key) => applyControl(state, key, ctx).device;
  const main = press(device(), "right");
  assert.equal(main.index, 1);
  assert.equal(canGoBack(main), false);
  assert.equal(press(main, "back"), main);
  const bot = press(press(main, "open"), "down");
  assert.equal(bot.drill, "two");
  assert.equal(bot.row, 1);
  const detail = press(press(bot, "open"), "down");
  assert.equal(detail.panel, "agent");
  assert.equal(detail.selected, "second");
  assert.equal(detail.offset, 1);
  const helper = openLog(detail, "child");
  assert.equal(helper.log, "child");
  assert.deepEqual(press(helper, "back"), detail);
  assert.deepEqual(press(detail, "back"), bot);
  assert.deepEqual(press(bot, "back"), main);
  const stats = press(detail, "page");
  assert.equal(stats.panel, "stats");
  assert.deepEqual(press(stats, "back"), detail);
  assert.deepEqual(press(press(stats, "page"), "back"), stats);
  const history = press(bot, "page");
  assert.equal(history.panel, "history");
  assert.deepEqual(press(history, "back"), bot);
  assert.deepEqual(press(history, "page"), bot);
  assert.deepEqual(press(press(history, "open"), "back"), history);
  for (const state of [bot, history, detail, helper, stats]) {
    assert.equal(canGoBack(state), true);
    assert.deepEqual(press(state, "home"), device());
  }
});

test("friend detail returns to the list or rankings that opened it", async () => {
  const { Social } = await vite.ssrLoadModule("/src/social.ts");
  const social = new Social(() => {}, () => ({}));
  social.me = "me";
  social.data = { sharing: true, people: [{ handle: "friend" }], requests: [] };
  const list = social.mode;
  social.control("open");
  assert.equal(social.mode.page, "visit");
  assert.equal(social.control("back"), true);
  assert.equal(social.mode, list);
  social.click("ranks");
  const ranks = social.mode;
  social.click("visit-friend");
  const visit = social.mode;
  social.control("open");
  assert.equal(social.mode.page, "picker");
  for (const opener of [visit, ranks, list]) {
    assert.equal(social.control("back"), true);
    assert.equal(social.mode, opener);
  }
  assert.equal(social.control("back"), false);
});

test("settings edits stay in place and BACK closes inline Advanced", () => {
  const settings = jumpPage("settings");
  const ctx = { ids: ["__shell__", "__advanced__"] };
  for (const [key, edit] of [["left", -1], ["right", 1], ["open", 1]]) {
    const step = applyControl(settings, key, ctx);
    assert.equal(step.edit, edit);
    assert.equal(step.device, settings);
  }
  const row = applyControl(settings, "down", ctx).device;
  assert.equal(applyControl(row, "open", ctx).advanced, true);
  const advanced = openInlineAdvanced(row);
  assert.deepEqual(applyControl(advanced, "back", ctx).device, row);
  assert.deepEqual(applyControl(advanced, "home", ctx).device, device());
});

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
