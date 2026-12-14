import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("copy mode stages a target-specific executable and rejects invalid arguments", async t => {
  const root = mkdtempSync(join(tmpdir(), "sidecar-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, "app/scripts/prepare-sidecar.mjs");
  mkdirSync(join(root, "app/scripts"), { recursive: true });
  copyFileSync(new URL("./prepare-sidecar.mjs", import.meta.url), script);
  const run = (...args) => promisify(execFile)(process.execPath, [script, "--from", script, ...args]);
  for (const [target, suffix] of [["x86_64-pc-windows-msvc", ".exe"], ["aarch64-apple-darwin", ""]]) {
    await run("--target", target);
    const dest = join(root, "app/src-tauri/binaries/codex-live-server-" + target + suffix);
    assert.deepEqual(readFileSync(dest), readFileSync(script));
    if (process.platform !== "win32") assert.equal(statSync(dest).mode & 0o777, 0o755);
  }
  await assert.rejects(run("--target", "../outside"), /Invalid target/);
  await assert.rejects(run("--target", "a-b-c", "--profile", "fast"), /Expected --profile/);
});
