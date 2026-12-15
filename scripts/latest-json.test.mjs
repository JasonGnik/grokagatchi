import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { latest } from "./latest-json.mjs";

test("manifest selects NSIS and both Mac architectures and requires signed pairs", t => {
  const root = mkdtempSync(join(tmpdir(), "latest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    "darwin-aarch64": "Grokagatchi_1.2.3_aarch64.app.tar.gz",
    "darwin-x86_64": "Grokagatchi_1.2.3_x86_64.app.tar.gz",
    "windows-x86_64": "Grokagatchi_1.2.3_x64-setup.exe",
    "linux-x86_64": "Grokagatchi_1.2.3_amd64.AppImage",
  };
  const generate = () => latest(root, "1.2.3", "v1.2.3");
  writeFileSync(join(root, "installer.msi"), "msi");
  for (const [key, name] of Object.entries(files)) {
    assert.throws(generate, new RegExp(key));
    mkdirSync(join(root, key));
    const path = join(root, key, name);
    writeFileSync(path, "installer");
    assert.throws(generate, /ENOENT/);
    writeFileSync(path + ".sig", "\n");
    assert.throws(generate, /Empty signature/);
    writeFileSync(path + ".sig", key + "\n");
  }
  generate();
  const data = JSON.parse(readFileSync(join(root, "latest.json")));
  assert.equal(data.version, "1.2.3");
  assert.ok(Date.parse(data.pub_date));
  assert.deepEqual(Object.keys(data.platforms), Object.keys(files));
  for (const [key, name] of Object.entries(files)) {
    assert.deepEqual(data.platforms[key], { signature: key,
      url: "https://github.com/JasonGnik/grokagatchi/releases/download/v1.2.3/" + name });
  }
});
