/**
 * The SPOILS spot price the game converts USD at (loot v2, docs/HEX_WORLD.md §10.14): the DBC pool's on-chain
 * sqrtPrice (lib/spoils-pay/dbc-price.ts) with Jupiter's price API as the fallback — when the RPC fails, the
 * account is not the pool, or the curve has migrated (Jupiter then prices the DEX pool). One reading feeds both
 * the spoils-price cron's samples (price-guard.ts samplePrice) and the live spot of an intent (`spoilsSpot`, cached
 * like lib/idos/token-price.ts), so the guard compares a spot with samples of the same source.
 *
 * Env: SPOILS_DBC_POOL (default the SPOILS pool), SOLANA_MAINNET_RPC_URL (payRpcUrl), IDOS_TOKEN_MINT.
 */
import { createTokenPriceSource, fetchTokenPrice, spoilsMint, type TokenPriceSource } from "../idos/token-price";
import { payRpcUrl } from "./config";
import { SOL_MINT, dbcPoolAddress, fetchDbcUsd } from "./dbc-price";
import { SPOILS_DECIMALS } from "./rules";

export type SpotSource = "dbc" | "jupiter";

export interface SpotReading {
  usd: number;
  source: SpotSource;
}

export interface SpotDeps {
  /** The DBC reading (default: fetchDbcUsd on the mainnet RPC with SOL/USD from Jupiter). */
  dbc?: () => Promise<number | null>;
  /** The fallback (default: Jupiter's SPOILS price). */
  jupiter?: () => Promise<number | null>;
  env?: Readonly<Record<string, string | undefined>>;
}

/** The DBC pool first, Jupiter second; null when neither has a price. Never throws. */
export async function readSpoilsUsd(deps: SpotDeps = {}): Promise<SpotReading | null> {
  const env = deps.env ?? process.env;
  const mint = spoilsMint(env.IDOS_TOKEN_MINT);
  const ok = (v: number | null | undefined): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
  const dbc = await (deps.dbc ??
    (() =>
      fetchDbcUsd({
        rpcUrl: payRpcUrl(env),
        pool: dbcPoolAddress(env.SPOILS_DBC_POOL),
        mint,
        decimals: SPOILS_DECIMALS,
        solUsd: () => fetchTokenPrice({ mint: SOL_MINT }),
      })))().catch(() => null);
  if (ok(dbc)) return { usd: dbc, source: "dbc" };
  const jup = await (deps.jupiter ?? (() => fetchTokenPrice({ mint })))().catch(() => null);
  return ok(jup) ? { usd: jup, source: "jupiter" } : null;
}

/** The process-wide cached spot the routes convert USD prices at (store, pass, guild, the season pool in USD). */
export const spoilsSpot: TokenPriceSource = createTokenPriceSource({ read: async () => (await readSpoilsUsd())?.usd ?? null });
