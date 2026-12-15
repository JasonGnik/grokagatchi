import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspectLcd, screens, sweep } from "./lcd.mjs";

test("small window cases use synthetic names and exercise all grid sizes", () => {
  const cases = screens(Date.now());
  assert.deepEqual(cases.map(s => s.page + s.count), [
    "main0", "main1", "main5", "main8", "sleeping1", "sleeping5", "sleeping8",
    "friends1", "settings8", "login1", "bot1", "detail1",
  ]);
  for (const { agents, count } of cases) {
    assert.equal(new Set(agents.map(a => a.bot)).size, count);
    assert.ok(agents.every(a => /^Bot [A-H]$/.test(a.bot)));
  }
});

test("Plex weights have local font files and block during load", () => {
  const src = new URL("../../../app/src/", import.meta.url);
  const css = readFileSync(new URL("app.css", src), "utf8");
  for (const [weight, name] of [[400, "Regular"], [600, "SemiBold"]]) {
    const path = "fonts/IBMPlexMono-" + name + ".ttf";
    const face = css.match(/@font-face\s*\{[^}]+\}/g).find(rule => rule.includes(path));
    assert.match(face, /font-family:\s*"IBM Plex Mono"/);
    assert.ok(face.includes("font-weight: " + weight));
    assert.match(face, /font-display:\s*block/);
    assert.equal(readFileSync(new URL(path, src)).readUInt32BE(), 0x10000);
  }
});

function fakeLcd(t) {
  t.after(() => {
    for (const key of ["NodeFilter", "Node", "getComputedStyle", "document", "CSSFontFaceRule"]) delete globalThis[key];
  });
  const element = (text, left) => ({
    tagName: "SPAN", textContent: text, getAttribute: () => "", contains: () => false,
    getBoundingClientRect: () => ({ left, top: 0, right: left + 10, bottom: 10 }),
    checkVisibility: () => true, getClientRects: () => [{}], closest: () => null, childNodes: [],
  });
  const a = element("A", 0), b = element("B", 10), sprite = element("pet", 20);
  const lcd = {
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 156, bottom: 159.6, width: 156, height: 159.6 }),
    querySelector: () => null, querySelectorAll: selector => selector.includes("svg") ? [sprite] : [],
  };
  globalThis.NodeFilter = { SHOW_TEXT: 4 };
  globalThis.Node = { TEXT_NODE: 3 };
  globalThis.getComputedStyle = () => ({});
  globalThis.document = {
    querySelector: () => lcd,
    createRange: () => ({ selectNodeContents() {}, getClientRects: () => [{ top: 0, width: 4 }, { top: 8, width: 4 }] }),
    createTreeWalker() {
      const nodes = [a, b].map(parentElement => ({ parentElement, textContent: parentElement.textContent }));
      return { nextNode() { return this.currentNode = nodes.shift(); } };
    },
  };
  return { a, b };
}

test("system availability cannot substitute for a loaded, bundled font", async t => {
  fakeLcd(t);
  globalThis.getComputedStyle = () => ({ fontFamily: 'Test, monospace', fontWeight: "400" });
  globalThis.CSSFontFaceRule = class {
    constructor(fontFamily, fontWeight = "400") {
      this.style = { fontFamily, fontWeight, getPropertyValue: () => "url(/src/fonts/test.ttf)" };
    }
  };
  const cssRules = [new CSSFontFaceRule("IBM Plex Mono"), new CSSFontFaceRule("IBM Plex Mono", "600")];
  document.styleSheets = [{ cssRules }];
  document.fonts = {
    check: () => true,
    load: async spec => [{ family: spec.split('"')[1], status: "loaded" }],
  };
  assert.match((await inspectLcd(true)).join(), /Missing bundled font .*"test"/);
  cssRules.push(new CSSFontFaceRule("Test"));
  assert.deepEqual(await inspectLcd(true), []);
  document.fonts.load = async () => [];
  assert.match((await inspectLcd(true)).join(), /600 16px "ibm plex mono"/);
});

test("the sweep rejects intersecting text, sprite collisions, wrap and LCD overflow", async t => {
  const { a, b } = fakeLcd(t);
  assert.deepEqual(await inspectLcd(false), []);
  b.getBoundingClientRect = () => ({ left: 9, right: 22, top: -2, bottom: 12 });
  b.closest = () => b;
  b.childNodes = [{ nodeType: 3, textContent: "two lines" }];
  const errors = (await inspectLcd(false)).join("\n");
  assert.match(errors, /Overlap .*B with SPAN\. A/);
  assert.match(errors, /Overlap .*B with .*pet/);
  assert.match(errors, /Wrapped button label/);
  assert.match(errors, /Outside LCD/);
  a.contains = node => node === b;
  assert.doesNotMatch((await inspectLcd(false)).join("\n"), /B with SPAN\. A/);
});

test("sweep closes its own context even when opening the probe fails", async () => {
  let closed = false;
  const browser = {
    async newContext() {
      return {
        async newPage() { throw new Error("probe failed"); },
        async close() { closed = true; },
      };
    },
  };
  const page = { context: () => ({ browser: () => browser }) };
  await assert.rejects(sweep({ page }, "fonts-bundled"), /probe failed/);
  assert.equal(closed, true);
});

test("a Friends teaser reports missing Sign in elements without crashing", async t => {
  const { a } = fakeLcd(t);
  const lcd = document.querySelector(".lcd");
  lcd.querySelector = selector => selector === ".sf-login" ? a : null;
  const errors = await inspectLcd(false);
  for (const selector of [".sf-avatar", ".sf-identity svg", ".sf-login[data-social=login] svg", ".sf-login[data-social=login] svg + span"]) {
    assert.ok(errors.includes("Missing login element " + selector));
  }
});
