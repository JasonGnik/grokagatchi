// From the repo root, run node scripts/perf/popup.mjs
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const skill = resolve(".cursor/skills/verify-codex-live");
const verify = (...args) => execFileSync(process.execPath, [skill + "/verify.mjs", ...args], { stdio: "inherit" });

verify("launch", "--server", "mock", "--sample", "demo");
let browser;
try {
  verify("doctor");
  const { popupUrl } = JSON.parse(readFileSync(skill + "/run/instance.json", "utf8"));
  const { chromium } = createRequire(skill + "/verify.mjs")("playwright-core");
  browser = await chromium.launch({
    executablePath: "/usr/bin/google-chrome",
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--force-device-scale-factor=2"],
  });
  const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 480, height: 900 } });
  // Count render calls even when the section cache avoids every DOM write.
  await page.route("**/src/main.ts*", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("function render() {", `
      let previousFeed;
      function render() {
        const feed = JSON.stringify(snap);
        window.recordRender?.(feed === previousFeed);
        previousFeed = feed;
        window.renderObserved = true;
    `);
    await route.fulfill({ response, body });
  });
  await page.goto(popupUrl);
  await page.locator("#app .v-hd").waitFor();
  await page.evaluate(() => document.fonts.ready);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () => Object.fromEntries(
    (await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value])
  );
  await page.evaluate(() => {
    if (!window.renderObserved) throw Error("render probe missing");
    let renders = 0, unchanged = 0, mutations = 0;
    window.recordRender = same => { renders++; if (same) unchanged++; };
    const observer = new MutationObserver(records => mutations += records.length);
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    const start = performance.now();
    window.results = () => {
      const seconds = (performance.now() - start) / 1000;
      const walker = document.createTreeWalker(document);
      let nodes = 1;
      while (walker.nextNode()) nodes++;
      return { seconds, nodes, mutations, mutationsPerSecond: mutations / seconds, renders, unchanged };
    };
  });
  const before = await metrics();
  await page.waitForTimeout(30000);
  const after = await metrics();
  const result = await page.evaluate(() => window.results());
  for (const key of ["ScriptDuration", "TaskDuration", "LayoutCount", "RecalcStyleCount"]) {
    result[key] = after[key] - before[key];
  }
  console.log(result);
} finally {
  await browser?.close();
  verify("cleanup");
}
