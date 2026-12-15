import { commandLabel, messageLabel, shortError } from "./activity";
import { glance, modelLabel, plain, shortAge, type Glance } from "./glance";
// The LCD. It renders a snapshot. It does not read provider events.
// A missing field is left out. Nothing on this screen is invented to fill a gap.
import type { Device } from "./machine";
import { device, PAGE_ORDER, selectionHint, type ActionContext } from "./machine";
import { gridFor, pageCount, sheetOf } from "./layout";
import {
  bots, splitBots, isLiveSession,
  preview, displayState, alertKind, isBusy, type Session, type LiveSubagent,
  ctWhen,
  displayName,
  esc,
  onTask,
  providerOf,
  providerUsage,
  pullRequestNumber,
  tokenSplit,
  type BotView,
  type FeedSnapshot,
  type ProviderUsage,
} from "./model";
import { formatCount } from "./count.mjs";
import { cycleShell, miniEgg, shellLabel, type LocalSettings } from "./shell";
import type { Social } from "./social";
import { socialView } from "./social-view";
import { configured } from "./friends-api";
import { character } from "./states";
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

export interface ScreenInput {
  device: Device;
  appearance: LocalSettings;
  launchAtLogin: boolean;
  servers: string[];
  social?: Social;
  settingsError: string;
  acked: ReadonlySet<string>;
  now: number;
  /** More room for sessions and recent activity on the screen-only surface. */
  wide: boolean;
  /** The scale of the window on screen. 1 is Small. */
  scale: number;
}

export function notification(agent: Agent) {
  const kind = alertKind(agent);
  if (!kind || agent.attention !== kind) return null;
  return { key: `${agent.id}:${kind}`, word: ALERT[kind].label };
}

function phrase(agent: Agent): string {
  return (agent.plain_activity ?? "").trim();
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
  return ["__shell__", ...names, ...(configured && !snap?.demo ? ["__sharing__"] : []), "__advanced__", "__demo__"];
}

export function idsFor(snap: FeedSnapshot | undefined, device: Device, _appearance: LocalSettings, now = Date.now()): string[] {
  if (device.page === "settings") return settingsIds(snap);
  if (!snap?.summary || device.page === "friends") return [];
  const { awake, asleep } = splitBots(snap.summary, now);
  return (device.drill || device.page === "main" ? awake : asleep).map(bot => preview(bot).id);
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
export function controlContext(snap: FeedSnapshot | undefined, input: ScreenInput, gridIds?: string[]): ActionContext {
  const ids = gridIds ?? idsFor(snap, input.device, input.appearance, input.now);
  const settings = settingsIds(snap);
  const selected = input.device.page === "settings" ? settings[input.device.index] ?? "__shell__" : "";
  const group = input.device.bot && snap?.summary ? bots(snap.summary).find(bot => bot.bot === input.device.bot) : null;
  const sessions = group ? listRows(group, input.device) : [];
  const rows = sessions.map(session => session.run.id);
  const maxOffset = input.device.panel === "agent" && sessions[0]
    ? detailLines(sessions[0], input, snap?.summary?.agents).max : 0;
  return {
    ids,
    signedOut: !!input.social && !snap?.demo && !input.social.me,
    isLive: id => snap?.summary?.agents.some(a => a.id === id && isLiveSession(a)) ?? false,
    nameOf: (id) => agentName(snap, id),
    settingsVerb: settingsVerb(selected, input.appearance),
    paged: pageCount(ids.length) > 1,
    rows,
    maxOffset,
    rowName: id => {
      const agent = snap?.summary?.agents.find(agent => agent.id === id);
      return agent ? helperName(agent, glance(agent, input.now)) : "";
    },
    helpers: sessions[input.device.row]?.descendants.map(child => child.run.id) ?? [],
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
  const kind = alertKind(agent);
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
  const kind = alertKind(agent);
  return kind === "needs_you" ? "ask" : kind === "error" ? "err" : "";
}

/** "10m" / "2h 5m" style quiet clock for the stuck subtitle. */
export function quietClock(now: number, last: number): string {
  const mins = Math.max(0, Math.floor((now - last) / 60000));
  if (mins < 60) return `${mins}m`;
  if (mins >= 1440) return `${Math.floor(mins / 1440)}d`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function taskMins(agent: Agent, now: number) {
  const ended = Date.parse(agent.ended_at ?? "");
  const end = isBusy(agent) && !tone(agent) ? now : Number.isFinite(ended) ? ended : agent.last_activity_ms;
  return onTask(agent.started_at, end);
}

function clock(mins: number | null): string {
  if (mins == null) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function idleAgo(mins: number | null): string {
  if (mins == null) return "";
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ago`;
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

  const last = row.provider === "codex" && row.observedAtMs != null ? `\nlast reading ${ctWhen(row.observedAtMs)}` : "";
  if (row.state === "reset") return `${label} - usage reset, no new reading yet${last}`;
  if (row.leftPercent == null) return `${label} - No limit reported`;
  const reset = row.resetsAtMs ? `\nresets ${ctWhen(row.resetsAtMs)}` : "";
  return `${label} - ${row.leftPercent}% left this week${reset}${last}`;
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

function usageRings(snap: FeedSnapshot, now: number): string {
  if (!snap.summary) return "";
  const rows = providerUsage(snap.summary, now);
  const cursor = snap.summary.agents.some((agent) => providerOf(agent) === "grok" && agent.source === "cloud");
  const shown = rows
    .filter((row) => !cursor || row.provider === "grok" || row.state !== "none")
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

function footer(hint: string, page: (typeof PAGE_ORDER)[number] | "bot", pages = ""): string {
  return `<div class="v-ft"><div class="v-fl"><p class="hint"${page === "bot" ? ' data-act="open"' : ""}>${hint ? esc(hint) : ""}</p>${pages}${dots(page)}</div></div>`;
}

function header(title: string, snap: FeedSnapshot, now: number, mid = ""): string {
  const tag = snap.demo ? '<button class="demo-tag" data-act="demo" title="Exit Demo">DEMO ×</button>' : snap.reconnecting ? `<span class="re" data-k="re">reconnecting…</span>` : "";
  return `<div class="v-hd">${title ? `<span class="v-t">${esc(title)}</span>` : ""}${mid}${tag || usageRings(snap, now)}</div>`;
}

const glyphs = {
  dot: "M2 1H5V2H6V5H5V6H2V5H1V2H2Z",
  clock: "M2 0H5V1H2ZM1 1H2V2H1ZM5 1H6V2H5ZM0 2H1V5H0ZM6 2H7V5H6ZM1 5H2V6H1ZM5 5H6V6H5ZM2 6H5V7H2ZM3 1H4V3H5V4H3Z",
  warn: "M3 0H4V1H3ZM2 1H3V3H2ZM4 1H5V3H4ZM1 3H2V5H1ZM5 3H6V5H5ZM0 5H1V6H6V5H7V7H0ZM3 3H4V5H3Z",
  ask: "M2 0H5V1H2ZM1 1H2V2H1ZM5 1H6V3H5ZM4 3H5V4H4ZM3 4H4V5H3ZM3 6H4V7H3Z",
  check: "M0 3L2 5L6 1L7 2L2 7L0 5Z",
  stop: "M1 1H6V6H1Z",
  x: "M0 1L1 0L3.5 2.5L6 0L7 1L4.5 3.5L7 6L6 7L3.5 4.5L1 7L0 6L2.5 3.5Z",
};

function glyph(name: keyof typeof glyphs) {
  return `<svg class="glyph ${name}" aria-hidden="true" viewBox="0 0 7 7" fill="currentColor" shape-rendering="crispEdges"><path d="${glyphs[name]}"/></svg>`;
}

function mark(run: Agent) {
  const meta = PROVIDER_META[providerOf(run)] ?? PROVIDER_META.unknown;
  return `<span class="company" role="img" aria-label="${meta.label}">${meta.icon}</span>`;
}

function progressLine(p: NonNullable<Glance["progress"]>) {
  let image: string;
  switch (p.kind) {
    case "elapsed": image = glyph("clock"); break;
    case "steps":
    case "helpers": {
      const marks = p.segments.map(segment => segment === "more" ? '<span>…</span>' : `<i class="${segment}"></i>`);
      image = `<span class="${p.kind === "steps" ? "pips" : "faces"}" aria-hidden="true">${marks.join("")}</span>`;
      break;
    }
    default: return p satisfies never;
  }
  return `<span class="progress ${p.kind}">${image}<span class="one step-count">${esc(p.label)}</span></span>`;
}

function modelLine(agent: Agent) {
  const label = modelLabel(agent);
  return label ? `<span class="model-label one">${esc(label)}</span>` : "";
}

function summaryLines(g: Glance) {
  const terminal = g.kind === "finished" || g.kind === "stopped";
  const progress = terminal ? `<span class="end-mark">${esc(g.age || "Duration unknown")}</span>`
    : g.progress ? progressLine(g.progress)
    : '<span class="progress">No progress reported</span>';
  return `<span class="copy ${g.kind}">
    <span class="goal one">${esc(g.goal)}</span>
    <span class="action" data-k="now">${glyph(g.icon)}<span class="sentence one">${esc(g.text)}</span>
    ${g.kind === "finished" ? "" : `<span class="age">${g.short}</span>`}</span>
    ${progress}
  </span>`;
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

function liveCount(bot: BotView, size: "small" | "medium" | "large") {
  const n = bot.live.sessions.length, m = bot.live.subagents;
  if (size === "small" || (size === "medium" && n >= 10 && m >= 10)) {
    return `${n} ses · ${m} sub`;
  }
  if (size === "medium") return `${n} session${n === 1 ? "" : "s"} · ${m} sub${m === 1 ? "" : "s"}`;
  return `${n} session${n === 1 ? "" : "s"} · ${m} subagent${m === 1 ? "" : "s"}`;
}

function mini(run: Agent, size: number, now: number) {
  const sprite = spriteByKey(defaultCharacter(run.id))!;
  return character(sprite, size, glance(run, now).face, "", false);
}

function minis(bot: BotView, now: number, limit: number, size: number) {
  const runs = bot.live.sessions;
  const more = runs.length - limit;
  return `<span class="minis">${runs.slice(0, limit).map(({ run }) => mini(run, size, now)).join("")}${more > 0 ? "+" + more : ""}</span>`;
}

type DeviceView = { mode: string; sections: Sections; gridIds?: string[] };

function mainView(snap: FeedSnapshot, input: ScreenInput, hint: string): DeviceView {
  const summary = snap.summary!;
  const { awake, asleep, working } = splitBots(summary, input.now);
  if (!awake.length) {
    const indexed = summary.counts.threads_total;
    const outsideWindow = !summary.agents.length && indexed > 0;
    const pets = asleep
      .slice(0, 5)
      .map((bot) => character(face(bot, input.appearance.characters), 24, "done", "", false))
      .join("");
    return {
      mode: "v empty",
      sections: {
        head: header("WORKING 0", snap, input.now),
        scene:
          `<div class="vemp">${pets ? `<div class="slp">${pets}<i class="zz z1">z</i><i class="zz z2">z</i></div>` : ""}` +
          `<div class="t1">${outsideWindow ? "No recent sessions" : "No bots working right now"}</div>` +
          `<div class="t2">${outsideWindow ? `${indexed} indexed` : `${asleep.length} sleeping`}</div></div>`,
        foot: footer(hint, "main"),
      },
    };
  }
  const { bucket, pageSize } = gridFor(awake.length);
  const start = sheetOf(input.device.index, awake.length) * pageSize;
  const sections: Sections = { head: header(`WORKING · ${working} bot${working === 1 ? "" : "s"}`, snap, input.now) };
  const size = { empty: 0, one: 72, pair: 56, stack: 32, quad: 32, nine: 22 }[bucket];
  awake.slice(start, start + pageSize).forEach((bot, i) => {
    const lead = preview(bot);
    const sprite = face(bot, input.appearance.characters);
    const selected = input.device.index === start + i;
    const span = bucket === "stack" && i === 2;
    const count = bucket === "one" ? "large" : bucket === "nine" ? "small" : "medium";
    sections[`tile-${lead.id}`] = `<button type="button" class="vtl${tone(lead) ? " " + tone(lead) : ""}${selected ? " sel" : ""}${span ? " span" : ""}"
      data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" title="${esc(bot.bot)}" style="--c:${sprite.color}">
      <span class="t-pet">${character(sprite, size, glance(lead, input.now).face, "", false)}${alertHtml(lead, input.acked)}</span>
      <span class="t-nm one">${esc(bot.bot)}</span>
      ${bucket === "one" ? minis(bot, input.now, 7, 20) : ""}
      <span class="compact-count one">${liveCount(bot, count)}</span></button>`;
  });
  sections.foot = footer(hint, "main", awake.length > pageSize ? pager(input.device.index, awake.length) : "");
  return { mode: `v ${bucket}`, sections, gridIds: awake.map(bot => preview(bot).id) };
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

/** RECENT shares the log's filtering and markers, but has room for only a short label. */
function mapLine(kind: string, text: string, recent: boolean): Omit<LogLine, "ts"> | null {
  const raw = text.trim();
  // Repeated characters in arguments (e.g. a redacted value) aren't filler.
  if (isFiller(kind === "run" || kind === "tool" ? raw.split(/\s/, 1)[0] : raw)) return null;
  const body = raw.slice(0, 80);
  const line = (text: string) => ({ cls: "", mark: "", text });
  const action = (label: string, verb: string, bare = verb) =>
    line(recent ? label : verbLine(verb, body, bare));
  // Older feeds can send a complete spawn label instead of just the action detail.
  if ((kind === "spawn" || kind === "message" || kind === "activity") &&
      /^(?:Spawned|Started) (?:a|\d+) (?:helper|subagent)s?$/.test(raw)) return line(raw);
  switch (kind) {
    case "message":
    case "activity":
      return line(messageLabel(raw));
    case "start":
      return line(body === "Started a run" ? body : "Starting up…");
    case "read":
      if (raw === "Viewed an image") return line(raw);
      return action("Read a file", "Read");
    case "edit":
      return action("Edited a file", "Edited");
    case "write":
      return action("Wrote a file", "Wrote");
    case "tool":
    case "run":
      return kind === "tool" && !raw ? null : line(commandLabel(raw));
    case "lint":
      return action("Checked the code", "Checked", "Checked lint");
    case "fix":
      return action("Made a fix", "Fixed");
    case "retry":
      if (recent) return line(/^needs you\b/i.test(body) ? "Needs you" : "Tried again");
      return line(/^(retrying|needs you|edited)\b/i.test(body) ? body : verbLine("Retrying", body, "Retrying with fix"));
    case "spawn":
      return action("Started a subagent", "Spawned");
    case "open_pr":
    case "pr":
      return action("Requested review", "Opened", "Opened a pull request");
    case "search":
      return action("Searched the code", "Searched");
    case "deploy":
      return action("Deployed changes", "Deployed");
    case "commit":
      return body ? line(recent ? "Saved changes" : body) : null;
    case "plan":
      return action("Updated the plan", "Planned");
    case "finish":
      if (body === "Cancelled" || (!recent && body.startsWith("Finished"))) return line(body);
      return line("Finished");
    case "aborted":
      return line("Stopped");
    case "error":
      return { cls: "err", mark: "!", text: recent ? shortError(raw) : body || "Something failed" };
    case "ask":
      return { cls: "ask", mark: "?", text: recent || !body ? "Needs you" : /^needs you\b/i.test(body) ? body : `Needs you: ${body}` };
    default:
      return null;
  }
}

function logLayout(agent: Agent, wide: boolean, mode: "recent" | "log" = "log") {
  const lines: LogLine[] = [];
  const doneSteps = agent.steps?.filter((step) => step.status === "done").length ?? 0;
  for (const entry of agent.recent_log ?? []) {
    if (doneSteps && entry.kind === "plan" && /^(finished|completed)\b/i.test(entry.text ?? "")) continue;
    const line = mapLine(entry.kind, entry.text ?? "", mode === "recent");
    if (line) lines.push({ ...line, text: plain(line.text), ts: entry.ts });
  }
  const size = wide ? LOG_SCREEN : LOG_DEVICE;
  return { lines: lines.reverse(), doneSteps, size, pages: wide ? 1 : Math.max(1, Math.ceil(lines.length / size)) };
}

function agoLabel(ts: string, now: number): string {
  const at = Date.parse(ts);
  if (!Number.isFinite(at)) return "";
  const mins = Math.floor((now - at) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  return idleAgo(mins);
}

function listRows(bot: BotView, device: Device): Session[] {
  if (device.panel === "history") return bot.history;
  if (device.panel === "agent" || device.panel === "stats") {
    return [...bot.live.sessions, ...bot.history].filter(s => s.run.id === device.selected);
  }
  if (device.page === "main" && !bot.live.sessions.length) {
    return bot.history.filter(session => session.run.id === device.drill);
  }
  return bot.live.sessions;
}

function helperName(run: Agent, g: Glance) {
  return run.nickname || g.helperTask || plain(displayName(run));
}

function sidekick({ run, depth }: LiveSubagent, input: ScreenInput, detail = false, allowWrap = true) {
  const g = glance(run, input.now);
  const name = helperName(run, g);
  const { helperTask: task, helperActivity: activity } = g;
  const words = detail && !task
    ? `<span class="hn one">${esc(name)}</span><span class="hl2 one">${esc(activity)}</span>`
    : `<span class="grow one">${esc(name)}${task && task !== name ? " · " + esc(task) : ""}</span>`;
  const status = detail && !task ? g.helperDetail : g.helperStatus;
  const sprite = spriteByKey(defaultCharacter(run.id))!;
  const tight = allowWrap && detail && !task && activity.length > 13;
  const html = `<button class="hr ${g.kind}${tight ? " tight" : ""}${input.device.helper === run.id ? " sel" : ""}" data-row="${esc(run.id)}" data-child="${esc(run.id)}" data-refresh="${g.refreshAt}"
    data-status="${esc(displayState(run))}" data-activity="${esc(activity)}" data-started="${esc(run.started_at || "")}"
    style="--indent:${Math.min(depth, 3) * 6}px" title="${esc([name, task, activity, displayState(run)].filter(Boolean).join(" · "))}">
    <i class="fork"></i>${character(sprite, 14, g.face, "", false)}${words}
    <span class="hs">${glyph(g.icon)}<span class="age hs-word">${status}</span></span></button>`;
  return { html, slots: tight ? 2 : 1 };
}

function arrows(index: number, count: number) {
  return count < 2 ? "" : `<span class="row-nav"><button data-act="up" aria-label="Previous">▲</button>${index + 1}/${count}<button data-act="down" aria-label="Next">▼</button></span>`;
}

function botHeader(run: Agent, g: Glance, input: ScreenInput, nav: string, action: "open" | "page") {
  const sprite = spriteForAgent(run, input.appearance.characters);
  return `<div class="bp-h"><button class="bot-open run-title" data-act="${action}">
    <span class="t-pet">${character(sprite, 18, g.face, "", false)}${tone(run) ? alertHtml(run, input.acked) : ""}</span>
    <span class="one pet-name">${esc(run.bot)}</span>${mark(run)}</button>${nav}<button class="return" data-act="back">◄ Back</button></div>`;
}

function treeView(snap: FeedSnapshot, bot: BotView, input: ScreenInput, hint: string) {
  const { device, now } = input;
  const history = device.panel === "history";
  const rows = listRows(bot, device);
  const selected = rows[device.row]?.run ?? preview(bot);
  const live = history ? "" : `<span class="live-count one">${bot.live.sessions.length} live</span>`;
  const pill = history ? `${rows.length} past` : `${bot.live.subagents} subagent${bot.live.subagents === 1 ? "" : "s"}`;
  const nav = arrows(device.row, rows.length);
  const top = botHeader(selected, glance(selected, now), input, nav, "open");
  const blocks = rows.map(({ run, descendants }, index) => {
    const g = glance(run, now, snap.summary?.agents);
    const limit = input.wide ? 13 : 6;
    const pos = descendants.findIndex(child => child.run.id === device.helper);
    const start = Math.max(0, pos - limit + 1);
    const kids = descendants.slice(start, start + limit);
    const more = descendants.length > kids.length ? `<div class="more-kids">+${descendants.length - kids.length} more</div>` : "";
    return {
      height: 56 + (kids.length + Number(!!more)) * 17,
      html: `<div class="ag-row${index === device.row ? " sel" : ""}" data-row="${index}" data-id="${esc(run.id)}">
        <button class="run-title" data-refresh="${g.refreshAt}">${summaryLines(g)}</button>${kids.map(child => sidekick(child, input).html).join("")}${more}</div>`,
    };
  });
  const budget = input.wide ? 296 : 190;
  let start = 0, used = 0;
  for (let i = 0; i <= device.row && i < blocks.length; i++) {
    used += blocks[i].height;
    while (used > budget && start < i) used -= blocks[start++].height;
  }
  let end = device.row + 1;
  while (end < blocks.length && used + blocks[end].height <= budget) used += blocks[end++].height;
  const empty = history ? '<div class="resting">No past sessions yet</div>' : '<div class="resting">No live sessions<br>NEXT for history</div>';
  const body = `<div class="bp">${top}<div class="branches">${blocks.slice(start, end).map(b => b.html).join("") || empty}</div></div>`;
  return { mode: "v bot glance", sections: { head: header(history ? "HISTORY" : "", snap, now,
    live + `<button class="live-pill one" data-act="page">${pill}</button>`), body, foot: footer(hint, "bot") } };
}

// Reserve full lines for the two most important sentences, even with long unbroken words.
function wrapped(text: string, width: number) {
  const chars = Array.from(text);
  if (chars.length <= width) return [text];
  const space = chars.slice(0, width + 1).lastIndexOf(" ");
  const cut = space > width / 2 ? space : width;
  return [chars.slice(0, cut).join(""), chars.slice(cut).join("").trimStart()];
}

function detailLines({ run, descendants }: Session, input: ScreenInput, agents?: readonly Agent[]) {
  const g = glance(run, input.now, agents);
  const lines: { html: string; slots: number }[] = [];
  const line = (html: string) => lines.push({ html, slots: 1 });
  const label = (word: string) => `<div class="block-label">${word}</div>`;
  const sentence = (parts: string[]) => parts.map(line => `<span class="one">${esc(line)}</span>`).join("");
  const terminal = g.kind === "finished" || g.kind === "stopped";
  const progress = g.progress;
  const goal = wrapped(g.goal, 32);
  const text = wrapped(g.text, 29);
  const halfway = progress?.kind === "steps" && progress.halfway;
  const goalHeight = 14 + 18 * goal.length;
  const nowHeight = 14 + 18 * text.length + 16 * (Number(!!g.age) + Number(!!g.warning));
  const progressHeight = progress ? 32 + (halfway ? 16 : 0) : 0;
  // The 266px LCD leaves 210px below the header and above the footer.
  const available = (input.wide ? 316 : 210) - goalHeight - nowHeight - progressHeight - 14;
  const slots = Math.max(1, Math.floor(available / 16));
  const model = modelLine(run);
  const heading = model ? `<div class="goal-heading">${label("GOAL")}${model}</div>` : label("GOAL");
  const blocks = `<div class="block">${heading}<div class="big-goal">${sentence(goal)}</div></div>
    <div class="block status ${g.kind}${g.warning ? " escalated" : ""}">
      ${label(terminal ? g.kind === "finished" ? "FINISHED" : "STATUS" : "NOW")}
      <div class="action" data-k="now">${glyph(g.icon)}<div class="sentence">${sentence(text)}</div></div>
      ${g.age ? `<div class="age">${esc(g.age)}</div>` : ""}
      ${g.warning ? `<div class="warning">${g.warning}</div>` : ""}
    </div>
    ${progress ? `<div class="block">${label(progress.kind === "steps" ? "TO-DO LIST" : "PROGRESS")}${progressLine(progress)}${halfway ? '<div class="half">About halfway</div>' : ""}</div>` : ""}`;
  const log = logLayout(run, input.wide, "recent").lines.slice(0, Math.min(slots, 3)).reverse();
  for (const entry of log) {
    const at = Date.parse(entry.ts);
    line(`<div class="event ${entry.cls}"><span class="time">${Number.isFinite(at) ? shortAge(input.now - at) : ""}</span>
      ${entry.cls === "err" ? glyph("x") : ""}<span class="one">${esc(entry.text)}</span></div>`);
  }
  if (!log.length) line('<div class="time one">No details yet. Actions show up here.</div>');
  if (descendants.length) {
    const busy = descendants.filter(child => isBusy(child.run)).length;
    line(`<div class="section-title">Subagents (${descendants.length})<span class="busy-count">${busy} busy</span></div>`);
    for (const child of descendants) lines.push(sidekick(child, input, true, slots > 1));
  }

  let max = lines.length, left = slots;
  while (max > 0 && lines[max - 1].slots <= left) left -= lines[--max].slots;
  const offset = Math.min(input.device.offset ?? 0, max);
  let end = offset;
  left = slots;
  while (end < lines.length && lines[end].slots <= left) left -= lines[end++].slots;
  return { g, blocks, lines: lines.slice(offset, end).map(row => row.html), offset, max };
}

function agentView(snap: FeedSnapshot, session: Session, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const { run } = session;
  if (input.device.panel === "stats") {
    return { mode: "v bot", sections: { head: header("STATS", snap, input.now),
      body: `<div class="bp ag-body"><button class="run-title one" data-act="back">${esc(run.bot)}</button>${run.source === "cloud" ? cloudDetail(run).join("") : ""}${statsBody(run)}</div>`, foot: footer(hint, "bot") } };
  }
  const { g, blocks, lines, offset, max } = detailLines(session, input, snap.summary?.agents);
  const top = botHeader(run, g, input, arrows(offset, max + 1), "page");
  const body = `<div class="bp agent" data-refresh="${g.refreshAt}" data-agent="${esc(run.id)}">${top}${blocks}
    <div class="recent"><div class="block-label">RECENT</div><div class="detail-lines">${lines.join("")}</div></div></div>`;
  return { mode: "v bot glance detail", sections: { body, foot: footer(hint, "bot") } };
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
  const dur = mins == null ? "" : ` · ${clock(mins)}`;
  const quiet = Math.floor((now - agent.last_activity_ms) / 60000);
  if (isBusy(agent) && quiet >= 10) {
    return { text: `Quiet ${quietClock(now, agent.last_activity_ms)} - may be stuck`, cls: "warn" };
  }
  const steps = agent.steps ?? [];
  const current = steps.findIndex((step) => step.status === "current");
  const at = current >= 0 ? current : steps.findIndex((step) => step.status !== "done");
  const step = at >= 0 ? steps[at] : undefined;
  const stepBit = step ? `Step ${at + 1} of ${steps.length} · ` : "";
  if (agent.state === "stopped") return { text: `Stopped${dur}`, cls: "wait" };
  if (tone(agent) === "err") return { text: `${stepBit}Error${dur}`, cls: "err" };
  if (tone(agent) === "ask") return { text: `${stepBit}Needs you${dur}`, cls: "ask" };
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
  const g = glance(agent, input.now);
  const title = agent.parent_id ? helperName(agent, g).toUpperCase()
    : agent.nickname?.toUpperCase() || g.task || agent.bot.toUpperCase();
  const body =
    `<div class="lg" data-refresh="${nextMinute}" data-act="back" data-agent="${esc(agent.id)}" style="--c:${sprite.color}">` +
    `<div class="lg-h"><span class="t-pet">${character(sprite, 20, g.face, "", false)}</span>` +
    `<div class="lg-id"><span class="lg-nm">${esc(title)}</span>` +
    `${parent ? `<span class="lg-of">${esc(parent.nickname || parent.bot)}</span>` : ""}</div>${collapsed}</div>${modelLine(agent)}` +
    `<div class="lg-sub${status.cls ? ` ${status.cls}` : ""}">${esc(plain(status.text))}</div>` +
    `<div class="lg-list">${rows}</div></div>`;
  const mid = !input.wide && pages > 1 ? logPager(page, pages) : "";
  return { mode: "v vlog", sections: { head: header("LOG", snap, input.now, mid), body, foot: footer(hint, "bot") } };
}

function sleepingView(snap: FeedSnapshot, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const { asleep } = splitBots(snap.summary!, input.now);
  const index = asleep.length ? input.device.index % asleep.length : 0;
  const start = Math.floor(index / 8) * 8;
  const cots = asleep.slice(start, start + 8)
    .map((bot, i) => {
      const lead = preview(bot);
      const sprite = face(bot, input.appearance.characters);
      const ago = lead.last_activity_at ? onTask(lead.last_activity_at, input.now) : null;
      const state = alertKind(lead) === "finished" ? "done" : displayState(lead);
      const line = state === "stopped" ? "Stopped" :
        ago == null ? "" : ago < 1 ? (state === "done" ? "done just now" : "idle now") : state === "done" ? `done ${idleAgo(ago)}` : `idle ${idleAgo(ago).replace(/ ago$/, "")}`;
      const badge = state === "done" ? alertHtml({ ...lead, attention: "finished" }, input.acked) : "";
      return (
        `<button type="button" class="vcot${start + i === index ? " sel" : ""}" data-id="${esc(lead.id)}" data-bot="${esc(bot.bot)}" data-tauri-drag-region="false" style="--c:${sprite.color}">` +
        `<div class="vcs"><i class="vpil"></i>${character(sprite, 32, "done", "", false)}<i class="zz z1">z</i><i class="zz z2">z</i>${badge}</div>` +
        `<div class="vblk"></div><div class="vcn one">${esc(bot.bot)}</div>${line ? `<div class="vci one">${esc(line)}</div>` : ""}</button>`
      );
    })
    .join("");
  return {
    mode: "v sleeping",
    sections: {
      head: header(`SLEEPING ${asleep.length}`, snap, input.now),
      body:
        `<div class="cots">${cots || `<div class="t2">Nobody is sleeping.</div>`}</div>` +
        `<div class="wake"><div class="one">Wakes on a new task, error or needs-you</div></div>`,
      foot: footer(hint, "sleeping"),
    },
  };
}

function friendsView(snap: FeedSnapshot, input: ScreenInput, hint: string): { mode: string; sections: Sections } {
  const body = `<div class="soon"><div class="t1">Friends are coming soon.</div></div>`;
  return {
    mode: "v friends",
    sections: {
      head: header("FRIENDS", snap, input.now),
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
        `<button type="button" class="vtile${id === shell ? " on" : ""}" data-shell-pick="${id}" data-tauri-drag-region="false">${miniEgg(id)}<span class="one">${esc(shellLabel(id))}</span></button>`,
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
      ? `<span class="set-pg one">${charPage > 0 ? "◂" : ""} ${charPage + 1}/${charPages} ${charPage + 1 < charPages ? "▸" : ""}</span>`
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
        `<span class="vcv">${on ? `<span class="ar">◂</span>` : ""}<span class="cvn one">${esc(characterLabel(key))}</span>${on ? `<span class="ar">▸</span>` : ""}<span class="vix one">${at + 1}/13</span></span></button>`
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
      head: header("SETTINGS", snap, input.now),
      body:
        `<div class="set-body">` +
        `<div class="vsl"><span>SHELL</span></div><div class="vtiles${index === 0 ? " sel" : ""}">${tiles}</div>` +
        `<div class="vsl"><span>CHARACTERS</span>${charPager}<em class="one">${POOL.length} to pick from</em></div><div class="vcrs">${rows}</div>` +
        `<div class="set-actions${social ? " social-actions" : ""}">${sharing}${social?.me ? '<button class="adv" data-social="logout">Sign Out</button>' : ""}<button type="button" class="adv${advancedOn ? " sel" : ""}" data-go="__advanced__" data-tauri-drag-region="false">Advanced…</button><button class="adv${ids[index] === "__demo__" ? " sel" : ""}" data-act="demo">${snap.demo ? "Exit Demo" : "Try Demo"}</button></div>` +
        `</div>`,
      foot: footer(hint, "settings"),
    },
  };
}

export function deviceView(snap: FeedSnapshot, input: ScreenInput): DeviceView {
  if (!PAGE_ORDER.includes(input.device.page)) input = { ...input, device: device() };
  const social = snap.demo ? undefined : input.social;
  if (social && (input.device.page === "friends" || input.device.notice === "github" || social.received)) {
    const { head, body, hint } = socialView(social, input.device.notice === "github");
    return { mode: "v friends social", sections: { head, body, foot: footer(hint, input.device.page) } };
  }
  const sharing = input.device.page === "settings" && settingsIds(snap)[input.device.index] === "__sharing__";
  const hint = sharing && social ? social.message || (social.me ? "Toggle sharing" : "Sign in")
    : selectionHint(input.device, controlContext(snap, input));
  if (input.device.page === "settings") return settingsView(snap, input, hint);
  if (input.device.page === "friends") return friendsView(snap, input, hint);
  const summary = snap.summary;
  if (input.device.log && summary) {
    const agent = summary.agents.find((item) => item.id === input.device.log);
    if (agent) return logView(snap, agent, input, hint);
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
  if (!summary) return { mode: "v empty", sections: { head: header("WORKING", snap, input.now), foot: footer(hint, "main") } };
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

export function setupView(index: number, error: string, computer: "Mac" | "PC" = "Mac"): Sections {
  const choices = [
    "Try Demo",
    `Watch on this ${computer}<small>Your agents run here</small>`,
    "Watch on another machine<small>Grok Bot's computer runs your agents</small>",
  ];
  return {
    head: `<div class="v-hd"><span class="v-t">WELCOME!</span></div>`,
    body: `<div class="vemp chooser" data-k="setup">
      <span class="setup-note">${esc(error || "Watch Codex or Claude Code sessions")}</span>
      ${choices.map((choice, i) => `<button class="adv${index === i ? " sel" : ""}" data-choice="${i}">${choice}</button>`).join("")}</div>`,
    foot: '<div class="v-ft">NEXT to move · HOME to choose</div>',
  };
}

export function updateHeader(version: string, installing: boolean): string {
  const actions = installing ? "Installing…" :
    '<button class="adv" data-update="yes">Yes</button><button class="adv" data-update="later">Later</button>';
  return `<div class="v-hd update" data-tauri-drag-region="false"><span class="one">Update to ${esc(version)}?</span>${actions}</div>`;
}

export function offlineView(snap: FeedSnapshot, stalled = false, local = false): Sections {
  const offline = snap.status === "offline";
  const sprite = spriteFor("Grokagatchi");
  const hint = offline
    ? `<div class="t2" data-k="down">${local ? esc(snap.error || "Local server offline") : "Is Tailscale on? Your bot's computer may be asleep. Retrying…"}</div>`
    : stalled && !local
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
    `<div class="bt"><button type="button" data-choice="1">Use local</button><button type="button" data-adv="reset">Reset</button><button type="button" data-adv="test">Test</button>` +
    `<button type="button" class="p" data-act="save">Save</button></div>` +
    `<div class="quitrow"><button type="button" data-act="quit">QUIT GROKAGATCHI</button></div></div></div>`
  );
}
