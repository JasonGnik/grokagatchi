import { alertKind, bots, isBusy, isLiveSession, type FeedSnapshot } from "./model";

export const ALERT = {
  needs_you: { label: "Needs you", phrase: "needs you", color: "#ff2e88", face: "idle", priority: 0 },
  error: { label: "Error", phrase: "hit an error", color: "#ff3b3b", face: "worried", priority: 1 },
  stopped: { label: "Stopped", phrase: "stopped", color: "#ff993b", face: "worried", priority: 2 },
  finished: { label: "Finished", phrase: "finished", color: "#b6ff3b", face: "happy", priority: 3 },
  waiting: { label: "Waiting", phrase: "is waiting for you", color: "#ffcf52", face: "idle", priority: 4 },
} as const;

type Kind = keyof typeof ALERT;

export interface AlertEvent {
  id: string;
  bot: string;
  kind: Kind;
  label: string;
  sentence: string;
  key: string;
  at: number;
}

const GAP = 120_000;
const RECENT = 300_000;

export class AlertTracker {
  private last?: number;
  private sources = "";
  private seen = new Map<string, { kind: Kind | null; busy: boolean; at: number }>();

  update(feed: FeedSnapshot, enabled = true): AlertEvent[] {
    const { summary } = feed;
    if (!enabled || feed.demo || feed.status !== "live" || feed.reconnecting || !summary) {
      this.last = undefined;
      this.seen.clear();
      return [];
    }
    const at = summary.updated_at_ms;
    const sources = feed.links?.filter(link => link.status === "live").map(link => link.url).sort().join("\n") ?? feed.server;
    const baseline = this.last === undefined || at - this.last > GAP || at < this.last || sources !== this.sources;
    this.sources = sources;
    this.last = at;
    if (baseline) this.seen.clear();
    const events: AlertEvent[] = [];
    for (const group of bots(summary)) {
      for (const { run, descendants } of [...group.live.sessions, ...group.history]) {
        const { id, bot } = run;
        const prior = this.seen.get(id);
        let kind: Kind | null = alertKind(run);
        if (descendants.some(child => child.run.attention === "needs_you")) kind = "needs_you";
        if (!kind && run.state === "idle" && isLiveSession(run) && (prior?.busy || prior?.kind === "waiting")) {
          kind = "waiting";
        }
        this.seen.set(id, { kind, busy: isBusy(run), at });
        if (baseline || !kind || prior?.kind === kind) continue;
        if (!prior) {
          const end = Date.parse(run.ended_at ?? "");
          const activity = Number.isFinite(end) ? end : run.last_activity_ms;
          if (!Number.isFinite(activity) || Math.abs(at - activity) > RECENT) continue;
        }
        const { label, phrase } = ALERT[kind];
        events.push({ id, bot, kind, label, sentence: `${bot} ${phrase}`, key: `${id}:${kind}:${at}`, at });
      }
    }
    for (const [id, entry] of this.seen) {
      if (at - entry.at > RECENT) this.seen.delete(id);
    }
    return events;
  }
}

export class AlertQueue<T extends AlertEvent = AlertEvent> {
  private events: T[] = [];

  constructor(private readonly cap = 32) {}

  push(event: T) {
    if (this.events.some(item => item.key === event.key)) return;
    this.events.unshift(event);
    this.events.sort((a, b) => ALERT[a.kind].priority - ALERT[b.kind].priority || b.at - a.at);
    if (this.events.length > this.cap) this.events.pop();
  }

  current() {
    return this.events.at(0);
  }

  get count() {
    return this.events.length;
  }

  dismiss(key: string) {
    this.events = this.events.filter(event => event.key !== key);
  }

  dismissAll() {
    this.events = [];
  }
}
