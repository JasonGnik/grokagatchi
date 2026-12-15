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
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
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
    if (url.endsWith("/rate_limit")) return Response.json({}, { headers: { "X-OAuth-Scopes": "user:email" } });
    assert.equal(init.headers.Authorization, "Bearer provider");
    if (url.includes("/events/public?")) return Response.json([]);
    assert.equal(url, "https://api.github.com/graphql");
    const { query, variables } = JSON.parse(init.body);
    assert.match(query, /totalCommitContributions/);
    assert.doesNotMatch(query, /nodes|edges|totalPullRequestContributions/);
    assert.match(variables.dayPR, /is:public/);
    assert.match(variables.weekPR, /is:public/);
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
  assert.equal(calls.length, 5);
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
  type: "PushEvent", public: true, created_at, repo: { name: "org/project" },
  payload: { ref: "refs/heads/feat/live-tree", ...payload }, ...extra,
});
const fullPage = event => [event, ...Array.from({ length: 99 }, () => ({ type: "WatchEvent", created_at: monday }))];

async function github(t, pages, {
  day = 2, week = 5, provider = "mock", expired = false, scopes = "user:email",
  scopeError = false, denied = false, compared = 7,
} = {}) {
  const { FriendsApi } = await (await load(t, true))("friends-api");
  const api = new FriendsApi();
  let saved;
  globalThis.window = { setTimeout, __TAURI_INTERNALS__: {
    async invoke(command, { operation }) {
      if (command === "friends_authorize") return;
      if (operation === "read") return saved;
      saved = operation.save;
    },
  } };
  t.after(() => { delete globalThis.window; });
  t.mock.method(Date, "now", () => Date.parse(friday));
  const urls = [], requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.includes("/auth/")) return Response.json({
      access_token: "mock", refresh_token: "mock", provider_token: provider, expires_in: 3600,
    });
    if (url.endsWith("friend_register")) return Response.json("friend");
    requests.push([new URL(url).pathname, init.headers?.Authorization]);
    if (url.endsWith("/rate_limit")) {
      if (scopeError && requests.length === 1) throw new Error("Unavailable");
      return Response.json({}, { headers: scopes === null ? {} : { "X-OAuth-Scopes": scopes } });
    }
    if (url.includes("/search/")) return Response.json({ total_count: 1, incomplete_results: false });
    if (url.endsWith("/graphql")) {
      if (denied) return Response.json({ errors: [{ type: "INSUFFICIENT_SCOPES" }] });
      if (expired) return Response.json({}, { status: 401 });
      return Response.json({ data: {
        viewer: { day: { totalCommitContributions: day }, week: { totalCommitContributions: week } },
        dayPR: { issueCount: 1 }, weekPR: { issueCount: 4 },
      } });
    }
    urls.push([url, init.headers?.Authorization === "Bearer mock"]);
    if (url.includes("/compare/")) return Response.json({ total_commits: compared });
    const page = pages[urls.length - 1];
    return page instanceof Response ? page : Response.json(page);
  });
  await api.signInWithOAuth();
  const result = await api.metrics(await api.finish(crypto.randomUUID()));
  assert(result.commits_today <= result.commits_week);
  return { result, urls, requests, api, FriendsApi };
}

test("feature and main pushes on public repos use Chicago cutoffs and stop at last week", async t => {
  const page = fullPage(push(midnight, { size: 6, distinct_size: 4 }, { public: true, id: "1" }));
  const second = fullPage(push(monday, { distinct_size: 2, ref: "refs/heads/main" }, { public: true }));
  second[1] = push(monday, { commits: [{ sha: "example", message: "example" }] });
  second[2] = push(sunday, { size: 100 });
  second[3] = page[0];
  const { result, urls } = await github(t, [page, second]);
  assert.deepEqual(result, { commits_today: 6, commits_week: 9, prs_today: 1, prs_week: 4 });
  assert.deepEqual(urls, [
    ["https://api.github.com/users/friend/events/public?per_page=100", true],
    ["https://api.github.com/users/friend/events/public?per_page=100&page=2", true],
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
    const { result, urls } = await github(t, [[]], options);
    assert.deepEqual(urls, [["https://api.github.com/users/friend/events/public?per_page=100", false]]);
    assert.equal(result.commits_today, 1);
  });
}

test("private and unmarked pushes never count or trigger comparisons", async t => {
  const { result, urls } = await github(t, [[
    push(midnight, { size: 10 }, { public: false }),
    push(midnight, { size: 11 }, { public: undefined }),
    push(midnight, { before: "a".repeat(40), head: "b".repeat(40) }, { public: false }),
  ]]);
  assert.equal(urls.length, 1);
  assert.deepEqual(result, { commits_today: 2, commits_week: 5, prs_today: 1, prs_week: 4 });
});

for (const options of [{ scopes: "user:email" }, { scopes: "repo, user:email" }, { scopes: null }, { scopeError: true }]) {
  test(`six public feature-branch commits survive grant ${JSON.stringify(options)}`, async t => {
    const before = "a".repeat(40), head = "b".repeat(40);
    const { result, requests } = await github(t, [[push(midnight, { before, head })]],
      { ...options, day: 1, week: 1, compared: 6 });
    assert.deepEqual([result.commits_today, result.commits_week], [6, 6]);
    const auth = options.scopes === "user:email" ? "Bearer mock" : undefined;
    assert.deepEqual(requests.slice(-2), [
      ["/users/friend/events/public", auth],
      [`/repos/org/project/compare/${before}...${head}`, auth],
    ]);
  });
}

test("restored broad tokens are rechecked and excluded from all activity reads", async t => {
  const page = [push(midnight, { size: 6 })];
  const { FriendsApi, requests } = await github(t, [page, page], { scopes: "repo, user:email" });
  const first = requests.splice(0);
  const restarted = new FriendsApi();
  const counts = await restarted.metrics(await restarted.restore());
  assert.equal(counts.commits_today, 6);
  assert.deepEqual(requests, first);
  assert.deepEqual(requests[0], ["/rate_limit", "Bearer mock"]);
  assert(requests.slice(1).every(([, auth]) => auth === undefined));
});

test("Friends list, visit and ranks identify estimated public commits", async t => {
  const loadModule = await load(t, true);
  const { Social } = await loadModule("social");
  const { socialView } = await loadModule("social-view");
  const social = new Social(() => {}, () => ({}));
  social.me = "viewer";
  social.data.sharing = true;
  social.data.people = [{ handle: "friend", pets: [], shell: "smoke", score: { prs_today: 1, commits_today: 6 } }];
  for (const action of ["list", "ranks", "visit-friend"]) {
    social.click(action);
    assert.match(socialView(social, false).body, /title="Estimated public commits[^"]*">~6/);
  }
});

test("a failed scope probe retries at cache expiry", async t => {
  const { api, requests } = await github(t, [[], []], { scopeError: true });
  const count = requests.length;
  await api.metrics("friend");
  assert.equal(requests.length, count);
  t.mock.method(Date, "now", () => Date.parse(friday) + 300000);
  const recovered = await api.metrics("friend");
  assert.equal(recovered.commits_today, 2);
  assert.deepEqual(requests.slice(count), [
    ["/rate_limit", "Bearer mock"], ["/graphql", "Bearer mock"], ["/users/friend/events/public", "Bearer mock"],
  ]);
});

for (const options of [{ scopes: "repo, read:user, user:email" }, { scopes: "user:email, public_repo" },
  { scopes: "read:user, user:email" }, { scopes: null }, { scopeError: true }]) {
  test(`sign-in survives unsafe or unknown GitHub grant ${JSON.stringify(options)}`, async t => {
    const { result, requests } = await github(t, [[]], options);
    assert.deepEqual(requests, [
      ["/rate_limit", "Bearer mock"],
      ["/search/commits", undefined], ["/search/issues", undefined],
      ["/search/issues", undefined], ["/search/commits", undefined],
      ["/users/friend/events/public", undefined],
    ]);
    assert.deepEqual(result, { commits_today: 1, commits_week: 1, prs_today: 1, prs_week: 1 });
  });
}

test("GraphQL scope errors fall back to unauthenticated public searches", async t => {
  const { result, requests } = await github(t, [[]], { denied: true });
  assert.equal(result.commits_today, 1);
  assert.equal(requests[1][0], "/graphql");
  assert.equal(requests.length, 7);
  assert.deepEqual(requests[6], ["/users/friend/events/public", undefined]);
  assert(requests.slice(2, 6).every(([path, auth]) => path.startsWith("/search/") && !auth));
});

test("logout during the scope check prevents subsequent activity reads", async t => {
  const { FriendsApi } = await (await load(t, true))("friends-api");
  const api = new FriendsApi();
  globalThis.window = { setTimeout, __TAURI_INTERNALS__: { invoke: async () => {} } };
  t.after(() => { delete globalThis.window; });
  let finishProbe;
  const probe = new Promise(resolve => { finishProbe = resolve; });
  const githubCalls = [];
  t.mock.method(globalThis, "fetch", async url => {
    if (url.includes("/auth/v1/token")) return Response.json({
      access_token: "mock", refresh_token: "mock", provider_token: "provider", expires_in: 3600,
    });
    if (url.endsWith("friend_register")) return Response.json("friend");
    if (url.includes("/auth/v1/logout")) return new Response(null, { status: 204 });
    githubCalls.push(url);
    return probe;
  });
  await api.signInWithOAuth();
  const handle = await api.finish(crypto.randomUUID());
  const pending = api.metrics(handle);
  await api.logout();
  finishProbe(Response.json({}, { headers: { "X-OAuth-Scopes": "user:email" } }));
  await assert.rejects(pending, /Signed out/);
  assert.deepEqual(githubCalls, ["https://api.github.com/rate_limit"]);
});

async function sessionHarness(t) {
  const loadModule = await load(t, true);
  const { FriendsApi } = await loadModule("friends-api");
  const { Social } = await loadModule("social");
  const storage = new Map();
  const vault = { value: null, reads: 0, saves: 0, deletes: 0 };
  globalThis.window = { setTimeout, __TAURI_INTERNALS__: {
    async invoke(command, { project, operation }) {
      assert.equal(project, "https://example.supabase.co");
      if (command === "friends_authorize") return;
      assert.equal(command, "friends_session");
      if (operation === "read") {
        vault.reads++;
        if (vault.denied) throw new Error("denied");
        return vault.value;
      }
      if (operation === "delete") {
        vault.deletes++;
        vault.value = null;
      } else {
        vault.saves++;
        if (vault.locked) throw new Error("locked");
        vault.value = operation.save;
      }
    },
  } };
  globalThis.localStorage = {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  };
  t.after(() => { delete globalThis.window; delete globalThis.localStorage; });
  const paths = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = url.split("/").at(-1);
    paths.push(path);
    if (path === "token?grant_type=pkce") return Response.json({
      access_token: "mock", refresh_token: "first", provider_token: "provider", expires_in: 3600,
    });
    if (path === "token?grant_type=refresh_token") {
      assert.ok(JSON.parse(init.body).refresh_token === "first");
      if (vault.expired) return Response.json({ error_code: "refresh_token_not_found" }, { status: 400 });
      return Response.json({ access_token: "renewed", refresh_token: "second", expires_in: 3600 });
    }
    if (path === "friend_register") {
      if (vault.offline) throw new Error("offline");
      return Response.json("friend");
    }
    if (path === "friend_snapshot") return Response.json({ sharing: true, people: [], requests: [], poke: null });
    if (path === "friend_share") assert.deepEqual(JSON.parse(init.body), { enabled: false });
    else assert.equal(path, "logout?scope=local");
    return new Response(null, { status: 204 });
  });
  async function login() {
    const api = new FriendsApi();
    await api.signInWithOAuth();
    await api.finish(crypto.randomUUID());
    paths.length = 0;
  }
  return { vault, storage, paths, login, social: () => new Social(() => {}, () => ({})), loadModule };
}

test("a fresh Friends instance restores sharing and persists one rotated session", async t => {
  const { vault, paths, login, social } = await sessionHarness(t);
  await login();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600000);
  const restarted = social();
  await restarted.restore();
  assert.equal(restarted.me, "friend");
  assert.equal(restarted.data.sharing, true);
  assert.deepEqual(paths, ["token?grant_type=refresh_token", "friend_register", "friend_snapshot"]);
  const saved = JSON.parse(vault.value);
  assert.ok(saved.github === "provider" && saved.session.refresh_token === "second");
  assert.equal(vault.saves, 2);
  await social().restore();
  assert.equal(vault.saves, 2);
  assert.equal(vault.deletes, 0);
});

test("missing, unreadable and malformed Keychain items stay distinct from logout", async t => {
  const { vault, paths, social, loadModule } = await sessionHarness(t);
  const { socialView } = await loadModule("social-view");
  const fresh = social();
  await fresh.restore();
  assert.equal(fresh.message, "");
  vault.value = "malformed";
  for (const denied of [true, false]) {
    vault.denied = denied;
    const restarted = social();
    await restarted.restore();
    const view = socialView(restarted, false);
    assert.match(view.body, /macOS.*Keychain/);
    assert.equal(view.hint, "Sign in again");
  }
  assert.equal(vault.reads, 3);
  assert.equal(vault.saves + vault.deletes + paths.length, 0);
});

test("pending logout runs before any restored snapshot", async t => {
  const { vault, storage, paths, login, social } = await sessionHarness(t);
  await login();
  storage.set("friends-stop:friend", "logout");
  const restarted = social();
  await restarted.restore();
  assert.deepEqual(paths, ["friend_register", "friend_share", "logout?scope=local"]);
  assert.equal(vault.deletes, 1);
  assert.equal(storage.size, 0);
  assert.equal(restarted.me, "");
});

test("rejected refresh preserves the item and prompts for sign-in", async t => {
  const { vault, login, social } = await sessionHarness(t);
  await login();
  vault.expired = true;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600000);
  const restarted = social();
  await restarted.restore();
  assert.match(restarted.message, /expired/);
  assert.equal(vault.saves, 1);
  assert.equal(vault.deletes, 0);
});

test("temporary network loss retries restore without overwriting the saved session", async t => {
  const { vault, login, social } = await sessionHarness(t);
  await login();
  vault.offline = true;
  const restarted = social();
  await restarted.restore();
  assert.match(restarted.message, /retry/);
  vault.offline = false;
  await restarted.restore();
  assert.equal(restarted.me, "friend");
  assert.equal(vault.reads, 1);
  assert.equal(vault.saves, 1);
  assert.equal(vault.deletes, 0);
});

test("failed rotation write warns without losing the active session", async t => {
  const { vault, login, social } = await sessionHarness(t);
  await login();
  vault.locked = true;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 3600000);
  const restarted = social();
  await restarted.restore();
  assert.equal(restarted.me, "friend");
  assert.equal(restarted.message, "Sign-in not saved");
  assert.equal(vault.deletes, 0);
});
