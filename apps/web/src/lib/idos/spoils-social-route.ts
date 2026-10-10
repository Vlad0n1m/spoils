/**
 * Route plumbing of /api/social/tasks/** (Earn SPOILS): the caller as for /api/quests (cookie or iDos
 * Bearer; registered players only), uniform error bodies, per-user throttles: start 10 at once then one
 * every 3 s; verify 5 at once then one every 20 s (each verify may call Telegram or X).
 */
import { NextResponse } from "next/server";
import { KeyedBucket } from "@/lib/auth-rate-limit";
import { SOCIAL_ERR, type SocialErr } from "./spoils-social-db";

export const socialStartLimiter = new KeyedBucket({ burst: 10, refillMs: 3_000, maxKeys: 10_000 });
export const socialVerifyLimiter = new KeyedBucket({ burst: 5, refillMs: 20_000, maxKeys: 10_000 });

export function socialError(code: SocialErr, extra: Record<string, unknown> = {}) {
  const e = SOCIAL_ERR[code];
  return NextResponse.json({ error: code, message: e.message, ...extra }, { status: e.status, headers: { "Cache-Control": "no-store" } });
}

export function socialRateLimited(retryAfterSec: number) {
  return NextResponse.json(
    { error: "rate_limited", message: "Too many tries. Wait a moment." },
    { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(retryAfterSec) } },
  );
}
