import { NextResponse } from "next/server";
import { db } from "../../db/client";
import { getSession } from "../session";
import { isMergedAccount } from "../account/merged";
import { ITEM_SINKS, MARKET } from "@extract/shared";
import { sellUnlockLevel } from "../economy/config";
import { sessionGate } from "../integrity/session-gate";
import { LEGACY_MARKET_COMPAT } from "./legacy-gone";
import type { ApiError, MarketConfigDto } from "./api-types";

/** Lobby route plumbing: who is calling, uniform JSON errors, market config for the UI. */

export type Caller =
  /** epoch: the session's users.session_epoch stamp (WP-13; absent on older sessions = 0) — findAdmin needs it. */
  | { kind: "user"; userId: string; nickname: string; epoch?: number }
  | { kind: "guest"; userId: string; nickname: string }
  | { kind: "anon" };

export async function caller(): Promise<Caller> {
  const s = await getSession();
  if (!s.userId || !s.nickname) return { kind: "anon" };
  // A session of an account that was merged into another (lib/account/merge.ts) is over.
  if (!s.guest && (await isMergedAccount(db, s.userId))) {
    s.destroy();
    return { kind: "anon" };
  }
  // WP-13 (GS §8.4, §8.8): a session older than the account's epoch is over; a banned account acts as nobody.
  if (!s.guest) {
    const gate = await sessionGate(db, s.userId, s.epoch);
    if (gate === "stale") s.destroy();
    if (gate !== "ok") return { kind: "anon" };
  }
  return s.guest
    ? { kind: "guest", userId: s.userId, nickname: s.nickname }
    : { kind: "user", userId: s.userId, nickname: s.nickname, ...(typeof s.epoch === "number" ? { epoch: s.epoch } : {}) };
}

export function apiError(status: number, error: string, message?: string, extra: Partial<ApiError> = {}) {
  return NextResponse.json({ error, ...(message ? { message } : {}), ...extra } satisfies ApiError, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

/** 401 for anonymous callers, 403 for guests (no stash, no market wallet). */
export function registeredOnly(c: Caller) {
  if (c.kind === "anon") return apiError(401, "unauthenticated", "Sign in first.");
  if (c.kind === "guest") return apiError(403, "guest", "Register to get a stash, a loadout and market access.");
  return null;
}

export function json<T>(body: T, init: { status?: number; cache?: string } = {}) {
  return NextResponse.json(body, { status: init.status ?? 200, headers: { "Cache-Control": init.cache ?? "no-store" } });
}

/** Body parse that never throws (an empty or non-JSON body is just `null`). */
export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

/** The player market's rules for the UI (lib/p2p: whole SPOILS, fee ITEM_SINKS.MARKET_FEE, LIST_MIN_DUR). */
export function marketConfig(): MarketConfigDto {
  return {
    currency: "SPOILS",
    decimals: 0,
    feeBps: MARKET.FEE_BPS,
    sellUnlockLevel: sellUnlockLevel(),
    maxActiveListings: MARKET.MAX_ACTIVE_LISTINGS,
    listMinDurPct: Math.round(ITEM_SINKS.LIST_MIN_DUR * 100),
    // The old iDos shell's CR list dialog reads it while rendering (legacy-gone.ts); remove with shell build #1.
    ...LEGACY_MARKET_COMPAT,
  };
}
