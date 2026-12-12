// The LCD. It renders a snapshot. It does not read provider events.
// A missing field is left out. Nothing on this screen is invented to fill a gap.
import type { Device } from "./machine";
import { PAGE_ORDER, selectionHint, type ActionContext } from "./machine";
import { gridFor, pageCount, sheetOf } from "./layout";
import {
  bots,
  childrenOf,
  ctWhen,
  displayName,
  esc,
  onTask,
  providerOf,
  providerUsage,
  pullRequestNumber,
  tokenSplit,
  splitBots,
  type BotView,
  type FeedSnapshot,
  type ProviderUsage,
} from "./model";
import { formatCount } from "./count.mjs";
import { cycleShell, miniEgg, shellLabel, type LocalSettings } from "./shell";
import type { Social } from "./social";
import { socialView } from "./social-view";
import { FRIENDS_ENABLED } from "./friends";
import { character, visualOf } from "./states";
import { POOL, characterKey, characterLabel, cycleKey, defaultCharacter, spriteByKey, spriteFor, type Sprite } from "./sprites";
import type { Agent, Provider, Summary } from "./types.gen";
import codexIcon from "./assets/provider-icons/codex.svg?raw";
import grokIcon from "./assets/provider-icons/grok.svg?raw";
import claudeIcon from "./assets/provider-icons/claude.svg?raw";
import geminiIcon from "./assets/provider-icons/gemini.svg?raw";
import opencodeIcon from "./assets/provider-icons/opencode.svg?raw";

export type Sections = Record<string, string>;

const ALERT = {
  finished: { kind: "fin", label: "Finished", color: "#b6ff3b" },
  error: { kind: "err", label: "Error", color: "#ff3b3b" },
  needs_you: { kind: "ask", label: "Needs you", color: "#ff2e88" },
} as const;

const INK = "#05040a";

const SHORT: [RegExp, string][] = [
  [/needs you|approv/i, "Needs you"],
  [/login|fail/i, "Login failed"],
  [/test/i, "Testing"],
  [/edit/i, "Editing"],
  [/read/i, "Reading"],
  [/plan|sort/i, "Planning"],
  [/search/i, "Searching"],
  [/writ|draft/i, "Writing"],
  [/deploy/i, "Deploying"],
  [/draw/i, "Drawing"],
];

export interface ScreenInput {
  device: Device;
  appearance: LocalSettings;
  launchAtLogin: boolean;
  servers: string[];
  social?: Social;
  settingsError: string;
  acked: ReadonlySet<string>;
  now: number;
  /** Screen-only reflow: full checklist, every helper, four history lines. */
  wide: boolean;
  /** The scale of the window on screen. 1 is Small. */
  scale: number;
}

export function alertKey(agent: Agent): string | null {
  if (!agent.attention || agent.attention === "none") return null;
  return `${agent.id}:${agent.attention}`;
}

function phrase(agent: Agent): string {
  return (agent.plain_activity ?? "").trim();
}

/** The long error sentence, when the feed has one. A bare state word is not a reason. */
function reasonPlain(agent: Agent): string {
  const extra = agent as Agent & { reason_plain?: string };
  const reason = (extra.reason_plain ?? "").trim();
  if (reason && !/^(error|working|thinking|idle|done|finished)$/i.test(reason)) return reason;
  const line = phrase(agent);
  if (line && !/^(error|working|thinking|idle|done|finished)$/i.test(line)) return line;
  return "";
}

function errorText(agent: Agent, long: boolean): string {
  const line = reasonPlain(agent);
  if (!line) return "Error";
  if (long) return line;
  const hit = SHORT.find(([pattern]) => pattern.test(line));
  if (hit) return hit[1];
  return line.length > 12 ? `${line.slice(0, 12).trimEnd()}…` : line;
}

function face(bot: BotView, characters: Record<string, string>): Sprite {
  return spriteByKey(characterKey(bot.bot, characters)) ?? bot.sprite;
}

function spriteForAgent(agent: Agent, characters: Record<string, string>): Sprite {
  return spriteByKey(characterKey(agent.bot, characters)) ?? spriteFor(agent.bot);
}

export function settingsIds(snap: FeedSnapshot | undefined): string[] {
  const names = snap?.summary
    ? [...new Set(snap.summary.agents.filter((agent) => !agent.parent_id).map((agent) => agent.bot))].sort()
    : [];
  return ["__shell__", ...names, ...(FRIENDS_ENABLED ? ["__sharing__"] : []), "__advanced__"];
}

export function idsFor(snap: FeedSnapshot | undefined, device: Device, _appearance: LocalSettings): string[] {
  if (device.page === "settings") return settingsIds(snap);
  if (device.page === "log") return snap?.summary?.agents.map(a => a.id) ?? [];
  if (!snap?.summary || device.page === "friends") return [];
  const { awake, asleep } = splitBots(snap.summary);
  if (device.drill || device.page === "main") return awake.map((bot) => bot.lead.id);
  return asleep.map((bot) => bot.lead.id);
}

function agentName(snap: FeedSnapshot | undefined, id: string): string {
  const agent = snap?.summary?.agents.find((item) => item.id === id);
  return agent?.bot ?? "";
}

const SETTINGS_CHARS_PER_PAGE = 4;

function settingsVerb(id: string, appearance: LocalSettings): string {
  if (id === "__advanced__") return "Open Advanced";
  if (!id || id === "__shell__") return `Next shell: ${shellLabel(cycleShell(appearance.shell, 1))}`;
  return "Next character";
}

/** The same context `reduce` reads. The footer is this list. */
export function controlContext(snap: FeedSnapshot | undefined, input: ScreenInput): ActionContext {
  const ids = idsFor(snap, input.device, input.appearance);
  const awake = snap?.summary ? splitBots(snap.summary, input.now).awake.map((bot) => bot.lead.id) : [];
  const settings = settingsIds(snap);
  const selected = input.device.page === "settings" ? settings[input.device.index] ?? "__shell__" : "";
  const lead = snap?.summary?.agents.find((agent) => agent.id === input.device.drill);
  const group = lead && snap?.summary ? botAgents(snap.summary, lead.bot) : null;
  const rows = group ? [...group.agents, ...group.helpers].map((agent) => agent.id) : [];
  return {
    ids,
    awake,
    nameOf: (id) => agentName(snap, id),
    settingsVerb: settingsVerb(selected, input.appearance),
    paged: awake.length >= 10,
    rows,
    rowName: (id) => rowLabel(snap, id),
    botName: lead?.bot ?? "",
    logPages: logPageCount(snap, input),
  };
}

const AG_ROWS_DEVICE = 3;
const AG_ROWS_WIDE = 4;
const HELPER_ROWS = 3;

function botAgents(summary: Summary, bot: string) {
  const agents = bots(summary).find((item) => item.bot === bot)?.sessions ?? [];
  agents.sort((a, b) => b.last_activity_ms - a.last_activity_ms || a.id.localeCompare(b.id));
  const helpers = agents.flatMap((agent) => childrenOf(summary, agent.id));
  return { agents, helpers };
}

/** The slice of `count` rows a window follows: it keeps `selected` visible. */
function rowWindow(count: number, selected: number, size: number): { start: number; end: number } {
  if (count <= size) return { start: 0, end: count };
  const at = Math.min(Math.max(selected, 0), count - 1);
  const start = Math.floor(at / size) * size;
  return { start, end: Math.min(count, start + size) };
}

function rowLabel(snap: FeedSnapshot | undefined, id: string): string {
  const agent = snap?.summary?.agents.find((item) => item.id === id);
  if (!agent) return "";
  return agent.nickname || agent.parent_id ? displayName(agent) : agent.bot;
}

const LOG_DEVICE = 10;
const LOG_SCREEN = 15;

function logPageCount(snap: FeedSnapshot | undefined, input: ScreenInput): number {
  if (!input.device.log) return 1;
  const agent = snap?.summary?.agents.find((item) => item.id === input.device.log);
  if (!agent) return 1;
  return logLayout(agent, input.wide).pages;
}

function alertHtml(agent: Agent, _acked: ReadonlySet<string>): string {
  const kind: keyof typeof ALERT | "" =
    agent.attention === "needs_you"
      ? "needs_you"
      : agent.state === "error" || agent.attention === "error"
        ? "error"
        : agent.attention === "finished"
          ? "finished"
          : "";
  const spec = kind ? ALERT[kind] : undefined;
  if (!spec) return "";
  const icon =
    spec.kind === "err"
      ? `<svg viewBox="0 0 2 7" width="3" height="10"><rect width="2" height="4" fill="${INK}"/><rect y="5" width="2" height="2" fill="${INK}"/></svg>`
      : spec.kind === "ask"
        ? `<svg viewBox="0 0 5 7" width="8" height="11">${[[1, 0], [2, 0], [3, 0], [0, 1], [4, 1], [4, 2], [3, 3], [2, 4], [2, 6]].map(([x, y]) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${INK}"/>`).join("")}</svg>`
        : `<svg viewBox="0 0 7 6" width="11" height="9">${[[0, 3], [1, 3], [1, 4], [2, 4], [2, 5], [3, 4], [3, 3], [4, 3], [4, 2], [5, 2], [5, 1], [6, 1], [6, 0]].map(([x, y]) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${INK}"/>`).join("")}</svg>`;
  return `<span class="alert ${spec.kind}" role="img" aria-label="${spec.label}" style="--ac:${spec.color}">${icon}</span>`;
}

function tone(agent: Agent): string {
  if (agent.attention === "needs_you") return "ask";
  if (agent.state === "error" || agent.attention === "error") return "err";
  return "";
}

function shortLabel(agent: Agent): string {
  if (agent.attention === "needs_you") return "Needs you";
  if (agent.state === "error" || agent.attention === "error") return errorText(agent, false);
  const line = phrase(agent);
  const hit = SHORT.find(([pattern]) => pattern.test(line));
  if (hit) return hit[1];
  const word: Record<string, string> = { working: "Working", thinking: "Thinking", idle: "Idle", done: "Done", error: "Error" };
  return word[agent.state] ?? "";
}

function goalTitle(agent: Agent): string {
  const goal = (agent.goal || "").trim();
  return goal || agent.bot.toUpperCase();
}

function chip(agent: Agent): { text: string; cls: string } {
  if (agent.attention === "needs_you") return { text: "Needs you", cls: "ask" };
  if (agent.state === "error" || agent.attention === "error") return { text: "Error", cls: "err" };
  const word: Record<string, string> = { working: "Working", thinking: "Thinking", idle: "Idle", done: "Done" };
  return { text: word[agent.state] ?? agent.state, cls: "" };
}

/** "10m" / "2h 5m" style quiet clock for the stuck subtitle. */
export function quietClock(now: number, last: number): string {
  const mins = Math.max(0, Math.floor((now - last) / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

type AgentStatus = "Working" | "Idle" | "Error" | "Needs you";
type Timeline = { status: AgentStatus; last: Date; minutes: number | null };

function timeline(agent: Agent, now: number): Timeline {
  const status = agent.state === "error" || agent.attention === "error" ? "Error"
    : agent.attention === "needs_you" ? "Needs you"
    : agent.state === "working" || agent.state === "thinking" ? "Working" : "Idle";
  const last = new Date(agent.last_activity_ms);
  const ended = Date.parse(agent.ended_at ?? "");
  const end = status === "Working" ? now : Number.isFinite(ended) ? ended : +last;
  return { status, last, minutes: onTask(agent.started_at, end) };
}

function taskMins(agent: Agent, now: number) {
  return timeline(agent, now).minutes;
}

function localStamp(last: Date, now: number) {
  const today = new Date(now);
  const yesterday = new Date(now);
  yesterday.setDate(today.getDate() - 1);
  const day = last.toDateString() === today.toDateString() ? "Today"
    : last.toDateString() === yesterday.toDateString() ? "Yesterday"
    : last.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  return day + " " + last.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s+/g, " ");
}

function runtime(minutes: number | null) {
  return minutes == null ? "unknown" : minutes < 1 ? "<1m" : clock(minutes, false);
}

function sessionRole(agent: Agent) {
  const action = SHORT.find(([pattern]) => pattern.test(phrase(agent)))?.[1];
  return agent.nickname || agent.goal || agent.agent_path?.split("/").pop() ||
    action || PROVIDER_META[agent.provider]?.label || "Session";
}

function rowTime(agent: Agent, now: number) {
  const { status, last, minutes } = timeline(agent, now);
  return esc(`${localStamp(last, now)} · ${status === "Working" ? "running" : "ran"} ${runtime(minutes)}`);
}

function doneAgoLine(agent: Agent): string | null {
  const line = (agent.plain_activity ?? "").trim();
  if (/^done\s+.+\s+ago$/i.test(line)) return line;
  return null;
}

function taskClock(agent: Agent, now: number, words: boolean): string {
  const done = doneAgoLine(agent);
  if (done) return done;
  const mins = taskMins(agent, now);
  return clock(mins, words);
}

function subAgentSummary(bot: BotView, now: number): string {
  const subs = bot.subs;
  if (!subs.length) return "";
  const working = subs.filter((agent) => agent.state === "working" || agent.state === "thinking");
  const dayMs = 24 * 3600_000;
  const doneToday = subs.filter(
    (agent) =>
      agent.state !== "working" &&
      agent.state !== "thinking" &&
      now - agent.last_activity_ms < dayMs,
  );
  if (working.length) {
    const base = `${working.length} sub-agent${working.length === 1 ? "" : "s"} working`;
    return doneToday.length ? `${base} · ${doneToday.length} done today` : base;
  }
  if (doneToday.length) return `${doneToday.length} done today`;
  return "";
}

function clock(mins: number | null, words: boolean): string {
  if (mins == null) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return words ? `${mins} min` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function idleAgo(mins: number | null): string {
  if (mins == null) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 2880) return `${Math.floor(mins / 60)}h ago`;
  return `${Math.floor(mins / 1440)}d ago`;
}

const PROVIDER_META: Record<Provider, { label: string; icon: string }> = {
  codex: { label: "Codex", icon: codexIcon },
  grok: { label: "Grok Build", icon: grokIcon },
  claude: { label: "Claude", icon: claudeIcon },
  gemini: { label: "Gemini", icon: geminiIcon },
  opencode: { label: "OpenCode", icon: opencodeIcon },
  unknown: { label: "Unknown", icon: codexIcon },
};

function toolIcon(agent: Agent): string {
  return PROVIDER_META[providerOf(agent)]?.icon ?? codexIcon;
}

function providerTip(row: ProviderUsage): string {
  const label = PROVIDER_META[row.provider].label;
  if (row.provider === "grok" && row.leftPercent == null) return "Cursor cloud - No usage data";
  if (row.leftPercent == null) return `${label} - No limit reported`;
  const reset = row.resetsAtMs ? `\nresets ${ctWhen(row.resetsAtMs).replace(" CT", "")}` : "";
  return `${label} - ${row.leftPercent}% left this week${reset}`;
}

function providerChip(row: ProviderUsage, tipShift: number): string {
  const meta = PROVIDER_META[row.provider];
  const left = row.leftPercent;
  const known = typeof left === "number";
  const bare = !known;
  const low = known && left < 10;
  const circumference = 62.832;
  const arc = known && left > 0 ? Math.max(1.5, (circumference * left) / 100) : 0;
  const tip = providerTip(row);
  const ringStyle = known ? `--ring:${low ? "#ff3b3b" : "#b6ff3b"};--track:${low ? "#7c2431" : "#2c3240"};--arc:${arc.toFixed(2)};--circ:${circumference};` : "";
  const style = `${ringStyle}--tip-right:-${tipShift}px`;
  const ring = bare ? "" : `<svg class="u-ring" viewBox="0 0 22 22" aria-hidden="true"><circle class="u-track" cx="11" cy="11" r="10"/><circle class="u-arc" cx="11" cy="11" r="10"/></svg>`;
  return `<button type="button" class="u-chip${low ? " low" : ""}${known ? "" : " no-limit"}${bare ? " bare" : ""}" style="${style}" aria-label="${esc(tip)}" data-tauri-drag-region="false">${ring}<span class="u-icon">${meta.icon}</span><span class="u-tip">${esc(tip)}</span></button>`;
}

function usageRings(snap: FeedSnapshot): string {
  if (!snap.summary) return "";
  const rows = providerUsage(snap.summary);
  const cursor = snap.summary.agents.some((agent) => providerOf(agent) === "grok" && agent.source === "cloud");
  const shown = rows
    .filter((row) => row.provider === "grok" ? cursor : row.provider !== "opencode" && row.leftPercent != null)
    .map((row) => row.provider === "grok" ? { ...row, leftPercent: null } : row);
  if (!shown.length) return "";
  return `<span class="u-cluster">${shown.map((row, index) => providerChip(row, (shown.length - index - 1) * 26)).join("")}</span>`;
}

function dots(page: (typeof PAGE_ORDER)[number] | "bot"): string {
  const shown = page === "bot" ? "main" : page;
  const marks = PAGE_ORDER.map(
    (name) =>
      `<button type="button" class="dot${name === shown ? " on" : ""}" data-dot="${name}" aria-label="${name}" data-tauri-drag-region="false"></button>`,
  ).join("");
  return `<span class="v-dots" aria-label="Page ${PAGE_ORDER.indexOf(shown) + 1} of ${PAGE_ORDER.length}">${marks}</span>`;
}

function footer(hint: string, page: (typeof PAGE_ORDER)[number] | "bot"): string {
  return `<div class="v-ft"><div class="v-fl"><p class="hint"${page === "bot" ? ' data-act="open"' : ""}>${hint ? esc(hint) : ""}</p>${dots(page)}</div></div>`;
}

const backButton = '<button class="bp-back" data-act="back">◀ Back</button>';

function header(title: string, snap: FeedSnapshot, mid = ""): string {
  const tag = snap.reconnecting ? `<span class="re" data-k="re">reconnecting…</span>` : "";
  return `<div class="v-hd"><span class="v-t">${esc(title)}</span>${mid}${tag || usageRings(snap)}</div>`;
}

function pips(steps: { status: string }[]): string {
  return `<span class="pips">${steps
    .map((step) => `<i class="${step.status === "done" ? "d" : step.status === "current" ? "c" : ""}"></i>`)
    .join("")}</span>`;
}

function tileClass(agent: Agent, selected: boolean, span = false): string {
  return `vtl${tone(agent) ? ` ${tone(agent)}` : ""}${selected ? " sel" : ""}${span ? " span" : ""}`;
}

function tileNine(bot: BotView, input: ScreenInput, selected: boolean): string {
  const lead = bot.lead;
  const time = taskClock(lead, input.now, false);
  const sprite = face(bot, input.appearance.characters);
  return (
    `<button type="button" class="${tileClass(lead, selected)}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
    `<div class="t-top"><span class="t-pet">${character(sprite, 20, visualOf(lead, input.now), "", false)}${alertHtml(lead, input.acked)}</span>` +
    `${time ? `<span class="t-time">${time}</span>` : ""}</div>` +
    `<div class="t-nm one">${esc(bot.bot)}</div><div class="t-ln one${tone(lead) ? ` ${tone(lead)}` : ""}">${esc(shortLabel(lead))}</div></button>`
  );
}

function tileFour(bot: BotView, input: ScreenInput, selected: boolean, span = false): string {
  const lead = bot.lead;
  const time = taskClock(lead, input.now, true);
  const sprite = face(bot, input.appearance.characters);
  const steps = lead.steps ?? [];
  const current = steps.findIndex((step) => step.status === "current");
  const at = current >= 0 ? current + 1 : steps.filter((step) => step.status === "done").length;
  const pip = steps.length ? `<span class="pipl">${pips(steps)}${at}/${steps.length}</span>` : "";
  const line = tone(lead) === "err" ? errorText(lead, true) : phrase(lead);
  return (
    `<button type="button" class="${tileClass(lead, selected, span)}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
    `<div class="t-top"><span class="t-pet">${character(sprite, 32, visualOf(lead, input.now), "", false)}${alertHtml(lead, input.acked)}</span>` +
    `<span class="t-r">${time ? `<span class="t-time">${esc(time)}</span>` : ""}${pip}</span></div>` +
    `<div class="t-nm one">${esc(bot.bot)}</div>` +
    `${line ? `<div class="t-ln t-cl${tone(lead) ? ` ${tone(lead)}` : ""}"><span class="one">${esc(line)}</span></div>` : ""}</button>`
  );
}

function tileOne(bot: BotView, input: ScreenInput, snap: FeedSnapshot): string {
  const lead = bot.lead;
  const sprite = face(bot, input.appearance.characters);
  const line = phrase(lead);
  const steps = lead.steps ?? [];
  const current = steps.findIndex((step) => step.status === "current");
  const at = current >= 0 ? current : steps.findIndex((step) => step.status !== "done");
  const step = at >= 0 ? steps[at] : undefined;
  const subs = bot.subs.filter((agent) => input.now - agent.last_activity_ms < 24 * 3600_000);
  const faces = subs.slice(0, 3).map((agent) => character(sprite, 16, visualOf(agent, input.now), "", false)).join("");
  const summary = subAgentSummary({ ...bot, subs }, input.now);
  const row = snap.summary ? providerUsage(snap.summary).find((item) => item.provider === lead.provider && item.resetsAtMs) : undefined;
  const reset = row?.resetsAtMs ? `Weekly limit resets ${ctWhen(row.resetsAtMs)}` : "";
  return (
    `<button type="button" class="${tileClass(lead, true)}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
    `<div class="big"><span class="t-pet">${character(sprite, 64, visualOf(lead, input.now), "", false)}${alertHtml(lead, input.acked)}</span>` +
    `<div class="big-copy"><div class="big-nm one">${esc(bot.bot)}</div>` +
    `${line ? `<div class="big-ln">${esc(line)}</div>` : ""}` +
    `${taskClock(lead, input.now, true) ? `<div class="row2">${esc(taskClock(lead, input.now, true))}</div>` : ""}</div></div>` +
    `${step ? `<div class="pipl step-line">${pips(steps)}<span class="one">Step ${at + 1} of ${steps.length}: ${esc(step.label)}</span></div>` : ""}` +
    `${summary ? `<div class="hl">${faces}<span class="helper-sum">${esc(summary)}</span></div>` : ""}` +
    `${reset ? `<div class="wk one">${esc(reset)}</div>` : ""}</button>`
  );
}

function pager(index: number, count: number): string {
  const pages = pageCount(count);
  const sheet = sheetOf(index, count) + 1;
  return (
    `<span class="v-pg"><button type="button" class="pg" data-sheet="-1" data-tauri-drag-region="false" aria-label="Previous page">◄</button>` +
    `<span>${sheet}/${pages}</span>` +
    `<button type="button" class="pg" data-sheet="1" data-tauri-drag-region="false" aria-label="Next page">▸</button></span>`
  );
}

function mainView(snap: FeedSnapshot, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const { awake, asleep } = splitBots(snap.summary!, input.now);
  const grid = gridFor(awake.length);
  if (!awake.length) {
    const last = asleep[0];
    const ago = last ? onTask(last.lead.last_activity_at, input.now) : null;
    const pets = asleep
      .slice(0, 5)
      .map((bot) => character(face(bot, input.appearance.characters), 24, "done", "", false))
      .join("");
    return {
      mode: "v empty",
      sections: {
        head: header("WORKING 0", snap),
        scene:
          `<div class="vemp">${pets ? `<div class="slp">${pets}<i class="zz z1">z</i><i class="zz z2">z</i></div>` : ""}` +
          `<div class="t1">No bots working right now</div>` +
          `<div class="t2">${asleep.length} sleeping</div>` +
          `${last ? `<div class="t2">Last: ${esc(last.bot)}${ago != null ? `, ${idleAgo(ago)}` : ""}</div>` : ""}</div>`,
        foot: footer(hint, "main"),
      },
    };
  }
  const sheet = awake.length >= 10 ? sheetOf(input.device.index, awake.length) : 0;
  const size = grid.pageSize;
  const shown = awake.length >= 10 ? awake.slice(sheet * size, sheet * size + size) : awake;
  const sections: Sections = {
    head: header(`WORKING ${awake.length}`, snap, awake.length >= 10 ? pager(input.device.index, awake.length) : ""),
  };
  shown.forEach((bot, i) => {
    const global = sheet * size + i;
    const on = input.device.index === global;
    const span = grid.bucket === "stack" && i === 2;
    const html =
      grid.bucket === "one"
        ? tileOne(bot, input, snap)
        : grid.bucket === "nine"
          ? tileNine(bot, input, on)
          : tileFour(bot, input, on, span);
    sections[`tile-${bot.lead.id}`] = html;
  });
  sections.foot = footer(hint, "main");
  return { mode: `v ${grid.bucket}`, sections };
}

function tokenLine(agent: Agent): string {
  const tokens = tokenSplit(agent);
  if (!tokens) return "";
  const fresh = tokens.new_tokens;
  if (fresh <= 0 && tokens.cached_input <= 0) return "";
  const head = `<b>${formatCount(fresh)} new tokens</b>`;
  const cache = tokens.cached_input > 0 ? `<span class="cache">&nbsp;· ${formatCount(tokens.cached_input)} cached</span>` : "";
  return `<div class="ln tok">${head}${cache}</div>`;
}

function agentDot(agent: Agent, now: number): string {
  if (agent.state === "error" || agent.attention === "error") return "error";
  if ((agent.state === "working" || agent.state === "thinking") && now - agent.last_activity_ms >= 10 * 60_000) return "stuck";
  if (agent.state === "working") return "working";
  if (agent.state === "thinking") return "waiting";
  return "done";
}

function cloudDetail(agent: Agent): string {
  const num = pullRequestNumber(agent);
  const pr = num ? `<div class="ln"><span class="lbl">PR</span><span class="one">#${num}</span></div>` : "";
  const tool = providerOf(agent) === "grok" ? "Cursor cloud" : PROVIDER_META[agent.provider]?.label;
  const toolLine = tool ? `<div class="ln"><span class="lbl">Tool</span><span class="one">${esc(tool)}</span></div>` : "";
  return `<div class="ln"><span class="lbl">Now</span><span class="one">${esc(phrase(agent) || chip(agent).text)}</span></div>${pr}${toolLine}`;
}

/** One plain-English line: prefix the kind's verb unless the text already leads with one. */
function verbLine(verb: string, body: string, bare: string): string {
  if (!body) return bare;
  if (new RegExp(`^${verb}\\b`, "i").test(body)) return body;
  if (/^(read|edited|wrote|ran|checked|fixed|searched|deployed|planned|spawned|opened|retrying|needs you)\b/i.test(body)) return body;
  return `${verb} ${body}`;
}

interface LogLine {
  cls: string;
  mark: string;
  text: string;
  ts: string;
}

/** A long run of one character, or text with no real word, is filler. Empty text is not. */
function isFiller(text: string): boolean {
  const raw = text.trim();
  if (!raw) return false;
  let run = 1;
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === raw[i - 1] && ch !== " " && ch !== "\n") {
      run += 1;
      if (run >= 8) return true;
    } else {
      run = 1;
    }
  }
  const words = raw.split(/[^A-Za-z]+/).filter((word) => word.length >= 2);
  return !words.some((word) => new Set(word.toLowerCase()).size > 1);
}

/** A kind with no entry is dropped. The raw kind is never printed. Filler text is dropped too. */
function mapLine(kind: string, text: string): Omit<LogLine, "ts"> | null {
  const raw = text.trim();
  if (isFiller(raw)) return null;
  if (kind === "message" || kind === "activity") return { cls: "", mark: "", text: raw.slice(0, 220) };
  const body = raw.slice(0, 80);
  switch (kind) {
    case "start":
      return { cls: "", mark: "", text: body === "Started a run" ? body : "Starting up…" };
    case "read":
      return { cls: "", mark: "", text: verbLine("Read", body, "Read") };
    case "edit":
      return { cls: "", mark: "", text: verbLine("Edited", body, "Edited") };
    case "write":
      return { cls: "", mark: "", text: verbLine("Wrote", body, "Wrote") };
    case "run":
      return { cls: "", mark: "", text: verbLine("Ran", body, "Ran") };
    case "lint":
      return { cls: "", mark: "", text: verbLine("Checked", body, "Checked lint") };
    case "fix":
      return { cls: "", mark: "", text: verbLine("Fixed", body, "Fixed") };
    case "retry":
      return { cls: "", mark: "", text: /^(retrying|needs you|edited)\b/i.test(body) ? body : verbLine("Retrying", body, "Retrying with fix") };
    case "spawn":
      return { cls: "", mark: "", text: verbLine("Spawned", body, "Spawned") };
    case "open_pr":
    case "pr":
      return { cls: "", mark: "", text: verbLine("Opened", body, "Opened a pull request") };
    case "search":
      return { cls: "", mark: "", text: verbLine("Searched", body, "Searched") };
    case "deploy":
      return { cls: "", mark: "", text: verbLine("Deployed", body, "Deployed") };
    case "commit":
    case "tool":
      return body ? { cls: "", mark: "", text: body } : null;
    case "plan":
      return { cls: "", mark: "", text: verbLine("Planned", body, "Planned") };
    case "finish":
      if (body === "Cancelled" || body.startsWith("Finished")) return { cls: "", mark: "", text: body };
      return { cls: "", mark: "", text: "Finished" };
    case "error":
      return { cls: "err", mark: "!", text: body || "Something failed" };
    case "ask":
      return { cls: "ask", mark: "?", text: /^needs you\b/i.test(body) ? body : body ? `Needs you: ${body}` : "Needs you" };
    default:
      return null;
  }
}

function logLayout(agent: Agent, wide: boolean) {
  const lines: LogLine[] = [];
  const doneSteps = agent.steps?.filter((step) => step.status === "done").length ?? 0;
  for (const entry of agent.recent_log ?? []) {
    if (doneSteps && entry.kind === "plan" && /^(finished|completed)\b/i.test(entry.text ?? "")) continue;
    const line = mapLine(entry.kind, entry.text ?? "");
    if (line) lines.push({ ...line, ts: entry.ts });
  }
  const size = (wide ? LOG_SCREEN : LOG_DEVICE) - (doneSteps ? 1 : 0);
  return { lines: lines.reverse(), doneSteps, size, pages: Math.max(1, Math.ceil(lines.length / size)) };
}

function agoLabel(ts: string, now: number): string {
  const at = Date.parse(ts);
  if (!Number.isFinite(at)) return "";
  const mins = Math.floor((now - at) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function botView(snap: FeedSnapshot, agent: Agent, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const { agents, helpers: helpersAll } = botAgents(snap.summary!, agent.bot);
  const rowCount = agents.length + helpersAll.length;
  const selectedRow = Math.min(Math.max(input.device.row, 0), Math.max(rowCount - 1, 0));
  const isHelper = selectedRow >= agents.length;
  const active = (isHelper ? helpersAll[selectedRow - agents.length] : agents[selectedRow]) ?? agent;
  const sprite = spriteForAgent(active, input.appearance.characters);
  const state = visualOf(active, input.now);
  const sessions = [...agents, ...helpersAll].sort((a, b) => b.last_activity_ms - a.last_activity_ms);
  const lead = sessions.find(a => a.attention === "needs_you") ??
    sessions.find(a => timeline(a, input.now).status === "Working") ?? sessions[0] ?? agent;
  const { status, last, minutes } = timeline(lead, input.now);
  const task = status === "Working" ? runtime(minutes)
    : (status === "Idle" ? "last active " : "") + localStamp(last, input.now);
  const steps = active.steps ?? [];
  const current = steps.findIndex((step) => step.status === "current");
  const pending = steps.findIndex((step) => step.status !== "done");
  const cursor = current >= 0 ? current : pending >= 0 ? pending : steps.length - 1;
  const shownSteps = [cursor, cursor + 1].filter((index) => index >= 0 && index < steps.length);
  const checklist = shownSteps
    .map((index) => {
      const step = steps[index];
      const kind = step.status === "done" ? "done" : index === cursor || step.status === "current" ? "cur" : "todo";
      const mark = kind === "done" ? "✓" : kind === "cur" ? "▶" : "☐";
      return `<div class="ln ${kind === "cur" ? "" : kind}"><span class="ck">${mark}\u00a0</span><span class="one">${esc(step.label)}</span></div>`;
    })
    .join("");
  const stepHead = steps.length
    ? `<div class="ln"><span class="lbl">Steps</span>${pips(steps)}<span class="step-count">${Math.min(steps.length, cursor + 1)} of ${steps.length}</span></div>${checklist}`
    : "";
  const win = rowWindow(agents.length, Math.min(selectedRow, Math.max(agents.length - 1, 0)), input.wide ? AG_ROWS_WIDE : AG_ROWS_DEVICE);
  const rows = agents
    .slice(win.start, win.end)
    .map((rowAgent) => {
      const index = agents.indexOf(rowAgent);
      return `<button type="button" class="ag-row${selectedRow === index ? " sel" : ""}" data-row="${index}" data-id="${esc(rowAgent.id)}" data-tauri-drag-region="false"><span class="ag-ic">${toolIcon(rowAgent)}</span><span class="ag-nk">${esc(sessionRole(rowAgent))}</span><span class="ag-ac">${rowTime(rowAgent, input.now)}</span><i class="ag-dot ${agentDot(rowAgent, input.now)}"></i></button>`;
    })
    .join("");
  const kids = rowWindow(helpersAll.length, selectedRow - agents.length, HELPER_ROWS);
  const visibleKids = helpersAll.slice(kids.start, kids.end);
  const nav = (rowCount > win.end - win.start)
    ? `<span class="row-nav"><button data-act="up" aria-label="Previous agent">▲</button>${isHelper ? selectedRow - agents.length + 1 : selectedRow + 1}/${isHelper ? helpersAll.length : agents.length}<button data-act="down" aria-label="Next agent">▼</button></span>`
    : "";
  const helperRows = visibleKids
    .map((kid) => {
      const index = agents.length + helpersAll.indexOf(kid);
      return `<button type="button" class="hr${selectedRow === index ? " sel" : ""}" data-row="${index}" data-id="${esc(kid.id)}" data-tauri-drag-region="false"><span class="hn"><span class="ht">${esc(sessionRole(kid))}</span></span><span class="hl2">${rowTime(kid, input.now)}</span></button>`;
    })
    .join("");
  const helpers = helpersAll.length && (input.wide || isHelper)
    ? `<div class="bp-sec"><div class="h-t"><span>SUB-AGENTS ${helpersAll.length}</span>${isHelper ? nav : ""}</div>${helperRows}</div>`
    : "";
  const tokens = tokenLine(active);
  const nowLine = active.state === "error" || active.attention === "error" ? reasonPlain(active) : phrase(active);
  const now = nowLine ? `<div class="ln" data-k="now"><span class="lbl">Now</span><span class="one">${esc(nowLine)}</span></div>` : "";
  const detail = active.source === "cloud" ? cloudDetail(active) : `${now}${stepHead}${tokens}`;
  const body =
    `<div class="bp ag-body" style="--c:${sprite.color}">` +
    `<button type="button" class="bp-h" data-act="open" data-tauri-drag-region="false">` +
    `<span class="t-pet">${character(sprite, 28, state, "", false)}${alertHtml(active, input.acked)}</span>` +
    `<div class="bp-copy"><div class="bp-nm one">${esc(agent.bot)}</div>` +
    `<div class="bp-st">${status} · ${esc(task)}</div></div></button>` +
    `<div class="bp-sec ag-detail">${detail}</div>` +
    (input.wide || !isHelper ? `<div class="bp-sec"><div class="h-t"><span>AGENTS ${agents.length}</span>${isHelper ? "" : nav}</div>${rows}</div>` : "") +
    `${helpers}</div>`;
  return { mode: "v bot", sections: { head: header("BOT", snap, backButton), body, foot: footer(hint, "bot") } };
}

function logStatus(agent: Agent, now: number): { text: string; cls: string } {
  const mins = taskMins(agent, now);
  const dur = mins == null ? "" : ` · ${clock(mins, true)}`;
  const quiet = Math.floor((now - agent.last_activity_ms) / 60000);
  if ((agent.state === "working" || agent.state === "thinking") && quiet >= 10) {
    return { text: `Quiet ${quietClock(now, agent.last_activity_ms)} - may be stuck`, cls: "warn" };
  }
  const steps = agent.steps ?? [];
  const current = steps.findIndex((step) => step.status === "current");
  const at = current >= 0 ? current : steps.findIndex((step) => step.status !== "done");
  const step = at >= 0 ? steps[at] : undefined;
  const stepBit = step ? `Step ${at + 1} of ${steps.length} · ` : "";
  if (agent.state === "error" || agent.attention === "error") return { text: `${stepBit}Error${dur}`, cls: "err" };
  if (agent.attention === "needs_you") return { text: `${stepBit}Needs you${dur}`, cls: "ask" };
  if (agent.state === "done" || agent.attention === "finished") return { text: dur ? `Finished${dur}` : "Finished", cls: "done" };
  if (step) return { text: `${stepBit}${step.label}${dur}`, cls: "" };
  const line = phrase(agent);
  if (line) return { text: `${line}${dur}`, cls: "" };
  return { text: "Starting up…", cls: "wait" };
}

function logPager(page: number, pages: number): string {
  return (
    `<span class="v-pg"><button type="button" class="pg${page === 0 ? " dim" : ""}" data-log="-1" data-tauri-drag-region="false" aria-label="Previous page">◄</button>` +
    `<span>${page + 1}/${pages}</span>` +
    `<button type="button" class="pg${page >= pages - 1 ? " dim" : ""}" data-log="1" data-tauri-drag-region="false" aria-label="Next page">▸</button></span>`
  );
}

function slotMark(mark: string): string {
  if (mark === "!") {
    return `<span class="lg-ic err" role="img" aria-label="Error"><svg width="3" height="11" viewBox="0 0 2 7" shape-rendering="crispEdges"><rect width="2" height="4" fill="${INK}"/><rect y="5" width="2" height="2" fill="${INK}"/></svg></span>`;
  }
  if (mark === "?") {
    const rects = [
      [1, 0],
      [2, 0],
      [3, 0],
      [0, 1],
      [4, 1],
      [4, 2],
      [3, 3],
      [2, 4],
      [2, 6],
    ]
      .map(([x, y]) => `<rect x="${x}" y="${y}" width="1" height="1" fill="${INK}"/>`)
      .join("");
    return `<span class="lg-ic ask" role="img" aria-label="Needs you"><svg width="8" height="12" viewBox="0 0 5 7" shape-rendering="crispEdges">${rects}</svg></span>`;
  }
  return "";
}

function logView(snap: FeedSnapshot, agent: Agent, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const sprite = spriteForAgent(agent, input.appearance.characters);
  const parent = agent.parent_id ? snap.summary?.agents.find((item) => item.id === agent.parent_id) : undefined;
  const status = logStatus(agent, input.now);
  const nextMinute = input.now + 60_000 - ((input.now - agent.last_activity_ms) % 60_000);
  const { lines, doneSteps, size, pages } = logLayout(agent, input.wide);
  const collapsed = doneSteps > 0 ? `<div class="lg-sum">✓ ${doneSteps} step${doneSteps === 1 ? "" : "s"} done</div>` : "";
  const page = ((input.device.logPage % pages) + pages) % pages;
  const shown = lines.slice(page * size, (page + 1) * size);
  const rows = shown
    .map(
      (line) =>
        `<div class="lg-row${line.cls ? ` ${line.cls}` : ""}"><span class="lg-tm">${esc(agoLabel(line.ts, input.now))}</span>` +
        `<span class="lg-slot">${slotMark(line.mark)}</span><span class="lg-tx one">${esc(line.text)}</span></div>`,
    )
    .join("");
  const name = agent.nickname || agent.parent_id ? displayName(agent) : goalTitle(agent);
  const title = agent.goal ? name : name.toUpperCase();
  const body =
    `<div class="lg" data-refresh="${nextMinute}" data-act="back" data-agent="${esc(agent.id)}" style="--c:${sprite.color}">` +
    `<div class="lg-h"><span class="t-pet">${character(sprite, 20, visualOf(agent, input.now), "", false)}</span>` +
    `<div class="lg-id"><span class="lg-nm">${esc(title)}</span>` +
    `${parent ? `<span class="lg-of">${esc(displayName(parent))}</span>` : ""}</div></div>` +
    `<div class="lg-sub${status.cls ? ` ${status.cls}` : ""}">${esc(status.text)}</div>` +
    `<div class="lg-list">${rows}${collapsed}</div></div>`;
  const mid = pages > 1 ? logPager(page, pages) : "";
  return { mode: "v vlog", sections: { head: header("LOG", snap, backButton + mid), body, foot: footer(hint, input.device.page === "log" ? "log" : "bot") } };
}

function sleepingView(snap: FeedSnapshot, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const { asleep } = splitBots(snap.summary!, input.now);
  const index = asleep.length ? input.device.index % asleep.length : 0;
  const cots = asleep
    .map((bot, i) => {
      const lead = bot.lead;
      const sprite = face(bot, input.appearance.characters);
      const ago = lead.last_activity_at ? onTask(lead.last_activity_at, input.now) : null;
      const state = lead.state === "done" || lead.attention === "finished" ? "done" : "idle";
      const line =
        ago == null ? "" : ago < 1 ? (state === "done" ? "done just now" : "idle now") : state === "done" ? `done ${idleAgo(ago)}` : `idle ${idleAgo(ago).replace(/ ago$/, "")}`;
      const badge = state === "done" ? alertHtml({ ...lead, attention: "finished" }, input.acked) : "";
      return (
        `<button type="button" class="vcot${i === index ? " sel" : ""}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
        `<div class="vcs"><i class="vpil"></i>${character(sprite, 32, "done", "", false)}<i class="zz z1">z</i><i class="zz z2">z</i>${badge}</div>` +
        `<div class="vblk"></div><div class="vcn one">${esc(bot.bot)}</div>${line ? `<div class="vci">${esc(line)}</div>` : ""}</button>`
      );
    })
    .join("");
  return {
    mode: "v sleeping",
    sections: {
      head: header(`SLEEPING ${asleep.length}`, snap, backButton),
      body:
        `<div class="cots">${cots || `<div class="t2">Nobody is sleeping.</div>`}</div>` +
        `<div class="wake">Wakes on a new task, error or needs-you</div>`,
      foot: footer(hint, "sleeping"),
    },
  };
}

function friendsView(snap: FeedSnapshot, hint: string): { mode: string; sections: Sections } {
  const body = `<div class="soon"><div class="t1">Friends are coming soon.</div></div>`;
  return {
    mode: "v friends",
    sections: {
      head: header("FRIENDS", snap, backButton),
      body,
      foot: footer(hint, "friends"),
    },
  };
}

function settingsView(snap: FeedSnapshot, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const ids = settingsIds(snap);
  const index = ids.length ? input.device.index % ids.length : 0;
  const shell = input.appearance.shell || "lemon-pop";
  const tiles = ["lemon-pop", "smoke", "bubble"]
    .map(
      (id) =>
        `<button type="button" class="vtile${id === shell ? " on" : ""}" data-shell-pick="${id}" data-tauri-drag-region="false">${miniEgg(id)}<span>${esc(shellLabel(id))}</span></button>`,
    )
    .join("");
  const names = ids.filter((id) => !id.startsWith("__"));
  const charPages = Math.max(1, Math.ceil(names.length / SETTINGS_CHARS_PER_PAGE));
  const botIndex = names.indexOf(ids[index] ?? "");
  const charPage = botIndex >= 0 ? Math.floor(botIndex / SETTINGS_CHARS_PER_PAGE) : 0;
  const pageStart = charPage * SETTINGS_CHARS_PER_PAGE;
  const visible = names.slice(pageStart, pageStart + SETTINGS_CHARS_PER_PAGE);
  const charPager =
    names.length > SETTINGS_CHARS_PER_PAGE
      ? `<span class="set-pg">${charPage > 0 ? "◂" : ""} ${charPage + 1}/${charPages} ${charPage + 1 < charPages ? "▸" : ""}</span>`
      : "";
  const rows = visible
    .map((bot) => {
      const key = characterKey(bot, input.appearance.characters);
      const sprite = spriteByKey(key) ?? spriteFor(bot);
      const on = ids[index] === bot;
      const at = POOL.indexOf(key as (typeof POOL)[number]);
      return (
        `<button type="button" class="vcr${on ? " sel" : ""}" data-pick="${esc(bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
        `${character(sprite, 14, "idle", "", false)}<span class="vcb one">${esc(bot)}</span>` +
        `<span class="vcv">${on ? `<span class="ar">◂</span>` : ""}<span class="cvn">${esc(characterLabel(key))}</span>${on ? `<span class="ar">▸</span>` : ""}<span class="vix">${at + 1}/13</span></span></button>`
      );
    })
    .join("");
  const social = input.social;
  const label = social?.stopping ? "OFF pending · retry" : social?.me ? `Sharing ${social.data.sharing ? "ON" : "OFF"} @${social.me}` : "Sign in · GitHub";
  const sharing = social ? `<button class="adv${ids[index] === "__sharing__" ? " sel" : ""}" data-go="__sharing__"><span class="one">${label}</span></button>` : "";
  const advancedOn = ids[index] === "__advanced__";
  return {
    mode: "v settings",
    sections: {
      head: header("SETTINGS", snap, backButton),
      body:
        `<div class="set-body">` +
        `<div class="vsl"><span>SHELL</span></div><div class="vtiles${index === 0 ? " sel" : ""}">${tiles}</div>` +
        `<div class="vsl"><span>CHARACTERS</span>${charPager}<em>${POOL.length} to pick from</em></div><div class="vcrs">${rows}</div>` +
        `<div class="set-actions${social ? " social-actions" : ""}">${sharing}${social?.me ? '<button class="adv" data-social="logout">Sign Out</button>' : ""}<button type="button" class="adv${advancedOn ? " sel" : ""}" data-go="__advanced__" data-tauri-drag-region="false">Advanced…</button></div>` +
        `</div>`,
      foot: footer(hint, "settings"),
    },
  };
}

export function deviceView(snap: FeedSnapshot, input: ScreenInput): { mode: string; sections: Sections } {
  const social = input.social;
  if (social && (input.device.page === "friends" || social.received)) {
    const { head, body, hint } = socialView(social);
    return { mode: "v friends social", sections: { head, body, foot: footer(hint, "friends") } };
  }
  const sharing = input.device.page === "settings" && settingsIds(snap)[input.device.index] === "__sharing__";
  const hint = sharing && social ? social.message || (social.me ? "Toggle sharing" : "Sign in")
    : selectionHint(input.device, controlContext(snap, input));
  if (input.device.page === "settings") return settingsView(snap, input, hint);
  if (input.device.page === "friends") return friendsView(snap, hint);
  const summary = snap.summary;
  if (input.device.log && summary) {
    const agent = summary.agents.find((item) => item.id === input.device.log);
    if (agent) return logView(snap, agent, input, hint);
  }
  if (input.device.page === "log") {
    const agent = summary?.agents[0];
    if (agent) return logView(snap, agent, input, hint);
    return { mode: "v empty", sections: { head: header("LOG", snap, backButton), body: '<div class="soon">No activity yet.</div>', foot: footer(hint, "log") } };
  }
  if (input.device.drill && summary) {
    const agent = summary.agents.find((item) => item.id === input.device.drill);
    if (agent) return botView(snap, agent, input, hint);
  }
  if (input.device.page === "sleeping" && summary) return sleepingView(snap, input, hint);
  if (!summary) return { mode: "v empty", sections: { head: header("WORKING", snap), foot: footer(hint, "main") } };
  return mainView(snap, input, hint);
}

export function applyEdit(appearance: LocalSettings, snap: FeedSnapshot | undefined, device: Device, dir: 1 | -1): LocalSettings {
  const ids = idsFor(snap, device, appearance);
  const target = ids[device.index] ?? ids[0];
  if (!target || target === "__shell__" || target === "__advanced__") {
    return { ...appearance, shell: cycleShell(appearance.shell, dir) };
  }
  const next = cycleKey(characterKey(target, appearance.characters), dir);
  const characters = { ...appearance.characters };
  if (next === defaultCharacter(target)) delete characters[target];
  else characters[target] = next;
  return { ...appearance, characters };
}

export function setupView(): Sections {
  return {
    head: `<div class="v-hd"><span class="v-t">SETUP</span></div>`,
    body:
      `<div class="vemp"><div class="t1" data-k="setup">Paste the server address your bot gave you</div>` +
      `<div class="gh"><button type="button" class="adv" data-act="advanced" data-tauri-drag-region="false">Advanced…</button></div></div>`,
  };
}

export function offlineView(snap: FeedSnapshot, stalled = false): Sections {
  const offline = snap.status === "offline";
  const sprite = spriteFor("Grokagatchi");
  const hint = offline
    ? `<div class="t2" data-k="down">Is Tailscale on? Your bot's computer may be asleep. Retrying…</div>`
    : stalled
      ? `<div class="t2" data-k="stall">Can't reach your server. Is Tailscale on?</div>`
      : "";
  return {
    head: `<div class="v-hd"><span class="v-t">${offline ? "OFFLINE" : "CONNECTING"}</span></div>`,
    body:
      `<div class="vemp"><div class="t-pet">${character(sprite, 64, offline ? "error" : "thinking", "", false)}</div>` +
      `<div class="t1">${offline ? "Can't reach your server" : "Connecting"}</div>` +
      hint +
      `<div class="gh">${offline ? `<button type="button" class="adv" data-act="retry" data-tauri-drag-region="false">Retry</button>` : ""}` +
      `<button type="button" class="adv" data-nav="settings" data-tauri-drag-region="false">Settings</button>` +
      `<button type="button" class="adv" data-act="advanced" data-tauri-drag-region="false">Advanced…</button></div></div>`,
  };
}

export function advancedHtml(servers: string, status: string, error: string, launch: boolean, test = ""): string {
  return (
    `<div class="dlg" role="dialog" aria-label="Advanced"><div class="dt"><b>ADVANCED</b></div><div class="db">` +
    `<label for="servers">Server URL</label>` +
    `<textarea id="servers" spellcheck="false" rows="3">${esc(servers)}</textarea>` +
    `${status ? `<div class="ok">${esc(status)}</div>` : ""}` +
    `${error ? `<div class="settings err">${esc(error)}</div>` : ""}` +
    `${test ? `<div class="note">Test result</div><div class="settings err" data-k="test">${esc(test)}</div>` : ""}` +
    `<div class="note">Paste the server address your bot gave you. Never shown on the device.</div>` +
    `<button type="button" class="login" data-act="login" aria-pressed="${launch ? "true" : "false"}">Launch at login</button>` +
    `<div class="bt"><button type="button" data-adv="reset">Reset</button><button type="button" data-adv="test">Test</button>` +
    `<button type="button" class="p" data-act="save">Save</button></div>` +
    `<div class="quitrow"><button type="button" data-act="quit">QUIT GROKAGATCHI</button></div></div></div>`
  );
}
