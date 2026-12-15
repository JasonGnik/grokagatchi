import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const { values: { target, profile, from } } = parseArgs({ options: {
  target: { type: "string" }, profile: { type: "string", default: "release" }, from: { type: "string" },
} });
const triple = target ?? (await run("rustc", ["-vV"])).stdout.match(/^host: (\S+)/m)?.[1];
if (!triple || !/^[\w.]+(?:-[\w.]+)+$/.test(triple)) throw Error("Invalid target triple");
if (!["debug", "release"].includes(profile)) throw Error("Expected --profile release|debug");
const ext = triple.includes("-windows-") ? ".exe" : "";
if (!from) {
  await run("cargo", ["build", ...(profile === "release" ? ["--release"] : []),
    "--locked", "-p", "codex-live-server", "--target", triple], { cwd: root, maxBuffer: 16 * 1024 * 1024 });
}
const dir = resolve(root, "app/src-tauri/binaries");
mkdirSync(dir, { recursive: true });
const dest = resolve(dir, "codex-live-server-" + triple + ext);
copyFileSync(from ?? resolve(root, process.env.CARGO_TARGET_DIR || "target", triple, profile, "codex-live-server" + ext), dest);
chmodSync(dest, 0o755);
