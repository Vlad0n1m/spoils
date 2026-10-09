import { NextResponse } from "next/server";
import { KeyedBucket, type LimitDecision } from "../auth-rate-limit";

/**
 * Throttles of the account-link routes (per process, like lib/auth-rate-limit.ts).
 * Issuing a code: 5 at once, then one every 2 minutes (≈ 5 per 10 minutes), per user and per IP.
 * Entering a code: 10 at once, then one every 30 s per IP — a code is 8 characters from 31, so
 * guessing a live one at this pace is hopeless within its 10 minutes.
 */
export const linkCodeUserLimiter = new KeyedBucket({ burst: 5, refillMs: 2 * 60_000, maxKeys: 10_000 });
export const linkCodeIpLimiter = new KeyedBucket({ burst: 5, refillMs: 2 * 60_000, maxKeys: 10_000 });
export const linkEnterLimiter = new KeyedBucket({ burst: 10, refillMs: 30_000, maxKeys: 10_000 });

export function rateLimited(d: Extract<LimitDecision, { ok: false }>) {
  return NextResponse.json(
    { error: "rate_limited", message: "Too many attempts. Try again a bit later." },
    { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(d.retryAfterSec) } },
  );
}
