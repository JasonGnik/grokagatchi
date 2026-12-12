import icons from "./social-icons.json";
import { leaderboard, status, type Friend, type PokeKind } from "./friends";
import type { Social } from "./social";
import { characterLabel, spriteByKey, spriteSvg } from "./sprites";
import { shellLabel } from "./shell";
import { esc } from "./model";

const labels = { wave: "Wave", highfive: "High-five", snack: "Snack", shipit: "Ship it", heart: "Nice one", zap: "Zap" };
const lines = { tests: "Running tests", docs: "Reading docs", code: "Writing code", waiting: "Waiting on you", asleep: "zZ asleep" };
const colors = { "lemon-pop": "#ffe84a", bubble: "#ff6fb5", smoke: "#686e80" };
const metrics = ["bots", "merge", "flame", "check"] as const;
const units = ["bots working", "PRs merged today", "day streak", "clean runs"];

function icon(name: keyof typeof icons.icons, size = 12) {
  const pixels = icons.icons[name].rows.map((row, y) => [...row].map((c, x) => {
    if (c === ".") return "";
    const fill = name === "github" ? "#07080c" : icons.palette[c as keyof typeof icons.palette];
    return `<rect x="${x}" y="${y}" width="1" height="1" fill="${fill}"/>`;
  }).join("")).join("");
  return `<svg width="${size}" height="${size}" viewBox="0 0 12 12" aria-hidden="true" shape-rendering="crispEdges">${pixels}</svg>`;
}

function sprite(face = "dyson", size = 22, asleep = false) {
  return spriteSvg(spriteByKey(face)!, size, asleep ? "done" : "idle");
}
const face = (p?: Friend) => p?.pets[0]?.face ?? "dyson";
const name = (s: string) => `<span class="one" title="@${s}">@${s}</span>`;
const btn = (action: string, text: string, cls = "") => `<button class="${cls}" data-social="${action}">${text}</button>`;

function avatar(p: Friend) {
  return `<span class="sf-avatar" style="border-color:${colors[p.shell]}">${sprite(face(p), 22, status(p) !== "working")}</span>`;
}

function stats(p: Friend, full = false) {
  const values = [status(p) === "offline" ? 0 : p.score.bots, p.score.today, p.score.streak, p.score.clean];
  return metrics.map((key, i) => `<span title="${units[i]}">${icon(key)}<b>${values[i]}${!full && i === 2 ? "d" : ""}</b>${full ? units[i] : ""}</span>`).join("");
}

function egg(p: Friend) {
  const pets = p.pets.slice(0, 3).map(pet => sprite(pet.face, 12, status(p) === "offline" || pet.line === "asleep")).join("");
  return `<div class="sf-egg" style="--skin:${colors[p.shell]}"><div>${pets || sprite("dyson", 16, true)}</div></div>`;
}

function tabs(ranks: boolean) {
  return `<div class="sf-tabs">${btn("list", "FRIENDS", ranks ? "" : "active")}${btn("ranks", "RANKS", ranks ? "active" : "")}<span>hold A to switch</span></div>`;
}

function list(s: Social, index: number) {
  if (s.rows.length === 1) return `<div class="sf-center"><div class="sf-slots">+　+　+</div>${sprite("dyson", 30, true)}<strong>No friends yet</strong>Add a GitHub handle to compare notes.${btn("add", "B · Add friend", "sf-go")}</div>`;
  const start = Math.floor(index / 4) * 4;
  return s.rows.slice(start, start + 4).map((handle, i) => {
    const p = s.friends[start + i];
    const cls = "sf-row" + (index === start + i ? " chosen" : "");
    if (!p) return btn("row-" + (start + i), `<span class="sf-avatar">${icon("plus", 20)}</span><span class="sf-details"><strong class="one">${handle ? "@" + handle : "Add friend"}</strong>${handle ? "B · Accept request" : "Type a GitHub username"}</span>`, cls);
    const state = status(p);
    const last = p.seen ? elapsed((Date.now() - Date.parse(p.seen)) / 60000) + " ago" : "unknown";
    return btn("row-" + (start + i), avatar(p) + `<span class="sf-details"><span class="sf-line">${name(handle)}<small>${state === "offline" ? "□" : "■"} ${state}</small></span><span class="sf-mini">${state === "offline" ? "Last seen " + last : stats(p)}</span></span>`, cls + " sf-" + state);
  }).join("");
}

function elapsed(min: number) {
  return min < 60 ? Math.max(0, Math.floor(min)) + "m" : min < 1440 ? Math.floor(min / 60) + "h" : Math.floor(min / 1440) + "d";
}

function ranks(s: Social, period: "today" | "week", offset: number) {
  const rows = leaderboard(s.data.people, period);
  const mine = rows.find(r => r.person.handle === s.me);
  const above = mine && rows[mine.rank - 2];
  const nudge = above ? `Merge ${above.value - mine.value + 1} to beat @${above.person.handle}` : "You're in first place";
  const visible = rows.slice(offset, offset + 5).map(({ person: p, rank, value }) => {
    const color = spriteByKey(face(p))!.color;
    const bar = `<span class="sf-track"><i style="background:${color};width:${100 * value / Math.max(1, rows[0].value)}%"></i></span>`;
    return btn(p.handle === s.me ? "more" : "visit-" + p.handle, `<span>${rank}</span>${sprite(face(p), 18)}${name(p.handle)}${bar}<span>${value}</span>`, "sf-rank" + (mine?.person === p ? " mine" : ""));
  }).join("");
  return `<div class="sf-tabs period">${btn("today", "Today", period === "today" ? "active" : "")}${btn("week", "This week", period === "week" ? "active" : "")}${btn("more", rows.length > 5 ? "More PRs ▸" : "PRs merged")}</div>${visible}${mine ? btn("more", "#" + mine.rank + " · " + nudge, "sf-nudge one") : ""}`;
}

export function socialView(s: Social) {
  const mode = s.mode;
  const me = s.data.people.find(p => p.handle === s.me);
  const received = s.received;
  const target = s.target;
  function screen(title: string, body: string, hint: string, right = "") {
    return {
      head: `<div class="v-hd sf-head"><span class="one">${title}</span><span class="one">${right}</span></div>`,
      body: `<div class="sf-body">${body}</div>`,
      hint: received ? hint : s.message || hint,
    };
  }
  if (received) {
    const from = s.friends.find(p => p.handle === received.handle);
    const label = labels[received.kind];
    return screen("POKE", `<div class="sf-center" role="alert" aria-label="${label} from @${received.handle}">
      <div class="sf-bubble">${icon(received.kind, 32)}</div><div class="sf-hop">${sprite(face(me), 40)}</div>
      <strong class="sf-in one">@${received.handle}</strong><span>sent you a ${label}</span>
      <span>${from ? characterLabel(face(from)) + " · " + shellLabel(from.shell) : ""}</span></div>`, "Any button dismisses", "for you");
  }
  if (!s.me) return screen("SIGN IN", `<div class="sf-center">
    <div class="sf-line">${sprite("dyson", 32)} <span class="sf-avatar">@?</span></div>
    <span>Your public name will be<br>your GitHub handle.</span>
    <button class="sf-login" data-social="login" aria-label="Sign in with GitHub">${icon("github", 16)} Sign in with GitHub</button>
    <strong>IDENTITY ONLY</strong><span>No repo access. Only your pet activity<br>and scores are shared when you opt in.</span></div>`, "B sign in · A not now", "GitHub");
  if (s.stopping) return screen("FRIENDS", `<div class="sf-center">${icon("lock", 36)}<strong>Uploads paused</strong><span>Waiting for the server to hide<br>your last shared scorecard.</span>${btn("share", "B · Retry turning off", "sf-go")}</div>`, "B retry · C next page", "@" + s.me);
  if (!s.data.sharing) return screen("FRIENDS", `<div class="sf-center">${icon("lock", 36)}<strong>Sharing is off</strong><span>Friends can't see your pets,<br>and you won't see theirs.<br>Your pets still work as usual.</span>${btn("share", "B · Turn sharing on", "sf-go")}</div>`, "B turn on · C next page", "@" + s.me);
  if (mode.page === "add") return screen("ADD FRIEND", `<div class="sf-center"><div class="sf-dialog" role="dialog" aria-label="Add a friend">
    <strong>GitHub username</strong><div class="sf-input">@${esc(mode.handle)}<i></i></div>
    <span>Type a handle or use A to cycle.<br>Hold A to append. C deletes.</span>${btn("send", "B · Send request", "sf-go")}</div></div>`, "B add · hold C cancel");
  if (mode.page === "picker") {
    const grid = (Object.keys(labels) as PokeKind[]).map(k => btn(k, icon(k, 30) + labels[k], k === mode.kind ? "chosen" : "")).join("");
    return screen("POKE @" + mode.handle, `<div class="sf-grid">${grid}</div><div class="sf-note">Presets only. No free text.</div>`, "A next · B send · hold B back");
  }
  if (target && mode.page === "sent") return screen("POKE SENT", `<div class="sf-center"><div class="sf-line">${sprite(face(me), 32)}<span class="sf-trail">···</span>${icon(mode.kind, 28)}<span class="sf-trail">···</span>${egg(target)}</div><strong class="one">${labels[mode.kind]} → @${mode.handle}</strong>Sent · One per friend per minute</div>`, "Any button back");
  if (target && mode.page === "visit") {
    const offline = status(target) === "offline";
    const rows = target.pets.slice(mode.offset, mode.offset + 3).map(p => btn("more", `${sprite(p.face, 21, offline || p.line === "asleep")}<span class="one">${characterLabel(p.face)}</span><span>${lines[offline ? "asleep" : p.line]}</span><span>${elapsed(p.minutes)}</span>`, "sf-pet")).join("");
    return screen("◂ @" + target.handle, `<div class="sf-visit${offline ? " sf-offline" : ""}">${egg(target)}<div>${stats(target, true)}</div></div>${rows}`,
      offline ? "Pokes wait until they return" : "A next · B poke · hold B back",
      `${target.pets.length > 3 ? "More ▸ · " : ""}${offline ? "□ offline" : "■ online"}`);
  }
  const right = "@" + s.me + " · sharing on";
  if (mode.page === "ranks") return screen("FRIENDS", tabs(true) + ranks(s, mode.period, mode.offset), "A day/week · B visit · hold A list", right);
  return screen("FRIENDS", tabs(false) + list(s, mode.page === "list" ? mode.index : 0), "A next · B open · hold A ranks", right);
}
