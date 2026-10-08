/**
 * SKR holding on Solana MAINNET, read-only (the Seeker skin's second way in, seeker.ts). No
 * transaction is ever built: the game only reads the linked wallet's SKR balance.
 *
 * SKR is Solana Mobile's SPL token (mint from solanamobile.com/blog/skr-is-live). Read from mainnet on
 * 2026-10-08 (getAccountInfo, jsonParsed): owned by the classic Token program (not Token-2022),
 * decimals 6, no freeze authority. The check is one getTokenAccountsByOwner filtered by the mint;
 * any account with a non-zero balance counts (the amount is kept in base units, decimals don't matter
 * for "> 0").
 */
import { SgtRpcError, seekerRpcUrl, type FetchLike, type SgtCheckOpts } from "./sgt";

export const SKR = {
  MINT: "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3",
  /** Classic SPL Token program (the SKR mint's owner). */
  TOKEN_PROGRAM: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  DECIMALS: 6,
} as const;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);

/**
 * Total SKR (base units) in a getTokenAccountsByOwner (mint filter, jsonParsed) body. Accounts of
 * another mint, another owner or another program are skipped (guards against a wrong endpoint).
 * Throws SgtRpcError on an RPC error or a malformed body.
 */
export function skrBalanceIn(body: unknown, owner?: string): bigint {
  const b = obj(body);
  if (!b) throw new SgtRpcError("malformed RPC body");
  const err = obj(b.error);
  if (err) throw new SgtRpcError(`RPC error ${String(err.code ?? "")}: ${String(err.message ?? "")}`.trim());
  const value = obj(b.result)?.value;
  if (!Array.isArray(value)) throw new SgtRpcError("getTokenAccountsByOwner: no value array");
  let total = 0n;
  for (const entry of value) {
    const account = obj(obj(entry)?.account);
    if (!account || (typeof account.owner === "string" && account.owner !== SKR.TOKEN_PROGRAM)) continue;
    const info = obj(obj(obj(account.data)?.parsed)?.info);
    if (!info || info.mint !== SKR.MINT) continue;
    if (owner && typeof info.owner === "string" && info.owner !== owner) continue;
    const amount = obj(info.tokenAmount)?.amount;
    if (typeof amount === "string" && /^\d{1,30}$/.test(amount)) total += BigInt(amount);
  }
  return total;
}

/** SKR (base units) `wallet` holds now on mainnet. Throws SgtRpcError when the RPC fails. */
export async function findSkrBalance(wallet: string, opts: SgtCheckOpts = {}): Promise<bigint> {
  const fetchFn = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 8_000);
  try {
    const res = await fetchFn(opts.rpcUrl ?? seekerRpcUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getTokenAccountsByOwner",
        params: [wallet, { mint: SKR.MINT }, { encoding: "jsonParsed", commitment: "confirmed" }],
      }),
      signal: ctl.signal,
    });
    if (!res.ok) throw new SgtRpcError(`getTokenAccountsByOwner: HTTP ${res.status}`);
    return skrBalanceIn(await res.json(), wallet);
  } catch (e) {
    if (e instanceof SgtRpcError) throw e;
    throw new SgtRpcError(`getTokenAccountsByOwner: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}
