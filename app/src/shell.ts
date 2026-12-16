// Three shells around one LCD. A shell is an id, an SVG body, and color tokens.
// Lemon Pop is the default. The window is the shell's shape: 400×500.
// The 84×100 charm window contains a 72×92 drawing and its count.
import { ALERT, type AlertEvent } from "./alerts";
import { PAGE_ORDER } from "./machine";
import { character, visualOf } from "./states";
import { characterKey, spriteByKey, spriteFor, spriteSvg, type Sprite } from "./sprites";
import { alertKind, isBusy, preview, providerUsage, splitBots, type FeedSnapshot } from "./model";
import type { AgentState } from "./types.gen";

export interface ShellTokens {
  body: string;
  stroke: string;
  screen: string;
  bezel: string;
  button: string;
  buttonInk: string;
}

export interface LocalSettings {
  shell: string;
  characters: Record<string, string>;
  notifications: boolean;
  alert_sound: boolean;
}

export const DEFAULT_SHELL_ID = "lemon-pop";
export const SHELL_W = 400;
export const SHELL_H = 500;
export const CHARM_W = 84;
export const CHARM_H = 100;
export const CHARM_ART_W = 72;
export const CHARM_ART_H = 92;
export const LCD = { x: 70, y: 148, width: 260, height: 266 };

const EGG =
  "M200,40 C338,40 392,200 392,318 C392,430 306,494 200,494 C94,494 8,430 8,318 C8,200 62,40 200,40 Z";

interface Skin {
  id: string;
  label: string;
  grad: [string, string, string];
  rim: string;
  rimW: number;
  frame: string;
  frameHi: string;
  bezel: string;
  btn: string;
  btnHi: string;
  btnRim: string;
  ink: string;
  deco: "stars" | "pcb" | "dots";
  decoCol: string;
  nub: string;
  nubInk: string;
  glow: string | null;
}

const SKINS: Skin[] = [
  {
    id: "lemon-pop",
    label: "Lemon Pop",
    grad: ["#fff7a8", "#ffe84a", "#f2c200"],
    rim: "#d9a800",
    rimW: 2.5,
    frame: "#ff2e88",
    frameHi: "#ff7ab4",
    bezel: "#17171c",
    btn: "#ff2e88",
    btnHi: "#ffa6cf",
    btnRim: "#c8105f",
    ink: "#17171c",
    deco: "stars",
    decoCol: "#ff2e88",
    nub: "#17171c",
    nubInk: "#ffe84a",
    glow: null,
  },
  {
    id: "smoke",
    label: "Smoke",
    grad: ["rgba(74,76,92,.74)", "rgba(26,27,34,.82)", "rgba(10,10,14,.90)"],
    rim: "rgba(255,255,255,.42)",
    rimW: 1.5,
    frame: "#101015",
    frameHi: "#ff2bd6",
    bezel: "#07070a",
    btn: "#ff2bd6",
    btnHi: "#ffb3f1",
    btnRim: "#a3108a",
    ink: "#f4f1e8",
    deco: "pcb",
    decoCol: "rgba(0,240,255,.30)",
    nub: "rgba(255,255,255,.14)",
    nubInk: "#f4f1e8",
    glow: "#ff2bd6",
  },
  {
    id: "bubble",
    label: "Pearl",
    grad: ["#ffb3d6", "#ff6fb5", "#ef3f95"],
    rim: "#d22c7d",
    rimW: 2.5,
    frame: "#f7f4ee",
    frameHi: "#ffffff",
    bezel: "#17171c",
    btn: "#ffe14a",
    btnHi: "#fff6b5",
    btnRim: "#d9a400",
    ink: "#17171c",
    deco: "dots",
    decoCol: "rgba(255,255,255,.55)",
    nub: "#ffffff",
    nubInk: "#17171c",
    glow: null,
  },
];

export const SHELL_IDS = SKINS.map((skin) => skin.id);

export function shellLabel(id: string): string {
  return SKINS.find((skin) => skin.id === id)?.label ?? "Lemon Pop";
}

export function cycleShell(id: string, dir: 1 | -1): string {
  const at = Math.max(0, SHELL_IDS.indexOf(id));
  return SHELL_IDS[(at + dir + SHELL_IDS.length) % SHELL_IDS.length];
}

export function resolveShell(id: string | undefined): Skin {
  return SKINS.find((skin) => skin.id === id) ?? SKINS[0];
}

/** A 16×20 egg for the Settings shell row. */
export function miniEgg(id: string): string {
  const skin = resolveShell(id);
  const gid = `me${skin.id.replace(/[^a-z]/g, "")}`;
  return (
    `<svg class="megg" width="16" height="20" viewBox="0 0 400 500" aria-hidden="true">` +
    `<defs><radialGradient id="${gid}" cx="38%" cy="30%" r="80%">` +
    `<stop offset="0" stop-color="${skin.grad[0]}"/><stop offset=".45" stop-color="${skin.grad[1]}"/><stop offset="1" stop-color="${skin.grad[2]}"/>` +
    `</radialGradient></defs>` +
    `<path d="${EGG}" fill="url(#${gid})" stroke="${skin.rim}" stroke-width="14"/>` +
    `<rect x="74" y="150" width="252" height="190" rx="40" fill="${skin.frame}"/>` +
    `<rect x="100" y="176" width="200" height="138" rx="14" fill="#07080c"/>` +
    `<circle cx="130" cy="408" r="22" fill="${skin.btn}"/>` +
    `<circle cx="200" cy="420" r="22" fill="${skin.btn}"/>` +
    `<circle cx="270" cy="408" r="22" fill="${skin.btn}"/></svg>`
  );
}

const GRIP =
  `<svg width="14" height="14" viewBox="0 0 7 7" shape-rendering="crispEdges" aria-hidden="true">` +
  `<g fill="#a9b1c2"><rect x="6" y="0" width="1" height="1"/><rect x="4" y="2" width="1" height="1"/>` +
  `<rect x="6" y="2" width="1" height="1"/><rect x="2" y="4" width="1" height="1"/><rect x="4" y="4" width="1" height="1"/>` +
  `<rect x="6" y="4" width="1" height="1"/><rect x="0" y="6" width="1" height="1"/><rect x="2" y="6" width="1" height="1"/>` +
  `<rect x="4" y="6" width="1" height="1"/><rect x="6" y="6" width="1" height="1"/></g></svg>`;

function deco(skin: Skin): string {
  const c = skin.decoCol;
  if (skin.deco === "stars") {
    return [[62, 250, 1], [36, 330, 0.8], [358, 262, 1], [336, 350, 0.8], [112, 104, 0.7], [292, 96, 0.6], [52, 430, 0.7], [346, 430, 0.7]]
      .map(
        ([x, y, s]) =>
          `<g transform="translate(${x},${y}) scale(${s})" fill="${c}"><rect x="-1.5" y="-6" width="3" height="12"/><rect x="-6" y="-1.5" width="12" height="3"/><rect x="-3" y="-3" width="6" height="6"/></g>`,
      )
      .join("");
  }
  if (skin.deco === "pcb") {
    const traces =
      '<g fill="none" stroke="' + c + '" stroke-width="1.2">' +
      '<path d="M30,300 H48 V250 H64"/><path d="M370,300 H352 V240 H336"/>' +
      '<path d="M34,392 H52 V420"/><path d="M366,392 H348 V420"/>' +
      '<path d="M84,196 L104,176 H138"/><path d="M316,196 L296,176 H262"/></g>';
    const vias = [[30, 300], [370, 300], [34, 392], [366, 392], [84, 196], [316, 196]]
      .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2.6" fill="none" stroke="${c}" stroke-width="1.2"/>`)
      .join("");
    const screws = [[84, 456], [316, 456]]
      .map(
        ([x, y]) =>
          `<g><circle cx="${x}" cy="${y}" r="5" fill="rgba(255,255,255,.10)" stroke="rgba(255,255,255,.35)"/><path d="M${x - 3},${y} H${x + 3} M${x},${y - 3} V${y + 3}" stroke="rgba(255,255,255,.45)"/></g>`,
      )
      .join("");
    return traces + vias + screws;
  }
  return [[52, 262], [32, 336], [356, 272], [344, 346], [106, 106], [296, 100], [56, 440], [344, 440], [76, 300], [326, 305]]
    .map(
      ([x, y]) =>
        `<rect x="${x - 2}" y="${y - 2}" width="4" height="4" fill="${c}"/><rect x="${x - 5}" y="${y - 0.5}" width="10" height="1" fill="${c}"/>`,
    )
    .join("");
}

function shellSvg(skin: Skin): string {
  const id = skin.id.replace(/[^a-z]/g, "");
  const glow = skin.glow
    ? `<path d="${EGG}" fill="none" stroke="${skin.glow}" stroke-opacity=".55" stroke-width="2" filter="url(#gl${id})"/>`
    : "";
  const fx = LCD.x - 18;
  const fy = LCD.y - 18;
  const fw = LCD.width + 36;
  const fh = LCD.height + 36;
  // Centers. The words sit inside the caps; arrows don't fit at this size.
  const buttons: { id: string; label: string; x: number; y: number }[] = [
    { id: "back", label: "BACK", x: 132, y: 452 },
    { id: "home", label: "HOME", x: 200, y: 466 },
    { id: "page", label: "NEXT", x: 268, y: 452 },
  ];
  const btns = buttons
    .map(({ id: which, label, x, y }) => {
      const cap =
        `<g class="btn ${which}"><circle cx="${x}" cy="${y + 2.5}" r="18" fill="rgba(0,0,0,.28)"/>` +
        `<circle cx="${x}" cy="${y}" r="18" fill="url(#bt${id})" stroke="${skin.btnRim}" stroke-width="1.5"/>` +
        `<ellipse cx="${x - 6}" cy="${y - 8}" rx="7" ry="3.2" fill="#fff" fill-opacity=".55"/>`;
      const text = `<text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" alignment-baseline="middle" textLength="34" lengthAdjust="spacing" class="cap" fill="#17171c">${label}</text>`;
      return `${cap}${text}</g>`;
    })
    .join("");
  return (
    `<defs><radialGradient id="sg${id}" cx="38%" cy="30%" r="80%">` +
    `<stop offset="0" stop-color="${skin.grad[0]}"/><stop offset=".55" stop-color="${skin.grad[1]}"/><stop offset="1" stop-color="${skin.grad[2]}"/>` +
    `</radialGradient><radialGradient id="bt${id}" cx="40%" cy="35%" r="70%">` +
    `<stop offset="0" stop-color="${skin.btnHi}"/><stop offset=".6" stop-color="${skin.btn}"/><stop offset="1" stop-color="${skin.btnRim}"/>` +
    `</radialGradient><radialGradient id="es${id}" cx="42%" cy="38%" r="62%">` +
    `<stop offset=".72" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".16"/></radialGradient>` +
    `<filter id="gl${id}" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="3"/></filter></defs>` +
    `<path class="body" d="${EGG}" fill="url(#sg${id})" stroke="${skin.rim}" stroke-width="${skin.rimW}"/>${glow}` +
    `<path d="${EGG}" fill="url(#es${id})"/>` +
    `<path d="M110,92 C150,62 210,58 250,66" fill="none" stroke="#fff" stroke-opacity=".5" stroke-width="7" stroke-linecap="round"/>` +
    deco(skin) +
    `<text x="200" y="122" text-anchor="middle" class="brand" fill="${skin.ink}">GROKAGATCHI</text>` +
    `<g class="nub"><circle cx="310" cy="118" r="10" fill="${skin.nub}"/><rect x="305" y="117" width="10" height="2.4" fill="${skin.nubInk}"/></g>` +
    `<g class="ring"><circle cx="200" cy="20" r="13" fill="none" stroke="#c9ccd6" stroke-width="5"/>` +
    `<circle cx="200" cy="20" r="13" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="1.2" stroke-dasharray="6 30"/>` +
    `<rect x="191" y="31" width="18" height="12" rx="3" fill="${skin.rim}"/></g>` +
    `<rect x="${fx}" y="${fy}" width="${fw}" height="${fh}" rx="44" fill="${skin.frame}"/>` +
    `<rect x="${fx + 1.5}" y="${fy + 1.5}" width="${fw - 3}" height="${fh - 3}" rx="42.5" fill="none" stroke="${skin.frameHi}" stroke-opacity=".7" stroke-width="1.5"/>` +
    `<rect class="egg-screen" x="${LCD.x}" y="${LCD.y}" width="${LCD.width}" height="${LCD.height}" rx="8" fill="#07080c"/>` +
    btns
  );
}

function charmSvg(skin: Skin): string {
  const id = skin.id.replace(/[^a-z]/g, "");
  const egg = "M36,14 C58,14 68,40 68,58 C68,76 54,86 36,86 C18,86 4,76 4,58 C4,40 14,14 36,14 Z";
  return (
    `<defs><radialGradient id="cg${id}" cx="38%" cy="30%" r="80%">` +
    `<stop offset="0" stop-color="${skin.grad[0]}"/><stop offset=".55" stop-color="${skin.grad[1]}"/><stop offset="1" stop-color="${skin.grad[2]}"/>` +
    `</radialGradient></defs>` +
    `<circle cx="36" cy="7" r="5" fill="none" stroke="#c9ccd6" stroke-width="2.5"/>` +
    `<rect x="32" y="10" width="8" height="6" rx="2" fill="${skin.rim}"/>` +
    `<path d="${egg}" fill="url(#cg${id})" stroke="${skin.rim}" stroke-width="1.5"/>` +
    `<rect x="14" y="36" width="44" height="38" rx="9" fill="${skin.frame}" stroke="${skin.frameHi}" stroke-opacity=".8" stroke-width="1"/>` +
    `<rect x="18" y="40" width="36" height="30" rx="5" fill="#07080c"/>` +
    `<path d="M22,26 C30,20 42,20 48,22" stroke="#fff" stroke-opacity=".5" stroke-width="3" fill="none" stroke-linecap="round"/>`
  );
}

export function paintTokens(skin: Skin) {
  const root = document.documentElement;
  root.style.setProperty("--shell-body", skin.grad[1]);
  root.style.setProperty("--shell-stroke", skin.rim);
  root.style.setProperty("--shell-screen", "#07080c");
  root.style.setProperty("--shell-bezel", skin.bezel);
  root.style.setProperty("--shell-button", skin.btn);
  root.style.setProperty("--shell-button-ink", skin.ink);
  root.style.setProperty("--kc", skin.btn);
  root.style.setProperty("--frame", skin.id === "smoke" ? "#ff2bd6" : skin.id === "bubble" ? "#ffe14a" : "#ff2e88");
  root.style.setProperty("--lcd-x", `${LCD.x}px`);
  root.style.setProperty("--lcd-y", `${LCD.y}px`);
  root.style.setProperty("--lcd-w", `${LCD.width}px`);
  root.style.setProperty("--lcd-h", `${LCD.height}px`);
  root.style.setProperty("--shell-w", `${SHELL_W}px`);
  root.style.setProperty("--shell-h", `${SHELL_H}px`);
}

const HITS = [
  { act: "back", label: "Back", x: 114, y: 434 },
  { act: "home", label: "Home", x: 182, y: 448 },
  { act: "page", label: "Next page", x: 250, y: 434 },
  { act: "collapse", label: "Minimize to charm", x: 300, y: 108, small: true },
  { act: "collapse", label: "Minimize to charm", x: 187, y: 7, small: true },
];

function charmPips(lit: number) {
  return Array.from({ length: 8 }, (_, i) => `<i class="${i < lit ? "on" : ""}"></i>`).join("");
}

function reactionFace(key: string, kind: AlertEvent["kind"]) {
  return spriteSvg(spriteByKey(key)!, 18, ALERT[kind].face);
}

function charmArt(shell: string) {
  return `<svg class="charm-egg" viewBox="0 0 72 92" aria-hidden="true">${charmSvg(resolveShell(shell))}</svg>
        <span class="charm-face"></span>
        <span class="c-pel">${charmPips(0)}</span>
        <span class="charm-badge c-n" data-badge>0</span>
        <span class="charm-ask"></span>`;
}

/**
 * Draw `shell` into the device. A second call swaps the drawing and leaves `#app`.
 */
export function installShell(device: HTMLElement, id: string = DEFAULT_SHELL_ID) {
  const skin = resolveShell(id);
  paintTokens(skin);
  let host = device.querySelector<HTMLElement>("#shell");
  if (!host) {
    device.insertAdjacentHTML(
      "beforeend",
      `<div id="shell" class="shell" data-tauri-drag-region="deep">
        <svg class="egg" viewBox="0 0 400 500" aria-hidden="true"></svg>
        <div class="lcd" data-region="lcd" data-tauri-drag-region="false"><main id="app" class="screen"></main><i class="scan"></i></div>
        <div class="slot"></div>
        <div id="inline-alert" data-tauri-drag-region="false"></div>
        <div class="sohint">double-click to return</div>
      </div>`,
    );
    host = device.querySelector<HTMLElement>("#shell");
  }
  if (!device.querySelector("#charm")) {
    device.insertAdjacentHTML(
      "beforeend",
      `<button type="button" id="charm" class="charm" data-shell="charm" data-act="expand" hidden>
        ${charmArt(id)}
      </button>`,
    );
  }
  if (!host) return;
  host.dataset.pages = PAGE_ORDER.join(" ");
  host.dataset.shell = skin.id;
  if (!device.querySelector(".grip")) {
    device.insertAdjacentHTML(
      "beforeend",
      `<button type="button" class="grip se sogrip" data-corner="se" data-tauri-drag-region="false" aria-label="Resize">${GRIP}</button><div class="sztip" hidden></div>`,
    );
  }
  paintSurface(host, document.body.dataset.surface === "screen");
  const charm = device.querySelector(".charm-egg");
  if (charm) charm.innerHTML = charmSvg(skin);
}

export function paintSurface(host: HTMLElement, screen: boolean) {
  const svg = host.querySelector(".egg");
  if (svg) svg.innerHTML = screen ? "" : shellSvg(resolveShell(host.dataset.shell));
  const slot = host.querySelector(".slot");
  if (slot) {
    slot.innerHTML = HITS.map((hit) => {
      if (screen) {
        if (hit.act === "collapse") return "";
        return `<button type="button" class="hit" data-act="${hit.act}" data-tauri-drag-region="false" aria-label="${hit.label}">${hit.act === "page" ? "Next" : hit.label}</button>`;
      }
      const size = hit.small ? 22 : 36;
      return `<button type="button" class="hit" data-act="${hit.act}" data-tauri-drag-region="false" aria-label="${hit.label}" style="left:${hit.x}px;top:${hit.y}px;width:${size}px;height:${size}px"></button>`;
    }).join("");
  }
}

export interface CharmFace {
  sprite: Sprite;
  state: AgentState | "worried";
  count: number;
  sleeping: number;
  left: number | null;
  needsYou: number;
  errors: number;
}

export function busiest(snap: FeedSnapshot | undefined, characters: Record<string, string>, now = Date.now()): CharmFace {
  const summary = snap?.summary;
  const empty: CharmFace = { sprite: spriteFor("Grokagatchi"), state: "idle", count: 0, sleeping: 0, left: null, needsYou: 0, errors: 0 };
  if (!summary) return empty;
  const { awake, asleep, working } = splitBots(summary, now);
  const leads = awake.map(bot => preview(bot, true));
  const face = leads.sort((a, b) => Number(isBusy(b)) - Number(isBusy(a)) || b.last_activity_ms - a.last_activity_ms)[0]
    ?? (asleep.length ? preview(asleep[0]) : undefined);
  const codex = providerUsage(summary, now).find(row => row.provider === "codex");
  const key = face ? characterKey(face.bot, characters) : "";
  const base = (key && spriteByKey(key)) || spriteFor("Grokagatchi");
  return {
    sprite: base,
    state: face ? visualOf(face, now) : "idle",
    count: working,
    sleeping: asleep.length,
    left: codex?.leftPercent ?? null,
    needsYou: leads.filter(agent => alertKind(agent) === "needs_you").length,
    errors: leads.filter(agent => alertKind(agent) === "error").length,
  };
}

export function paintCharm(snap: FeedSnapshot | undefined, characters: Record<string, string> = {}, now = Date.now(), pending?: AlertEvent, total = 0, enabled = true) {
  const face = document.querySelector(".charm-face");
  const badge = document.querySelector("[data-badge]");
  const pips = document.querySelector(".c-pel");
  const ask = document.querySelector(".charm-ask");
  const charm = document.querySelector<HTMLElement>("#charm");
  if (!face || !badge || !pips || !ask || !charm) return;
  const busy = busiest(snap, characters, now);
  charm.classList.toggle("ping", !!pending);
  const reaction = pending && ALERT[pending.kind];
  charm.style.setProperty("--ac", reaction?.color ?? "");
  const html = pending && reaction
    ? reactionFace(characterKey(pending.bot, characters), pending.kind)
    : character(busy.sprite, 18, busy.state, "", false);
  if (face.innerHTML !== html) face.innerHTML = html;
  const count = String(pending ? total : busy.count);
  if (badge.textContent !== count) badge.textContent = count;
  const lit = busy.left == null ? 0 : Math.round((8 * busy.left) / 100);
  const pip = charmPips(lit);
  if (pips.innerHTML !== pip) pips.innerHTML = pip;
  ask.innerHTML = !enabled || pending ? "" : busy.needsYou
    ? `<span class="c-mark ask" role="img" aria-label="Needs you">?</span>`
    : busy.errors
      ? `<span class="c-mark err" role="img" aria-label="Error">!</span>`
      : "";
  const left = busy.left == null ? "" : `${busy.left}% left`;
  const needs = enabled && busy.needsYou ? `${busy.needsYou} needs you` : "";
  charm.title = pending ? pending.sentence : [`${busy.count} working`, needs, left].filter(Boolean).join(" · ");
}
