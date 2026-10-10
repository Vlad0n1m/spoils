/**
 * The last known SPOILS game balance of an account (migration 023, users.spoils_balance / _at).
 *
 * Inside the iDos client the lobby reads the balance live (POST /api/idos/balance with the player's
 * ticket); every successful read is stored here. On spoils.gg there is no ticket, so the top bar shows
 * this stored value instead (GET /api/idos/balance), marked as cached with the time it was read.
 * Display only: payments always read iDos live, never this.
 */
import { eq, sql } from "drizzle-orm";
import { users } from "../../db/schema";
import type { Db } from "../inventory/db";

export interface CachedSpoilsBalance {
  /** null = never read live for this account. */
  spoils: number | null;
  /** ms epoch of the read, null with `spoils`. */
  at: number | null;
}

/** Stores a live read. A non-finite or negative amount is ignored. */
export async function saveSpoilsBalance(db: Db, userId: string, spoils: number, now = new Date()): Promise<void> {
  if (!Number.isFinite(spoils) || spoils < 0) return;
  await db
    .update(users)
    .set({ spoilsBalance: String(spoils), spoilsBalanceAt: now })
    // An older read finishing late must not overwrite a newer one.
    .where(sql`${users.id} = ${userId} and (${users.spoilsBalanceAt} is null or ${users.spoilsBalanceAt} <= ${now})`);
}

/** The stored balance of the account (spoils / at null when never read or no such account). */
export async function readCachedSpoilsBalance(db: Db, userId: string): Promise<CachedSpoilsBalance> {
  const [u] = await db
    .select({ spoils: users.spoilsBalance, at: users.spoilsBalanceAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!u || u.spoils === null || u.at === null) return { spoils: null, at: null };
  const n = Number(u.spoils);
  return Number.isFinite(n) ? { spoils: n, at: u.at.getTime() } : { spoils: null, at: null };
}
