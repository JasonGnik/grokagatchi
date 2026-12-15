// From the repo root with Chrome and ffmpeg installed: node scripts/media/regen.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WIDTH = 480, FPS = 10, MAX_COLORS = 256, BAYER_SCALE = 5;
const harness = ".cursor/skills/verify-codex-live";
const verify = (...args) => execFileSync(process.execPath, [harness + "/verify.mjs", ...args], { stdio: "inherit" });
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args]);
const media = "docs/media";
const ink = "101219";
const gif = media + "/grokagatchi-demo.gif";
const viewport = { width: 432, height: 532 };
const garden = '.vtl[data-id="garden"]';
const back = ".hit[data-act=back]";
const SCRIPT = [
  { name: "home", action: null, wait: "#app.nine .vtl", hold: 22, save: 5 },
  { name: "tree", action: garden, wait: ".ag-row.sel", hold: 26, save: 6 },
  { name: "agent", action: "Enter", wait: ".agent .block-label", hold: 26, save: 6 },
  { name: "live log", action: "Enter", wait: ".lg", hold: 26 },
  { name: "back to detail", action: back, wait: ".agent", hold: 12 },
  { name: "back to bot", action: back, wait: ".ag-row.sel", hold: 12 },
  { name: "return home", action: ".hit[data-act=home]", wait: "#app.nine .vtl", hold: 14 },
];

verify("launch", "--server", "mock", "--sample", "demo");
let browser, frames, bytes, f = 0;
try {
  verify("doctor");
  const { serverUrl, popupUrl } = JSON.parse(readFileSync(harness + "/run/instance.json"));
  // Launch installs the harness's locked playwright-core on a fresh checkout.
  const { chromium } = await import("../../.cursor/skills/verify-codex-live/node_modules/playwright-core/index.mjs");
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  const page = await browser.newPage({ deviceScaleFactor: 2, viewport, timezoneId: "UTC" });
  page.setDefaultTimeout(5000);
  await page.goto(popupUrl);
  const response = await fetch(serverUrl + "/cast", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ layout: "glance" }),
  });
  if (!response.ok) throw new Error(`Glance cast failed with HTTP ${response.status}: ${await response.text()}`);
  await page.locator(garden).waitFor().catch(error => {
    throw new Error(`Glance cast missing ${garden}`, { cause: error });
  });
  await page.addStyleTag({ content: `html:root { background: #${ink} !important } body { padding: 16px }` });
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (const family of ["IBM Plex Mono", "VT323", "Press Start 2P"]) {
      await document.fonts.load('15px "' + family + '"');
      const loaded = [...document.fonts].some(face =>
        face.family.replace(/["']/g, "") === family && face.status === "loaded"
      );
      if (!loaded) throw new Error(`LCD font ${family} failed to load`);
    }
  });

  const shell = await page.$("#shell");
  const box = await shell?.boundingBox();
  const even = n => Math.round(n / 2) * 2;
  const clip = box ? {
    x: even(box.x - 16), y: even(box.y - 16),
    width: even(box.width + 32), height: even(box.height + 32),
  } : { x: 0, y: 0, ...viewport };

  frames = mkdtempSync(join(tmpdir(), "grokagatchi-"));
  async function captureFrame(point, opacity) {
    await page.evaluate(({ ms, point, opacity }) => {
      for (const animation of document.getAnimations()) {
        animation.pause();
        animation.currentTime = ms;
      }
      if (!point) return;
      const disc = document.getElementById("recording-tap") ?? document.body.appendChild(document.createElement("div"));
      disc.id = "recording-tap";
      disc.style.cssText = `position:absolute;pointer-events:none;z-index:2147483647;border-radius:50%;
        width:34px;height:34px;background:rgba(255,255,255,.55);opacity:${opacity};
        left:${point.x - 17}px;top:${point.y - 17}px;transition:none;animation:none`;
    }, { ms: f * 1000 / FPS, point, opacity });
    await page.mouse.move(0, 0);
    const png = await page.screenshot({ type: "png", clip, path: join(frames, `${f}.png`) });
    f++;
    return png;
  }

  async function tap(locator) {
    const rect = await locator.boundingBox();
    if (!rect) throw new Error(`No visible tap target for ${locator}`);
    const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    await captureFrame(point, 0.9);
    await captureFrame(point, 0.6);
    await page.evaluate(() => document.getElementById("recording-tap").remove());
    await locator.click();
  }

  async function snap(count, name, save) {
    for (let i = 1; i <= count; i++) {
      const png = await captureFrame();
      if (i === save) writeFileSync(`${media}/demo-${name}.png`, png);
    }
  }

  for (const { name, action, wait, hold, save } of SCRIPT) {
    try {
      if (action === "Enter") await page.keyboard.press(action);
      else if (action) await tap(page.locator(action));
      await page.locator(wait).first().waitFor();
      await snap(hold, name, save);
    } catch (error) {
      throw new Error(`Step "${name}" failed at frame ${f} (expected ${wait})`, { cause: error });
    }
  }
  ffmpeg("-i", media + "/demo-home.png", "-vf",
    `scale=-2:900:flags=lanczos,pad=1600:900:(ow-iw)/2:0:0x${ink}`, media + "/x-card.png");
  ffmpeg("-framerate", String(FPS), "-i", join(frames, "%d.png"), "-filter_complex",
    `scale=${WIDTH}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=${MAX_COLORS}:stats_mode=full[p];` +
    `[b][p]paletteuse=dither=bayer:bayer_scale=${BAYER_SCALE}:diff_mode=rectangle`,
    "-loop", "0", gif);
  bytes = statSync(gif).size;
  if (bytes > 15_000_000) throw new Error(`${gif} is ${bytes} bytes, over X's 15 MB limit`);
} finally {
  await browser?.close();
  if (frames) rmSync(frames, { recursive: true });
  verify("cleanup");
}
console.log(`${gif}: ${f} frames, ${f / FPS} seconds, ${bytes} bytes`);
