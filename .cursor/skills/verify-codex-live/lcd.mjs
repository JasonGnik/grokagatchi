import { glanceCast } from "../../../app/scripts/glance-cast.mjs";

export function screens(now) {
  const fixture = glanceCast(now);
  const live = fixture.agents.find(a => a.id === "pet");
  const finished = fixture.agents.find(a => a.id === "gift");
  const cases = [];
  function add(page, count, sample, selector) {
    const agents = Array.from({ length: count }, (_, i) => {
      const bot = "Bot " + String.fromCharCode(65 + i);
      return { ...sample, id: String(i), bot, display_label: bot };
    });
    cases.push({ page, agents, selector, count });
  }
  for (const n of [0, 1, 5, 8]) add("main", n, live, ".vtl");
  const stamp = now - 38 * 60000;
  for (const n of [1, 5, 8]) add("sleeping", n, {
    ...finished, attention: "finished", last_activity_ms: stamp, last_activity_at: new Date(stamp).toISOString(),
  }, ".vcot");
  add("friends", 1, live, ".soon");
  add("settings", 8, live, ".set-body");
  add("login", 1, live, ".sf-login");
  add("bot", 1, live, ".ag-row");
  add("detail", 1, live, ".agent");
  return cases;
}

// Runs in an isolated Vite document so a feed tick cannot replace a fixture.
export async function renderScreen({ sample, skin, now }) {
  const { installShell } = await import("/src/shell.ts");
  const { controlContext, deviceView } = await import("/src/view.ts");
  const { applyControl, jumpPage } = await import("/src/machine.ts");
  const { page, agents, selector, count } = sample;
  installShell(document.querySelector("#device"), skin);
  const device = jumpPage(page === "login" ? "friends" : ["bot", "detail"].includes(page) ? "main" : page);
  if (page === "bot" || page === "detail") {
    Object.assign(device, { drill: "0", selected: "0", bot: agents[0].bot });
    if (page === "detail") device.panel = "agent";
  }
  const snap = { status: "live", summary: { agents, counts: { threads_total: count }, rate_limits: [], sources: [], updated_at_ms: now } };
  const input = {
    device, now, scale: 0.6, wide: false, acked: new Set(), appearance: { shell: skin, characters: {} },
    social: page === "login" ? { mode: { page: "list" }, data: { people: [] } } : undefined,
  };
  if (page === "login") {
    input.device = applyControl(device, "open", controlContext(snap, input)).device;
  }
  const { mode, sections } = deviceView(snap, input);
  const app = document.querySelector("#app");
  app.className = "screen " + mode;
  app.innerHTML = Object.entries(sections).map(([key, html]) =>
    `<div data-sec="${key}" style="display:contents">${html}</div>`).join("");
  const expected = ["main", "sleeping"].includes(page) ? count : 1;
  if (app.querySelectorAll(selector).length !== expected || (!count && !app.querySelector(".vemp"))) {
    throw new Error("Unexpected fixture " + page + count);
  }
  if (page === "login") {
    for (const part of [".sf-identity svg", ".sf-avatar", ".sf-login[data-social=login] svg + span"]) {
      if (!app.querySelector(part)) throw new Error("Missing login element " + part);
    }
  }
  app.getBoundingClientRect();
  await document.fonts.ready;
}

// Browser function. Text ranges expose line breaks, while the element box
// reflects the actual space reserved for a clipped label.
export async function inspectLcd(fonts) {
  const lcd = document.querySelector(".lcd");
  if (!lcd) return ["Missing .lcd"];
  const bounds = lcd.getBoundingClientRect();
  const errors = [];
  const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.getClientRects().length;
  const labels = new Set();
  const walker = document.createTreeWalker(lcd, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.textContent.trim() && visible(node.parentElement)) labels.add(node.parentElement);
  }
  if (!labels.size || Math.abs(bounds.width - 156) > 0.1 || Math.abs(bounds.height - 159.6) > 0.1) {
    errors.push("Missing text or wrong LCD size " + bounds.width + "x" + bounds.height);
  }
  if (fonts) {
    const clean = family => family.trim().replace(/^["']|["']$/g, "").toLowerCase();
    const generic = /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace|ui-rounded|emoji|math|fangsong)$/;
    const rules = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules])
      .filter(rule => rule instanceof CSSFontFaceRule && /url\(/.test(rule.style.getPropertyValue("src")));
    // Plex also appears in controls outside the ordinary VT323 screens.
    const families = new Map([["ibm plex mono", new Set(["400", "600"])]]);

    for (const el of labels) {
      for (const family of getComputedStyle(el).fontFamily.split(",").map(clean)) {
        if (generic.test(family)) continue;
        if (!families.has(family)) families.set(family, new Set());
        families.get(family).add(getComputedStyle(el).fontWeight);
      }
    }
    for (const [family, weights] of families) {
      for (const weight of weights) {
        const declared = rules.some(({ style }) => clean(style.fontFamily) === family &&
          (family !== "ibm plex mono" || (style.fontWeight || "400").replace("normal", "400") === weight));
        const spec = weight + ' 16px "' + family + '"';
        const loaded = await document.fonts.load(spec);
        if (!declared || !document.fonts.check(spec) || !loaded.some(face => face.status === "loaded" && clean(face.family) === family)) {
          errors.push("Missing bundled font " + spec);
        }
      }
    }
    return errors;
  }

  const sprites = [...lcd.querySelectorAll("img,canvas,svg,.spr,.ch,.pixel,.pixel-sprite,[data-sprite],.megg,.vpil,.vblk,.faces i")].filter(visible);
  const name = el => el.tagName + "." + el.getAttribute("class") + " " + el.textContent.trim().slice(0, 40);
  const boxes = [];
  for (const el of labels) {
    const box = el.getBoundingClientRect();
    if (box.left < bounds.left - .01 || box.right > bounds.right + .01 || box.top < bounds.top - .01 || box.bottom > bounds.bottom + .01) {
      errors.push("Outside LCD " + name(el));
    }
    if (el.closest("button")) {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const lines = [...range.getClientRects()].filter(r => r.width > 0);
        if (lines.some(r => Math.abs(r.top - lines[0].top) > .1)) errors.push("Wrapped button label " + name(el));
      }
    }
    const style = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && !(style.textOverflow === "ellipsis" && style.overflowX === "hidden")) {
      errors.push("Unclipped overflow " + name(el));
    }
    for (const other of [...boxes, ...sprites]) {
      if (other.contains(el) || el.contains(other)) continue;
      const b = other.getBoundingClientRect();
      if (box.left < b.right - .01 && box.right > b.left + .01 && box.top < b.bottom - .01 && box.bottom > b.top + .01) {
        errors.push("Overlap " + name(el) + " with " + name(other));
      }
    }
    boxes.push(el);
  }
  const wake = lcd.querySelector(".wake");
  const tiles = lcd.querySelectorAll(".vcot");
  if (wake ? !visible(wake) : tiles.length) errors.push("Missing wake hint");
  if (wake) {
    for (const tile of tiles) {
      if (tile.getBoundingClientRect().bottom >= wake.getBoundingClientRect().top) errors.push("No gap above wake hint");
    }
  }
  if (lcd.querySelector(".sf-login") || lcd.querySelector(".sf-identity")) {
    function requiredBox(selector) {
      const el = lcd.querySelector(selector);
      if (!el) errors.push("Missing login element " + selector);
      return el?.getBoundingClientRect();
    }
    const handle = requiredBox(".sf-avatar");
    const pet = requiredBox(".sf-identity svg");
    if (handle && pet && handle.left <= pet.right) errors.push("Sign in handle touches sprite");
    const icon = requiredBox(".sf-login[data-social=login] svg");
    const text = requiredBox(".sf-login[data-social=login] svg + span");
    if (icon && text && Math.abs(icon.top + icon.bottom - text.top - text.bottom) > 1) errors.push("Sign in icon off center");
  }
  return errors;
}

export async function sweep({ page }, id) {
  const context = await page.context().browser().newContext({
    viewport: { width: 240, height: 300 },
    deviceScaleFactor: 2,
    reducedMotion: "reduce",
  });
  const now = Date.now();
  const errors = [];
  try {
    const probe = await context.newPage();
    const url = new URL("/lcd-probe.html", page.url()).href;
    await probe.route(url, route => route.fulfill({ contentType: "text/html", body:
      '<!doctype html><html style="--ui-scale:0.6"><body data-placement="expanded" data-surface="shell"><div id="device"></div></body></html>' }));
    await probe.goto(url);
    await probe.evaluate(async () => {
      await import("/src/design/playground.css");
      await import("/src/app.css");
      await import("/src/social.css");
    });
    if (id === "fallback-font") await probe.addStyleTag({ content:
      '#app, #app * { font-family: "DejaVu Sans Mono", "Courier New", monospace !important; letter-spacing: .5px !important; }' });
    for (const skin of ["bubble", "lemon-pop"]) {
      for (const sample of screens(now)) {
        await probe.evaluate(renderScreen, { sample, skin, now });
        const issues = await probe.evaluate(inspectLcd, id === "fonts-bundled");
        for (const issue of issues) errors.push(`${skin} ${sample.page} ${sample.count}: ${issue}`);
      }
    }
    if (errors.length) throw new Error([...new Set(errors)].join("\n"));
    return id + " passed on both skins at 240x300";
  } finally {
    await context.close();
  }
}
