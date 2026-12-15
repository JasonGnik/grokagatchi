// One table drives the three buttons, the keys, and the footer line.
// BACK pops one screen or moves to the previous enabled page. HOME opens the highlighted Main tile or returns to Main.
// NEXT PAGE cycles Main, Sleeping, Friends, and Settings, and turns a
// multi-page grid or log first. Within a session it scrolls and wraps. Arrows move the selection. Enter, Space,
// and a click open or change it. Esc and Backspace are BACK.
// Cmd+Plus, Cmd+Minus, and Cmd+0 resize. The footer is one line about the selection.

import { FRIENDS_ENABLED } from "./friends";
import { gridFor, pageCount, sheetOf } from "./layout";

const ALL_PAGES = ["main", "sleeping", "friends", "settings"] as const;
export type Page = (typeof ALL_PAGES)[number];
export const PAGE_ORDER: readonly Page[] = ALL_PAGES.filter(page => page !== "friends" || FRIENDS_ENABLED);

export const SCALE_MIN = 0.6;
export const SCALE_MAX = 2;
export const SCALE_STEP = 0.05;

export type Notice = "github" | "advanced";

/** The page is the root. Each opened screen links to its exact opener, including selection. */
interface Navigation {
  page: Page;
  parent?: Device;
}

export interface Device extends Navigation {
  index: number;
  drill: string | null;
  /** Bot name and selected feed ID survive changes in the visible rows. */
  bot?: string;
  selected?: string;
  helper?: string;
  panel?: "history" | "agent";
  offset?: number;
  row: number;
  /** Agent whose activity log is open. Null on every other screen. */
  log: string | null;
  /** Zero-based page of that activity. Screen-only stays on 0. */
  logPage: number;
  notice: Notice | null;
}

export type Control =
  | "back"
  | "home"
  | "page"
  | "open"
  | "left"
  | "right"
  | "up"
  | "down"
  | "bigger"
  | "smaller"
  | "reset-size";

export interface ControlRow {
  id: Control;
  /** `event.key` values. Size rows also require Cmd or Ctrl. */
  keys: readonly string[];
  /** The hardware button, when this control has one. */
  button?: "back" | "home" | "page";
  /** Printed on or under that cap. */
  label?: string;
  command?: boolean;
}

/** Buttons, keys, and the words on the caps. Hints are derived from the same controls. */
export const CONTROLS: readonly ControlRow[] = [
  { id: "back", keys: ["Escape", "Backspace"], button: "back", label: "BACK" },
  { id: "home", keys: [], button: "home", label: "HOME" },
  { id: "page", keys: [], button: "page", label: "NEXT" },
  { id: "open", keys: ["Enter", " "] },
  { id: "left", keys: ["ArrowLeft"] },
  { id: "right", keys: ["ArrowRight"] },
  { id: "up", keys: ["ArrowUp"] },
  { id: "down", keys: ["ArrowDown"] },
  { id: "bigger", keys: ["=", "+", "Equal"], command: true },
  { id: "smaller", keys: ["-", "_", "Minus"], command: true },
  { id: "reset-size", keys: ["0"], command: true },
];

export interface ActionContext {
  ids: string[];
  signedOut: boolean;
  isLive: (id: string) => boolean;
  nameOf: (id: string) => string;
  /** What Enter does to the selected settings row, before the footer prefixes it. */
  settingsVerb: string;
  paged: boolean;
  rows: string[];
  logPages: number;
  maxOffset: number;
  nextOffset: number;
  /** First row of each selectable subagent in the scrolling session. */
  helperOffsets: number[];
  helpers: string[];
  rowName: (id: string) => string;
}

export interface Step {
  device: Device;
  /** Settings values only. +1 is Enter or ArrowRight, -1 is ArrowLeft. */
  edit: 1 | -1 | null;
  advanced: boolean;
  sharing?: boolean;
  /** Cmd+/- / Cmd+0 resize. 0 is 100%. */
  size: 1 | -1 | 0 | null;
}

const noop = (device: Device): Step => ({ device, edit: null, advanced: false, size: null });

function done(device: Device, extra: Partial<Step> = {}): Step {
  return { device, edit: null, advanced: false, size: null, ...extra };
}

export function device(): Device {
  return jumpPage("main");
}

export function jumpPage(page: Page): Device {
  if (!PAGE_ORDER.includes(page)) page = "main";
  return { page, index: 0, drill: null, row: 0, log: null, logPage: 0, notice: null };
}

export function canGoBack(device: Device): boolean {
  return !!device.parent || PAGE_ORDER.indexOf(device.page) > 0;
}

function wrap(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

function slide(index: number, count: number, dir: number): number {
  if (count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, index + dir));
}

export function goBack(current: Device): Device {
  if (current.parent) return current.parent;
  const previous = PAGE_ORDER.indexOf(current.page) - 1;
  return previous < 0 ? current : jumpPage(PAGE_ORDER[previous]);
}

function push(current: Device, changes: Partial<Device>): Device {
  return { ...current, ...changes, parent: current };
}

export function openSession(current: Device, selected: string): Device {
  return push(current, { selected, panel: "agent", row: 0, helper: undefined, offset: 0 });
}

export function openLog(current: Device, log: string): Device {
  return push(current, { log, logPage: 0 });
}

export function openInlineAdvanced(current: Device): Device {
  return push(current, { notice: "advanced" });
}

/** Live and History toggle between two panels. Returning to the entry panel closes the detour. */
function switchPanel(current: Device): Device {
  if (current.parent?.drill) return current.parent;
  return push(current, {
    panel: current.panel === "history" ? undefined : "history",
    row: 0, helper: undefined, selected: undefined,
  });
}

export function botHistory(current: Device): Device {
  while (current.parent && (current.panel === "agent" || current.log)) {
    current = current.parent;
  }
  return current.panel === "history" ? current : switchPanel(current);
}

/** Cmd+/- step, or 100% on Cmd+0. */
export function stepScale(scale: number, dir: 1 | -1 | 0): number {
  if (dir === 0) return 1;
  const next = scale + dir * SCALE_STEP;
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, Math.round(next * 100) / 100));
}

/** The one footer line. Empty when Enter would do nothing. */
export function selectionHint(device: Device, ctx: ActionContext): string {
  if (device.log) return "";
  if (device.helper) return `Enter: open ${ctx.rowName(device.helper)}`;
  if (device.panel === "agent") return ctx.maxOffset ? "Enter: log · NEXT: scroll" : "Enter: log";
  if (device.panel === "history") return ctx.rows.length ? "Enter: agent · NEXT: live" : "NEXT: live";
  if (device.drill) return ctx.rows.length ? "Enter: agent · NEXT: history" : "NEXT: history";
  if (device.page === "main") {
    const id = ctx.ids[device.index];
    return id && !device.notice ? `Click or Enter: ${ctx.nameOf(id) || "bot"}` : "";
  }
  const verb = openVerb(device, ctx);
  if (!verb) return "";
  if (verb.length > 23) return device.page === "settings" ? "Enter to change shell" : "Enter or click to open";
  return `Enter or click: ${verb}`;
}

function openVerb(device: Device, ctx: ActionContext): string {
  if (device.notice) return "";
  if (device.page === "friends") return "";
  if (device.page === "settings") {
    const verb = ctx.settingsVerb.trim();
    return verb ? verb.charAt(0).toLowerCase() + verb.slice(1) : "";
  }
  if (device.page === "sleeping") {
    const id = ctx.ids[device.index];
    if (!id) return "";
    return `open ${ctx.nameOf(id) || "bot"}`;
  }
  return "";
}

export interface KeyEvent {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/** The control for this key, if the table has one. Size keys need Cmd or Ctrl. */
export function controlFor(event: KeyEvent): Control | null {
  if (event.altKey) return null;
  if (event.metaKey || event.ctrlKey) {
    const row = CONTROLS.find((item) => item.command && item.keys.includes(event.key));
    return row ? row.id : null;
  }
  const row = CONTROLS.find((item) => !item.command && item.keys.includes(event.key));
  return row ? row.id : null;
}

/** Run one control. Scale controls report a direction and leave the screen where it is. */
export function applyControl(device: Device, control: Control, ctx: ActionContext): Step {
  if (control === "bigger") return done(device, { size: 1 });
  if (control === "smaller") return done(device, { size: -1 });
  if (control === "reset-size") return done(device, { size: 0 });
  if (control === "home") {
    const onGrid = device.page === "main" && !device.drill && !device.log && !device.notice;
    return onGrid ? openSelection(device, ctx) : done(jumpPage("main"));
  }
  if (control === "back") return done(goBack(device));
  // A shorter feed can leave the stored page past the end. Follow the page shown by logView.
  if (device.log && device.logPage >= ctx.logPages) {
    device = { ...device, logPage: wrap(device.logPage, ctx.logPages) };
  }
  if (control === "page") return turn(device, ctx);
  if (control === "open") return openSelection(device, ctx);
  if (control === "left" || control === "right" || control === "up" || control === "down") return move(device, control, ctx);
  return noop(device);
}

function nextAppPage(page: Page): Page {
  return PAGE_ORDER[wrap(PAGE_ORDER.indexOf(page) + 1, PAGE_ORDER.length)];
}

/** List pages first. After the last sheet or activity page, the enabled pages cycle. */
function turn(device: Device, ctx: ActionContext): Step {
  if (device.log && ctx.logPages > 1 && device.logPage < ctx.logPages - 1) {
    return done({ ...device, logPage: device.logPage + 1 });
  }
  if (device.drill && !device.log) {
    if (device.panel === "agent") return done({ ...device, helper: undefined, offset: ctx.nextOffset });
    return done(switchPanel(device));
  }
  if (!device.log && !device.drill && !device.notice && device.page === "main" && ctx.paged) {
    const count = ctx.ids.length;
    const pages = pageCount(count);
    const sheet = sheetOf(device.index, count);
    if (sheet < pages - 1) {
      return done({ ...device, index: (sheet + 1) * gridFor(count).pageSize });
    }
  }
  return done(jumpPage(nextAppPage(device.page)));
}

function openSelection(device: Device, ctx: ActionContext): Step {
  if (device.log) return noop(device);
  if (device.notice) return done(device, { sharing: device.notice === "github" });
  if (device.drill) {
    if (device.helper) return done(openSession(device, device.helper));
    const id = device.panel === "agent" ? device.selected : ctx.rows[device.row];
    if (!id) return noop(device);
    if (device.panel === "agent") return done(openLog(device, id));
    return done(openSession(device, id));
  }
  if (device.page === "friends") return ctx.signedOut ? done(push(device, { notice: "github" })) : noop(device);
  if (device.page === "settings") return changeSettings(device, ctx, 1);
  const id = ctx.ids[device.index];
  if (!id) return noop(device);
  return done(openBot(device, id, ctx.nameOf(id), device.page === "sleeping" && !ctx.isLive(id)));
}

function changeSettings(device: Device, ctx: ActionContext, dir: 1 | -1): Step {
  const id = ctx.ids[device.index] ?? "";
  if (id === "__sharing__") return ctx.signedOut ? done(push(device, { notice: "github" })) : done(device, { sharing: true });
  if (id === "__advanced__") return dir > 0 ? done(device, { advanced: true }) : noop(device);
  if (!id) return noop(device);
  return done(device, { edit: dir });
}

function move(device: Device, control: "left" | "right" | "up" | "down", ctx: ActionContext): Step {
  if (device.notice) return noop(device);
  if (device.log) {
    if (control === "down") return done(stepActivity(device, 1, ctx.logPages));
    if (control === "up") return done(stepActivity(device, -1, ctx.logPages));
    return noop(device);
  }
  if (device.drill) {
    if (control !== "up" && control !== "down") return noop(device);
    const dir = control === "down" ? 1 : -1;
    if (!device.panel && device.row === ctx.rows.length - 1 && ctx.helpers.length) {
      const index = ctx.helpers.indexOf(device.helper ?? "");
      if (dir > 0 || index >= 0) return done({ ...device, helper: ctx.helpers[Math.min(index + dir, ctx.helpers.length - 1)] });
    }
    if (device.panel === "agent") {
      const current = Math.min(device.offset ?? 0, ctx.maxOffset);
      const selected = ctx.helpers.indexOf(device.helper ?? "");
      // A short tail can fit multiple selectable rows at the same final offset.
      const adjacent = selected + dir;
      if (selected >= 0 && ctx.helpers[adjacent]) {
        const target = ctx.helperOffsets[adjacent];
        return done({ ...device, offset: dir < 0 ? Math.min(current, target) : target, helper: ctx.helpers[adjacent] });
      }
      const offset = slide(current, ctx.maxOffset + 1, dir);
      if (offset === current && selected >= 0) return noop(device);
      // Hover can select the final child before it reaches the top of the window.
      if (dir > 0 && selected >= 0 && offset <= ctx.helperOffsets[selected]) return done({ ...device, offset });
      const index = dir > 0 ? ctx.helperOffsets.indexOf(offset) : ctx.helperOffsets.lastIndexOf(offset);
      return done({ ...device, offset, helper: ctx.helpers[index] });
    }
    return done(selectRow(device, slide(device.row, ctx.rows.length, dir), ctx.rows));
  }
  if (device.page === "settings") return moveSettings(device, control, ctx);
  if (device.page === "sleeping") {
    if (control !== "up" && control !== "down") return noop(device);
    return done({ ...device, index: slide(device.index, ctx.ids.length, control === "down" ? 1 : -1) });
  }
  if (device.page !== "main") return noop(device);
  const dx = control === "left" ? -1 : control === "right" ? 1 : 0;
  const dy = control === "up" ? -1 : control === "down" ? 1 : 0;
  return done(moveMain(device, ctx, dx, dy));
}

function moveSettings(device: Device, control: "left" | "right" | "up" | "down", ctx: ActionContext): Step {
  if (control === "up" || control === "down") {
    return done({ ...device, index: slide(device.index, ctx.ids.length, control === "down" ? 1 : -1) });
  }
  return changeSettings(device, ctx, control === "right" ? 1 : -1);
}

function stepActivity(device: Device, dir: 1 | -1, pages: number): Device {
  if (!device.log || pages <= 1) return device;
  const next = device.logPage + dir;
  if (next < 0 || next >= pages) return device;
  return { ...device, logPage: next };
}

/** The tile you land on by moving one cell. Edges stay put. A stack of three treats the last tile as a full row. */
export function cellAt(index: number, columns: number, dx: number, dy: number, count: number): number {
  if (count <= 1 || columns <= 0) return Math.max(0, index);
  if (count === 3 && columns === 2) {
    if (index >= 2) return dy < 0 ? 0 : 2;
    if (dy > 0) return 2;
    return Math.max(0, Math.min(1, index + dx));
  }
  const col = index % columns;
  const row = Math.floor(index / columns);
  const nextCol = col + dx;
  const nextRow = row + dy;
  if (nextCol < 0 || nextCol >= columns || nextRow < 0) return index;
  const next = nextRow * columns + nextCol;
  if (next >= count) return index;
  return next;
}

function moveMain(device: Device, ctx: ActionContext, dx: number, dy: number): Device {
  const count = ctx.ids.length;
  const grid = gridFor(count);
  if (count >= 10) {
    const start = sheetOf(device.index, count) * grid.pageSize;
    const visible = Math.min(grid.pageSize, count - start);
    const local = cellAt(device.index - start, grid.columns, dx, dy, visible);
    return { ...device, index: start + local };
  }
  return { ...device, index: cellAt(device.index, grid.columns, dx, dy, count) };
}

export function openBot(device: Device, id: string, bot: string, history: boolean): Device {
  return push(device, { drill: id, bot, selected: id, panel: history ? "history" : undefined });
}

export function selectRow(device: Device, row: number, rows: string[]): Device {
  return { ...device, row, helper: undefined, selected: rows[row], log: null, logPage: 0 };
}

export function turnLog(device: Device, dir: 1 | -1, pages: number): Device {
  if (!device.log || pages <= 1) return device;
  return { ...device, logPage: wrap(device.logPage + dir, pages) };
}

export function turnSheet(device: Device, dir: 1 | -1, count: number): Device {
  const pages = pageCount(count);
  if (pages === 1) return device;
  const sheet = wrap(sheetOf(device.index, count) + dir, pages);
  return { ...device, index: sheet * gridFor(count).pageSize, drill: null };
}
