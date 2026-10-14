/** Display helpers of the season views (server and client). */
import { BPS_TOTAL, DEFAULT_SPLITS } from "../spoils-pay/rules";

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
 * The pool's share of every SPOILS spend in percent — spoils-pay DEFAULT_SPLITS, the pool line (what the season DTO's
 * `rules.poolSpendPct` carries; the client's fallback before the DTO arrives).
 */
export function poolSpendPct(): number {
  return Math.round((DEFAULT_SPLITS.filter((x) => x.to === "pool").reduce((n, x) => n + x.bps, 0) * 100) / BPS_TOTAL);
}

/** The pool's share as a word: "Half" while the pool takes half, else "40%" — never a word the split no longer says. */
export function spendShareWord(pct: number): string {
  const p = Math.round(pct * 10) / 10;
  return p === 50 ? "Half" : `${p.toLocaleString("en-US")}%`;
}

/** The /season pool block's heading: "Half of every spend" / "40% of every spend" (spendShareWord). */
export function spendShareHeading(pct: number): string {
  return `${spendShareWord(pct)} of every spend`;
}
