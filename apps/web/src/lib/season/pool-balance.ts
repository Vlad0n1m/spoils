/**
 * The season prize pool as players see it: the SPOILS actually held by the public pool wallet
 * (SPOILS_SEASON_POOL_WALLET, read on chain) plus what iDos-side spends still owe the pool (owed −
 * moved in spoils_season_pool). So a direct transfer to the pool wallet — Vlad seeding the pool, a
 * sponsor — shows up on /season too, not only payments made in the game. One RPC read per
 * POOL_CACHE_MS per process; if the RPC fails the last good balance is kept, and with none yet the
 * ledger's on-chain total stands in.
 */
import { createPayRpc } from "../spoils-pay/rpc";
import { spoilsPayConfig } from "../spoils-pay/config";
import { formatBase } from "../spoils-pay/rules";
import type { SeasonPoolDto } from "../spoils-pay/ledger";

const POOL_CACHE_MS = 60_000;
let cache: { wallet: string; base: bigint; at: number } | null = null;
let inflight: Promise<bigint | null> | null = null;

async function walletBalance(wallet: string): Promise<bigint | null> {
  if (cache && cache.wallet === wallet && Date.now() - cache.at < POOL_CACHE_MS) return cache.base;
  inflight ??= (async () => {
    try {
      const cfg = spoilsPayConfig();
      const base = await createPayRpc(cfg.rpcUrl, { timeoutMs: 5000 }).getTokenBalance(wallet, cfg.mint);
      cache = { wallet, base, at: Date.now() };
      return base;
    } catch {
      return cache && cache.wallet === wallet ? cache.base : null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Whole SPOILS (decimal string) the season pool holds or is owed. */
export async function poolTotal(ledger: SeasonPoolDto, wallet: string | null): Promise<string> {
  const toBase = (s: string) => BigInt(Math.round(Number(s) * 1e6));
  const owedLeft = toBase(ledger.owed) - toBase(ledger.moved);
  const onchain = wallet ? await walletBalance(wallet) : null;
  if (onchain === null) return ledger.total;
  return formatBase(onchain + (owedLeft > 0n ? owedLeft : 0n));
}
