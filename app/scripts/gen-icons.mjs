// Writes icon SVGs from sprites.json; see README "Icons" for the PNG/ICNS conversion.
import { readFileSync, writeFileSync } from "node:fs";

const spec = JSON.parse(readFileSync(new URL("../src/sprites.json", import.meta.url)));
const dir = new URL("../src-tauri/icons/", import.meta.url);

function cells(bot, fill) {
  const rows = [...bot.body, ...bot.legs_a];
  let out = "";
  const eye = new Set(bot.eyes.flatMap(([x, y]) => [`${x},${y}`, `${x + 1},${y}`, `${x},${y + 1}`]));
  rows.forEach((row, y) =>
    [...row].forEach((ch, x) => {
      if (ch === ".") return;
      const color = fill(ch, eye.has(`${x},${y}`));
      if (color) out += `<rect x="${x}" y="${y}" width="1" height="1" fill="${color}"/>`;
    }),
  );
  return out;
}

const dyson = spec.bots.dyson;
const app = cells(dyson, (ch, isEye) => {
  if (isEye) return spec.palette.W;
  if (ch === "B") return dyson.color;
  if (ch === "D") return dyson.dark;
  return spec.palette[ch] ?? null;
});
writeFileSync(
  new URL("app-icon.svg", dir),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-3 -3 18 18" width="1024" height="1024" shape-rendering="crispEdges">` +
    `<rect x="-3" y="-3" width="18" height="18" rx="3" fill="#0c0c0c"/>${app}</svg>\n`,
);

// macOS template image: black silhouette, eyes cut out; the OS tints it for light/dark menu bars.
const career = spec.bots.career;
const tray = cells(career, (ch, isEye) => (isEye ? null : "#000"));
writeFileSync(
  new URL("tray-template.svg", dir),
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12" width="36" height="36" shape-rendering="crispEdges">${tray}</svg>\n`,
);
