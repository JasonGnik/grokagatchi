// Run from app with node --test scripts/friends.test.mjs. Load the same
// TypeScript and Vite feature flag as the widget without starting a web server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "vite";

async function load(t, enabled) {
  const vite = await createServer({
    configFile: false, envFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    define: {
      "import.meta.env.VITE_FRIENDS_ENABLED": JSON.stringify(String(enabled)),
      "import.meta.env.VITE_SUPABASE_URL": JSON.stringify("https://example.supabase.co"),
      "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": JSON.stringify("sb_publishable_mock"),
    },
  });
  t.after(() => vite.close());
  return path => vite.ssrLoadModule("/src/" + path + ".ts");
}

test("Back returns to the exact parent of each Friends screen", async t => {
  const loadModule = await load(t, true);
  const { Social } = await loadModule("social");
  const social = new Social(() => {}, () => ({}));
  social.data.sharing = true;
  social.data.people = [{ handle: "friend" }];
  social.click("row-1");
  assert.equal(social.mode.page, "add");
  social.control("back");
  assert.deepEqual(social.mode, { page: "list", index: 1 });
  social.click("ranks");
  social.click("period");
  social.click("visit-friend");
  social.click("poke");
  assert.equal(social.mode.page, "picker");
  for (const page of ["visit", "ranks", "list"]) {
    assert(social.control("back"));
    assert.equal(social.mode.page, page);
    assert.equal(social.period, "week");
  }
  assert.equal(social.control("back"), false);
});

test("OAuth counts only leave the GitHub boundary as bounded integers", async t => {
  const loadModule = await load(t, true);
  const { FriendsApi } = await loadModule("friends-api");
  const { Metrics } = await loadModule("friends");
  const api = new FriendsApi();
  globalThis.window = { setTimeout, __TAURI_INTERNALS__: { invoke: async () => {} } };
  t.after(() => { delete globalThis.window; });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(url);
    if (url.includes("/auth/")) return Response.json({
      access_token: "mock", refresh_token: "mock", provider_token: "provider", expires_in: 3600,
    });
    if (url.endsWith("friend_register")) return Response.json("friend");
    assert.equal(url, "https://api.github.com/graphql");
    const { query, variables } = JSON.parse(init.body);
    assert.match(query, /totalCommitContributions/);
    assert.doesNotMatch(query, /nodes|edges|totalPullRequestContributions/);
    assert.match(variables.dayPR, /author:friend merged:>=/);
    return Response.json({ data: {
      viewer: { day: { totalCommitContributions: 5 }, week: { totalCommitContributions: 12 } },
      dayPR: { issueCount: 1 }, weekPR: { issueCount: 3 },
    } });
  });
  await api.signInWithOAuth();
  const handle = await api.finish(crypto.randomUUID());
  const metrics = await api.metrics(handle);
  assert.deepEqual(metrics, { commits_today: 5, commits_week: 12, prs_today: 1, prs_week: 3 });
  assert(!Metrics.safeParse({ ...metrics, repository: "extra" }).success);
  assert(!Metrics.safeParse({ ...metrics, prs_week: 0 }).success);
  await api.metrics(handle);
  assert.equal(calls.length, 3);
});

test("disabled Friends cannot start an external request", async t => {
  const loadModule = await load(t, false);
  const { FriendsApi, configured } = await loadModule("friends-api");
  const api = new FriendsApi();
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network request"));
  assert.equal(configured, false);
  await assert.rejects(api.signInWithOAuth());
  await assert.rejects(api.metrics("friend"));
  assert.equal(fetch.mock.callCount(), 0);
});
