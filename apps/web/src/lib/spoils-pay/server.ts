/**
 * Route plumbing of the SPOILS payment rails (app/api/spoils/**, app/api/idos/pay): the calling
 * player, the RPC + config wiring, per-player rate limits and PayError → HTTP.
 */
import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { KeyedBucket } from "../auth-rate-limit";
import { caller, registeredOnly } from "../lobby/route-helpers";
import { sql } from "drizzle-orm";
import { spoilsPayConfig } from "./config";
import { PayError, type PayErrCode, type WalletDeps } from "./ledger";
import { createPayRpc } from "./rpc";

const NO_STORE = { "Cache-Control": "no-store" };

export function reply(status: number, body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

/** Payment calls per player: 20 at once, then one every 2 s. */
export const payLimiter = new KeyedBucket({ burst: 20, refillMs: 2_000, maxKeys: 10_000 });
/** Swap quotes / builds per player: 30 at once, then one every 2 s (each is a Jupiter call). */
export const swapLimiter = new KeyedBucket({ burst: 30, refillMs: 2_000, maxKeys: 10_000 });

export function rateLimited(retryAfterSec: number) {
  return reply(429, { error: "rate_limited", message: "Too many requests. Wait a few seconds." }, { "Retry-After": String(retryAfterSec) });
}

export type PayCaller = { ok: true; userId: string } | { ok: false; res: Response };

/** A signed-in registered player (401 / 403 otherwise), rate-limited by `limiter`. */
export async function payCaller(limiter: KeyedBucket = payLimiter): Promise<PayCaller> {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return { ok: false, res: deny! };
  const gate = limiter.take(c.userId);
  if (!gate.ok) return { ok: false, res: rateLimited(gate.retryAfterSec) };
  return { ok: true, userId: c.userId };
}

export function walletDeps(): WalletDeps {
  const cfg = spoilsPayConfig();
  return { cfg, rpc: createPayRpc(cfg.rpcUrl) };
}

export async function linkedWalletOf(userId: string): Promise<string | null> {
  const r = await db.execute<{ wallet_pubkey: string | null }>(sql`select wallet_pubkey from users where id = ${userId}`);
  return r.rows[0]?.wallet_pubkey ?? null;
}

const STATUS: Record<PayErrCode, number> = {
  bad_request: 400,
  no_price: 503,
  ref_conflict: 409,
  not_found: 404,
  expired: 410,
  not_pending: 409,
  wallet_off: 503,
  no_wallet: 409,
  backend_locked: 409,
  insufficient_spoils: 402,
  idos_unsupported: 409,
  idos_unpayable: 409,
  idos_failed: 402,
  bad_signature: 400,
  signature_reused: 409,
  tx_failed: 409,
  verify_failed: 422,
  in_progress: 409,
  chain_error: 502,
};

/** PayError → { error, message, detail? }; anything else is reported without internals. */
export function payErrorResponse(e: unknown) {
  if (e instanceof PayError) {
    // An iDos refusal for an expired ticket reads as 401 so the shell can sign in again.
    const status = e.code === "idos_failed" && e.detail === "invalid_session" ? 401 : STATUS[e.code];
    return reply(status, { error: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) });
  }
  console.error("[spoils-pay]", e);
  return reply(502, { error: "chain_error", message: "Something went wrong with the payment. Try again in a moment." });
}
