// The LCD. It renders a snapshot. It does not read provider events.
// A missing field is left out. Nothing on this screen is invented to fill a gap.
import type { Device } from "./machine";
import { PAGE_ORDER, selectionHint, type ActionContext } from "./machine";
import { gridFor, pageCount, sheetOf } from "./layout";
import {
  bots, shortBranch, isLiveSession,
  preview, latestSession, isBusy, type Session, type LiveSubagent,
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
import type { Agent, Provider } from "./types.gen";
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
  return ["__shell__", ...names, ...(FRIENDS_ENABLED && !snap?.demo ? ["__sharing__"] : []), "__advanced__", "__demo__"];
}

export function idsFor(snap: FeedSnapshot | undefined, device: Device, _appearance: LocalSettings): string[] {
  if (device.page === "settings") return settingsIds(snap);
  if (device.page === "log") return snap?.summary?.agents.map(a => a.id) ?? [];
  if (!snap?.summary || device.page === "friends") return [];
  const { awake, asleep } = splitBots(snap.summary);
  if (device.drill || device.page === "main") return awake.map((bot) => preview(bot).id);
  return asleep.map((bot) => preview(bot).id);
}

function agentName(snap: FeedSnapshot | undefined, id: string): string {
  const agent = snap?.summary?.agents.find((item) => item.id === id);
  return agent?.bot ?? "";
}

const SETTINGS_CHARS_PER_PAGE = 4;

function settingsVerb(id: string, appearance: LocalSettings): string {
  if (id === "__demo__") return "Toggle demo";
  if (id === "__advanced__") return "Open Advanced";
  if (!id || id === "__shell__") return `Next shell: ${shellLabel(cycleShell(appearance.shell, 1))}`;
  return "Next character";
}

/** The same context `reduce` reads. The footer is this list. */
export function controlContext(snap: FeedSnapshot | undefined, input: ScreenInput): ActionContext {
  const ids = idsFor(snap, input.device, input.appearance);
  const awake = snap?.summary ? splitBots(snap.summary, input.now).awake.map((bot) => preview(bot).id) : [];
  const settings = settingsIds(snap);
  const selected = input.device.page === "settings" ? settings[input.device.index] ?? "__shell__" : "";
  const group = input.device.bot && snap?.summary ? bots(snap.summary).find(bot => bot.bot === input.device.bot) : null;
  const sessions = group ? listRows(group, input.device) : [];
  const rows = sessions.map(session => session.run.id);
  const maxOffset = input.device.panel === "agent" && sessions[0]
    ? Math.max(0, detailLines(sessions[0], input).length - detailCapacity(input.wide)) : 0;
  return {
    ids,
    isLive: id => snap?.summary?.agents.some(a => a.id === id && isLiveSession(a)) ?? false,
    nameOf: (id) => agentName(snap, id),
    settingsVerb: settingsVerb(selected, input.appearance),
    paged: awake.length >= 10,
    rows,
    maxOffset,
    rowName: id => {
      const agent = snap?.summary?.agents.find(agent => agent.id === id);
      return agent ? displayName(agent) : "";
    },
    helpers: sessions[input.device.row]?.descendants.filter(child => input.device.panel === "agent" || isBusy(child.run))
      .slice(0, input.device.panel === "agent" ? undefined : 2).map(child => child.run.id) ?? [],
    logPages: logPageCount(snap, input),
  };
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

function homeAction(run: Agent, compact = false): string {
  if (tone(run) === "err") return errorText(run, !compact);
  const line = phrase(run) || chip(run).text;
  if (!compact) return line;
  return line.replace(/^Waiting for approval$/, "Needs you").replace(/^Waiting for subagents$/, "Waiting: subs")
    .replace(/^Editing /, "Edit ").replace(/^Reading /, "Read ").replace(/^Running tests$/, "Testing");
}

function activityTime(run: Agent): string {
  return Number.isFinite(run.last_activity_ms) && run.last_activity_ms > 0
    ? `<span class="t-time" data-activity-id="${esc(run.id)}"></span>` : "";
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

type AgentStatus = "Working" | "Done" | "Idle" | "Error" | "Needs you";
type Timeline = { status: AgentStatus; last: Date; minutes: number | null };

function timeline(agent: Agent, now: number): Timeline {
  const status = agent.state === "error" || agent.attention === "error" ? "Error"
    : agent.attention === "needs_you" ? "Needs you"
    : agent.state === "working" || agent.state === "thinking" ? "Working" : agent.state === "done" ? "Done" : "Idle";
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

function sessionLabel(agent: Agent) {
  return shortBranch(agent.display_label || agent.git_branch || agent.worktree || "") || agent.goal || agent.task_summary || SHORT.find(([pattern]) => pattern.test(phrase(agent)))?.[1] || "Coding task";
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

function providerTip(row: ProviderUsage): string {
  const label = PROVIDER_META[row.provider].label;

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
    .filter((row) => !cursor || row.provider === "grok" || row.leftPercent != null)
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



function header(title: string, snap: FeedSnapshot, mid = ""): string {
  const tag = snap.demo ? '<button class="demo-tag" data-act="demo" title="Exit Demo">DEMO ×</button>' : snap.reconnecting ? `<span class="re" data-k="re">reconnecting…</span>` : "";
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
  const lead = preview(bot);
  const run = latestSession(bot);
  const sprite = face(bot, input.appearance.characters);
  return (
    `<button type="button" class="${tileClass(lead, selected)}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
    `<div class="t-top"><span class="t-pet">${character(sprite, 16, visualOf(run, input.now), "", false)}${alertHtml(lead, input.acked)}</span>` +
    `${activityTime(run)}</div>` +
    `<div class="t-nm one">${esc(bot.bot)}</div><div class="compact-count one">${liveCount(bot, "small")}</div><div class="t-ln one${tone(lead) ? ` ${tone(lead)}` : ""}">${esc(homeAction(run, true))}</div></button>`
  );
}

function liveCount(bot: BotView, size: "small" | "medium" | "large") {
  const n = bot.live.sessions.length, m = bot.live.subagents;
  if (size === "small" || (size === "medium" && n >= 10 && m >= 10)) {
    return `${n} ses · ${m} sub`;
  }
  if (size === "medium") return `${n} session${n === 1 ? "" : "s"} · ${m} sub${m === 1 ? "" : "s"}`;
  return `${n} session${n === 1 ? "" : "s"} · ${m} subagent${m === 1 ? "" : "s"}`;
}

function tileFour(bot: BotView, input: ScreenInput, selected: boolean, span: boolean, pair: boolean): string {
  const lead = preview(bot);
  const run = latestSession(bot);
  const sprite = face(bot, input.appearance.characters);
  const steps = run.steps ?? [];
  const current = steps.findIndex((step) => step.status === "current");
  const at = current >= 0 ? current + 1 : steps.filter((step) => step.status === "done").length;
  const progress = steps.length ? `<span class="pipl"><span class="one">${esc(taskClock(run, input.now, false))}</span>${steps.length <= 6 ? pips(steps) : ""}${at}/${steps.length}</span>` : "";
  const line = homeAction(run);
  return (
    `<button type="button" class="${tileClass(lead, selected, span)}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
    `<div class="t-top"><span class="t-pet">${character(sprite, pair ? 56 : 32, visualOf(run, input.now), "", false)}${alertHtml(lead, input.acked)}</span>` +
    `<span class="t-r">${activityTime(run)}${progress || minis(bot, input.now, 3, 12)}</span></div>` +
    `<div class="t-nm one">${esc(bot.bot)}</div><div class="compact-count one">${liveCount(bot, "medium")}</div>` +
    `${line ? `<div class="t-ln t-cl${tone(lead) ? ` ${tone(lead)}` : ""}"><span class="one">${esc(line)}</span></div>` : ""}</button>`
  );
}

function minis(bot: BotView, now: number, limit: number, size: number) {
  const runs = bot.live.sessions;
  const more = runs.length - limit;
  return `<span class="minis">${runs.slice(0, limit).map(({ run }) => mini(run, size, now)).join("")}${more > 0 ? "+" + more : ""}</span>`;
}

function tileOne(bot: BotView, input: ScreenInput): string {
  const lead = preview(bot);
  const run = latestSession(bot);
  const sprite = face(bot, input.appearance.characters);

  const line = phrase(run) || chip(run).text;
  const branch = shortBranch(run.display_label || run.git_branch || run.worktree || "");
  return `<button class="${tileClass(lead, true)}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" style="--c:${sprite.color}">
    <span class="t-pet">${character(sprite, 72, visualOf(run, input.now), "", false)}${alertHtml(run, input.acked)}</span>
    <span class="big-nm one">${esc(bot.bot)}</span>
    ${minis(bot, input.now, 7, 20)}
    <span class="counts one">${liveCount(bot, "large")}</span>
    ${branch ? `<span class="one time">${esc(branch)}</span>` : ""}
    <span class="preview"><span class="ag-dot ${isBusy(run) ? "working" : "error"}"></span><span class="one">${esc(line)}</span>${activityTime(run)}</span>
  </button>`;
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
  const summary = snap.summary!;
  const { awake, asleep } = splitBots(summary, input.now);
  const grid = gridFor(awake.length);
  if (!awake.length) {
    const indexed = summary.counts.threads_total;
    const outsideWindow = !summary.agents.length && indexed > 0;
    const last = asleep[0];
    const ago = last ? onTask(preview(last).last_activity_at, input.now) : null;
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
          `<div class="t1">${outsideWindow ? "No recent sessions" : "No bots working right now"}</div>` +
          `<div class="t2">${outsideWindow ? `${indexed} indexed` : `${asleep.length} sleeping`}</div>` +
          `${last ? `<div class="t2">Last: ${esc(last.bot)}${ago != null ? `, ${idleAgo(ago)}` : ""}</div>` : ""}</div>`,
        foot: footer(hint, "main"),
      },
    };
  }
  const sheet = awake.length >= 10 ? sheetOf(input.device.index, awake.length) : 0;
  const size = grid.pageSize;
  const shown = awake.length >= 10 ? awake.slice(sheet * size, sheet * size + size) : awake;
  const sections: Sections = {
    head: header(`WORKING · ${awake.length} bot${awake.length === 1 ? "" : "s"}`, snap, awake.length >= 10 ? pager(input.device.index, awake.length) : ""),
  };
  shown.forEach((bot, i) => {
    const global = sheet * size + i;
    const on = input.device.index === global;
    const span = grid.bucket === "stack" && i === 2;
    const html =
      grid.bucket === "one"
        ? tileOne(bot, input)
        : grid.bucket === "nine"
          ? tileNine(bot, input, on)
          : tileFour(bot, input, on, span, grid.bucket === "pair");
    sections[`tile-${preview(bot).id}`] = html;
  });
  sections.foot = footer(hint, "main");
  return { mode: `v ${grid.bucket}`, sections };
}

function tokenLine(agent: Agent): string {
  const tokens = tokenSplit(agent);
  if (!tokens) return "";
  const fresh = tokens.new_tokens;
  if (fresh <= 0 && tokens.cached_input <= 0) return "";
  const head = `<b>${formatCount(fresh)} tokens this run</b>`;
  const cache = tokens.cached_input > 0 ? `<span class="cache"> · ${formatCount(tokens.cached_input)} from cache</span>` : "";
  return `<div class="ln tok">${head}${cache}</div>`;
}

function cloudDetail(agent: Agent): string[] {
  const num = pullRequestNumber(agent);
  const pr = num ? `<div class="ln"><span class="lbl">PR</span><span class="one">#${num}</span></div>` : "";
  const tool = providerOf(agent) === "grok" ? "Cursor cloud" : PROVIDER_META[agent.provider]?.label;
  const toolLine = tool ? `<div class="ln"><span class="lbl">Tool</span><span class="one">${esc(tool)}</span></div>` : "";
  return [pr, toolLine].filter(Boolean);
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
  const size = wide ? LOG_SCREEN : LOG_DEVICE;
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

function listRows(bot: BotView, device: Device): Session[] {
  if (device.panel === "history") return bot.history;
  if (device.panel === "agent" || device.panel === "stats") {
    return [...bot.live.sessions, ...bot.history].filter(s => s.run.id === device.selected);
  }
  return bot.live.sessions;
}

function mini(run: Agent, size: number, now: number) {
  const sprite = spriteByKey(defaultCharacter(run.id))!;
  return character(sprite, size, visualOf(run, now), "", false);
}

function statusMark(run: Agent) {
  if (isBusy(run)) return '<i class="ag-dot working" aria-label="Live"></i>';
  return `<span class="end-mark">${run.state === "done" ? "✓" : esc(chip(run).text)}</span>`;
}

function sidekick(child: LiveSubagent, input: ScreenInput, detail = false) {
  const { run, depth } = child;
  const task = run.agent_task || run.agent_path?.split("/").pop()?.replace(/[-_]/g, " ");
  const name = run.nickname || task || displayName(run);
  const label = task && name.toLowerCase() !== task.toLowerCase() ? name + " · " + task : name;
  const activity = phrase(run);
  const status = run.status || run.state;
  const tight = activity.length > 13;
  const words = detail && !run.agent_task
    ? `<span class="hn one">${esc(name)}</span><span class="hl2 one">${esc(activity)}</span><span class="hs"><span class="hs-word">${esc(status)}</span><i class="hs-dot"></i></span>`
    : `<span class="one grow">${esc(label)}</span>`;
  return `<button class="hr${tight ? " tight" : ""}${input.device.helper === run.id ? " sel" : ""}" data-row="${esc(run.id)}" data-child="${esc(run.id)}" data-status="${esc(status)}" data-activity="${esc(activity)}" data-started="${esc(run.started_at)}" style="padding-left:${Math.min(depth, 3) * 6}px" title="${esc([label, activity, status].filter(Boolean).join(" · "))}">
    <span class="fork">↳</span>${mini(run, 12, input.now)}${words}${statusMark(run)}</button>`;
}

function nowLine(run: Agent) {
  const action = tone(run) === "err" ? reasonPlain(run) : phrase(run);
  return action ? `<div class="ln action" data-k="now"><span class="lbl">Now</span><span class="one">${esc(action)}</span></div>` : "";
}

function treeView(snap: FeedSnapshot, bot: BotView, input: ScreenInput, hint: string) {
  const { device, now } = input;
  const history = device.panel === "history";
  const rows = listRows(bot, device);
  const selected = rows[device.row]?.run ?? preview(bot);
  const sprite = face(bot, input.appearance.characters);
  const live = history ? "" : `<span class="live-count">${rows.length} live session${rows.length === 1 ? "" : "s"}</span>`;
  const pill = history ? `${rows.length} total` : `${bot.live.subagents} subagent${bot.live.subagents === 1 ? "" : "s"}`;
  const nav = rows.length > 1 ? `<span class="row-nav"><button data-act="up" aria-label="Previous run">▲</button>${device.row + 1}/${rows.length}<button data-act="down" aria-label="Next run">▼</button></span>` : "";
  const top = `<div class="bp-h"><button class="bot-open" data-act="open"><span class="t-pet">${character(sprite, 22, visualOf(selected, now), "", false)}${alertHtml(selected, input.acked)}</span>
    <span class="one grow pet-name">${esc(bot.bot)}</span></button><button class="live-pill" data-act="page">${pill}</button></div>`;
  const blocks = rows.map(({ run, descendants }, index) => {
    const kids = history ? [] : descendants.filter(child => isBusy(child.run));
    const label = history && run.goal || sessionLabel(run);
    const elapsed = runtime(taskMins(run, now));
    const title = `<button class="run-title" data-row="${index}" data-id="${esc(run.id)}">
      ${mini(run, 18, now)}<span class="one grow" title="${esc(label)}">${esc(label)}</span>${statusMark(run)}<span class="time">${esc(elapsed)}</span></button>`;
    const more = kids.length > 2 ? `<button class="more-kids" data-row="${index}">↳ +${kids.length - 2} more</button>` : "";
    const info = history ? `<div class="one time">${esc(phrase(run) || localStamp(new Date(run.last_activity_ms), now))} · ${descendants.length} sub</div>` : nowLine(run);
    return {
      height: 26 + (info ? 16 : 0) + Math.min(kids.length, 3) * 16,
      html: `<div class="ag-row${index === device.row ? " sel" : ""}" data-row="${index}" data-id="${esc(run.id)}">
        ${title}${info}${kids.slice(0, 2).map(child => sidekick(child, input)).join("")}${more}</div>`,
    };
  });
  // Keep whole blocks on the LCD. Move the window by one session at a time.
  let start = 0, used = 0;
  const budget = input.wide ? 280 : 176;
  for (let i = 0; i <= device.row && i < blocks.length; i++) {
    used += blocks[i].height;
    while (used > budget && start < i) used -= blocks[start++].height;
  }
  let end = device.row + 1;
  while (end < blocks.length && used + blocks[end].height <= budget) used += blocks[end++].height;
  const empty = history ? '<div class="resting">No past sessions yet</div>' : '<div class="resting">No live sessions<br>NEXT for history</div>';
  const body = `<div class="bp ag-body" style="--c:${sprite.color}">${top}<div class="branches">${blocks.slice(start, end).map(b => b.html).join("") || empty}</div></div>`;
  return { mode: "v bot", sections: { head: header(history ? "HISTORY" : "BOT", snap, live + nav), body, foot: footer(hint, "bot") } };
}

function detailLines(session: Session, input: ScreenInput) {
  const { run, descendants } = session;
  const lines = [];
  if (run.source === "cloud") {
    lines.push(...cloudDetail(run));
    if (isBusy(run) && run.started_at) lines.push(`<div class="one">Still running · ${esc(taskClock(run, input.now, true))} on task</div>`);
  }
  const steps = run.steps ?? [];
  const current = steps.findIndex(step => step.status === "current");
  if (current >= 0) lines.push(`<div class="ln">${pips(steps)}<span class="step-count">${current + 1}/${steps.length} · </span><span class="one">${esc(steps[current].label)}</span></div>`);
  const busy = descendants.reduce((n, child) => n + Number(isBusy(child.run)), 0);
  const count = descendants.length ? `<span class="busy-count">${busy} busy</span>` : "";
  lines.push(`<div class="section-title">SUBAGENTS (${descendants.length})${count}</div>`);
  for (const child of descendants) lines.push(sidekick(child, input, true));
  lines.push('<div class="section-title">LIVE LOG</div>');
  const log = logLayout(run, input.wide).lines;
  if (!log.length) lines.push('<div class="time">No activity yet</div>');
  for (const entry of log) {
    const date = new Date(entry.ts);
    const time = Number.isFinite(+date) ? date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : "";
    lines.push(`<div class="event"><span class="time">${time}</span><span class="one" title="${esc(entry.text)}">${esc(entry.text)}</span></div>`);
  }
  return lines;
}

function detailCapacity(wide: boolean) {
  return wide ? 15 : 9;
}

function agentView(snap: FeedSnapshot, session: Session, input: ScreenInput, hint: string) {
  const { run } = session;
  const { device, now } = input;
  const stats = device.panel === "stats";
  const branch = shortBranch(run.git_branch || run.worktree || sessionLabel(run));
  const activity = phrase(run);
  const active = !stats && activity && isBusy(run) && !tone(run);
  const mark = statusMark(run);
  const elapsed = `<span class="time">${esc(runtime(taskMins(run, now)))}</span>`;
  const title = `<button class="run-title" data-act="${stats ? "back" : "page"}" title="${stats ? "Back to agent" : "Open Stats"}"><span class="t-pet">${mini(run, 20, now)}${alertHtml(run, input.acked)}</span><span class="one grow pet-name">${esc(run.bot)}</span>${active ? "" : mark + elapsed}</button>
    <div class="one branch" title="${esc(branch)}">${esc(branch)}</div>`;
  let nav = "", content;
  if (stats) {
    content = statsBody(run);
  } else {
    const offset = device.offset ?? 0;
    const lines = detailLines(session, input);
    const cap = detailCapacity(input.wide);
    if (lines.length > cap) nav = `<span class="row-nav"><button data-act="up" aria-label="Scroll up">▲</button>${offset + 1}/${lines.length - cap + 1}<button data-act="down" aria-label="Scroll down">▼</button></span>`;
    let step;
    if (active) {
      step = `<div class="step current">${mark}<span class="one grow">${esc(activity)}</span>${elapsed}</div>`;
    } else if (tone(run) === "err") {
      step = `<div class="step"><span class="vchip err">Error</span>${nowLine(run)}</div>`;
    } else {
      step = `<div class="one step">${esc(activity || logStatus(run, now).text)}</div>`;
    }
    content = `${step}<div class="detail-lines">${lines.slice(offset, offset + cap).join("")}</div>`;
  }
  const body = `<div class="bp ag-body agent" data-agent="${esc(run.id)}" style="--c:${spriteByKey(defaultCharacter(run.id))!.color}">${title}${content}</div>`;
  return { mode: "v bot", sections: { head: header(stats ? "STATS" : "AGENT", snap, nav), body, foot: footer(hint, "bot") } };
}

function statsBody(run: Agent) {
  const tokens = tokenSplit(run);
  const head = tokenLine(run) || '<div class="time">No run breakdown</div>';
  if (!tokens) return head;
  const bars = [["Fresh input", tokens.uncached_input], ["Output", tokens.output], ["Reasoning", tokens.reasoning], ["Cache", tokens.cached_input]] as const;
  return `<div class="stats">${head}${bars.map(([label, count]) =>
    `<div class="metric">${label}<meter min="0" max="${Math.max(tokens.total, 1)}" value="${count}"></meter>${formatCount(count)}</div>`).join("")}</div>`;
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
    `${parent ? `<span class="lg-of">${esc(parent.nickname || parent.bot)}</span>` : ""}</div>${collapsed}</div>` +
    `<div class="lg-sub${status.cls ? ` ${status.cls}` : ""}">${esc(status.text)}</div>` +
    `<div class="lg-list">${rows}</div></div>`;
  const mid = !input.wide && pages > 1 ? logPager(page, pages) : "";
  return { mode: "v vlog", sections: { head: header("LOG", snap, mid), body, foot: footer(hint, input.device.page === "log" ? "log" : "bot") } };
}

function sleepingView(snap: FeedSnapshot, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const { asleep } = splitBots(snap.summary!, input.now);
  const index = asleep.length ? input.device.index % asleep.length : 0;
  const cots = asleep
    .map((bot, i) => {
      const lead = preview(bot);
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
      head: header(`SLEEPING ${asleep.length}`, snap),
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
      head: header("FRIENDS", snap),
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
  const social = snap.demo ? undefined : input.social;
  const label = social?.stopping ? "OFF pending · retry" : social?.me ? `Sharing ${social.data.sharing ? "ON" : "OFF"} @${social.me}` : "Sign in · GitHub";
  const sharing = social ? `<button class="adv${ids[index] === "__sharing__" ? " sel" : ""}" data-go="__sharing__"><span class="one">${label}</span></button>` : "";
  const advancedOn = ids[index] === "__advanced__";
  return {
    mode: "v settings",
    sections: {
      head: header("SETTINGS", snap),
      body:
        `<div class="set-body">` +
        `<div class="vsl"><span>SHELL</span></div><div class="vtiles${index === 0 ? " sel" : ""}">${tiles}</div>` +
        `<div class="vsl"><span>CHARACTERS</span>${charPager}<em>${POOL.length} to pick from</em></div><div class="vcrs">${rows}</div>` +
        `<div class="set-actions${social ? " social-actions" : ""}">${sharing}${social?.me ? '<button class="adv" data-social="logout">Sign Out</button>' : ""}<button type="button" class="adv${advancedOn ? " sel" : ""}" data-go="__advanced__" data-tauri-drag-region="false">Advanced…</button><button class="adv${ids[index] === "__demo__" ? " sel" : ""}" data-act="demo">${snap.demo ? "Exit Demo" : "Try Demo"}</button></div>` +
        `</div>`,
      foot: footer(hint, "settings"),
    },
  };
}

export function deviceView(snap: FeedSnapshot, input: ScreenInput): { mode: string; sections: Sections } {
  const social = snap.demo ? undefined : input.social;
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
    return { mode: "v empty", sections: { head: header("LOG", snap), body: '<div class="soon">No activity yet.</div>', foot: footer(hint, "log") } };
  }
  if (input.device.drill && summary) {
    const bot = bots(summary).find(item => item.bot === input.device.bot);
    if (bot) {
      if (input.device.panel === "agent" || input.device.panel === "stats") {
        const session = listRows(bot, input.device)[0];
        if (session) return agentView(snap, session, input, hint);
      }
      return treeView(snap, bot, input, hint);
    }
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

export function setupView(index: number, error: string): Sections {
  const choices = ["Try Demo", "Watch Local Codex<small>(127.0.0.1:8787)</small>", "Connect Remote Server<small>Advanced…</small>"];
  return {
    head: `<div class="v-hd"><span class="v-t">WELCOME!</span></div>`,
    body: `<div class="vemp chooser" data-k="setup">
      ${choices.map((choice, i) => `<button class="adv${index === i ? " sel" : ""}" data-choice="${i}">${choice}</button>`).join("")}
      <span class="setup-note">${esc(error || "Paste the server address your bot gave you")}</span></div>`,
    foot: '<div class="v-ft">NEXT to move · HOME to choose</div>',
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
