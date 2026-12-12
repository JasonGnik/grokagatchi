// Domain of a verification run. Pure functions only: no processes, no browser, no filesystem.
// The shell in verify.mjs and the feed bridge call these. They do not re-check them.

/** @typedef {"mock" | "binary"} ServerKind */
/** @typedef {"demo" | "fixtures" | "fixtures-live" | "stale" | "down" | "mixed" | "merged"} Sample */
/** @typedef {"connecting" | "live" | "offline"} FeedStatus */

/**
 * @typedef {object} FeedSnapshot
 * @property {string} server
 * @property {Array<{ url: string, label: string, status: FeedStatus, error: string | null }>} [links]
 * @property {FeedStatus} status
 * @property {string | null} error
 * @property {number | null} retry_at_ms
 * @property {object | null} summary
 * @property {boolean} [reconnecting]
 */

/**
 * @typedef {object} Instance
 * @property {string} runId
 * @property {ServerKind} serverKind
 * @property {Sample} sample
 * @property {string} serverUrl
 * @property {string} popupUrl
 * @property {string} bridgeUrl
 * @property {{ server: number, bridge: number, vite: number, server2?: number }} pids
 * @property {string} [server2Url]
 * @property {string} scratch
 * @property {string} evidence
 * @property {string} repo
 */

export const SCHEMA_VERSION = 6;

/** Pinned clock the committed samples were generated with. */
export const NOW_MS = 1_796_421_000_000;

export const WEEKLY_WINDOW_MINUTES = 10080;

export const STATES = ["working", "thinking", "idle", "done", "error"];

export const LIVENESS = ["live", "recent", "inactive"];

/** First folder under WORKSPACE, as the server's naming table publishes it. */
export const BOT_NAMES = [
  ["codex-big-build", "Grokagatchi"],
  ["codex-live-repo", "Grokagatchi"],
  ["codex-live", "Grokagatchi"],
  ["grokagatchi", "Grokagatchi"],
  ["design-studio", "Design Studio"],
  ["redwood-rag", "Redwood RAG"],
  ["career-agent", "Career Agent"],
  ["redwood-rag-work", "Redwood RAG"],
  ["dyson-swarm", "Dyson Swarm"],
  ["music-makers", "Music Makers"],
  ["smb-outreach", "SMB Outreach"],
  ["kardashev-clock", "Kardashev Clock"],
];

export const TOKEN_KEYS = [
  "cached_input",
  "uncached_input",
  "output",
  "reasoning",
  "total",
  "context_window",
  "last_turn_input",
  "source",
  "new_tokens",
];

export const PROCESS_KEYS = ["provider", "pid", "cwd", "elapsed_secs"];

const CT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Chicago",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** "Mon 09:00 CT". Limit resets are shown in America/Chicago. */
export function ctWhen(ms) {
  const p = Object.fromEntries(CT.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.hour}:${p.minute} CT`;
}

/** Same buckets the popup prints for the reset countdown. */
export function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

/**
 * The settings command's rules (app/src-tauri/src/config.rs `normalize`):
 * trim, drop blanks and duplicates, require an absolute http(s) URL.
 * Throws the same sentences the command returns.
 * @param {string[]} servers
 * @returns {string[]}
 */
export function normalizeServers(servers) {
  const out = [];
  for (let s of servers) {
    s = s.trim().replace(/\/+$/, "");
    if (s === "" || out.includes(s)) continue;
    let url;
    try {
      url = new URL(s);
    } catch {
      throw new Error(`${s}: relative URL without a base`);
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.host === "") {
      throw new Error(`${s}: must be an http:// or https:// URL`);
    }
    out.push(s);
  }
  if (out.length === 0) throw new Error("add at least one server URL");
  return out;
}

const SEP = "\u001f";
const PROVIDER_ORD = { codex: 0, claude: 1, gemini: 2, grok: 3 };

/** `http://127.0.0.1:8787/` → `127.0.0.1:8787`. Matches `codex_live_types::merge::host_label`. */
export function hostLabel(url) {
  return url.replace(/\/+$/, "").replace(/^https?:\/\//, "");
}

function tagId(label, id) {
  return `${label}${SEP}${id}`;
}

function tagAgent(agent, label) {
  return {
    ...agent,
    id: tagId(label, agent.id),
    parent_id: agent.parent_id ? tagId(label, agent.parent_id) : null,
    children: (agent.children ?? []).map((id) => tagId(label, id)),
    server: label,
  };
}

/**
 * Merge summaries the way the popup does. One server is returned unchanged.
 * `multi` is true when more than one server is configured.
 * @param {Array<{ url: string, summary: object }>} parts
 * @param {boolean} multi
 */
export function mergeSummaries(parts, multi) {
  if (!parts.length) return null;
  if (!multi && parts.length === 1) return parts[0].summary;
  const newest = parts.reduce((best, part) => (part.summary.updated_at_ms >= best.updated_at_ms ? part.summary : best), parts[0].summary);
  const agents = [];
  const processes = [];
  const sources = [];
  const rateLimits = [];
  let threads = 0;
  for (const part of parts) {
    const label = hostLabel(part.url);
    for (const agent of part.summary.agents ?? []) agents.push(tagAgent(agent, label));
    processes.push(...(part.summary.processes ?? []));
    sources.push(...(part.summary.sources ?? []));
    rateLimits.push(...(part.summary.rate_limits ?? []));
    threads += part.summary.counts?.threads_total ?? 0;
  }
  agents.sort((a, b) => b.last_activity_ms - a.last_activity_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const counts = { agents: agents.length, threads_total: threads, live: 0, recent: 0, by_state: { working: 0, thinking: 0, idle: 0, done: 0, error: 0 } };
  const bots = new Map();
  for (const agent of agents) {
    counts.by_state[agent.state] = (counts.by_state[agent.state] ?? 0) + 1;
    if (agent.liveness === "live") counts.live += 1;
    if (agent.liveness === "recent") counts.recent += 1;
    const bot = bots.get(agent.bot) ?? { bot: agent.bot, agents: 0, live: 0 };
    bot.agents += 1;
    if (agent.liveness === "live") bot.live += 1;
    bots.set(agent.bot, bot);
  }
  const weekly = rateLimits
    .filter((limit) => limit.weekly)
    .sort((a, b) => (a.observed_at < b.observed_at ? 1 : a.observed_at > b.observed_at ? -1 : 0))[0]?.weekly;
  rateLimits.sort((a, b) => (PROVIDER_ORD[a.provider] ?? 9) - (PROVIDER_ORD[b.provider] ?? 9) || (a.observed_at < b.observed_at ? -1 : 1));
  return {
    schema_version: newest.schema_version,
    updated_at: newest.updated_at,
    updated_at_ms: newest.updated_at_ms,
    weekly_limit_percent: weekly ? weekly.used_percent : null,
    weekly_reset_at: weekly?.resets_at ?? null,
    rate_limits: rateLimits,
    counts,
    bots: [...bots.values()].sort((a, b) => b.live - a.live || (a.bot < b.bot ? -1 : 1)),
    processes,
    agents,
    sources,
  };
}

/** Fold a `delta` event the way the popup's feed client does. Returns a new summary. */
export function applyDelta(summary, delta) {
  const removed = new Set(delta.removed ?? []);
  const upserted = delta.upserted ?? [];
  const replaced = new Set(upserted.map((a) => a.id));
  const agents = summary.agents.filter((a) => !removed.has(a.id) && !replaced.has(a.id));
  agents.push(...upserted);
  agents.sort((a, b) => b.last_activity_ms - a.last_activity_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    schema_version: delta.schema_version,
    updated_at: delta.updated_at,
    updated_at_ms: delta.updated_at_ms,
    weekly_limit_percent: delta.weekly_limit_percent,
    weekly_reset_at: delta.weekly_reset_at,
    rate_limits: delta.rate_limits,
    counts: delta.counts,
    bots: delta.bots,
    processes: delta.processes,
    sources: delta.sources,
    agents,
  };
}

/** @returns {{ buf: string, event: string, data: string }} */
export function createSseParser() {
  return { buf: "", event: "", data: "" };
}

/**
 * Incremental SSE split. Comment frames are `{ comment }`. Event frames are `{ event, data }`.
 * @param {{ buf: string, event: string, data: string }} parser
 * @param {string} chunk
 */
export function pushSse(parser, chunk) {
  parser.buf += chunk;
  /** @type {Array<{ comment: string } | { event: string, data: string }>} */
  const frames = [];
  while (true) {
    const nl = parser.buf.indexOf("\n");
    if (nl < 0) break;
    let line = parser.buf.slice(0, nl);
    parser.buf = parser.buf.slice(nl + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "") {
      if (parser.data !== "") {
        frames.push({ event: parser.event || "message", data: parser.data });
        parser.data = "";
      }
      parser.event = "";
    } else if (line.startsWith(":")) {
      frames.push({ comment: line.slice(1).trim() });
    } else if (line.startsWith("event:")) {
      parser.event = line.slice(6).trimStart();
    } else if (line.startsWith("data:")) {
      const raw = line.slice(5);
      const value = raw.startsWith(" ") ? raw.slice(1) : raw;
      parser.data = parser.data ? `${parser.data}\n${value}` : value;
    }
  }
  return frames;
}

/** Display name and worktree the server derives from a session cwd. */
export function botFromCwd(cwd, workspace = "/workspace") {
  const prefix = workspace.endsWith("/") ? workspace : `${workspace}/`;
  if (cwd.startsWith(prefix)) {
    const rest = cwd.slice(prefix.length).split("/").filter(Boolean);
    if (rest.length === 0) return { bot: cwd, worktree: null };
    const [first, ...tail] = rest;
    const mapped = BOT_NAMES.find(([dir]) => dir === first);
    return { bot: mapped ? mapped[1] : first, worktree: tail.length ? tail.join("/") : null };
  }
  const base = cwd.split("/").filter(Boolean).pop() ?? cwd;
  return { bot: base, worktree: null };
}

const NEEDLES = [
  "first_user_message",
  '"title"',
  '"preview"',
  "creator_",
  "auth.json",
  "refresh_token",
  "access_token",
  "Bearer ",
];

const SECRET_RES = [
  /\bsk-[A-Za-z0-9_-]{8,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/,
];

/** Findings that must not appear in a public summary or delta body. Empty means clean. */
export function privacyFindings(text) {
  /** @type {string[]} */
  const found = [];
  for (const needle of NEEDLES) if (text.includes(needle)) found.push(needle);
  for (const re of SECRET_RES) {
    const m = text.match(re);
    if (m) found.push(m[0]);
  }
  return found;
}

/** Token objects are a fixed set of counts. A price or cost field is a finding. */
export function tokenFindings(summary) {
  /** @type {string[]} */
  const found = [];
  const allowed = new Set(TOKEN_KEYS);
  for (const agent of summary.agents ?? []) {
    const t = agent.tokens;
    if (!t) {
      found.push(`${agent.id}: no tokens`);
      continue;
    }
    for (const key of Object.keys(t)) {
      if (!allowed.has(key)) found.push(`${agent.id}: unexpected token field ${key}`);
    }
    if (typeof t.reasoning === "number" && typeof t.output === "number" && t.reasoning > t.output) {
      found.push(`${agent.id}: reasoning ${t.reasoning} exceeds output ${t.output}`);
    }
    for (const key of ["cached_input", "uncached_input", "output", "reasoning", "total"]) {
      if (typeof t[key] !== "number" || t[key] < 0) found.push(`${agent.id}: ${key} is not a count`);
    }
  }
  return found;
}

export function processFindings(summary) {
  const allowed = new Set(PROCESS_KEYS);
  /** @type {string[]} */
  const found = [];
  for (const proc of summary.processes ?? []) {
    for (const key of Object.keys(proc)) {
      if (!allowed.has(key)) found.push(`process field ${key}`);
    }
  }
  return found;
}

/** @returns {string | null} first differing path */
export function firstDiff(a, b, path = "$") {
  if (Object.is(a, b)) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return `${path}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return `${path}: array vs object`;
    if (a.length !== b.length) return `${path}.length: ${a.length} vs ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDiff(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const key of keys) {
    if (!(key in a)) return `${path}.${key}: missing vs ${JSON.stringify(b[key])}`;
    if (!(key in b)) return `${path}.${key}: ${JSON.stringify(a[key])} vs missing`;
    const d = firstDiff(a[key], b[key], `${path}.${key}`);
    if (d) return d;
  }
  return null;
}
