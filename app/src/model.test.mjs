import assert from "node:assert/strict";
import test, { after } from "node:test";
import { createServer } from "vite";

// Load the same TS, JSON and SVG imports as the webview without opening a port.
const vite = await createServer({ configFile: false, server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { bots, preview, limits, providerUsage } = await vite.ssrLoadModule("/src/model.ts");
const { busiest } = await vite.ssrLoadModule("/src/shell.ts");
const { device, applyControl, canGoBack, jumpPage, openInlineAdvanced, openLog, openSession } = await vite.ssrLoadModule("/src/machine.ts");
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

function activityViews(entries) {
  const agent = run("working");
  agent.recent_log = entries.map(([kind, text], i) => ({
    kind, text, ts: new Date(now - (entries.length - i - 1) * 60000).toISOString(),
  }));
  const snap = { summary: { agents: [agent] } };
  const detail = { ...device(), drill: agent.id, selected: agent.id, bot: agent.bot, panel: "agent" };
  const body = device => deviceView(snap, { ...input, device }).sections.body;
  const recent = deviceView(snap, { ...input, wide: true, device: detail }).sections.body.split(">ACTIVITY</div>")[1];
  const log = body(openLog(detail, agent.id));
  return { recent, log };
}

test("legacy and current spawn entries show subagents in Activity and the full log", () => {
  for (const text of ["Spawned a helper", "a helper", "Started a helper", "Spawned a subagent"]) {
    const { recent, log } = activityViews([["spawn", text]]);
    assert.match(recent, />Started a subagent</);
    assert.match(log, />Started a subagent</);
  }
  for (const kind of ["spawn", "activity", "message"]) {
    const { recent, log } = activityViews([[kind, "Spawned a helper"], [kind, "Started 4 helpers"]]);
    assert.match(recent, />Started a subagent</);
    assert.match(log, />Started a subagent</);
    assert.match(recent, />Started 4 subagents</);
    assert.match(log, />Started 4 subagents</);
  }
});

// A "Ran ..." line the server already shortened and redacted is shown as sent;
// the table below covers raw or older shapes that must still collapse to a label.
const sentAsReported = text => /^Ran \S/.test(text) && !/[|;&<>]|^Ran (?:python3?|node|bash|sh|zsh) -$|authorization|password|token/i.test(text);

test("server-reported Ran, Read and Search lines keep their command and file names", () => {
  for (const [kind, text] of [
    ["run", "Ran cargo test -p codex-live-server, 173 passed"],
    ["run", "Ran git log --format=%h -5"],
    ["read", "Read rollout.rs, phrase.rs"],
    ["search", 'Searched for "ordinary" in docs'],
    ["spawn", "Spawned review"],
  ]) {
    const { recent, log } = activityViews([[kind, text]]);
    const flat = html => html.replace(/<[^>]*>/g, " ").replace(/&(?:quot|#34);/g, '"').replace(/\s+/g, " ");
    assert.ok(flat(recent).includes(text), text);
    assert.ok(flat(log).includes(text), text);
  }
});

test("Activity and the activity log use short labels without command arguments", () => {
  const commands = [
    ["Ran git rev-list --all | xargs git show", "Checked git history"],
    ["git -C /fixture log --oneline", "Checked git history"],
    ["Ran git log --format=xxxxxxxxxx", "Checked git history"],
    ["git show HEAD:fixture", "Checked git history"],
    ["git status --short", "Checked changes"],
    ["git diff --stat", "Checked changes"],
    ["git branch fixture", "Used git"],
    ["Ran rg tests", "Searched the code"],
    ["Ran cat tests", "Read a file"],
    ["Ran unknown tests", "Ran a command"],
    ["Ran unit tests", "Ran tests"],
    ["Checked a running command", "Checked progress"],
    ["Ran shell: git status", "Checked changes"],
    ["cargo test --no-run", "Ran a command"],
    ["cargo run --bin test", "Ran a command"],
    ["cargo test, 2 failed", "Ran tests"],
    ["npm run --silent test", "Ran tests"],
    ["node --require fixture --test", "Ran tests"],
    ["python3 -B -m pytest", "Ran tests"],
    ["git grep fixture", "Searched the code"],
    ["grep -R fixture .", "Searched the code"],
    ["Ran rg -n 'fixture' | head", "Searched the code"],
    ["/bin/cat /fixture/data", "Read a file"],
    ["sed -n '1,4p' fixture", "Read a file"],
    ["head -20 fixture", "Read a file"],
    ["sed -i 's/fixture/value/g' file", "Edited a file"],
    ["apply_patch <<'PATCH'\nfixture\nPATCH", "Edited a file"],
    ["cd app && npm test", "Ran tests"],
    ["npm run test", "Ran tests"],
    ["Ran cargo test -p fixture", "Ran tests"],
    ["node --test fixture.test.mjs", "Ran tests"],
    ["node scripts/test.js", "Ran tests"],
    ["python3 -m pytest -q", "Ran tests"],
    ["env MODE=fixture npm run build", "Built the app"],
    ["bash -lc 'cargo build --release'", "Built the app"],
    ["node scripts/build.mjs", "Built the app"],
    ["cargo check", "Checked the code"],
    ["npm run lint", "Checked the code"],
    ["Ran python3 -", "Ran a script"],
    ["python -c 'fixture'", "Ran a script"],
    ["node -e 'fixture'", "Ran a script"],
    ["curl -H 'Authorization: Bearer fixture' https://example.invalid", "Made a web request"],
    ["Ran a command", "Ran a command"],
    ["tests", "Ran tests"],
    ["", "Ran a command"],
    ["gitish --token=fixture", "Ran a command"],
    ["unknown 'npm test' --password fixture", "Ran a command"],
    [`Ran /${"long/path/".repeat(30)}fixture --data '<b>fixture</b>'`, "Ran a command"],
  ];
  const cases = [
    ...commands.filter(([text]) => !sentAsReported(text)).map(([text, label]) => ["run", text, label]),
    ["write", "/fixture/output", "Wrote a file"],
    ["lint", "fixture", "Checked the code"],
    ["fix", "fixture", "Made a fix"],
    ["retry", "fixture", "Tried again"],
    ["spawn", "fixture", "Started a subagent"],
    ["open_pr", "fixture", "Requested review"],
    ["deploy", "fixture", "Deployed changes"],
    ["commit", "fixture", "Saved changes"],
    ["plan", "fixture", "Updated the plan"],
    ["finish", "Finished fixture", "Finished"],
    ["aborted", "fixture", "Stopped"],
    ["ask", "fixture", "Needs you"],
    ["error", "Ran unknown fixture", "Something failed"],
    ["error", "unknown --token fixture", "Something failed"],
    ["tool", "read_file: fixture", "Read a file"],
    ["tool", "exec_command: git log", "Checked git history"],
    ["tool", "apply_patch: fixture", "Edited a file"],
    ["tool", "unknown --token fixture", "Ran a command"],
    ["message", "Ran python3 -", "Ran a script"],
    ["message", "env API_KEY=fixture unknown", "Ran a command"],
    ["message", "sh -lc 'unknown --key fixture'", "Ran a command"],
    ["activity", "unknown --password fixture", "Ran a command"],
    ["activity", "Ran unknown --token fixture", "Ran a command"],
  ];
  for (const [kind, text, label] of cases) {
    const { recent, log } = activityViews([[kind, text]]);
    const description = `${kind} ${text}`;
    const labels = [...recent.matchAll(/<span class="text-line one">([^<]*)<\/span>/g)].map(m => m[1]);
    assert.deepEqual(labels, [label], description);
    assert.ok(labels[0].length <= 24, description);
    const privateText = /fixture|long\/path|--token|--password|Authorization/i;
    assert.doesNotMatch(recent, privateText, description);
    if (["run", "tool", "message", "activity"].includes(kind)) {
      assert.ok(log.includes(`<span class="lg-tx"><span class="text-line one">${label}</span></span>`), description);
      assert.doesNotMatch(log, privateText, description);
    }
  }
});

test("Activity summarizes a write while the full log keeps its capped description", () => {
  const description = "a short summary ".repeat(6).trim();
  const { recent, log } = activityViews([["write", description]]);
  assert.match(recent, /Wrote a file/);
  assert.ok(log.replace(/<[^>]+>/g, "").includes("Wrote " + description.slice(0, 80).trim()));
  assert.ok(!log.replace(/<[^>]+>/g, "").includes(description));
});

test("Activity keeps all meaningful events newest first, times and alert markers", () => {
  const { recent, log } = activityViews([
    ["run", "git log"], ["message", "Found 2 failing checks"], ["error", "Failed"],
    ["ask", "Needs you"], ["run", "........"], ["edit", "xxxxxxxx"], ["unknown", "fixture"],
  ]);
  assert.deepEqual([...recent.matchAll(/<span class="time">([^<]*)<\/span>/g)].map(m => m[1]), ["3m", "4m", "5m", "6m"]);
  assert.match(recent, /event ask[\s\S]*event err[\s\S]*glyph x[\s\S]*Found 2 failing checks[\s\S]*Checked git history/);
  assert.doesNotMatch(recent, /fixture|Edited a file|Ran a command/);
  assert.match(log, /lg-ic ask[\s\S]*lg-ic err[\s\S]*Found 2 failing checks[\s\S]*Checked git history/);
});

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

test("stopped sessions notify without attention and show a stop badge instead of an error", () => {
  const stopped = run("stopped");
  const snap = { summary: { agents: [stopped] } };
  assert.equal(notification(stopped).word, "Stopped");
  assert.equal(notification({ ...stopped, attention: "error" }).word, "Error");
  assert.equal(notification(run("error")).word, "Error");
  for (const screen of [
    { page: "sleeping" },
    { drill: true, bot: stopped.bot, panel: "history" },
    { drill: true, bot: stopped.bot, panel: "agent", selected: stopped.id },
  ]) {
    const { sections } = deviceView(snap, { ...input, device: { ...device(), ...screen } });
    assert.match(sections.body, /Stopped/);
    if (screen.page === "sleeping") {
      assert.match(sections.body, /alert stop/);
      assert.doesNotMatch(sections.body, /alert (?!stop)|led-blink|Error/);
    } else {
      assert.doesNotMatch(sections.body, /alert |led-blink|Error/);
    }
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

test("welcome explains where Codex or Claude Code sessions run", async () => {
  const { setupView } = await vite.ssrLoadModule("/src/view.ts");
  for (const computer of ["Mac", "PC"]) {
    const { body } = setupView(1, "", computer);
    const lines = body.split(/<[^>]+>/).map(line => line.trim()).filter(Boolean);
    assert.deepEqual(lines, [
      "Watch Codex or Claude Code sessions",
      "Try Demo",
      `Watch on this ${computer}`,
      "Your agents run here",
      "Watch on another machine",
      "Grok Bot's computer runs your agents",
    ]);
    assert.ok(body.includes(`data-choice="1">Watch on this ${computer}`));
    assert.match(body, /data-choice="2">Watch on another machine/);
  }
  assert.match(setupView(2, "Could not save connection", "Mac").body, /Could not save connection/);
});

test("local errors and update choices fit the existing screen roles", async () => {
  const { offlineView, updateHeader } = await vite.ssrLoadModule("/src/view.ts");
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
      assert.doesNotMatch(Object.values(view.sections).join(""), /fixture check|Ran a command|>LOG</);
      press("page");
    }
    press("open"); // Sleeping bot
    press("open"); // Session
    press("open"); // Activity
    assert.equal(screen.device.log, agents[0].id);
    const activity = deviceView(snap, screen).sections.body;
    assert.match(activity, /Ran a command/);
    assert.doesNotMatch(activity, /fixture check/);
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
      const disclosure = deviceView(snap, screen).sections.body;
      assert.match(disclosure, /Email is used for sign-in/);
      assert.match(disclosure, /Public PR and commit counts/);
      assert.match(disclosure, /No repo permissions requested/);
      assert.equal(canGoBack(screen.device), true);
      press("back");
      assert.deepEqual(screen.device, opener);
      assert.doesNotMatch(deviceView(snap, screen).sections.head, /SIGN IN/);
    }
  });
}

test("BACK retraces helper, session and bot, HOME clears every level", () => {
  const ctx = { ids: ["one", "two"], nameOf: id => id, rows: ["first", "second"], helpers: [], helperOffsets: [], maxOffset: 3, nextOffset: 3 };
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
  const helper = openSession(detail, "child");
  assert.equal(helper.selected, "child");
  assert.deepEqual(press(helper, "back"), detail);
  assert.deepEqual(press(detail, "back"), bot);
  assert.deepEqual(press(bot, "back"), main);
  const scrolled = press(detail, "page");
  assert.equal(scrolled.offset, 3);
  assert.deepEqual(press(scrolled, "back"), bot);
  const history = press(bot, "page");
  assert.equal(history.panel, "history");
  assert.deepEqual(press(history, "back"), bot);
  assert.deepEqual(press(history, "page"), bot);
  assert.deepEqual(press(press(history, "open"), "back"), history);
  for (const state of [bot, history, detail, helper, scrolled]) {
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
