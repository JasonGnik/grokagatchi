export function alertFrame({ main, area }) {
  const right = area.x + area.width;
  const clampX = x => Math.max(area.x, Math.min(x, right - 180));
  const clampY = y => Math.max(area.y, Math.min(y, area.y + area.height - 54));
  if (!main) return { x: clampX(right - 196), y: clampY(area.y + 16), side: null };

  const center = main.x + main.width / 2;
  const shoulder = main.y + main.height * .22;
  const y = clampY(shoulder - 54);
  const offset = Math.min(16, Math.max(0, (y + 54 - shoulder) / 2)) - 2;
  const side = center + offset + 180 <= right || right - center >= center - area.x ? "right" : "left";
  const x = clampX(side === "right" ? center + offset : center - offset - 180);
  return { x, y, side };
}
