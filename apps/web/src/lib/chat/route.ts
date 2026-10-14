/**
 * Route plumbing of /api/chat/** (docs/HEX_WORLD.md §11.2, §14): who calls (guests read Global and the feed,
 * write nowhere), the process's hub (poll.ts, LISTEN started on first use) with the feed flush hooked to
 * polls, uniform errors (errors.ts), the social per-user throttle on the moderation POSTs (send has its own
 * limits in the database, and in front of them only a flood guard, CHAT.SEND_FLOOD).
 */
import type { NextResponse } from "next/server";
import { db } from "../../db/client";
import { caller } from "../lobby/route-helpers";
import { CHAT } from "@extract/shared";
import { SOCIAL_LIMITS, SocialLimiter, socialLimiter } from "../social/rate-limit";
import { worldNow } from "../world/clock";
import { chatError } from "./errors";
import { maybeFlushWorld } from "./feed";
import { chatHub, type ChatHub, type HubWho } from "./poll";

/** The process's hub, the feed queue flushed by polls of a world (feed.ts, throttled). */
export function hub(): ChatHub {
  const h = chatHub(db);
  if (!h.onWorldTick) h.onWorldTick = (world, now) => maybeFlushWorld(db, world, now);
  return h;
}

/** The flood guard of POST /api/chat/send (CHAT.SEND_FLOOD): per account and process, before any database work. */
export const sendLimiter = new SocialLimiter({ burst: CHAT.SEND_FLOOD.BURST, refillMs: CHAT.SEND_FLOOD.REFILL_MS, maxKeys: SOCIAL_LIMITS.maxKeys });

/**
 * The caller: a registered account or a guest (with `registered`, guests get 403 «Register to chat»). `limit` —
 * the social throttle of the moderation POSTs (true) or another limiter (send: sendLimiter).
 */
export async function chatCaller(opts: { registered: boolean; limit?: boolean | SocialLimiter }): Promise<{ who: HubWho } | { res: NextResponse }> {
  const c = await caller();
  if (c.kind === "anon") return { res: chatError("unauthenticated") };
  if (c.kind === "guest" && opts.registered) return { res: chatError("guest") };
  if (opts.limit) {
    const d = (opts.limit === true ? socialLimiter : opts.limit).take(c.userId);
    if (!d.ok) return { res: chatError("rate_limited", { retryAfterMs: d.retryAfterSec * 1000 }) };
  }
  return { who: { userId: c.userId.toLowerCase(), nickname: c.nickname, guest: c.kind === "guest" } };
}

export const chatNow = (): number => worldNow();

/** A JSON body object, or null. */
export async function bodyOf(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = (await req.json()) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export { parseCursors } from "./lines";
