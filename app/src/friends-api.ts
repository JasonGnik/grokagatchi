import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { centralWindows, FRIENDS_ENABLED, Handle, Metrics, PokeKind, Publication, Snapshot } from "./friends";

const Session = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.int().positive() });
const project = import.meta.env.VITE_SUPABASE_URL ?? "";
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";
export const configured = FRIENDS_ENABLED && /^https:\/\/[a-z0-9]+\.supabase\.co$/.test(project) && /^sb_publishable_[\w-]+$/.test(key);

class AccessDenied extends Error {}

async function request(url: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal, ...init });
    const body: unknown = response.status === 204 ? null : await response.json();
    if (response.status === 401 || response.status === 403) throw new AccessDenied();
    if (!response.ok) {
      const failure = z.object({ message: z.enum(["cooldown", "unavailable"]) }).safeParse(body);
      throw new Error(failure.success ? failure.data.message : "Request failed");
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// PKCE in the system browser. No callback listener, persistent tokens or browser storage.
export class FriendsApi {
  private verifier = "";
  private session?: z.infer<typeof Session>;
  private expires = 0;
  private renewing?: Promise<void>;
  private github?: string;
  private counts?: { day: string; until: number; value: Metrics };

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
      this.github = z.object({ provider_token: z.string().min(1).nullish() }).parse(result).provider_token ?? undefined;
      this.counts = undefined;
    }
    this.session = session;
    this.expires = Date.now() + this.session.expires_in * 1000;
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
    try { await this.post("/auth/v1/logout?scope=local", {}); }
    finally { this.session = undefined; this.github = undefined; this.counts = undefined; this.verifier = ""; }
  }

  async metrics(handle: string): Promise<Metrics> {
    if (!configured || !this.session) throw new Error("Signed out");
    const now = Date.now();
    const { today, week } = centralWindows(now);
    if (this.counts?.day === today && now < this.counts.until) return this.counts.value;
    const login = Handle.parse(handle);
    const token = this.github;
    let value: Metrics;
    try {
      value = token ? await contributions(token, login, today, week) : await publicCounts(login, today, week);
    } catch (error) {
      if (!token || !(error instanceof AccessDenied)) throw error;
      value = await publicCounts(login, today, week);
    }
    if (token === this.github) this.counts = { day: today, until: now + 300000, value };
    return value;
  }
}

const merged = (login: string, start: string) => `is:pr is:merged author:${login} merged:>=${start}`;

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
  const denied = z.object({ errors: z.array(z.object({ type: z.literal("FORBIDDEN") })).nonempty() });
  if (denied.safeParse(response).success) throw new AccessDenied();
  const commits = z.object({ totalCommitContributions: z.int() });
  const prs = z.object({ issueCount: z.int() });
  const { data } = z.object({ errors: z.never().optional(), data: z.object({
    viewer: z.object({ day: commits, week: commits }), dayPR: prs, weekPR: prs,
  }) }).parse(response);
  return Metrics.parse({
    commits_today: data.viewer.day.totalCommitContributions, commits_week: data.viewer.week.totalCommitContributions,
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
  return Metrics.parse({
    prs_today: await total("issues", today), prs_week: await total("issues", week),
    commits_today: await total("commits", today), commits_week: await total("commits", week),
  });
}
