/**
 * Settings of the SPOILS payment rails (server only). Names only here and in docs; values live in the
 * server env (never in the repo).
 *
 *   SPOILS_OWNER_WALLET        owner wallet (Vlad): receives the owner split. Its SPOILS token account
 *                              is created in the payment transaction when missing (idempotent ATA).
 *   SPOILS_SEASON_POOL_WALLET  season prize pool wallet: receives the pool split.
 *   SPOILS_SEASON_ID           the season the pool splits count towards (default "s1").
 *   SOLANA_MAINNET_RPC_URL     mainnet RPC (shared with /api/idos/solana-rpc); else SEEKER_RPC_URL;
 *                              else the public endpoint (rate-limited: set a paid one in production).
 *   IDOS_TOKEN_MINT            the SPOILS mint (default 2jWP…idos, lib/idos/token-price.ts).
 *
 * Without both wallets (or with an invalid / identical pair) the wallet backend is off (routes 503);
 * intents and the iDos backend still work.
 */
import { spoilsMint } from "../idos/token-price";
import { SEASON_ID_RE, SPOILS_DECIMALS, isBase58Address } from "./rules";

type EnvSource = Readonly<Record<string, string | undefined>>;
const val = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

/** Classic SPL Token program: the SPOILS mint's owner (checked on mainnet 13.10). */
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const PUBLIC_MAINNET_RPC = "https://api.mainnet-beta.solana.com";

export interface SpoilsPayWallets {
  owner: string;
  pool: string;
}

export interface SpoilsPayConfig {
  mint: string;
  decimals: number;
  tokenProgram: string;
  rpcUrl: string;
  seasonId: string;
  /** Null when the wallet backend is off. */
  wallets: SpoilsPayWallets | null;
}

export function payRpcUrl(env: EnvSource = process.env): string {
  return val(env.SOLANA_MAINNET_RPC_URL) ?? val(env.SEEKER_RPC_URL) ?? PUBLIC_MAINNET_RPC;
}

export function currentSeasonId(env: EnvSource = process.env): string {
  const s = val(env.SPOILS_SEASON_ID);
  return s && SEASON_ID_RE.test(s) ? s : "s1";
}

export function payWallets(env: EnvSource = process.env): SpoilsPayWallets | null {
  const owner = val(env.SPOILS_OWNER_WALLET);
  const pool = val(env.SPOILS_SEASON_POOL_WALLET);
  if (!isBase58Address(owner) || !isBase58Address(pool) || owner === pool) return null;
  return { owner, pool };
}

export function spoilsPayConfig(env: EnvSource = process.env): SpoilsPayConfig {
  return {
    mint: spoilsMint(env.IDOS_TOKEN_MINT),
    decimals: SPOILS_DECIMALS,
    tokenProgram: TOKEN_PROGRAM,
    rpcUrl: payRpcUrl(env),
    seasonId: currentSeasonId(env),
    wallets: payWallets(env),
  };
}
