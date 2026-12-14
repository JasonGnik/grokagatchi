import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const platforms = {
  "darwin-aarch64": /_aarch64\.app\.tar\.gz$/,
  "darwin-x86_64": /_x86_64\.app\.tar\.gz$/,
  "windows-x86_64": /-setup\.exe$/i,
  "linux-x86_64": /\.AppImage$/,
};

export function latest(dir, version, tag) {
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) || !tag) throw Error("Expected version and tag");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  const manifest = { version, notes: "Grokagatchi " + version, pub_date: new Date().toISOString(), platforms: {} };
  for (const [platform, pattern] of Object.entries(platforms)) {
    const matches = files.filter(file => pattern.test(basename(file)));
    if (matches.length !== 1) throw Error("Expected exactly one installer for " + platform);
    const [file] = matches;
    const signature = readFileSync(file + ".sig", "utf8").trim();
    if (!signature) throw Error("Empty signature for " + platform);
    const url = "https://github.com/JasonGnik/grokagatchi/releases/download/" +
      encodeURIComponent(tag) + "/" + encodeURIComponent(basename(file));
    manifest.platforms[platform] = { signature, url };
  }
  writeFileSync(join(dir, "latest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) latest(...process.argv.slice(2));
