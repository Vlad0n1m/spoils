/**
 * The SPOILS price straight from its Meteora Dynamic Bonding Curve pool (loot v2, docs/HEX_WORLD.md §10.14: "on-chain
 * sqrtPrice пула DBC, запасной — Jupiter"). One getAccountInfo of the pool:
 *
 *  - the account must be owned by the DBC program and carry the Anchor discriminator of `VirtualPool`
 *    (sha256("account:VirtualPool")[0..8]), and its base mint must be the SPOILS mint;
 *  - layout (PoolState, #[repr(C)] zero-copy, 416 bytes after the 8-byte discriminator; checked 14.10 against
 *    MeteoraAg/dynamic-bonding-curve state/virtual_pool.rs and the SDK decode of the live pool): base_mint at 136,
 *    sqrt_price (u128 LE, Q64.64) at 280, is_migrated (u8) at 305;
 *  - price in quote per base atom = (sqrt_price / 2^64)², so SOL per SPOILS = that × 10^(SPOILS decimals − SOL
 *    decimals); the quote of the SPOILS curve is SOL (its immutable config 9oUAAr…, read 14.10), whose USD price
 *    comes from Jupiter — SOL's price is not something a SPOILS trader can move;
 *  - a migrated pool (the curve completed, trading moved to the DEX pool) gives no price here: the caller falls
 *    back to Jupiter, which then prices SPOILS on the DEX pool.
 *
 * Pure decode and math are exported for tests; `fetchDbcUsd` never throws (null on any failure).
 */
import { createHash } from "node:crypto";
import bs58 from "bs58";

export const DBC_PROGRAM = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
/** The SPOILS DBC pool on mainnet (also lib/season/curve-estimate.ts). SPOILS_DBC_POOL overrides it. */
export const DEFAULT_SPOILS_DBC_POOL = "2cbSjdc8HhKViWwnVoaApFAUUEwuKDA7h3UQsAGohJ7J";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const SOL_DECIMALS = 9;

/** Byte offsets in the VirtualPool account (discriminator included). */
export const DBC_LAYOUT = { DISCRIMINATOR: 0, BASE_MINT: 136, SQRT_PRICE: 280, IS_MIGRATED: 305, SIZE: 8 + 416 } as const;
export const VIRTUAL_POOL_DISCRIMINATOR: Uint8Array = createHash("sha256").update("account:VirtualPool").digest().subarray(0, 8);

const B58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The pool address from SPOILS_DBC_POOL (a malformed value falls back to the default). */
export function dbcPoolAddress(env: string | undefined = process.env.SPOILS_DBC_POOL): string {
  const v = env?.trim();
  return v && B58_RE.test(v) ? v : DEFAULT_SPOILS_DBC_POOL;
}

export interface DbcPoolState {
  baseMint: string;
  /** Q64.64 square root of the price in quote atoms per base atom. */
  sqrtPrice: bigint;
  migrated: boolean;
}

function readU(buf: Uint8Array, off: number, bytes: number): bigint {
  let x = 0n;
  for (let k = bytes - 1; k >= 0; k--) x = (x << 8n) | BigInt(buf[off + k]!);
  return x;
}

/** Decodes a VirtualPool account's data; null when it is not one (size or discriminator). */
export function decodeDbcPool(data: Uint8Array): DbcPoolState | null {
  if (data.length < DBC_LAYOUT.SIZE) return null;
  for (let i = 0; i < 8; i++) if (data[i] !== VIRTUAL_POOL_DISCRIMINATOR[i]) return null;
  return {
    baseMint: bs58.encode(data.subarray(DBC_LAYOUT.BASE_MINT, DBC_LAYOUT.BASE_MINT + 32)),
    sqrtPrice: readU(data, DBC_LAYOUT.SQRT_PRICE, 16),
    migrated: data[DBC_LAYOUT.IS_MIGRATED] !== 0,
  };
}

/** Quote per whole base token from a Q64.64 sqrt price (the SDK's getPriceFromSqrtPrice). */
export function priceFromSqrt(sqrtPrice: bigint, baseDecimals: number, quoteDecimals: number): number {
  if (sqrtPrice <= 0n) return 0;
  // Split the Q64.64 value so the float keeps its precision for small prices.
  const whole = Number(sqrtPrice >> 64n);
  const frac = Number(sqrtPrice & ((1n << 64n) - 1n)) / 2 ** 64;
  const s = whole + frac;
  return s * s * 10 ** (baseDecimals - quoteDecimals);
}

export interface DbcPriceOptions {
  rpcUrl: string;
  /** The SPOILS mint the pool must trade. */
  mint: string;
  decimals: number;
  pool?: string;
  /** USD per SOL (Jupiter in production). */
  solUsd: () => Promise<number | null>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** USD per SPOILS from the DBC pool, or null (RPC failure, not the pool, wrong mint, migrated, no SOL price). */
export async function fetchDbcUsd(o: DbcPriceOptions): Promise<number | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs ?? 5000);
  try {
    const res = await (o.fetchImpl ?? fetch)(o.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [o.pool ?? dbcPoolAddress(), { encoding: "base64", commitment: "confirmed" }] }),
      redirect: "error",
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { result?: { value?: { owner?: string; data?: [string, string] } | null } } | null;
    const v = body?.result?.value;
    if (!v || v.owner !== DBC_PROGRAM || typeof v.data?.[0] !== "string") return null;
    const pool = decodeDbcPool(Buffer.from(v.data[0], "base64"));
    if (!pool || pool.migrated || pool.baseMint !== o.mint) return null;
    const solPerSpoils = priceFromSqrt(pool.sqrtPrice, o.decimals, SOL_DECIMALS);
    const sol = await o.solUsd();
    if (sol === null || !(sol > 0) || !Number.isFinite(sol)) return null;
    const usd = solPerSpoils * sol;
    return Number.isFinite(usd) && usd > 0 ? usd : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
