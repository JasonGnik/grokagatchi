import { z } from "zod";
import { displayState, shortBranch, type FeedSnapshot } from "./model";
import type { Agent, GoalSource, Progress } from "./types.gen";

export function modelLabel(agent: Pick<Agent, "model" | "reasoning_effort">): string {
  const model = agent.model?.trim();
  if (!model) return "";
  const effort = agent.reasoning_effort?.trim();
  return effort ? `${model} · ${effort}` : model;
}

const sources = ["codex_goal", "claude_task", "helper_task", "pull_request"] as const satisfies readonly GoalSource[];
const counts = { done: z.int().nonnegative(), total: z.int().positive() };
const progressSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("steps"), ...counts, current: z.string().nullish() }),
  z.object({ kind: z.literal("helpers"), ...counts }),
  z.object({ kind: z.literal("finished"), summary: z.string().nullish() }),
  z.object({ kind: z.literal("stopped") }),
  z.object({ kind: z.literal("elapsed"), started_at_ms: z.int() }),
]).refine(p => !("total" in p) || p.done <= p.total);

const fields = z.object({
  goal: z.string().trim().nullish().catch(null),
  goal_source: z.enum(sources).nullish().catch(null),
  note: z.object({ text: z.string().trim().min(1), at_ms: z.int() }).nullish().catch(null),
  progress: progressSchema.nullish().catch(null),
  plain_activity: z.string().trim().nullish().catch(null),
  reason_plain: z.string().trim().optional().catch(undefined),
});

// Validate optional additions independently so a future variant cannot blank the device.
export function normalizeFeed(feed: FeedSnapshot): FeedSnapshot {
  if (!feed.summary) return feed;
  const agents = feed.summary.agents.map(run => {
    const parsed = fields.parse(run);
    return { ...run, ...parsed, plain_activity: parsed.plain_activity ?? undefined };
  });
  return { ...feed, summary: { ...feed.summary, agents } };
}

type Segment = "lit" | "current" | "empty" | "more";

// Each visible mark represents one item. Ellipses disclose omitted items, never a scaled estimate.
function segments(done: number, total: number, limit: number, current = false): Segment[] {
  const result: Segment[] = [];
  const start = Math.max(0, Math.min(done - Math.floor(limit / 2), total - limit));
  const end = Math.min(start + limit, total);
  if (start) result.push("more");
  for (let i = start; i < end; i++) {
    result.push(i < done ? "lit" : current && i === done ? "current" : "empty");
  }
  if (end < total) result.push("more");
  return result;
}

type Running =
  | { kind: "steps"; label: string; segments: Segment[]; halfway: boolean }
  | { kind: "helpers"; label: string; segments: Segment[] }
  | { kind: "elapsed"; label: string };

type Status =
  | { kind: "finished"; icon: "check"; text: string; age: string; progress: null }
  | { kind: "stopped"; icon: "stop"; text: string; age: string; progress: null }
  | { kind: "fresh" | "aging" | "stale" | "waiting"; icon: "dot" | "clock" | "warn" | "ask";
      text: string; age: string; progress: Running | null };

export type Glance = Status & {
  goal: string;
  refreshAt: number;
  task: string;
  short: string;
  warning: string;
  helperStatus: string;
  helperDetail: string;
  helperActivity: string;
  helperTask: string;
  face: Agent["state"] | "worried";
};

const minutes = (ms: number) => Math.max(0, Math.floor(ms / 60000));

export function shortAge(ms: number) {
  const m = minutes(ms);
  return m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.floor(m / 60) + "h" : Math.floor(m / 1440) + "d";
}

function duration(ms: number) {
  const m = minutes(ms);
  if (!m) return "under 1 min";
  if (m < 60) return m + " min";
  return Math.floor(m / 60) + " hr" + (m % 60 ? " " + m % 60 + " min" : "");
}

export function ago(ms: number) {
  const days = Math.floor(minutes(ms) / 1440);
  if (days) return days === 1 ? "1 day ago" : days + " days ago";
  return minutes(ms) ? duration(ms) + " ago" : "just now";
}

export function plain(text: string) {
  return text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|`/g, "").replace(/\s+/g, " ")
    .replace(/\b(Spawned|Spawning|Started|Starting) (a|\d+) helper(s?)\b/g, "$1 $2 subagent$3")
    .replace(/\bSpawning a subagent\b/gi, "Starting a subagent")
    .replace(/\bSpawned\b/g, "Started")
    .replace(/\b(?:a PR|a pull request)\b/gi, "a change for review")
    .replace(/\b(?:cargo|npm|pnpm) test\b.*$/i, "tests")
    .replace(/\b(?:exec_command|apply_patch|exec|rollout|cargo|npm|pnpm|pytest|tool_result|session_start|spawn_agent|shell_command)\b.*$/i, "a task")
    .replace(/(?:^|\s)(?:\S*[\\/]\S+|[\w.-]+\.(?:rs|tsx?|jsx?|mjs|py|md|json|css|html|toml|ya?ml|sql|sh|txt|go|java))(?=[,.:;!?\s]|$)/gi, " a file")
    .replace(/\b\d+(?:\.\d+)?%/g, "").trim();
}

function legacyProgress(run: Agent, start: number): Progress | null {
  if (run.state === "done") return { kind: "finished" };
  if (run.state === "stopped") return { kind: "stopped" };
  if (!Number.isFinite(start) || run.ended_at) return null;
  return { kind: "elapsed", started_at_ms: start };
}

function status(run: Agent & { reason_plain?: string }, now: number, at: number, waiting: boolean, agents: readonly Agent[]): Status {
  const end = Date.parse(run.ended_at ?? "");
  const ended = Number.isFinite(end) ? end : run.last_activity_ms;
  const start = Date.parse(run.started_at);
  const p = run.progress ?? legacyProgress(run, start);
  let progress: Running | null = null;
  switch (p?.kind) {
    case "finished": {
      const summary = plain(p.summary ?? "");
      return { kind: "finished", icon: "check", text: summary ? "Finished: " + summary : "Finished",
        age: "Done " + ago(now - ended), progress: null };
    }
    case "stopped":
      return { kind: "stopped", icon: "stop", text: "Stopped",
        age: Number.isFinite(start) && ended >= start ? "Ran " + duration(ended - start) : "", progress: null };
    case "elapsed":
      progress = { kind: "elapsed", label: "Running " + duration(now - p.started_at_ms) };
      break;
    case "steps":
      progress = { kind: p.kind, label: p.done + " of " + p.total, segments: segments(p.done, p.total, 18, !!p.current),
        halfway: p.done / p.total >= 0.4 && p.done / p.total <= 0.6 };
      break;
    case "helpers": {
      let { done, total } = p;
      // Older servers counted only the activity events still in the parent rollout tail.
      if (run.children?.length > total) {
        const ids = new Set(run.children);
        const children = agents.filter(child => ids.has(child.id));
        if (children.length > total) {
          total = children.length;
          done = children.filter(child => child.state === "done" || child.state === "stopped" || child.ended_at).length;
        }
      }
      progress = { kind: p.kind, label: done + " of " + total + " subagents done", segments: segments(done, total, 5) };
      break;
    }
    case undefined:
      if (Number.isFinite(start) && end >= start) {
        progress = { kind: "elapsed", label: "Ran " + duration(end - start) };
      }
      break;
    default: return p satisfies never;
  }
  const m = minutes(now - at);
  const kind = waiting ? "waiting" : m < 2 ? "fresh" : m < 10 ? "aging" : "stale";
  const icon = ({ waiting: "ask", fresh: "dot", aging: "clock", stale: "warn" } as const)[kind];
  const fallback = run.state === "error" ? run.reason_plain || run.plain_activity || "Error" : run.plain_activity;
  return { kind, icon, progress, text: waiting ? "WAITING FOR YOU" : plain(run.note?.text || fallback || "") || "Thinking",
    age: (run.note ? "Last update " : "Last activity ") + ago(now - at) };
}

// Quiet feeds need a tick at the sentence or running clock's next full minute.
function nextMinute(stamp: number, now: number) {
  return Number.isFinite(stamp) ? stamp + (minutes(now - stamp) + 1) * 60000 : Infinity;
}

export function glance(run: Agent, now: number, agents: readonly Agent[] = []): Glance {
  const project = shortBranch(run.display_label?.trim() || run.git_branch?.trim() || run.worktree?.trim() || run.bot).split(/[\\/]/).pop() || run.bot;
  const task = run.goal_source && sources.includes(run.goal_source) ? plain(run.goal ?? "") : "";
  const at = updated(run);
  const state = status(run, now, at, waitingForYou(run), agents);
  const start = run.progress?.kind === "elapsed" ? run.progress.started_at_ms : Date.parse(run.started_at);
  const refreshAt = Math.min(nextMinute(at, now), state.progress?.kind === "elapsed" && !run.ended_at ? nextMinute(start, now) : Infinity);
  const helperStatus = state.kind === "finished" ? "done" : state.kind === "stopped" ? "Stopped"
    : state.kind === "waiting" ? "Waiting" : shortAge(now - at);
  return {
    ...state, task, helperStatus, refreshAt,
    helperDetail: state.kind === "fresh" || state.kind === "aging" ? displayState(run) : helperStatus,
    short: shortAge(now - at),
    goal: task || "Working on " + (plain(project) || run.bot),
    helperTask: task || plain(run.agent_task ?? ""),
    helperActivity: plain(run.note?.text || run.plain_activity || ""),
    face: state.kind === "stale" ? "worried" : state.kind === "finished" || state.kind === "stopped" ? "done" : displayState(run),
    warning: state.kind === "stale" && minutes(now - at) >= 25 ? "No news. It may be stuck." : "",
  };
}

function updated(run: Agent) {
  if (terminal(run)) {
    const end = Date.parse(run.ended_at ?? "");
    return Number.isFinite(end) ? end : run.last_activity_ms;
  }
  return run.note?.at_ms ?? run.last_activity_ms;
}

export function terminal(run: Agent) {
  if (!run.progress) return run.state === "done" || run.state === "stopped";
  return run.progress.kind === "finished" || run.progress.kind === "stopped";
}

function waitingForYou(run: Agent) {
  return !terminal(run) && (run.attention === "needs_you" || /^waiting for (you|approval)$/i.test(run.plain_activity ?? ""));
}
