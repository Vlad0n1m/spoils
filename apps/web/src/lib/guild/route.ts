/**
 * Route plumbing of /api/guild/** (same shape as lib/social/route.ts): registered callers only
 * (guests get "Register to join a guild"), uniform error bodies, the social per-user throttle on
 * every POST (the chat has its own, rules.ts ChatLimiter).
 */
import { NextResponse } from "next/server";
import { caller } from "../lobby/route-helpers";
import { socialLimiter } from "../social/rate-limit";
import { GUILD_ERR } from "./rules";
import type { GuildErrCode, GuildErrorBody } from "./types";

export function guildError(code: GuildErrCode, extra: Partial<GuildErrorBody> = {}) {
  const e = GUILD_ERR[code];
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (extra.retryAfterSec) headers["Retry-After"] = String(extra.retryAfterSec);
  return NextResponse.json({ error: code, message: e.message, ...extra } satisfies GuildErrorBody, { status: e.status, headers });
}

/** The registered caller (id + nickname), or the error response (401 anon, 403 guest, 429 throttled POSTs). */
export async function guildCaller(opts: { limit: boolean }): Promise<{ userId: string; nickname: string } | { res: NextResponse }> {
  const c = await caller();
  if (c.kind === "anon") return { res: guildError("unauthenticated") };
  if (c.kind === "guest") return { res: guildError("guest") };
  if (opts.limit) {
    const d = socialLimiter.take(c.userId);
    if (!d.ok) return { res: guildError("rate_limited", { retryAfterSec: d.retryAfterSec }) };
  }
  return { userId: c.userId, nickname: c.nickname };
}
