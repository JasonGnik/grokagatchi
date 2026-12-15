// Pixel characters. The six originals are the playground catalog; the seven new ones
// (Scout, Planner, Painter, Cog, Chat, Coin, Radio) are the Tamagotchi pool. Both are
// copied into sprites.json. SVG structure matches gen_playground.py so playground.css applies.
import spec from "./sprites.json";
import type { AgentState } from "./types.gen";

type Grid = string[];
type Eye = [number, number];

export interface Sprite {
  key: string;
  color: string;
  dark: string;
  eyes: Eye[];
  eyeStyle: "light" | "dark";
  body: Grid;
  legsA: Grid;
  legsB: Grid;
  /** Legs are a thruster: hidden while asleep, flicker while hovering. */
  hover: boolean;
  /** Draws ticking clock hands on the face. */
  clock: boolean;
}

// Not in sprites.json: behaviour flags from gen_playground.py's BOTS table.
const EXTRAS: Record<string, Partial<Sprite>> = { dyson: { hover: true }, kc: { clock: true } };

// Fallback for bots without preset sprites; coloured by a hash of the bot name.
const GENERIC = {
  eyes: [[3, 3], [7, 3]] as Eye[],
  body: [
    ".....WW.....",
    ".....DD.....",
    ".BBBBBBBBBB.",
    ".BBBBBBBBBB.",
    ".BBBBBBBBBB.",
    ".BBBBBBBBBB.",
    ".BBBBBBBBBB.",
    ".BDDDDDDDDB.",
    ".BBBBBBBBBB.",
    ".DDDDDDDDDD.",
  ],
  legsA: ["...DD..DD...", "...DD..DD..."],
  legsB: ["...DD..DD...", "..DD....DD.."],
};

type BotSpec = (typeof spec.bots)[keyof typeof spec.bots];

function build(key: string, b: BotSpec): Sprite {
  return {
    key,
    color: b.color,
    dark: b.dark,
    eyes: b.eyes as Eye[],
    eyeStyle: b.eye_style as Sprite["eyeStyle"],
    body: b.body,
    legsA: b.legs_a,
    legsB: b.legs_b,
    hover: false,
    clock: false,
    ...EXTRAS[key],
  };
}

const BY_KEY: Map<string, Sprite> = new Map(Object.entries(spec.bots).map(([key, b]) => [key, build(key, b)]));
const BY_NAME: Map<string, Sprite> = new Map([...BY_KEY.values()].map((sprite) => [spriteName(sprite), sprite]));

function spriteName(sprite: Sprite): string {
  return (spec.bots as Record<string, { name: string }>)[sprite.key]?.name.toLowerCase() ?? sprite.key;
}

/** Pool order. The first six are the original bots and stay their default characters. */
export const POOL = ["career", "redwood", "dyson", "music", "smb", "kc", "scout", "planner", "painter", "cog", "chat", "coin", "radio"] as const;

const LABELS: Record<string, string> = {
  career: "Briefcase",
  redwood: "Book",
  dyson: "Drone",
  music: "Keyboard",
  smb: "Envelope",
  kc: "Clock",
  scout: "Magnifier",
  planner: "Calendar",
  painter: "Paintbrush",
  cog: "Cog",
  chat: "Chat bubble",
  coin: "Coin",
  radio: "Radio",
};

export function spriteByKey(key: string): Sprite | undefined {
  return BY_KEY.get(key);
}

export function characterLabel(key: string): string {
  return LABELS[key] ?? key;
}

export function cycleKey(key: string, dir: 1 | -1): string {
  const at = POOL.indexOf(key as (typeof POOL)[number]);
  const next = (Math.max(0, at) + dir + POOL.length) % POOL.length;
  return POOL[next];
}

/** The six named bots keep their own key. Anyone else gets a stable pick from the pool. */
export function defaultCharacter(bot: string): string {
  const known = BY_NAME.get(bot.trim().toLowerCase());
  if (known && (POOL as readonly string[]).includes(known.key)) return known.key;
  let hash = 2166136261;
  for (const ch of bot) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
  return POOL[(hash >>> 0) % POOL.length];
}

export function characterKey(bot: string, saved: Record<string, string> | undefined): string {
  const pick = saved?.[bot];
  if (pick && (POOL as readonly string[]).includes(pick)) return pick;
  return defaultCharacter(bot);
}

export function spriteFor(bot: string): Sprite {
  const known = BY_NAME.get(bot.trim().toLowerCase());
  if (known) return known;
  let h = 0;
  for (const ch of bot) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360;
  return {
    key: "generic",
    color: `hsl(${hue} 100% 62%)`,
    dark: `hsl(${hue} 75% 40%)`,
    eyeStyle: "light",
    hover: false,
    clock: false,
    ...GENERIC,
  };
}

function rects(rows: Grid, y0 = 0): string {
  let out = "";
  rows.forEach((row, ry) => {
    for (let x = 0; x < row.length; ) {
      const ch = row[x];
      let x2 = x + 1;
      while (x2 < row.length && row[x2] === ch) x2++;
      if (ch !== ".") out += `<rect class="p${ch}" x="${x}" y="${y0 + ry}" width="${x2 - x}" height="1"/>`;
      x = x2;
    }
  });
  return out;
}

const px = (pts: Eye[], ch: string) =>
  pts.map(([x, y]) => `<rect class="p${ch}" x="${x}" y="${y}" width="1" height="1"/>`).join("");

// All four eye variants are drawn; playground.css shows the one matching the st-* class.
function eyes(s: Sprite): string {
  const v = { eo: "", et: "", ec: "", ex: "" };
  for (const [x, y] of s.eyes) {
    if (s.eyeStyle === "light") {
      v.eo += px([[x, y], [x + 1, y], [x, y + 1]], "W") + px([[x + 1, y + 1]], "K");
      v.et += px([[x, y], [x, y + 1], [x + 1, y + 1]], "W") + px([[x + 1, y]], "K");
    } else {
      v.eo += px([[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]], "K");
      v.et += px([[x, y], [x + 1, y]], "K");
    }
    v.ec += px([[x, y + 1], [x + 1, y + 1]], "K");
    v.ex += px([[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]], "R");
  }
  return Object.entries(v).map(([k, inner]) => `<g class="${k}">${inner}</g>`).join("");
}

const HANDS =
  '<g class="hand hm"><rect class="pK" x="5.75" y="3.7" width=".5" height="1.8"/></g>' +
  '<g class="hand hh"><rect class="pK" x="5.75" y="4.5" width=".5" height="1"/></g>' +
  '<rect class="pK" x="5.6" y="5.4" width=".8" height=".2"/>';

const inner = new Map<Sprite, string>();

function worried(s: Sprite): string {
  const px = (x: number, y: number, ch: string, w = 1) =>
    `<rect class="p${ch}" x="${x}" y="${y}" width="${w}" height="1"/>`;
  let ew = "";
  s.eyes.forEach(([x, y], i) => {
    const innerRight = i === 0;
    const brow = innerRight ? x + 1 : x;
    if (s.eyeStyle === "light") ew += px(x, y, "W", 2) + px(x, y + 1, "W", 2) + px(innerRight ? x + 1 : x, y + 1, "K");
    else ew += px(x, y + 1, "K", 2);
    ew += px(brow, y - 1, "K");
  });
  const y0 = s.eyes[0]?.[1] ?? 3;
  const my = y0 + 3 + (s.key === "chat" ? 1 : 0);
  if (my + 1 <= 9) ew += px(4, my + 1, "K") + px(5, my, "K", 2) + px(7, my + 1, "K");
  else ew += px(4, y0 + 2, "K", 4);
  const sw = `<rect class="pW" x="0" y="0" width="1" height="1"/><rect class="pp" x="0" y="1" width="1" height="2"/>`;
  return `<g class="ew">${ew}</g><g class="sw">${sw}</g>`;
}

export function spriteSvg(s: Sprite, size: number, state: AgentState | "worried" | "happy"): string {
  let g = inner.get(s);
  if (g === undefined) {
    g =
      rects(s.body) +
      `<g class="la">${rects(s.legsA, 10)}</g><g class="lb">${rects(s.legsB, 10)}</g>` +
      eyes(s) +
      worried(s) +
      (s.clock ? HANDS : "");
    inner.set(s, g);
  }
  if (state === "happy") {
    const smiles = s.eyes.map(([x, y]) =>
      `<path class="pK" d="M${x - .5} ${y + 2}v-1h1v-1h1v1h1v1h-1v-1h-1v1z"/>`);
    g += smiles.join("");
  }
  const cls = `spr st-${state}${s.hover ? " hover" : ""}${s.clock ? " clk" : ""}`;
  return (
    `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 12 12" shape-rendering="crispEdges" ` +
    `style="--c:${s.color};--d:${s.dark};overflow:visible;display:block"><g class="sb">${g}</g></svg>`
  );
}
