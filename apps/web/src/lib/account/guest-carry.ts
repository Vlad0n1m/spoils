import type { Db } from "../inventory/db";
import { carryGuestExtract } from "../inventory/raids";

/** What the sign-up answer reports about a carried guest raid (null = nothing carried). */
export interface GuestCarryDto {
  /** Uniques now in the stash. */
  items: number;
  /** Ammo, meds and throwables added to the stash (units). */
  supplies: number;
  credits: number;
  xp: number;
}

/**
 * Guest carry-over on sign-up (POST /api/auth/register, Vlad 11.10): the session was a guest's, so
 * their newest extraction of the last 24 h moves into the account just registered from it
 * (lib/inventory/raids.ts carryGuestExtract: once per guest and per account, never a death or MIA).
 * Signing in to an existing account carries nothing: a throwaway guest's loot never flows into an
 * older account. Never throws: the account is already made, a failed carry only logs.
 */
export async function carryGuestOnSignUp(db: Db, guestId: string, userId: string, now = new Date()): Promise<GuestCarryDto | null> {
  try {
    const r = await carryGuestExtract(db, guestId, userId, now);
    return r ? { items: r.items, supplies: r.stackQty, credits: r.credits, xp: r.xp } : null;
  } catch (e) {
    console.error("[auth] guest carry-over failed", e);
    return null;
  }
}
