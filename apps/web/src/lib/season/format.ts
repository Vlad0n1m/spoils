/** Display helpers of the season views (server and client). */

/** "12d 4h left" / "3h 20m left" / "5m left" / "ended". */
export function timeLeftText(ms: number): string {
  if (ms <= 0) return "ended";
  const d = Math.floor(ms / 86_400_000);
  const h = Math.floor((ms % 86_400_000) / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return d > 0 ? `${d}d ${h}h left` : h > 0 ? `${h}h ${m}m left` : `${Math.max(1, m)}m left`;
}

/** "12:04:09:33" style countdown parts (days, hours, minutes, seconds), all ≥ 0. */
export function countdownParts(ms: number): { d: number; h: number; m: number; s: number } {
  const t = Math.max(0, Math.floor(ms / 1000));
  return { d: Math.floor(t / 86_400), h: Math.floor((t % 86_400) / 3_600), m: Math.floor((t % 3_600) / 60), s: t % 60 };
}

/** Whole SPOILS (decimal string) → "1,250,000". */
export function spoilsText(v: string | number): string {
  const x = Number(v);
  return Number.isFinite(x) ? x.toLocaleString("en-US", { maximumFractionDigits: 0 }) : "0";
}

/**
 * The /season pool block's heading from the pool's share of every spend (spoils-pay DEFAULT_SPLITS, the DTO's
 * `rules.poolSpendPct`): "Half of every spend" while the pool takes half, else "40% of every spend" — never a word
 * the split no longer says.
 */
export function spendShareHeading(pct: number): string {
  const p = Math.round(pct * 10) / 10;
  if (p === 50) return "Half of every spend";
  return `${p.toLocaleString("en-US")}% of every spend`;
}
