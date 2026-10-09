import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { accountLinkCodes } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";

/**
 * One-time account link codes (POST /api/account/link-code, POST /api/account/link).
 *
 * A signed-in player issues a code on one device and types it on another: a guest / signed-out
 * device signs in as that account, a device signed in to a different account offers to merge the
 * two. Codes are CODE_LENGTH characters from an alphabet without look-alikes (no 0/O/1/I/L), shown
 * as "ABCD-EFGH" and accepted with or without the dash, in any case, with spaces. Only the sha256
 * of the normalized code is stored; a code lives CODE_TTL_MS and is used once. Issuing a new code
 * invalidates the user's earlier unused ones.
 */

export const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 8;
export const CODE_TTL_MS = 10 * 60_000;
/** Rows (used or not) older than this are pruned whenever a code is issued. */
const PRUNE_AFTER_MS = 24 * 60 * 60_000;

/** Largest multiple of the alphabet size below 256: bytes at or above it are re-drawn (no bias). */
const BYTE_LIMIT = 256 - (256 % CODE_ALPHABET.length);

/** A fresh normalized code (CODE_LENGTH alphabet characters, no dash). */
export function generateCode(rand: (n: number) => Buffer = randomBytes): string {
  let out = "";
  while (out.length < CODE_LENGTH) {
    for (const b of rand(CODE_LENGTH * 2)) {
      if (b >= BYTE_LIMIT) continue;
      out += CODE_ALPHABET[b % CODE_ALPHABET.length];
      if (out.length === CODE_LENGTH) break;
    }
  }
  return out;
}

/** "ABCDEFGH" → "ABCD-EFGH" (display form). */
export function formatCode(code: string): string {
  const half = CODE_LENGTH / 2;
  return `${code.slice(0, half)}-${code.slice(half)}`;
}

/**
 * User input → the normalized code, or null when it cannot be one: case-insensitive, spaces and
 * dashes ignored, every character must be in the alphabet.
 */
export function normalizeCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 32) return null;
  const s = input.replace(/[\s\-–—]/g, "").toUpperCase();
  if (s.length !== CODE_LENGTH) return null;
  for (const ch of s) if (!CODE_ALPHABET.includes(ch)) return null;
  return s;
}

export function hashCode(normalized: string): string {
  return createHash("sha256").update(normalized).digest("hex");
}

export interface IssuedCode {
  /** Display form, e.g. "ABCD-EFGH". */
  code: string;
  expiresAt: Date;
}

/** Issues a code for `userId`, invalidating the user's earlier unused ones and pruning old rows. */
export async function issueLinkCode(db: Db, userId: string, now = new Date()): Promise<IssuedCode> {
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  return db.transaction(async (tx) => {
    await tx.delete(accountLinkCodes).where(lt(accountLinkCodes.createdAt, new Date(now.getTime() - PRUNE_AFTER_MS)));
    await tx.delete(accountLinkCodes).where(and(eq(accountLinkCodes.userId, userId), isNull(accountLinkCodes.usedAt)));
    for (;;) {
      const code = generateCode();
      const inserted = await tx
        .insert(accountLinkCodes)
        .values({ codeHash: hashCode(code), userId, createdAt: now, expiresAt })
        .onConflictDoNothing()
        .returning({ h: accountLinkCodes.codeHash });
      // A collision with a stored hash (≈ never: 31^8 codes) just draws again.
      if (inserted.length === 1) return { code: formatCode(code), expiresAt };
    }
  });
}

/** The owner of a live (unused, unexpired) code, or null. Does not consume it. */
export async function findLinkCode(db: Db | Tx, input: unknown, now = new Date()): Promise<{ userId: string; codeHash: string } | null> {
  const code = normalizeCode(input);
  if (!code) return null;
  const codeHash = hashCode(code);
  const [row] = await db
    .select({ userId: accountLinkCodes.userId })
    .from(accountLinkCodes)
    .where(and(eq(accountLinkCodes.codeHash, codeHash), isNull(accountLinkCodes.usedAt), gt(accountLinkCodes.expiresAt, now)))
    .limit(1);
  return row ? { userId: row.userId, codeHash } : null;
}

/**
 * Marks a live code used; false when it was used (or expired) in the meantime. Run it in the same
 * transaction as whatever the code unlocks, so a code can never be spent twice.
 */
export async function consumeLinkCode(db: Db | Tx, codeHash: string, now = new Date()): Promise<boolean> {
  const r = await db
    .update(accountLinkCodes)
    .set({ usedAt: now })
    .where(and(eq(accountLinkCodes.codeHash, codeHash), isNull(accountLinkCodes.usedAt), gt(accountLinkCodes.expiresAt, now)))
    .returning({ h: accountLinkCodes.codeHash });
  return r.length === 1;
}

/** Drops a user's unused codes (merge of that account). */
export async function dropUnusedCodes(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`delete from account_link_codes where user_id = ${userId} and used_at is null`);
}
