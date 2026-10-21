/**
 * SPOILS payment rails, the pure part (client-safe: no keys, no RPC, no DB). docs/SPOILS_ECONOMY_V2.md
 * «Платёжный слой».
 *
 * Amounts. The SPOILS mint (2jWP…idos, classic SPL Token program, 6 decimals: read on mainnet 13.10)
 * counts in base units; a price is set in whole SPOILS. USD prices convert at the live Jupiter price
 * exactly like the iDos shop (lib/idos/shop-rules.ts spoilsForCents): rounded UP to a whole step of
 * 1 000 SPOILS, never below one step — so the same intent can be paid from a wallet or from the iDos
 * balance (whose offers are 1 000 and 100 000 SPOILS).
 *
 * Splits. Every SPOILS spend is divided by basis points (10 000 = 100 %). The default (pivot 21.10: no
 * season prize pool) is 100 % to the owner wallet. A split can also name any wallet (a P2P seller):
 * p2pSplits gives the seller the price minus the market fee, and the fee goes to the owner. Amounts are
 * floor(total × bps / 10 000); the rounding remainder (a few base units at most) goes to the owner
 * split, else to the first one, so the parts always sum to the total exactly.
 */

import { MARKET } from "@extract/shared";

export const SPOILS_DECIMALS = 6;
export const SPOILS_BASE = 1_000_000n;
/** Whole SPOILS of the smallest USD-priced step (the iDos shop's pay_1k offer). */
export const SPOILS_PRICE_STEP = 1_000;
/** Total supply (1e9 SPOILS): nothing can cost more. */
export const SPOILS_MAX_WHOLE = 1_000_000_000;
export const PAY_MEMO_PREFIX = "spoils:pay:";
export const BPS_TOTAL = 10_000;
/** A transaction holds two instructions per split plus the memo: keep it far below the size limit. */
export const MAX_SPLITS = 4;
/**
 * P2P market fee (docs/SPOILS_ECONOMY_V2.md «Цифры»: 5 %, to the owner): the rules book's
 * ITEM_SINKS.MARKET_FEE (loot v2, WP-3: one number, MARKET.FEE_BPS reads it).
 */
export const P2P_FEE_BPS: number = MARKET.FEE_BPS;

/** Who receives a split: the owner wallet (from env) or a named wallet (a P2P seller). */
export type SplitTo = "owner" | { wallet: string; role?: string };

export interface SplitSpec {
  to: SplitTo;
  bps: number;
}

/** Everything to the owner wallet (pivot 21.10: the 50 % season pool share is gone). */
export const DEFAULT_SPLITS: readonly SplitSpec[] = [{ to: "owner", bps: BPS_TOTAL }];

/** Buyer → seller (price − fee) + the fee to the owner. */
export function p2pSplits(sellerWallet: string, feeBps: number = P2P_FEE_BPS): SplitSpec[] {
  return [
    { to: { wallet: sellerWallet, role: "seller" }, bps: BPS_TOTAL - feeBps },
    { to: "owner", bps: feeBps },
  ];
}

/**
 * The kind of a stored split. `pool` exists only on intents created before 21.10 (the season pool share):
 * such a split is still paid to the wallet fixed at creation and recorded like any other.
 */
export type SplitKind = "owner" | "pool" | "recipient";

export function splitKind(to: SplitTo): SplitKind {
  return to === "owner" ? "owner" : "recipient";
}

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function isBase58Address(s: unknown): s is string {
  return typeof s === "string" && BASE58_RE.test(s);
}

/** Null when the splits are usable, else why not. Zero-bps parts are refused (nothing to send). */
export function validateSplits(specs: readonly SplitSpec[]): string | null {
  if (!Array.isArray(specs) || specs.length === 0) return "no splits";
  if (specs.length > MAX_SPLITS) return `at most ${MAX_SPLITS} splits`;
  let sum = 0;
  const seen = new Set<string>();
  for (const s of specs) {
    if (!Number.isInteger(s.bps) || s.bps <= 0 || s.bps > BPS_TOTAL) return "every split needs 1..10000 bps";
    sum += s.bps;
    const key = typeof s.to === "string" ? s.to : s.to?.wallet;
    if (typeof s.to !== "string" && !isBase58Address(s.to?.wallet)) return "a recipient wallet is not a Solana address";
    if (typeof s.to === "string" && s.to !== "owner") return "unknown split target";
    if (seen.has(key!)) return "the same receiver twice";
    seen.add(key!);
  }
  if (sum !== BPS_TOTAL) return `splits sum to ${sum} bps, not ${BPS_TOTAL}`;
  return null;
}

/**
 * Base-unit amount of every split of `totalBase` (same order as `specs`): floor of the share, the
 * remainder added to the owner split (else the first). Throws on invalid splits.
 */
export function splitAmounts(totalBase: bigint, specs: readonly SplitSpec[]): bigint[] {
  const bad = validateSplits(specs);
  if (bad) throw new Error(`spoils-pay: ${bad}`);
  if (totalBase <= 0n) throw new Error("spoils-pay: amount must be positive");
  const out = specs.map((s) => (totalBase * BigInt(s.bps)) / BigInt(BPS_TOTAL));
  const rest = totalBase - out.reduce((a, b) => a + b, 0n);
  const i = Math.max(0, specs.findIndex((s) => s.to === "owner"));
  out[i] = out[i]! + rest;
  if (out.some((a) => a <= 0n)) throw new Error("spoils-pay: the amount is too small for these splits");
  return out;
}

/**
 * US cents → whole SPOILS at `usdPerSpoils`, rounded UP to a multiple of 1 000 and never below 1 000
 * (the iDos shop's rule, without its $1 product cap). Null without a usable price or above the supply.
 * The epsilon keeps an exact multiple (13 000.000000001 from float division) from jumping a step.
 */
export function usdCentsToSpoils(cents: number, usdPerSpoils: number): number | null {
  if (!(usdPerSpoils > 0) || !Number.isFinite(usdPerSpoils) || !Number.isFinite(cents) || !(cents > 0)) return null;
  const raw = cents / 100 / usdPerSpoils;
  const steps = Math.max(1, Math.ceil(raw / SPOILS_PRICE_STEP - 1e-9));
  const amount = steps * SPOILS_PRICE_STEP;
  return Number.isSafeInteger(amount) && amount <= SPOILS_MAX_WHOLE ? amount : null;
}

export function isWholeSpoils(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= SPOILS_MAX_WHOLE;
}

export function spoilsToBase(whole: number): bigint {
  return BigInt(whole) * SPOILS_BASE;
}

/** "1234.5" from base units (trailing zeros trimmed). */
export function formatBase(base: bigint | string | number): string {
  const v = BigInt(base);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const frac = (a % SPOILS_BASE).toString().padStart(SPOILS_DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / SPOILS_BASE}${frac ? "." + frac : ""}`;
}

export function payMemo(intentId: string): string {
  return `${PAY_MEMO_PREFIX}${intentId}`;
}

/** Reasons are short machine names chosen by the calling feature ("store", "p2p", "guild_design"). */
export const REASON_RE = /^[a-z][a-z0-9_:.-]{1,47}$/;
/** refId: the caller's unique key of the thing being bought (one intent per (reason, refId)). */
export const REF_ID_RE = /^[A-Za-z0-9_:.-]{1,96}$/;
export const SEASON_ID_RE = /^[a-z0-9_-]{1,32}$/i;
