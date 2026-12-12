import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";
import { centralWindows, FRIENDS_ENABLED, Handle, PokeKind, Publication, Snapshot } from "./friends";

const Session = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.int().positive() });
const project = import.meta.env.VITE_SUPABASE_URL ?? "";
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? "";
export const configured = FRIENDS_ENABLED && /^https:\/\/[a-z0-9]+\.supabase\.co$/.test(project) && /^sb_publishable_[\w-]+$/.test(key);

async function request(url: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(url, { credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", signal: controller.signal, ...init });
    const body: unknown = response.status === 204 ? null : await response.json();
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

// PKCE in the system browser. No callback listener, persistent tokens or provider token storage.
export class FriendsApi {
  private verifier = "";
  private session?: z.infer<typeof Session>;
  private expires = 0;
  private renewing?: Promise<void>;
  private counts?: { day: string; until: number; today: number; week: number };

  async signIn() {
    if (!configured) throw new Error("Missing configuration");
    this.verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(this.verifier));
    await invoke("friends_authorize", { project, challenge: encode(new Uint8Array(hash)) });
  }

  private async token(grant: "pkce" | "refresh_token", payload: Record<string, string>) {
    const result = await request(project + "/auth/v1/token?grant_type=" + grant, {
      method: "POST", headers: { apikey: key, "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    this.session = Session.parse(result);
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
    finally { this.session = undefined; this.counts = undefined; this.verifier = ""; }
  }

  async merges(handle: string) {
    if (!configured || !this.session) throw new Error("Signed out");
    const now = Date.now();
    const windows = centralWindows(now);
    if (this.counts?.day === windows.today && now < this.counts.until) return this.counts;
    const search = async (start: string) => {
      const query = `is:public is:pr is:merged author:${Handle.parse(handle)} merged:>=${start}`;
      const result = await request("https://api.github.com/search/issues?per_page=1&q=" + encodeURIComponent(query));
      return z.object({ total_count: z.int().nonnegative(), incomplete_results: z.literal(false) }).parse(result).total_count;
    };
    const today = await search(windows.today);
    const week = windows.week === windows.today ? today : await search(windows.week);
    return this.counts = { day: windows.today, until: now + 300000, today, week: Math.max(today, week) };
  }
}
