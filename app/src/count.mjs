/** Compact a token count. Under 10,000 stays a whole number. Under a million is thousands. The rest is millions to one decimal. */
export function formatCount(n) {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const rounded = Math.round(n);
  if (rounded < 10000) return String(rounded);
  if (rounded < 1_000_000) return `${Math.round(rounded / 1000)}k`;
  const millions = Math.round(rounded / 100_000) / 10;
  return `${millions}M`;
}
