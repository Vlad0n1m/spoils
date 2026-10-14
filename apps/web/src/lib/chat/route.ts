/**
 * Route plumbing of /api/chat/** (docs/HEX_WORLD.md §11.2, §14): who calls (guests read Global and the feed,
 * write nowhere), the process's hub (poll.ts, LISTEN started on first use) with the feed flush hooked to
 * polls, uniform errors (errors.ts), the social per-user throttle on the moderation POSTs (send has its own
 * limits in the database).
 */
import type { NextResponse } from "next/server";
import { db } from "../../db/client";
import { caller } from "../lobby/route-helpers";
import { socialLimiter } from "../social/rate-limit";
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

/** The caller: a registered account or a guest (with `registered`, guests get 403 «Register to chat»). */
export async function chatCaller(opts: { registered: boolean; limit?: boolean }): Promise<{ who: HubWho } | { res: NextResponse }> {
  const c = await caller();
  if (c.kind === "anon") return { res: chatError("unauthenticated") };
  if (c.kind === "guest" && opts.registered) return { res: chatError("guest") };
  if (opts.limit) {
    const d = socialLimiter.take(c.userId);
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

/** `g:eu1@123,sys:eu1@45` → channel → revision (-1 for a missing or bad one). At most 8 channels. */
export function parseCursors(raw: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw) return out;
  for (const part of raw.split(",").slice(0, 8)) {
    const at = part.lastIndexOf("@");
    if (at <= 0) continue;
    const key = part.slice(0, at);
    const rev = Number(part.slice(at + 1));
    out.set(key, Number.isSafeInteger(rev) && rev >= -1 ? rev : -1);
  }
  return out;
}
