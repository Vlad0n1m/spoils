/**
 * "Buy SPOILS" in the lobby (spoils.gg / Android): SOL → SPOILS through Jupiter's Swap API (lite-api,
 * keyless; the route goes through the token's Meteora Dynamic Bonding Curve, checked 13.10).
 *
 *   quote  GET  lite-api.jup.ag/swap/v1/quote (input = wrapped SOL, output = the SPOILS mint, ExactIn)
 *   build  POST lite-api.jup.ag/swap/v1/swap with the fresh quote and userPublicKey = the player's
 *          LINKED wallet → an unsigned v0 transaction. The server signs a short-lived token over
 *          sha256(message) + user id, so its relay below sends only transactions it built for that
 *          player (never an open relay).
 *   send   the wallet signs (solana:signTransaction, the same path as every other wallet action in
 *          the game); the server checks the token and the fee payer, then sends to the mainnet RPC.
 * Chosen over the Jupiter Plugin embed: no third-party script in the page, the same Wallet Standard /
 * Mobile Wallet Adapter signing the game already uses (Seed Vault on Seeker), and nothing in the CSP.
 * The game never holds funds or keys: the player signs every swap.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";

export const JUP_QUOTE_URL = "https://lite-api.jup.ag/swap/v1/quote";
export const JUP_SWAP_URL = "https://lite-api.jup.ag/swap/v1/swap";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

export const SWAP = {
  /** 0.001 SOL … 5 SOL per swap. */
  MIN_LAMPORTS: 1_000_000,
  MAX_LAMPORTS: 5_000_000_000,
  /** Default and maximum slippage (the curve is thin: 3 % default). */
  SLIPPAGE_BPS: 300,
  MAX_SLIPPAGE_BPS: 1_000,
  /** A built swap must be signed and sent within this (≈ the blockhash lifetime). */
  TOKEN_TTL_MS: 120_000,
} as const;

export interface SwapQuote {
  inLamports: string;
  /** SPOILS base units out (expected) and the minimum after slippage. */
  outAmount: string;
  minOut: string;
  priceImpactPct: number;
  slippageBps: number;
  route: string[];
  /** Jupiter's quote object, passed back to /swap unchanged. */
  raw: Record<string, unknown>;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const DIGITS = /^\d{1,30}$/;

export function quoteUrl(lamports: number, mint: string, slippageBps: number): string {
  const q = new URLSearchParams({ inputMint: WSOL_MINT, outputMint: mint, amount: String(lamports), slippageBps: String(slippageBps), swapMode: "ExactIn" });
  return `${JUP_QUOTE_URL}?${q.toString()}`;
}

/** A Jupiter quote body checked against what we asked for; null when it does not match. */
export function parseQuote(body: unknown, lamports: number, mint: string): SwapQuote | null {
  const b = obj(body);
  if (!b || b.inputMint !== WSOL_MINT || b.outputMint !== mint || b.inAmount !== String(lamports)) return null;
  if (typeof b.outAmount !== "string" || !DIGITS.test(b.outAmount) || typeof b.otherAmountThreshold !== "string" || !DIGITS.test(b.otherAmountThreshold)) return null;
  if (b.swapMode !== undefined && b.swapMode !== "ExactIn") return null;
  const route = Array.isArray(b.routePlan) ? b.routePlan.map((r) => String(obj(obj(r)?.swapInfo)?.label ?? "?")) : [];
  return {
    inLamports: String(lamports),
    outAmount: b.outAmount,
    minOut: b.otherAmountThreshold,
    priceImpactPct: Number(b.priceImpactPct ?? 0) * 100,
    slippageBps: Number(b.slippageBps ?? 0),
    route,
    raw: b,
  };
}

export function validLamports(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= SWAP.MIN_LAMPORTS && n <= SWAP.MAX_LAMPORTS;
}

export async function fetchSwapQuote(
  lamports: number,
  mint: string,
  opts: { slippageBps?: number; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<SwapQuote | null> {
  const slippage = Math.max(1, Math.min(SWAP.MAX_SLIPPAGE_BPS, Math.round(opts.slippageBps ?? SWAP.SLIPPAGE_BPS)));
  try {
    const res = await (opts.fetchImpl ?? fetch)(quoteUrl(lamports, mint, slippage), {
      headers: { Accept: "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 8_000),
    });
    if (!res.ok) return null;
    return parseQuote(await res.json().catch(() => null), lamports, mint);
  } catch {
    return null;
  }
}

/** The body of POST /swap/v1/swap (exported for tests). */
export function swapRequestBody(quote: SwapQuote, userPublicKey: string): Record<string, unknown> {
  return {
    quoteResponse: quote.raw,
    userPublicKey,
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true,
    prioritizationFeeLamports: { priorityLevelWithMaxLamports: { maxLamports: 200_000, priorityLevel: "medium" } },
  };
}

export async function buildSwapTx(
  quote: SwapQuote,
  userPublicKey: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ tx: string; lastValidBlockHeight: number } | null> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(JUP_SWAP_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(swapRequestBody(quote, userPublicKey)),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    });
    if (!res.ok) return null;
    const b = obj(await res.json().catch(() => null));
    if (!b || typeof b.swapTransaction !== "string") return null;
    // Must be a transaction paid by the player (fee payer = first static key).
    const tx = VersionedTransaction.deserialize(Buffer.from(b.swapTransaction, "base64"));
    if (tx.message.staticAccountKeys[0]?.toBase58() !== userPublicKey) return null;
    return { tx: b.swapTransaction, lastValidBlockHeight: Number(b.lastValidBlockHeight ?? 0) };
  } catch {
    return null;
  }
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const mac = (secret: string, payload: string) => createHmac("sha256", secret).update(`spoils-swap:${payload}`).digest("base64url");

/** `<expiresMs>.<hmac>` over user + expiry + sha256(message). */
export function swapToken(secret: string, userId: string, txB64: string, now = Date.now()): string {
  const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
  const exp = now + SWAP.TOKEN_TTL_MS;
  return `${exp}.${mac(secret, `${userId}:${exp}:${sha256(tx.message.serialize())}`)}`;
}

export type SwapCheck = { ok: true; raw: Buffer; signature: string } | { ok: false; reason: "bad_tx" | "bad_token" | "expired" | "not_signed" | "wrong_payer" };

/** The signed swap may be relayed only if we built it for this user, recently, and the linked wallet pays it. */
export function checkSignedSwap(secret: string, userId: string, wallet: string, signedB64: string, token: string, now = Date.now()): SwapCheck {
  let tx: VersionedTransaction;
  try {
    tx = VersionedTransaction.deserialize(Buffer.from(signedB64, "base64"));
  } catch {
    return { ok: false, reason: "bad_tx" };
  }
  const m = /^(\d{10,16})\.([A-Za-z0-9_-]{20,100})$/.exec(token);
  if (!m) return { ok: false, reason: "bad_token" };
  const exp = Number(m[1]);
  const want = Buffer.from(mac(secret, `${userId}:${exp}:${sha256(tx.message.serialize())}`));
  const got = Buffer.from(m[2]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, reason: "bad_token" };
  if (exp < now) return { ok: false, reason: "expired" };
  if (tx.message.staticAccountKeys[0]?.toBase58() !== wallet) return { ok: false, reason: "wrong_payer" };
  const sig = tx.signatures[0];
  if (!sig || sig.every((x) => x === 0)) return { ok: false, reason: "not_signed" };
  return { ok: true, raw: Buffer.from(tx.serialize()), signature: bs58.encode(sig) };
}
