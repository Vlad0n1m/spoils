import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { listSeasons, seasonNow } from "../season/config";
import { raiseFlags, seasonKey, type FlagDraft } from "./flags";
import { seasonLocks, type SeasonLocks } from "./season-clock";

/**
 * The SPOILS payout destination (GS Z-6, §8.8): `sol:<wallet>` — the account's linked Solana wallet (the
 * NFT goes there too), or `idos:<iDos user id>` — the linked iDos account (SPOILS only). Setting or
 * changing it needs a re-auth (the route checks). Set or changed after the wallet lock (T−14) it raises
 * a Z-6 flag (`payout_dest`): the payout is `held` until an admin checks it (WP-16 reads the open flag),
 * and the flag keeps the previous destination so the admin can tell its owner. Before T−14 nothing is
 * flagged.
 */

export type PayoutDestKind = "sol" | "idos";

/**
 * The old unclaimed-payout window (30 days after Final) the Z-6 records were judged by. The season prizes and payouts
 * are gone since 21.10; the window stays only so existing records keep their meaning.
 */
const LEGACY_UNCLAIMED_DAYS = 30;

/** Payouts of the season were made until Final + the unclaimed window; a change after that holds nothing. */
export function payoutWindowEnd(l: SeasonLocks): number {
  return l.endsAt + (SEASON_RULES.FINAL_DAYS + LEGACY_UNCLAIMED_DAYS) * 86_400_000;
}

/**
 * The locks an address change is judged by now (the routes pass them to setPayoutDest, linkGone, inheritPayoutDest):
 * every season past its T−14 whose payout window is still open — the running season in its last two weeks AND a season
 * that ended and is still in its review, Final or payouts (WP-16). The season running now alone is not enough: once the
 * next season has started, a change during the last one's review or payouts raised no flag of the season that pays —
 * at its Final the address counted as first set after T−14 (destByLock: the share lost), after it the payout followed
 * the new address unchecked. None of them — the running season's locks (the dialog shows its T−14; nothing is flagged).
 */
export async function payoutDestLocks(q: Pick<Db, "execute">, now: number = Date.now()): Promise<SeasonLocks[]> {
  const at = new Date(now);
  const paying = (await listSeasons(q)).map((s) => seasonLocks(s)).filter((l): l is SeasonLocks => afterWalletLock(l, at));
  if (paying.length) return paying.sort((a, b) => a.endsAt - b.endsAt);
  const current = seasonLocks(await seasonNow(q, now));
  return current ? [current] : [];
}

type LocksIn = SeasonLocks | null | readonly SeasonLocks[];
const lockList = (l: LocksIn): SeasonLocks[] => (l === null ? [] : Array.isArray(l) ? [...(l as readonly SeasonLocks[])] : [l as SeasonLocks]);
/** The locks the dialog shows (the season paying first, payoutDestLocks' order). */
const shownLocks = (l: LocksIn): SeasonLocks | null => lockList(l)[0] ?? null;

/** One Z-6 flag per season whose payout window a change at `now` falls in (after its T−14). */
function destFlags(locks: LocksIn, now: Date, d: { subject: string; userIds: string[]; evidence: (l: SeasonLocks) => Record<string, unknown> }): FlagDraft[] {
  return lockList(locks)
    .filter((l) => afterWalletLock(l, now))
    .map((l) => ({
      detector: "payout_dest" as const,
      subjectKind: "user" as const,
      subjectId: d.subject,
      side: "self" as const,
      windowKey: seasonKey(l.seasonId),
      userIds: d.userIds,
      seasonId: l.seasonId,
      evidence: { ...d.evidence(l), walletLockAt: new Date(l.walletLockAt).toISOString() },
    }));
}

export interface PayoutDestDto {
  /** The destination as stored (`sol:…` / `idos:…`), null when none. */
  dest: string | null;
  kind: PayoutDestKind | null;
  at: string | null;
  /** What the account could choose now. */
  wallet: string | null;
  idos: boolean;
  /** Set after T−14: the payout waits for a manual check. */
  held: boolean;
  /** The destination still matches the account's link (false: the wallet or iDos link it was copied from is gone). */
  current: boolean;
  /** T−14 of the season (ISO): set or changed after it, the payout is held; null without season locks. */
  lockAt: string | null;
}

type Row = { payout_dest: string | null; payout_dest_at: Date | string | null; wallet_pubkey: string | null; idos_user_id: string | null };

async function readRow(db: Pick<Db, "execute">, userId: string): Promise<Row | null> {
  const r = await db.execute<Row>(sql`select payout_dest, payout_dest_at, wallet_pubkey, idos_user_id from users where id = ${userId}::uuid`);
  return r.rows[0] ?? null;
}

const kindOf = (dest: string | null): PayoutDestKind | null => (dest?.startsWith("sol:") ? "sol" : dest?.startsWith("idos:") ? "idos" : null);

export async function payoutDestOf(db: Pick<Db, "execute">, userId: string, locksIn: LocksIn): Promise<PayoutDestDto | null> {
  const locks = shownLocks(locksIn);
  const u = await readRow(db, userId);
  if (!u) return null;
  const at = u.payout_dest_at ? new Date(u.payout_dest_at) : null;
  return {
    dest: u.payout_dest,
    kind: kindOf(u.payout_dest),
    at: at ? at.toISOString() : null,
    wallet: u.wallet_pubkey,
    idos: u.idos_user_id !== null,
    held: !!locks && !!at && at.getTime() > locks.walletLockAt,
    current: u.payout_dest === null || u.payout_dest === destOf(u, kindOf(u.payout_dest)!),
    lockAt: locks ? new Date(locks.walletLockAt).toISOString() : null,
  };
}

function destOf(u: Pick<Row, "wallet_pubkey" | "idos_user_id">, kind: PayoutDestKind): string | null {
  return kind === "sol" ? (u.wallet_pubkey ? `sol:${u.wallet_pubkey}` : null) : u.idos_user_id ? `idos:${u.idos_user_id}` : null;
}

/** The payout address is this wallet (the wallet route asks a re-auth before unlinking it). */
export async function isPayoutWallet(db: Pick<Db, "execute">, userId: string, wallet: string): Promise<boolean> {
  const r = await db.execute<{ d: string | null }>(sql`select payout_dest as d from users where id = ${userId}::uuid`);
  return r.rows[0]?.d === `sol:${wallet}`;
}

/**
 * After an unlink (POST/DELETE /api/wallet/link): a destination that no longer matches a link is cleared,
 * with a Z-6 flag inside the payout window after T−14 (its previous value, for the admin). Returns whether
 * it was cleared.
 */
export async function linkGone(db: Db, userId: string, locks: LocksIn, now: Date = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const r = await tx.execute<Row>(sql`
      select payout_dest, payout_dest_at, wallet_pubkey, idos_user_id from users where id = ${userId}::uuid for update`);
    const u = r.rows[0];
    if (!u?.payout_dest) return false;
    const kind = kindOf(u.payout_dest);
    if (kind && destOf(u, kind) === u.payout_dest) return false;
    await tx.execute(sql`update users set payout_dest = null, payout_dest_at = ${now} where id = ${userId}::uuid`);
    const flags = destFlags(locks, now, { subject: `${userId}@${now.toISOString()}`, userIds: [userId], evidence: () => ({ previous: u.payout_dest, next: null, reason: "link_removed", at: now.toISOString() }) });
    if (flags.length) await raiseFlags(tx, flags, now);
    return true;
  });
}

/** Set or changed inside the payout window after T−14 (the payout is held: Z-6). */
export function afterWalletLock(locks: SeasonLocks | null, now: Date): locks is SeasonLocks {
  return !!locks && now.getTime() > locks.walletLockAt && now.getTime() < payoutWindowEnd(locks);
}

/**
 * A merge (lib/account/merge.ts): a primary without a payout address takes the secondary's. For the
 * primary that is an address set now, so its date is now — not the secondary's old date — and after T−14
 * it raises the same Z-6 flag a change does (`reason: merge`, the secondary named). Returns whether the
 * address moved.
 */
export async function inheritPayoutDest(tx: Tx, primaryId: string, secondaryId: string, locks: LocksIn, now: Date = new Date()): Promise<boolean> {
  const r = await tx.execute<{ dest: string }>(sql`
    update users p set payout_dest = s.payout_dest, payout_dest_at = ${now}
    from users s where p.id = ${primaryId}::uuid and s.id = ${secondaryId}::uuid and p.payout_dest is null and s.payout_dest is not null
    returning p.payout_dest as dest`);
  const dest = r.rows[0]?.dest;
  if (!dest) return false;
  const flags = destFlags(locks, now, {
    subject: `${primaryId}@${now.toISOString()}`,
    userIds: [primaryId, secondaryId],
    evidence: () => ({ previous: null, next: dest, reason: "merge", from: secondaryId, at: now.toISOString() }),
  });
  if (flags.length) await raiseFlags(tx, flags, now);
  return true;
}

export type SetPayoutDestResult =
  | { ok: true; dto: PayoutDestDto; changed: boolean; flagged: boolean }
  | { ok: false; error: "unknown_user" | "no_wallet" | "no_idos" };

export async function setPayoutDest(db: Db, userId: string, kind: PayoutDestKind, locks: LocksIn, now: Date = new Date()): Promise<SetPayoutDestResult> {
  return db.transaction(async (tx) => {
    const r = await tx.execute<Row>(sql`
      select payout_dest, payout_dest_at, wallet_pubkey, idos_user_id from users where id = ${userId}::uuid for update`);
    const u = r.rows[0];
    if (!u) return { ok: false as const, error: "unknown_user" as const };
    const dest = destOf(u, kind);
    if (!dest) return { ok: false as const, error: kind === "sol" ? ("no_wallet" as const) : ("no_idos" as const) };
    const changed = dest !== u.payout_dest;
    let flagged = false;
    if (changed) {
      await tx.execute(sql`update users set payout_dest = ${dest}, payout_dest_at = ${now} where id = ${userId}::uuid`);
      const flags = destFlags(locks, now, { subject: `${userId}@${now.toISOString()}`, userIds: [userId], evidence: () => ({ previous: u.payout_dest, next: dest, at: now.toISOString() }) });
      if (flags.length) {
        await raiseFlags(tx, flags, now);
        flagged = true;
      }
    }
    const dto = (await payoutDestOf(tx, userId, locks))!;
    return { ok: true as const, dto, changed, flagged };
  });
}
