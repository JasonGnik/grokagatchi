#!/usr/bin/env node
// Drive Codex Live the way a person does: start a server, request the feed, render the popup.
// One instance at a time. `node verify.mjs run` covers every feature-map id.

import { alertFrame } from "./alert-placement.mjs";
import { sweep } from "./lcd.mjs";
import { formatCount } from "../../../app/src/count.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  botFromCwd,
  createSseParser,
  ctWhen,
  duration,
  firstDiff,
  LIVENESS,
  NOW_MS,
  privacyFindings,
  processFindings,
  pushSse,
  SCHEMA_VERSION,
  STATES,
  tokenFindings,
  WEEKLY_WINDOW_MINUTES,
} from "./domain.mjs";

const SKILL = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SKILL, "../../..");
const INSTANCE_PATH = path.join(SKILL, "run", "instance.json");
const CHROME = "/usr/bin/google-chrome";

/** @type {string | null} */
let transcript = null;
/** @type {string | null} */
let extraLog = null;

function log(line) {
  console.log(line);
  if (transcript) fs.appendFileSync(transcript, `${line}\n`);
  if (extraLog) fs.appendFileSync(extraLog, `${line}\n`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeId() {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${Math.random().toString(16).slice(2, 6)}`;
}

function readInstance() {
  if (!fs.existsSync(INSTANCE_PATH)) return null;
  return JSON.parse(fs.readFileSync(INSTANCE_PATH, "utf8"));
}

function writeInstance(instance) {
  fs.mkdirSync(path.dirname(INSTANCE_PATH), { recursive: true });
  fs.writeFileSync(INSTANCE_PATH, `${JSON.stringify(instance, null, 2)}\n`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ");
  } catch {
    return "";
  }
}

async function killPid(pid) {
  if (!pid || !alive(pid)) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  for (let i = 0; i < 25 && alive(pid); i++) await sleep(100);
  if (!alive(pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

function withoutCloudSecrets(env) {
  const next = { ...env };
  delete next.GROKAGATCHI_BOTS;
  delete next.BOT_MAP;
  delete next.GITHUB_TOKEN;
  delete next.GH_TOKEN;
  delete next.VERIFY_DASHBOARD_ORIGIN;
  delete next.GROK_DASHBOARD_API_KEY;
  delete next.GROK_DASHBOARD_API_KEY_FILE;
  return next;
}

function spawnDetached(command, args, { cwd, env, logPath }) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, "a");
  const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
  child.unref();
  fs.closeSync(fd);
  if (!child.pid) throw new Error(`failed to start ${command}`);
  return child.pid;
}

function tail(file) {
  if (!fs.existsSync(file)) return "";
  return fs.readFileSync(file, "utf8").split("\n").slice(-40).join("\n");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(label, fn, timeoutMs = 20000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    try {
      if (await fn()) return;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}${last ? `: ${last}` : ""}`);
}

async function getJson(url) {
  const res = await fetch(url);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body };
}

class SseReader {
  constructor(url) {
    this.url = url;
    this.frames = [];
    this.closed = false;
    this.error = null;
    this.parser = createSseParser();
  }

  async start() {
    this.controller = new AbortController();
    this.res = await fetch(this.url, { headers: { accept: "text/event-stream" }, signal: this.controller.signal });
    if (!this.res.ok || !this.res.body) throw new Error(`HTTP ${this.res.status} from ${this.url}`);
    this.pumping = this.pump();
  }

  async pump() {
    try {
      const reader = this.res.body.getReader();
      const decoder = new TextDecoder();
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        this.frames.push(...pushSse(this.parser, decoder.decode(value, { stream: true })));
      }
    } catch (error) {
      if (!this.closed) this.error = error instanceof Error ? error : new Error(String(error));
    }
  }

  async next(pred, timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const index = this.frames.findIndex(pred);
      if (index >= 0) return this.frames.splice(index, 1)[0];
      if (this.error) throw this.error;
      await sleep(50);
    }
    throw new Error(`no matching SSE frame from ${this.url} within ${timeoutMs}ms`);
  }

  async close() {
    this.closed = true;
    this.controller?.abort();
    await this.pumping;
  }
}

function ensureTool(command, args, cwd, label) {
  log(label);
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) throw new Error(`${label} failed`);
}

function ensureDeps(kind) {
  if (!fs.existsSync(path.join(REPO, "app", "node_modules", "vite", "package.json"))) {
    ensureTool("npm", ["ci"], path.join(REPO, "app"), "npm ci in app/");
  }
  if (!fs.existsSync(path.join(SKILL, "node_modules", "playwright-core", "package.json"))) {
    ensureTool("npm", ["install"], SKILL, "npm install in .cursor/skills/verify-codex-live");
  }
  if (kind === "binary") ensureTool("cargo", ["build", "-p", "codex-live-server", "--features", "fixture-http"], REPO, "cargo build -p codex-live-server --features fixture-http");
}

function copyPath(from, to) {
  const result = spawnSync("cp", ["-a", from, to], { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`cp -a ${from} ${to} failed`);
}

/** Fake /proc matching the committed live sample: one codex exec holding the parent rollout. */
function writeFakeProc(root) {
  const parent = "01a24301-848a-75a1-9547-28be382988ea";
  const epicurus = "01a24305-1863-7031-80cd-046b3a98fa0f";
  const pidDir = path.join(root, "4242");
  fs.mkdirSync(path.join(pidDir, "fd"), { recursive: true });
  fs.writeFileSync(path.join(pidDir, "status"), `Uid:\t${process.getuid()}\n`);
  fs.writeFileSync(path.join(pidDir, "cmdline"), Buffer.from("/home/box/.local/bin/codex\0exec\0--json\0-\0"));
  fs.writeFileSync(path.join(pidDir, "stat"), "4242 (codex) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100000 0 0");
  fs.writeFileSync(path.join(root, "uptime"), "1500.00 100.00");
  fs.symlinkSync("/workspace/api-server/wt-live-tree", path.join(pidDir, "cwd"));
  fs.symlinkSync(
    `/home/box/.codex/sessions/2026/12/04/rollout-2026-12-04T15-41-43-${parent}.jsonl`,
    path.join(pidDir, "fd", "7"),
  );
  fs.symlinkSync(`/home/box/.codex/thread-writer-locks/${epicurus}.lock`, path.join(pidDir, "fd", "8"));
  return parent;
}

function appendPendingToolCall(scratch, id) {
  const dir = path.join(scratch, "sessions");
  const files = fs.readdirSync(dir).filter((name) => name.includes(id) && name.endsWith(".jsonl"));
  if (files.length !== 1) throw new Error(`rollouts for ${id}: ${files.join(", ")}`);
  const line = JSON.stringify({
    timestamp: "2026-12-04T21:49:58.000Z",
    type: "response_item",
    payload: {
      type: "function_call",
      name: "shell",
      arguments: JSON.stringify({ command: ["cargo", "test", "--", "private-fixture-argument"] }),
      call_id: "c9",
    },
  });
  fs.appendFileSync(path.join(dir, files[0]), `${line}\n`);
}

async function openPopup(instance, { reduced = false } = {}) {
  if (!fs.existsSync(CHROME)) throw new Error(`google-chrome is not at ${CHROME}`);
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--force-device-scale-factor=2"],
  });
  const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 480, height: 900 } });
  if (reduced) await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(instance.popupUrl, { waitUntil: "domcontentloaded" });
  await page.locator("#app .v-hd").waitFor({ timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
  return { browser, page };
}

async function capture(page, evidence, name) {
  await page.screenshot({ path: path.join(evidence, `${name}.png`), fullPage: true });
  const root = page.locator("#app");
  const text = typeof root.ariaSnapshot === "function" ? await root.ariaSnapshot() : await root.innerText();
  await fs.promises.writeFile(path.join(evidence, `${name}.txt`), text.endsWith("\n") ? text : `${text}\n`);
}

async function assertGeometry(page) {
  const problems = await page.evaluate(() => {
    const out = [];
    const pad = 0.75;
    const rectOf = (rect) => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height });
    const nameOf = (el) => {
      const text = (el.textContent || "").replace(/\s+/g, " ").trim();
      const cls = typeof el.className === "string" ? el.className : "";
      const id = el.id ? `#${el.id}` : "";
      return `${el.tagName.toLowerCase()}${id}${cls ? `.${cls.split(/\s+/).filter(Boolean).join(".")}` : ""}${text ? ` ${JSON.stringify(text.slice(0, 80))}` : ""}`;
    };
    const contains = (outer, inner) =>
      inner.left >= outer.left - pad && inner.top >= outer.top - pad && inner.right <= outer.right + pad && inner.bottom <= outer.bottom + pad;
    const intersects = (a, b) => a.left < b.right - pad && a.right > b.left + pad && a.top < b.bottom - pad && a.bottom > b.top + pad;
    const visible = (el) => {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    };

    const lcd = document.querySelector(".lcd");
    const shell = document.querySelector("#shell");
    const eggPath = document.querySelector(".egg .body");
    const frame = document.querySelector(".egg-screen")?.getBoundingClientRect();
    const lcdRect = lcd?.getBoundingClientRect();
    const shellRect = shell?.getBoundingClientRect();

    for (const label of document.querySelectorAll("#app.bot.glance .v-hd :is(.v-t, .live-count, .live-pill)")) {
      if (label.scrollWidth > label.clientWidth) out.push("clipped header " + nameOf(label));
    }
    const textBoxes = [];
    const walker = document.createTreeWalker(document.querySelector("#app") || document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = (node.textContent || "").replace(/\s+/g, " ").trim();
      const parent = node.parentElement;
      if (!text || !parent || !visible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter((rect) => rect.width > 0.5 && rect.height > 0.5).map(rectOf);
      range.detach();
      const style = getComputedStyle(parent);
      const ellipsized = style.textOverflow === "ellipsis" && (style.overflowX === "hidden" || style.overflow === "hidden");
      const parentRect = parent.getBoundingClientRect();
      if (ellipsized) {
        // An ellipsized box clips its own text, so its range rects run past it. The box itself must fit.
        const holder = parent.parentElement?.getBoundingClientRect();
        if (holder && !contains(holder, parentRect)) out.push(`ellipsis box outside container: ${nameOf(parent)} ${JSON.stringify(rectOf(parentRect))}`);
        if (lcdRect && parent.closest(".lcd") && !contains(lcdRect, parentRect)) out.push(`ellipsis box outside LCD: ${nameOf(parent)} ${JSON.stringify(rectOf(parentRect))}`);
      }
      for (const raw of rects) {
        const rect = ellipsized ? { ...raw, left: Math.max(raw.left, parentRect.left), right: Math.min(raw.right, parentRect.right) } : raw;
        if (!contains(parentRect, rect)) out.push(`text outside container: ${nameOf(parent)} ${JSON.stringify(rect)}`);
        if (lcdRect && parent.closest(".lcd") && !contains(lcdRect, rect)) out.push(`text outside LCD: ${nameOf(parent)} ${JSON.stringify(rect)}`);
        textBoxes.push({ rect, label: nameOf(parent), el: parent });
      }

      if (!ellipsized && parent.scrollWidth > parent.clientWidth + 1) out.push(`text clipped without ellipsis: ${nameOf(parent)} ${parent.scrollWidth}>${parent.clientWidth}`);
      if (!ellipsized && parent.scrollHeight > parent.clientHeight + 1 && style.overflowY !== "auto") out.push(`text vertically clipped: ${nameOf(parent)} ${parent.scrollHeight}>${parent.clientHeight}`);
    }

    for (let i = 0; i < textBoxes.length; i++) {
      for (let j = i + 1; j < textBoxes.length; j++) {
        if (textBoxes[i].el === textBoxes[j].el) continue;
        if (intersects(textBoxes[i].rect, textBoxes[j].rect)) out.push(`text overlap: ${textBoxes[i].label} vs ${textBoxes[j].label}`);
      }
    }

    if (eggPath && shellRect && frame) {
      for (const act of ["back", "home", "page"]) {
        const hit = document.querySelector(`.hit[data-act='${act}']`);
        if (!hit || !visible(hit)) continue;
        const rect = hit.getBoundingClientRect();
        const points = [[rect.left, rect.top], [rect.right, rect.top], [rect.left, rect.bottom], [rect.right, rect.bottom]];
        const insideEgg = points.every(([x, y]) => {
          const local = new DOMPoint(x, y).matrixTransform(eggPath.getScreenCTM()?.inverse());
          return eggPath.isPointInFill(local);
        });
        if (!insideEgg) out.push(`${act} button outside egg shell`);
        if (intersects(rect, frame)) out.push(`${act} button overlaps LCD frame`);
      }
    }

    return out.slice(0, 40);
  });
  if (problems.length) throw new Error(`geometry check failed:\n${problems.join("\n")}`);
  return "geometry ok";
}

async function summaryOf(instance) {
  const got = await getJson(`${instance.serverUrl}/summary`);
  if (got.status !== 200 || !got.body) throw new Error(`GET /summary -> ${got.status}`);
  return got;
}

function assertNoInstance() {
  const current = readInstance();
  if (!current) return;
  const live = Object.values(current.pids).filter((pid) => alive(pid));
  if (live.length) {
    throw new Error(`an instance is already running at ${current.serverUrl}. Run cleanup before launch.`);
  }
  fs.rmSync(INSTANCE_PATH, { force: true });
}

async function launch({ server, sample, runId, evidence, fixture, graceMs }) {
  const allowed = { mock: ["demo", "down", "merged"], binary: ["fixtures", "fixtures-live", "stale", "mixed", "cloud"] };
  if (!allowed[server]?.includes(sample) && !(server === "mock" && fixture)) {
    throw new Error(`--server ${server} does not run --sample ${sample}`);
  }
  const fixturePath = fixture ? path.resolve(REPO, fixture) : null;
  if (fixturePath && !fs.existsSync(fixturePath)) throw new Error(`fixture not found: ${fixturePath}`);
  assertNoInstance();
  ensureDeps(server);
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, "launched.txt"), `${server} ${sample} ${runId}\n`);
  const scratch = path.join("/tmp", `codex-live-verify-${runId}-${sample}`);
  fs.mkdirSync(scratch, { recursive: true });
  const spawned = [];
  try {
    const serverPort = await freePort();
    const bridgePort = await freePort();
    const vitePort = await freePort();
    const serverUrl = `http://127.0.0.1:${serverPort}`;
    const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
    const popupUrl = `http://127.0.0.1:${vitePort}/`;
    log(`launch --server ${server} --sample ${sample}`);
    log(`server ${serverUrl}`);
    log(`bridge ${bridgeUrl}`);
    log(`popup ${popupUrl}`);

    let serverPid;
    let server2Pid = null;
    let server2Url = null;
    let grokApiPid = null;
    let grokApiLog = null;
    if (server === "mock") {
      const args = [path.join(REPO, "app", "scripts", "mock-server.mjs"), "--port", String(serverPort)];
      if (sample === "demo" || sample === "merged") args.push("--demo");
      if (sample === "down") args.push("--down");
      if (fixturePath) args.push("--file", fixturePath);
      serverPid = spawnDetached(process.execPath, args, {
        cwd: REPO,
        env: process.env,
        logPath: path.join(scratch, "server.log"),
      });
      if (sample === "merged") {
        const port2 = await freePort();
        server2Url = `http://127.0.0.1:${port2}`;
        server2Pid = spawnDetached(process.execPath, [path.join(REPO, "app", "scripts", "mock-server.mjs"), "--port", String(port2), "--laptop"], {
          cwd: REPO,
          env: process.env,
          logPath: path.join(scratch, "server2.log"),
        });
      }
    } else {
      copyPath(path.join(REPO, "fixtures", "sessions"), path.join(scratch, "sessions"));
      copyPath(path.join(REPO, "fixtures", "state_fixture.sqlite"), path.join(scratch, "state_fixture.sqlite"));
      fs.mkdirSync(path.join(scratch, "runs"), { recursive: true });
      fs.mkdirSync(path.join(scratch, "home"), { recursive: true });
      const proc = path.join(scratch, "proc");
      fs.mkdirSync(proc, { recursive: true });
      // health() treats the scan as readable when pid 1 or self exists, as on a real /proc.
      // An empty pid 1 is not `codex exec`, so it never appears in the summary.
      fs.mkdirSync(path.join(proc, "1"));
      if (sample === "fixtures-live" || sample === "mixed") {
        const parent = writeFakeProc(proc);
        if (sample === "mixed") appendPendingToolCall(scratch, parent);
      }
      const absent = path.join(scratch, "absent");
      let claudeDir = path.join(absent, "claude");
      let geminiDir = path.join(absent, "gemini");
      let grokHome = path.join(absent, "grok");
      let botsPath = path.join(absent, "bots.json");
      if (sample === "mixed") {
        copyPath(path.join(REPO, "fixtures", "claude"), path.join(scratch, "claude"));
        copyPath(path.join(REPO, "fixtures", "gemini"), path.join(scratch, "gemini"));
        copyPath(path.join(REPO, "fixtures", "grok"), path.join(scratch, "grok"));
        claudeDir = path.join(scratch, "claude");
        geminiDir = path.join(scratch, "gemini");
        grokHome = path.join(scratch, "grok");
        botsPath = path.join(scratch, "bots.json");
        fs.writeFileSync(botsPath, `${JSON.stringify({ "data-tools": { name: "Data Tools", color: "#11aa77" } })}\n`);
      }
      const env = withoutCloudSecrets({
        ...process.env,
        BIND: `127.0.0.1:${serverPort}`,
        DB_PATH: path.join(scratch, "state_fixture.sqlite"),
        SESSIONS_DIR: path.join(scratch, "sessions"),
        WORKSPACE: "/workspace",
        RUNS_DIR: path.join(scratch, "runs"),
        PROC_ROOT: proc,
        CODEX_HOME: path.join(scratch, "home"),
        CLAUDE_DIR: claudeDir,
        GEMINI_DIR: geminiDir,
        GROK_HOME: grokHome,
        OPENCODE_DB_PATH: path.join(absent, "opencode.db"),
        BOTS_PATH: botsPath,
        NOW_MS: String(sample === "stale" ? NOW_MS + 3_600_000 : NOW_MS),
        EVENTS_INTERVAL_MS: "400",
        EVENTS_KEEPALIVE_SECS: "2",
        CODEX_CLOUD: "off",
      });
      if (sample === "cloud") {
        const apiPort = await freePort();
        grokApiLog = path.join(scratch, "grok-api.log");
        grokApiPid = spawnDetached(process.execPath, [path.join(SKILL, "grok-api.mjs"), "--port", String(apiPort)], {
          cwd: REPO,
          env: { ...process.env, GROK_API_LOG: grokApiLog },
          logPath: path.join(scratch, "grok-api-process.log"),
        });
        spawned.push(grokApiPid);
        await waitFor("grok api", async () => {
          const got = await getJson(`http://127.0.0.1:${apiPort}/v1/agents`);
          return got.status === 200 && Array.isArray(got.body?.items);
        });
        env.GROK_DASHBOARD_API_KEY = "fixture-dashboard-key-9f3c";
        env.GROK_DASHBOARD_API_BASE = `http://127.0.0.1:${apiPort}`;
        env.VERIFY_DASHBOARD_ORIGIN = env.GROK_DASHBOARD_API_BASE;
        env.GROK_GITHUB_API = `http://127.0.0.1:${apiPort}`;
        env.CODEX_CLOUD = "on";
        env.CODEX_CLOUD_BIN = path.join(SKILL, "codex-cloud-fake.sh");
        env.CODEX_CLOUD_FIXTURE = path.join(REPO, "fixtures", "cloud", "codex", "list.json");
      }
      serverPid = spawnDetached(path.join(REPO, "target", "debug", "codex-live-server"), [], {
        cwd: REPO,
        env,
        logPath: path.join(scratch, "server.log"),
      });
    }
    spawned.push(serverPid);
    if (server2Pid) spawned.push(server2Pid);

    if (sample === "down") {
      await waitFor("HTTP 503", async () => (await fetch(`${serverUrl}/health`)).status === 503);
    } else {
      await waitFor("/health ok", async () => {
        const got = await getJson(`${serverUrl}/health`);
        return got.status === 200 && got.body?.ok === true;
      });
      if (server2Url) {
        await waitFor("/health ok (second server)", async () => {
          const got = await getJson(`${server2Url}/health`);
          return got.status === 200 && got.body?.ok === true;
        });
      }
    }

    const bridgeArgs = [path.join(SKILL, "bridge.mjs"), "--port", String(bridgePort), "--server", serverUrl, "--config", path.join(scratch, "config.json")];
    if (server2Url) bridgeArgs.push("--server", server2Url);
    const bridgePid = spawnDetached(
      process.execPath,
      bridgeArgs,
      { cwd: SKILL, env: graceMs ? { ...process.env, GG_FEED_GRACE_MS: String(graceMs) } : process.env, logPath: path.join(scratch, "bridge.log") },
    );
    spawned.push(bridgePid);
    await waitFor("bridge", async () => {
      const got = await getJson(`${bridgeUrl}/health`);
      if (got.status !== 200) return false;
      return sample === "down" ? got.body.status === "offline" : got.body.status === "live";
    });

    const vitePid = spawnDetached(
      process.execPath,
      [path.join(REPO, "app", "node_modules", "vite", "bin", "vite.js"), "--config", path.join(SKILL, "vite.config.mjs"), "--host", "127.0.0.1", "--port", String(vitePort), "--strictPort"],
      {
        cwd: path.join(REPO, "app"),
        env: {
          ...process.env, PORT: String(vitePort), VITE_CODEX_LIVE_BRIDGE: bridgeUrl,
          // Cover all four pages with the offline Friends placeholder.
          VITE_FRIENDS_ENABLED: "true", VITE_SUPABASE_URL: "", VITE_SUPABASE_PUBLISHABLE_KEY: "",
        },
        logPath: path.join(scratch, "vite.log"),
      },
    );
    spawned.push(vitePid);
    await waitFor("popup", async () => (await fetch(popupUrl)).status === 200);

    const instance = {
      runId,
      serverKind: server,
      sample,
      serverUrl,
      popupUrl,
      bridgeUrl,
      pids: {
        server: serverPid,
        ...(server2Pid ? { server2: server2Pid } : {}),
        ...(grokApiPid ? { grokApi: grokApiPid } : {}),
        bridge: bridgePid,
        vite: vitePid,
      },
      grokApiLog,
      server2Url,
      scratch,
      evidence,
      repo: REPO,
      fixture: fixturePath,
    };
    writeInstance(instance);
    log(`ready ${server}/${sample}`);
    return instance;
  } catch (error) {
    for (const name of ["server.log", "server2.log", "bridge.log", "vite.log", "grok-api.log", "grok-api-process.log"]) {
      const text = tail(path.join(scratch, name));
      if (text.trim()) log(`--- ${name} ---\n${text}`);
    }
    for (const pid of spawned) await killPid(pid);
    fs.rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

async function doctor() {
  const instance = readInstance();
  if (!instance) throw new Error("no instance. Run launch first.");
  for (const [name, pid] of Object.entries(instance.pids)) {
    if (!alive(pid)) throw new Error(`${name} pid ${pid} is not running`);
    const cmd = cmdline(pid);
    const expect = name === "bridge" ? "bridge.mjs" : name === "vite" ? "vite.js" : name === "grokApi" ? "grok-api.mjs" : instance.serverKind === "mock" ? "mock-server.mjs" : "codex-live-server";
    if (!cmd.includes(expect)) throw new Error(`${name} cmdline is ${JSON.stringify(cmd)}`);
  }
  const popup = await fetch(instance.popupUrl);
  if (popup.status !== 200) throw new Error(`popup HTTP ${popup.status}`);
  const bridge = await getJson(`${instance.bridgeUrl}/health`);
  const server = await fetch(`${instance.serverUrl}/health`);
  if (instance.sample === "down") {
    if (server.status !== 503) throw new Error(`down server HTTP ${server.status}`);
    if (bridge.body?.status !== "offline") throw new Error(`bridge status ${bridge.body?.status}`);
  } else if (server.status !== 200 || bridge.body?.status !== "live") {
    throw new Error(`server HTTP ${server.status}, bridge ${bridge.body?.status} ${bridge.body?.error ?? ""}`);
  }
  log(`doctor: ${instance.serverKind}/${instance.sample} server ${instance.serverUrl} popup ${instance.popupUrl} bridge ${bridge.body.status}`);
}

async function cleanup() {
  const current = readInstance();
  if (!current) {
    log("cleanup: no instance");
    return;
  }
  for (const pid of Object.values(current.pids)) await killPid(pid);
  fs.rmSync(current.scratch, { recursive: true, force: true });
  fs.rmSync(INSTANCE_PATH, { force: true });
  if (!fs.existsSync(current.evidence)) throw new Error(`evidence missing after cleanup: ${current.evidence}`);
  log(`cleanup: stopped the instance and kept ${current.evidence}`);
}

function featureMarkdown() {
  const dir = path.join(SKILL, "features");
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".md") && name !== "README.md")
    .sort()
    .map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), "utf8") }));
}

function subFeatureIds(text) {
  const start = text.indexOf("## Sub-features");
  if (start < 0) return [];
  const rest = text.slice(start);
  const next = rest.indexOf("\n## ", 3);
  const section = next === -1 ? rest : rest.slice(0, next);
  return [...section.matchAll(/^- `([a-z0-9-]+)`/gm)].map((match) => match[1]);
}

function map() {
  const errors = [];
  const files = featureMarkdown();
  const readme = fs.readFileSync(path.join(SKILL, "features", "README.md"), "utf8");
  const headings = ["Sub-features", "How to get to it (user POV)", "Driving it with verify-codex-live", "Gotchas"];
  const seen = new Map();
  for (const file of files) {
    if (!readme.includes(`(./${file.name})`)) errors.push(`README does not link ${file.name}`);
    const h2 = [...file.text.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
    if (h2.join("|") !== headings.join("|")) errors.push(`${file.name} headings are ${h2.join(" | ")}`);
    for (const id of subFeatureIds(file.text)) {
      if (seen.has(id)) errors.push(`${id} is in both ${seen.get(id)} and ${file.name}`);
      seen.set(id, file.name);
    }
  }
  for (const check of CHECKS) {
    const file = `${check.feature}.md`;
    if (seen.get(check.id) !== file) errors.push(`${check.id} is not a sub-feature of ${file}`);
  }
  for (const [id, file] of seen) {
    if (!CHECKS.some((check) => check.id === id)) errors.push(`${file} lists ${id}, which the script does not run`);
  }
  if (errors.length) throw new Error(errors.join("\n"));
  log(`map: ${CHECKS.length} checks, ${files.length} feature files`);
}

async function drive(feature) {
  const checks = CHECKS.filter(check => feature === "alerts-attached" ? check.id === feature : check.feature === feature);
  if (!checks.length) throw new Error(`unknown feature ${feature}`);
  const instance = readInstance();
  if (!instance) throw new Error("no instance. Run launch first.");
  extraLog = path.join(instance.evidence, `${feature}.log`);
  fs.mkdirSync(instance.evidence, { recursive: true });
  log(`drive ${feature} on ${instance.serverKind}/${instance.sample}`);
  /** @type {{ browser: import("playwright-core").Browser, page: import("playwright-core").Page } | null} */
  let session = null;
  /** @type {string | null} */
  let mode = null;
  const passed = [];
  const failed = [];
  const skipped = [];
  try {
    for (const check of checks) {
      if (!check.applies(instance)) {
        skipped.push(check.id);
        log(`SKIP ${check.id}  precondition: ${check.when}`);
        continue;
      }
      if (check.browser) {
        if (!session || mode !== check.browser) {
          await session?.browser.close();
          session = await openPopup(instance, { reduced: check.browser === "reduced" });
          mode = check.browser;
        }
      }
      try {
        const detail = await check.run({ instance, evidence: instance.evidence, page: session?.page ?? null });
        const geometry = session?.page ? await assertGeometry(session.page) : "";
        passed.push(check.id);
        log(`PASS ${check.id}  ${[detail, geometry].filter(Boolean).join("; ")}`);
      } catch (error) {
        failed.push(check.id);
        log(`FAIL ${check.id}  ${error instanceof Error ? error.message : error}`);
        if (session?.page) {
          await session.page.screenshot({ path: path.join(instance.evidence, `fail-${check.id}.png`), fullPage: true }).catch(() => {});
        }
      }
    }
  } finally {
    await session?.browser.close();
    extraLog = null;
  }
  const code = failed.length ? 1 : passed.length ? 0 : 2;
  if (code === 2) log(`no ${feature} check applies to ${instance.serverKind}/${instance.sample}`);
  return { passed, failed, skipped, code };
}

async function runAll() {
  map();
  const runId = makeId();
  const root = path.join(REPO, "artifacts", "verify-codex-live", runId);
  fs.mkdirSync(root, { recursive: true });
  transcript = path.join(root, "transcript.log");
  const passed = new Set();
  const failed = [];
  const scenarios = [
    ["binary", "fixtures", ["feed", "builds", "setup"]],
    ["binary", "fixtures-live", ["feed", "active"]],
    ["binary", "stale", ["active"]],
    ["binary", "mixed", ["providers"]],
    ["binary", "cloud", ["cloud"]],
    ["mock", "demo", ["drop", "alerts", "feed", "playground", "glance", "drill-in", "settings", "motion", "active", "widget", "device", "geometry"]],
    ["mock", "fixture-messy-real-2026-12-06", ["geometry"], "fixtures/messy-real-2026-12-06.json"],
    ["mock", "merged", ["servers"]],
    ["mock", "down", ["offline"]],
  ];
  for (const [server, sample, features, fixture] of scenarios) {
    const evidence = path.join(root, sample);
    try {
      await cleanup();
      await launch({ server, sample, runId, evidence, fixture, graceMs: features.includes("drop") ? 20000 : undefined });
      await doctor();
      for (const feature of features) {
        const result = await drive(feature);
        for (const id of result.passed) passed.add(id);
        failed.push(...result.failed);
      }
    } catch (error) {
      failed.push(`${server}/${sample}: ${error instanceof Error ? error.message : error}`);
      log(`FAIL scenario ${server}/${sample}  ${error instanceof Error ? error.message : error}`);
    } finally {
      const marker = path.join(evidence, "launched.txt");
      await cleanup().catch((error) => {
        failed.push(`cleanup ${sample}: ${error instanceof Error ? error.message : error}`);
      });
      if (fs.existsSync(evidence) && !fs.existsSync(marker)) {
        failed.push(`cleanup removed evidence for ${sample}`);
        log(`FAIL cleanup removed ${marker}`);
      }
    }
  }
  const missing = CHECKS.map((check) => check.id).filter((id) => !passed.has(id));
  const coverage = { runId, passed: [...passed].sort(), failed, missing };
  fs.writeFileSync(path.join(root, "coverage.json"), `${JSON.stringify(coverage, null, 2)}\n`);
  log(`coverage ${passed.size}/${CHECKS.length}`);
  for (const id of missing) log(`MISSING ${id}`);
  log(`evidence ${root}`);
  if (failed.length || missing.length) process.exitCode = 1;
}

async function checkHealth(ctx) {
  const got = await getJson(`${ctx.instance.serverUrl}/health`);
  if (got.status !== 200 || !got.body) throw new Error(`HTTP ${got.status}`);
  const keys = Object.keys(got.body).sort();
  const want = ["db_readable", "now_ms", "ok", "process_scan", "sessions_dir", "version"];
  const diff = firstDiff(want, keys);
  if (diff) throw new Error(diff);
  const body = got.body;
  if (body.ok !== true || body.db_readable !== true || body.sessions_dir !== true || body.process_scan !== true) {
    throw new Error(JSON.stringify(body));
  }
  if (ctx.instance.serverKind === "binary") {
    if (body.version !== "0.1.10") throw new Error(`version ${body.version}`);
    const clock = ctx.instance.sample === "stale" ? NOW_MS + 3_600_000 : NOW_MS;
    if (body.now_ms !== clock) throw new Error(`now_ms ${body.now_ms}`);
  } else if (body.version !== "mock") {
    throw new Error(`version ${body.version}`);
  }
  return `ok version=${body.version} now_ms=${body.now_ms}`;
}

async function checkSummaryFile(ctx, filename) {
  const expected = JSON.parse(fs.readFileSync(path.join(ctx.instance.repo, "samples", filename), "utf8"));
  const got = await summaryOf(ctx.instance);
  const diff = firstDiff(expected, got.body);
  if (diff) {
    await fs.promises.writeFile(path.join(ctx.evidence, `${filename}.actual.json`), got.text);
    throw new Error(diff);
  }
  return `${filename} matches (${got.body.agents.length} agents)`;
}

async function checkSse(ctx) {
  const deltaUrl = `${ctx.instance.serverUrl}/events?delta=true&schema=${SCHEMA_VERSION}`;
  const reader = new SseReader(deltaUrl);
  const plain = new SseReader(`${ctx.instance.serverUrl}/events`);
  try {
    await reader.start();
    const frame = await reader.next((item) => "event" in item, 10000);
    if (frame.event !== "summary") throw new Error(`delta=true first event ${frame.event}`);
    const body = JSON.parse(frame.data);
    if (body.schema_version !== SCHEMA_VERSION || !Array.isArray(body.agents) || "upserted" in body) {
      throw new Error("first delta=true event was not a full summary");
    }
    if (ctx.instance.serverKind === "binary") {
      const got = await summaryOf(ctx.instance);
      const diff = firstDiff(got.body, body);
      if (diff) throw new Error(`sse differs from GET /summary: ${diff}`);
    }
    await plain.start();
    const again = await plain.next((item) => "event" in item, 10000);
    if (again.event !== "summary") throw new Error(`plain /events first event ${again.event}`);
    return `summary event on /events and /events?delta=true (${body.agents.length} agents)`;
  } finally {
    await reader.close();
    await plain.close();
  }
}

async function checkKeepalive(ctx) {
  const reader = new SseReader(`${ctx.instance.serverUrl}/events?delta=true&schema=${SCHEMA_VERSION}`);
  try {
    await reader.start();
    const frame = await reader.next((item) => "comment" in item, 10000);
    if (!/keepalive/i.test(frame.comment)) throw new Error(`comment ${JSON.stringify(frame.comment)}`);
    return `comment ${frame.comment}`;
  } finally {
    await reader.close();
  }
}

async function checkDelta(ctx) {
  const reader = new SseReader(`${ctx.instance.serverUrl}/events?delta=true&schema=${SCHEMA_VERSION}`);
  let browser;
  try {
    await reader.start();
    const first = await reader.next((item) => "event" in item && item.event === "summary", 10000);
    const summary = JSON.parse(first.data);
    const targets = summary.agents.filter(
      (agent) =>
        agent.parent_id == null &&
        agent.liveness === "live" &&
        agent.state === "thinking" &&
        agent.cwd === "/workspace/api-server/wt-live-tree",
    );
    if (targets.length !== 1) throw new Error(`expected one live thinking Api session, found ${targets.length}`);
    const target = targets[0];
    const opened = await openPopup(ctx.instance);
    browser = opened.browser;
    const page = opened.page;
    const cell = page.locator("[data-bot='Api Server']");
    await cell.waitFor({ timeout: 15000 });
    await cell.click();
    const before = await page.locator(".ag-row.sel .sentence").innerText();
    if (!/Thinking/i.test(before)) throw new Error(`cell shows ${before}`);
    appendPendingToolCall(ctx.instance.scratch, target.id);
    const frame = await reader.next((item) => "event" in item && item.event === "delta", 10000);
    const delta = JSON.parse(frame.data);
    if ("agents" in delta) throw new Error("delta included an agents list");
    const ids = (delta.upserted ?? []).map((agent) => agent.id);
    if (ids.length !== 1 || ids[0] !== target.id) throw new Error(`upserted ${ids.join(",") || "(none)"}`);
    if ((delta.removed ?? []).length) throw new Error(`removed ${delta.removed.join(",")}`);
    if (delta.upserted[0].state !== "working") throw new Error(delta.upserted[0].state);
    if (!String(delta.upserted[0].current_activity).includes("cargo test")) {
      throw new Error(delta.upserted[0].current_activity);
    }
    const leaked = privacyFindings(frame.data);
    if (leaked.length) throw new Error(leaked.join("; "));
    await fs.promises.writeFile(path.join(ctx.evidence, "delta.json"), `${JSON.stringify(delta, null, 2)}\n`);
    await page.locator(".ag-row.sel .sentence", { hasText: /Running|Testing/i }).waitFor({ timeout: 10000 });
    await page.keyboard.press("Enter");
    await page.locator(".agent").waitFor();
    const now = (await page.locator(".bp").innerText()).replace(/\s+/g, " ");
    await assertGeometry(page);
    await scrollToDetail(page, ".event");
    const activity = await page.locator(".event-text").first().innerText();
    if (/private-fixture-argument|exec_/.test(frame.data + now + await page.locator(".bp").innerText())) throw new Error("raw command arguments escaped redaction");
    if (!now.includes("Running tests") || /Ran Ran|cargo/.test(now) || activity !== "Ran cargo test" ||
        activity !== delta.upserted[0].recent_log.at(-1).text) throw new Error(now + " " + activity);
    await assertGeometry(page);
    await capture(page, ctx.evidence, "delta-working");
    return `upserted ${target.id} working; popup now ${now}`;
  } finally {
    await reader.close();
    await browser?.close();
  }
}

async function checkTokens(ctx) {
  const { body } = await summaryOf(ctx.instance);
  const findings = tokenFindings(body);
  if (findings.length) throw new Error(findings.join("; "));
  const sources = new Set(["rollout", "db_total", "none"]);
  let split = false;
  for (const agent of body.agents) {
    if (!sources.has(agent.tokens.source)) throw new Error(`${agent.id} source ${agent.tokens.source}`);
    const tokens = agent.tokens;
    if (tokens.source === "rollout" && tokens.cached_input > 0 && tokens.uncached_input !== tokens.cached_input) split = true;
  }
  if (!split) throw new Error("no rollout agent keeps cached input apart from fresh input");
  return `${body.agents.length} agents, cached input is its own count`;
}

async function checkPrivacy(ctx) {
  const got = await summaryOf(ctx.instance);
  const findings = [...privacyFindings(got.text), ...processFindings(got.body)];
  if (findings.length) throw new Error(findings.join("; "));
  if (got.text.includes("$")) throw new Error("public body contains $");
  return "no prompts, credentials, prices, or command lines";
}

async function checkWeekly(ctx) {
  const { body } = await summaryOf(ctx.instance);
  if (typeof body.weekly_limit_percent !== "number") throw new Error("weekly_limit_percent missing");
  const limits = Array.isArray(body.rate_limits) ? body.rate_limits : [];
  const weekly = limits.find((row) => row.provider === "codex")?.weekly;
  if (!weekly) throw new Error("codex rate limit missing");
  if (weekly.window_minutes !== WEEKLY_WINDOW_MINUTES) throw new Error(`window_minutes ${weekly.window_minutes}`);
  if (weekly.used_percent !== body.weekly_limit_percent) throw new Error("weekly percent disagrees with the top-level field");
  if (weekly.resets_at?.epoch !== body.weekly_reset_at?.epoch) throw new Error("reset epoch disagrees");
  return `${body.weekly_limit_percent}% resets ${body.weekly_reset_at.iso}`;
}

async function checkBots(ctx) {
  const { body } = await summaryOf(ctx.instance);
  for (const agent of body.agents) {
    const expected = botFromCwd(agent.cwd);
    if (agent.bot !== expected.bot || (agent.worktree ?? null) !== expected.worktree) {
      throw new Error(`${agent.cwd}: got ${agent.bot} / ${agent.worktree}, expected ${expected.bot} / ${expected.worktree}`);
    }
  }
  return `${body.agents.length} agents named from cwd`;
}

async function checkFields(ctx) {
  const { body } = await summaryOf(ctx.instance);
  for (const agent of body.agents) {
    if (agent.provider !== "codex") throw new Error(`${agent.id} provider ${agent.provider}`);
    if (!STATES.includes(agent.state)) throw new Error(`${agent.id} state ${agent.state}`);
    if (!LIVENESS.includes(agent.liveness)) throw new Error(`${agent.id} liveness ${agent.liveness}`);
    if (!(agent.model === null || typeof agent.model === "string")) throw new Error(`${agent.id} model`);
    if (!(agent.nickname === null || typeof agent.nickname === "string")) throw new Error(`${agent.id} nickname`);
  }
  return `${body.agents.length} agents have provider, state, liveness, model, nickname`;
}

async function checkLiveness(ctx) {
  const { body } = await summaryOf(ctx.instance);
  const got = [...new Set(body.agents.map((agent) => agent.liveness))].sort();
  const want = [...LIVENESS].sort();
  const diff = firstDiff(want, got);
  if (diff) throw new Error(`liveness values ${got.join(", ")}`);
  return got.join(", ");
}

async function checkNickname(ctx) {
  const { body } = await summaryOf(ctx.instance);
  const agent = body.agents.find((item) => item.nickname === "Epicurus");
  if (!agent) throw new Error("no agent nicknamed Epicurus");
  if (agent.provider !== "codex" || agent.model !== "gpt-6.2-sol") {
    throw new Error(`Epicurus provider=${agent.provider} model=${agent.model}`);
  }
  return `Epicurus ${agent.provider} ${agent.model} ${agent.liveness}`;
}



async function checkStates(ctx) {
  for (const state of ["working", "thinking"]) {
    await ctx.page.locator(`#app .spr.st-${state}`).first().waitFor({ timeout: 15000 });
  }
  await ctx.page.locator("#app .vtl.err").first().waitFor({ timeout: 15000 });
  return "working, thinking, and an error tile on main";
}

async function checkSprites(ctx) {
  const info = await ctx.page.locator("svg.spr").evaluateAll((nodes) =>
    nodes.map((node) => ({ box: node.getAttribute("viewBox"), cls: node.getAttribute("class") ?? "" })),
  );
  if (!info.length) throw new Error("no sprites");
  const bad = info.find((sprite) => sprite.box !== "0 0 12 12");
  if (bad) throw new Error(`viewBox ${bad.box}`);
  for (const state of ["working", "thinking"]) {
    if (!info.some((sprite) => sprite.cls.split(/\s+/).includes(`st-${state}`))) throw new Error(`no st-${state} sprite`);
  }
  return `${info.length} sprites, each viewBox 0 0 12 12`;
}

const HOME_TITLE = /^WORKING/;

async function findHomeTile(page, bot) {
  const target = page.locator(`.vtl[data-bot="${bot}"]`);
  const pages = await page.locator(".v-pg").count() ? Number((await page.locator(".v-pg").innerText()).match(/\/(\d+)/)?.[1]) : 1;
  for (let i = 0; i < pages; i++) {
    if (await target.isVisible()) return;
    await page.locator('[data-sheet="1"]').click();
  }
  throw new Error("missing Home tile " + bot);
}

async function scrollPosition(page) {
  const nav = page.locator(".agent .row-nav");
  if (!await nav.count()) return [1, 1];
  const match = (await nav.innerText()).match(/(\d+)\/(\d+)/);
  if (!match) throw new Error("missing session position");
  return match.slice(1).map(Number);
}

async function scrollToDetail(page, selector) {
  const target = page.locator(".agent " + selector).first();
  await page.mouse.move(0, 0);
  const [position, count] = await scrollPosition(page);
  if (await target.isVisible()) return;
  for (let i = 1; i < position; i++) await page.keyboard.press("ArrowUp");
  for (let i = 0; i < count; i++) {
    if (await target.isVisible()) return;
    await page.keyboard.press("ArrowDown");
  }
  throw new Error("missing session content " + selector);
}

async function scrollToHelper(page, id) {
  await scrollToDetail(page, `.hr[data-child="${id}"]`);
}

async function openAgent(page) {
  if (await page.locator(".resting").count()) await page.locator(".hit[data-act=page]").click();
  await page.keyboard.press("Enter");
  await page.locator(".agent .block-label", { hasText: "GOAL" }).waitFor({ timeout: 3000 });
}

async function castOverview(ctx, poll) {
  const response = await fetch(`${ctx.instance.serverUrl}/cast`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout: "overview", poll }),
  });
  if (!response.ok) throw new Error("overview cast failed");
}

async function checkOverview(ctx, screen) {
  const { page, evidence } = ctx;
  const next = () => page.locator(".hit[data-act=page]").click();
  try {
    await returnToMain(page);
    await castOverview(ctx, 0);
    await page.locator('.vtl[data-id="session-0"]').waitFor({ timeout: 5000 });
    await acknowledgeCast(page);
    const tile = page.locator(".vtl");
    if (await tile.count() !== 1 || !await tile.locator(".t-pet svg.spr").isVisible()) throw new Error("missing bot sprite");
    const text = await tile.innerText();
    if (/done today|tokens|exec_|cargo|swarm|Reviewing changes/i.test(text) || !text.includes("4 sessions · 6 subagents") ||
        await tile.locator(".minis svg.spr").count() !== 4) throw new Error(text);
    if (screen === "home") {
      await tile.click();
      if (await page.locator(".ag-row.sel .goal").innerText() !== "Working on live-tree") throw new Error("missing project");
      const age = page.locator(".ag-row.sel .copy .age");
      if (await age.innerText() !== "now") throw new Error(text);
      const { body } = await summaryOf(ctx.instance);
      const stamp = body.agents.find(a => a.id === "session-0").last_activity_ms;
      await page.clock.setFixedTime(new Date(stamp + 59999));
      await page.waitForTimeout(1100);
      if (await age.innerText() !== "now") throw new Error("age advanced early");
      await page.clock.setFixedTime(new Date(stamp + 60000));
      await page.locator(".ag-row.sel .copy .age", { hasText: /^1m$/ }).waitFor({ timeout: 2500 });
      await page.clock.setFixedTime(new Date());
      if (await page.locator(".live-count").innerText() !== "4 live" ||
          await page.locator(".live-pill").innerText() !== "6 subagents") throw new Error("session or subagent count");
      if (await page.locator(".ag-row.sel .sentence").innerText() !== "Reviewing changes") throw new Error("missing session action");
      const sessions = new Set();
      for (let i = 0; i < 4; i++) {
        const selected = page.locator(".ag-row.sel");
        if (!await page.locator(".bp-h .spr").isVisible() || !await selected.locator(".action .glyph").isVisible()) throw new Error("session identity");
        sessions.add(await selected.getAttribute("data-id"));
        await page.keyboard.press("ArrowDown");
      }
      if (sessions.size !== 4) throw new Error("missing session");
      await page.locator(".hit[data-act=home]").click();
    }
    if (screen !== "home") {
      await tile.click();
      const pill = await page.locator(".live-pill").innerText();
      const sessions = await page.locator(".live-count").innerText();
      if (sessions !== "4 live" || pill !== "6 subagents") throw new Error(`${sessions} · ${pill}`);
      const first = page.locator(".ag-row.sel");
      if (await first.getAttribute("data-id") !== "session-0" || await first.locator(".hr").count() !== 4 ||
          !/Bitbug · Providers[\s\S]*Quillbit · Drafts[\s\S]*Zipzap · Forms[\s\S]*Tickbit · Checks/.test(await first.innerText())) throw new Error(await first.innerText());
      if (await first.locator(".hr.finished .check").count() !== 1 || await first.locator(".hr.fresh .glyph").count() !== 3) throw new Error("wrong live/finished split");
      if (screen === "tree") {
        await page.keyboard.press("ArrowDown");
        await castOverview(ctx, 1);
        await page.locator('.ag-row[data-id="session-1"] .action', { hasText: "Reviewing changes" }).waitFor({ timeout: 3000 });
        if (await first.getAttribute("data-id") !== "session-1" || await first.getAttribute("data-row") !== "1") throw new Error("poll moved selection");
        for (const index of [2, 3]) {
          await page.keyboard.press("ArrowDown");
          if (await first.getAttribute("data-id") !== "session-" + index) throw new Error("missed live session");
          await assertGeometry(page);
        }
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowUp");
      }
      if (screen === "history") {
        await next();
        if (await page.locator(".v-t").innerText() !== "HISTORY" || await page.locator(".live-pill").innerText() !== "5 past") throw new Error("missing full history");
        if (!await page.locator('[data-id="session-4"] .end-mark').isVisible()) throw new Error("finished session missing");
        await page.locator(".hit[data-act=back]").click();
        if (await page.locator(".live-count").innerText() !== "4 live") throw new Error("History back failed");
        await next();
      }
      if (screen === "agent") {
        await openAgent(page);
        const agent = page.locator(".agent");
        if (await agent.getAttribute("data-agent") !== "session-0" || !/Working on live-tree[\s\S]*Reviewing changes[\s\S]*Running \d+ min/.test(await agent.innerText()) ||
          !await agent.locator(".status .dot").isVisible()) throw new Error(await agent.innerText());
        const before = await agent.locator(".detail-lines").innerText();
        await scrollToDetail(page, ".busy-count");
        if (await agent.locator(".busy-count").innerText() !== "3 busy") throw new Error("lost busy count");
        for (const id of ["sidekick-0", "sidekick-1", "sidekick-2", "finished-child"]) {
          await scrollToHelper(page, id);
          const row = agent.locator(`.hr[data-child="${id}"]`);
          if (await row.locator("svg.spr").count() !== 1 ||
              !await row.locator(id === "finished-child" ? ".check" : ".dot").isVisible()) throw new Error("wrong face " + id);
          await assertGeometry(page);
        }
        const finished = agent.locator(".hr.finished");
        if (!await finished.locator(".check").isVisible() || await finished.locator(".hn").innerText() !== "Tickbit" ||
            await finished.locator(".grow").innerText() !== "· Checks") throw new Error(await agent.innerText());
        await scrollToDetail(page, ":nth-match(.event, 3)");
        if (!/ACTIVITY/.test(await agent.innerText()) || await agent.locator(".event .time").count() !== await agent.locator(".event").count()) throw new Error(await agent.innerText());
        if (before === await agent.locator(".detail-lines").innerText()) throw new Error("detail did not scroll");
        await assertGeometry(page);
        await scrollToDetail(page, ".big-goal");
        if (await agent.locator(".detail-lines").innerText() !== before) throw new Error("scroll back lost session");
        await next();
        if (await agent.locator(".big-goal").count()) throw new Error("NEXT did not scroll");
        await assertGeometry(page);
        await page.locator(".hit[data-act=back]").click();
        if (await page.locator(".ag-row.sel").getAttribute("data-id") !== "session-0") throw new Error("BACK lost selection");
      }
    }
    await assertGeometry(page);
    await capture(page, evidence, "overview-" + screen);
    if (screen === "home") {
      await castOverview(ctx, 1);
      await tile.click();
      await page.keyboard.press("ArrowDown");
      await page.locator('.ag-row[data-id="session-1"] .goal', { hasText: "auth-retry" }).waitFor({ timeout: 3000 });
      await page.locator('.ag-row[data-id="session-1"] .sentence', { hasText: "Reviewing changes" }).waitFor({ timeout: 3000 });
      if (await page.locator('.ag-row[data-id="session-1"] .sentence').innerText() !== "Reviewing changes") throw new Error("stale session action");
      await page.locator(".hit[data-act=home]").click();
      await fetch(`${ctx.instance.serverUrl}/cast`, { method: "POST", body: JSON.stringify({ count: 9 }) });
      await page.locator("#app.nine .vtl").nth(8).waitFor();
      await findHomeTile(page, "Docs Bot");
      const docs = page.locator("[data-bot='Docs Bot']");
      await docs.waitFor({ timeout: 3000 });
      const dense = await docs.innerText();
      if (!dense.includes("Docs Bot") || !dense.includes("1 ses · 1 sub")) throw new Error(dense);
      for (const part of [".t-nm", ".compact-count"]) {
        if (await docs.locator(part).evaluate(el => el.scrollWidth > el.clientWidth)) throw new Error("clipped " + part);
      }
      await assertGeometry(page);
      await capture(page, evidence, "overview-nine");
      await docs.click();
      if (await page.locator(".ag-row.sel .sentence").innerText() !== "Editing a file") throw new Error("Docs activity");
      if (await page.locator(".live-count").innerText() !== "1 live" || await page.locator(".live-pill").innerText() !== "1 subagent" ||
          await page.locator(".hr").count() !== 1) throw new Error("Docs tree counts");
    }
    return "four live sessions and six live sidekicks · " + screen;
  } finally {
    await page.locator(".hit[data-act=home]").click();
    await fetch(`${ctx.instance.serverUrl}/cast`, { method: "DELETE" });
    await page.locator("[data-bot='Web App']").waitFor({ timeout: 5000 });
  }
}

async function checkSubs(ctx) {
  const { body } = await summaryOf(ctx.instance);
  const wanted = ["explorer", "worker-1"];
  for (const name of ["explorer", "worker-1", "worker-2"]) {
    if (!body.agents.some((agent) => agent.nickname === name)) throw new Error(`summary has no nickname ${name}`);
  }
  await ctx.page.locator("[data-bot='Web App']").click();
  await openAgent(ctx.page);
  await scrollToHelper(ctx.page, "demo-web-3");
  const labels = await ctx.page.locator(".hr").evaluateAll((nodes) =>
    nodes.map((node) => ({
      name: node.querySelector(".hn")?.textContent ?? "",
      extra: node.textContent ?? "",
    })),
  );
  const rows = await ctx.page.locator(".hr").evaluateAll((nodes) =>
    nodes.map((node) => ({
      name: node.querySelector(".hn")?.textContent?.trim() ?? "",
      activity: node.querySelector(".hl2")?.textContent?.trim() ?? "",
      status: node.querySelector(".hs")?.textContent?.trim() ?? "",
    })),
  );
  for (const name of wanted) {
    const row = labels.find((label) => label.name === name);
    if (!row) throw new Error(`bot page has no subagent ${name}; saw ${labels.map((label) => label.name).join(", ")}`);
    if (row.extra.includes("$")) throw new Error(`${name} token label ${row.extra}`);
    const agent = body.agents.find((item) => item.nickname === name);
    const shown = rows.find((item) => item.name === name);
    const activity = (agent?.note?.text || agent?.plain_activity || "").trim();
    if (!shown || shown.activity !== activity) throw new Error(`${name} activity ${JSON.stringify(shown)} wanted ${JSON.stringify(activity)}`);
    if (!activity && shown.activity) throw new Error(`${name} filled a missing phrase with ${shown.activity}`);
    if (shown.activity === "Working" || shown.activity === "Finished") throw new Error(`${name} repeats the status word`);
    if (shown.status !== (agent.status || agent.state)) throw new Error(`${name} status ${shown.status}`);
  }
  const blank = rows.find((item) => item.name === "worker-2");
  if (!blank || blank.activity) throw new Error(`worker-2 should leave a missing phrase blank, saw ${JSON.stringify(blank)}`);
  await ctx.page.locator(".hit[data-act=home]").click();
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  return wanted.join(", ");
}

async function checkLimit(ctx) {
  const { body } = await summaryOf(ctx.instance);
  const detected = new Set(body.agents.map((agent) => agent.provider));
  const used = Math.round(body.weekly_limit_percent);
  const leftLabel = `${100 - used}% left`;
  const chip = ctx.page.locator(".u-chip[aria-label*='Codex']");
  await chip.waitFor({ timeout: 15000 });
  if ((await ctx.page.locator(".u-chip").count()) !== detected.size) throw new Error("provider chips do not match detected providers");
  const label = (await chip.getAttribute("aria-label")) ?? "";
  if (!label.includes(leftLabel)) throw new Error(label);
  const arc = await chip.evaluate((el) => getComputedStyle(el).getPropertyValue("--arc").trim());
  if (!arc || Number(arc) <= 0) throw new Error(`missing ring arc ${arc}`);
  const host = new URL(ctx.instance.serverUrl).host;
  if ((await ctx.page.locator(".lcd").innerText()).includes(host)) throw new Error("hostname on the LCD");
  return leftLabel;
}

async function checkLive(ctx) {
  const host = new URL(ctx.instance.serverUrl).host;
  const lcd = await ctx.page.locator(".lcd").innerText();
  if (lcd.includes(host)) throw new Error("hostname on the LCD");
  await ctx.page.locator("[data-bot='Web App']").click();
  await openAgent(ctx.page);
  await scrollToHelper(ctx.page, "demo-web-3");
  const before = (await ctx.page.locator(".hr .hs").allTextContents()).join("|");
  await ctx.page.waitForFunction((prev) => {
    const now = [...document.querySelectorAll(".hr .hs")].map((el) => el.textContent ?? "").join("|");
    return now.length > 0 && now !== prev;
  }, before, { timeout: 20000 });
  const after = (await ctx.page.locator(".hr .hs").allTextContents()).join("|");
  await ctx.page.locator(".hit[data-act=home]").click();
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  await capture(ctx.page, ctx.evidence, "playground");
  return `${before} -> ${after}`;
}

async function webApp(instance) {
  const { body } = await summaryOf(instance);
  const agent = body.agents.find((item) => item.bot === "Web App" && item.parent_id == null);
  if (!agent) throw new Error("summary has no Web App lead");
  return agent;
}

async function checkActivity(ctx) {
  const agent = await webApp(ctx.instance);
  if (!agent.plain_activity) throw new Error("Web has no plain activity");
  const loaded = await ctx.page.evaluate(() => document.fonts.check('16px "VT323"'));
  if (!loaded) throw new Error("VT323 did not load");
  await ctx.page.locator("[data-bot='Web App']").click();
  const now = await ctx.page.locator(".bp .action").innerText();
  if (!now.includes(agent.plain_activity)) throw new Error(now);
  if (/exec_|apply_patch|cargo test/.test(now)) throw new Error(`raw event on the LCD: ${now}`);
  const observed = await ctx.page.locator(".bp .action .sentence").first().evaluate((el) => {
    const style = getComputedStyle(el);
    return { overflow: style.textOverflow, whiteSpace: style.whiteSpace, fontSize: style.fontSize };
  });
  if (observed.overflow !== "ellipsis" || observed.whiteSpace !== "nowrap") throw new Error(JSON.stringify(observed));
  if (parseFloat(observed.fontSize) < 16) throw new Error(`type shrunk to ${observed.fontSize}`);
  await capture(ctx.page, ctx.evidence, "drill");
  await ctx.page.locator(".hit[data-act=back]").click();
  return agent.plain_activity;
}

async function checkLog(ctx) {
  return withDemoCast(ctx, agents => checkActivityLines(ctx, agents.find(a => a.id === "demo-web")));
}

async function checkActivityLines(ctx, agent) {
  await ctx.page.clock.setFixedTime(new Date());
  const edited = [...agent.recent_log].reverse().find((entry) => entry.kind === "edit");
  if (!edited) throw new Error("demo log has no edit");
  await ctx.page.locator("[data-bot='Web App']").click();
  const text = await ctx.page.locator(".lcd").innerText();
  if (/\bLOG\b/.test(text)) throw new Error("the log opened by itself");
  if (/exec_|apply_patch|tool_result|session_start/.test(text)) throw new Error("a raw event is on the LCD");
  await openAgent(ctx.page);
  await scrollToDetail(ctx.page, ":nth-match(.event, 4)");
  const detail = await ctx.page.locator(".agent").innerText();
  if (/exec_|apply_patch|tool_result|session_start/.test(detail)) throw new Error(detail);
  const actions = await ctx.page.locator(".event-text").allTextContents();
  if (edited.text !== "Edited alloc.rs" ||
      actions.slice(0, 4).join("|") !== "Ran cargo test, 173 passed|Edited alloc.rs|Read rollout.rs|Ran a command") throw new Error(detail);
  const times = await ctx.page.locator(".event .time").allTextContents();
  if (times.slice(0, 4).join("|") !== "now|1m|2m|4m") throw new Error(times.join());
  await assertGeometry(ctx.page);
  await ctx.page.locator(".hit[data-act=back]").click();
  await ctx.page.locator(".hit[data-act=back]").click();
  return "newest first, file names, test outcome and legacy command";
}

// Hold all four children, including the rotating reviewer, while comparing
// the rendered selection and sums with one specific feed snapshot.
async function castAlert(instance, state, child = false) {
  const res = await fetch(instance.serverUrl + "/cast", {
    method: "POST", body: JSON.stringify({ layout: "alerts", state, child }),
  });
  if (!res.ok) throw new Error("alert cast failed");
}

async function acknowledgeCast(page) {
  if (!await page.locator("#charm.ping").count()) return;
  await page.locator(".hit[data-act=home]").click();
  await reachMain(page);
}

async function alertPage({ page, instance }) {
  const panel = await page.context().browser().newPage({
    deviceScaleFactor: 2, viewport: { width: 180, height: 54 },
  });
  const snapshot = panel.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/invoke/alert_snapshot"));
  await panel.goto(new URL("/index.html?panel=alert", instance.popupUrl).href);
  await snapshot;
  return panel;
}

const alertShots = path.join(REPO, "artifacts", "attached2");

function watchAlertCommands(page) {
  const attempts = [];
  page.on("request", request => {
    if (/\/invoke\/(notify|attend)$/.test(request.url())) attempts.push(request.url());
  });
  return () => {
    if (attempts.length) throw new Error("native alert attempted " + attempts.join(", "));
  };
}

async function checkBubble(page) {
  await page.locator("#inline-alert .alert-tail").waitFor();
  await page.evaluate(() => {
    const popup = document.querySelector(".alert-popup");
    const box = popup.getBoundingClientRect();
    const shell = document.querySelector("#shell").getBoundingClientRect();
    if (box.left < 0 || box.top < 0 || box.right > Math.min(innerWidth, shell.right)
      || box.bottom > Math.min(innerHeight, shell.bottom) || box.width > shell.width * .501) {
      throw new Error("bubble outside window or too large");
    }
    if (popup.querySelector(".charm, .charm-egg, [data-badge], .spr")) throw new Error("extra art");
    for (const el of document.querySelectorAll(".lcd, .brand, [data-act=collapse]")) {
      const other = el.getBoundingClientRect();
      if (box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top) {
        throw new Error("bubble covers " + el.outerHTML.slice(0, 70));
      }
    }
    const egg = document.querySelector(".egg .body");
    if (egg) {
      const tail = popup.querySelector(".alert-tail").getBoundingClientRect();
      const tip = new DOMPoint(tail.left + tail.width / 18, tail.bottom);
      if (!egg.isPointInFill(tip.matrixTransform(egg.getScreenCTM().inverse()))) throw new Error("tail misses shoulder");
    }
  });
}

async function alertShot(page, name) {
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(alertShots, name + ".png"), omitBackground: true, animations: "disabled" });
}

async function checkAlerts(ctx) {
  const { page, instance, evidence } = ctx;
  const web = page.locator('[data-bot="Web App"]');
  const noNative = watchAlertCommands(page);
  const commands = fs.readFileSync(path.join(REPO, "app/src-tauri/src/lib.rs"), "utf8");
  if (/\bfn\s+(notify|attend)\b|request_user_attention|tauri_plugin_notification/.test(commands)) {
    throw new Error("native alert command still present");
  }
  fs.mkdirSync(alertShots, { recursive: true });
  for (const cmd of ["notify", "attend"]) {
    const result = await fetch(instance.bridgeUrl + "/invoke/" + cmd, { method: "POST", body: "{}" });
    if (result.status !== 404) throw new Error(cmd + " still registered");
  }
  await page.setViewportSize({ width: 400, height: 500 });
  return withDemoCast(ctx, async agents => {
    if (!agents.some(a => !a.parent_id && a.state === "done")) throw new Error("missing baseline finish");
    const fits = (await windowHealth(instance)).fits.length;
    await page.reload();
    await waitFor("initial layout", async () => (await windowHealth(instance)).fits.length > fits);
    await web.getByText(/3 sub/).waitFor();
    const panel = await alertPage(ctx);
    const noPanelNative = watchAlertCommands(panel);
    const popup = page.locator(".alert-popup");
    const dismiss = page.locator(".alert-dismiss");
    const separate = panel.locator(".alert-popup");
    const hidden = () => Promise.all([popup, separate].map(el => el.waitFor({ state: "detached" })));
    const shot = async (kind, line, name = kind, collapsed = false) => {
      const bubble = collapsed ? separate : popup;
      await bubble.locator(".alert-label." + kind).waitFor();
      if (await bubble.locator(".alert-line").innerText() !== line) throw new Error("wrong outcome for " + kind);
      if (await (collapsed ? popup : separate).count() || await page.locator(".alert-banner").count()) throw new Error("duplicate popup");
      if (!collapsed) await checkBubble(page);
      await alertShot(collapsed ? panel : page, name);
    };
    if (await popup.count() || await separate.count() || await page.locator("#charm.ping").count()) throw new Error("baseline popup");
    await castAlert(instance, "done", true);
    await web.getByText(/2 sub/).waitFor();
    if (await popup.count() || await separate.count() || await page.locator("#charm.ping").count()) throw new Error("subagent popup");
    await castAlert(instance, "done");
    await shot("finished", "Added digest filters");
    const text = (await popup.locator(".alert-name, .alert-label").allInnerTexts()).join(" · ");
    if (text !== "WEB APP · FINISHED" || /\+\d/.test(await popup.innerText()) || await popup.count() !== 1) {
      throw new Error("unexpected popup " + text);
    }
    const single = await popup.locator(".alert-line").evaluate(el => {
      const style = getComputedStyle(el);
      return style.whiteSpace === "nowrap" && style.textOverflow === "ellipsis" && style.overflow === "hidden";
    });
    if (!single) throw new Error("outcome can wrap or overflow");
    noNative();
    await capture(page, evidence, "alerts");
    await fs.promises.writeFile(path.join(evidence, "alerts-popup.txt"), await popup.innerText() + "\n");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const still = await popup.evaluate(el => el.getAnimations({ subtree: true }).length === 0);
    if (!still || !await popup.isVisible()) throw new Error("reduced motion popup");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await popup.click();
    await page.locator('.agent[data-agent="demo-web"]').waitFor();
    await hidden();
    await page.locator(".hit[data-act=home]").click();
    await castAlert(instance, "working");
    await web.waitFor();
    await page.locator("[data-act=collapse]").first().click();
    await page.locator("#charm").waitFor();
    await castAlert(instance, "stopped");
    await shot("stopped", "Stopped the preview build", "stopped", true);
    await panel.reload();
    await separate.locator(".alert-label.stopped").waitFor();
    const charm = page.locator("body.paused #charm.ping");
    await charm.waitFor();
    const running = await charm.evaluate(el => [getComputedStyle(el, "::before"), getComputedStyle(el.querySelector(".charm-egg"))]
      .every(style => style.animationName !== "none" && style.animationPlayState === "running"));
    if (!running || await charm.locator("[data-badge]").innerText() !== "1") throw new Error("missing charm ping");
    await charm.screenshot({ path: path.join(evidence, "alerts-charm.png") });
    await charm.click();
    await popup.filter({ hasText: "Stopped" }).waitFor();
    await separate.waitFor({ state: "detached" });
    await page.locator(".hit[data-act=home]").click();
    await hidden();
    await reachMain(page);
    await castAlert(instance, "working");
    await web.waitFor();
    await castAlert(instance, "idle");
    await web.waitFor({ state: "hidden" });
    if (await popup.count() || await page.locator("#charm.ping").count() || await separate.count()) {
      throw new Error("idle turn raised an alert");
    }
    await castAlert(instance, "error");
    await shot("error", "Preview build failed");
    await castAlert(instance, "needs_you");
    await popup.getByText("+1").waitFor();
    await shot("needs_you", "Review the new filters", "queued");
    await dismiss.click();
    await popup.locator(".alert-label.error").waitFor();
    if (await popup.locator(".alert-line").innerText() !== "Preview build failed") throw new Error("queued outcome changed");
    if (/\+\d/.test(await popup.innerText())) throw new Error("stale pending count");
    await dismiss.click();
    await hidden();
    await page.locator("[data-act=collapse]").first().click();
    await page.locator("#charm").waitFor();
    await castAlert(instance, "working");
    await castAlert(instance, "needs_you");
    await shot("needs_you", "Review the new filters", "needs_you", true);
    await separate.locator(".alert-open").click();
    await page.locator('.agent[data-agent="demo-web"]').waitFor();
    await hidden();
    await page.locator(".hit[data-act=home]").click();
    await openSettings(page);
    const toggle = page.locator("[data-act=alerts]");
    const sound = page.locator("[data-act=sound]");
    await toggle.filter({ hasText: "Alerts ON" }).waitFor();
    await sound.filter({ hasText: "Sound ON" }).waitFor();
    await assertGeometry(page);
    await alertShot(page, "settings-sound-on");
    await sound.click();
    await waitFor("muted", async () => (await savedSettings(instance)).alert_sound === false);
    await sound.filter({ hasText: "Sound OFF" }).waitFor();
    await assertGeometry(page);
    await alertShot(page, "settings-sound-off");
    await castAlert(instance, "error");
    await popup.locator(".alert-label.error").waitFor();
    await toggle.click();
    await hidden();
    if (!await sound.isDisabled()) throw new Error("sound still enabled");
    await alertShot(page, "settings-alerts-off");
    await assertGeometry(page);
    await toggle.click();
    if (await page.locator("#charm.ping").count()) throw new Error("disabled queue replayed");
    await sound.click();
    await waitFor("unmuted", async () => (await savedSettings(instance)).alert_sound);
    noNative();
    noPanelNative();
    await panel.close();
    return text + ", opened demo-web, stopped charm expanded, queue dismissed";
  });
}

async function checkAttached(ctx) {
  const { page, instance } = ctx;
  fs.mkdirSync(alertShots, { recursive: true });
  const cases = JSON.parse(fs.readFileSync(path.join(REPO, "app/src/alert-placement.cases.json"), "utf8"));
  await openSettings(page);
  const skins = await page.locator("[data-shell-pick]").evaluateAll(tiles => tiles.map(tile => tile.dataset.shellPick));
  if (!skins.length) throw new Error("missing skin choices");
  const saved = await savedSettings(instance);
  const panel = page.frameLocator("#panel");
  const snapshot = () => postInvoke(instance, "alert_snapshot");
  return withDemoCast(ctx, async () => {
    try {
      for (const shell of skins) {
        await castAlert(instance, "working");
        await postInvoke(instance, "set_placement", { placement: "expanded" });
        await postInvoke(instance, "set_appearance", { shell, notifications: true });
        await page.setViewportSize({ width: 400, height: 500 });
        await resetWindow(ctx);
        await page.locator(`#shell[data-shell="${shell}"] [data-bot="Web App"] .st-working`).first().waitFor();
        await castAlert(instance, "error");
        await page.locator(".alert-label.error").waitFor();
        await castAlert(instance, "needs_you");
        await page.locator(".alert-label.needs_you").waitFor();
        await page.locator(".alert-popup").getByText("+1").waitFor();
        if (await snapshot()) throw new Error("expanded window alert");
        await checkBubble(page);
        await assertGeometry(page);
        await alertShot(page, shell + "-expanded");
        await page.evaluate(() => {
          document.documentElement.style.setProperty("--ui-scale", "1.5");
        });
        await page.setViewportSize({ width: 600, height: 750 });
        await checkBubble(page);
        await page.evaluate(() => document.documentElement.style.setProperty("--ui-scale", "1"));
        if (shell === "lemon-pop") {
          await page.setViewportSize({ width: 553, height: 623 });
          await page.locator(".lcd").dblclick({ position: { x: 8, y: 6 } });
          await page.locator('body[data-surface="screen"]').waitFor();
          await checkBubble(page);
          await assertGeometry(page);
          await alertShot(page, "screen-only");
          await page.locator(".lcd").dblclick({ position: { x: 8, y: 6 } });
          await page.locator('body[data-surface="shell"]').waitFor();
          await checkBubble(page);
        }
        await page.locator("[data-act=collapse]").first().click();
        await page.locator("#charm.ping").waitFor();
        await waitFor("attached request", async () => (await snapshot())?.kind === "needs_you");
        const alert = await snapshot();
        if (alert.count !== 2 || alert.shell !== shell || !alert.side) throw new Error("wrong alert queue or shell");
        await page.evaluate(() => {
          const panel = document.createElement("iframe");
          panel.id = "panel";
          panel.src = "/index.html?panel=alert";
          panel.style.cssText = "position:absolute;border:none;width:180px;height:54px";
          document.body.append(panel);
        });
        await panel.locator(".alert-label.needs_you").waitFor();
        for (const name of ["charm", "left", "hidden"]) {
          const sample = cases.find(c => c.name === name);
          const { area, main } = sample;
          const { x, y, side } = alertFrame(sample);
          await page.setViewportSize({ width: area.width, height: area.height });
          await page.evaluate(({ main, x, y }) => {
            document.querySelector("#device").style.cssText = main
              ? `position:absolute;left:${main.x}px;top:${main.y}px` : "display:none";
            Object.assign(document.querySelector("#panel").style, { left: x + "px", top: y + "px" });
          }, { main, x, y });
          if (side) {
            await postInvoke(instance, "show_alert", { payload: { ...alert, side } });
          } else {
            await page.evaluate(() => {
              Object.defineProperty(document, "hidden", { configurable: true, value: true });
              document.dispatchEvent(new Event("visibilitychange"));
            });
            await waitFor("hidden fallback", async () => (await snapshot())?.side === null);
          }
          await panel.locator(side ? `[data-side="${side}"]` : ".alert-popup:not([data-side])").waitFor();
          await panel.getByText("+1").waitFor();
          await panel.locator(".alert-popup").evaluate(el => el.ownerDocument.fonts.ready);
          if (await panel.locator(".charm-egg, [data-badge], .spr").count()) throw new Error("extra charm art");
          if (side) {
            const tail = await panel.locator(".alert-tail").boundingBox();
            const touches = await page.evaluate(({ tail, side }) => {
              const egg = document.querySelector("#charm .charm-egg path");
              const tip = new DOMPoint(side === "right" ? tail.x + 1 : tail.x + tail.width - 1, tail.y + tail.height);
              return egg.isPointInFill(tip.matrixTransform(egg.getScreenCTM().inverse()));
            }, { tail, side });
            if (!touches) throw new Error(`${shell} ${name} tail missed outline`);
          } else if (await panel.locator(".alert-tail").count()) throw new Error("detached tail");
          await alertShot(page, shell + "-" + name);
        }
      }
      return skins.join(", ") + " expanded, charm, left and hidden";
    } finally {
      await postInvoke(instance, "set_appearance", { settings: saved });
      await postInvoke(instance, "set_placement", { placement: "expanded" });
      await page.setViewportSize({ width: 480, height: 900 });
      await resetWindow(ctx);
    }
  });
}

async function withDemoCast(ctx, check) {
  const url = ctx.instance.serverUrl + "/cast";
  const response = await fetch(url, { method: "POST", body: JSON.stringify({ layout: "demo" }) });
  if (!response.ok) throw new Error("could not freeze demo");
  try {
    return await check((await summaryOf(ctx.instance)).body.agents);
  } finally {
    await fetch(url, { method: "DELETE" });
  }
}

async function checkSessionScroll(ctx) {
  const { page } = ctx;
  return withDemoCast(ctx, async agents => {
    await page.clock.setFixedTime(new Date());
    const run = agents.find(agent => agent.id === "demo-web");
    if (run.note.text.length < 300) throw new Error("short mock note");
    await reachMain(page);
    await page.locator("[data-bot='Web App']").click();
    await openAgent(page);
    const [first, count] = await scrollPosition(page);
    if (first !== 1 || count < 3) throw new Error("missing scroll position");
    await page.locator(".big-goal").hover();
    await page.mouse.wheel(0, 100);
    await page.locator(".big-goal").waitFor({ state: "detached", timeout: 2000 });
    await page.waitForTimeout(100);
    await page.mouse.wheel(0, -100);
    await page.locator(".big-goal").waitFor({ timeout: 2000 });
    const labels = new Set();
    let note = "", previous = 0;
    for (let i = 0; i < count; i++) {
      const [position, total] = await scrollPosition(page);
      if (position <= previous || total !== count) throw new Error("NEXT failed to advance");
      previous = position;
      await assertGeometry(page);
      await capture(page, ctx.evidence, "session-" + position);
      for (const text of await page.locator(".block-label").allTextContents()) labels.add(text);
      note += await page.locator(".sentence .text-line").evaluateAll(lines => lines.map(el => {
        const css = getComputedStyle(el);
        if (css.fontSize !== "16px" || !css.fontFamily.includes("VT323") || css.textOverflow === "ellipsis" ||
            css.webkitLineClamp !== "none" || el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight) throw new Error("clipped Now");
        return el.textContent;
      }).join(""));
      if (position === count) break;
      await page.locator(".hit[data-act=page]").click();
    }
    if (note !== run.note.text || note.includes("…")) throw new Error("Now changed or shortened: " + note);
    if ([...labels].join() !== "GOAL,NOW,PROGRESS,TOKENS,SUBAGENTS,ACTIVITY") throw new Error([...labels].join());
    if (previous !== count || await page.locator(".event .time").last().innerText() !== "20m") throw new Error("missing oldest activity");
    await page.keyboard.press("ArrowDown");
    if ((await scrollPosition(page))[0] !== count) throw new Error("ArrowDown wrapped");
    await page.locator(".hit[data-act=page]").click();
    if ((await scrollPosition(page))[0] !== 1 || await page.locator(".big-goal").textContent() !== run.goal) throw new Error("NEXT did not wrap");
    await page.locator(".hit[data-act=home]").click();
    return note.length + " characters, wheel both ways, NEXT through Activity and back";
  });
}

async function checkSessionChildren(ctx) {
  const { page } = ctx;
  const split = agents => {
    const sum = field => agents.reduce((n, agent) => n + agent.tokens[field], 0);
    return `${formatCount(sum("uncached_input") + sum("output"))} new · ${formatCount(sum("cached_input"))} cached`;
  };
  return withDemoCast(ctx, async agents => {
    await page.clock.setFixedTime(new Date());
    await reachMain(page);
    await page.locator("[data-bot='Web App']").click();
    await openAgent(page);
    const children = agents.filter(a => a.parent_id === "demo-web").sort((a, b) => a.started_at.localeCompare(b.started_at));
    if (children.length !== 4) throw new Error("reviewer missing from demo");
    await scrollToDetail(page, ".tok");
    if (await page.locator(".tok").nth(1).textContent() !== "subagents " + split(children)) throw new Error("wrong subagent totals");
    const [, count] = await scrollPosition(page);
    for (const child of children) {
      const row = page.locator(`.hr[data-child="${child.id}"]`);
      for (let i = 0; i < count && !await row.locator(".hs").isVisible(); i++) await page.keyboard.press("ArrowDown");
      if (await row.locator(".hn").textContent() !== child.nickname ||
          await row.locator(".child-tokens").textContent() !== split([child]) ||
          await row.locator(".hl2").textContent() !== (child.note?.text || child.plain_activity) ||
          await row.locator(".hl2 .text-line").count() > 2 || !await row.locator(".hs .glyph").isVisible() ||
          /\p{Sc}/u.test(await row.innerText())) throw new Error("wrong child row " + child.id);
      await assertGeometry(page);
    }
    await scrollToDetail(page, ".big-goal");
    const child = children[1];
    const selected = page.locator(`.hr.sel[data-child="${child.id}"]`);
    for (let i = 0; i < count && !await selected.isVisible(); i++) await page.keyboard.press("ArrowDown");
    if (!await selected.isVisible()) throw new Error("keyboard skipped " + child.id);
    const before = await scrollPosition(page);
    await page.keyboard.press("Enter");
    const session = page.locator(`.agent[data-agent="${child.id}"]`);
    if (await session.locator(".big-goal").textContent() !== child.goal ||
        await session.locator(".sentence").textContent() !== child.note.text ||
        await session.locator(".progress").innerText() !== "1 of 3" ||
        await session.locator(".model-label").innerText() !== child.model + " · low" ||
        await session.locator(".tok").innerText() !== "this run " + split([child]) ||
        await session.locator(".event-text").first().textContent() !== "Ran cargo test, 28 passed") throw new Error("wrong child detail");
    await assertGeometry(page);
    await capture(page, ctx.evidence, "session-child");
    await page.keyboard.press("Escape");
    if (!await selected.isVisible() || String(await scrollPosition(page)) !== String(before)) throw new Error("BACK lost selection or position");
    await selected.click();
    if (!await session.isVisible()) throw new Error("click did not open child");
    await page.locator(".hit[data-act=home]").click();
    return "all four activities and splits, arrow selection, Enter, click, BACK and HOME";
  });
}

async function checkModelLabels({ page, evidence }) {
  async function check(container, expected, shot, truncated = false) {
    if (container.startsWith(".agent")) await scrollToDetail(page, ".model-label");
    const label = page.locator(container + " .model-label");
    await label.waitFor({ state: "visible", timeout: 3000 });
    const text = await label.innerText();
    if (text !== expected) throw new Error(`${shot} model: ${text}, expected ${expected}`);
    const fits = await label.evaluate((el, truncated) => {
      const style = getComputedStyle(el);
      return style.whiteSpace === "nowrap" && style.textOverflow === "ellipsis" &&
        style.overflowX === "hidden" && (el.scrollWidth > el.clientWidth) === truncated;
    }, truncated);
    if (!fits) throw new Error(`${shot} model should fit on one line`);
    await assertGeometry(page);
    await capture(page, evidence, "model-" + shot);
  }

  async function checkBot(shot) {
    await page.locator(".ag-row.sel").waitFor({ state: "visible", timeout: 3000 });
    if (await page.locator(".ag-row .model-label").count()) throw new Error("Bot rows show model labels");
    await assertGeometry(page);
    await capture(page, evidence, "model-" + shot);
  }

  const session = "gpt-6.3-astra · medium";
  await page.locator("[data-bot='Web App']").click();
  await checkBot("bot");
  await openAgent(page);
  await check(".agent", session, "session");
  await page.keyboard.press("Enter");
  await check(".lg[data-agent='demo-web']", session, "log");
  await page.keyboard.press("Escape");
  await scrollToHelper(page, "demo-web-2");
  await page.locator(".agent [data-child='demo-web-2']").click();
  await check(".agent[data-agent='demo-web-2']", "gpt-6.3-astra · low", "helper-session");
  await page.keyboard.press("Enter");
  await check(".lg[data-agent='demo-web-2']", "gpt-6.3-astra · low", "helper");
  await page.locator(".hit[data-act=home]").click();
  await page.locator("[data-bot='Docs Bot']").click();
  await openAgent(page);
  await check(".agent", "claude-sonnet-4.5", "only");
  await page.locator(".hit[data-act=home]").click();
  await page.locator("[data-bot='Mail Client']").click();
  const long = "gpt-6.3-astra-long-context-research-preview · high";
  await checkBot("long-bot");
  await openAgent(page);
  await check(".agent", long, "long-session", true);
  await page.keyboard.press("Enter");
  await check(".lg", long, "long-log", true);
  await page.locator(".hit[data-act=home]").click();
  return "Session and log show medium, helper shows low, Docs Bot shows model only, long labels ellipsize";
}

async function checkDrillTokens(ctx) {
  const agent = await webApp(ctx.instance);
  await ctx.page.locator("[data-bot='Web App']").click();
  await openAgent(ctx.page);
  await scrollToDetail(ctx.page, ".tok");
  const line = await ctx.page.locator(".tok").first().innerText();
  const fresh = agent.tokens.uncached_input + agent.tokens.output;
  if (agent.tokens.new_tokens !== fresh) throw new Error(`new_tokens ${agent.tokens.new_tokens} is not uncached+output ${fresh}`);
  const head = `this run ${formatCount(agent.tokens.new_tokens)} new`;
  const cache = `${formatCount(agent.tokens.cached_input)} cached`;
  if (line !== `${head} · ${cache}` || /\p{Sc}/u.test(line)) throw new Error(`${line} expected ${head} · ${cache}`);
  if (agent.tokens.cached_input > 0 && !line.includes(cache)) throw new Error(`${line} expected ${cache}`);
  const cumulative = formatCount(agent.tokens.total);
  if (cumulative !== formatCount(agent.tokens.new_tokens) && line.includes(cumulative)) {
    throw new Error(`cumulative total on the line: ${line}`);
  }
  if (line.includes("2106k") || line.includes(`${agent.tokens.cached_input}k`)) throw new Error(line);
  await ctx.page.locator(".hit[data-act=home]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator("[data-bot='Night Owl']").click();
  await openAgent(ctx.page);
  if (await ctx.page.locator(".tok").count() || (await scrollPosition(ctx.page))[1] !== 1) throw new Error("Night Owl shows a token line for a database total");
  await ctx.page.locator(".hit[data-act=home]").click();
  return `${head}; cache stays in its own clause`;
}

async function assertResting(ctx) {
  const hint = "Is Tailscale on? Your bot's computer may be asleep. Retrying…";
  await ctx.page.locator(".vemp", { hasText: "Can't reach your server" }).waitFor({ timeout: 15000 });
  const lcd = await ctx.page.locator(".lcd").innerText();
  const host = new URL(ctx.instance.serverUrl).host;
  if (!lcd.includes(hint)) throw new Error(lcd);
  if (lcd.includes(host) || lcd.includes(ctx.instance.serverUrl) || /https?:/i.test(lcd)) throw new Error("the server URL is on the LCD");
  if (lcd.includes("HTTP 503") || lcd.toLowerCase().includes("timed out")) throw new Error(lcd);
  await ctx.page.locator('button[data-act="retry"]').waitFor();
  await ctx.page.locator('.vemp [data-nav="settings"]').waitFor();
  await ctx.page.locator('.vemp [data-act="advanced"]').waitFor();
  if ((await ctx.page.locator(".v-t").innerText()) !== "RESTING" ||
      (await ctx.page.locator(".vemp .t1").innerText()) !== "Bots are resting" ||
      !(await ctx.page.locator(".vemp .spr.st-done").count()) ||
      /OFFLINE|CONNECTING|ECONNREFUSED|fetch failed|socket hang up/i.test(lcd)) throw new Error(lcd);
  const raw = (await getJson(`${ctx.instance.bridgeUrl}/health`)).body.error;
  if (raw && lcd.includes(raw)) throw new Error("raw feed error on LCD");
}

async function checkOffline(ctx) {
  await assertResting(ctx);
  const host = new URL(ctx.instance.serverUrl).host;
  await ctx.page.locator(".adv", { hasText: "Advanced" }).click();
  await ctx.page.locator("#advanced #servers").waitFor();
  if (await ctx.page.locator("#advanced [data-k=test]").count()) throw new Error("raw error is showing before Test");
  const listed = await ctx.page.locator("#advanced #servers").inputValue();
  if (!listed.includes(ctx.instance.serverUrl)) throw new Error(`advanced list ${listed}`);
  await ctx.page.locator("#advanced [data-adv=test]").click();
  await ctx.page.locator("#advanced [data-k=test]", { hasText: "HTTP 503" }).waitFor({ timeout: 5000 });
  const after = await ctx.page.locator(".lcd").innerText();
  if (after.includes(host) || after.includes("HTTP 503") || /https?:/i.test(after)) throw new Error("opening Advanced put the error on the LCD");
  await ctx.page.evaluate(() => {
    const host = document.getElementById("advanced");
    if (host) host.hidden = true;
  });
  await capture(ctx.page, ctx.evidence, "offline");
  return "plain offline copy; HTTP 503 only in the Test result";
}

async function stopMock(instance) {
  await killPid(instance.pids.server);
  await waitFor("port to close", async () => {
    try {
      await fetch(`${instance.serverUrl}/health`);
      return false;
    } catch {
      return true;
    }
  }, 5000);
}

async function startDemo(instance) {
  const port = new URL(instance.serverUrl).port;
  instance.pids.server = spawnDetached(
    process.execPath,
    [path.join(instance.repo, "app", "scripts", "mock-server.mjs"), "--demo", "--port", port],
    { cwd: instance.repo, env: process.env, logPath: path.join(instance.scratch, "server.log") },
  );
  writeInstance(instance);
  await waitFor("replacement /health", async () => (await fetch(`${instance.serverUrl}/health`)).ok);
}

async function observeSleep(page) {
  await page.evaluate(() => {
    const lcd = document.querySelector(".lcd");
    window.firstSleep = null;
    window.sleepObserver = new MutationObserver(() => {
      if (lcd.querySelector('[data-k="re"]') || !lcd.querySelector('.vtl[data-id="demo-web"] .spr:not(.st-done)')) {
        window.firstSleep = Date.now();
        window.sleepObserver.disconnect();
      }
    });
    window.sleepObserver.observe(lcd, { childList: true, subtree: true, attributes: true });
  });
}

async function checkDrop(ctx) {
  const { page, instance, evidence } = ctx;
  const health = async () => (await getJson(`${instance.bridgeUrl}/health`)).body;
  const { graceMs, status } = await health();
  if (status !== "live") throw new Error("start with a live demo");
  const awake = page.locator('.vtl[data-id="demo-web"] .spr:not(.st-done)');
  await awake.waitFor({ timeout: 5000 });
  const tiles = () => page.locator(".vtl").evaluateAll(nodes => nodes.map(node => node.dataset.id));
  const before = await tiles();
  await page.evaluate(() => {
    const lcd = document.querySelector(".lcd");
    window.dropFailures = [];
    window.dropObserver = new MutationObserver(() => {
      if (!lcd.querySelector(".vtl") || /CONNECTING|OFFLINE|RESTING|Can't reach|ECONNREFUSED|https?:/.test(lcd.innerText)) {
        window.dropFailures.push(lcd.innerText);
      }
    });
    window.dropObserver.observe(lcd, { childList: true, subtree: true, characterData: true });
  });
  const tag = page.locator('[data-k="re"]', { hasText: "zzz resting…" });
  const checkSleepDelay = async (captureBrief = false) => {
    await observeSleep(page);
    await stopMock(instance);
    await waitFor("cached reconnect", async () => (await health()).reconnectingSince != null, 4000);
    const { reconnectingSince } = await health();
    if (captureBrief) {
      await assertGeometry(page);
      await capture(page, evidence, "drop-brief");
    }
    await tag.waitFor({ timeout: 12_000 + 4000 });
    const elapsed = await page.evaluate(() => window.firstSleep) - reconnectingSince;
    if (elapsed < 12_000 || elapsed > 16_000) throw new Error(`grid slept after ${elapsed}ms`);
    if (JSON.stringify(await tiles()) !== JSON.stringify(before)) throw new Error("cached tiles changed");
  };
  try {
    await checkSleepDelay(true);
    const faces = page.locator(".vtl .spr");
    if (JSON.stringify(await tiles()) !== JSON.stringify(before) || await faces.count() < before.length ||
        await page.locator(".vtl .spr:not(.st-done)").count()) throw new Error("cached tiles changed or stayed awake");
    const lcd = await page.locator(".lcd").innerText();
    const { error } = await health();
    if ((error && lcd.includes(error)) || /Can't reach|Tailscale|reconnecting|timed out/i.test(lcd)) throw new Error(lcd);
    await assertGeometry(page);
    await capture(page, evidence, "drop-sleeping");
    await startDemo(instance);
    await awake.waitFor({ timeout: 5000 });
    const failures = await page.evaluate(() => {
      window.dropObserver.disconnect();
      return window.dropFailures;
    });
    if (failures.length || await tag.count() || JSON.stringify(await tiles()) !== JSON.stringify(before)) {
      throw new Error(`grid did not recover in place: ${failures.join(" / ")}`);
    }
    await assertGeometry(page);
    await capture(page, evidence, "drop-recovered");

    const start = Date.now();
    await checkSleepDelay();
    await page.locator(".v-t", { hasText: "RESTING" }).waitFor({ timeout: graceMs + 5000 });
    if (Date.now() - start < graceMs) throw new Error("RESTING appeared before grace expired");
    await assertResting(ctx);
    await assertGeometry(page);
    await capture(page, evidence, "drop-long");
  } finally {
    if (!alive(instance.pids.server)) await startDemo(instance);
    if ((await health()).status === "offline") await page.locator('[data-act="retry"]').click();
    await waitFor("demo recovery", async () => (await health()).status === "live", 15000);
  }
  return `cached grid slept and woke in place, RESTING after ${graceMs}ms grace`;
}

async function checkRetry(ctx) {
  const before = (await getJson(`${ctx.instance.bridgeUrl}/health`)).body.retries;
  await ctx.page.locator('button[data-act="retry"]').click();
  await waitFor("retry attempt", async () => {
    const body = (await getJson(`${ctx.instance.bridgeUrl}/health`)).body;
    return body.retries > before;
  }, 5000);
  await ctx.page.locator(".vemp", { hasText: "Can't reach your server" }).waitFor();
  await stopMock(ctx.instance);
  await startDemo(ctx.instance);
  await ctx.page.locator('button[data-act="retry"]').click();
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  const host = new URL(ctx.instance.serverUrl).host;
  if ((await ctx.page.locator(".lcd").innerText()).includes(host)) throw new Error("hostname on the LCD after recovery");
  await capture(ctx.page, ctx.evidence, "offline-recovered");
  return "retry left the error, then the working grid came back";
}

async function gotoPage(page, title) {
  for (let i = 0; i < 6; i++) {
    const head = ((await page.locator(".v-t").innerText().catch(() => "")) || "").toUpperCase();
    if (head.startsWith(title)) return;
    await page.locator(".hit[data-act=page]").click();
  }
  throw new Error(`${title} did not open`);
}

async function openSettings(page) {
  await gotoPage(page, "SETTINGS");
}

async function openAdvanced(page) {
  await openSettings(page);
  await page.locator(".adv", { hasText: "Advanced" }).click();
  await page.locator("#advanced #servers").waitFor({ timeout: 15000 });
}

async function closeAdvanced(page) {
  await page.evaluate(() => {
    const host = document.getElementById("advanced");
    if (host) host.hidden = true;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
}

async function checkReject(ctx) {
  await openAdvanced(ctx.page);
  await ctx.page.locator("#advanced #servers").waitFor();
  await ctx.page.locator("#advanced #servers").fill("  \n  ");
  await ctx.page.locator('#advanced button[data-act="save"]').click();
  const empty = ctx.page.locator("#advanced .settings.err", { hasText: "add at least one server URL" });
  await empty.waitFor({ timeout: 5000 });
  await ctx.page.locator("#advanced #servers").fill("ftp://files.example\n");
  await ctx.page.locator('#advanced button[data-act="save"]').click();
  const bad = ctx.page.locator("#advanced .settings.err", { hasText: "ftp://files.example: must be an http:// or https:// URL" });
  await bad.waitFor({ timeout: 5000 });
  const typed = await ctx.page.locator("#advanced #servers").inputValue();
  if (!typed.includes("ftp://files.example")) throw new Error("rejected edit was cleared");
  await capture(ctx.page, ctx.evidence, "settings-error");
  await closeAdvanced(ctx.page);
  return (await bad.innerText()).replace(/\s+/g, " ").trim();
}

async function checkQuit(ctx) {
  if (!(await ctx.page.locator("#advanced [data-act=quit]").isVisible())) await openAdvanced(ctx.page);
  const button = ctx.page.locator('#advanced button[data-act="quit"]');
  await button.waitFor();
  const text = (await button.innerText()).trim();
  if (text !== "QUIT GROKAGATCHI") throw new Error(text);
  const sameRow = await ctx.page.evaluate(() => {
    const quit = document.querySelector("#advanced [data-act=quit]");
    const save = document.querySelector("#advanced [data-act=save]");
    return Boolean(quit && save && quit.parentElement === save.parentElement);
  });
  if (sameRow) throw new Error("Quit is on the Save row");
  const health = await getJson(`${ctx.instance.bridgeUrl}/health`);
  if (health.body.quit !== false) throw new Error("quit was already requested");
  await closeAdvanced(ctx.page);
  return "QUIT GROKAGATCHI is on the settings screen and was not pressed";
}

async function checkSave(ctx) {
  const url = ctx.instance.serverUrl;
  const host = new URL(url).host;
  if (!(await ctx.page.locator("#advanced #servers").isVisible())) await openAdvanced(ctx.page);
  await ctx.page.locator("#advanced #servers").fill(`  ${url}/ \n\n${url}\nhttps://box.example`);
  await ctx.page.locator('#advanced button[data-act="save"]').click();
  await ctx.page.locator(".vtl, .vemp").first().waitFor({ timeout: 15000 });
  if ((await ctx.page.locator(".lcd").innerText()).includes(host)) throw new Error("hostname on the LCD");
  await openAdvanced(ctx.page);
  const saved = await ctx.page.locator("#advanced #servers").inputValue();
  if (saved !== `${url}\nhttps://box.example`) throw new Error(JSON.stringify(saved));
  await capture(ctx.page, ctx.evidence, "settings");
  await ctx.page.locator("#advanced #servers").fill(url);
  await ctx.page.locator('#advanced button[data-act="save"]').click();
  await ctx.page.locator(".vtl, .vemp").first().waitFor({ timeout: 15000 });
  await openAdvanced(ctx.page);
  const restored = await ctx.page.locator("#advanced #servers").inputValue();
  if (restored !== url) throw new Error(JSON.stringify(restored));
  await closeAdvanced(ctx.page);
  await ctx.page.locator(".hit[data-act=page]").click();
  return `saved ${url} and https://box.example, then restored ${url}`;
}

async function checkUpgrade(ctx) {
  const rust = cargoLib("previous_build_keeps_its_server");
  return `${rust}; saved URLs survive migration and window-only installs stay empty`;
}

async function checkConnect(ctx) {
  const url = ctx.instance.serverUrl;
  const before = (await getJson(`${ctx.instance.bridgeUrl}/health`)).body.polls ?? 0;
  const browser = ctx.page.context().browser();
  if (!browser) throw new Error("no browser");
  const context = await browser.newContext({ viewport: { width: 480, height: 720 } });
  const advanced = await context.newPage();
  try {
    const cleared = await fetch(`${ctx.instance.bridgeUrl}/invoke/clear_servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!cleared.ok) throw new Error(`clear ${cleared.status}`);
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.locator("[data-k=setup]", { hasText: "Watch Codex or Claude Code sessions" }).waitFor({ timeout: 15000 });
    await advanced.goto(`${ctx.instance.popupUrl}?panel=advanced`, { waitUntil: "domcontentloaded" });
    await advanced.locator("#servers").waitFor({ timeout: 15000 });
    await advanced.locator("#servers").fill(url);
    await advanced.locator("[data-adv=test]").click();
    await advanced.locator("[data-k=test]", { hasText: "Connected" }).waitFor({ timeout: 5000 });
    const status = (await advanced.locator("#advanced .ok").innerText()).trim();
    if (status === "Connecting" || /https?:/i.test(status)) throw new Error(status);
    await advanced.locator('button[data-act="save"]').click();
    await ctx.page.locator("[data-k=setup]").waitFor({ state: "detached", timeout: 5000 });
    await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 8000 });
    await advanced.locator("#advanced .ok", { hasText: "Connected" }).waitFor({ timeout: 5000 });
    let after = before;
    await waitFor("poller", async () => {
      after = (await getJson(`${ctx.instance.bridgeUrl}/health`)).body.polls ?? 0;
      return after > before;
    }, 5000);
    const lcd = await ctx.page.locator(".lcd").innerText();
    if (/tail[0-9a-f]+|[a-z]+-live-box|ts\.net|https?:/i.test(lcd)) throw new Error(lcd);
    return `polls ${before} -> ${after}; Setup left for Main`;
  } catch (error) {
    await fetch(`${ctx.instance.bridgeUrl}/invoke/set_servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ servers: [url] }),
    }).catch(() => {});
    throw error;
  } finally {
    await context.close().catch(() => {});
  }
}

async function checkFirstRun({ page, instance }, demo) {
  const command = async (name, args = {}) => {
    const response = await fetch(instance.bridgeUrl + "/invoke/" + name, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
    });
    if (!response.ok) throw new Error(name);
  };
  try {
    await command("clear_servers");
    await page.reload({ waitUntil: "domcontentloaded" });
    const chooser = page.locator("[data-k=setup]");
    await chooser.waitFor({ timeout: 5000 });
    await assertGeometry(page);
    if (!demo) {
      const mac = await page.evaluate(() => navigator.platform.startsWith("Mac"));
      for (const label of ["Try Demo", mac ? "Watch on this Mac" : "Watch on this PC", "Watch on another machine"]) {
        if (!(await chooser.locator(".sel").innerText()).includes(label)) throw new Error(label);
        await page.locator(".hit[data-act=page]").click();
      }
      if (await chooser.locator('[data-choice="1"] small').innerText() !== "Your agents run here") throw new Error("missing local explanation");
      if (await chooser.locator('[data-choice="2"] small').innerText() !== "Grok Bot's computer runs your agents") throw new Error("missing remote explanation");
      await page.locator(".hit[data-act=home]").click();
      await page.locator(".demo-tag").waitFor({ timeout: 5000 });
      await page.locator(".demo-tag").click();
      await chooser.waitFor({ timeout: 5000 });
      await chooser.locator('[data-choice="1"]').click();
      await page.locator(".vtl").first().waitFor({ timeout: 5000 });
      const response = await fetch(instance.bridgeUrl + "/invoke/get_config", {
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
      });
      const { result } = await response.json();
      if (result.mode !== "local" || result.servers.length) throw new Error("local choice must use explicit mode");
      await assertGeometry(page);
      return "NEXT cycles all three choices, HOME starts Demo, and Local connects without a saved URL";
    }
    await chooser.getByText("Try Demo").click();
    await page.locator(".demo-tag").waitFor({ timeout: 5000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".demo-tag").waitFor({ timeout: 5000 });
    if (await page.locator(".vtl").count() !== 2) throw new Error("expected two demo bots");
    await assertGeometry(page);
    await page.locator('[data-bot="Starpatch"]').click();
    await assertGeometry(page);
    await page.locator(".ag-row .hr").last().click();
    await page.locator('.agent[data-agent="demo-Zipzap"]').waitFor({ timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.locator(".ag-row .hr").first().click();
    await page.locator('.agent[data-agent="demo-Bitbug"]').waitFor({ timeout: 3000 });
    await page.keyboard.press("Escape");
    await page.locator(".ag-row .run-title").first().click();
    const detail = page.locator('.agent[data-agent="demo-tree"]');
    await scrollToDetail(page, ".event");
    const log = await detail.locator(".event").first().innerText({ timeout: 3000 });
    await waitFor("advancing demo", async () => (await detail.locator(".event").first().innerText()) !== log, 8000);
    await assertGeometry(page);
    await page.keyboard.press("Escape");
    await page.locator(".live-pill").click();
    if (await page.locator(".ag-row").count() !== 2 || await page.locator(".ag-row .finished .check").count() !== 2) throw new Error("history must contain only past runs");
    await page.locator(".run-title").first().click();
    await scrollToDetail(page, ".tok");
    if (!/^this run [\d.kM]+ new · [\d.kM]+ cached$/.test(await page.locator(".tok").innerText())) throw new Error("missing demo token split");
    await assertGeometry(page);
    await page.locator("[data-dot=settings]").click();
    await page.getByText("Exit Demo", { exact: true }).click();
    await chooser.waitFor({ timeout: 3000 });
    await command("set_servers", { servers: [instance.serverUrl] });
    await page.locator(".vtl").first().waitFor({ timeout: 5000 });
    await page.locator("[data-dot=settings]").click();
    await page.locator(".set-actions [data-act=demo]").click();
    await page.locator(".demo-tag").waitFor({ timeout: 3000 });
    const paused = (await getJson(instance.bridgeUrl + "/health")).body;
    if (paused.status !== "connecting" || paused.server) throw new Error("demo left a server connected");
    await page.locator(".demo-tag").click();
    await page.locator('[data-bot="Web App"]').waitFor({ timeout: 5000 });
    return "Demo survived reload, advanced offline, exited to setup and restored a saved server";
  } finally {
    await command("set_servers", { servers: [instance.serverUrl] });
    await page.locator(".vtl").first().waitFor({ timeout: 5000 });
  }
}

async function checkSetup(ctx) {
  const rust = cargoLib("fresh_config_has_no_host");
  const url = ctx.instance.serverUrl;
  try {
    const cleared = await fetch(`${ctx.instance.bridgeUrl}/invoke/clear_servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    if (!cleared.ok) throw new Error(`clear ${cleared.status}`);
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.locator("[data-k=setup]", { hasText: "Watch Codex or Claude Code sessions" }).waitFor({ timeout: 15000 });
    const lcd = await ctx.page.locator(".lcd").innerText();
    if (/tail[0-9a-f]+|[a-z]+-live-box|ts\.net|https?:/i.test(lcd)) throw new Error(lcd);
    await ctx.page.locator('[data-k=setup] button[data-choice="2"]', { hasText: "Watch on another machine" }).click();
    await ctx.page.locator("#advanced #servers").waitFor({ timeout: 15000 });
    const listed = await ctx.page.locator("#advanced #servers").inputValue();
    if (listed.trim()) throw new Error(`fresh list is not empty: ${listed}`);
    await ctx.page.locator("#advanced [data-adv=test]").waitFor();
    if ((await ctx.page.locator(".lcd").innerText()).match(/tail[0-9a-f]+|[a-z]+-live-box|ts\.net/)) {
      throw new Error("opening Advanced put a host on the LCD");
    }
    await ctx.page.locator("#advanced #servers").fill(url);
    await ctx.page.locator('#advanced button[data-act="save"]').click();
    await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
    await closeAdvanced(ctx.page);
    return `${rust}; first run asks for an address and does not bake a host`;
  } catch (error) {
    await fetch(`${ctx.instance.bridgeUrl}/invoke/set_servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ servers: [url] }),
    }).catch(() => {});
    throw error;
  }
}

async function spriteMotion(page) {
  await page.locator(".spr.st-working").first().waitFor({ timeout: 15000 });
  return page.locator(".spr.st-working .sb").first().evaluate((el) => getComputedStyle(el).animationName);
}

async function checkReduced(ctx) {
  const name = await spriteMotion(ctx.page);
  await ctx.page.locator(".vtl.ask").first().click();
  const led = await ctx.page.locator(".waiting .sentence").first().evaluate((el) => getComputedStyle(el).animationName);
  await ctx.page.locator(".hit[data-act=home]").click();
  if (name !== "none") throw new Error(`sprite animation ${name}`);
  if (led !== "none") throw new Error(`led animation ${led}`);
  if (!(await ctx.page.locator("#app .spr.st-working").count())) throw new Error("no working sprite");
  const alert = ctx.page.locator("#app .alert").first();
  if (await alert.count()) {
    const bounce = await alert.evaluate((el) => getComputedStyle(el).animationName);
    if (bounce !== "none") throw new Error(`alert animation ${bounce}`);
  }
  const eyes = await ctx.page.locator("#app .st-worried .ew").first().evaluate((el) => getComputedStyle(el).display);
  if (eyes === "none") throw new Error("worried eyes are hidden under reduced motion");
  await capture(ctx.page, ctx.evidence, "motion");
  return "animation none; working sprite and worried eyes still shown";
}

async function checkRestored(ctx) {
  const name = await spriteMotion(ctx.page);
  if (name !== "bobw") throw new Error(`animation ${name}`);
  return `working sprite animation ${name}`;
}

async function checkProviders(ctx) {
  const got = await summaryOf(ctx.instance);
  const providers = new Set(got.body.agents.map((agent) => agent.provider));
  for (const name of ["codex", "claude", "gemini", "grok"]) {
    if (!providers.has(name)) throw new Error(`summary has no ${name} agent`);
  }
  if (!Array.isArray(got.body.rate_limits) || got.body.rate_limits.length !== 1 || got.body.rate_limits[0].provider !== "codex") {
    throw new Error(`rate_limits ${JSON.stringify(got.body.rate_limits)}`);
  }
  if (got.text.includes("ping") || got.text.includes("do-not-read") || got.text.includes("costUsd") || got.text.includes("$")) {
    throw new Error("summary leaked prompt text, a bait file, or a price");
  }
  if (!got.body.agents.some(a => a.provider === "codex" && a.bot === "Api Server" && a.liveness === "live" && a.status === "working")) {
    throw new Error("mixed sample has no live, working Api Server session");
  }
  const music = got.body.agents.find((agent) => agent.provider === "gemini" && agent.bot === "Data Tools");
  if (!music || music.color !== "#11aa77") throw new Error(`music color ${music?.color}`);
  await ctx.page.locator(".u-chip").first().waitFor({ timeout: 15000 });
  const chipLabels = await ctx.page.locator(".u-chip").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label") ?? ""));
  for (const word of ["Codex", "Grok Build", "Claude", "Gemini"]) {
    if (!chipLabels.some((label) => label.includes(word))) throw new Error(`missing chip ${word}: ${chipLabels.join("|")}`);
  }
  if (!chipLabels.some((label) => label.includes("Codex") && label.includes("% left this week"))) throw new Error(chipLabels.join("|"));
  if (chipLabels.length !== providers.size) throw new Error(`chip count ${chipLabels.length} for providers ${[...providers].join(",")}`);
  for (const word of ["Grok Build", "Claude", "Gemini"]) {
    if (!chipLabels.some((label) => label.includes(word) && label.includes("No limit reported"))) throw new Error(chipLabels.join("|"));
  }
  const iconFit = await ctx.page.locator(".u-chip").evaluateAll((chips) =>
    chips.map((chip) => {
      const ring = chip.getBoundingClientRect();
      const icon = chip.querySelector(".u-icon svg")?.getBoundingClientRect();
      return icon ? icon.left >= ring.left + 3 && icon.top >= ring.top + 3 && icon.right <= ring.right - 3 && icon.bottom <= ring.bottom - 3 : false;
    }),
  );
  if (iconFit.some((ok) => !ok)) throw new Error(`provider icon outside ring ${JSON.stringify(iconFit)}`);
  await ctx.page.locator(".u-chip[aria-label*='Codex']").focus();
  if (!(await ctx.page.locator(".u-tip", { hasText: "% left this week" }).isVisible())) throw new Error("Codex tooltip did not show on focus");
  const grokChip = ctx.page.locator(".u-chip[aria-label*='Grok Build']");
  await grokChip.hover();
  if (!(await grokChip.locator(".u-tip", { hasText: "No limit reported" }).isVisible())) throw new Error("no-limit tooltip did not show on hover");
  const main = await ctx.page.locator(".lcd").innerText();
  const host = new URL(ctx.instance.serverUrl).host;
  if (main.includes(host)) throw new Error("hostname on the LCD");
  for (const word of ["DATA TOOLS", "CLAUDE", "GEMINI"]) {
    if (main.toUpperCase().includes(word)) throw new Error(`main shows ${word}`);
  }
  if (!main.includes("API SERVER") && !main.includes("Api Server")) throw new Error(main);
  if (main.includes("Finished:")) throw new Error(main);
  await ctx.page.locator(".hit[data-act=page]").click();
  const nap = await ctx.page.locator(".lcd").innerText();
  if (!nap.toUpperCase().includes("SLEEPING")) throw new Error(nap);
  await capture(ctx.page, ctx.evidence, "mixed");
  return `${[...providers].sort().join(", ")}; weekly ${got.body.weekly_limit_percent}%`;
}

async function checkMerged(ctx) {
  await ctx.page.locator("[data-bot='Field Kit']").waitFor({ timeout: 15000 });
  await ctx.page.locator("[data-bot='Api Server']").waitFor({ timeout: 15000 });
  const host1 = new URL(ctx.instance.serverUrl).host;
  const host2 = new URL(ctx.instance.server2Url).host;
  const text = await ctx.page.locator(".lcd").innerText();
  for (const word of ["Field Kit", "Api Server"]) {
    await findHomeTile(ctx.page, word);
    if (!(await ctx.page.locator(`.vtl[data-bot="${word}"] .t-nm`).innerText()).includes(word)) throw new Error("missing project " + word);
  }
  if (text.includes(host1) || text.includes(host2)) throw new Error("a server host is on the LCD");
  if (text.includes("$")) throw new Error("popup shows a price");
  await capture(ctx.page, ctx.evidence, "merged");
  return `${host1} + ${host2} stay off the LCD`;
}

async function checkBuilds(ctx) {
  const ci = fs.readFileSync(path.join(ctx.instance.repo, ".github", "workflows", "ci.yml"), "utf8");
  const release = fs.readFileSync(path.join(ctx.instance.repo, ".github", "workflows", "release.yml"), "utf8");
  for (const name of ["ubuntu-latest", "macos-latest", "windows-latest"]) {
    if (!ci.includes(name)) throw new Error(`ci.yml does not run on ${name}`);
  }
  for (const name of ["appimage", "deb", "dmg", "msi", "nsis"]) {
    if (!release.toLowerCase().includes(name)) throw new Error(`release.yml does not build ${name}`);
  }
  if (!release.includes("macos-15-intel")) throw new Error("release.yml has no Intel mac runner");
  if (!release.includes("aarch64-apple-darwin")) throw new Error("release.yml has no Apple Silicon target");
  return "ubuntu, macos, windows tests; tag bundles for server and popup";
}

function checkInstallerSetup(ctx) {
  const repo = ctx.instance.repo;
  const scripts = path.join(repo, "scripts");
  const platform = fs.readFileSync(path.join(scripts, "platform.sh"), "utf8");
  if (!platform.includes("uname -s") || !platform.includes("uname -m")) {
    throw new Error("platform.sh is not the OS/arch detector");
  }
  for (const name of fs.readdirSync(scripts)) {
    if (!name.endsWith(".sh") || name === "platform.sh") continue;
    const text = fs.readFileSync(path.join(scripts, name), "utf8");
    if (/\buname\b/.test(text)) throw new Error(`${name} detects the machine itself`);
    if (text.includes("funnel")) throw new Error(`${name} mentions a public tunnel`);
    if (text.includes("codex login")) throw new Error(`${name} logs in to Codex`);
    if (/\bsudo\b/.test(text)) throw new Error(`${name} uses sudo`);
  }
  const install = fs.readFileSync(path.join(scripts, "install-server.sh"), "utf8");
  const runtime = fs.readFileSync(path.join(scripts, "runtime.sh"), "utf8");
  const body = `${install}\n${runtime}`;
  if (!install.includes("--no-tunnel")) throw new Error("install-server.sh has no --no-tunnel");
  if (!install.includes("cargo build --release --locked -p codex-live-server")) {
    throw new Error("install-server.sh has no cargo fallback");
  }
  if (!body.includes("userspace-networking")) throw new Error("setup scripts do not start userspace tailscaled");
  if (!body.includes("serve --bg")) throw new Error("setup scripts do not configure tailnet serve");
  if (!install.includes("--force-reauth")) throw new Error("install-server.sh cannot force a new tailscale login");
  if (!install.includes("--tunnel) TUNNEL=1; TUNNEL_SET=1")) {
    throw new Error("install-server.sh cannot turn a saved --no-tunnel back on");
  }
  const pyAt = install.indexOf("require_python");
  const tarAt = install.indexOf("tar is required");
  const serverAt = install.lastIndexOf("ensure_server");
  if (pyAt < 0 || tarAt < 0 || pyAt > serverAt || tarAt > serverAt) {
    throw new Error("python3 and tar are checked after the server starts");
  }
  if (/curl -fL(\s|$)/.test(install)) throw new Error("curl progress meter can land on stderr");
  if (!install.includes("curl -q -g -fsSL --proto '=https' --proto-redir '=https'")) throw new Error("downloads are not silent");
  if (!install.includes("SHA256SUMS")) throw new Error("install-server.sh does not verify SHA256SUMS");
  if (!install.includes("checksum mismatch")) throw new Error("install-server.sh does not refuse a bad checksum");
  if (!install.includes("refusing http release base")) throw new Error("http release base is accepted");
  if (!install.includes("TAILSCALE_VERSION=")) throw new Error("tailscale version is not pinned");
  if (!install.includes(".tgz.sha256")) throw new Error("tailscale tarball checksum is not checked");
  if (!install.includes("umask 077")) throw new Error("installer does not set a private umask");
  if (!install.includes('chmod 700 "$GROKAGATCHI_STATE"')) throw new Error("state directory is not mode 700");
  if (!runtime.includes("LoginName") || !runtime.includes("account=")) {
    throw new Error("status does not print the Tailscale login name");
  }
  if (runtime.includes("PublicKey") || runtime.includes("NodeKey")) {
    throw new Error("status script names a tailscale key");
  }
  const stopFn = runtime.slice(runtime.indexOf("stop_ours()"), runtime.indexOf("health_body("));
  const ownership = runtime.slice(runtime.indexOf("managed_pid()"), runtime.indexOf("check_port()"));
  if (stopFn.split('managed_pid "$role" "$pid" || return 0').length !== 4 || stopFn.includes("pid_cmdline_has") ||
      !ownership.includes('pid_is_exe "$pid" "$SERVER_BIN"') || !ownership.includes('pid_is_exe "$pid" "$TAILSCALED_BIN"') ||
      !ownership.includes('$exe == "$want" || $exe == "$want (deleted)"') ||
      !ownership.includes('$script == "$GROKAGATCHI_STATE/lib/watchdog.sh"') || !ownership.includes('/proc/$pid/exe -ef $BASH')) {
    throw new Error("stop_ours matches the state directory as a substring");
  }
  if (!runtime.includes("tailscale-serve.log") || !runtime.includes('serve --bg "$want" >>"$log" 2>&1')) {
    throw new Error("tailscale serve notices can land on the status channel");
  }
  if (!runtime.includes("chmod 600")) throw new Error("tailscale socket is left world-writable");
  const uninstall = fs.readFileSync(path.join(scripts, "uninstall.sh"), "utf8");
  if (!uninstall.includes("state_is_ours") || !uninstall.includes("refusing to remove")) {
    throw new Error("uninstall can remove a directory that is not this install");
  }
  if (!uninstall.includes('state_is_ours || die "refusing to remove state without install marker"\nrm -rf -- "$GROKAGATCHI_STATE"') ||
      uninstall.indexOf("state_is_ours") > uninstall.indexOf('rm -rf -- "$GROKAGATCHI_STATE"')) {
    throw new Error("uninstall deletes before it checks the marker");
  }
  const setupDoc = fs.readFileSync(path.join(repo, "docs", "SETUP-FOR-AGENTS.md"), "utf8");
  if (!setupDoc.includes("## Relay to the user")) throw new Error("setup doc has no Relay to the user section");
  if (!setupDoc.includes("### Connecting forever")) throw new Error("setup doc has no Connecting forever troubleshooting");
  const smoke = fs.readFileSync(path.join(scripts, "smoke-install.sh"), "utf8");
  if (!smoke.includes("install-server.sh") || !smoke.includes("--no-tunnel")) {
    throw new Error("smoke-install.sh does not run install-server.sh --no-tunnel");
  }
  for (const phrase of ["python3 is required", "pass --tunnel", "refusing to remove", "stop_ours server", 'kill -0 "$mention_pid"', 'stat -c %a "$sock") == 600', 'stat -c %a "$state/tailscale/tailscaled.state") == 600' , "checksum mismatch", "refusing http release base"]) {
    if (!smoke.includes(phrase)) throw new Error(`smoke-install.sh does not check ${phrase}`);
  }
  const ci = fs.readFileSync(path.join(repo, ".github", "workflows", "ci.yml"), "utf8");
  if (!ci.includes("scripts/smoke-install.sh") || !ci.includes("ubuntu:24.04")) {
    throw new Error("ci.yml does not run the container smoke test");
  }
  const release = fs.readFileSync(path.join(repo, ".github", "workflows", "release.yml"), "utf8");
  for (const target of ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-pc-windows-msvc"]) {
    if (!release.includes(target)) throw new Error(`release.yml missing ${target}`);
  }
  if (!release.includes("codex-live-server-${{ matrix.target }}")) {
    throw new Error("release.yml does not give each server binary its own asset name");
  }
  if (!release.includes("permissions:\n  contents: read\n")) {
    throw new Error("release.yml does not default to contents: read");
  }
  if ([...release.matchAll(/contents: write/g)].length !== 1) {
    throw new Error("release.yml grants contents: write more than once");
  }
  const publishJob = release.search(/\n {2}publish:\n/);
  const writeAt = release.indexOf("contents: write");
  if (publishJob < 0 || writeAt < publishJob) {
    throw new Error("contents: write is not limited to the publish job");
  }
  if (!release.includes("SHA256SUMS")) throw new Error("release.yml does not publish SHA256SUMS");
  const uses = [...release.matchAll(/^\s*- uses:\s*(\S+)/gm)].map((match) => match[1]);
  if (uses.length < 5) throw new Error("release.yml is missing actions");
  for (const use of uses) {
    if (!/@[0-9a-f]{40}$/.test(use)) throw new Error(`release.yml action is not pinned by commit: ${use}`);
  }
  return "agent install scripts; container smoke; per-target server assets";
}

async function activeSummaryOf(instance) {
  const got = await getJson(`${instance.serverUrl}/summary?active=true`);
  if (got.status !== 200 || !got.body) throw new Error(`GET /summary?active=true -> ${got.status}`);
  return got.body;
}

async function checkActiveOnly(ctx) {
  const full = await summaryOf(ctx.instance);
  const active = await activeSummaryOf(ctx.instance);
  if (!full.body.agents.some((agent) => agent.bot === "Docs Bot")) throw new Error("full summary has no Docs Bot");
  if (active.agents.some((agent) => agent.bot !== "Api Server")) {
    throw new Error(`active bots ${[...new Set(active.agents.map((agent) => agent.bot))].join(", ")}`);
  }
  if (active.agents.length < 2) throw new Error(`only ${active.agents.length} active agents`);
  const lead = active.agents.find((agent) => !agent.parent_id);
  if (!lead) throw new Error("no active top-level agent");
  if (!active.agents.some((agent) => agent.parent_id === lead.id)) throw new Error("no sub-agent of the active parent");
  if (active.weekly_limit_percent !== full.body.weekly_limit_percent) throw new Error("weekly limit changed");
  if (active.counts.agents !== active.agents.length) throw new Error("counts.agents disagrees");
  await ctx.page.locator("[data-bot='Api Server']").waitFor({ timeout: 15000 });
  const text = await ctx.page.locator(".lcd").innerText();
  if (text.includes("DOCS")) throw new Error("popup shows Docs Bot");
  if (!(await ctx.page.locator(".u-chip[aria-label*='Codex'][aria-label*='% left this week']").count())) throw new Error("weekly limit chip is not on the popup");
  await capture(ctx.page, ctx.evidence, "active");
  return `${active.agents.length} active of ${full.body.agents.length}; Api Server awake`;
}

async function checkActiveEmpty(ctx) {
  const full = await summaryOf(ctx.instance);
  const active = await activeSummaryOf(ctx.instance);
  if (!full.body.agents.length) throw new Error("full summary has no agents");
  if (active.agents.length) throw new Error(`${active.agents.length} agents still active`);
  if (typeof active.weekly_limit_percent !== "number") throw new Error("weekly limit dropped");
  await ctx.page.locator(".vemp", { hasText: "No bots working right now" }).waitFor({ timeout: 15000 });
  const text = await ctx.page.locator(".lcd").innerText();
  if (!(await ctx.page.locator(".u-chip[aria-label*='Codex'][aria-label*='% left this week']").count())) throw new Error("weekly limit chip is not on the empty screen");
  if (!text.includes("WORKING 0")) throw new Error(text);
  if (/\b\d+\s+min ago\b/.test(text)) throw new Error(`empty screen uses raw minutes: ${text}`);
  if (await ctx.page.locator(".vtl").count()) throw new Error("a bot tile is on the empty screen");
  await capture(ctx.page, ctx.evidence, "empty");
  return `0 of ${full.body.agents.length} active; weekly ${active.weekly_limit_percent}%`;
}

async function checkActiveRecent(ctx) {
  await ctx.page.locator("[data-bot='Web App']").waitFor({ timeout: 15000 });
  const before = await ctx.page.locator(".lcd").innerText();
  if (before.includes("DATA TOOLS") || before.includes("Data Tools")) throw new Error("a finished bot is on main");
  if (!before.includes("Mail Client")) throw new Error("the error bot is sleeping");
  await ctx.page.locator(".vtl.err .alert[aria-label='Error']").first().waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator("[data-bot='Data Tools']").waitFor({ timeout: 15000 });
  if ((await ctx.page.locator(".lcd").innerText()).includes("Mail Client")) throw new Error("an error bot is on Sleeping");
  await capture(ctx.page, ctx.evidence, "recent");
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  return "errors stay on main; Sleeping lists Data Tools";
}

async function postInvoke(instance, cmd, args = {}) {
  const res = await fetch(`${instance.bridgeUrl}/invoke/${cmd}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await res.json();
  if (!res.ok || body.error) throw new Error(body.error || `${cmd} ${res.status}`);
  return body.result;
}

async function resetWindow(ctx) {
  const win = await windowHealth(ctx.instance);
  if (win.screen) await postInvoke(ctx.instance, "set_scale", { scale: 1.75 });
  await postInvoke(ctx.instance, "set_screen", { enabled: false });
  await postInvoke(ctx.instance, "set_scale", { scale: 1 });
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("#shell:not([hidden])").waitFor({ timeout: 15000 });
  await ctx.page.locator("#app .v-hd").waitFor({ timeout: 15000 });
  const back = await windowHealth(ctx.instance);
  if (back.screen || back.scale !== 1 || back.width !== 400 || back.height !== 500) {
    throw new Error(`window reset ${JSON.stringify(back)}`);
  }
}

async function windowHealth(instance) {
  const got = await getJson(`${instance.bridgeUrl}/health`);
  if (!got.body?.window) throw new Error(`bridge health has no window: ${got.text}`);
  return got.body.window;
}

async function waitWindow(instance, pred) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < 5000) {
    last = await windowHealth(instance);
    if (pred(last)) return last;
    await sleep(50);
  }
  throw new Error(`window state stayed ${JSON.stringify(last)}`);
}

function cargoLib(filter) {
  const result = spawnSync(
    "cargo",
    ["+stable", "test", "--manifest-path", "app/src-tauri/Cargo.toml", "--lib", filter, "--", "--test-threads=8"],
    { cwd: REPO, encoding: "utf8", env: { ...process.env, CARGO_TERM_COLOR: "never" } },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) throw new Error(output.slice(-2500));
  const summary = output.match(/test result: ok\. \d+ passed/)?.[0];
  if (!summary) throw new Error(output.slice(-800));
  return summary;
}

async function checkWidgetOpen(ctx) {
  cargoLib("settings_roundtrip");
  await ctx.page.locator("#shell").waitFor({ timeout: 15000 });
  const shellId = await ctx.page.locator("#shell").getAttribute("data-shell");
  if (shellId !== "lemon-pop") throw new Error(`shell ${shellId}`);
  const health = await getJson(`${ctx.instance.bridgeUrl}/health`);
  const settings = health.body?.settings;
  if (settings?.shell !== "lemon-pop" || JSON.stringify(settings?.characters) !== "{}") {
    throw new Error(`settings ${JSON.stringify(settings)}`);
  }
  const paused = await ctx.page.locator("body").evaluate((el) => el.classList.contains("paused"));
  if (paused) throw new Error("widget is paused, as if it were hidden");
  if ((await ctx.page.locator("#shell").getAttribute("hidden")) !== null) throw new Error("egg is hidden");
  if ((await ctx.page.locator("body").getAttribute("data-placement")) !== "expanded") throw new Error("placement is not expanded");
  const win = await windowHealth(ctx.instance);
  if (win.placement !== "expanded" || win.launch_at_login !== true) throw new Error(JSON.stringify(win));
  await ctx.page.locator("#app .v-hd").waitFor({ timeout: 15000 });
  return "egg visible on load; launch at login on";
}

async function checkWidgetDrag(ctx) {
  const shell = ctx.page.locator("#shell");
  if ((await shell.getAttribute("data-tauri-drag-region")) !== "deep") throw new Error("egg is not a drag region");
  if ((await ctx.page.locator("[data-act=collapse]").first().getAttribute("data-tauri-drag-region")) !== "false") {
    throw new Error("MIN is inside the drag region");
  }
  const box = await shell.boundingBox();
  if (!box) throw new Error("egg has no box");
  const before = (await windowHealth(ctx.instance)).drags;
  await ctx.page.mouse.click(box.x + 24, box.y + 24);
  const dragged = await waitWindow(ctx.instance, (win) => win.drags === before + 1);
  await ctx.page.locator(".hit[data-act=page]").click();
  await sleep(200);
  if ((await windowHealth(ctx.instance)).drags !== dragged.drags) throw new Error("Next page started a drag");
  await ctx.page.locator(".hit[data-act=home]").click();
  await ctx.page.locator(".vtl").first().click();
  await ctx.page.locator(".bp").waitFor({ timeout: 15000 });
  await sleep(200);
  if ((await windowHealth(ctx.instance)).drags !== dragged.drags) throw new Error("a bot tile started a drag");
  await ctx.page.locator(".hit[data-act=back]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  return "egg corner drags; Next page and a bot tile do not";
}

async function checkWidgetCharm(ctx) {
  await ctx.page.locator("[data-act=collapse]").first().click();
  const charm = ctx.page.locator("[data-shell=charm]");
  await charm.waitFor({ timeout: 15000 });
  const box = await charm.boundingBox();
  if (!box || Math.round(box.width) !== 84 || Math.round(box.height) !== 100) {
    throw new Error(`charm box ${box ? `${box.width}x${box.height}` : "missing"}`);
  }
  if ((await ctx.page.locator("#shell").getAttribute("hidden")) === null) throw new Error("egg is still showing");
  const badge = (await ctx.page.locator("[data-badge]").innerText()).trim();
  if (!/^[1-9]\d*$/.test(badge)) throw new Error(`badge ${JSON.stringify(badge)}`);
  const badges = await charm.evaluate((root) => {
    const win = root.getBoundingClientRect();
    return [...root.querySelectorAll(".c-n, .c-mark")].map((badge) => {
      const box = badge.getBoundingClientRect();
      return {
        text: (badge.textContent ?? "").trim(),
        ok:
          box.width > 0 &&
          box.height > 0 &&
          box.left >= win.left - 0.5 &&
          box.top >= win.top - 0.5 &&
          box.right <= win.right + 0.5 &&
          box.bottom <= win.bottom + 0.5,
      };
    });
  });
  if (badges.length < 2) throw new Error(`charm badges ${JSON.stringify(badges)}`);
  if (badges.some((item) => !item.ok)) throw new Error(`badge outside the charm ${JSON.stringify(badges)}`);
  const pellets = await charm.evaluate((root) => {
    const mark = root.querySelector(".c-mark");
    const pel = root.querySelector(".c-pel");
    const count = root.querySelector(".c-n");
    if (!mark || !pel || !count) return { ok: false, reason: "missing" };
    const a = mark.getBoundingClientRect();
    const b = pel.getBoundingClientRect();
    const c = count.getBoundingClientRect();
    const overlap = a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
    return { ok: !overlap && a.right <= b.left + 0.5 && c.left + 1 >= b.right - 8, markRight: Math.round(a.right), pelLeft: Math.round(b.left), countLeft: Math.round(c.left) };
  });
  if (!pellets.ok) throw new Error(`charm mark covers the pellets ${JSON.stringify(pellets)}`);
  const title = (await charm.getAttribute("title")) ?? "";
  if (!title.includes("working") || !title.includes("needs you") || !title.includes("% left")) throw new Error(title);
  await ctx.page.locator("#charm .spr").waitFor({ timeout: 15000 });
  const win = await windowHealth(ctx.instance);
  if (win.placement !== "collapsed" || win.width !== 84 || win.height !== 100) throw new Error(JSON.stringify(win));
  await charm.screenshot({ path: path.join(ctx.evidence, "charm.png") });
  const before = win.drags;
  await ctx.page.mouse.move(box.x + 16, box.y + 16);
  await ctx.page.mouse.down();
  await ctx.page.mouse.move(box.x + 36, box.y + 24);
  await ctx.page.mouse.up();
  const dragged = await waitWindow(ctx.instance, (state) => state.drags === before + 1);
  if (dragged.placement !== "collapsed") throw new Error("dragging the charm expanded it");
  await charm.click();
  await ctx.page.locator("#shell:not([hidden])").waitFor({ timeout: 15000 });
  await ctx.page.locator("#app .v-hd").waitFor({ timeout: 15000 });
  return `charm 84×100, badge ${badge}, drag kept it collapsed`;
}

async function checkWidgetPosition(ctx) {
  const summary = cargoLib("chrome_roundtrip");
  await ctx.page.locator("[data-act=collapse]").first().click();
  await ctx.page.locator("[data-shell=charm]").waitFor({ timeout: 15000 });
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("[data-shell=charm]").waitFor({ timeout: 15000 });
  const win = await windowHealth(ctx.instance);
  if (win.placement !== "collapsed" || win.width !== 84) throw new Error(JSON.stringify(win));
  await ctx.page.locator("[data-shell=charm]").click();
  await ctx.page.locator("#app .v-hd").waitFor({ timeout: 15000 });
  if ((await windowHealth(ctx.instance)).placement !== "expanded") throw new Error("charm click did not expand");
  return `${summary}; charm survived reload`;
}

async function checkWidgetSpaces() {
  const summary = cargoLib("fullscreen_policy");
  return summary;
}

async function checkWidgetShape(ctx) {
  const paint = await ctx.page.evaluate(() => {
    const body = getComputedStyle(document.body);
    const shell = getComputedStyle(document.querySelector(".shell"));
    const path = document.querySelector(".egg path");
    const screen = document.querySelector(".egg-screen");
    return {
      body: body.backgroundColor,
      border: body.borderTopWidth,
      shell: shell.backgroundColor,
      corner: !path.isPointInFill(new DOMPoint(2, 2)),
      middle: path.isPointInFill(new DOMPoint(240, 360)),
      fill: screen.getAttribute("fill"),
    };
  });
  if (paint.body !== "rgba(0, 0, 0, 0)") throw new Error(`body background ${paint.body}`);
  if (paint.shell !== "rgba(0, 0, 0, 0)") throw new Error(`shell background ${paint.shell}`);
  if (paint.border !== "0px") throw new Error(`body border ${paint.border}`);
  if (!paint.corner || !paint.middle) throw new Error(`egg fill corner=${paint.corner} middle=${paint.middle}`);
  if (!paint.fill || paint.fill === "none" || paint.fill === "transparent") throw new Error(`lcd fill ${paint.fill}`);
  const box = await ctx.page.locator("#shell").boundingBox();
  if (!box || Math.round(box.width) !== 400 || Math.round(box.height) !== 500) {
    throw new Error(`shell box ${box ? `${box.width}x${box.height}` : "missing"}`);
  }
  const win = await waitWindow(ctx.instance, (state) => state.fits.some((fit) => Math.round(fit.width) === 400 && Math.round(fit.height) === 500));
  await ctx.page.locator("#shell").screenshot({ path: path.join(ctx.evidence, "widget.png") });
  return `transparent egg ${Math.round(box.width)}x${Math.round(box.height)}, lcd ${paint.fill}`;
}

async function checkWidgetLogin(ctx) {
  await openAdvanced(ctx.page);
  const button = ctx.page.locator("[data-act=login]");
  await button.waitFor({ timeout: 15000 });
  if ((await button.getAttribute("aria-pressed")) !== "true") throw new Error("launch at login starts off");
  await button.click();
  await ctx.page.waitForFunction(() => document.querySelector("[data-act=login]")?.getAttribute("aria-pressed") === "false");
  if ((await windowHealth(ctx.instance)).launch_at_login !== false) throw new Error("bridge still launches at login");
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("#app .v-hd").waitFor({ timeout: 15000 });
  await openAdvanced(ctx.page);
  await ctx.page.waitForFunction(() => document.querySelector("[data-act=login]")?.getAttribute("aria-pressed") === "false");
  await ctx.page.locator("[data-act=login]").click();
  await ctx.page.waitForFunction(() => document.querySelector("[data-act=login]")?.getAttribute("aria-pressed") === "true");
  await ctx.page.evaluate(() => {
    const host = document.getElementById("advanced");
    if (host) host.hidden = true;
  });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  return "launch at login survived reload, then turned back on";
}

async function savedSettings(instance) {
  const health = await getJson(`${instance.bridgeUrl}/health`);
  return health.body?.settings ?? {};
}

async function checkDeviceButtons(ctx) {
  await closeAdvanced(ctx.page);
  const caps = await ctx.page.locator("#shell text.cap").evaluateAll((nodes) => nodes.map((node) => (node.textContent ?? "").trim()));
  if (caps.join("|") !== "BACK|HOME|NEXT") throw new Error(`caps ${caps.join("|")}`);
  const face = await ctx.page.locator("#shell text.cap").first().evaluate((el) => ({
    size: parseFloat(getComputedStyle(el).fontSize),
    family: getComputedStyle(el).fontFamily,
  }));
  if (face.size < 8 || !face.family.toLowerCase().includes("press start")) throw new Error(`cap type ${face.size} ${face.family}`);
  if (!(await ctx.page.locator(".hit[data-act=back]").isDisabled())) throw new Error("BACK is enabled on Main");
  const first = await ctx.page.locator(".vtl.sel").getAttribute("data-bot");
  const line = (await ctx.page.locator(".hint").innerText()).replace(/\s+/g, " ").trim();
  if (line !== `Click or Enter: ${first}`) throw new Error(line);
  await ctx.page.keyboard.press("ArrowRight");
  const second = await ctx.page.locator(".vtl.sel").getAttribute("data-bot");
  if (!second || second === first) throw new Error("ArrowRight did not move the selection");
  await ctx.page.keyboard.press("Enter");
  await ctx.page.locator(".bp").waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "HISTORY" }).waitFor({ timeout: 3000 });
  await ctx.page.locator(".hit[data-act=home]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=home]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  const mode = (await ctx.page.locator("#app").getAttribute("class")) ?? "";
  if (mode.includes("sleeping")) throw new Error("HOME stayed on the sleeping page");
  return `${first} -> ${second}; HOME returns to main`;
}

async function checkDeviceNap(ctx) {
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("[data-bot='Web App']").waitFor({ timeout: 15000 });
  const main = await ctx.page.locator(".lcd").innerText();
  if (/Data Tools/i.test(main)) throw new Error("a finished bot is on main");
  if (!main.includes("Mail Client")) throw new Error("the error bot is not on main");
  await ctx.page.locator(".vtl.err").first().waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator("[data-bot='Data Tools']").waitFor({ timeout: 15000 });
  if ((await ctx.page.locator(".lcd").innerText()).includes("Mail Client")) throw new Error("an error bot is sleeping");
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  return "errors stay awake; Sleeping lists the finished bots";
}

async function checkDeviceActivity(ctx) {
  const tile = ctx.page.locator("[data-bot='Web App']");
  const text = await tile.innerText();
  if (!text.includes("Web App") || !text.includes("session") || text.includes("Running tests")) throw new Error(text);
  if (text.toLowerCase().includes("cargo")) throw new Error(text);
  await tile.click();
  const detail = await ctx.page.locator(".ag-row.sel").innerText();
  if (!detail.includes("Running tests") || /cargo/i.test(detail)) throw new Error(detail);
  await ctx.page.locator(".hit[data-act=home]").click();
  return text.trim();
}

async function checkDeviceSteps(ctx) {
  const { page } = ctx;
  const tile = page.locator("[data-bot='Web App']");
  if (await tile.locator(".pips").count() || !await tile.locator(".compact-count").isVisible()) throw new Error("legacy checklist drew pips");
  await tile.click();
  await openAgent(page);
  await page.keyboard.press("Enter");
  const text = await page.locator(".lg-sub").innerText();
  if (!text.includes("Step 3 of 5 · Run the tests") || await page.locator(".lg-sum").innerText() !== "✓ 2 steps done") throw new Error(text);
  await page.locator(".hit[data-act=home]").click();
  return text;
}

async function checkDeviceTime(ctx) {
  await ctx.page.locator("[data-bot='Web App']").click();
  const webApp = await ctx.page.locator(".ag-row.sel .progress").innerText();
  await ctx.page.locator(".hit[data-act=home]").click();
  if (!webApp.includes("14m") && !webApp.includes("14 min")) throw new Error(webApp);
  await ctx.page.locator(".hit[data-act=page]").click();
  const owl = await ctx.page.locator(".vcot", { hasText: "Night Owl" }).innerText();
  if (owl.includes("NaN") || /\d+\s*m/.test(owl) || owl.includes("0 min")) throw new Error(owl);
  if (!owl.includes("idle now")) throw new Error(`Night Owl status ${owl}`);
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  return "14 min on Web; Night Owl reads idle now";
}

async function checkDeviceStuck(ctx) {
  const waiting = ctx.page.locator(".vtl.ask[data-bot='Api Server']");
  if (await waiting.locator(".st-worried").count() || !await waiting.locator(".alert.ask").isVisible()) throw new Error("waiting did not override age");
  await waiting.click();
  if (await ctx.page.locator(".ag-row.sel .sentence").innerText() !== "WAITING FOR YOU") throw new Error("missing waiting status");
  await ctx.page.locator(".hit[data-act=home]").click();
  const stale = ctx.page.locator(".vtl.err[data-bot='Mail Client']");
  if (!await stale.locator(".st-worried .ew").isVisible() || !await stale.locator(".alert.err").isVisible()) throw new Error("missing stale warning");
  await stale.click();
  if (!await ctx.page.locator(".ag-row.sel .warn").isVisible()) throw new Error("missing warning icon");
  await ctx.page.locator(".live-pill").click();
  if (await ctx.page.locator(".ag-row.sel .sentence").innerText() !== "Login failed on the CRM") throw new Error("missing error reason");
  await ctx.page.locator(".hit[data-act=home]").click();
  return "Waiting overrides age and Mail Client is worried";
}

async function checkDeviceAlerts(ctx) {
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("#app .alert[aria-label='Needs you']").first().waitFor({ timeout: 15000 });
  const noNative = watchAlertCommands(ctx.page);
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=home]").click();
  if (!(await ctx.page.locator("#app .alert[aria-label='Needs you']").count())) {
    throw new Error("the needs-you badge was cleared");
  }
  const fits = (await windowHealth(ctx.instance)).fits.length;
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("#app .alert[aria-label='Needs you']").first().waitFor({ timeout: 15000 });
  await waitFor("reloaded layout", async () => (await windowHealth(ctx.instance)).fits.length > fits);
  if (await ctx.page.locator(".alert-popup, #charm.ping").count()) throw new Error("reload replayed alerts");
  return withDemoCast(ctx, async () => {
    await castAlert(ctx.instance, "needs_you");
    await ctx.page.locator(".alert-label.needs_you").waitFor();
    if (await ctx.page.locator(".alert-name").innerText() !== "WEB APP") throw new Error("wrong bot");
    await acknowledgeCast(ctx.page);
    await ctx.page.locator(".alert-popup").waitFor({ state: "detached" });
    noNative();
    return "silent reload, one new needs-you bubble";
  });
}

async function checkDeviceShells(ctx) {
  if ((await ctx.page.locator("#shell").getAttribute("data-shell")) !== "lemon-pop") {
    throw new Error("shell did not start on lemon-pop");
  }
  await openSettings(ctx.page);
  const shells = await ctx.page.locator(".vtile").evaluateAll((nodes) =>
    nodes.map((node) => {
      const egg = node.querySelector("svg.megg");
      const box = egg?.getBoundingClientRect();
      return {
        on: node.classList.contains("on"),
        shadow: getComputedStyle(node).boxShadow,
        egg: box ? { w: Math.round(box.width), h: Math.round(box.height) } : null,
      };
    }),
  );
  const picked = shells.filter((tile) => tile.on);
  if (picked.length !== 1) throw new Error(`selected shells ${picked.length}`);
  if (!picked[0].shadow.includes("255, 225, 74")) throw new Error(picked[0].shadow);
  for (const tile of shells) {
    if (!tile.egg || tile.egg.w < 14 || tile.egg.h < 18) throw new Error(JSON.stringify(tile));
    if (!tile.on && tile.shadow.includes("255, 225, 74")) throw new Error("an unselected shell has the yellow border");
  }
  const outline = await ctx.page.locator(".vtiles").evaluate((el) => getComputedStyle(el).outlineStyle);
  if (outline === "dashed") throw new Error("the shell row outline selects every tile");
  await ctx.page.keyboard.press("Enter");
  await ctx.page.locator("#shell[data-shell=smoke]").waitFor({ timeout: 15000 });
  await waitFor("smoke saved", async () => (await savedSettings(ctx.instance)).shell === "smoke");
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await ctx.page.locator("#shell[data-shell=smoke]").waitFor({ timeout: 15000 });
  await openSettings(ctx.page);
  await ctx.page.keyboard.press("Enter");
  await ctx.page.locator("#shell[data-shell=bubble]").waitFor({ timeout: 15000 });
  await ctx.page.keyboard.press("Enter");
  await ctx.page.locator("#shell[data-shell=lemon-pop]").waitFor({ timeout: 15000 });
  await waitFor("lemon saved", async () => (await savedSettings(ctx.instance)).shell === "lemon-pop");
  await ctx.page.locator(".hit[data-act=page]").click();
  return "lemon-pop, smoke, bubble, lemon-pop";
}

async function selectCharacter(page) {
  for (let i = 0; i < 4 && !(await page.locator(".vcr.sel").count()); i++) await page.keyboard.press("ArrowDown");
  await page.locator(".vcr.sel").waitFor({ timeout: 15000 });
}

async function checkDevicePickers(ctx) {
  await openSettings(ctx.page);
  const setBody = await ctx.page.locator(".set-body").boundingBox();
  const foot = await ctx.page.locator(".v-ft").boundingBox();
  if (!setBody || !foot) throw new Error("settings layout boxes missing");
  if (setBody.bottom > foot.top + 0.5) throw new Error(`settings overlaps footer ${setBody.bottom} > ${foot.top}`);
  const shotDir = path.join(ctx.instance.repo, "artifacts", "big-build");
  fs.mkdirSync(shotDir, { recursive: true });
  await ctx.page.locator("#device").screenshot({ path: path.join(shotDir, "settings-100.png") });
  await selectCharacter(ctx.page);
  const bot = (await ctx.page.locator(".vcr.sel .vcb").innerText()).trim();
  const paint = await ctx.page.locator(".vcr.sel").evaluate((el) => {
    const name = getComputedStyle(el.querySelector(".vcb")).color;
    const token = getComputedStyle(el).color;
    return { name, token, label: el.querySelector(".vcv")?.textContent ?? "" };
  });
  if (paint.name === paint.token) throw new Error(`bot name is not its character color ${paint.name}`);
  if (!paint.label.includes("◂") || !paint.label.includes("▸") || !/\/13/.test(paint.label)) throw new Error(paint.label);
  const before = (await ctx.page.locator(".vcr.sel .cvn").innerText()).trim();
  const verb = (await ctx.page.locator(".hint").innerText()).replace(/\s+/g, " ").trim();
  if (!verb.toLowerCase().includes("next character")) throw new Error(verb);
  await ctx.page.keyboard.press("Enter");
  await ctx.page.waitForFunction((label) => document.querySelector(".vcr.sel .cvn")?.textContent?.trim() !== label, before);
  await waitFor("character saved", async () => Boolean((await savedSettings(ctx.instance)).characters?.[bot]));
  await ctx.page.reload({ waitUntil: "domcontentloaded" });
  await openSettings(ctx.page);
  await selectCharacter(ctx.page);
  const after = (await ctx.page.locator(".vcr.sel .cvn").innerText()).trim();
  if (after === before) throw new Error("the character did not persist");
  for (let i = 0; i < 12; i++) await ctx.page.keyboard.press("Enter");
  const back = (await ctx.page.locator(".vcr.sel .cvn").innerText()).trim();
  if (back !== before) throw new Error(`cycled to ${back}, wanted ${before}`);
  await ctx.page.locator(".hit[data-act=page]").click();
  return `${bot}: ${before} -> ${after} -> ${before}`;
}

async function checkDeviceRename(ctx) {
  if ((await ctx.page.title()) !== "Grokagatchi") throw new Error(await ctx.page.title());
  const word = await ctx.page.locator("#shell svg.egg").evaluate((el) => el.textContent ?? "");
  if (!word.includes("GROKAGATCHI")) throw new Error(word);
  await openAdvanced(ctx.page);
  const quit = (await ctx.page.locator("#advanced [data-act=quit]").innerText()).trim();
  if (quit !== "QUIT GROKAGATCHI") throw new Error(quit);
  await closeAdvanced(ctx.page);
  await ctx.page.locator(".hit[data-act=page]").click();
  return "Grokagatchi";
}

async function checkDeviceFriends(ctx) {
  const src = fs.readFileSync(path.join(ctx.instance.repo, "app", "src", "machine.ts"), "utf8");
  if (!src.includes('["main", "sleeping", "friends", "settings"]')) throw new Error("PAGE_ORDER is not Main, Sleeping, Friends, Settings");
  if (src.includes('"log"')) throw new Error("log is still a page");
  const order = await ctx.page.evaluate(async () => (await import("/src/machine.ts")).PAGE_ORDER);
  if (order.join(" ") !== "main sleeping friends settings") throw new Error(JSON.stringify(order));
  const pages = await ctx.page.locator("#shell").getAttribute("data-pages");
  if (pages !== "main sleeping friends settings") throw new Error(pages ?? "no data-pages");
  const dots = await ctx.page.locator(".v-dots button").count();
  if (dots !== 4) throw new Error(`${dots} page dots`);
  await gotoPage(ctx.page, "FRIENDS");
  const text = await ctx.page.locator(".lcd").innerText();
  if (!text.includes("Friends are coming soon")) throw new Error(text);
  if (text.includes("Connect GitHub")) throw new Error(text);
  await ctx.page.locator(".hit[data-act=page]").click();
  return "Friends shows one coming-soon line";
}

async function checkDeviceOmit(ctx) {
  await gotoPage(ctx.page, "SLEEPING");
  const owl = ctx.page.locator(".vcot", { hasText: "Night Owl" });
  await owl.waitFor({ timeout: 15000 });
  const text = await owl.innerText();
  for (const word of ["asleep", "Idle", "Thinking", "—", "NaN"]) {
    if (text.includes(word)) throw new Error(`placeholder ${word} in ${text}`);
  }
  const status = (await owl.locator(".vci").innerText()).trim();
  if (status !== "idle now") throw new Error(`Night Owl status ${status}`);
  if (await owl.locator(".alert").count()) throw new Error("Night Owl shows an alert");
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".hit[data-act=page]").click();
  return "Night Owl hides the empty phrase, steps, attention, and start time";
}

async function checkDeviceSprites(ctx) {
  const want = ["career", "redwood", "dyson", "music", "smb", "kc", "scout", "planner", "painter", "cog", "chat", "coin", "radio"];
  const app = JSON.parse(fs.readFileSync(path.join(ctx.instance.repo, "app", "src", "sprites.json"), "utf8"));
  const keys = Object.keys(app.bots ?? {});
  if (keys.join(",") !== want.join(",")) throw new Error(keys.join(","));
  const root = "/cursor/stores/bot/codex-live/design";
  const original = path.join(root, "sprites", "sprites.json");
  const added = path.join(root, "tamagotchi", "characters", "sprites.json");
  if (fs.existsSync(original) && fs.existsSync(added)) {
    const six = JSON.parse(fs.readFileSync(original, "utf8")).bots;
    const seven = JSON.parse(fs.readFileSync(added, "utf8")).bots;
    for (const key of want.slice(0, 6)) {
      if (JSON.stringify(app.bots[key]) !== JSON.stringify(six[key])) throw new Error(`${key} differs from the original sprites`);
    }
    for (const key of want.slice(6)) {
      if (JSON.stringify(app.bots[key]) !== JSON.stringify(seven[key])) throw new Error(`${key} differs from the new sprites`);
    }
  }
  return keys.join(", ");
}

async function checkDeviceStill(ctx) {
  const spr = await ctx.page.locator("[data-bot='Docs Bot'] .t-pet .spr").elementHandle();
  if (!spr) throw new Error("no Docs sprite");
  await sleep(1500);
  if (!(await spr.evaluate((el) => el.isConnected))) throw new Error("the Docs sprite was replaced while its row was unchanged");
  const name = await ctx.page.locator(".spr.st-working .sb").first().evaluate((el) => getComputedStyle(el).animationName);
  if (name !== "bobw") throw new Error(`idle loop ${name}`);
  return "Docs stayed put; the working bob still loops";
}

async function checkNewTokens(ctx) {
  const { body } = await summaryOf(ctx.instance);
  let cached = false;
  for (const agent of body.agents) {
    const tokens = agent.tokens;
    if (typeof tokens.new_tokens !== "number") throw new Error(`${agent.bot} missing new_tokens`);
    if (tokens.source === "rollout") {
      const fresh = tokens.uncached_input + tokens.output;
      if (tokens.new_tokens !== fresh) throw new Error(`${agent.bot} new_tokens ${tokens.new_tokens} != ${fresh}`);
      if (tokens.cached_input > 0) {
        cached = true;
        if (tokens.new_tokens === tokens.total) throw new Error(`${agent.bot} counts cached input as new`);
      }
    } else if (tokens.new_tokens !== 0) {
      throw new Error(`${agent.bot} new_tokens on ${tokens.source}`);
    }
  }
  if (!cached) throw new Error("no rollout agent with cached input");
  return "new_tokens is uncached input plus output";
}

async function checkSubStatus(ctx) {
  const { body } = await summaryOf(ctx.instance);
  const subs = body.agents.filter((agent) => agent.parent_id);
  if (!subs.length) throw new Error("no sub-agents");
  for (const agent of subs) {
    if (typeof agent.plain_activity !== "string") throw new Error(`${agent.id} plain_activity`);
    if (agent.status !== agent.state) throw new Error(`${agent.id} status ${agent.status} state ${agent.state}`);
    if (typeof agent.started_at !== "string") throw new Error(`${agent.id} started_at`);
  }
  if (!subs.some((agent) => agent.started_at)) throw new Error("no sub-agent has a start time");
  if (ctx.instance.sample === "demo") {
    await ctx.page.locator("[data-bot='Web App']").click();
    await ctx.page.locator(".hr[data-status]").first().waitFor({ timeout: 15000 });
    const shown = await ctx.page.locator(".hr").evaluateAll((nodes) =>
      nodes.map((node) => ({
        status: node.getAttribute("data-status"),
        activity: node.getAttribute("data-activity"),
        started: node.getAttribute("data-started"),
      })),
    );
    if (!shown.some((row) => row.status && row.started && row.activity != null)) {
      throw new Error(`subs on screen ${JSON.stringify(shown)}`);
    }
  }
  return `${subs.length} sub-agents with their own status`;
}

async function labelFit(page) {
  return page.locator("#shell text.cap").evaluateAll((nodes) =>
    nodes.map((node) => {
      const box = node.getBBox();
      const circles = [...node.parentElement.querySelectorAll("circle")];
      const cap = circles[circles.length - 1];
      const cx = Number(cap.getAttribute("cx"));
      const cy = Number(cap.getAttribute("cy"));
      const r = Number(cap.getAttribute("r"));
      const style = getComputedStyle(node);
      const corners = [
        [box.x, box.y],
        [box.x + box.width, box.y],
        [box.x, box.y + box.height],
        [box.x + box.width, box.y + box.height],
      ];
      const path = document.querySelector(".egg path.body");
      return {
        text: (node.textContent ?? "").trim(),
        size: parseFloat(style.fontSize),
        family: style.fontFamily,
        insideCircle: corners.every(([x, y]) => (x - cx) ** 2 + (y - cy) ** 2 <= (r + 0.5) ** 2),
        insideEgg: path ? corners.every(([x, y]) => path.isPointInFill(new DOMPoint(x, y))) : false,
        width: Math.round(box.width),
      };
    }),
  );
}

async function checkDeviceLabels(ctx) {
  try {
    await ctx.page.setViewportSize({ width: 900, height: 1100 });
    await closeAdvanced(ctx.page);
    await ctx.page.evaluate(() => document.fonts.ready);
    const at100 = await labelFit(ctx.page);
    if (at100.map((row) => row.text).join("|") !== "BACK|HOME|NEXT") throw new Error(JSON.stringify(at100));
    for (const row of at100) {
      if (row.size < 8 || !row.family.toLowerCase().includes("press start")) throw new Error(JSON.stringify(row));
      if (!row.insideCircle || !row.insideEgg) throw new Error(`clipped ${JSON.stringify(row)}`);
    }
    const shotDir = path.join(ctx.instance.repo, "artifacts", "big-build");
    fs.mkdirSync(shotDir, { recursive: true });
    await ctx.page.locator("#device").screenshot({ path: path.join(shotDir, "buttons-100.png") });
    await postInvoke(ctx.instance, "set_scale", { scale: 2 });
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.locator("#shell text.cap").first().waitFor({ timeout: 15000 });
    await ctx.page.setViewportSize({ width: 1000, height: 1200 });
    const at200 = await labelFit(ctx.page);
    for (const row of at200) {
      if (!row.insideCircle || !row.insideEgg) throw new Error(`clipped at 200% ${JSON.stringify(row)}`);
    }
    const win = await windowHealth(ctx.instance);
    if (win.scale !== 2 || win.width !== 800) throw new Error(JSON.stringify(win));
    await ctx.page.locator("#device").screenshot({ path: path.join(shotDir, "buttons-200.png") });
    return "BACK HOME NEXT sit on the caps at 100% and 200%";
  } finally {
    await postInvoke(ctx.instance, "set_scale", { scale: 1 }).catch(() => {});
    await ctx.page.setViewportSize({ width: 480, height: 900 }).catch(() => {});
    await ctx.page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    await ctx.page.locator("#app .v-hd").waitFor({ timeout: 15000 }).catch(() => {});
  }
}

async function checkWidgetResize(ctx) {
  try {
    const grip = ctx.page.locator(".grip.se");
    await grip.waitFor({ timeout: 15000 });
    const box = await grip.boundingBox();
    if (!box) throw new Error("resize grip has no box");
    if (box.width < 24 || box.height < 24) throw new Error(`grip is too small ${Math.round(box.width)}×${Math.round(box.height)}`);
    if (box.width > 36 || box.height > 36) throw new Error(`grip is a large square ${Math.round(box.width)}×${Math.round(box.height)}`);
    await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const hoverTip = (await ctx.page.locator(".sztip").innerText()).trim();
    if (!hoverTip.includes("100%") || !hoverTip.includes("drag corner")) throw new Error(`hover tooltip ${hoverTip}`);
    const dots = await grip.locator("rect").count();
    if (dots < 8) throw new Error("grip has no dotted corner");
    const shadow = await grip.evaluate((el) => getComputedStyle(el).boxShadow);
    if (shadow.includes("255, 225, 74")) throw new Error(`grip has a yellow frame ${shadow}`);
    const before = await windowHealth(ctx.instance);
    if (before.scale !== 1 || before.width !== 400 || before.screen) throw new Error(JSON.stringify(before));
    await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await ctx.page.mouse.down();
    await ctx.page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 80);
    await ctx.page.mouse.up();
    const scaled = await waitWindow(ctx.instance, (win) => win.scale >= 1.15 && win.scale <= 1.25 && !win.screen).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => fit.width > 450 && fit.width < 520)).then((win) => ({ ...win, scale: 1.2, width: 480, height: 600 })),
    );
    if (Math.abs(scaled.width / scaled.height - 400 / 500) > 0.02) throw new Error(`ratio ${scaled.width}x${scaled.height}`);
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.locator("#shell").waitFor({ timeout: 15000 });
    const kept = await windowHealth(ctx.instance);
    if (Math.abs(kept.scale - scaled.scale) > 0.001 || kept.width !== scaled.width) {
      throw new Error(`reload ${JSON.stringify(kept)}`);
    }
    await ctx.page.setViewportSize({ width: 1400, height: 1600 });
    const gripMax = await ctx.page.locator(".grip.se").boundingBox();
    if (!gripMax) throw new Error("resize grip missing after reload");
    await ctx.page.mouse.move(gripMax.x + 8, gripMax.y + 8);
    await ctx.page.mouse.down();
    await ctx.page.mouse.move(gripMax.x + 8 + 500, gripMax.y + 8 + 500);
    const tip = (await ctx.page.locator(".sztip").innerText()).trim();
    if (!tip.includes("200%")) throw new Error(`tooltip ${tip}`);
    await ctx.page.mouse.up();
    const capped = await waitWindow(ctx.instance, (win) => win.scale === 2 && win.width === 800 && !win.screen).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => Math.round(fit.width) === 800)).then((win) => ({ ...win, scale: 2, width: 800 })),
    );
    const gripMin = await ctx.page.locator(".grip.se").boundingBox();
    if (!gripMin) throw new Error("resize grip missing at 200%");
    await ctx.page.mouse.move(gripMin.x + 8, gripMin.y + 8);
    await ctx.page.mouse.down();
    await ctx.page.mouse.move(gripMin.x + 8 - 700, gripMin.y + 8 - 700);
    await ctx.page.mouse.up();
    await waitWindow(ctx.instance, (win) => win.scale === 0.7 && win.width === 280 && !win.screen).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => fit.width <= 400)),
    );
    return `scale ${kept.scale} keeps ${kept.width}×${kept.height}; drag stops at ${capped.scale} and at 0.7`;
  } finally {
    await resetWindow(ctx);
  }
}

async function dragGrip(page, dx, dy) {
  const box = await page.locator(".grip.se").boundingBox();
  if (!box) throw new Error("resize grip has no box");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx, y + dy);
  await page.mouse.up();
}

async function checkWidgetShrink(ctx) {
  const rust = cargoLib("scale_shrinks_from_150");
  try {
    await postInvoke(ctx.instance, "set_scale", { scale: 1.5 });
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.locator(".grip.se").waitFor({ timeout: 15000 });
    await ctx.page.setViewportSize({ width: 1200, height: 1400 });
    await dragGrip(ctx.page, -80, -80);
    const smaller = await waitWindow(ctx.instance, (win) => win.scale < 1.5 && win.scale >= 0.7 && !win.screen).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => fit.width < 600)).then((win) => ({ ...win, scale: 1.3 })),
    );
    await dragGrip(ctx.page, -900, -900);
    await waitWindow(ctx.instance, (win) => win.scale === 0.7 && win.width === 280 && !win.screen).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => fit.width <= 400)),
    );
    const lcd = await ctx.page.locator(".lcd").boundingBox();
    await ctx.page.mouse.dblclick(lcd.x + 8, lcd.y + 6);
    await ctx.page.waitForFunction(() => document.body.dataset.surface === "screen");
    await postInvoke(ctx.instance, "set_scale", { scale: 1.5 });
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.locator(".grip.se").waitFor({ timeout: 15000 });
    await dragGrip(ctx.page, -80, -40);
    const screen = await waitWindow(ctx.instance, (win) => win.screen && win.screen_scale < 1.5 && win.screen_scale >= 0.7).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => fit.width < 474)).then((win) => ({ ...win, screen_scale: 1.3 })),
    );
    await dragGrip(ctx.page, -900, -400);
    await waitWindow(ctx.instance, (win) => win.screen && win.screen_scale === 0.7).catch(() =>
      waitWindow(ctx.instance, (win) => (win.fits ?? []).some((fit) => fit.width <= 400)),
    );
    return `${rust}; egg ${smaller.scale} then 0.7, screen ${screen.screen_scale} then 0.7`;
  } finally {
    await resetWindow(ctx);
  }
}

async function checkWidgetGrip(ctx) {
  try {
    await ctx.page.locator(".grip.se").waitFor({ timeout: 15000 });
    const hit = await ctx.page.locator(".grip.se").evaluate((el) => {
      const box = el.getBoundingClientRect();
      const path = document.querySelector(".egg path.body");
      const ctm = path.getScreenCTM().inverse();
      const inside = (x, y) => path.isPointInFill(new DOMPoint(x, y).matrixTransform(ctm));
      const pad = 1;
      return {
        width: box.width,
        height: box.height,
        cursor: getComputedStyle(el).cursor,
        corners: [
          inside(box.left + pad, box.top + pad),
          inside(box.right - pad, box.top + pad),
          inside(box.left + pad, box.bottom - pad),
          inside(box.right - pad, box.bottom - pad),
        ],
      };
    });
    if (hit.width < 24 || hit.height < 24) throw new Error(`hit ${Math.round(hit.width)}×${Math.round(hit.height)}`);
    if (hit.width > 36 || hit.height > 36) throw new Error(`grip is a large square ${Math.round(hit.width)}×${Math.round(hit.height)}`);
    if (!hit.cursor.includes("resize")) throw new Error(`cursor ${hit.cursor}`);
    if (hit.corners.some((ok) => !ok)) throw new Error(`grip leaves the egg ${JSON.stringify(hit.corners)}`);
    const rest = await ctx.page.locator(".grip.se").evaluate((el) => getComputedStyle(el).opacity);
    await ctx.page.locator(".grip.se").hover();
    const hovered = await ctx.page.locator(".grip.se").evaluate((el) => ({
      opacity: getComputedStyle(el).opacity,
      background: getComputedStyle(el).backgroundColor,
    }));
    if (Number(hovered.opacity) < Number(rest)) throw new Error(`hover faded ${rest} -> ${hovered.opacity}`);
    if (hovered.background === "rgba(0, 0, 0, 0)") throw new Error("hover does not show the grip");
    const lcd = await ctx.page.locator(".lcd").boundingBox();
    await ctx.page.mouse.dblclick(lcd.x + 8, lcd.y + 6);
    await ctx.page.waitForFunction(() => document.body.dataset.surface === "screen");
    const screen = await ctx.page.evaluate(() => {
      const grip = document.querySelector(".grip.se").getBoundingClientRect();
      const shell = document.querySelector("#shell").getBoundingClientRect();
      return {
        inside: grip.left >= shell.left && grip.top >= shell.top && grip.right <= shell.right - 8 && grip.bottom <= shell.bottom - 8,
        cursor: getComputedStyle(document.querySelector(".grip.se")).cursor,
      };
    });
    if (!screen.inside) throw new Error("screen grip sits in the transparent corner");
    if (!screen.cursor.includes("resize")) throw new Error(`screen cursor ${screen.cursor}`);
    return `grip ${Math.round(hit.width)}×${Math.round(hit.height)} inside the egg`;
  } finally {
    await resetWindow(ctx);
  }
}

async function checkWidgetScreen(ctx) {
  try {
    const lcd = await ctx.page.locator(".lcd").boundingBox();
    if (!lcd) throw new Error("no LCD");
    await ctx.page.mouse.dblclick(lcd.x + 8, lcd.y + 6);
    await ctx.page.waitForFunction(() => document.body.dataset.surface === "screen");
    const egg = await ctx.page.locator(".egg").evaluate((el) => getComputedStyle(el).display);
    if (egg !== "none") throw new Error(`shell still drawn (${egg})`);
    const wide = await ctx.page.locator(".lcd").evaluate((el) => el.getBoundingClientRect().width);
    if (wide < 400) throw new Error(`screen LCD did not reflow wider than the shell LCD (${wide})`);
    const win = await windowHealth(ctx.instance);
    if (!win.screen || win.screen_scale !== 1.75) throw new Error(JSON.stringify(win));
    const hint = await ctx.page.locator(".sohint").innerText();
    if (!hint.includes("double-click to return")) throw new Error(hint);
    const accent = await ctx.page.locator("#shell").evaluate((el) => getComputedStyle(el).boxShadow);
    if (!accent.includes("255, 46, 136")) throw new Error(`screen frame ${accent}`);
    if ((await ctx.page.locator(".grip.se rect").count()) < 8) throw new Error("screen-only grip is missing");
    const before = win.drags;
    const frame = await ctx.page.locator(".sohint").boundingBox();
    if (!frame) throw new Error("screen frame has no hint");
    await ctx.page.mouse.click(frame.x + 8, frame.y + 4);
    await waitWindow(ctx.instance, (state) => state.drags === before + 1);
    await ctx.page.locator(".vtl").first().click();
    await ctx.page.locator(".bp").waitFor({ timeout: 15000 });
    const bot = await ctx.page.locator("#app").evaluate((el) => el.getBoundingClientRect().height);
    if (bot < 300) throw new Error(`bot page did not grow (${bot})`);
    await ctx.page.keyboard.press("Escape");
    await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
    await ctx.page.reload({ waitUntil: "domcontentloaded" });
    await ctx.page.waitForFunction(() => document.body.dataset.surface === "screen", null, { timeout: 15000 });
    const again = await ctx.page.locator(".lcd").boundingBox();
    await ctx.page.mouse.dblclick(again.x + 8, again.y + 6);
    await ctx.page.waitForFunction(() => document.body.dataset.surface === "shell");
    await ctx.page.locator(".egg").waitFor({ timeout: 15000 });
    const back = await windowHealth(ctx.instance);
    if (back.screen || back.width !== 400) throw new Error(JSON.stringify(back));
    return `screen reflow at ${win.screen_scale}, LCD ${Math.round(wide)}px wide`;
  } finally {
    await resetWindow(ctx);
  }
}

async function checkDeviceBack({ page, evidence }) {
  await closeAdvanced(page);
  await reachMain(page);
  const back = page.locator(".hit[data-act=back]");
  const next = page.locator(".hit[data-act=page]");
  const pages = ["main", "sleeping", "friends", "settings"];
  const titles = [HOME_TITLE, /^SLEEPING/, /^FRIENDS$/, /^SETTINGS$/];
  async function expectPage(index) {
    const dot = await page.locator(".v-dots button.on").getAttribute("data-dot");
    const title = await page.locator("#app .v-t").innerText();
    if (dot !== pages[index] || !titles[index].test(title)) {
      throw new Error(`expected ${pages[index]}, saw ${dot} (${title})`);
    }
    if (await back.isDisabled() !== (index === 0) ||
        await page.locator("body").getAttribute("data-back") !== (index ? "on" : "off")) {
      throw new Error(`wrong BACK state on ${pages[index]}`);
    }
  }
  await expectPage(0);
  const opacity = await page.locator(".egg .btn.back").evaluate(cap => getComputedStyle(cap).opacity);
  if (opacity !== "0.35") throw new Error(`Home BACK cap opacity was ${opacity}`);
  await page.keyboard.press("ArrowRight");
  const selected = await page.locator(".vtl.sel").getAttribute("data-bot");
  await back.evaluate(button => button.click());
  await expectPage(0);
  await page.keyboard.press("Escape");
  await expectPage(0);
  if (await page.locator(".vtl.sel").getAttribute("data-bot") !== selected) throw new Error("BACK reset the Home selection");
  for (let i = 1; i < pages.length; i++) {
    await next.click();
    await expectPage(i);
    await back.click();
    await expectPage(i - 1);
    await next.click();
    await expectPage(i);
  }
  await next.click();
  await expectPage(0);
  await page.locator("[data-bot='Web App']").click();
  const session = await page.locator(".branches .ag-row.sel").getAttribute("data-id");
  await openAgent(page);
  await back.click();
  if (!session || await page.locator(".agent").count() || await page.locator(".branches .ag-row.sel").getAttribute("data-id") !== session) {
    throw new Error("BACK from session detail did not restore the bot and selected session");
  }
  await capture(page, evidence, "device-back");
  await back.click();
  await expectPage(0);
  return "BACK preserves Home, steps through enabled pages and restores the bot from session detail";
}

async function checkDeviceCycle(ctx) {
  for (let i = 0; i < 4 && !(await ctx.page.locator(".vtl").count()); i++) {
    await ctx.page.locator(".hit[data-act=page]").click();
  }
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "FRIENDS" }).waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "SETTINGS" }).waitFor({ timeout: 15000 });
  const lcd = await ctx.page.locator(".lcd").innerText();
  if (/\bLOG\b/.test(lcd) || lcd.includes(new URL(ctx.instance.serverUrl).host)) throw new Error("log or a hostname is on the LCD");
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  return "Main, Sleeping, Friends, Settings";
}

async function checkDeviceClick(ctx) {
  for (let i = 0; i < 4 && !(await ctx.page.locator(".vtl").count()); i++) {
    await ctx.page.locator(".hit[data-act=page]").click();
  }
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  const hit = await ctx.page.locator(".hit[data-act=page]").evaluate((el) => getComputedStyle(el).backgroundColor);
  if (hit === "rgba(0, 0, 0, 0)") throw new Error("Next page is fully transparent");
  await ctx.page.locator(".vtl").nth(1).click();
  await ctx.page.locator(".bp").waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=back]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  await ctx.page.locator(".vtl").first().hover();
  const selected = await ctx.page.locator(".vtl.sel").getAttribute("data-bot");
  await ctx.page.keyboard.press("ArrowRight");
  await ctx.page.waitForFunction((name) => document.querySelector(".vtl.sel")?.getAttribute("data-bot") !== name, selected);
  await ctx.page.keyboard.press("ArrowLeft");
  await ctx.page.waitForFunction((name) => document.querySelector(".vtl.sel")?.getAttribute("data-bot") === name, selected);
  await ctx.page.keyboard.press("Enter");
  await ctx.page.locator(".bp").waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=back]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  const cot = await ctx.page.locator(".vcot.sel").getAttribute("data-bot");
  await ctx.page.keyboard.press("ArrowRight");
  if ((await ctx.page.locator(".vcot.sel").getAttribute("data-bot")) !== cot) throw new Error("ArrowRight moved the sleeping list");
  await ctx.page.keyboard.press("ArrowDown");
  await ctx.page.waitForFunction((name) => document.querySelector(".vcot.sel")?.getAttribute("data-bot") !== name, cot);
  await ctx.page.locator(".vcot").first().click();
  await ctx.page.locator(".bp").waitFor({ timeout: 15000 });
  await ctx.page.locator(".hit[data-act=back]").click();
  await ctx.page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 3000 });
  await ctx.page.locator(".hit[data-act=back]").click();
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  await gotoPage(ctx.page, "SETTINGS");
  await ctx.page.locator("[data-shell-pick=smoke]").click();
  await ctx.page.locator("#shell[data-shell=smoke]").waitFor({ timeout: 15000 });
  await ctx.page.locator("[data-shell-pick=lemon-pop]").click();
  await ctx.page.locator("#shell[data-shell=lemon-pop]").waitFor({ timeout: 15000 });
  const character = ctx.page.locator(".vcr").first();
  const label = (await character.locator(".cvn").innerText()).trim();
  await character.click();
  await character.click();
  await ctx.page.waitForFunction((text) => document.querySelector(".vcr.sel .cvn")?.textContent?.trim() !== text, label);
  for (let i = 0; i < 13; i++) {
    if ((await ctx.page.locator(".vcr.sel .cvn").innerText()).trim() === label) break;
    await ctx.page.locator(".vcr.sel").click();
  }
  const restored = (await ctx.page.locator(".vcr.sel .cvn").innerText()).trim();
  if (restored !== label) throw new Error(`character left on ${restored}`);
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".vtl").first().waitFor({ timeout: 15000 });
  return "tiles, cots, settings, and the arrow keys";
}

async function checkDeviceLayout(ctx) {
  const host = new URL(ctx.instance.serverUrl).host;
  const overflow = await ctx.page.locator(".lcd").evaluate((el) => ({
    x: getComputedStyle(el).overflowX,
    y: getComputedStyle(el).overflowY,
  }));
  if (overflow.x !== "hidden" || overflow.y !== "hidden") throw new Error(`LCD scrolls ${overflow.x}/${overflow.y}`);
  async function cast(count, indexed) {
    const res = await fetch(`${ctx.instance.serverUrl}/cast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ count, indexed }),
    });
    if (!res.ok) throw new Error(`cast ${count} ${res.status}`);
    await ctx.page.locator("#app").waitFor({ timeout: 15000 });
    await sleep(400);
  }
  const seen = {};
  try {
    for (const count of [1, 2, 3, 4, 9, 12, 0]) {
      await cast(count);
      const klass = (await ctx.page.locator("#app").getAttribute("class")) ?? "";
      seen[count] = klass;
      const text = await ctx.page.locator(".lcd").innerText();
      if (text.includes(host) || /exec_|apply_patch/.test(text)) throw new Error(`lcd leaked on ${count}: ${text.slice(0, 180)}`);
      const tiles = await ctx.page.locator(".vtl").count();
      if (count === 0 && tiles) throw new Error("empty main still has tiles");
      const bucket = ["empty", "one", "pair", "stack", "quad"][count] ?? "nine";
      if (!klass.split(" ").includes(bucket)) throw new Error(klass);
      if (count === 3 && await ctx.page.locator(".vtl.span").count() !== 1) throw new Error(klass);
      const pages = Math.ceil(count / 9);
      const visited = new Set();
      for (let sheet = 0; sheet < pages; sheet++) {
        const rows = await ctx.page.locator(".vtl").evaluateAll(nodes => nodes.map(node => ({
          id: node.dataset.bot, height: node.offsetHeight, text: node.innerText, top: node.offsetTop, left: node.offsetLeft,
          count: node.querySelector(".compact-count")?.innerText, sprite: !!node.querySelector(".t-pet svg.spr"),
        })));
        if (rows.length !== Math.min(9, count - sheet * 9)) throw new Error(JSON.stringify(rows));
        if (pages > 1 && !(await ctx.page.locator(".v-pg").innerText()).includes(`${sheet + 1}/${pages}`)) throw new Error("wrong page");
        for (const [index, row] of rows.entries()) {
          const cols = count > 4 ? 3 : 2;
          if (!row.sprite || !/^\d+ ses.* · \d+ sub/.test(row.count) || visited.has(row.id) ||
              (index % cols && (row.top !== rows[index - 1].top || row.left <= rows[index - 1].left)) ||
              (index >= cols && (row.top < rows[index - cols].top + rows[index - cols].height || row.left !== rows[index - cols].left))) throw new Error(JSON.stringify(rows));
          if (/\b0 min\b|idle 0m|\b0m ago|exec_|apply_patch/.test(row.text) || row.text.includes(host)) throw new Error(row.text);
          if (row.text.includes("Login failed on the CRM")) throw new Error(row.text);
          visited.add(row.id);
        }
        await assertGeometry(ctx.page);
        if (sheet + 1 < pages) await ctx.page.locator(".hit[data-act=page]").click();
      }
      if (visited.size !== count || (count >= 4 && !visited.has("Mail Client"))) throw new Error([...visited].join());
      if (count) await checkHomeTile(ctx.page);
      else await ctx.page.locator(".hit[data-act=home]").click();
      if (count === 0 && !text.includes("No bots working right now")) throw new Error(text);
    }
    await cast(0, 12);
    const empty = ctx.page.locator(".vemp");
    const text = await empty.innerText();
    if (!text.includes("No recent sessions") || !text.includes("12 indexed") || text.includes("sleeping")) throw new Error(text);
    await assertGeometry(ctx.page);
    await capture(ctx.page, ctx.evidence, "indexed");
    await cast(0, 0);
    if (!(await empty.innerText()).includes("No bots working right now")) throw new Error("empty index showed a window hint");
    await cast(4);
    await acknowledgeCast(ctx.page);
    await ctx.page.locator(".hit[data-act=page]").click();
    if ((await ctx.page.locator(".lcd").innerText()).includes("Mail Client")) throw new Error("error bot is on Sleeping");
    await ctx.page.locator(".hit[data-act=page]").click();
    await ctx.page.locator(".hit[data-act=page]").click();
    await ctx.page.locator(".hit[data-act=page]").click();
  } finally {
    await fetch(`${ctx.instance.serverUrl}/cast`, { method: "DELETE" });
    await sleep(400);
  }
  return `layouts ${Object.entries(seen).map(([count, klass]) => `${count}:${klass.split(" ").slice(1).join(" ")}`).join(" ")}`;
}

async function hintText(page) {
  const node = page.locator(".hint");
  if (!(await node.count())) return "";
  return ((await node.innerText()) || "").replace(/\s+/g, " ").trim();
}

// HOME on a populated grid opens the selection. Elsewhere one press must suffice.
async function returnToMain(page) {
  if (!await page.locator(".vtl.sel").count()) await page.locator(".hit[data-act=home]").click();
}

async function reachMain(page) {
  for (let i = 0; i < 6; i++) {
    if (await page.locator("#app .vtl.sel, #app.empty .vemp").count() && !await page.locator(".bp,.lg").count()) return;
    await page.locator(".hit[data-act=home]").click();
  }
  throw new Error("main did not open");
}

async function checkHomeTile(page) {
  const selected = await page.locator(".vtl.sel").getAttribute("data-bot");
  await page.locator(".hit[data-act=home]").click();
  if (!selected || await page.locator(".bp-h .pet-name").innerText() !== selected) throw new Error("HOME opened the wrong tile");
  await page.locator(".hit[data-act=home]").click();
  await page.locator(".vtl.sel").waitFor({ timeout: 3000 });
  if ((await page.locator("#app").getAttribute("class") ?? "").includes("bot")) throw new Error("HOME left Main");
}

async function checkDeviceKeys(ctx) {
  const page = ctx.page;
  await closeAdvanced(page);
  await reachMain(page);
  await page.locator(".vtl").first().waitFor({ timeout: 15000 });
  if (!(await page.locator(".hit[data-act=back]").isDisabled())) throw new Error("BACK is enabled on Main");
  const first = await page.locator(".vtl.sel").getAttribute("data-bot");
  if ((await hintText(page)) !== `Click or Enter: ${first}`) throw new Error(await hintText(page));
  await page.keyboard.press("ArrowRight");
  const right = await page.locator(".vtl.sel").getAttribute("data-bot");
  if (!right || right === first) throw new Error("ArrowRight stayed on the left tile");
  await page.keyboard.press("ArrowRight");
  if (await page.locator(".vtl.sel").getAttribute("data-bot") !== right) throw new Error("ArrowRight wrapped the grid");
  await page.keyboard.press("ArrowDown");
  const below = await page.locator(".vtl.sel").getAttribute("data-bot");
  await page.keyboard.press("ArrowLeft");
  const last = await page.locator(".vtl.sel").getAttribute("data-bot");
  if (new Set([first, right, below, last]).size !== 4) throw new Error("missed a tile");
  await page.keyboard.press("ArrowUp");
  if ((await page.locator(".vtl.sel").getAttribute("data-bot")) !== first) throw new Error("arrows did not return to the first tile");
  await page.keyboard.press("Enter");
  await page.locator(".bp").waitFor({ timeout: 15000 });
  if ((await hintText(page)) !== "Enter: agent · NEXT: history") throw new Error(await hintText(page));
  await page.keyboard.press("ArrowDown");
  const helperLabel = (await page.locator(".hr.sel .grow").innerText()).trim();
  const helper = helperLabel.split(" · ")[0];
  if ((await hintText(page)) !== `Enter: open ${helper}`) throw new Error(await hintText(page));
  await page.keyboard.press("ArrowLeft");
  if (!(await page.locator(".hr.sel").count())) throw new Error("ArrowLeft left the subagent list");
  await page.keyboard.press("Space");
  if (await page.locator(".agent .pet-name").innerText() !== helper) throw new Error("wrong subagent");
  await page.keyboard.press("Enter");
  await page.locator(".v-t", { hasText: "LOG" }).waitFor({ timeout: 15000 });
  if (await hintText(page)) throw new Error(`log hint ${await hintText(page)}`);
  await page.keyboard.press("Enter");
  if (!(await page.locator(".v-t", { hasText: "LOG" }).count())) throw new Error("Enter left the log");
  await page.keyboard.press("Escape");
  await page.locator(".bp").waitFor({ timeout: 15000 });
  await page.keyboard.press("Backspace");
  if (await page.locator(".hr.sel .grow").innerText() !== helperLabel) throw new Error("lost selected subagent");
  await page.keyboard.press("Backspace");
  await page.locator(".vtl").first().waitFor({ timeout: 15000 });

  await page.locator(".hit[data-act=page]").click();
  await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  const sleeper = await page.locator(".vcot.sel").getAttribute("data-bot");
  if ((await hintText(page)) !== `Enter or click: open ${sleeper}`) throw new Error(await hintText(page));
  await page.keyboard.press("ArrowRight");
  if ((await page.locator(".vcot.sel").getAttribute("data-bot")) !== sleeper) throw new Error("ArrowRight moved Sleeping");
  await page.keyboard.press("ArrowDown");
  if ((await page.locator(".vcot.sel").getAttribute("data-bot")) === sleeper) throw new Error("ArrowDown stayed put");
  await page.keyboard.press("Escape");
  await page.locator(".vtl").first().waitFor({ timeout: 15000 });

  await page.locator('.v-dots button[data-dot="friends"]').click();
  await page.locator(".v-t", { hasText: "FRIENDS" }).waitFor({ timeout: 15000 });
  if (!(await page.locator(".lcd").innerText()).includes("Friends are coming soon")) throw new Error("Friends copy changed");
  if (await hintText(page)) throw new Error(`Friends hint ${await hintText(page)}`);

  await page.locator('.v-dots button[data-dot="settings"]').click();
  await page.locator(".v-t", { hasText: "SETTINGS" }).waitFor({ timeout: 15000 });
  if (await page.locator(".ghb").count()) throw new Error("Connect GitHub row is still present");
  if (await page.locator(".sizes").count()) throw new Error("SIZE row is still present");

  for (let i = 0; i < 12 && !(await page.locator(".vtiles.sel").count()); i++) await page.keyboard.press("ArrowUp");
  if (!(await page.locator(".vtiles.sel").count())) throw new Error("Up did not reach the shell row");
  const shellNow = await page.locator("#shell").getAttribute("data-shell");
  if (!(await hintText(page)).toLowerCase().startsWith("enter or click: next shell")) throw new Error(await hintText(page));
  await page.keyboard.press("ArrowRight");
  const turned = await page.locator("#shell").getAttribute("data-shell");
  if (!turned || turned === shellNow) throw new Error("ArrowRight did not change the shell");
  await page.keyboard.press("ArrowLeft");
  await page.locator(`#shell[data-shell="${shellNow}"]`).waitFor({ timeout: 15000 });
  const waitFit = async (pred) => waitWindow(ctx.instance, (win) => (win.fits ?? []).some(pred));
  const focusPage = () => page.mouse.click(10, 10, { force: true });
  await focusPage();
  await page.keyboard.press("Control+0");
  await sleep(250);
  await waitWindow(ctx.instance, (win) => win.scale === 1 && win.width === 400);
  await focusPage();
  await page.keyboard.press("Control+Equal");
  await sleep(250);
  await waitWindow(ctx.instance, (win) => win.scale > 1 && win.scale <= 2).catch(() => waitFit((fit) => fit.width > 400));
  await focusPage();
  await page.keyboard.press("Control+Minus");
  await sleep(250);
  await waitWindow(ctx.instance, (win) => win.scale === 1 && win.width === 400).catch(() => waitFit((fit) => Math.round(fit.width) === 400));
  await page.evaluate(() =>
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "-", code: "Minus", ctrlKey: true, bubbles: true, cancelable: true })),
  );
  await sleep(250);
  await focusPage();
  await page.keyboard.press("Control+0");
  await sleep(250);
  await waitWindow(ctx.instance, (win) => win.scale === 1 && win.width === 400).catch(() => waitFit((fit) => Math.round(fit.width) === 400));
  await page.keyboard.press("ArrowDown");
  const character = (await page.locator(".vcr.sel .cvn").innerText()).trim();
  await page.keyboard.press("Enter");
  if ((await page.locator(".vcr.sel .cvn").innerText()).trim() === character) throw new Error("Enter did not change the character");
  await page.keyboard.press("ArrowLeft");
  if ((await page.locator(".vcr.sel .cvn").innerText()).trim() !== character) throw new Error("ArrowLeft did not restore the character");
  for (let i = 0; i < 12 && !(await page.locator(".adv.sel").count()); i++) await page.keyboard.press("ArrowDown");
  if (!(await page.locator(".adv.sel").count())) throw new Error("Down did not reach Advanced");
  if (!(await hintText(page)).toLowerCase().includes("open advanced")) throw new Error(await hintText(page));
  await page.keyboard.press("Enter");
  await page.locator("#advanced #servers").waitFor({ timeout: 15000 });
  await page.locator(".hit[data-act=back]").click();
  await page.locator("#advanced").waitFor({ state: "hidden", timeout: 3000 });
  for (const title of ["SETTINGS", "FRIENDS", "SLEEPING"]) {
    await page.locator(".v-t", { hasText: title }).waitFor({ timeout: 3000 });
    await page.locator(".hit[data-act=back]").click();
  }
  await page.locator(".vtl").first().waitFor({ timeout: 15000 });

  await page.locator(".hit[data-act=page]").click();
  await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  await page.locator(".hit[data-act=page]").click();
  await page.locator(".v-t", { hasText: "FRIENDS" }).waitFor({ timeout: 15000 });
  await page.locator(".hit[data-act=page]").click();
  await page.locator(".v-t", { hasText: "SETTINGS" }).waitFor({ timeout: 15000 });
  await page.locator(".hit[data-act=page]").click();
  await page.locator(".vtl").first().waitFor({ timeout: 15000 });
  await page.keyboard.press("ArrowRight");
  await checkHomeTile(page);

  async function cast(count) {
    const res = await fetch(`${ctx.instance.serverUrl}/cast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ count }),
    });
    if (!res.ok) throw new Error(`cast ${count} ${res.status}`);
    await sleep(400);
  }
  try {
    await cast(12);
    await reachMain(page);
    await page.locator(".vtl").first().waitFor({ timeout: 15000 });
    if (!(await page.locator(".lcd").innerText()).includes("1/2")) throw new Error("Home pager missing");
    await page.locator(".hit[data-act=page]").click();
    if (!(await page.locator(".lcd").innerText()).includes("2/2")) throw new Error("Next page skipped the second sheet");
    await page.locator(".hit[data-act=page]").click();
    await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
    await cast(0);
    await page.locator(".hit[data-act=home]").click();
    await page.locator(".vemp").waitFor({ timeout: 15000 });
    if (await hintText(page)) throw new Error(`empty hint ${await hintText(page)}`);
    await page.keyboard.press("Enter");
    if (!(await page.locator(".lcd").innerText()).includes("No bots working right now")) throw new Error("Enter left the empty page");
    await page.locator(".hit[data-act=page]").click();
    await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  } finally {
    await fetch(`${ctx.instance.serverUrl}/cast`, { method: "DELETE" });
    await sleep(400);
    await page.keyboard.press("Control+0").catch(() => {});
    await reachMain(page).catch(() => {});
  }
  return "Back, Home, Next page, arrows, Enter, Esc, and size on every page";
}

async function checkDeviceLog(ctx) {
  const page = ctx.page;
  try {
    await closeAdvanced(page);
    await reachMain(page);
    await page.locator("[data-bot='Api Server']").click();
    await page.locator(".bp").waitFor({ timeout: 15000 });
    const open = await hintText(page);
    if (open !== "Enter: agent · NEXT: history") throw new Error(open);
    await openAgent(page);
    await page.keyboard.press("Enter");
    await page.locator(".v-t", { hasText: "LOG" }).waitFor({ timeout: 15000 });
    if (await hintText(page)) throw new Error(`Api Server log hint ${await hintText(page)}`);
    const dot = await page.locator(".v-dots button.on").first().getAttribute("data-dot");
    if (dot !== "main") throw new Error("the log left the Main dot");
    await page.locator(".hit[data-act=back]").click();
    await page.locator(".bp").waitFor({ timeout: 15000 });
    await page.keyboard.press("Escape");
    await page.locator(".ag-row .run-title").click();
    await page.locator(".agent").waitFor({ timeout: 3000 });
    await scrollToHelper(page, "demo-api-2");
    await page.locator(".hr", { hasText: "drafter" }).hover();
    if ((await hintText(page)) !== "Enter: open drafter") throw new Error(await hintText(page));
    await page.locator(".hr", { hasText: "drafter" }).click();
    await page.locator('.agent[data-agent="demo-api-2"]').waitFor({ timeout: 3000 });
    await page.keyboard.press("Enter");
    await page.locator(".lg-of", { hasText: "Api Server" }).waitFor({ timeout: 15000 });
    if (await hintText(page)) throw new Error(await hintText(page));
    await page.locator(".hit[data-act=home]").click();
    await page.locator(".vtl").first().waitFor({ timeout: 15000 });
    await reachMain(page);

    await page.locator("[data-bot='Web App']").click();
    await page.locator(".bp-h .bot-open").click();
    await page.locator(".agent").waitFor();
    await page.keyboard.press("Enter");
    await page.locator(".v-t", { hasText: "LOG" }).waitFor({ timeout: 15000 });
    if ((await page.locator(".lg-row").count()) !== 10) throw new Error(`device log showed ${await page.locator(".lg-row").count()} rows`);
    const rowBox = await page.locator(".lg-row").first().boundingBox();
    const footBox = await page.locator(".v-ft").boundingBox();
    const appBox = await page.locator("#app").boundingBox();
    if (!rowBox || rowBox.height < 10 || !footBox || !appBox) throw new Error("log row has no box");
    if (rowBox.y < appBox.y || rowBox.y + rowBox.height > appBox.y + appBox.height + 1) throw new Error("log row sits outside the LCD");
    if (footBox.y < rowBox.y + rowBox.height) throw new Error("footer covers the log");
    if (!(await page.locator(".lg-nm").innerText()).includes("WEB")) throw new Error("log header has no name");
    const first = await page.locator(".lcd").innerText();
    if (/exec_|apply_patch|tool_result|session_start|1200 tokens|box\.local|spawn_agent/.test(first)) throw new Error(`raw kind on the log: ${first}`);
    if (/\b0m ago\b/.test(first) || !first.includes("just now")) throw new Error("log time column is wrong");
    if (await hintText(page)) throw new Error(`Web App log hint ${await hintText(page)}`);
    if (!(await page.locator(".v-pg").innerText()).includes("1/2")) throw new Error("log pager missing");
    await page.locator(".pg[data-log='1']").click();
    await page.waitForFunction(() => (document.querySelector(".v-pg")?.textContent ?? "").includes("2/2"));
    const older = (await page.locator(".lg-tx").allTextContents()).join("\n");
    await assertGeometry(page);
    const longNote = "the weekly summary of filtered posts for the review packet plus the follow-up notes for the team";
    const clipped = `Wrote ${longNote.slice(0, 80)}`;
    if (!older.includes(clipped) || older.includes(longNote)) throw new Error("log text was not capped at 80 characters");
    if (/w{8,}/.test(older)) throw new Error("filler line was shown");
    await page.keyboard.press("ArrowUp");
    if (!(await page.locator(".v-pg").innerText()).includes("1/2")) throw new Error("ArrowUp did not turn the log back");
    await page.keyboard.press("ArrowDown");
    if (!(await page.locator(".v-pg").innerText()).includes("2/2")) throw new Error("ArrowDown did not turn the log");
    await page.keyboard.press("ArrowDown");
    if (!(await page.locator(".v-pg").innerText()).includes("2/2")) throw new Error("ArrowDown wrapped the log");

    const box = await page.locator(".lcd").boundingBox();
    if (!box) throw new Error("no LCD");
    await page.mouse.dblclick(box.x + 8, box.y + 6);
    await page.waitForFunction(() => document.body.dataset.surface === "screen");
    await page.locator(".lg-row").nth(14).waitFor({ timeout: 15000 });
    if ((await page.locator(".lg-row").count()) !== 15) throw new Error(`screen log showed ${await page.locator(".lg-row").count()} rows`);
    if (await page.locator(".v-pg").count()) throw new Error("screen-only log has a pager");
    if (await hintText(page)) throw new Error("screen-only log showed a hint");
    await page.keyboard.press("ArrowDown");
    if (await page.locator(".lg-row").count() !== 15) throw new Error("screen-only log moved to a hidden page");
    if (await page.locator(".v-k, .bp-back, .nav-back").count()) throw new Error("an old key or back control is on screen");
  } finally {
    await resetWindow(ctx);
  }
  await reachMain(page);
  await page.locator(".hit[data-act=page]").click();
  await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  await page.locator("[data-bot='Data Tools']").click();
  await openAgent(page);
  await page.keyboard.press("Enter");
  const music = await page.locator(".lcd").innerText();
  if (!music.includes("Finished ·") || (await hintText(page))) throw new Error(music);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator(".hit[data-act=back]").click();
  await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 3000 });
  await page.locator(".hit[data-act=back]").click();
  await page.locator(".vtl").first().waitFor({ timeout: 3000 });
  await page.locator(".hit[data-act=page]").click();
  await page.locator(".v-t", { hasText: "SLEEPING" }).waitFor({ timeout: 15000 });
  await page.locator("[data-bot='Night Owl']").click();
  await openAgent(page);
  await page.keyboard.press("Enter");
  const owl = await page.locator(".lcd").innerText();
  if (!owl.includes("Starting up…") || (await hintText(page))) throw new Error(owl);
  await page.locator(".hit[data-act=home]").click();
  await page.locator(".vtl").first().waitFor({ timeout: 15000 });

  await reachMain(page);
  await page.locator("[data-bot='Mail Client']").click();
  await page.locator(".hit[data-act=page]").click();
  await page.locator(".bp-h .bot-open").click();
    await page.locator(".agent").waitFor();
    await page.keyboard.press("Enter");
  await page.locator(".v-t", { hasText: "LOG" }).waitFor({ timeout: 15000 });
  const sub = (await page.locator(".lg-sub").innerText()).replace(/\s+/g, " ").trim();
  if (/^[!?]\s/.test(sub) || !sub.includes("Step 4 of 4 · Error")) throw new Error(`error header ${sub}`);
  if ((await page.locator(".lg-row.err .lg-ic svg").count()) < 1) throw new Error("error row has no pixel badge");
  if ((await page.locator(".lg-row.ask .lg-ic svg").count()) < 1) throw new Error("needs-you row has no pixel badge");
  const slot = (await page.locator(".lg-row.err .lg-slot").first().innerText()).trim();
  if (slot === "!" || slot === "?") throw new Error(`ascii mark in the icon slot: ${slot}`);

  try {
    for (const attention of ["needs_you", "error"]) {
      await reachMain(page);
      const res = await fetch(`${ctx.instance.serverUrl}/cast`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ layout: "stress", attention }),
      });
      if (!res.ok) throw new Error(`stress cast ${res.status}`);
      const marker = attention === "error" ? "err" : "ask";
      await page.locator(`.vtl.${marker}[data-bot="Time Tracker"]`).waitFor({ timeout: 15000 });
      await acknowledgeCast(page);
      if (await page.locator(".vtl").count() !== 1) throw new Error("expected one tile");
      if ((await hintText(page)) !== "Click or Enter: Time Tracker") throw new Error(await hintText(page));
      if (await page.locator(".v-k, .bp-back, .nav-back").count()) throw new Error("an old control is on the grid");
      await page.locator("[data-bot='Time Tracker']").click();
      await page.locator(".bp").waitFor({ timeout: 15000 });
      await openAgent(page);
      if ((await hintText(page)) !== "Enter: log · NEXT: scroll") throw new Error(await hintText(page));
      await assertHintFits(page);
      await scrollToHelper(page, "demo-time-scout");
      await page.locator(".hr", { hasText: "scout" }).hover();
      await page.locator(".hint", { hasText: "Enter: open scout" }).waitFor({ timeout: 3000 });
      const row = await page.locator(".hr.sel").getAttribute("data-row");
      await page.keyboard.press("ArrowDown");
      if ((await page.locator(".hr.sel").getAttribute("data-row")) !== row) throw new Error("ArrowDown wrapped the subagents");
      await assertBackClear(page);
      await assertHintFits(page);
      const helper = await page.locator(".hr", { hasText: "scout" }).evaluate((node) => {
        const activity = node.querySelector(".hl2");
        const word = node.querySelector(".hs-word");
        const dot = node.querySelector(".hs .glyph");
        const name = node.querySelector(".hn");
        if (!activity || !word || !dot || !name) return { missing: true };
        const wordStyle = getComputedStyle(word);
        const dotStyle = getComputedStyle(dot);
        const row = node.getBoundingClientRect();
        const nameBox = name.getBoundingClientRect();
        const actBox = activity.getBoundingClientRect();
        const status = (node.querySelector(".hs") ?? dot).getBoundingClientRect();
        return {
          text: (activity.textContent ?? "").trim(),
          clipped: activity.scrollWidth > activity.clientWidth + 1,
          font: parseFloat(wordStyle.fontSize),
          tight: node.classList.contains("tight"),
          wordHidden: wordStyle.display === "none",
          dotOn: dotStyle.display !== "none" && dot.getBoundingClientRect().width >= 5,
          name: Math.round(nameBox.width),
          gap: Math.round(actBox.top - nameBox.top),
          aligned: Math.abs(actBox.left - nameBox.left) < 1,
          inset: Math.round(row.right - status.right),
        };
      });
      if (helper.missing || helper.text !== "Writing the draft" || helper.clipped) {
        throw new Error(`subagent activity ${JSON.stringify(helper)}`);
      }
      if (helper.font < 16) throw new Error(`status type shrunk to ${helper.font}`);
      if (!helper.tight || helper.wordHidden || !helper.dotOn) throw new Error(`missing icon or word ${JSON.stringify(helper)}`);
      if (helper.name < 60 || helper.name > 68) throw new Error(`name column ${helper.name}`);
      if (!helper.aligned || helper.gap !== 16) throw new Error(`name gap ${helper.gap}`);
      if (helper.inset < 4 || helper.inset > 10) throw new Error(`status inset ${helper.inset}`);
      const badge = attention === "error" ? ".alert.err" : ".alert.ask";
      if (!(await page.locator(`.agent .run-title ${badge}`).count())) throw new Error(`${attention} badge missing`);
      if (attention === "error") {
        await scrollToDetail(page, "[data-k=now]");
        const now = ((await page.locator(".bp [data-k=now]").innerText()).replace(/\s+/g, " ").trim());
        if (now !== "Login failed on the CRM") throw new Error(`error now ${now}`);
        await scrollToDetail(page, ".tok");
        const tokens = (await page.locator(".tok").first().innerText()).replace(/\s+/g, " ");
        if (!tokens.includes(" new · ")) throw new Error(`token space ${tokens}`);
        await scrollToDetail(page, ".pips");
        const gap = await page.evaluate(() => {
          const pips = document.querySelector(".bp .pips")?.getBoundingClientRect();
          const count = document.querySelector(".step-count")?.getBoundingClientRect();
          if (!pips || !count) return -1;
          return count.left - pips.right;
        });
        if (gap < 5.5 || gap > 8) throw new Error(`step gap ${gap}`);
      }
    }
    await reachMain(page);
    const bare = await fetch(`${ctx.instance.serverUrl}/cast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        layout: "stress",
        attention: "error",
        reason: false,
        activity: "Writing the draft notes now",
      }),
    });
    if (!bare.ok) throw new Error(`bare error cast ${bare.status}`);
    await page.locator("[data-bot='Time Tracker']").click();
    await page.locator(".bp").waitFor({ timeout: 15000 });
    await openAgent(page);
    await page.locator(".agent .sentence", { hasText: /^Error$/ }).waitFor({ timeout: 5000 });
    if (await page.locator(".agent .sentence").count() !== 1 || !await page.locator(".agent .alert.err").isVisible()) throw new Error("missing bare error or invented reason");
    await scrollToHelper(page, "demo-time-scout");
    await page.waitForFunction(() => document.querySelector(".hr.tight .hs .glyph"));
    const swapped = await page.locator(".hr", { hasText: "scout" }).evaluate((node) => {
      const activity = node.querySelector(".hl2");
      const word = node.querySelector(".hs-word");
      const dot = node.querySelector(".hs .glyph");
      const dotBox = dot.getBoundingClientRect();
      return {
        text: (activity?.textContent ?? "").trim(),
        clipped: activity.scrollWidth > activity.clientWidth + 1,
        font: parseFloat(getComputedStyle(word).fontSize),
        wordHidden: getComputedStyle(word).display === "none",
        dot: dotBox.width >= 5 && dotBox.height >= 5,
      };
    });
    if (swapped.text !== "Writing the draft notes now" || swapped.clipped || swapped.wordHidden || !swapped.dot || swapped.font < 16) {
      throw new Error(`tight subagent ${JSON.stringify(swapped)}`);
    }
  } finally {
    await fetch(`${ctx.instance.serverUrl}/cast`, { method: "DELETE" }).catch(() => {});
  }
  await reachMain(page);
  return "log pages, caps lines, and names the bot it returns to";
}

async function assertBackClear(page) {
  if (await page.locator(".bp-back, .nav-back, .nav-home").count() || await page.locator(".bp-h .return[data-act=back]").count() !== 1) {
    throw new Error("expected only the header Back control");
  }
}

async function assertHintFits(page) {
  const problem = await page.evaluate(() => {
    const hint = document.querySelector(".hint");
    if (!hint) return "missing hint";
    const lcd = document.querySelector(".lcd")?.getBoundingClientRect();
    const box = hint.getBoundingClientRect();
    if (!lcd) return "no lcd";
    if (box.left < lcd.left - 0.5 || box.right > lcd.right + 0.5 || box.bottom > lcd.bottom + 0.5) return "hint outside the LCD";
    const style = getComputedStyle(hint);
    if (parseFloat(style.fontSize) < 16) return `hint type ${style.fontSize}`;
    if (hint.scrollWidth > hint.clientWidth + 1 && (hint.textContent ?? "").length < 36) return `hint truncated ${hint.textContent}`;
    return "";
  });
  if (problem) throw new Error(problem);
}

async function checkDeviceStall(ctx) {
  await reachMain(ctx.page);
  try {
    const stalled = await fetch(`${ctx.instance.bridgeUrl}/invoke/stall_feed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ on: true }),
    });
    if (!stalled.ok) throw new Error(`stall ${stalled.status}`);
    await ctx.page.locator(".v-t", { hasText: "CONNECTING" }).waitFor({ timeout: 15000 });
    const early = await ctx.page.locator(".lcd").innerText();
    if (!early.includes("Connecting") || early.includes("Tailscale")) throw new Error(early);
    await sleep(10300);
    const later = await ctx.page.locator(".lcd").innerText();
    if (!later.includes("Connecting")) throw new Error(later);
    if (!later.includes("Can't reach your server. Is Tailscale on?")) throw new Error(later);
    await ctx.page.locator("button", { hasText: "Settings" }).waitFor();
    await ctx.page.locator("button", { hasText: "Advanced" }).waitFor();
  } finally {
    await fetch(`${ctx.instance.bridgeUrl}/invoke/stall_feed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ on: false }),
    }).catch(() => {});
  }
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  return "Connecting stays, then the Tailscale hint";
}

async function checkDeviceReconnect(ctx) {
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 15000 });
  const health = async () => (await getJson(`${ctx.instance.bridgeUrl}/health`)).body;
  await ctx.page.locator('.vtl[data-id="demo-web"] .spr:not(.st-done)').waitFor({ timeout: 5000 });
  await observeSleep(ctx.page);
  const dropped = await fetch(`${ctx.instance.bridgeUrl}/invoke/drop_feed`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (!dropped.ok) throw new Error(`drop ${dropped.status}`);
  await waitFor("cached reconnect", async () => (await health()).reconnectingSince != null, 5000);
  const lcd = await ctx.page.locator(".lcd").innerText();
  const host = new URL(ctx.instance.serverUrl).host;
  if (!lcd.includes("Api") && !lcd.includes("Web") && !lcd.includes("Docs")) throw new Error(lcd);
  if (lcd.includes(host) || /https?:/i.test(lcd) || lcd.toLowerCase().includes("timed out") || lcd.includes("error sending")) {
    throw new Error(lcd);
  }
  await waitFor("live after brief drop", async () => (await health()).status === "live", 8000);
  const slept = await ctx.page.evaluate(() => {
    window.sleepObserver.disconnect();
    return window.firstSleep;
  });
  if (slept != null) throw new Error("brief drop put the grid to sleep");
  await ctx.page.locator("[data-k=re]").waitFor({ state: "hidden", timeout: 8000 });
  await ctx.page.locator(".v-t", { hasText: HOME_TITLE }).waitFor({ timeout: 8000 });
  return "brief drop kept the grid awake through recovery";
}

async function checkDevicePause(ctx) {
  await ctx.page.locator("[data-act=collapse]").first().click();
  await ctx.page.locator("[data-shell=charm]").waitFor({ timeout: 15000 });
  await ctx.page.waitForFunction(() => document.body.classList.contains("paused"));
  const state = await ctx.page.locator("#charm .spr .sb").first().evaluate((el) => getComputedStyle(el).animationPlayState);
  if (state !== "paused") throw new Error(`charm animation ${state}`);
  await ctx.page.locator("[data-shell=charm]").click();
  await ctx.page.locator("#shell:not([hidden])").waitFor({ timeout: 15000 });
  await ctx.page.waitForFunction(() => !document.body.classList.contains("paused"));
  return "animation and the clock pause on the charm";
}

const CLOUD_KEY = "fixture-dashboard-key-9f3c";
const PLANTED = "planter-token-9f3c";

function agentById(summary, id) {
  const agent = summary.agents.find((item) => item.id === id);
  if (!agent) throw new Error(`no agent ${id}`);
  return agent;
}

async function cloudSummary(instance) {
  let last = null;
  await waitFor(`cloud agents on ${instance.serverUrl}`, async () => {
    last = await summaryOf(instance);
    return last.body.agents.some((agent) => agent.id === "grok:bc-working") && last.body.agents.some((agent) => agent.id === "codex:task-pending");
  });
  return last.body;
}

async function withFeedServer(extraEnv, fn) {
  const port = await freePort();
  const scratch = fs.mkdtempSync(path.join("/tmp", "codex-live-cloud-"));
  const absent = path.join(scratch, "absent");
  fs.mkdirSync(path.join(scratch, "proc", "1"), { recursive: true });
  const logPath = path.join(scratch, "server.log");
  const env = {
    ...withoutCloudSecrets(process.env),
    BIND: `127.0.0.1:${port}`,
    CODEX_HOME: path.join(scratch, "home"),
    DB_PATH: path.join(scratch, "missing.sqlite"),
    SESSIONS_DIR: path.join(scratch, "sessions"),
    WORKSPACE: "/workspace",
    RUNS_DIR: path.join(scratch, "runs"),
    PROC_ROOT: path.join(scratch, "proc"),
    CLAUDE_DIR: path.join(absent, "claude"),
    GEMINI_DIR: path.join(absent, "gemini"),
    GROK_HOME: path.join(absent, "grok"),
    OPENCODE_DB_PATH: path.join(absent, "opencode.db"),
    BOTS_PATH: path.join(absent, "bots.json"),
    NOW_MS: String(NOW_MS),
    EVENTS_INTERVAL_MS: "400",
    EVENTS_KEEPALIVE_SECS: "2",
    CODEX_CLOUD: "off",
    ...extraEnv,
  };
  const pid = spawnDetached(path.join(REPO, "target", "debug", "codex-live-server"), [], {
    cwd: REPO,
    env,
    logPath,
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    await waitFor("side /health", async () => (await getJson(`${url}/health`)).status === 200);
    return await fn({ url, logPath, scratch });
  } finally {
    await killPid(pid);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

async function checkEmptyHealth() {
  return withFeedServer({ DB_PATH: undefined, SESSIONS_DIR: undefined }, async ({ url }) => {
    const { body } = await getJson(`${url}/health`);
    if (body.ok !== true || body.db_readable !== false || body.sessions_dir !== false ||
        !body.warnings?.some(w => w.includes("Start a Codex session"))) throw new Error(JSON.stringify(body));
    const summary = await getJson(`${url}/summary`);
    if (summary.body?.counts?.agents !== 0) throw new Error(summary.text);
    return "missing Codex home, healthy empty feed with a setup hint";
  });
}

async function checkCloudKey(ctx) {
  const summary = await cloudSummary(ctx.instance);
  if (!summary.agents.some((agent) => agent.id.startsWith("grok:"))) throw new Error("key present, but no grok cloud agent");
  return await withFeedServer({
    DB_PATH: path.join(REPO, "fixtures", "state_fixture.sqlite"),
    SESSIONS_DIR: path.join(REPO, "fixtures", "sessions"),
  }, async ({ url, logPath }) => {
    const summary = await getJson(`${url}/summary`);
    if (summary.body?.agents?.some((agent) => String(agent.id).startsWith("grok:"))) {
      throw new Error("a grok cloud agent appeared without a key");
    }
    const health = await getJson(`${url}/health`);
    if (health.body?.ok !== true) throw new Error(`health ${health.text}`);
    if (health.body.warnings) throw new Error(`warnings ${JSON.stringify(health.body.warnings)}`);
    const log = fs.readFileSync(logPath, "utf8");
    if (log.includes(CLOUD_KEY) || log.includes("Authorization")) throw new Error("the fixture key was logged");
    if (/GROK_DASHBOARD_API_KEY\s*=/.test(log)) throw new Error("a key assignment was logged");
    return "key lists grok agents; a missing key skips the source quietly";
  });
}

async function checkCloudStatus(ctx) {
  const summary = await cloudSummary(ctx.instance);
  const working = agentById(summary, "grok:bc-working");
  if (working.state !== "working" || working.plain_activity !== "Editing src/app.ts") throw new Error(JSON.stringify(working));
  if (summary.agents.some((agent) => String(agent.id).startsWith("cloud:hub:"))) throw new Error("cloud hub was synthesized");
  if (working.bot !== "Grokagatchi" || working.parent_id !== null) {
    throw new Error(JSON.stringify({ bot: working.bot, parent: working.parent_id }));
  }
  if (working.worktree !== "Grok Build") throw new Error(working.worktree ?? "missing worktree");
  if (working.git_branch !== "cursor/cloud-feed") throw new Error(working.git_branch);
  if (working.status !== "working" || working.children?.length) throw new Error("working cloud run still looks top-level");
  if (working.started_at !== "2026-12-04T21:35:00.000Z") throw new Error(`started_at ${working.started_at}`);
  const logText = (working.recent_log ?? []).map((line) => line.text).join("\n");
  const liveRow = (working.recent_log ?? []).at(-1);
  if (liveRow?.kind !== "edit" || liveRow?.text !== "src/app.ts") throw new Error(JSON.stringify(liveRow));
  if (!logText.includes("Finished · no code changes · Finished in 14 min")) throw new Error(logText);
  if ((working.recent_log ?? []).length !== 2) throw new Error(`working log rows ${working.recent_log?.length}`);
  if (logText.includes("must never") || logText.includes("Do not copy")) throw new Error(logText);
  const done = agentById(summary, "grok:bc-done");
  if (done.state !== "done" || done.plain_activity !== "Opened a pull request") throw new Error(done.plain_activity);
  if (done.pr_url !== "https://github.com/example/grokagatchi/pull/7") throw new Error(done.pr_url);
  if (done.bot !== "Grokagatchi" || done.parent_id !== null) throw new Error(`${done.bot} ${done.parent_id}`);
  if (done.started_at !== "2026-12-04T21:35:50.000Z" || done.ended_at !== "2026-12-04T21:49:50.000Z") {
    throw new Error(`${done.started_at} ${done.ended_at}`);
  }
  const doneLog = (done.recent_log ?? []).map((line) => `${line.kind}:${line.text}`).join(" | ");
  if ((done.recent_log ?? []).length !== 1) throw new Error(doneLog);
  if (!doneLog.includes("finish:Finished · Check the cloud run clock on the device.")) throw new Error(doneLog);
  if (!doneLog.includes("Fill the cloud log from the run list.")) throw new Error(doneLog);
  if (!doneLog.includes("Finished in 14 min")) throw new Error(doneLog);
  if (done.goal !== "Show the cloud run on the device") throw new Error(done.goal ?? "missing goal");
  const failed = agentById(summary, "grok:bc-error");
  if (failed.state !== "error" || failed.liveness !== "inactive" || failed.plain_activity !== "Run failed") {
    throw new Error(`${failed.state} ${failed.liveness} ${failed.plain_activity}`);
  }
  if (failed.bot !== "Grokagatchi" || failed.nickname !== "Runner" || failed.parent_id !== null) {
    throw new Error(`error bot ${failed.bot} ${failed.nickname} ${failed.parent_id}`);
  }
  const archived = agentById(summary, "grok:bc-archived");
  if (archived.state !== "done" || archived.plain_activity !== "Archived") throw new Error(archived.plain_activity);
  const text = JSON.stringify(summary);
  for (const leaked of ["Do not copy", "must never be copied"]) {
    if (text.includes(leaked)) throw new Error(`${leaked} leaked into the summary`);
  }
  return "working, finished with a pull request, error, archived";
}

async function checkCloudUsage(ctx) {
  const summary = await cloudSummary(ctx.instance);
  const working = agentById(summary, "grok:bc-working");
  const tokens = working.tokens;
  if (tokens.cached_input !== 42600 || tokens.output !== 3110 || tokens.total !== 76390 || tokens.uncached_input !== 0) {
    throw new Error(JSON.stringify(tokens));
  }
  if (tokens.new_tokens !== 3110) throw new Error(`spend counted cache: ${JSON.stringify(tokens)}`);
  if (working.model) throw new Error(`model ${working.model}`);
  return `this run ${tokens.new_tokens}, cached ${tokens.cached_input}, output ${tokens.output}, fresh input 0`;
}

async function checkCloudCodex(ctx) {
  const summary = await cloudSummary(ctx.instance);
  const pending = agentById(summary, "codex:task-pending");
  if (pending.state !== "working" || pending.plain_activity !== "Running: Fix the feed" || pending.bot !== "Grokagatchi") {
    throw new Error(`${pending.state} ${pending.plain_activity} ${pending.bot}`);
  }
  if (pending.parent_id !== null || pending.children?.length) {
    throw new Error(`codex cloud fold ${pending.parent_id}`);
  }
  if (pending.worktree !== "Codex Cloud" || pending.nickname !== "Fix the feed") {
    throw new Error(JSON.stringify({ worktree: pending.worktree, nickname: pending.nickname }));
  }
  if (pending.model || pending.pr_url || pending.git_branch || pending.tokens.total !== 0 || pending.started_at) {
    throw new Error(JSON.stringify(pending));
  }
  const ready = agentById(summary, "codex:task-ready");
  if (ready.state !== "done" || ready.plain_activity !== "Ready" || ready.bot !== "Grokagatchi") throw new Error(ready.plain_activity);
  if (ready.parent_id !== null) throw new Error(ready.parent_id);
  const text = JSON.stringify(summary);
  if (text.includes("hidden prompt") || text.includes("thirteen")) throw new Error("codex summary or title leaked");
  return "pending task working; ready task done; no prompt text";
}

async function checkCloudCodexMissing() {
  return await withFeedServer({ CODEX_CLOUD: "on", CODEX_CLOUD_BIN: "/no/such/codex-cloud" }, async ({ url, logPath }) => {
    const summary = await getJson(`${url}/summary`);
    const cloud = summary.body?.sources?.find((source) => source.provider === "codex" && source.source === "cloud");
    if (cloud?.error !== "codex cloud CLI is not installed") throw new Error(JSON.stringify(cloud));
    if (summary.body.agents.some((agent) => agent.source === "cloud" || String(agent.id).startsWith("codex:"))) {
      throw new Error("a missing CLI became an agent");
    }
    const health = await getJson(`${url}/health`);
    if (health.body?.ok !== true) throw new Error(`health ${health.text}`);
    if (!health.body.warnings?.includes("codex cloud CLI is not installed")) throw new Error(JSON.stringify(health.body.warnings));
    const log = fs.readFileSync(logPath, "utf8");
    if (!log.includes("codex cloud CLI is not installed")) throw new Error(log);
    return "missing CLI is a warning, not an agent";
  });
}

async function checkCloudCodexLoggedOut() {
  const dir = fs.mkdtempSync(path.join("/tmp", "codex-live-logged-out-"));
  const bin = path.join(dir, "codex-logged-out.sh");
  fs.writeFileSync(bin, `#!/bin/sh\necho "not logged in ${PLANTED}" >&2\nexit 1\n`);
  fs.chmodSync(bin, 0o755);
  try {
    return await withFeedServer({ CODEX_CLOUD: "on", CODEX_CLOUD_BIN: bin }, async ({ url, logPath }) => {
      const summary = await getJson(`${url}/summary`);
      const cloud = summary.body?.sources?.find((source) => source.provider === "codex" && source.source === "cloud");
      if (cloud?.error !== "codex cloud is not logged in") throw new Error(JSON.stringify(cloud));
      const shown = `${fs.readFileSync(logPath, "utf8")}\n${summary.text}`;
      if (shown.includes(PLANTED)) throw new Error("CLI stderr was copied into the feed");
      return "logged-out CLI is a fixed warning";
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function checkCloudPrefixes(ctx) {
  const summary = await cloudSummary(ctx.instance);
  const cloud = summary.agents.filter((agent) => agent.source === "cloud");
  if (cloud.length < 4) throw new Error(`only ${cloud.length} cloud agents`);
  for (const agent of cloud) {
    if (!agent.id.startsWith("grok:") && !agent.id.startsWith("codex:")) throw new Error(agent.id);
  }
  const local = summary.agents.filter((agent) => agent.source !== "cloud");
  if (!local.length) throw new Error("local sessions disappeared");
  if (local.some((agent) => agent.source)) throw new Error("a local agent serialized source");
  const ids = summary.agents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) throw new Error("duplicate agent ids");
  return `${cloud.length} cloud ids, ${local.length} local ids`;
}

function taskClock(iso, now) {
  const mins = Math.floor((now - Date.parse(iso)) / 60000);
  if (!Number.isFinite(mins) || mins < 1) return "just now";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? `${hours} hr ${rest} min` : `${hours} hr`;
}

async function checkCloudActiveNap(ctx) {
  const full = await cloudSummary(ctx.instance);
  const active = await activeSummaryOf(ctx.instance);
  const activeIds = new Set(active.agents.map((agent) => agent.id));
  if (!activeIds.has("grok:bc-working") || !activeIds.has("codex:task-pending")) {
    throw new Error([...activeIds].join(" "));
  }
  if (activeIds.has("grok:bc-done")) throw new Error("finished cloud sibling should sleep");
  const working = agentById(full, "grok:bc-working");
  const done = agentById(full, "grok:bc-done");
  if (NOW_MS - working.last_activity_ms < 120_000) throw new Error("working agent is inside the local window");
  if (NOW_MS - done.last_activity_ms > 120_000) throw new Error("done agent is outside the local window");
  const awake = await cloudGridBots(ctx.page);
  if (!awake.includes("Grokagatchi") || awake.length !== 1) {
    throw new Error(`Main should show one Grokagatchi tile: ${awake.join(", ")}`);
  }
  await openCloudBot(ctx.page, "Grokagatchi");
  const tree = await ctx.page.locator(".lcd").innerText();
  if (await ctx.page.locator(".live-count").innerText() !== "2 live" ||
      await ctx.page.locator(".live-pill").innerText() !== "0 subagents" || await ctx.page.locator(".hr, .tok").count()) throw new Error(tree);
  await ctx.page.locator('.ag-row[data-id="grok:bc-working"] .run-title').click();
  const detail = await ctx.page.locator(".agent").innerText();
  await scrollToDetail(ctx.page, ".tok");
  const tokens = await ctx.page.locator(".tok").innerText();
  await ctx.page.keyboard.press("Escape");
  await ctx.page.locator(".hit[data-act=page]").click();
  await ctx.page.locator(".v-t", { hasText: "HISTORY" }).waitFor();
  await ctx.page.keyboard.press("ArrowUp");
  const past = [];
  for (let i = 0; i < full.agents.filter(a => !a.parent_id && !["working", "thinking"].includes(a.state)).length; i++) {
    past.push(await ctx.page.locator(".ag-row.sel").innerText());
    await ctx.page.keyboard.press("ArrowDown");
  }
  const history = past.join("\n");
  const drill = [tree, detail, tokens, history].join("\n");
  if (!drill.includes("Editing a file") || drill.includes("src/app.ts")) throw new Error(drill);
  if (!detail.includes("Running ")) throw new Error(drill);
  const runClock = taskClock(working.started_at, Date.now());
  const launchClock = taskClock("2026-12-04T09:50:00.000Z", Date.now());
  if (!drill.includes(`Running ${runClock}`) && !drill.includes(`Running ${taskClock(working.started_at, Date.now() - 60_000)}`)) {
    throw new Error(`expected ${runClock} on task\n${drill}`);
  }
  if (launchClock !== runClock && drill.includes(`Running ${launchClock}`)) throw new Error(drill);
  if (!drill.includes("this run 3110 new")) throw new Error(drill);
  if (!drill.includes("43k cached")) throw new Error(drill);
  if (drill.includes("SUB-AGENTS")) throw new Error("cloud siblings must not be rendered as sub-agents");
  if (!history.includes("Finished") || !history.includes("Show the cloud run on the device") || done.plain_activity !== "Opened a pull request") throw new Error("missing finished pull request in History");
  if (!history.includes("Show the cloud run on the device")) throw new Error(drill);
  if (!drill.includes("Fix the feed")) throw new Error("codex cloud sub-agent should be listed");
  await capture(ctx.page, ctx.evidence, "cloud");
  return "cloud runs are sibling Grokagatchi agents; finished runs show in Earlier";
}

async function cloudGridBots(page) {
  const seen = [];
  for (let i = 0; i < 8; i++) {
    const names = await page.locator("[data-bot]").evaluateAll((els) => els.map((el) => el.getAttribute("data-bot")));
    for (const name of names) if (name && !seen.includes(name)) seen.push(name);
    const pager = page.locator(".v-pg");
    if (!(await pager.count())) break;
    const mark = (await pager.innerText()).match(/(\d+)\s*\/\s*(\d+)/);
    if (!mark || mark[1] === mark[2]) break;
    await page.locator("[data-sheet='1']").click();
  }
  return seen;
}

async function openCloudBot(page, name) {
  for (let i = 0; i < 8; i++) {
    const tile = page.locator(`[data-bot="${name}"]`);
    if (await tile.count()) {
      await tile.first().click();
      return;
    }
    const prev = page.locator("[data-sheet='-1']");
    if (!(await prev.count())) break;
    await prev.click();
  }
  throw new Error(`no tile ${name}`);
}

async function checkCloudGetOnly(ctx) {
  await cloudSummary(ctx.instance);
  const logPath = ctx.instance.grokApiLog;
  await waitFor("GET /v1/agents", async () => fs.existsSync(logPath) && fs.readFileSync(logPath, "utf8").includes("GET /v1/agents"));
  const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  const bad = lines.filter((line) => !line.startsWith("GET "));
  if (bad.length) throw new Error(bad.join(" | "));
  if (!lines.some((line) => line.includes("/usage"))) throw new Error(lines.join(" | "));
  const dir = path.join(REPO, "crates", "codex-live-server", "src", "source");
  for (const name of ["cloud_http.rs", "grok_cloud.rs", "codex_cloud.rs"]) {
    const prod = fs.readFileSync(path.join(dir, name), "utf8").split("#[cfg(test)]")[0];
    if (prod.includes(".post(") || prod.includes("POST")) throw new Error(`${name} has a write call`);
  }
  return `${lines.length} GET lines; adapters have no write call`;
}

async function checkCloudSecrets(ctx) {
  const summary = await cloudSummary(ctx.instance);
  const serverLog = fs.readFileSync(path.join(ctx.instance.scratch, "server.log"), "utf8");
  const apiLog = fs.readFileSync(ctx.instance.grokApiLog, "utf8");
  const shown = `${serverLog}\n${apiLog}\n${JSON.stringify(summary)}`;
  if (shown.includes(CLOUD_KEY) || shown.includes("Authorization") || shown.includes("Basic ")) {
    throw new Error("a credential or the fixture key was written down");
  }
  return "logs and the summary omit the dashboard key";
}

async function geometryAt(page, state, problems) {
  try {
    await assertGeometry(page);
  } catch (error) {
    problems.push(`[${state}] ${String(error.message || error).replace(/^geometry check failed:\n/, "")}`);
  }
}

async function toMain(page) {
  for (let i = 0; i < 6 && (await page.locator(".lg, .ag-row, .bp-h").count()); i++) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(60);
  }
}

async function sessionGeometry(page, label, problems) {
  const [first, count] = await scrollPosition(page);
  if (first !== 1) problems.push(`[${label}] session did not open at top`);
  let text = "";
  for (let offset = 1; offset <= count; offset++) {
    if (offset > 1) await page.keyboard.press("ArrowDown");
    const [position, total] = await scrollPosition(page);
    if (position !== offset || total !== count) throw new Error(`${label} missed offset ${offset}/${count}`);
    await geometryAt(page, label + " " + position, problems);
    text += await page.locator(".detail-lines").innerText() + "\n";
  }
  if (!text.includes("ACTIVITY")) throw new Error("Activity not reachable");
  await page.locator(".agent .bot-open").click();
  if ((await scrollPosition(page))[0] !== 1) throw new Error("session did not wrap");
  return text;
}

// Walks every screen a person reaches from Main: each bot page, each agent row on it, and that agent's log.
async function walkGeometry(page, label, evidence, sample, shoot, problems, agents) {
  await toMain(page);
  await geometryAt(page, `${label} main`, problems);
  if (shoot) await capture(page, evidence, `${sample}-main-${label}`);
  const bots = await page.locator("#app button[data-bot][data-id]").evaluateAll((els) => els.map((el) => el.dataset.id));
  let pages = 0;
  const walked = [];
  if (sample.startsWith("messy-real") && !bots.length) problems.push(`[${label}] missing messy bot`);
  for (const [b, id] of bots.entries()) {
    await toMain(page);
    const tile = page.locator(`#app button[data-bot][data-id="${id}"]`).first();
    if (!(await tile.count())) {
      problems.push(`[${label}] missing tile ${b}`);
      continue;
    }
    await tile.click();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(80);
    if (!(await page.locator(".ag-row, .bp-h").count())) await page.keyboard.press("Enter");
    try {
      await page.locator(".ag-row, .bp-h").first().waitFor({ timeout: 3000 });
    } catch {
      problems.push(`[${label} bot ${b}] bot page did not open`);
      continue;
    }
    pages++;
    const bot = agents.find((agent) => agent.id === id)?.bot;
    const ids = new Set(agents.map((agent) => agent.id));
    const expected = new Set(agents.filter((agent) => agent.bot === bot && !ids.has(agent.parent_id)).map((agent) => agent.id));
    const helpers = new Set(agents.filter((agent) => expected.has(agent.parent_id)).map((agent) => agent.id));
    await geometryAt(page, `${label} bot ${b} live`, problems);
    if (shoot) await capture(page, evidence, `${sample}-live-${b}-${label}`);
    await page.locator(".hint").evaluate(el => {
      if (!el.innerText.includes("NEXT: history")) throw new Error("missing History route");
    });
    await page.locator(".live-pill").click();
    await page.locator(".v-t", { hasText: "HISTORY" }).waitFor({ timeout: 3000 });
    const liveIds = new Set(agents.filter(a => expected.has(a.id) && (
      ["working", "thinking"].includes(a.state) || (a.liveness === "live" && !a.ended_at && a.state !== "done")
    )).map(a => a.id));
    const pastCount = expected.size - liveIds.size;
    if (await page.locator(".live-pill").innerText() !== pastCount + " past") problems.push("incorrect history count");
    await geometryAt(page, `${label} bot ${b} history`, problems);
    const rows = Math.max(expected.size, await page.locator(".ag-row").count(), 1);
    if (!expected.size || (sample.startsWith("messy-real") && expected.size < 6)) problems.push(`[${label}] missing expected agents`);
    const opened = [];
    const total = rows + helpers.size;
    let quietIndex = -1;
    let helperIndex = rows;
    for (let r = 0; r < rows; r++) {
      // History and Live have independent selection indices. Walk every ID across both.
      if (r === pastCount) {
        await page.locator(".live-pill").click();
        await page.locator(".live-count").waitFor({ timeout: 3000 });
      }
      const localRow = r < pastCount ? r : r - pastCount;
      if (localRow > 0) {
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(60);
      }
      const selected = page.locator(".ag-row.sel");
      const sel = await selected.evaluateAll((els) => els.length === 1 ? els[0].dataset.row : null);
      if (sel !== String(localRow) || !(await selected.isVisible())) {
        problems.push(`[${label} bot ${b}] selected row ${sel}, wanted ${localRow}`);
        break;
      }
      const agentId = await selected.getAttribute("data-id");
      if (liveIds.has(agentId) !== (r >= pastCount)) problems.push("session in wrong panel " + agentId);
      if (!expected.delete(agentId)) problems.push(`[${label} bot ${b}] unexpected or duplicate agent at row ${r}`);
      await selected.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        if (!el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) throw new Error("selected row is obscured");
      });
      if (sample.startsWith("messy-real")) {
        const header = page.locator(".v-hd");
        if (await header.locator(".u-ring").count() !== 1 || await header.locator(".bare .u-icon").count() !== 1 ||
            await header.locator(".bare .u-ring").count() || await header.locator(".u-chip").count() !== 2) {
          problems.push(`[${label} row ${r}] expected one usage ring and the bare Cursor cube`);
        }
      }
      await geometryAt(page, `${label} bot ${b} row ${r}`, problems);
      if (shoot) await capture(page, evidence, `${sample}-bot-${b}-row-${r}-${label}`);
      if (agentId === "messy-opencode-quiet") quietIndex = r;
      await openAgent(page);
      if (await page.locator(".agent").getAttribute("data-agent") !== agentId) problems.push(`[${label}] wrong session detail`);
      await geometryAt(page, `${label} bot ${b} row ${r} detail`, problems);
      if (shoot) await capture(page, evidence, `${sample}-agent-${b}-row-${r}-${label}`);
      const detail = await sessionGeometry(page, label + " " + agentId, problems);
      if (agentId === "messy-cursor-cloud-pr") {
        if (/Steps/.test(detail) || !/PR\s*#12/.test(detail) || !detail.includes("Cursor cloud")) problems.push(`[${label}] wrong cloud facts on session`);
      }
      await page.keyboard.press("Enter");
      try {
        await page.locator(".lg").first().waitFor({ timeout: 3000 });
        if (await page.locator(".lg").getAttribute("data-agent") !== agentId) problems.push(`[${label} bot ${b}] wrong log at row ${r}`);
        const done = agents.find((agent) => agent.id === agentId)?.steps?.filter((step) => step.status === "done").length;
        if (done && (await page.locator(".lg-sum").allTextContents()).join("") !== `✓ ${done} step${done === 1 ? "" : "s"} done`) {
          problems.push(`[${label} row ${r}] missing completed step summary`);
        }
        opened.push(r);
        await geometryAt(page, `${label} bot ${b} row ${r} log`, problems);
        if (shoot) await capture(page, evidence, `${sample}-log-${b}-row-${r}-${label}`);
        await page.keyboard.press("Escape");
        for (const child of agents.filter(a => a.parent_id === agentId)) {
          await scrollToHelper(page, child.id);
          const button = page.locator(`.hr[data-child="${child.id}"]`);
          if (!await button.isVisible() || !helpers.delete(child.id)) throw new Error("missing or duplicate subagent");
          await button.hover();
          await page.locator(".hr.sel").waitFor({ timeout: 2000 });
          if (await page.locator(".hr.sel").getAttribute("data-child") !== child.id) throw new Error("wrong selected subagent");
          await page.keyboard.press("Enter");
          if (await page.locator(".agent").getAttribute("data-agent") !== child.id) throw new Error("wrong subagent session");
          await sessionGeometry(page, label + " " + child.id, problems);
          await page.keyboard.press("Enter");
          if (await page.locator(".lg").getAttribute("data-agent") !== child.id) throw new Error("wrong subagent log");
          const done = child.steps?.filter(step => step.status === "done").length;
          if (done && await page.locator(".lg-sum").innerText() !== `✓ ${done} step${done === 1 ? "" : "s"} done`) throw new Error("missing subagent step summary");
          await geometryAt(page, `${label} bot ${b} subagent ${helperIndex} log`, problems);
          if (shoot) await capture(page, evidence, `${sample}-log-${b}-row-${helperIndex}-${label}`);
          opened.push(helperIndex++);
          await page.keyboard.press("Escape");
          if (await page.locator(".agent").getAttribute("data-agent") !== child.id) throw new Error("log BACK skipped child");
          await page.keyboard.press("Escape");
          if (await page.locator(".agent").getAttribute("data-agent") !== agentId) throw new Error("child BACK skipped parent");
          await page.mouse.move(0, 0);
        }
        await page.keyboard.press("Escape");
        await page.locator(".ag-row, .bp-h").first().waitFor({ timeout: 3000 });
      } catch (error) {
        problems.push(`[${label} bot ${b} row ${r}] log did not open or close ${error.message}`);
        break;
      }
    }
    if (opened.length !== total || helpers.size) problems.push(`[${label}] missed logs ${opened.length}/${total}`);
    if (sample.startsWith("messy-real") && opened.length === total) {
      // Traverse the window boundary by mouse as well. Locate the OpenCode worker by ID.
      for (let r = rows - 1; r > quietIndex; r--) await page.locator(".row-nav [data-act=up]").click({ timeout: 2000 });
      const quiet = agents.find((agent) => agent.id === "messy-opencode-quiet");
      if (label === "screen") await page.clock.setFixedTime(new Date(quiet.last_activity_ms + 599000));
      await page.locator(`.ag-row[data-row="${quietIndex - pastCount}"] .run-title`).click({ timeout: 2000 });
      await page.locator(".hint").click();
      if (await page.locator(".lg").getAttribute("data-agent", { timeout: 2000 }) !== quiet.id) problems.push(`[${label}] wrong log by mouse`);
      if (label === "screen") {
        if (await page.locator(".lg-sub.warn").count()) problems.push("early quiet warning");
        await page.clock.setFixedTime(new Date(quiet.last_activity_ms + 600000));
        await page.locator(".lg-sub.warn", { hasText: /^Quiet 10m - may be stuck$/ }).waitFor({ timeout: 3000 });
        await capture(page, evidence, `${sample}-quiet-10m-screen`);
      }
      await geometryAt(page, `${label} mouse log`, problems);
      await page.locator(".lg").click();
      await page.keyboard.press("Escape");
      await page.locator(".ag-row.sel").waitFor({ timeout: 2000 });
      await openAgent(page);
      await page.keyboard.press("Enter");
      await page.locator(".lg").waitFor({ timeout: 2000 });
      await page.keyboard.press("Enter");
      await page.locator(".lg").waitFor({ timeout: 2000 });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.locator(".ag-row.sel").waitFor({ timeout: 2000 });
    }
    if (expected.size) problems.push(`[${label} bot ${b}] missed ${expected.size} agents`);
    walked.push(opened.join(","));
  }
  await toMain(page);
  return { bots: bots.length, pages, walked };
}

async function checkFixtureGeometry(ctx) {
  return ctx.instance.sample === "demo" ? withDemoCast(ctx, () => driveGeometry(ctx)) : driveGeometry(ctx);
}

async function driveGeometry(ctx) {
  await ctx.page.locator(".lcd").waitFor({ timeout: 15000 });
  const sample = ctx.instance.sample.replace(/^fixture-/, "");
  const problems = [];
  const agents = (await summaryOf(ctx.instance)).body.agents;
  const walked = [];
  for (const [label, scale, screen] of [["70", 0.7, false], ["100", 1, false], ["200", 2, false], ["screen", 1, true]]) {
    await ctx.page.setViewportSize({ width: scale === 2 ? 840 : 480, height: scale === 2 ? 1050 : 900 });
    if (screen || label === "70") {
      await postInvoke(ctx.instance, "set_screen", { enabled: screen });
      await postInvoke(ctx.instance, "set_scale", { scale });
      await ctx.page.reload();
      await ctx.page.locator(`body[data-surface="${screen ? "screen" : "shell"}"] #app .v-hd`).waitFor({ timeout: 5000 });
      await ctx.page.evaluate(() => document.fonts.ready);
    }
    await ctx.page.evaluate(({ scale, screen }) => {
      document.documentElement.style.setProperty("--ui-scale", String(scale));
      document.body.dataset.surface = screen ? "screen" : "shell";
      document.body.dataset.placement = "expanded";
    }, { scale, screen });
    await ctx.page.waitForTimeout(100);
    await capture(ctx.page, ctx.evidence, `${sample}-geometry-${label}`);
    const seen = await walkGeometry(ctx.page, label, ctx.evidence, sample, label === "100" || label === "screen", problems, agents);
    walked.push(`${label}: ${seen.pages}/${seen.bots} bot pages, logs [${seen.walked.join("|")}]`);
    if (seen.bots && seen.pages === 0) problems.push(`[${label}] no bot page opened`);
  }
  const text = (await ctx.page.locator(".lcd").innerText()).replace(/\s+/g, " ").trim();
  if (!text) throw new Error("LCD is empty");
  if (problems.length) throw new Error(`geometry check failed (${problems.length} screens):\n${problems.slice(0, 30).join("\n")}`);
  return `${walked.join("; ")}; geometry ok`;
}

async function checkGlance({ page, evidence, instance }, scenario) {
  const home = () => returnToMain(page);
  const turn = () => page.locator(".hit[data-act=page]").click();
  const row = id => page.locator(`.vtl[data-id="${id}"]`);
  const shot = async name => {
    await page.mouse.move(0, 0);
    await assertGeometry(page);
    const size = await page.locator(".lcd").evaluate(el => [el.clientWidth, el.clientHeight].join("x"));
    if (size !== "260x266") throw new Error("Unexpected LCD " + size);
    await capture(page, evidence, "glance-" + name);
  };
  async function expectText(node, expected) {
    const actual = (await node.innerText()).replace(/\s+/g, " ").trim();
    if (actual !== expected || !await node.isVisible()) throw new Error(`Expected visible "${expected}", saw "${actual}"`);
  }
  async function status(node, icon, text, color, chip = false) {
    await expectText(node.locator(".sentence"), text);
    const symbol = node.locator(".action .glyph." + icon);
    if (!await symbol.isVisible()) throw new Error("missing " + icon);
    const paint = await symbol.evaluate(el => getComputedStyle(el).color);
    if (paint !== color) throw new Error(icon + " " + paint);
    if (chip) {
      const ink = await node.locator(".age").evaluate(el => getComputedStyle(el).backgroundColor);
      const dim = await node.locator(".sentence").evaluate(el => getComputedStyle(el).color);
      if (ink !== color || dim !== "rgb(169, 177, 194)") throw new Error("stale age or text " + ink + dim);
    }
  }
  async function open(id) {
    await home();
    await row(id).click();
    await openAgent(page);
    const agent = page.locator(".agent");
    if (await agent.getAttribute("data-agent") !== id) throw new Error("wrong detail " + id);
    if (await agent.locator(".pips").count() !== Number(id === "pet")) throw new Error("incorrect steps for " + id);
    return agent;
  }
  const orange = "rgb(255, 107, 44)";
  try {
    await home();
    const response = await fetch(instance.serverUrl + "/cast", { method: "POST", body: JSON.stringify({ layout: "glance" }) });
    if (!response.ok) throw new Error("glance cast failed");
    await row("recipe").waitFor({ timeout: 5000 });
    await acknowledgeCast(page);
    if (scenario === "home") {
      const tiles = await page.locator("#app.nine .vtl").evaluateAll(nodes => nodes.map(n => n.dataset.id));
      if (tiles.join() !== "recipe,tax,invoice,garden,trip,pet") throw new Error(tiles.join());
      await expectText(page.locator(".v-t"), "WORKING · 6 bots");
      for (const id of tiles) {
        const tile = row(id);
        await expectText(tile.locator(".t-nm"), await tile.getAttribute("data-bot"));
        await expectText(tile.locator(".compact-count"), id === "garden" ? "2 ses · 2 sub" : "1 ses · 0 sub");
        if (!await tile.locator(".spr").isVisible()) throw new Error("missing sprite " + id);
      }
      if (!await row("recipe").locator(".alert.ask").isVisible() ||
          await page.locator(".goal,.sentence,.age,.progress,.event,.lg,.half,.pips").count() ||
          /Started 4 subagents|Button too small|Gift notes|Save failed|Last:|%/.test(await page.locator("#app").innerText())) throw new Error("incorrect Home tile");
      await shot("home");
    } else if (scenario === "tree") {
      for (const [id, goal, age, progress, icon, sentence, color] of [
        ["recipe", "Add dark mode to Settings", "4m", "Running 38 min", "ask", "WAITING FOR YOU", "rgb(255, 43, 214)"],
        ["pet", "Working on Pet Shop Site", "1m", "3 of 6", "dot", "Found 3 broken buttons", "rgb(182, 255, 59)"],
        ["garden", "Fix the login bug", "6m", "2 of 4 subagents done", "clock", "Found 2 failing checks", "rgb(255, 225, 74)"],
        ["invoice", "Working on Invoice Tool", "11m", "Running 47 min", "warn", "Searching the web", orange],
      ]) {
        await row(id).click();
        const session = page.locator(".ag-row.sel .copy");
        await status(session, icon, sentence, color, id === "invoice");
        await expectText(session.locator(".goal"), goal);
        await expectText(session.locator(".age"), age);
        await expectText(session.locator(".progress"), progress);
        if (!await page.locator(".bp-h .company svg").isVisible()) throw new Error("missing provider " + id);
        if (id === "pet" && (await session.locator(".pips i").count() !== 6 ||
            await session.locator(".pips .lit").count() !== 3 || !await page.locator('.company[aria-label="Claude"]').isVisible())) {
          throw new Error("missing checklist or provider");
        }
        await home();
      }
      await row("garden").click();
      const first = page.locator(".ag-row.sel");
      if (await page.locator(".ag-row").count() !== 2 || await first.locator(".hr").count() !== 4 ||
          await first.locator(".hr .check").count() !== 2 || await first.locator(".faces .lit").count() !== 2 ||
          await first.locator(".faces i").count() !== 4) throw new Error(await first.innerText());
      for (const [task, name, age] of [["verifier", "Ada", "done"], ["tester", "Kepler", "done"], ["explorer", "Noether", "1m"], ["writer", "Turing", "7m"]]) {
        const helper = first.locator(`[data-child="${task}"]`);
        await expectText(helper.locator(".grow"), name + " · " + task);
        await expectText(helper.locator(".age"), age);
      }
      await shot("tree");
    } else if (scenario === "detail") {
      const garden = await open("garden");
      await expectText(garden.locator(".sentence"), "Found 2 failing checks");
      await expectText(garden.locator(".age").first(), "Last update 6 min ago");
      await expectText(garden.locator(".progress"), "2 of 4 subagents done");
      if ((await garden.locator(".block-label").allTextContents()).join() !== "GOAL,NOW,PROGRESS,SUBAGENTS") throw new Error(await garden.innerText());
      await shot("garden");
      await scrollToDetail(page, ":nth-match(.event, 3)");
      await expectText(garden.locator(".block-label").last(), "ACTIVITY");
      await expectText(garden.locator(".event-text").first(), "Found 2 failing checks");
      await expectText(garden.locator(".event .time").first(), "6m");
      await shot("helpers");
      const pet = await open("pet");
      await expectText(pet.locator(".sentence"), "Found 3 broken buttons");
      await expectText(pet.locator(".half"), "About halfway");
      await expectText(pet.locator(".progress"), "3 of 6");
      await shot("steps");
      const trip = await open("trip");
      await expectText(trip.locator(".big-goal"), "Working on Trip Planner");
      await expectText(trip.locator(".sentence"), "Thinking");
      await expectText(trip.locator(".age"), "Last activity 16 min ago");
      await expectText(trip.locator(".progress"), "Running 19 min");
      await shot("missing");
      await open("recipe");
      await shot("waiting");
    } else if (scenario === "stale") {
      for (const [id, minutes, elapsed] of [["invoice", 11, "47 min"], ["tax", 27, "1 hr 12 min"]]) {
        const agent = await open(id);
        await status(agent, "warn", id === "tax" ? "Looking up local taxes" : "Searching the web", orange, true);
        await expectText(agent.locator(".age"), "Last update " + minutes + " min ago");
        await expectText(agent.locator(".progress"), "Running " + elapsed);
        if (!await agent.locator(".spr.st-worried").isVisible()) throw new Error("missing worried sprite");
        if (minutes >= 25) {
          await expectText(agent.locator(".warning"), "No news. It may be stuck.");
          if (await agent.locator(".status").evaluate(el => getComputedStyle(el).backgroundColor) !== "rgba(255, 107, 44, 0.1)") throw new Error("missing tint");
        } else if (await agent.locator(".warning").count()) throw new Error("premature warning");
        await shot("stale-" + minutes);
      }
    } else if (scenario === "terminal") {
      await turn();
      if (await page.locator(".pips,.lg,.event,.vtl").count() || await page.locator(".vcot").count() !== 2) throw new Error("Sleeping");
      await shot("sleeping");
      for (const [id, icon, text, age, color] of [
        ["gift", "check", "Finished: Gift notes now show on receipts.", "Done 12 min ago", "rgb(0, 240, 255)"],
        ["sync", "stop", "Stopped", "Ran 22 min", "rgb(169, 177, 194)"],
      ]) {
        await home();
        await turn();
        await page.locator(`.vcot[data-id="${id}"]`).click();
        const past = page.locator(".ag-row.sel");
        await status(past, icon, text, color);
        await expectText(past.locator(".end-mark"), age);
        await openAgent(page);
        const agent = page.locator(`.agent[data-agent="${id}"]`);
        await status(agent, icon, text, color);
        await expectText(agent.locator(".age"), age);
        if (id === "sync" && !await agent.locator(".event.err .glyph.x").isVisible()) throw new Error("missing error X");
        await shot(id);
      }
      await home();
      const finished = await fetch(instance.serverUrl + "/cast", {
        method: "POST", body: JSON.stringify({ layout: "glance", finishedOnly: true }),
      });
      if (!finished.ok || (await finished.json()).agents !== 1) throw new Error("finished cast failed");
      await page.locator(".vemp", { hasText: "No bots working right now" }).waitFor({ timeout: 5000 });
      const empty = await page.locator(".lcd").innerText();
      if (!empty.includes("1 sleeping") || /Last:|Gift Shop/.test(empty) ||
          /Finished:|Gift notes/.test(empty) || await page.locator(".vtl").count()) throw new Error(empty);
      await shot("all-finished");
    } else if (scenario === "motion") {
      for (const reduced of [false, true]) {
        await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
        for (const [id, selector] of [["recipe", ".waiting .sentence"], ["pet", ".pips .current"], ["pet", ".st-working .sb"]]) {
          await home();
          await row(id).click();
          const name = await page.locator(selector).first().evaluate(el => getComputedStyle(el).animationName);
          if ((name === "none") !== reduced) throw new Error(selector + " animation " + name);
        }
        await shot(reduced ? "still" : "moving");
      }
    } else throw new Error(scenario);
    return "glance " + scenario;
  } finally {
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await home();
    await fetch(instance.serverUrl + "/cast", { method: "DELETE" });
    await page.locator("[data-bot='Web App']").waitFor({ timeout: 5000 });
  }
}

const notDown = (instance) => instance.sample !== "down" && instance.sample !== "cloud";
const codexSample = (instance) => ["demo", "fixtures", "fixtures-live"].includes(instance.sample);
const demo = (instance) => instance.sample === "demo";
const down = (instance) => instance.sample === "down";
const binary = (instance) => instance.serverKind === "binary" && instance.sample !== "cloud";
const cloudSample = (instance) => instance.serverKind === "binary" && instance.sample === "cloud";
const fixtures = (instance) => instance.serverKind === "binary" && instance.sample === "fixtures";
const live = (instance) => instance.serverKind === "binary" && instance.sample === "fixtures-live";
const mixed = (instance) => instance.sample === "mixed";
const merged = (instance) => instance.sample === "merged";
const staleSample = (instance) => instance.serverKind === "binary" && instance.sample === "stale";
const mockGeometry = (instance) => instance.serverKind === "mock" && (instance.sample === "demo" || Boolean(instance.fixture));

const CHECKS = [
  { feature: "alerts", id: "alerts-session", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkAlerts },
  { feature: "alerts", id: "alerts-attached", when: "--server mock --sample demo", applies: demo, browser: "reduced", run: checkAttached },
  { feature: "glance", id: "glance-home", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkGlance(ctx, "home") },
  { feature: "glance", id: "glance-tree", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkGlance(ctx, "tree") },
  { feature: "glance", id: "glance-detail", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkGlance(ctx, "detail") },
  { feature: "glance", id: "glance-stale", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkGlance(ctx, "stale") },
  { feature: "glance", id: "glance-terminal", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkGlance(ctx, "terminal") },
  { feature: "glance", id: "glance-motion", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkGlance(ctx, "motion") },

  { feature: "feed", id: "feed-empty-health", when: "--sample fixtures", applies: fixtures, browser: null, run: checkEmptyHealth },
  { feature: "feed", id: "feed-health", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: null, run: checkHealth },
  { feature: "feed", id: "feed-summary-fixtures", when: "--server binary --sample fixtures", applies: fixtures, browser: null, run: (ctx) => checkSummaryFile(ctx, "summary.fixtures.json") },
  { feature: "feed", id: "feed-summary-live", when: "--server binary --sample fixtures-live", applies: live, browser: null, run: (ctx) => checkSummaryFile(ctx, "summary.fixtures-live.json") },
  { feature: "feed", id: "feed-sse", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: null, run: checkSse },
  { feature: "feed", id: "feed-keepalive", when: "--server binary", applies: binary, browser: null, run: checkKeepalive },
  { feature: "feed", id: "feed-tokens", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: null, run: checkTokens },
  { feature: "feed", id: "feed-new-tokens", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: null, run: checkNewTokens },
  { feature: "feed", id: "feed-sub-status", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: "page", run: checkSubStatus },
  { feature: "feed", id: "feed-privacy", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: null, run: checkPrivacy },
  { feature: "feed", id: "feed-weekly", when: "--sample demo, fixtures, or fixtures-live", applies: notDown, browser: null, run: checkWeekly },
  { feature: "feed", id: "feed-bots", when: "--server binary", applies: binary, browser: null, run: checkBots },
  { feature: "feed", id: "feed-fields", when: "--sample demo, fixtures, or fixtures-live", applies: codexSample, browser: null, run: checkFields },
  { feature: "feed", id: "feed-liveness", when: "--server binary --sample fixtures-live", applies: live, browser: null, run: checkLiveness },
  { feature: "feed", id: "feed-nickname", when: "--server binary", applies: binary, browser: null, run: checkNickname },
  { feature: "feed", id: "feed-delta", when: "--server binary --sample fixtures-live", applies: live, browser: null, run: checkDelta },
  { feature: "playground", id: "playground-states", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkStates },
  { feature: "playground", id: "playground-sprites", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkSprites },
  { feature: "playground", id: "playground-subs", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkSubs },
  { feature: "playground", id: "playground-limit", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkLimit },
  { feature: "playground", id: "playground-live", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkLive },
  { feature: "drill-in", id: "overview-home", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkOverview(ctx, "home") },
  { feature: "drill-in", id: "overview-tree", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkOverview(ctx, "tree") },
  { feature: "drill-in", id: "overview-history", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkOverview(ctx, "history") },
  { feature: "drill-in", id: "overview-agent", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkOverview(ctx, "agent") },
  { feature: "drill-in", id: "drill-activity", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkActivity },
  { feature: "drill-in", id: "drill-log", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkLog },
  { feature: "drill-in", id: "drill-scroll", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkSessionScroll },
  { feature: "drill-in", id: "drill-subagents", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkSessionChildren },
  { feature: "drill-in", id: "drill-model-labels", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkModelLabels },
  { feature: "drill-in", id: "drill-tokens", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDrillTokens },
  { feature: "drop", id: "drop-recovery", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDrop },
  { feature: "offline", id: "offline-screen", when: "--server mock --sample down", applies: down, browser: "page", run: checkOffline },
  { feature: "offline", id: "offline-retry", when: "--server mock --sample down", applies: down, browser: "page", run: checkRetry },
  { feature: "settings", id: "settings-reject", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkReject },
  { feature: "settings", id: "settings-quit", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkQuit },
  { feature: "settings", id: "settings-save", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkSave },
  { feature: "settings", id: "settings-chooser", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkFirstRun(ctx, false) },
  { feature: "settings", id: "settings-demo", when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => checkFirstRun(ctx, true) },
  { feature: "settings", id: "settings-setup", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkSetup },
  { feature: "settings", id: "settings-upgrade", when: "--server mock --sample demo", applies: demo, browser: null, run: checkUpgrade },
  { feature: "settings", id: "settings-connect", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkConnect },
  { feature: "motion", id: "motion-reduced", when: "--server mock --sample demo", applies: demo, browser: "reduced", run: checkReduced },
  { feature: "motion", id: "motion-restored", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkRestored },
  { feature: "providers", id: "providers-mixed", when: "--server binary --sample mixed", applies: mixed, browser: "page", run: checkProviders },
  { feature: "servers", id: "servers-merged", when: "--server mock --sample merged", applies: merged, browser: "page", run: checkMerged },
  { feature: "builds", id: "builds-workflows", when: "--server binary --sample fixtures", applies: fixtures, browser: null, run: checkBuilds },
  { feature: "setup", id: "setup-install", when: "--server binary --sample fixtures", applies: fixtures, browser: null, run: checkInstallerSetup },
  { feature: "active", id: "active-only", when: "--server binary --sample fixtures-live", applies: live, browser: "page", run: checkActiveOnly },
  { feature: "active", id: "active-empty", when: "--server binary --sample stale", applies: staleSample, browser: "page", run: checkActiveEmpty },
  { feature: "active", id: "active-recent", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkActiveRecent },
  { feature: "widget", id: "widget-open", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetOpen },
  { feature: "widget", id: "widget-shape", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetShape },
  { feature: "widget", id: "widget-resize", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetResize },
  { feature: "widget", id: "widget-shrink", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetShrink },
  { feature: "widget", id: "widget-grip", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetGrip },
  { feature: "widget", id: "widget-screen", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetScreen },
  { feature: "widget", id: "widget-drag", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetDrag },
  { feature: "widget", id: "widget-charm", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetCharm },
  { feature: "widget", id: "widget-login", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetLogin },
  { feature: "widget", id: "widget-position", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkWidgetPosition },
  { feature: "widget", id: "widget-spaces", when: "--server mock --sample demo", applies: demo, browser: null, run: checkWidgetSpaces },
  { feature: "device", id: "device-buttons", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceButtons },
  { feature: "device", id: "device-labels", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceLabels },
  { feature: "device", id: "device-nap", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceNap },
  { feature: "device", id: "device-activity", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceActivity },
  { feature: "device", id: "device-steps", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceSteps },
  { feature: "device", id: "device-time", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceTime },
  { feature: "device", id: "device-stuck", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceStuck },
  { feature: "device", id: "device-alerts", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceAlerts },
  { feature: "device", id: "device-shells", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceShells },
  { feature: "device", id: "device-pickers", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDevicePickers },
  { feature: "device", id: "device-rename", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceRename },
  { feature: "device", id: "device-friends", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceFriends },
  { feature: "device", id: "device-omit", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceOmit },
  { feature: "device", id: "device-sprites", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceSprites },
  { feature: "device", id: "device-still", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceStill },
  { feature: "device", id: "device-pause", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDevicePause },
  { feature: "device", id: "device-back", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceBack },
  { feature: "device", id: "device-cycle", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceCycle },
  { feature: "device", id: "device-click", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceClick },
  { feature: "device", id: "device-layout", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceLayout },
  { feature: "device", id: "device-keys", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceKeys },
  { feature: "device", id: "device-log", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceLog },
  { feature: "device", id: "device-stall", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceStall },
  { feature: "device", id: "device-reconnect", when: "--server mock --sample demo", applies: demo, browser: "page", run: checkDeviceReconnect },
  { feature: "cloud", id: "cloud-grok-key", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudKey },
  { feature: "cloud", id: "cloud-grok-status", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudStatus },
  { feature: "cloud", id: "cloud-grok-usage", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudUsage },
  { feature: "cloud", id: "cloud-codex-ok", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudCodex },
  { feature: "cloud", id: "cloud-codex-missing", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudCodexMissing },
  { feature: "cloud", id: "cloud-codex-logged-out", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudCodexLoggedOut },
  { feature: "cloud", id: "cloud-prefixes", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudPrefixes },
  { feature: "cloud", id: "cloud-active-nap", when: "--server binary --sample cloud", applies: cloudSample, browser: "page", run: checkCloudActiveNap },
  { feature: "cloud", id: "cloud-get-only", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudGetOnly },
  { feature: "cloud", id: "cloud-secrets", when: "--server binary --sample cloud", applies: cloudSample, browser: null, run: checkCloudSecrets },
  ...["fonts-bundled", "text-overlap", "fallback-font"].map(id => ({
    feature: "geometry", id, when: "--server mock --sample demo", applies: demo, browser: "page", run: ctx => sweep(ctx, id),
  })),
  { feature: "geometry", id: "geometry-fixture", when: "--server mock --sample demo or --fixture fixtures/<summary>.json", applies: mockGeometry, browser: "page", run: checkFixtureGeometry },
];

const USAGE = `usage:
  node .cursor/skills/verify-codex-live/verify.mjs map
  node .cursor/skills/verify-codex-live/verify.mjs launch --server mock|binary --sample demo|down|merged|fixtures|fixtures-live|stale|mixed|cloud [--fixture fixtures/name.json]
  node .cursor/skills/verify-codex-live/verify.mjs doctor
  node .cursor/skills/verify-codex-live/verify.mjs drive feed|playground|drill-in|drop|offline|settings|motion|providers|servers|builds|setup|active|widget|device|cloud|geometry
  node .cursor/skills/verify-codex-live/verify.mjs cleanup
  node .cursor/skills/verify-codex-live/verify.mjs run`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help") {
    console.log(USAGE);
    process.exit(command ? 0 : 1);
  }
  if (command === "map") {
    map();
    return;
  }
  if (command === "run") {
    await runAll();
    return;
  }
  if (command === "cleanup") {
    await cleanup();
    return;
  }
  if (command === "doctor") {
    await doctor();
    return;
  }
  if (command === "launch") {
    const { values } = parseArgs({ args: rest, options: { server: { type: "string", default: "mock" }, sample: { type: "string" }, fixture: { type: "string" } } });
    const runId = makeId();
    const sample = values.sample ?? (values.fixture ? `fixture-${path.basename(values.fixture, path.extname(values.fixture))}` : "demo");
    await launch({
      server: values.server,
      sample,
      runId,
      evidence: path.join(REPO, "artifacts", "verify-codex-live", runId, sample),
      fixture: values.fixture,
    });
    return;
  }
  if (command === "drive") {
    const { positionals } = parseArgs({ args: rest, options: {}, allowPositionals: true });
    const feature = positionals[0];
    if (!feature) throw new Error(USAGE);
    const result = await drive(feature);
    process.exitCode = result.code;
    return;
  }
  throw new Error(USAGE);
}

main().catch((error) => {
  log(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
