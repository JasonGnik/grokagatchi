// From the repo root with Chrome and ffmpeg installed: node scripts/media/regen.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const harness = ".cursor/skills/verify-codex-live";
const verify = (...args) => execFileSync(process.execPath, [harness + "/verify.mjs", ...args], { stdio: "inherit" });
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args]);
const media = "docs/media";
const ink = "101219";

verify("launch", "--server", "mock", "--sample", "demo");
let browser, frames;
try {
  verify("doctor");
  const { bridgeUrl, popupUrl } = JSON.parse(readFileSync(harness + "/run/instance.json"));
  const response = await fetch(bridgeUrl + "/invoke/set_mode", {
    method: "POST", body: JSON.stringify({ mode: "demo" }),
  });
  if (!response.ok) throw new Error("Could not enable Demo mode");

  // Launch installs the harness's locked playwright-core on a fresh checkout.
  const { chromium } = await import("../../.cursor/skills/verify-codex-live/node_modules/playwright-core/index.mjs");
  browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--no-sandbox"] });
  const page = await browser.newPage({
    deviceScaleFactor: 2, viewport: { width: 432, height: 532 }, timezoneId: "UTC",
  });
  await page.clock.install({ time: new Date("2026-01-01T10:09:50Z") });
  await page.clock.pauseAt(new Date("2026-01-01T10:09:58Z"));
  await page.goto(popupUrl);
  await page.locator(".demo-tag").waitFor();
  await page.addStyleTag({ content: `html:root { background: #${ink} !important } body { padding: 16px }` });
  await page.evaluate(() => document.fonts.ready);

  frames = mkdtempSync(join(tmpdir(), "grokagatchi-"));
  let frame = 0;
  for (const [name, selector, count] of [
    ["home", '[data-bot="Starpatch"]', 11],
    ["tree", '.ag-row[data-id="demo-tree"]', 11],
    ["agent", '.agent[data-agent="demo-tree"]', 18],
  ]) {
    if (frame) await page.keyboard.press("Enter");
    await page.locator(selector).waitFor({ timeout: 5000 });
    for (let i = 0; i < count; i++) {
      await page.clock.runFor(200);
      // CSS animations use the compositor clock, independent of the JS clock.
      await page.evaluate(ms => {
        for (const animation of document.getAnimations()) {
          animation.pause();
          animation.currentTime = ms;
        }
      }, (i + 1) * 200);
      const png = await page.screenshot();
      writeFileSync(join(frames, `${frame++}.png`), png);
      if (i === 4) writeFileSync(`${media}/demo-${name}.png`, png);
    }
  }
  ffmpeg("-i", media + "/demo-home.png", "-vf",
    `scale=-2:900:flags=lanczos,pad=1600:900:(ow-iw)/2:0:0x${ink}`, media + "/x-card.png");
  ffmpeg("-framerate", "5", "-i", join(frames, "%d.png"), "-filter_complex",
    "split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
    "-loop", "0", media + "/grokagatchi-demo.gif");
} finally {
  await browser?.close();
  if (frames) rmSync(frames, { recursive: true });
  verify("cleanup");
}
