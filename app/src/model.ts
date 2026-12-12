// Pure derivations from the typed feed. No DOM, no IPC.
import { spriteFor, type Sprite } from "./sprites";
import { PRIORITY } from "./states";
import type { Agent, Provider, Summary } from "./types.gen";

/** Mirrors `feed::ServerLink` in src-tauri/src/feed.rs. */
export interface ServerLink {
  url: string;
  label: string;
  status: "connecting" | "live" | "offline";
  error: string | null;
}

/** Mirrors `feed::FeedSnapshot` in src-tauri/src/feed.rs. */
export interface FeedSnapshot {
  server: string;
  links?: ServerLink[];
  status: "connecting" | "live" | "offline";
  error: string | null;
  retry_at_ms: number | null;
  summary: Summary | null;
  /** Set while a drop is inside the quiet window, so the last screen stays up. */
  reconnecting?: boolean;
}

/** Mirrors `config::Config` in src-tauri/src/config.rs. */
export interface Config {
  servers: string[];
  friends_enabled?: boolean;
  friends?: {
    url?: string;
    anon_key?: string;
  };
}

export interface BotView {
  bot: string;
  provider: Provider;
  sprite: Sprite;
  /** The session the playground shows: newest live top-level session, else newest. */
  lead: Agent;
  /** The lead's sub-agents, oldest first so positions stay put as they update. */
  subs: Agent[];
  /** Every top-level session of this bot in the window, newest first. */
  sessions: Agent[];
}

export interface Limit {
  provider: Provider;
  percent: number | null;
  resetsAtMs: number | null;
}

export interface ProviderUsage {
  provider: Provider;
  usedPercent: number | null;
  leftPercent: number | null;
  resetsAtMs: number | null;
}

const PROVIDER_ORDER: Provider[] = ["codex", "grok", "claude", "gemini", "opencode"];

/** The feed spells Cursor cloud runs `cursor`; the LCD folds them into the grok chip family. */
export function providerOf(agent: { provider: Provider | "cursor" }): Provider {
  return agent.provider === "cursor" ? "grok" : agent.provider;
}

/** Older OpenCode summaries used a separate source for their estimated split. */
export function tokenSplit(agent: Agent) {
  const tokens = agent.tokens;
  const source: string | undefined = tokens?.source;
  if (source === "rollout") return tokens;
  if (source === "opencode_estimate" && agent.provider === "opencode") return tokens;
  return null;
}

/** A reported pull request number does not establish its current state. */
export function pullRequestNumber(agent: Agent): string | undefined {
  const url = agent.pr_url?.match(/\/pull\/(\d+)(?:[/?#]|$)/);
  if (url) return url[1];
  return agent.plain_activity?.match(/\bPR #(\d+)\b/i)?.[1];
}

const byStart = (a: Agent, b: Agent) => a.started_at.localeCompare(b.started_at) || a.id.localeCompare(b.id);

export function childrenOf(s: Summary, id: string): Agent[] {
  return s.agents
    .filter((a) => a.parent_id === id)
    .sort((a, b) => {
      const aw = a.state === "working" || a.state === "thinking" ? 0 : 1;
      const bw = b.state === "working" || b.state === "thinking" ? 0 : 1;
      if (aw !== bw) return aw - bw;
      return byStart(a, b);
    });
}

/**
 * On Main: working, thinking, an error, or needs-you.
 * Idle and finished runs sleep. An error or a needs-you bot never sleeps.
 */
export function isAwake(a: Agent): boolean {
  if (a.attention === "needs_you" || a.attention === "error") return true;
  if (a.state === "error" || a.state === "working" || a.state === "thinking") return true;
  return false;
}

export function bots(s: Summary): BotView[] {
  const ids = new Set(s.agents.map((a) => a.id));
  const tops = s.agents.filter((a) => !a.parent_id || !ids.has(a.parent_id));
  const groups = new Map<string, Agent[]>();
  for (const a of tops) {
    groups.set(a.bot, [...(groups.get(a.bot) ?? []), a]);
  }
  const out: BotView[] = [];
  for (const sessions of groups.values()) {
    const lead =
      sessions.find((a) => a.liveness === "live") ??
      sessions.find((a) => a.state === "working" || a.state === "thinking") ??
      sessions[0];
    const base = spriteFor(lead.bot);
    const sprite = lead.color ? { ...base, color: lead.color } : base;
    out.push({
      bot: lead.bot,
      provider: lead.provider,
      sprite,
      lead,
      subs: childrenOf(s, lead.id),
      sessions,
    });
  }
  return out.sort(
    (a, b) => PRIORITY[a.lead.state] - PRIORITY[b.lead.state] || b.lead.last_activity_ms - a.lead.last_activity_ms,
  );
}

function awakeRank(agent: Agent): number {
  if (agent.attention === "needs_you") return 0;
  if (agent.state === "error" || agent.attention === "error") return 1;
  return 2;
}

/** Every working bot, needs-you and errors first, then the longest-running. Everyone else sleeps. */
export function splitBots(s: Summary, now = Date.now()): { awake: BotView[]; asleep: BotView[] } {
  const all = bots(s);
  const awake = all.filter((bot) => isAwake(bot.lead));
  const asleep = all.filter((bot) => !isAwake(bot.lead));
  const ran = (bot: BotView) => onTask(bot.lead.started_at, now) ?? -1;
  awake.sort(
    (a, b) => awakeRank(a.lead) - awakeRank(b.lead) || ran(b) - ran(a) || a.bot.localeCompare(b.bot),
  );
  asleep.sort((a, b) => b.lead.last_activity_ms - a.lead.last_activity_ms || a.bot.localeCompare(b.bot));
  return { awake, asleep };
}

export function onTask(started: string | undefined, now: number): number | null {
  if (!started) return null;
  const at = Date.parse(started);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.floor((now - at) / 60000));
}

/** One row per provider that recorded a limit window. No row means the tool did not record one. */
export function limits(s: Summary): Limit[] {
  const rows = s.rate_limits ?? [];
  const recorded = rows.flatMap((rl) => {
    if (!rl.weekly) return [];
    return [{
      provider: rl.provider,
      percent: rl.weekly.used_percent,
      resetsAtMs: rl.weekly.resets_at ? rl.weekly.resets_at.epoch * 1000 : null,
    }];
  });
  if (recorded.length || rows.length) return recorded;
  if (s.weekly_limit_percent == null && !s.weekly_reset_at) return [];
  return [{
    provider: "codex",
    percent: s.weekly_limit_percent ?? null,
    resetsAtMs: s.weekly_reset_at ? s.weekly_reset_at.epoch * 1000 : null,
  }];
}

/** Providers that have run code, with real limits only when the feed recorded one. */
export function providerUsage(s: Summary): ProviderUsage[] {
  const ran = new Set<Provider>();
  for (const agent of s.agents) ran.add(providerOf(agent));
  const byProvider = new Map<Provider, Limit>();
  for (const row of limits(s)) byProvider.set(row.provider, row);
  return PROVIDER_ORDER.filter((provider) => ran.has(provider)).map((provider) => {
    const row = byProvider.get(provider);
    const used = typeof row?.percent === "number" ? Math.max(0, Math.min(100, Math.round(row.percent))) : null;
    return {
      provider,
      usedPercent: used,
      leftPercent: used == null ? null : Math.max(0, 100 - used),
      resetsAtMs: row?.resetsAtMs ?? null,
    };
  });
}

export function totals(s: Summary) {
  const subs = s.agents.filter((a) => a.parent_id).length;
  return {
    agents: s.agents.length - subs,
    subs,
    tokens: s.agents.reduce((n, a) => n + a.tokens.total, 0),
  };
}

export function displayName(a: Agent): string {
  return a.nickname ?? a.agent_path?.split("/").pop() ?? a.worktree ?? a.id.slice(0, 8);
}

// ---- formatting

export function k(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e5) return `${(n / 1e3).toFixed(0)}K`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export const commas = (n: number) => n.toLocaleString("en-US");

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

const CT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "Mon 09:00 CT": limit resets are shown in America/Chicago. */
export function ctWhen(ms: number): string {
  const p = Object.fromEntries(CT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.hour}:${p.minute} CT`;
}

export function clock(iso: string | number): string {
  return new Date(iso).toLocaleTimeString("en-GB", { hour12: false });
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
