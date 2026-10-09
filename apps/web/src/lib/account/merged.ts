import { eq, isNotNull } from "drizzle-orm";
import { users } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";

/**
 * Merged (secondary) accounts: after a merge (lib/account/merge.ts) the old account keeps only
 * history. Its sessions elsewhere must stop working, and every sign-in that lands on it (email
 * login, iDos sign-in, a link code) is resolved to the account it was merged into.
 *
 * Session checks run on every API call, so they read an in-process set of merged ids instead of the
 * users row: the set is reloaded at most every REFRESH_MS (merged accounts are few, the query is one
 * index scan), and a merge in this process adds its id at once. Another web instance sees a merge
 * within REFRESH_MS.
 */

export const MERGED_REFRESH_MS = 30_000;
/** Longest merged_into chain followed (A → B → C …); a longer one is treated as broken. */
const MAX_CHAIN = 8;

let mergedIds = new Set<string>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

async function reload(db: Db): Promise<void> {
  const rows = await db.select({ id: users.id }).from(users).where(isNotNull(users.mergedInto));
  mergedIds = new Set(rows.map((r) => r.id.toLowerCase()));
  loadedAt = Date.now();
}

/** Whether `userId` is a merged (secondary) account, from the cached set. */
export async function isMergedAccount(db: Db, userId: string, now = Date.now()): Promise<boolean> {
  if (now - loadedAt > MERGED_REFRESH_MS) {
    loading ??= reload(db).finally(() => {
      loading = null;
    });
    try {
      await loading;
    } catch {
      // DB hiccup: keep the last set rather than failing every request.
    }
  }
  return mergedIds.has(userId.toLowerCase());
}

/** Called after a merge commits in this process: its sessions die without waiting for a refresh. */
export function noteMergedAccount(userId: string): void {
  mergedIds.add(userId.toLowerCase());
}

/** Tests only: forget the cached set. */
export function resetMergedCache(): void {
  mergedIds = new Set();
  loadedAt = 0;
  loading = null;
}

export interface ResolvedAccount {
  id: string;
  nickname: string;
}

/**
 * The account a sign-in of `userId` lands on: the user itself, or the end of its merged_into chain.
 * null when the row (or a link of the chain) is gone or the chain is too long.
 */
export async function resolveAccount(db: Db | Tx, userId: string): Promise<ResolvedAccount | null> {
  let id = userId;
  for (let hop = 0; hop <= MAX_CHAIN; hop++) {
    const [u] = await db
      .select({ id: users.id, nickname: users.nickname, mergedInto: users.mergedInto })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!u) return null;
    if (!u.mergedInto) return { id: u.id, nickname: u.nickname };
    id = u.mergedInto;
  }
  return null;
}
