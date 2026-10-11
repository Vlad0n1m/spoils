import type { Db } from "../inventory/db";
import { carryGuestExtract } from "../inventory/raids";

/** What the sign-up / sign-in answer reports about a carried guest raid (null = nothing carried). */
export interface GuestCarryDto {
  /** Uniques now in the stash. */
  items: number;
  /** Ammo, meds and throwables added to the stash (units). */
  supplies: number;
  credits: number;
  xp: number;
}

/**
 * Guest carry-over on sign-up and sign-in (POST /api/auth/register, /api/auth/login): the session
 * was a guest's, so their newest extraction of the last 24 h moves into `userId`
 * (lib/inventory/raids.ts carryGuestExtract: once per guest, never a death or MIA). Never throws:
 * the account is already made or signed in, a failed carry only logs.
 */
export async function carryGuestOnSignIn(db: Db, guestId: string, userId: string, now = new Date()): Promise<GuestCarryDto | null> {
  try {
    const r = await carryGuestExtract(db, guestId, userId, now);
    return r ? { items: r.items, supplies: r.stackQty, credits: r.credits, xp: r.xp } : null;
  } catch (e) {
    console.error("[auth] guest carry-over failed", e);
    return null;
  }
}
