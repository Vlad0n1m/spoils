/**
 * The What-if calculator's token price line (Vlad 14.10): roughly how much the SPOILS curve price
 * would move if N players each bought a season pass with fresh SOL. Method (also on the page under
 * "How does the calculator work?"):
 *
 *  1. SOL/USD from Jupiter's price API; N × pass price → a SOL amount.
 *  2. Jupiter swap quotes SOL → SPOILS for 1 pass (the reference) and for each N: the average price
 *     paid is SOL in / SPOILS out.
 *  3. r = average price for N / average price for 1 pass. On a constant-product curve the price after
 *     the buy is about r² × the price before, so the estimate is r² − 1. The real Meteora curve is
 *     piecewise, so this is an approximation.
 *  4. Assumes every pass is a fresh SOL buy and nobody sells meanwhile; fees (3.95%) are inside the
 *     quotes. A quote Jupiter cannot route, or an estimate above MAX_MULTIPLE × (the buy would fill the
 *     curve and the token would graduate to a DEX pool, where this model no longer holds), gives null.
 *
 * One refresh per CACHE_MS per process, quotes one after another; a failed refresh keeps the last good
 * estimate.
 */
import { SEASON } from "@extract/shared";
import { spoilsMint } from "../idos/token-price";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const CACHE_MS = 10 * 60_000;
export const CURVE_STEPS = [100, 500, 1_000, 10_000] as const;
/** Above this price multiple the constant-product model is meaningless (the curve fills first). */
const MAX_MULTIPLE = 10;

export interface CurveEstimateDto {
  /** ms epoch of the quotes; null when none could be made yet. */
  at: number | null;
  solUsd: number | null;
  passUsd: number;
  /** Per step: the estimated price change in % (25 = +25%), null when Jupiter had no route. */
  steps: { n: number; pct: number | null }[];
}

let cache: CurveEstimateDto | null = null;
let inflight: Promise<CurveEstimateDto> | null = null;

async function getJson(url: string): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store", signal: ctrl.signal });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function quoteOut(lamports: bigint, mint: string): Promise<number | null> {
  const body = (await getJson(
    `https://lite-api.jup.ag/swap/v1/quote?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${lamports}&slippageBps=5000`,
  )) as { outAmount?: string } | null;
  const out = Number(body?.outAmount);
  return Number.isFinite(out) && out > 0 ? out : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function refresh(): Promise<CurveEstimateDto> {
  const passUsd = SEASON.PASS_USD_CENTS / 100;
  const mint = spoilsMint();
  const price = (await getJson(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT}`)) as Record<string, { usdPrice?: number }> | null;
  const solUsd = Number(price?.[SOL_MINT]?.usdPrice);
  if (!Number.isFinite(solUsd) || solUsd <= 0) throw new Error("no SOL price");
  const lamportsFor = (n: number) => BigInt(Math.round(((n * passUsd) / solUsd) * 1e9));
  const ref = await quoteOut(lamportsFor(1), mint);
  if (ref === null) throw new Error("no reference quote");
  const refAvg = Number(lamportsFor(1)) / ref;
  const steps: CurveEstimateDto["steps"] = [];
  for (const n of CURVE_STEPS) {
    await sleep(400);
    const out = await quoteOut(lamportsFor(n), mint);
    if (out === null) {
      steps.push({ n, pct: null });
      continue;
    }
    const r = Number(lamportsFor(n)) / out / refAvg;
    steps.push({ n, pct: r * r > MAX_MULTIPLE ? null : Math.max(0, (r * r - 1) * 100) });
  }
  return { at: Date.now(), solUsd, passUsd, steps };
}

export async function curveEstimate(): Promise<CurveEstimateDto> {
  if (cache?.at && Date.now() - cache.at < CACHE_MS) return cache;
  inflight ??= refresh()
    .then((d) => (cache = d))
    .catch(() => cache ?? { at: null, solUsd: null, passUsd: SEASON.PASS_USD_CENTS / 100, steps: CURVE_STEPS.map((n) => ({ n, pct: null })) })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
