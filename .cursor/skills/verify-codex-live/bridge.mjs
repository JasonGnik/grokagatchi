// Feed stand-in for app/src-tauri/src/feed.rs on a machine that is not running the Tauri shell.
// Subscribes to every configured server's GET /events?delta=true, folds deltas, merges the
// summaries, and publishes FeedSnapshots to the webview. Loopback only. It does not invent bodies.

import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { applyDelta, createSseParser, hostLabel, mergeSummaries, normalizeServers, pushSse, SCHEMA_VERSION } from "./domain.mjs";

const { values } = parseArgs({
  options: {
    port: { type: "string" },
    server: { type: "string", multiple: true },
    config: { type: "string" },
  },
});

const initial = (values.server ?? []).map((url) => url.replace(/\/+$/, ""));
if (!values.port || !initial.length || !values.config) {
  console.error("usage: node bridge.mjs --port <n> --server <url> [--server <url>...] --config <path>");
  process.exit(1);
}

/** @type {string[]} */
let servers = initial;
let mode = "servers";
writeFileSync(values.config, `${JSON.stringify({ servers }, null, 2)}\n`);

/** @type {Map<string, { status: string, error: string | null, retry_at_ms: number | null, summary: object | null }>} */
const links = new Map();
const controllers = new Map();
const wakes = new Set();
let epoch = 0;
let quit = false;
let retries = 0;

// Stand-in for app/src-tauri/src/window.rs. Same fields, same default: expanded, unplaced, login on.
const SHELL_W = 400;
const SHELL_H = 500;
const SCREEN_W = 316;
const SCREEN_H = 300;
let alert = null;
let placement = "expanded";
/** @type {number | null} */
let originX = null;
/** @type {number | null} */
let originY = null;
let launchAtLogin = true;
let shellScale = 1;
let screen = false;
let screenScale = 1.75;
let drags = 0;
/** @type {{ width: number, height: number }[]} */
let fits = [];

function clampScale(value, isScreen) {
  const min = 1;
  const max = 2;
  if (!Number.isFinite(value)) return isScreen ? 1.75 : 1;
  return Math.min(max, Math.max(min, Math.round(value * 100) / 100));
}

function windowSnapshot() {
  let width = SHELL_W;
  let height = SHELL_H;
  if (placement === "collapsed") {
    width = 84;
    height = 100;
  } else if (screen) {
    const next = clampScale(screenScale, true);
    width = Math.round(SCREEN_W * next);
    height = Math.round(SCREEN_H * next);
  } else {
    const next = clampScale(shellScale, false);
    width = Math.round(SHELL_W * next);
    height = Math.round(SHELL_H * next);
  }
  return {
    placement,
    x: originX,
    y: originY,
    launch_at_login: launchAtLogin,
    width,
    height,
    scale: clampScale(shellScale, false),
    screen,
    screen_scale: clampScale(screenScale, true),
  };
}

// Stand-in for app/src-tauri/src/settings.rs. The shell id and an empty bot-to-character map.
const DEFAULT_SHELL = "lemon-pop";
let shellId = DEFAULT_SHELL;
/** @type {Record<string, string>} */
let characters = {};
let notifications = true;
/** @type {{ title: string, body: string }[]} */
let notes = [];

function settingsSnapshot() {
  return { shell: shellId, characters, notifications };
}

/** @type {import("./domain.mjs").FeedSnapshot} */
let snap = {
  server: servers[0],
  links: servers.map((url) => ({ url, label: hostLabel(url), status: "connecting", error: null })),
  status: "connecting",
  error: null,
  retry_at_ms: null,
  summary: null,
};

const clients = new Set();

function writeClients(frame) {
  for (const res of clients) {
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

function publish(next) {
  snap = next;
  writeClients(`event: feed\ndata: ${JSON.stringify(snap)}\n\n`);
}

function publishConfig() {
  writeClients(`event: config\ndata: ${JSON.stringify({ servers, mode })}\n\n`);
}

let holdConnecting = false;

const QUIET_MS = 30_000;
const BACKOFF_MS = [1000, 2000, 5000, 10000, 15000];

function nextBackoff(current) {
  const index = BACKOFF_MS.indexOf(current);
  if (index < 0) return BACKOFF_MS[0];
  return BACKOFF_MS[Math.min(index + 1, BACKOFF_MS.length - 1)];
}

function inQuiet(downSince, now, hasSummary) {
  return Boolean(hasSummary) && downSince != null && now - downSince < QUIET_MS;
}

function activeServers() {
  return mode === "local" ? initial.slice(0, 1) : servers;
}

function emit() {
  const servers = activeServers();
  if (holdConnecting) return;
  const now = Date.now();
  const states = servers.map((url) => links.get(url) ?? { status: "connecting", error: null, retry_at_ms: null, summary: null, down_since_ms: null });
  const live = states.some((s) => s.status === "live");
  const quiet = states.some((s) => s.status !== "live" && inQuiet(s.down_since_ms, now, s.summary));
  const connecting = states.some((s) => s.status === "connecting");
  const status = live ? "live" : quiet || connecting ? "connecting" : "offline";
  const error = status === "live" ? null : (states.find((s) => s.error)?.error ?? null);
  const retriesAt = states.map((s) => s.retry_at_ms).filter((n) => n != null);
  const parts = servers.flatMap((url, i) => (states[i].summary ? [{ url, summary: states[i].summary }] : []));
  publish({
    server: servers[0] ?? "",
    links: servers.map((url, i) => ({ url, label: hostLabel(url), status: states[i].status, error: states[i].error })),
    status,
    error,
    retry_at_ms: status === "offline" && retriesAt.length ? Math.min(...retriesAt) : null,
    summary: mergeSummaries(parts, servers.length > 1),
    reconnecting: quiet && status !== "live",
  });
}

function setLink(url, patch) {
  const cur = links.get(url) ?? { status: "connecting", error: null, retry_at_ms: null, summary: null };
  links.set(url, { ...cur, ...patch });
  emit();
}

function errorMessage(error) {
  const cause = error && typeof error === "object" ? error.cause : null;
  if (cause && typeof cause === "object" && "errors" in cause && Array.isArray(cause.errors) && cause.errors[0]?.message) {
    return cause.errors[0].message;
  }
  if (cause && typeof cause === "object" && "message" in cause && cause.message) return String(cause.message);
  return error instanceof Error ? error.message : String(error);
}

function poke() {
  const pending = [...wakes];
  wakes.clear();
  for (const wake of pending) wake();
}

function wait(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      wakes.delete(finish);
      resolve(false);
    }, ms);
    const finish = () => {
      clearTimeout(timer);
      resolve(true);
    };
    wakes.add(finish);
  });
}

function bump() {
  epoch += 1;
  for (const ctrl of controllers.values()) ctrl.abort();
  controllers.clear();
  poke();
}

let recent = true;
let polls = 0;

function eventsPath() {
  return recent ? `/events?delta=true&schema=${SCHEMA_VERSION}` : `/events?delta=true&active=true&schema=${SCHEMA_VERSION}`;
}

async function stream(server, signal, onSummary) {
  const res = await fetch(`${server}${eventsPath()}`, {
    headers: { accept: "text/event-stream" },
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();
  let summary = links.get(server)?.summary ?? null;
  while (true) {
    const { value, done } = await reader.read();
    if (done) return "server closed the stream";
    for (const frame of pushSse(parser, decoder.decode(value, { stream: true }))) {
      if ("comment" in frame) continue;
      if (frame.event === "summary") {
        try {
          summary = JSON.parse(frame.data);
        } catch (error) {
          return `bad summary from server: ${error instanceof Error ? error.message : error}`;
        }
      } else if (frame.event === "delta") {
        if (!summary) return "bad delta from server";
        try {
          summary = applyDelta(summary, JSON.parse(frame.data));
        } catch {
          return "bad delta from server";
        }
      } else {
        continue;
      }
      if (summary.schema_version !== SCHEMA_VERSION) {
        return `server speaks schema v${summary.schema_version}, this app expects v${SCHEMA_VERSION}`;
      }
      onSummary(summary);
    }
  }
}

async function follow(url, gen) {
  polls += 1;
  let backoff = 1000;
  let summary = links.get(url)?.summary ?? null;
  let downSince = links.get(url)?.down_since_ms ?? null;
  let lastError = links.get(url)?.error ?? null;
  while (epoch === gen) {
    const now = Date.now();
    const quiet = inQuiet(downSince, now, summary);
    const failed = downSince != null && !quiet;
    setLink(url, {
      status: failed ? "offline" : "connecting",
      error: failed || quiet ? lastError : null,
      retry_at_ms: null,
      summary,
      down_since_ms: downSince,
    });
    const ctrl = new AbortController();
    controllers.set(url, ctrl);
    let failure = null;
    let got = false;
    try {
      failure = await stream(url, ctrl.signal, (next) => {
        if (epoch !== gen) return;
        summary = next;
        got = true;
        backoff = 1000;
        downSince = null;
        lastError = null;
        setLink(url, { status: "live", error: null, retry_at_ms: null, summary, down_since_ms: null });
      });
    } catch (error) {
      if (!ctrl.signal.aborted) failure = errorMessage(error);
    }
    if (controllers.get(url) === ctrl) controllers.delete(url);
    if (epoch !== gen) return;
    if (failure == null) failure = "server closed the stream";
    if (got) {
      backoff = 1000;
      downSince = null;
    }
    const dropped = Date.now();
    if (downSince == null) downSince = dropped;
    lastError = failure;
    const delay = backoff;
    setLink(url, { status: "offline", error: failure, retry_at_ms: dropped + delay, summary, down_since_ms: downSince });
    const woke = await waitBackoff(delay, () => {
      if (epoch !== gen) return;
      if (downSince != null && !inQuiet(downSince, Date.now(), summary)) {
        setLink(url, { status: "offline", error: lastError, retry_at_ms: dropped + delay, summary, down_since_ms: downSince });
      }
    });
    if (epoch !== gen) return;
    backoff = woke ? 1000 : nextBackoff(delay);
  }
}

async function waitBackoff(ms, onTick) {
  const startWall = Date.now();
  const startMono = performance.now();
  while (Date.now() - startWall < ms) {
    onTick();
    const left = ms - (Date.now() - startWall);
    if (left <= 0) break;
    const woke = await wait(Math.min(left, 250));
    if (woke) return true;
    const wall = Date.now() - startWall;
    const mono = performance.now() - startMono;
    if (wall > mono + 2000) return true;
  }
  onTick();
  return false;
}

async function loop() {
  for (;;) {
    const gen = epoch;
    const servers = activeServers();
    for (const url of [...links.keys()]) if (!servers.includes(url)) links.delete(url);
    let stop = () => {};
    const changed = new Promise((resolve) => {
      stop = () => {
        wakes.delete(stop);
        resolve();
      };
      wakes.add(stop);
      if (epoch !== gen) stop();
    });
    if (mode === "demo" || !servers.length) {
      publish({ server: "", links: [], status: "connecting", error: null, retry_at_ms: null, summary: null, reconnecting: false });
      await changed;
    } else {
      emit();
      await Promise.race([Promise.all(servers.map((url) => follow(url, gen))), changed]);
    }
    wakes.delete(stop);
    for (const ctrl of controllers.values()) ctrl.abort();
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-private-network": "true",
};

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    ...CORS,
    "content-length": Buffer.byteLength(json),
  });
  res.end(json);
}

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      ...CORS,
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
    });
    res.end();
    return;
  }
  if (req.method === "GET" && url.pathname === "/health") {
    send(res, 200, {
      ok: true,
      server: snap.server,
      status: snap.status,
      error: snap.error,
      quit,
      retries,
      polls,
      window: { ...windowSnapshot(), drags, fits },
      settings: settingsSnapshot(),
      notes,
    });
    return;
  }
  if (req.method === "GET" && url.pathname === "/feed") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      ...CORS,
    });
    res.write(`data: ${JSON.stringify(snap)}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  if (req.method === "POST" && url.pathname.startsWith("/invoke/")) {
    const cmd = url.pathname.slice("/invoke/".length);
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let args = {};
      try {
        args = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      } catch {
        send(res, 400, { error: "bad json" });
        return;
      }
      if (cmd === "get_config") return send(res, 200, { result: { servers, mode } });
      if (cmd === "update_status") return send(res, 200, { result: null });
      if (cmd === "set_mode") {
        if (!["local", "demo", "servers"].includes(args.mode)) return send(res, 400, { error: "invalid mode" });
        mode = args.mode;
        writeFileSync(values.config, JSON.stringify({ version: 2, servers, mode }));
        publishConfig();
        bump();
        return send(res, 200, { result: { servers, mode } });
      }
      if (cmd === "test_server") {
        const raw = typeof args.url === "string" ? args.url : "";
        let url;
        try {
          url = normalizeServers([raw])[0];
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) })
          .then((probed) => send(res, 200, { result: probed.ok ? "Connected" : `HTTP ${probed.status}` }))
          .catch(() => send(res, 200, { result: "Can't reach your server" }));
        return;
      }
      if (cmd === "clear_servers") {
        mode = "servers";
        servers = [];
        writeFileSync(values.config, `${JSON.stringify({ servers }, null, 2)}\n`);
        bump();
        return send(res, 200, { result: { servers } });
      }
      if (cmd === "feed_snapshot") return send(res, 200, { result: snap });
      if (cmd === "retry_now") {
        retries += 1;
        bump();
        return send(res, 200, { result: null });
      }
      if (cmd === "quit") {
        quit = true;
        return send(res, 200, { result: null });
      }
      if (cmd === "set_recent") {
        const next = Boolean(args.recent);
        if (next !== recent) {
          recent = next;
          bump();
        }
        return send(res, 200, { result: recent });
      }
      if (cmd === "get_settings") return send(res, 200, { result: settingsSnapshot() });
      if (cmd === "set_appearance") {
        const body = args.settings && typeof args.settings === "object" ? args.settings : args;
        if (typeof body.shell === "string" && body.shell.trim()) shellId = body.shell.trim();
        if (body.characters && typeof body.characters === "object") characters = body.characters;
        if (typeof body.notifications === "boolean") notifications = body.notifications;
        return send(res, 200, { result: settingsSnapshot() });
      }
      if (cmd === "attend") return send(res, 200, { result: null });
      if (cmd === "alert_snapshot") return send(res, 200, { result: alert });
      if (cmd === "show_alert" || cmd === "hide_alert") {
        alert = cmd === "show_alert" ? args.payload : null;
        writeClients(`event: alert-update\ndata: ${JSON.stringify(alert)}\n\n`);
        return send(res, 200, { result: null });
      }
      if (cmd === "dismiss_alert") {
        writeClients(`event: alert-dismiss\ndata: ${JSON.stringify(args.key)}\n\n`);
        return send(res, 200, { result: null });
      }
      if (cmd === "open_alert_session") {
        placement = "expanded";
        if (alert?.key === args.key) {
          alert = null;
          writeClients("event: alert-update\ndata: null\n\n");
        }
        const payload = { key: args.key, id: args.id, chrome: windowSnapshot() };
        writeClients(`event: alert-open\ndata: ${JSON.stringify(payload)}\n\n`);
        return send(res, 200, { result: null });
      }
      if (cmd === "notify") {
        notes.push({ title: String(args.title ?? ""), body: String(args.body ?? "") });
        return send(res, 200, { result: null });
      }
      if (cmd === "window_state") return send(res, 200, { result: windowSnapshot() });
      if (cmd === "set_placement") {
        const next = args.placement === "collapsed" ? "collapsed" : "expanded";
        placement = next;
        return send(res, 200, { result: windowSnapshot() });
      }
      if (cmd === "set_launch_at_login") {
        launchAtLogin = Boolean(args.enabled);
        return send(res, 200, { result: windowSnapshot() });
      }
      if (cmd === "set_scale") {
        if (placement !== "collapsed") {
          if (screen) screenScale = clampScale(Number(args.scale), true);
          else shellScale = clampScale(Number(args.scale), false);
        }
        return send(res, 200, { result: windowSnapshot() });
      }
      if (cmd === "set_screen") {
        screen = Boolean(args.enabled);
        if (screen && placement === "collapsed") placement = "expanded";
        return send(res, 200, { result: windowSnapshot() });
      }
      if (cmd === "drop_feed") {
        for (const ctrl of controllers.values()) ctrl.abort();
        return send(res, 200, { result: null });
      }
      if (cmd === "stall_feed") {
        holdConnecting = Boolean(args.on);
        if (holdConnecting) {
          const servers = activeServers();
          publish({
            server: servers[0] ?? "",
            links: servers.map((url) => ({ url, label: hostLabel(url), status: "connecting", error: null })),
            status: "connecting",
            error: null,
            retry_at_ms: null,
            summary: null,
            reconnecting: false,
          });
        } else {
          emit();
        }
        return send(res, 200, { result: null });
      }
      if (cmd === "drag_window") {
        drags += 1;
        return send(res, 200, { result: null });
      }
      if (cmd === "open_advanced") return send(res, 200, { result: { inline: true } });
      if (cmd === "fit_window") {
        const width = Number(args.width);
        const height = Number(args.height);
        fits.push({ width, height });
        return send(res, 200, { result: null });
      }
      if (cmd === "set_servers") {
        try {
          const next = normalizeServers(Array.isArray(args.servers) ? args.servers : []);
          const changed = mode !== "servers" || next.join("\n") !== servers.join("\n");
          mode = "servers";
          servers = next;
          writeFileSync(values.config, `${JSON.stringify({ version: 2, servers }, null, 2)}\n`);
          publishConfig();
          if (changed) bump();
          return send(res, 200, { result: { servers } });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      send(res, 404, { error: `unknown command ${cmd}` });
    });
    return;
  }
  res.writeHead(404).end();
}).listen(Number(values.port), "127.0.0.1", () => {
  console.log(`codex-live bridge on http://127.0.0.1:${values.port}`);
  loop();
});
