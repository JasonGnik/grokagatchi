// Everything that depends on AgentState lives here: sprite class, fx overlays, tag, sort order.
// Overlay geometry is ported from Design Studio's gen_playground.py (`char` and `tag`).
import { spriteSvg, type Sprite } from "./sprites";
import type { Agent, AgentState } from "./types.gen";

/** Same step or the same phrase, this long, and a working pet is stuck. */
export const STUCK_MS = 5 * 60 * 1000;

export type VisualState = AgentState | "worried";

const seen = new Map<string, { key: string; at: number }>();

function phraseKey(agent: Agent): string {
  const step = agent.steps?.find((item) => item.status === "current")?.label ?? "";
  return `${agent.plain_activity ?? ""}|${step}`;
}

function repeated(agent: Agent): boolean {
  const lines = agent.recent_log.filter((entry) => entry.kind === "tool" || entry.kind === "error").map((entry) => entry.text);
  const tail = lines.slice(-3);
  return tail.length >= 3 && tail.every((line) => line === tail[0] && line.length > 0);
}

/**
 * Worried is a client-only face. The wire state stays working or thinking.
 * Stuck means the phrase and current step have not changed for five minutes,
 * the session has been quiet that long, or the last three tool or error lines match.
 */
export function visualOf(agent: Agent, now: number): VisualState {
  if (agent.state !== "working" && agent.state !== "thinking") return agent.state;
  const key = phraseKey(agent);
  const prior = seen.get(agent.id);
  if (!prior || prior.key !== key) seen.set(agent.id, { key, at: now });
  const quiet = now - agent.last_activity_ms >= STUCK_MS;
  const held = prior !== undefined && prior.key === key && now - prior.at >= STUCK_MS;
  if (quiet || held || repeated(agent)) return "worried";
  return agent.state;
}

export const TXT = "#f4f1e8";
const BG = "#0c0c0c";
const SOFT = "#a9b1c2";
const DIM = "#5a6075";
const LINE = "#2b3040";
export const RED = "#ff3b3b";

export const LABEL: Record<AgentState, string> = {
  working: "WORKING",
  thinking: "THINKING",
  idle: "IDLE",
  done: "DONE",
  error: "ERROR",
  unknown: "IDLE",
};

/** Lower sorts first: busy agents lead the playground. */
export const PRIORITY: Record<AgentState, number> = { working: 0, thinking: 1, error: 2, idle: 3, done: 4, unknown: 5 };

const f = (n: number) => n.toFixed(1);

function fx(state: AgentState, S: number, c: string): string {
  const u = S / 12;
  const mini = S < 36;
  const box = (x: number, y: number, w: number, h: number, extra: string, cls: string, i = 0, text = "") =>
    `<div class="${cls}" style="position:absolute;left:${f(x)}px;top:${f(y)}px;width:${f(w)}px;height:${f(h)}px;--i:${i};${extra}">${text}</div>`;
  switch (state) {
    case "working": {
      let ov = "";
      for (let i = 0; i < 5; i++)
        ov += box(2 * u + i * 2.1 * u, S + 0.5 * u, 1.7 * u, Math.max(2, Math.round(0.9 * u)), `background:${LINE};--c:${c};`, "ov-key", i);
      const sz = Math.max(2, Math.round(0.9 * u));
      [[3, -1.5], [6.2, -2.6], [9, -1.2]].forEach(([lx, ly], i) => {
        ov += box(lx * u, ly * u, sz, sz, `background:${i === 1 ? TXT : c};`, "ov-spark", i);
      });
      return ov;
    }
    case "thinking": {
      const bw = 7 * u, bh = 3.2 * u, bx = S * 0.68, by = -4.2 * u;
      const d = Math.max(1.5, 0.8 * u);
      const dots = [0, 1, 2]
        .map((i) => `<div class="ov-dot" style="width:${f(d)}px;height:${f(d)}px;background:${TXT};--i:${i};"></div>`)
        .join("");
      const tail = Math.max(2, 0.9 * u);
      return (
        box(bx, by, bw, bh, `border:1px solid ${TXT};background:${BG};display:flex;align-items:center;justify-content:center;gap:${f(Math.max(1, 0.7 * u))}px;`, "ov-bubble", 0, dots) +
        box(bx - 1.2 * u, by + bh + 0.2 * u, tail, tail, `background:${TXT};`, "ov-tail")
      );
    }
    case "done": {
      const sz = Math.max(6, 1.8 * u);
      const z = (x: number, y: number, size: number, col: string, cls: string) =>
        `<div class="${cls}" style="position:absolute;left:${f(x)}px;top:${f(y)}px;font-family:var(--fp);font-size:${f(size)}px;color:${col};line-height:1;">z</div>`;
      return z(S * 0.72, -2.2 * u, sz, SOFT, "ov-z") + (mini ? "" : z(S * 0.86, -4.2 * u, sz * 0.8, DIM, "ov-z z2"));
    }
    case "error": {
      const bw = Math.max(8, 3 * u), bh = Math.max(10, 3.8 * u), sz = Math.max(2, 0.9 * u);
      let ov = box(S * 0.7, -3.8 * u, bw, bh, `background:${RED};color:${BG};font-family:var(--fp);font-size:${f(Math.max(6, 1.8 * u))}px;display:flex;align-items:center;justify-content:center;line-height:1;`, "ov-bang", 0, "!");
      [[0.2, 1.5], [11, 2.5]].forEach(([lx, ly], i) => (ov += box(lx * u, ly * u, sz, sz, `background:${RED};`, "ov-err", i)));
      return ov;
    }
    case "idle":
    case "unknown":
      return "";
  }
}

/** A sprite plus its state overlays, sized S px; the caller positions the returned box. */
export function character(s: Sprite, S: number, state: VisualState, cls = "", withFx = true): string {
  const overlay = withFx && state !== "worried" ? fx(state, S, s.color) : "";
  return `<div class="ch ${cls}" style="position:relative;width:${S}px;height:${S}px;">${spriteSvg(s, S, state)}${overlay}</div>`;
}

export function tag(state: AgentState, color: string, small = false): string {
  const border = { working: color + "88", thinking: "#ffffff55", idle: LINE, done: LINE, error: RED, unknown: LINE }[state];
  const tc = { working: TXT, thinking: TXT, idle: SOFT, done: DIM, error: RED, unknown: SOFT }[state];
  const led = {
    working: `<i class="led led-blink" style="background:${color}"></i>`,
    thinking: `<i class="led-dots">${[0, 1, 2].map((i) => `<i class="led-dot" style="--i:${i}"></i>`).join("")}</i>`,
    idle: `<i class="led" style="border:1px solid ${SOFT}"></i>`,
    done: `<i class="led" style="background:${DIM}"></i>`,
    error: `<i class="led led-blink fast" style="background:${RED}"></i>`,
    unknown: `<i class="led" style="border:1px solid ${SOFT}"></i>`,
  }[state];
  return `<span class="tag t-${state}${small ? " small" : ""}" style="border-color:${border};color:${tc}">${led}${LABEL[state]}</span>`;
}

/** Stacked cached / fresh / output / reasoning bar in the agent's colour, as in the cells. */
export function tokbar(t: { cached_input: number; uncached_input: number; output: number; reasoning: number; total: number }, color: string, w: number): string {
  const sum = t.cached_input + t.uncached_input + t.output;
  if (sum === 0) {
    // DB-total-only agents have no breakdown: one muted segment.
    return `<div class="tokbar" style="width:${w}px"><i style="flex:1;background:${t.total ? DIM : "#1c1f2b"}"></i></div>`;
  }
  const seg = (n: number, col: string) => (n > 0 ? `<i style="width:${Math.max(2, Math.round((w * n) / sum))}px;background:${col}"></i>` : "");
  return (
    `<div class="tokbar" style="width:${w}px">` +
    seg(t.cached_input, color) +
    seg(t.uncached_input, TXT) +
    seg(t.output - t.reasoning, SOFT) +
    seg(t.reasoning, DIM) +
    `</div>`
  );
}
