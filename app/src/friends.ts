import { z } from "zod";
import { preview, splitBots, onTask, type FeedSnapshot } from "./model";
import { characterKey, POOL } from "./sprites";
import type { LocalSettings } from "./shell";

// The optional social build has a cross-bot activity page.
export const FRIENDS_LOG_PAGE = "log";
export const FRIENDS_ENABLED = import.meta.env.VITE_FRIENDS_ENABLED === "true";
export const Handle = z.string().max(39).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const PokeKind = z.enum(["wave", "highfive", "snack", "shipit", "heart", "zap"]);
export type PokeKind = z.infer<typeof PokeKind>;
export type FriendStatus = "working" | "asleep" | "offline";
const Shell = z.enum(["lemon-pop", "smoke", "bubble"]);
const count = (max = 99999) => z.int().min(0).max(max);
const Pet = z.strictObject({
  face: z.enum(POOL),
  line: z.enum(["tests", "docs", "code", "waiting", "asleep"]),
  minutes: count(),
});
const pets = z.array(Pet).max(9);
export const Metrics = z.strictObject({
  prs_today: count(9999), prs_week: count(), commits_today: count(), commits_week: count(),
}).refine(m => m.prs_today <= m.prs_week && m.commits_today <= m.commits_week);
export type Metrics = z.infer<typeof Metrics>;
const Scorecard = Metrics.safeExtend({
  bots: count(999), hours: count(), clean: count(), streak: count(),
});
export type Scorecard = z.infer<typeof Scorecard>;
const Person = z.strictObject({
  handle: Handle, shell: Shell, pets, score: Scorecard, seen: z.iso.datetime({ offset: true }).nullable(),
});
export type Friend = z.infer<typeof Person>;
export const Snapshot = z.strictObject({
  sharing: z.boolean(), people: z.array(Person), requests: z.array(Handle),
  poke: z.strictObject({ handle: Handle, kind: PokeKind }).nullable(),
});
export type Snapshot = z.infer<typeof Snapshot>;

export type Period = "today" | "week";
type List = { page: "list"; index: number };
type Ranks = { page: "ranks"; offset: number; parent: List };
type Visit = { page: "visit"; handle: string; offset: number; parent: List | Ranks };
export type ScreenMode = List | Ranks | Visit
  | { page: "add"; handle: string; parent: List }
  | { page: "picker" | "sent"; handle: string; kind: PokeKind; parent: Visit };

export function status(friend: Friend, now = Date.now()): FriendStatus {
  if (!friend.seen || now - Date.parse(friend.seen) > 120000) return "offline";
  return friend.score.bots ? "working" : "asleep";
}

// This is the entire upload contract. Validate again immediately before serialization.
export const Publication = Metrics.safeExtend({
  skin: Shell, bots: count(999), agent_hours: count(), runs: count(), pets,
});
export type Publication = z.infer<typeof Publication>;

export function publication(feed: FeedSnapshot, settings: LocalSettings, metrics: Metrics, now: number): Publication {
  if (!feed.summary || feed.status !== "live") throw new Error("Feed offline");
  const { awake, asleep } = splitBots(feed.summary, now);
  const agents = feed.summary.agents;
  const elapsed = agents.reduce((sum, a) => {
    const end = a.ended_at ? Date.parse(a.ended_at) : now;
    return sum + Math.min(1440, onTask(a.started_at, end) ?? 0);
  }, 0);
  return Publication.parse({
    skin: settings.shell,
    bots: Math.min(999, awake.length),
    ...Metrics.parse(metrics),
    agent_hours: Math.min(99999, Math.floor(elapsed / 60)),
    runs: Math.min(99999, agents.filter(a => a.state === "done" && a.attention !== "error").length),
    pets: [...awake, ...asleep].slice(0, 9).map((group, i) => {
      const { bot } = group;
      const lead = preview(group);
      return {
        face: characterKey(bot, settings.characters),
        line: i >= awake.length ? "asleep"
          : lead.attention === "needs_you" || lead.state === "error" ? "waiting"
          : /\btest(s|ing)?\b/i.test(lead.plain_activity ?? "") ? "tests"
          : /\bdocs?\b/i.test(lead.plain_activity ?? "") ? "docs" : "code",
        minutes: Math.min(99999, onTask(i >= awake.length ? lead.last_activity_at : lead.started_at, now) ?? 0),
      };
    }),
  });
}

// Find midnight separately for each date so the DST transition week works.
export function centralWindows(now: number) {
  const central = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" });
  const date = new Date(central.format(now) + "T00:00:00Z");
  function midnight(d: Date) {
    const five = new Date(+d + 5 * 3600000);
    return (central.format(five) === d.toISOString().slice(0, 10) ? five : new Date(+five + 3600000)).toISOString().replace(".000", "");
  }
  const today = midnight(date);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return { today, week: midnight(date) };
}

export function leaderboard(people: Friend[], period: "today" | "week") {
  const sorted = [...people].sort((a, b) => b.score[`prs_${period}`] - a.score[`prs_${period}`] || a.handle.localeCompare(b.handle));
  let rank = 0;
  return sorted.map((person, i) => {
    const value = person.score[`prs_${period}`];
    if (!i || sorted[i - 1].score[`prs_${period}`] !== value) rank = i + 1;
    return { person, rank, value };
  });
}
