import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { centralWindows, FRIENDS_ENABLED, Handle, Metrics, PokeKind, Publication, Snapshot } from "./friends";

const Session = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.int().positive() });
const Saved = z.object({ session: Session, expires: z.int().positive(), github: z.string().min(1).optional() });
const project = import.meta.env.VITE_SUPABASE_URL ?? "";
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";
export const configured = FRIENDS_ENABLED && /^https:\/\/[a-z0-9]+\.supabase\.co$/.test(project) && /^sb_publishable_[\w-]+$/.test(key);

class AccessDenied extends Error {}
export class KeychainError extends Error {}
export class SessionExpired extends Error {}

function keychain(operation: "read" | "delete" | { save: string }) {
  return invoke<string | null>("friends_session", { project, operation });
}

async function request(url: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal, ...init });
    const body: unknown = response.status === 204 ? null : await response.json();
    if (url.endsWith("/auth/v1/token?grant_type=refresh_token") && !response.ok) {
      const rejected = z.object({ error_code: z.enum(["refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired"]) });
      if (rejected.safeParse(body).success) throw new SessionExpired();
    }
    if (response.status === 401 || response.status === 403) throw new AccessDenied();
    if (!response.ok || (url.startsWith("https://api.github.com/") && response.status !== 200)) {
      const failure = z.object({ message: z.enum(["cooldown", "unavailable"]) }).safeParse(body);
      throw new Error(failure.success ? failure.data.message : "Request failed");
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

// Check the grant before requesting activity. Older versions requested repository
// access. Never use a broader or unverifiable token, even for aggregate queries.
async function publicMetricsToken(token: string): Promise<string | undefined> {
  try {
    const response = await fetch("https://api.github.com/rate_limit", {
      headers: { Authorization: "Bearer " + token },
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      cache: "no-store", signal: AbortSignal.timeout(5000),
    });
    if (response.status === 200 && response.headers.get("X-OAuth-Scopes") === "user:email") return token;
  } catch {
    // A failed probe must not prevent Supabase sign-in or public search.
  }
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// PKCE in the system browser. Only the completed session goes into Keychain.
export class FriendsApi {
  private verifier = "";
  private session?: z.infer<typeof Session>;
  private expires = 0;
  private renewing?: Promise<void>;
  private github?: { providerToken?: string };
  private counts?: { day: string; until: number; value: Metrics };

  saveFailed = false;

  async restore() {
    if (!configured) return;
    if (!this.session) {
      try {
        const value = await keychain("read");
        if (value === null) return;
        const saved = Saved.parse(JSON.parse(value));
        this.session = saved.session;
        this.github = { providerToken: saved.github };
        this.expires = saved.expires;
      } catch {
        throw new KeychainError();
      }
    }
    return Handle.parse(await this.rpc("friend_register"));
  }

  async signInWithOAuth() {
    if (!configured) throw new Error("Missing configuration");
    this.verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.verifier));
    await invoke("friends_authorize", { project, challenge: encode(new Uint8Array(hash)) });
  }

  private async token(grant: "pkce" | "refresh_token", payload: Record<string, string>) {
    const result = await request(project + "/auth/v1/token?grant_type=" + grant, {
      method: "POST", headers: { apikey: key, "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    const session = Session.parse(result);
    if (grant === "pkce") {
      const { provider_token } = z.object({ provider_token: z.string().nullish() }).parse(result);
      this.github = { providerToken: provider_token || undefined };
      this.counts = undefined;
    }
    this.session = session;
    this.expires = Date.now() + session.expires_in * 1000;
    try {
      const saved: z.infer<typeof Saved> = { session, expires: this.expires, github: this.github?.providerToken };
      await keychain({ save: JSON.stringify(saved) });
      this.saveFailed = false;
    } catch {
      this.saveFailed = true;
    }
  }

  async finish(code: string) {
    if (!configured || !this.verifier) throw new Error("No pending login");
    const verifier = this.verifier;
    this.verifier = "";
    await this.token("pkce", { auth_code: z.uuid().parse(code), code_verifier: verifier });
    return Handle.parse(await this.rpc("friend_register"));
  }

  private async post(path: string, body: unknown) {
    if (!configured || !this.session) throw new Error("Signed out");
    if (Date.now() + 60000 > this.expires) {
      this.renewing ??= this.token("refresh_token", { refresh_token: this.session.refresh_token })
        .finally(() => { this.renewing = undefined; });
      await this.renewing;
    }
    return request(project + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { apikey: key, Authorization: "Bearer " + this.session.access_token, "Content-Type": "application/json" },
    });
  }

  private rpc(name: string, body: unknown = {}) { return this.post("/rest/v1/rpc/" + name, body); }
  async snapshot() { return Snapshot.parse(await this.rpc("friend_snapshot")); }
  share(enabled: boolean) { return this.rpc("friend_share", { enabled }); }
  connect(handle: string) { return this.rpc("friend_connect", { handle: Handle.parse(handle) }); }
  poke(handle: string, preset: PokeKind) { return this.rpc("friend_poke", { handle: Handle.parse(handle), preset: PokeKind.parse(preset) }); }
  publish(data: Publication) { return this.rpc("friend_publish", Publication.parse(data)); }

  async logout() {
    // Sharing has already been disabled. Keep the logout pending if deletion fails.
    await keychain("delete");
    const session = this.session;
    this.session = undefined;
    this.github = undefined;
    this.counts = undefined;
    this.verifier = "";
    this.saveFailed = false;
    if (session) {
      // Best effort. Never rotate and re-save credentials during sign-out.
      await request(project + "/auth/v1/logout?scope=local", {
        method: "POST", headers: { apikey: key, Authorization: "Bearer " + session.access_token },
      }).catch(() => {});
    }
  }

  async metrics(handle: string): Promise<Metrics> {
    if (!configured || !this.session) throw new Error("Signed out");
    const now = Date.now();
    const { today, week } = centralWindows(now);
    if (this.counts?.day === today && now < this.counts.until) return this.counts.value;
    const login = Handle.parse(handle);
    const grant = this.github;
    let token = grant?.providerToken ? await publicMetricsToken(grant.providerToken) : undefined;
    if (!this.session || grant !== this.github) throw new Error("Signed out");
    let credited: Metrics;
    try {
      credited = token ? await contributions(token, login, today, week) : await publicCounts(login, today, week);
    } catch (error) {
      if (!token || !(error instanceof AccessDenied)) throw error;
      token = undefined;
      credited = await publicCounts(login, today, week);
    }
    if (grant !== this.github) throw new Error("Signed out");
    // Pushes and credited commits overlap. Use the larger estimate for each window.
    const pushed = await pushedCommits(token, login, today, week).catch(() => ({ today: 0, week: 0 }));
    const value = Metrics.parse({
      ...credited,
      commits_today: Math.max(credited.commits_today, pushed.today),
      commits_week: Math.max(credited.commits_week, pushed.week),
    });
    if (grant === this.github) this.counts = { day: today, until: now + 300000, value };
    return value;
  }
}

const merged = (login: string, start: string) => `is:pr is:public is:merged author:${login} merged:>=${start}`;

const commitCount = z.int().nonnegative();
const eventPage = z.array(z.object({
  id: z.string().optional(),
  type: z.string(),
  public: z.boolean().optional(),
  created_at: z.iso.datetime({ offset: true }).transform(Date.parse),
  payload: z.unknown().optional(),
  repo: z.unknown().optional(),
})).max(100);
const pushPayload = z.object({
  size: commitCount.nullish(),
  distinct_size: commitCount.nullish(),
  commits: z.array(z.unknown()).nullish().transform(items => items?.length),
  before: z.unknown().optional(), head: z.unknown().optional(),
});
const revision = z.string().regex(/^[a-f0-9]{40}$/i).refine(value => !/^0+$/.test(value));
const comparison = z.object({
  repo: z.object({ name: z.string().regex(/^[a-z0-9-]+\/[a-z0-9_.-]+$/i).refine(name => !/\/\.{1,2}$/.test(name)) }),
  before: revision, head: revision,
});
type Push = { today: boolean; count: number };

async function pushedCommits(token: string | undefined, login: string, today: string, week: string) {
  const start = Date.parse(week);
  const midnight = Date.parse(today);
  const now = Date.now();
  const headers = token ? { Authorization: "Bearer " + token } : undefined;
  const seen = new Set<string>();
  const pushes: Push[] = [];
  const pending: { today: boolean; path: string }[] = [];
  for (let page = 1; page <= 3; page++) {
    const url = `https://api.github.com/users/${login}/events/public?per_page=100` + (page === 1 ? "" : `&page=${page}`);
    const events = eventPage.parse(await request(url, { headers }));
    for (const event of events) {
      if (event.public !== true || event.type !== "PushEvent" || event.created_at < start || event.created_at > now) continue;
      if (event.id && seen.has(event.id)) continue;
      if (event.id) seen.add(event.id);
      const payload = pushPayload.safeParse(event.payload);
      if (!payload.success) continue;
      const { size, distinct_size, commits, before, head } = payload.data;
      const count = size ?? distinct_size ?? commits;
      const today = event.created_at >= midnight;
      if (count !== undefined) {
        pushes.push({ today, count });
        continue;
      }
      // GitHub also emits compact events with only the two revisions.
      const range = comparison.safeParse({ repo: event.repo, before, head });
      if (range.success) {
        const { repo, before, head } = range.data;
        pending.push({ today, path: `/repos/${repo.name}/compare/${before}...${head}?per_page=1` });
      }
    }
    if (events.length < 100 || events.some(event => event.created_at < start)) break;
  }

  // Limit concurrent compares and time spent on count-less events per refresh.
  const deadline = Date.now() + 9000;
  async function compare() {
    while (pending.length && Date.now() < deadline) {
      const { today, path } = pending.shift()!;
      try {
        const result = await request("https://api.github.com" + path, { headers });
        pushes.push({ today, count: z.object({ total_commits: commitCount }).parse(result).total_commits });
      } catch {
        // A deleted or inaccessible range should not discard other pushes.
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, compare));
  return pushes.reduce((counts, push) => ({
    today: Math.min(99999, counts.today + (push.today ? push.count : 0)),
    week: Math.min(99999, counts.week + push.count),
  }), { today: 0, week: 0 });
}

// GitHub limits results to the token's visibility. PR contributions count
// openings, so search by merge time instead. Never select nodes or edges.
async function contributions(token: string, login: string, today: string, week: string) {
  const query = `query($today: DateTime!, $week: DateTime!, $dayPR: String!, $weekPR: String!) {
    viewer {
      day: contributionsCollection(from: $today) { totalCommitContributions }
      week: contributionsCollection(from: $week) { totalCommitContributions }
    }
    dayPR: search(type: ISSUE, query: $dayPR, first: 1) { issueCount }
    weekPR: search(type: ISSUE, query: $weekPR, first: 1) { issueCount }
  }`;
  const variables = { today, week, dayPR: merged(login, today), weekPR: merged(login, week) };
  const response = await request("https://api.github.com/graphql", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const denied = z.object({ errors: z.array(z.object({ type: z.enum(["FORBIDDEN", "INSUFFICIENT_SCOPES"]) })).nonempty() });
  if (denied.safeParse(response).success) throw new AccessDenied();
  const commits = z.object({ totalCommitContributions: commitCount });
  const prs = z.object({ issueCount: z.int() });
  const { data } = z.object({ errors: z.never().optional(), data: z.object({
    viewer: z.object({ day: commits, week: commits }), dayPR: prs, weekPR: prs,
  }) }).parse(response);
  const commitsToday = Math.min(99999, data.viewer.day.totalCommitContributions);
  return Metrics.parse({
    commits_today: commitsToday,
    commits_week: Math.min(99999, Math.max(commitsToday, data.viewer.week.totalCommitContributions)),
    prs_today: data.dayPR.issueCount, prs_week: data.weekPR.issueCount,
  });
}

// GraphQL requires authentication. With no provider token use public search.
async function publicCounts(login: string, today: string, week: string) {
  async function total(type: "issues" | "commits", start: string) {
    const query = type === "issues" ? merged(login, start) : `author:${login} committer-date:>=${start}`;
    const body = await request(`https://api.github.com/search/${type}?per_page=1&q=` + encodeURIComponent(query));
    return z.object({ total_count: z.int(), incomplete_results: z.literal(false) }).parse(body).total_count;
  }
  const commitsToday = await total("commits", today);
  return Metrics.parse({
    prs_today: await total("issues", today), prs_week: await total("issues", week),
    commits_today: commitsToday, commits_week: Math.max(commitsToday, await total("commits", week)),
  });
}
