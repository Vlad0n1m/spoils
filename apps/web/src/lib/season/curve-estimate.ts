/**
 * The What-if calculator's token price line (Vlad 14.10): roughly how much the SPOILS price would move
 * if N players each bought a season pass with fresh SOL. Method (also on the page under "How does the
 * calculator work?"):
 *
 *  1. SOL/USD from Jupiter's price API; N × pass price → SOL in; the trade fee (TRADE_FEE) is taken
 *     off the input, the rest buys SPOILS.
 *  2. Bonding curve (exact): SPOILS sits on a Meteora Dynamic Bonding Curve with ONE liquidity segment
 *     (config 9oUAAr…, read 14.10). On that segment buying quote moves the Q64.64 square-root price as
 *     sqrtP' = sqrtP + quoteIn · 2^128 / L — the pool's live sqrtPrice is read from chain.
 *  3. Migration: the curve completes at MIG_SQRT (after MIG_QUOTE lamports in the curve). Then the
 *     curve's quote (minus the 0.2% migration fee) and MIG_BASE SPOILS seed a DEX pool (DAMM v2) at the
 *     migration price, modelled as a full-range constant-product pool: price' = price · ((x+Δ)/x)².
 *     The step also says after how many passes the token would graduate.
 *  4. Assumes every pass is a fresh SOL buy and nobody sells meanwhile.
 *
 * If the chain read fails or the pool has already migrated, it falls back to Jupiter quotes (average
 * price for N vs for 1 pass, squared). One refresh per CACHE_MS per process; a failed refresh keeps the
 * last good estimate.
 */
import { SEASON } from "@extract/shared";
import { spoilsMint } from "../idos/token-price";
import { payRpcUrl } from "../spoils-pay/config";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const CACHE_MS = 10 * 60_000;
export const CURVE_STEPS = [100, 500, 1_000, 10_000] as const;

/** The SPOILS DBC pool and its (immutable) config 9oUAAr3cSb3dd5dPw7CXBnrzijobaLGCyJTNvcGkNF6v. */
const POOL = "2cbSjdc8HhKViWwnVoaApFAUUEwuKDA7h3UQsAGohJ7J";
const L = 109229166465716155545943430087873n;
const MIG_SQRT = 368934881474191028n;
const MIG_QUOTE = 85_994_066_487n; // lamports in the curve at migration
const MIG_BASE = 214_985_168_719_303n; // SPOILS base units moved into the DEX pool
const MIG_LIQ_FEE = 0.002; // protocolLiquidityMigrationFeeBps 20
/** iDos lists 3.95% on any trade of the token (curve and DEX). */
const TRADE_FEE = 0.0395;
/** Byte offsets in the VirtualPool account (found 14.10 against the SDK decode). */
const OFF_QUOTE_RESERVE = 240;
const OFF_SQRT_PRICE = 280;
const OFF_IS_MIGRATED = 305;
const Q64 = 2 ** 64;

export interface CurveEstimateDto {
  /** ms epoch of the estimate; null when none could be made yet. */
  at: number | null;
  solUsd: number | null;
  passUsd: number;
  /** Bonding curve filled, 0–100 (null when unknown). */
  curveProgress: number | null;
  /** Passes after which the token graduates to a DEX pool (null when unknown / already migrated). */
  passesToDex: number | null;
  steps: { n: number; pct: number | null }[];
}

let cache: CurveEstimateDto | null = null;
let inflight: Promise<CurveEstimateDto> | null = null;

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { Accept: "application/json", "Content-Type": "application/json" }, cache: "no-store", signal: ctrl.signal, ...init });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function readU(buf: Buffer, off: number, bytes: number): bigint {
  let x = 0n;
  for (let k = bytes - 1; k >= 0; k--) x = (x << 8n) | BigInt(buf[off + k]!);
  return x;
}

async function readPool(): Promise<{ sqrt: bigint; quote: bigint; migrated: boolean } | null> {
  const body = (await getJson(payRpcUrl(), {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [POOL, { encoding: "base64", commitment: "confirmed" }] }),
  })) as { result?: { value?: { data?: [string, string] } | null } } | null;
  const b64 = body?.result?.value?.data?.[0];
  if (!b64) return null;
  const buf = Buffer.from(b64, "base64");
  if (buf.length < OFF_IS_MIGRATED + 1) return null;
  const sqrt = readU(buf, OFF_SQRT_PRICE, 16);
  const quote = readU(buf, OFF_QUOTE_RESERVE, 8);
  // Sanity: the live price must sit on the single curve segment below migration.
  if (sqrt <= 0n || sqrt > MIG_SQRT || quote > MIG_QUOTE * 2n) return null;
  return { sqrt, quote, migrated: buf[OFF_IS_MIGRATED] !== 0 };
}

/** Price multiple after spending `lamportsIn` (before fee) from the live curve state; exact on the curve, CP on the DEX. */
export function curveMultiple(sqrtNow: bigint, lamportsIn: number): number {
  const eff = lamportsIn * (1 - TRADE_FEE);
  const toMig = (Number(L) * Number(MIG_SQRT - sqrtNow)) / 2 ** 128;
  const s0 = Number(sqrtNow) / Q64;
  if (eff <= toMig) {
    const s1 = s0 + (eff * 2 ** 128) / Number(L) / Q64;
    return (s1 / s0) ** 2;
  }
  const x = Number(MIG_QUOTE) * (1 - MIG_LIQ_FEE);
  const rest = eff - toMig;
  const sMig = Number(MIG_SQRT) / Q64;
  return (sMig / s0) ** 2 * ((x + rest) / x) ** 2;
}

/** Lamports (before fee) that fill the curve from `sqrtNow`. */
export function lamportsToDex(sqrtNow: bigint): number {
  return (Number(L) * Number(MIG_SQRT - sqrtNow)) / 2 ** 128 / (1 - TRADE_FEE);
}

async function jupiterSteps(lamportsFor: (n: number) => bigint, mint: string): Promise<CurveEstimateDto["steps"]> {
  const quoteOut = async (lamports: bigint) => {
    const body = (await getJson(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${SOL_MINT}&outputMint=${mint}&amount=${lamports}&slippageBps=5000`)) as {
      outAmount?: string;
    } | null;
    const out = Number(body?.outAmount);
    return Number.isFinite(out) && out > 0 ? out : null;
  };
  const ref = await quoteOut(lamportsFor(1));
  if (ref === null) throw new Error("no reference quote");
  const refAvg = Number(lamportsFor(1)) / ref;
  const steps: CurveEstimateDto["steps"] = [];
  for (const n of CURVE_STEPS) {
    await new Promise((r) => setTimeout(r, 400));
    const out = await quoteOut(lamportsFor(n));
    const r = out === null ? null : Number(lamportsFor(n)) / out / refAvg;
    steps.push({ n, pct: r === null ? null : Math.max(0, (r * r - 1) * 100) });
  }
  return steps;
}

async function refresh(): Promise<CurveEstimateDto> {
  const passUsd = SEASON.PASS_USD_CENTS / 100;
  const price = (await getJson(`https://lite-api.jup.ag/price/v3?ids=${SOL_MINT}`)) as Record<string, { usdPrice?: number }> | null;
  const solUsd = Number(price?.[SOL_MINT]?.usdPrice);
  if (!Number.isFinite(solUsd) || solUsd <= 0) throw new Error("no SOL price");
  const lamportsFor = (n: number) => BigInt(Math.round(((n * passUsd) / solUsd) * 1e9));

  const pool = await readPool();
  if (pool && !pool.migrated) {
    const steps = CURVE_STEPS.map((n) => ({ n, pct: Math.max(0, (curveMultiple(pool.sqrt, Number(lamportsFor(n))) - 1) * 100) }));
    const passesToDex = Math.ceil(lamportsToDex(pool.sqrt) / 1e9 / (passUsd / solUsd));
    return { at: Date.now(), solUsd, passUsd, curveProgress: Math.min(100, (Number(pool.quote) / Number(MIG_QUOTE)) * 100), passesToDex, steps };
  }
  const steps = await jupiterSteps(lamportsFor, spoilsMint());
  return { at: Date.now(), solUsd, passUsd, curveProgress: pool?.migrated ? 100 : null, passesToDex: null, steps };
}

export async function curveEstimate(): Promise<CurveEstimateDto> {
  if (cache?.at && Date.now() - cache.at < CACHE_MS) return cache;
  inflight ??= refresh()
    .then((d) => (cache = d))
    .catch(
      () =>
        cache ?? { at: null, solUsd: null, passUsd: SEASON.PASS_USD_CENTS / 100, curveProgress: null, passesToDex: null, steps: CURVE_STEPS.map((n) => ({ n, pct: null })) },
    )
    .finally(() => {
      inflight = null;
    });
  return inflight;
}
