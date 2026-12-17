// Pure derivations from the typed feed. No DOM, no IPC.
import { spriteFor, type Sprite } from "./sprites";

import type { Agent, AgentState, Provider, RateLimits, Summary } from "./types.gen";

/** Mirrors `feed::ServerLink` in src-tauri/src/feed.rs. */
export interface ServerLink {
  url: string;
  label: string;
  status: "connecting" | "live" | "offline";
  error: string | null;
}

/** Mirrors `feed::FeedSnapshot` in src-tauri/src/feed.rs. */
export interface FeedSnapshot {
  demo?: boolean;
  server: string;
  links?: ServerLink[];
  status: "connecting" | "live" | "offline";
  error: string | null;
  retry_at_ms: number | null;
  summary: Summary | null;
  /** Set while reconnecting with a cached summary. */
  reconnecting?: boolean;
  reconnecting_since_ms?: number | null;
}

/** Delay only the sleeping presentation. Alerts use reconnecting immediately. */
export function restingAt(feed: FeedSnapshot): number {
  return feed.reconnecting && feed.reconnecting_since_ms != null
    ? feed.reconnecting_since_ms + 12_000
    : Infinity;
}

/** Mirrors `config::Config` in src-tauri/src/config.rs. */
export interface Config {
  servers: string[];
  mode?: "demo" | "servers" | "local";
}

export type ConnectionMode = "setup" | "demo" | "local" | "remote";

export function connection(config: Config): ConnectionMode {
  if (config.mode === "demo") return "demo";
  if (config.mode === "local") return "local";
  return config.servers.length ? "remote" : "setup";
}

export function shortBranch(label: string): string {
  return label.replace(/^(?:(?:codex-runs|codex|worktrees)\/)+/, "")
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "") || label;
}

export interface LiveSubagent {
  run: Agent;
  depth: number;
}

export interface Session {
  run: Agent;
  descendants: LiveSubagent[];
}

export interface LiveSession extends Session {
  active: LiveSubagent[];
}

export interface LiveTree {
  sessions: LiveSession[];
  subagents: number;
}

export interface BotView {
  bot: string;
  sprite: Sprite;
  live: LiveTree;
  history: Session[];
}

const PRIORITY: Record<AgentState, number> = { working: 0, thinking: 1, idle: 2, error: 3, stopped: 4, done: 5, unknown: 5 };

export function displayState(run: Agent): AgentState {
  if (run.state !== "unknown" && typeof PRIORITY[run.state] === "number") return run.state;
  return isLiveSession(run) ? "idle" : "done";
}

// Navigation keeps the first equal-ranked ID while the card shows the freshest activity.
export function preview(bot: BotView, freshest = false): Agent {
  const sessions = bot.live.sessions.length ? bot.live.sessions : bot.history;
  return sessions.reduce<Agent>((best, { run }) => {
    const rank = Number(best.attention === "needs_you") - Number(run.attention === "needs_you") ||
      PRIORITY[displayState(run)] - PRIORITY[displayState(best)] || awakeRank(run) - awakeRank(best);
    return rank < 0 || (rank === 0 && freshest && run.last_activity_ms > best.last_activity_ms) ? run : best;
  }, sessions[0].run);
}

interface Reading {
  state: "none" | "live" | "reset";
  observedAtMs: number | null;
  resetsAtMs: number | null;
}

export interface Limit extends Reading {
  provider: Provider;
  percent: number | null;
}

export interface ProviderUsage extends Reading {
  provider: Provider;
  usedPercent: number | null;
  leftPercent: number | null;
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

const byStart = (a: Agent, b: Agent) =>
  (a.started_at || "").localeCompare(b.started_at || "") || a.id.localeCompare(b.id);

export function isBusy(run: Agent) {
  return run.state === "working" || run.state === "thinking";
}

/** A process waiting for input can be live without doing work. */
export function isLiveSession(run: Agent) {
  return isBusy(run) || (run.liveness === "live" && !run.ended_at && run.state !== "done" && run.state !== "stopped");
}

export function alertKind(run: Agent) {
  if (run.attention === "needs_you") return "needs_you";
  if (run.state === "error" || run.attention === "error") return "error";
  if (run.state === "stopped") return "stopped";
  return run.state === "done" ? "finished" : null;
}

function awakeRank(agent: Agent): number {
  const kind = alertKind(agent);
  return kind === "needs_you" ? 0 : kind === "error" ? 1 : kind === "stopped" ? 2 : 3;
}

// Only traverse from real roots. A dangling edge or cycle cannot create a bot.
export function bots(summary: Summary): BotView[] {
  const children = new Map<string, Agent[]>();
  const groups = new Map<string, BotView>();
  const roots: Agent[] = [];
  for (const run of [...summary.agents].sort(byStart)) {
    if (!run.parent_id) roots.push(run);
    else {
      if (!children.has(run.parent_id)) children.set(run.parent_id, []);
      children.get(run.parent_id)!.push(run);
    }
  }
  for (const run of roots) {
    const { bot } = run;
    if (!groups.has(bot)) {
      const sprite = spriteFor(bot);
      groups.set(bot, { bot, sprite: run.color ? { ...sprite, color: run.color } : sprite,
        live: { sessions: [], subagents: 0 }, history: [] });
    }
    const group = groups.get(bot)!;
    const descendants: LiveSubagent[] = [];
    const stack = (children.get(run.id) ?? []).map(run => ({ run, depth: 1 })).reverse();
    while (stack.length) {
      const node = stack.pop()!;
      descendants.push(node);
      const nested = children.get(node.run.id) ?? [];
      for (let i = nested.length - 1; i >= 0; i--) stack.push({ run: nested[i], depth: node.depth + 1 });
    }
    if (isLiveSession(run)) {
      const active = descendants.filter(child => isBusy(child.run));
      group.live.sessions.push({ run, descendants, active });
      group.live.subagents += active.length;
    } else group.history.push({ run, descendants });
  }
  for (const group of groups.values()) {
    group.history.sort((a, b) => byStart(b.run, a.run));
  }
  return [...groups.values()];
}

export function splitBots(s: Summary, now = Date.now()) {
  const awake: BotView[] = [], asleep: BotView[] = [];
  let working = 0;
  for (const bot of bots(s)) {
    const lead = preview(bot);
    const busy = bot.live.sessions.some(({ run }) => isBusy(run));
    if (busy) working++;
    (busy || awakeRank(lead) < 2 ? awake : asleep).push(bot);
  }
  const ran = (bot: BotView) => onTask(preview(bot).started_at, now) ?? -1;
  awake.sort((a, b) => awakeRank(preview(a)) - awakeRank(preview(b)) || ran(b) - ran(a) || a.bot.localeCompare(b.bot));
  asleep.sort((a, b) => preview(b).last_activity_ms - preview(a).last_activity_ms || a.bot.localeCompare(b.bot));
  return { awake, asleep, working };
}

export function onTask(started: string | undefined, now: number): number | null {
  if (!started || !Number.isFinite(now)) return null;
  const at = Date.parse(started);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.floor((now - at) / 60000));
}

/** Pick the newest observation before expiring it, including on older feeds. */
export function limits(s: Summary, now = Date.now()): Limit[] {
  const latest = new Map<Provider, RateLimits>();
  for (const row of s.rate_limits ?? []) {
    const prior = latest.get(row.provider);
    if (!prior || Date.parse(row.observed_at) >= Date.parse(prior.observed_at)) latest.set(row.provider, row);
  }
  function reading(provider: Provider, percent: number | null, epoch?: number, observed?: string): Limit {
    const at = Date.parse(observed ?? "");
    const observedAtMs = Number.isFinite(at) ? at : null;
    const resetsAtMs = epoch == null ? null : epoch * 1000;
    if (percent != null && (resetsAtMs == null || resetsAtMs > now)) {
      return { provider, state: "live", percent, resetsAtMs, observedAtMs };
    }
    // The server retains the Codex observation after clearing its elapsed window.
    const reset = provider === "codex" && (observedAtMs != null || resetsAtMs != null);
    return { provider, state: reset ? "reset" : "none", percent: null, resetsAtMs: null, observedAtMs };
  }
  if (!latest.size && s.weekly_limit_percent != null) {
    return [reading("codex", s.weekly_limit_percent, s.weekly_reset_at?.epoch)];
  }
  return [...latest.values()].map(row =>
    reading(row.provider, row.weekly?.used_percent ?? null, row.weekly?.resets_at?.epoch, row.observed_at));
}

export function providerUsage(s: Summary, now = Date.now()): ProviderUsage[] {
  const ran = new Set(s.agents.map(providerOf));
  const byProvider = new Map(limits(s, now).map(row => [row.provider, row]));
  if (byProvider.has("codex")) ran.add("codex");
  return PROVIDER_ORDER.filter(provider => ran.has(provider)).map(provider => {
    const row = byProvider.get(provider);
    const used = row?.percent == null ? null : Math.max(0, Math.min(100, Math.round(row.percent)));
    return {
      provider,
      state: row?.state ?? "none",
      observedAtMs: row?.observedAtMs ?? null,
      usedPercent: used,
      leftPercent: used == null ? null : 100 - used,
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
  return a.nickname || a.agent_path?.split("/").pop() || a.worktree || a.id.slice(0, 8);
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
