import { alertDelivery, alertSurface, popupHtml, popupChange, type PendingAlert, type PanelAlert } from "./popup";
import { AlertQueue, AlertTracker, type AlertEvent } from "./alerts";
import { normalizeFeed } from "./glance";
import "./design/playground.css";
import "./app.css";
import "./social.css";
import { configured } from "./friends-api";
import { Social } from "./social";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { applyChrome, type WindowState } from "./chrome";
import {
  PAGE_ORDER, SCALE_MIN, SCALE_MAX, applyControl, botHistory, canGoBack, controlFor,
  device as fresh, goBack, jumpPage, openBot, openInlineAdvanced, openSession, selectRow, stepScale,
  turnLog, turnSheet, type Control, type Device,
} from "./machine";
import { demoSnapshot } from "./demo";
import { connection, duration, isLiveSession, limits, restingAt, splitBots, type Config, type FeedSnapshot } from "./model";
import { DEFAULT_SHELL_ID, installShell, paintCharm, type LocalSettings } from "./shell";
import { updateHeader, advancedHtml, applyEdit, controlContext, deviceView, idsFor, offlineView, setupView, type ScreenInput } from "./view";

const deviceEl = document.getElementById("device")!;
if (new URLSearchParams(location.search).get("panel") === "advanced") {
  document.body.dataset.panel = "advanced";
}
let appearance: LocalSettings = { shell: DEFAULT_SHELL_ID, characters: {}, notifications: true, alert_sound: true };
installShell(deviceEl, appearance.shell);
const root = document.getElementById("app")!;
let snap: FeedSnapshot | undefined;
let config: Config = { servers: [] };
let configReady = false;
let demoStart = 0;
let choice = 0;
let chrome: WindowState = {
  placement: "expanded",
  x: null,
  y: null,
  launch_at_login: true,
  width: 400,
  height: 500,
  scale: 1,
  screen: false,
  screen_scale: 1.75,
};
let ui: Device = fresh();
const social = configured ? new Social(render, () => ({ feed: snap, settings: appearance })) : undefined;
let settingsError = "";
let testResult = "";
let plainResult = "";
let resultTimer = 0;
let visible = !document.hidden;
let charmDragged = false;
const tracker = new AlertTracker();
const pending = new AlertQueue<PendingAlert>();
const inlineAlert = document.getElementById("inline-alert")!;
let displayed: PanelAlert | null = null;
let inlineHtml = "";
let popupWrite = Promise.resolve();
let settingsReady = false;

function ticking() {
  return visible && chrome.placement === "expanded" && !document.hidden;
}

function syncPause() {
  document.body.classList.toggle("paused", !ticking());
}

type Update = { version: string };
let update: Update | null = null;
let installing = false;

async function answerUpdate(install: boolean) {
  if (!update || installing) return;
  if (!install) {
    update = null;
    render();
    await invoke("dismiss_update").catch(() => undefined);
    return;
  }
  installing = true;
  render();
  try {
    await invoke("install_update");
  } catch {
    installing = false;
    render();
  }
}

let shown = { mode: "", keys: "" };
let cache = new Map<string, string>();

function patch(mode: string, sections: Record<string, string>) {
  if (update && sections.head) sections.head = updateHeader(update.version, installing);
  const keys = Object.keys(sections).join("|");
  if (mode !== shown.mode || keys !== shown.keys) {
    root.className = `screen ${mode}`;
    root.innerHTML = Object.entries(sections)
      .map(([key, html]) => `<div data-sec="${key}" style="display:contents">${html}</div>`)
      .join("");
    if (mode !== shown.mode) window.scrollTo(0, 0);
    shown = { mode, keys };
    cache = new Map(Object.entries(sections));
    return;
  }
  for (const [key, html] of Object.entries(sections)) {
    if (cache.get(key) === html) continue;
    const node = root.querySelector(`[data-sec="${CSS.escape(key)}"]`);
    if (!node) continue;
    node.innerHTML = html;
    cache.set(key, html);
  }
}

function screen(now = Date.now()): ScreenInput {
  return {
    device: ui,
    social,
    appearance,
    launchAtLogin: chrome.launch_at_login,
    servers: config.servers,
    settingsError,
    now,
    wide: chrome.placement === "expanded" && chrome.screen,
    scale: chrome.placement === "expanded" && chrome.screen ? chrome.screen_scale : chrome.scale,
  };
}

// Elapsed minutes can change the sort order between painting and input.
let renderedGridIds: string[] | undefined;
let nextReset = Infinity;
let restTimer: number | undefined;

function render() {
  syncPause();
  if (!snap?.demo && snap?.status === "live") testResult = "";
  const now = Date.now();
  // A reconnect attempt may still be pending when the cached grid should sleep.
  window.clearTimeout(restTimer);
  const restAt = snap ? restingAt(snap) : Infinity;
  if (restAt > now && Number.isFinite(restAt)) restTimer = window.setTimeout(render, restAt - now);
  const readings = snap?.summary ? limits(snap.summary, now) : [];
  nextReset = Math.min(...readings.map(row => row.resetsAtMs ?? Infinity));
  const enabled = appearance.notifications && !snap?.demo;
  if (!enabled) pending.dismissAll();
  const alert = pending.current();
  const popup = alert ? { ...alert, count: pending.count, shell: appearance.shell } : null;
  const surface = alertSurface(chrome.placement, visible && !document.hidden);
  const html = popup && surface === "inline" ? popupHtml({ ...popup, side: "right" }) : "";
  if (inlineHtml !== html) {
    inlineAlert.innerHTML = inlineHtml = html;
  }
  const next: PanelAlert | null = popup && surface !== "inline"
    ? { ...popup, side: surface === "attached" ? "right" : null } : null;
  const change = popupChange(displayed, next, enabled);
  if (change) {
    displayed = next;
    popupWrite = popupWrite
      .then(() => invoke<void>(change.command, { payload: change.payload }))
      .catch(() => {
        if (displayed === next) displayed = null;
      });
  }
  paintCharm(snap, appearance.characters, now, alert, pending.count, appearance.notifications);
  if (ui.notice === "github" && social?.me) ui = goBack(ui);
  paintAdvanced();
  if (!ticking() || !snap) return;
  renderedGridIds = undefined;
  if (configReady && connection(config) === "setup") {
    patch("v empty", setupView(choice, settingsError, navigator.platform.startsWith("Mac") ? "Mac" : "PC"));
    syncButtons();
    if (document.body.dataset.surface === "screen") void fit();
    return;
  }
  if ((ui.page === "main" || ui.page === "sleeping") && !ui.drill && snap.summary) ui.index = Math.min(ui.index, Math.max(0, idsFor(snap, ui, appearance).length - 1));
  if (ui.drill && snap.summary) {
    if (!snap.summary.agents.some(a => a.bot === ui.bot && !a.parent_id)) ui = fresh();
    else {
      while (ui.panel === "agent" && ui.parent && !snap.summary.agents.some(a => a.id === ui.selected)) {
        ui = goBack(ui);
      }
      const ctx = controlContext(snap, screen());
      const anchored = ctx.rows.indexOf(ui.selected ?? "");
      const row = anchored >= 0 ? anchored : Math.min(ui.row, Math.max(0, ctx.rows.length - 1));
      ui = { ...ui, row, selected: ctx.rows[row], offset: Math.min(ui.offset ?? 0, ctx.maxOffset) };
      if (!ctx.rows.length && ui.panel === "agent") {
        ui = botHistory(ui);
        ui.selected = controlContext(snap, screen()).rows[0];
      }
      if (ui.helper && !ctx.helpers.includes(ui.helper)) ui.helper = undefined;
      if (ui.log && !snap.summary.agents.some(a => a.id === ui.log)) ui = goBack(ui);
    }
  }
  noteConnection(snap);
  const offline = snap.status === "offline" || !snap.summary;
  if (offline && !social?.received && ui.page !== "settings" && ui.page !== "friends") patch("v empty", offlineView(snap, stalled && snap.status !== "offline", config.mode === "local"));
  else {
    const view = deviceView(snap, screen(now));
    patch(view.mode, view.sections);
    renderedGridIds = view.gridIds;
    if (social?.mode.page === "add") {
      const field = root.querySelector<HTMLInputElement>(".sf-input");
      if (field && field !== document.activeElement) {
        field.value = social.mode.handle;
        field.focus({ preventScroll: true });
      }
    }
  }
  syncButtons();
  tick();
  if (document.body.dataset.surface === "screen") void fit();
}

function tick() {
  const now = Date.now();
  for (const el of root.querySelectorAll<HTMLElement>("[data-until]")) {
    const left = Number(el.dataset.until) - now;
    el.textContent = left > 0 ? duration(left) : "now";
  }
}

let audio: AudioContext | undefined;

function chirp(kind: AlertEvent["kind"]) {
  try {
    audio ??= new AudioContext();
    if (audio.state !== "running") return;
    const notes = kind === "finished" ? [784, 1175] : [988, 587];
    const tone = audio.createOscillator();
    const envelope = audio.createGain();
    const at = audio.currentTime;
    tone.type = "square";
    tone.connect(envelope).connect(audio.destination);
    for (const [i, pitch] of notes.entries()) {
      const start = at + i * .12;
      tone.frequency.setValueAtTime(pitch, start);
      envelope.gain.setValueAtTime(0, start);
      envelope.gain.linearRampToValueAtTime(.045, start + .005);
      envelope.gain.linearRampToValueAtTime(0, start + .095);
    }
    tone.start(at);
    tone.stop(at + .22);
  } catch {}
}

function unlockAudio() {
  if (!appearance.notifications || snap?.demo || document.body.dataset.panel) return;
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") void audio.resume().catch(() => undefined);
  } catch {}
}
document.addEventListener("pointerdown", unlockAudio);
document.addEventListener("keydown", unlockAudio);

function track(feed: FeedSnapshot) {
  for (const event of tracker.update(feed, settingsReady && appearance.notifications)) {
    const run = feed.summary?.agents.find(agent => agent.id === event.id);
    const delivery = alertDelivery(event, run, appearance.alert_sound);
    pending.push(delivery.pending);
    if (delivery.chirp) chirp(delivery.chirp);
  }
}

function openAlertSession(id: string, key: string) {
  pending.dismiss(key);
  const run = snap?.summary?.agents.find(agent => agent.id === id);
  if (run) {
    const live = isLiveSession(run);
    const page = jumpPage(live ? "main" : "sleeping");
    const ids = idsFor(snap, page, appearance);
    page.index = Math.max(0, ids.indexOf(run.id));
    ui = openSession(openBot(page, run.id, run.bot, !live), run.id);
  }
  render();
}

let appearanceWrite: Promise<void> = Promise.resolve();

function saveAppearance() {
  const snapshot = appearance;
  appearanceWrite = appearanceWrite
    .catch(() => undefined)
    .then(async () => {
      if (appearance !== snapshot) return;
      try {
        const saved = await invoke<LocalSettings>("set_appearance", { settings: snapshot });
        if (appearance === snapshot) appearance = { ...appearance, ...saved };
      } catch (err) {
        if (appearance === snapshot) {
          settingsError = String(err);
          render();
        }
      }
    });
  return appearanceWrite;
}

async function choose(index: number) {
  if (index === 2) return openAdvanced();
  try {
    const saved = index === 1
      ? await invoke<Config>("set_mode", { mode: "local" })
      : await invoke<Config>("set_mode", { mode: config.mode === "demo" ? "servers" : "demo" });
    applySaved(saved);
    goMain();
  } catch {
    settingsError = "Could not save connection";
    render();
  }
}

function runControl(control: Control): void {
  if (control === "open" || control === "home") pending.dismissAll();
  if (!ui.notice && connection(config) === "setup" && !["bigger", "smaller", "reset-size"].includes(control)) {
    if (control === "home" || control === "open") return void choose(choice);
    choice = (choice + (["left", "up", "back"].includes(control) ? 2 : 1)) % 3;
    return render();
  }
  if (social && !snap?.demo) {
    if (social.received) {
      social.dismiss();
      return control === "home" ? goMain() : render();
    }
    if (control === "home" || control === "page") social.list();
    if (ui.page === "friends" && social.me && !ui.notice && social.control(control)) return render();
  }
  if (control === "home" && snap?.status === "offline") return goMain();
  const step = applyControl(ui, control, controlContext(snap, screen(), renderedGridIds));
  ui = step.device;
  if (step.sharing) social?.toggle();
  if (step.edit && ui.page === "settings" && !ui.notice) {
    if (idsFor(snap, ui, appearance)[ui.index] === "__demo__") return void choose(0);
    appearance = applyEdit(appearance, snap, ui, step.edit);
    installShell(deviceEl, appearance.shell);
    void saveAppearance();
  }
  if (step.size != null) void resizeBy(step.size);
  if (step.advanced) void openAdvanced();
  settingsError = "";
  render();
}

function syncButtons() {
  const on = connection(config) === "setup" || Boolean(social?.received) || canGoBack(ui);
  document.body.dataset.back = on ? "on" : "off";
  const back = document.querySelector<HTMLButtonElement>(".hit[data-act=back]");
  if (back) back.disabled = !on;
}

let connectingSince: number | null = null;
let stalled = false;
let stallTimer = 0;

function noteConnection(next: FeedSnapshot) {
  const connecting = next.status !== "offline" && !next.summary;
  if (!connecting) {
    connectingSince = null;
    if (stalled) stalled = false;
    window.clearTimeout(stallTimer);
    return;
  }
  if (connectingSince != null) return;
  connectingSince = Date.now();
  window.clearTimeout(stallTimer);
  stallTimer = window.setTimeout(() => {
    stalled = true;
    render();
  }, 10_000);
}

async function resizeTo(scale: number) {
  const screenMode = chrome.placement === "expanded" && chrome.screen;
  const next = clampScale(scale, screenMode);
  try {
    chrome = await invoke<WindowState>("set_scale", { scale: next });
  } catch {
    chrome = screenMode ? { ...chrome, screen_scale: next } : { ...chrome, scale: next };
  }
  applyChrome(chrome);
  render();
  await fit();
}

async function resizeBy(dir: 1 | -1 | 0) {
  const screenMode = chrome.placement === "expanded" && chrome.screen;
  const current = screenMode ? chrome.screen_scale : chrome.scale;
  await resizeTo(dir === 0 ? 1 : stepScale(current, dir));
}

function advancedStatus(): string {
  if (config.mode === "demo") return "Demo · save a server to connect";
  if (config.mode === "local") {
    if (snap?.status === "live") return "✓ Local server connected";
    if (snap?.status === "offline") return snap.error || "Local server offline";
    return "Connecting to local server";
  }
  if (snap?.status === "live") {
    plainResult = "";
    const ms = snap.summary?.updated_at_ms;
    if (!ms) return "✓ Connected";
    const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
    const ago = mins < 1 ? "just now" : mins === 1 ? "1 min ago" : `${mins} min ago`;
    return `✓ Connected · last update ${ago}`;
  }
  if (plainResult) return plainResult;
  if (snap?.status === "offline") return "Can't reach your server";
  return "Connecting";
}

function applySaved(saved: Config) {
  if (connection(config) !== connection(saved)) {
    ui = fresh();
    choice = 0;
    if (saved.mode === "demo") {
      demoStart = Date.now();
      snap = demoSnapshot(demoStart, demoStart);
      track(snap);
    } else if (snap?.demo) {
      snap = { server: "", status: "connecting", error: null, retry_at_ms: null, summary: null };
      void social?.restore();
    }
  }
  config = saved;
  configReady = true;
  settingsError = "";
}

function armResult() {
  window.clearTimeout(resultTimer);
  resultTimer = window.setTimeout(() => {
    if (snap?.status === "live" || snap?.status === "offline") return;
    plainResult = "Can't reach your server";
    paintAdvanced(true);
  }, 5000);
}

async function watchDesk() {
  await listen<FeedSnapshot>("feed", (event) => {
    if (config.mode === "demo") return;
    snap = normalizeFeed(event.payload);
    track(snap);
    if (snap.status === "live") plainResult = "";
    render();
  });
  await listen<Config>("config", (event) => {
    applySaved(event.payload);
    render();
  });
}

function paintAdvanced(force = false) {
  const host = document.getElementById("advanced");
  if (!host || host.hidden) return;
  if (document.body.dataset.panel !== "advanced" && ui.notice !== "advanced") {
    host.hidden = true;
    return;
  }
  const field = host.querySelector("textarea");
  if (!force && field && document.activeElement === field) return;
  const saved = config.servers.join("\n");
  // A feed tick must not throw away an address that has not been saved yet.
  const typed = field && field.value !== saved ? field.value : saved;
  host.innerHTML = advancedHtml(typed, advancedStatus(), settingsError, chrome.launch_at_login, testResult);
}

async function openAdvanced() {
  if (document.body.dataset.panel === "advanced" || ui.notice === "advanced") return;
  const opener = ui;
  try {
    const result = await invoke<{ inline?: boolean }>("open_advanced");
    if (!result?.inline) return;
  } catch {
    // The bridge and a build without the command show the panel beside the device.
  }
  if (ui !== opener) return;
  ui = openInlineAdvanced(opener);
  showInlineAdvanced();
  syncButtons();
}

function showInlineAdvanced() {
  let host = document.getElementById("advanced");
  if (!host) {
    host = document.createElement("div");
    host.id = "advanced";
    document.body.appendChild(host);
  }
  host.hidden = false;
  host.innerHTML = advancedHtml(config.servers.join("\n"), advancedStatus(), settingsError, chrome.launch_at_login, testResult);
}

function goSettings() {
  social?.list();
  ui = jumpPage("settings");
  settingsError = "";
  render();
}

function goMain() {
  social?.list();
  ui = jumpPage("main");
  settingsError = "";
  render();
}

document.addEventListener("click", async (event) => {
  const target = event.target as HTMLElement;
  if (target.closest("#inline-alert")) {
    const alert = pending.current();
    if (!alert) return;
    if (target.closest(".alert-open")) return openAlertSession(alert.id, alert.key);
    if (target.closest(".alert-dismiss")) {
      pending.dismiss(alert.key);
      render();
    }
    return;
  }
  const answer = target.closest<HTMLElement>("[data-update]")?.dataset.update;
  if (answer) return answerUpdate(answer === "yes");
  if (target.closest("#charm")) return;
  if (social && !snap?.demo) {
    if (social.received && target.closest("#app")) return runControl("back");
    const action = target.closest<HTMLElement>("[data-social]")?.dataset.social;
    if (action) return social.click(action);
  }
  const nav = target.closest<HTMLElement>("[data-nav]")?.dataset.nav;
  if (nav === "settings") return goSettings();
  if (nav === "main") return goMain();
  const act = target.closest<HTMLElement>("[data-act]")?.dataset.act;
  if (act === "collapse" || act === "expand") return;
  const option = target.closest<HTMLElement>("[data-choice]")?.dataset.choice;
  if (option !== undefined) return choose(Number(option));
  if (act === "demo") return choose(0);
  if (act === "retry") return invoke("retry_now");
  if (act === "quit") return invoke("quit");
  if (act === "up" || act === "down" || act === "back" || act === "home" || act === "page" || act === "open") return runControl(act);
  const sized = target.closest<HTMLElement>("[data-size]")?.dataset.size;
  if (sized) {
    void resizeTo(Number(sized));
    return;
  }
  const dot = target.closest<HTMLElement>("[data-dot]")?.dataset.dot;
  const page = PAGE_ORDER.find(item => item === dot);
  if (page) {
    ui = jumpPage(page);
    social?.list();
    settingsError = "";
    render();
    return;
  }
  if (act === "advanced") return openAdvanced();
  if (act === "login") {
    const enabled = target.closest<HTMLElement>("[data-act=login]")?.getAttribute("aria-pressed") !== "true";
    try {
      chrome = await invoke<WindowState>("set_launch_at_login", { enabled });
      applyChrome(chrome);
      settingsError = "";
    } catch (err) {
      settingsError = String(err);
    }
    render();
    return;
  }
  if (act === "alerts" || act === "sound") {
    const key = act === "alerts" ? "notifications" : "alert_sound";
    appearance = { ...appearance, [key]: !appearance[key] };
    if (snap && act === "alerts") track(snap);
    settingsError = "";
    void saveAppearance();
    render();
    return;
  }
  if (act === "save") {
    const text = (document.getElementById("servers") as HTMLTextAreaElement | null)?.value ?? "";
    try {
      applySaved(await invoke<Config>("set_servers", { servers: text.split("\n") }));
      plainResult = "";
      armResult();
      const field = document.getElementById("servers") as HTMLTextAreaElement | null;
      if (field) field.value = config.servers.join("\n");
      goMain();
      paintAdvanced(true);
    } catch (err) {
      settingsError = String(err);
      paintAdvanced(true);
      render();
    }
    return;
  }
  const shellPick = target.closest<HTMLElement>("[data-shell-pick]")?.dataset.shellPick;
  if (shellPick) {
    appearance = { ...appearance, shell: shellPick };
    installShell(deviceEl, appearance.shell);
    ui = jumpPage("settings");
    settingsError = "";
    void saveAppearance();
    render();
    return;
  }
  const picked = target.closest<HTMLElement>("[data-pick]")?.dataset.pick;
  if (picked && ui.page === "settings") {
    const ids = idsFor(snap, ui, appearance);
    const index = ids.indexOf(picked);
    if (index < 0) return;
    if (ui.index === index) runControl("open");
    else {
      ui = { ...ui, index };
      render();
    }
    return;
  }
  const go = target.closest<HTMLElement>("[data-go]")?.dataset.go;
  if (go) {
    const settings = jumpPage("settings");
    const ids = idsFor(snap, settings, appearance);
    ui = { ...settings, index: Math.max(0, ids.indexOf(go)) };
    runControl("open");
    return;
  }
  const logTurn = target.closest<HTMLElement>("[data-log]")?.dataset.log;
  if (logTurn && ui.log) {
    ui = turnLog(ui, Number(logTurn) < 0 ? -1 : 1, controlContext(snap, screen()).logPages);
    render();
    return;
  }
  const child = target.closest<HTMLElement>("[data-child]")?.dataset.child;
  if (child && ui.drill && !ui.log) {
    ui = openSession({ ...ui, helper: child }, child);
    return render();
  }
  const rowPick = target.closest<HTMLElement>(".ag-row")?.dataset.row;
  if (rowPick != null && ui.drill && !ui.log) {
    const row = Number(rowPick);
    if (ui.row === row && !ui.helper) runControl("open");
    else {
      ui = selectRow(ui, row, controlContext(snap, screen()).rows);
      render();
      runControl("open");
    }
    return;
  }
  const sheet = target.closest<HTMLElement>("[data-sheet]")?.dataset.sheet;
  if (sheet && snap?.summary) {
    ui = turnSheet(ui, Number(sheet) < 0 ? -1 : 1, splitBots(snap.summary).awake.length);
    render();
    return;
  }
  const adv = target.closest<HTMLElement>("[data-adv]")?.dataset.adv;
  if (adv === "reset") {
    const field = document.getElementById("servers") as HTMLTextAreaElement | null;
    if (field) field.value = config.servers.join("\n");
    return;
  }
  if (adv === "test") {
    if (config.mode === "demo") {
      testResult = "Exit Demo before testing a server";
      return paintAdvanced(true);
    }
    const text = (document.getElementById("servers") as HTMLTextAreaElement | null)?.value ?? "";
    const url = text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
    try {
      testResult = await invoke<string>("test_server", { url });
    } catch (err) {
      testResult = String(err);
    }
    plainResult = testResult === "Connected" ? "✓ Connected" : "Can't reach your server";
    paintAdvanced(true);
    return;
  }
  if (act) return;
  const id = target.closest<HTMLElement>("[data-id]")?.dataset.id;
  if (id && ui.page !== "settings" && snap?.summary) {
    const index = idsFor(snap, ui, appearance).indexOf(id);
    if (index < 0) return;
    ui = { ...ui, index };
    runControl("open");
  }
});

root.addEventListener("input", event => {
  const field = event.target;
  if (field instanceof HTMLInputElement && field.matches(".sf-input") && social?.mode.page === "add") {
    social.mode.handle = field.value.trim().replace(/^@/, "").toLowerCase();
    social.message = "";
  }
});

document.addEventListener("keydown", (event) => {
  if ((event.target as HTMLElement).closest("#inline-alert, [data-update], [data-act=alerts], [data-act=sound]")) return;
  const typing = (event.target as HTMLElement).closest("textarea, input");
  if (typing && !(typing.matches(".sf-input") && ["Enter", "Escape"].includes(event.key))
      && !(ui.notice === "advanced" && event.key === "Escape")) return;
  const control = controlFor(event);
  if (!control) return;
  event.preventDefault();
  runControl(control);
});

let lastWheel = 0;
root.addEventListener("wheel", (event) => {
  if (!ui.drill || !event.deltaY) return;
  event.preventDefault();
  if (event.timeStamp - lastWheel < 80) return;
  lastWheel = event.timeStamp;
  runControl(event.deltaY > 0 ? "down" : "up");
}, { passive: false });

document.addEventListener("pointermove", (event) => {
  const target = event.target as HTMLElement;
  if (!target.closest) return;
  const helper = target.closest<HTMLElement>("[data-child]")?.dataset.child;
  const row = target.closest<HTMLElement>(".ag-row");
  if (row && ui.drill && !ui.log && ui.panel !== "agent") {
    const next = Number(row.dataset.row);
    if (Number.isFinite(next) && (ui.row !== next || helper !== ui.helper)) {
      ui = { ...selectRow(ui, next, controlContext(snap, screen()).rows), helper };
      render();
    }
    return;
  }
  if (ui.drill && !ui.log && helper !== ui.helper) {
    ui = { ...ui, helper };
    render();
  }
  const pick = target.closest<HTMLElement>("[data-pick]")?.dataset.pick;
  if (pick && ui.page === "settings" && !ui.notice) {
    const index = idsFor(snap, ui, appearance).indexOf(pick);
    if (index >= 0 && ui.index !== index) {
      ui = { ...ui, index };
      render();
    }
    return;
  }
  if (ui.drill || ui.page === "settings" || ui.notice || ui.log) return;
  const id = target.closest<HTMLElement>("[data-id]")?.dataset.id;
  if (!id || !snap?.summary) return;
  const index = idsFor(snap, ui, appearance).indexOf(id);
  if (index >= 0 && ui.index !== index) {
    ui = { ...ui, index };
    render();
  }
});

document.addEventListener("visibilitychange", () => {
  visible = !document.hidden;
  render();
});

const BLOCK_DRAG = "button, a, input, textarea, select, [data-tauri-drag-region='false'], [data-id]";

document.addEventListener(
  "mousedown",
  (event) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest("#charm") || target.closest(".grip")) return;
    if (document.body.dataset.surface === "screen" && target.closest(".tb") && !target.closest("button, a, [data-id]")) {
      event.preventDefault();
      event.stopPropagation();
      void invoke("drag_window");
      return;
    }
    if (target.closest(BLOCK_DRAG)) return;
    if (!target.closest("[data-tauri-drag-region]")) return;
    event.preventDefault();
    event.stopPropagation();
    void invoke("drag_window");
  },
  true,
);

const SCALE_DEFAULT = 1;

function clampScale(scale: number, screenMode: boolean) {
  const fallback = screenMode ? 1.75 : SCALE_DEFAULT;
  if (!Number.isFinite(scale)) return fallback;
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, Math.round(scale * 100) / 100));
}

let grip: { x: number; y: number; start: number; baseW: number; baseH: number; corner: string; screen: boolean; next: number } | null = null;
let fitTimer = 0;

function tipText(scale: number): string {
  return `${Math.round(scale * 100)}% · drag corner`;
}

function showTip(text: string) {
  const tip = document.querySelector<HTMLElement>(".sztip");
  if (!tip) return;
  tip.hidden = false;
  tip.textContent = text;
}

function hideTip() {
  const tip = document.querySelector<HTMLElement>(".sztip");
  if (tip) tip.hidden = true;
}

document.addEventListener("pointerover", (event) => {
  const handle = (event.target as HTMLElement).closest?.(".grip");
  if (!handle || grip || document.body.dataset.placement === "collapsed") return;
  const screen = document.body.dataset.surface === "screen";
  showTip(tipText(screen ? chrome.screen_scale : chrome.scale));
});

document.addEventListener("pointerout", (event) => {
  if (grip) return;
  const handle = (event.target as HTMLElement).closest?.(".grip");
  if (!handle) return;
  const next = event.relatedTarget;
  if (next instanceof Node && handle.contains(next)) return;
  hideTip();
});

document.addEventListener("pointerdown", (event) => {
  const handle = (event.target as HTMLElement).closest<HTMLElement>(".grip");
  if (!handle || event.button !== 0 || document.body.dataset.placement === "collapsed") return;
  event.preventDefault();
  event.stopPropagation();
  const screen = document.body.dataset.surface === "screen";
  const start = screen ? chrome.screen_scale : chrome.scale;
  grip = {
    x: event.clientX,
    y: event.clientY,
    start,
    baseW: screen ? 316 : 400,
    baseH: screen ? 300 : 500,
    corner: "se",
    screen,
    next: start,
  };
  showTip(tipText(start));
  handle.setPointerCapture(event.pointerId);
  void invoke("prepare_resize").catch(() => undefined);
});

document.addEventListener("pointermove", (event) => {
  if (!grip) return;
  const dx = event.clientX - grip.x;
  const dy = event.clientY - grip.y;
  const growX = grip.corner.includes("e") ? dx : -dx;
  const growY = grip.corner.includes("s") ? dy : -dy;
  const sx = (grip.baseW * grip.start + growX) / grip.baseW;
  const sy = (grip.baseH * grip.start + growY) / grip.baseH;
  grip.next = clampScale(Math.abs(growX) >= Math.abs(growY) ? sx : sy, grip.screen);
  document.documentElement.style.setProperty("--ui-scale", String(grip.next));
  showTip(tipText(grip.next));
});

function endGrip() {
  if (!grip) return;
  const next = grip.next;
  grip = null;
  if (!document.querySelector(".grip.se:hover")) hideTip();
  void invoke<WindowState>("set_scale", { scale: next }).then(async (state) => {
    chrome = state;
    applyChrome(chrome);
    await fit();
  });
}

document.addEventListener("pointerup", endGrip);
document.addEventListener("pointercancel", endGrip);

document.addEventListener("dblclick", (event) => {
  const target = event.target as HTMLElement;
  const onScreen = target.closest(".lcd") || (document.body.dataset.surface === "screen" && target.closest("#shell"));
  if (!onScreen) return;
  if (target.closest("button, a, input, textarea, select, .grip, .vtl, .vcot, .vcr, .vtile")) return;
  event.preventDefault();
  const enabled = document.body.dataset.surface !== "screen";
  void invoke<WindowState>("set_screen", { enabled }).then(async (state) => {
    ui = { ...ui, logPage: 0 };
    chrome = state;
    applyChrome(chrome);
    render();
    await fit();
  });
});

let charmPress: { x: number; y: number; moved: boolean } | null = null;
document.addEventListener("mousedown", (event) => {
  if (event.button !== 0) return;
  if (!(event.target as HTMLElement).closest("#charm")) return;
  charmPress = { x: event.clientX, y: event.clientY, moved: false };
});
document.addEventListener("mousemove", (event) => {
  if (!charmPress || charmPress.moved) return;
  if (Math.hypot(event.clientX - charmPress.x, event.clientY - charmPress.y) < 5) return;
  charmPress.moved = true;
  charmDragged = true;
  void invoke("drag_window");
});
document.addEventListener("mouseup", (event) => {
  const pressAt = charmPress;
  charmPress = null;
  if (!pressAt || pressAt.moved) return;
  if ((event.target as HTMLElement).closest("#charm")) void place("expanded");
});
document.addEventListener(
  "click",
  (event) => {
    const target = event.target as HTMLElement;
    if (target.closest("#charm") && charmDragged) {
      event.preventDefault();
      event.stopPropagation();
      charmDragged = false;
      return;
    }
    if (target.closest<HTMLElement>("[data-act]")?.dataset.act === "collapse") void place("collapsed");
  },
  true,
);

async function place(placement: WindowState["placement"]) {
  chrome = await invoke<WindowState>("set_placement", { placement });
  applyChrome(chrome);
  render();
  await fit();
}

async function fit() {
  const el = document.getElementById(chrome.placement === "collapsed" ? "charm" : "shell");
  if (!el) return;
  const box = el.getBoundingClientRect();
  await invoke("fit_window", { width: box.width, height: box.height });
}

async function startAdvanced() {
  document.title = "Grokagatchi Advanced";
  document.body.dataset.panel = "advanced";
  try {
    chrome = await invoke<WindowState>("window_state");
  } catch {
    // Defaults stay. The form still opens.
  }
  try {
    config = await invoke<Config>("get_config");
  } catch {
    config = { servers: [] };
  }
  configReady = true;
  try {
    snap = normalizeFeed(await invoke<FeedSnapshot>("feed_snapshot"));
  } catch {
    snap = undefined;
  }
  await watchDesk();
  showInlineAdvanced();
}

async function start() {
  if (new URLSearchParams(location.search).get("panel") === "advanced") {
    await startAdvanced();
    return;
  }
  document.title = "Grokagatchi";
  await listen<Update>("update-available", ({ payload }) => {
    update = payload;
    render();
  });
  update = await invoke<Update | null>("update_status").catch(() => null);
  await listen<string>("alert-dismiss", ({ payload }) => {
    pending.dismiss(payload);
    render();
  });
  await listen<{ id: string; key: string; chrome: WindowState }>("alert-open", ({ payload }) => {
    chrome = payload.chrome;
    applyChrome(chrome);
    visible = true;
    openAlertSession(payload.id, payload.key);
  });
  await invoke("hide_alert");
  await watchDesk();
  applySaved(await invoke<Config>("get_config"));
  if (social) {
    await social.start();
    if (config.mode !== "demo" && !localStorage.getItem("friends-intro")) {
      ui = jumpPage("friends");
      localStorage.setItem("friends-intro", "seen");
    }
  }
  applyChrome(chrome);
  await listen<boolean>("popup-visible", (event) => {
    visible = event.payload;
    render();
  }, { target: "main" });
  await listen<WindowState>("chrome", (event) => {
    chrome = event.payload;
    applyChrome(chrome);
    if (chrome.screen && chrome.placement === "expanded") {
      window.clearTimeout(fitTimer);
      fitTimer = window.setTimeout(() => void fit(), 180);
    }
  });
  try {
    chrome = await invoke<WindowState>("window_state");
    applyChrome(chrome);
  } catch {
    // The shell still shows. A missing command must not leave the widget blank.
  }
  try {
    const saved = await invoke<LocalSettings>("get_settings");
    appearance = { ...saved, notifications: saved.notifications ?? true, alert_sound: saved.alert_sound ?? true, characters: saved.characters ?? {} };
    installShell(deviceEl, appearance.shell);
  } catch {
    // Lemon Pop stays. A missing settings file must not blank the LCD.
  }
  if (!snap) {
    const initial = await invoke<FeedSnapshot>("feed_snapshot");
    snap ??= normalizeFeed(initial);
  }
  settingsReady = true;
  track(snap);
  render();
  await fit();
  let minute = Math.floor(Date.now() / 60_000);
  window.setInterval(() => {
    // The charm also needs to expire on a quiet feed while the LCD is paused.
    if (Date.now() >= nextReset) return render();
    if (!ticking()) return;
    if (config.mode === "demo") {
      snap = demoSnapshot(demoStart, Date.now());
      return render();
    }
    // A quiet feed may send no delta when the ten-minute warning becomes due.
    const due = Array.from(root.querySelectorAll<HTMLElement>("[data-refresh]")).some(el => Date.now() >= Number(el.dataset.refresh));
    const now = Math.floor(Date.now() / 60_000);
    if (due || now !== minute) render();
    else tick();
    minute = now;
  }, 1000);
}

start();
