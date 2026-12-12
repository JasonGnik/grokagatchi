// Run from app with node --test scripts/friends.test.mjs. Load the same
// TypeScript and Vite feature flag as the widget without starting a web server.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

async function load(t, enabled) {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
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
    if (url.includes("/events?")) return Response.json([]);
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
  assert.equal(calls.length, 4);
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

const friday = "2026-12-11T19:00:00Z";
const midnight = "2026-12-11T06:00:00Z";
const monday = "2026-12-07T06:00:00Z";
const sunday = "2026-12-07T05:59:59Z";
const push = (created_at, payload, extra = {}) => ({
  type: "PushEvent", created_at, repo: { name: "org/project" },
  payload: { ref: "refs/heads/codex/big-build", ...payload }, ...extra,
});
const fullPage = event => [event, ...Array.from({ length: 99 }, () => ({ type: "WatchEvent", created_at: monday }))];

async function github(t, pages, { day = 2, week = 5, provider = "mock", expired = false } = {}) {
  const { FriendsApi } = await (await load(t, true))("friends-api");
  const api = new FriendsApi();
  globalThis.window = { setTimeout, __TAURI_INTERNALS__: { invoke: async () => {} } };
  t.after(() => { delete globalThis.window; });
  t.mock.method(Date, "now", () => Date.parse(friday));
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.includes("/auth/")) return Response.json({
      access_token: "mock", refresh_token: "mock", provider_token: provider, expires_in: 3600,
    });
    if (url.endsWith("friend_register")) return Response.json("friend");
    if (url.includes("/search/")) return Response.json({ total_count: 1, incomplete_results: false });
    if (url.endsWith("/graphql")) {
      if (expired) return Response.json({}, { status: 401 });
      return Response.json({ data: {
        viewer: { day: { totalCommitContributions: day }, week: { totalCommitContributions: week } },
        dayPR: { issueCount: 1 }, weekPR: { issueCount: 4 },
      } });
    }
    urls.push([url, init.headers.Authorization === "Bearer mock"]);
    if (url.includes("/compare/")) return Response.json({ total_commits: 7 });
    const page = pages[urls.length - 1];
    return page instanceof Response ? page : Response.json(page);
  });
  await api.signInWithOAuth();
  const result = await api.metrics(await api.finish(crypto.randomUUID()));
  assert(result.commits_today <= result.commits_week);
  return { result, urls };
}

test("feature and main pushes on public and private repos use Chicago cutoffs and stop at last week", async t => {
  const page = fullPage(push(midnight, { size: 6, distinct_size: 4 }, { public: false, id: "1" }));
  const second = fullPage(push(monday, { distinct_size: 2, ref: "refs/heads/main" }, { public: true }));
  second[1] = push(monday, { commits: [{ sha: "example", message: "example" }] });
  second[2] = push(sunday, { size: 100 });
  second[3] = page[0];
  const { result, urls } = await github(t, [page, second]);
  assert.deepEqual(result, { commits_today: 6, commits_week: 9, prs_today: 1, prs_week: 4 });
  assert.deepEqual(urls, [
    ["https://api.github.com/users/friend/events?per_page=100", true],
    ["https://api.github.com/users/friend/events?per_page=100&page=2", true],
  ]);
});

test("three-page cap and independent maximum for each period", async t => {
  const pages = Array.from({ length: 4 }, () => fullPage(push(midnight, { size: 3 })));
  const { result, urls } = await github(t, pages, { day: 4, week: 15 });
  assert.equal(urls.length, 3);
  assert.deepEqual(result, { commits_today: 9, commits_week: 15, prs_today: 1, prs_week: 4 });
});

test("compact pushes compare only validated GitHub revisions", async t => {
  const before = "a".repeat(40), head = "b".repeat(40);
  const { result, urls } = await github(t, [[push(midnight, { before, head }),
    push(midnight, { before, head }, { repo: { name: "../bad" } })]]);
  assert.equal(result.commits_today, 7);
  assert.equal(urls.length, 2);
  assert.deepEqual(urls[1], [`https://api.github.com/repos/org/project/compare/${before}...${head}?per_page=1`, true]);
});

for (const status of [401, 403, 500, 202]) {
  test(`Events HTTP ${status} leaves GraphQL counts intact`, async t => {
    const { result } = await github(t, [Response.json([push(midnight, { size: 42 })], { status })]);
    assert.deepEqual(result, { commits_today: 2, commits_week: 5, prs_today: 1, prs_week: 4 });
  });
}

test("malformed events cannot publish invalid totals", async t => {
  const { result } = await github(t, [[push(midnight, { size: -9 }), push("bad", { size: 500 })]], { day: 9, week: 2 });
  assert.equal(result.commits_week, 9);
});

test("large pushes saturate both integer counters", async t => {
  const { result } = await github(t, [[push(midnight, { size: 100000 })]]);
  assert.equal(result.commits_today, 99999);
  assert.equal(result.commits_week, 99999);
});

for (const options of [{ provider: null }, { expired: true }]) {
  test(`public search when OAuth is ${options.expired ? "expired" : "missing"}`, async t => {
    const { result, urls } = await github(t, [], options);
    assert.deepEqual(urls, []);
    assert.equal(result.commits_today, 1);
  });
}
