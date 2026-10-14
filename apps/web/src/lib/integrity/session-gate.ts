import { sql } from "drizzle-orm";
import { INTEGRITY, SESSION_BLOCKING_SANCTIONS } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";

/**
 * Session checks of caller() (GS §8.4, §8.8), on every API call, so from in-process caches like the
 * merged accounts (lib/account/merged.ts):
 *  - session epoch: a session carries the users.session_epoch it was stamped with at sign-in
 *    (stampSession). «Log out everywhere» and an admin reset bump the epoch, so every older session
 *    (iDos Bearer sessions included, which cannot be revoked otherwise) is over. A session without an
 *    epoch (stamped before WP-13) counts as epoch 0.
 *  - bans: a live `ban` sanction (not revoked, not expired) makes the account anonymous to caller()
 *    without destroying its session, so the player can still read the sanction and appeal.
 * Both lists are tiny (accounts that ever bumped their epoch, live bans) and are reloaded at most every
 * INTEGRITY.SESSION_CACHE_MS; a change made in this process applies at once (noteEpoch / noteBan),
 * another web instance sees it within the cache time.
 */

let epochs = new Map<string, number>();
let bans = new Map<string, number>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

async function reload(db: Pick<Db, "execute">, now: number): Promise<void> {
  const kinds = sql.join(SESSION_BLOCKING_SANCTIONS.map((k) => sql`${k}`), sql`, `);
  const [e, b] = await Promise.all([
    db.execute<{ id: string; session_epoch: number }>(sql`select id::text as id, session_epoch from users where session_epoch > 0`),
    db.execute<{ user_id: string; forever: boolean; until: Date | string | null }>(sql`
      select user_id::text as user_id, bool_or(until is null) as forever, max(until) as until from user_sanctions
      where kind in (${kinds}) and revoked_at is null and (until is null or until > ${new Date(now)})
      group by user_id`),
  ]);
  epochs = new Map(e.rows.map((r) => [r.id.toLowerCase(), Number(r.session_epoch)]));
  bans = new Map(b.rows.map((r) => [r.user_id.toLowerCase(), r.forever || r.until === null ? Infinity : new Date(r.until).getTime()]));
  loadedAt = now;
}

async function fresh(db: Pick<Db, "execute">, now: number): Promise<void> {
  if (now - loadedAt <= INTEGRITY.SESSION_CACHE_MS) return;
  loading ??= reload(db, now).finally(() => {
    loading = null;
  });
  try {
    await loading;
  } catch {
    // DB hiccup: keep the last lists rather than failing every request.
  }
}

export type SessionGate = "ok" | "stale" | "banned";

/** Whether a registered session may act: its epoch is current and the account is not banned. */
export async function sessionGate(db: Pick<Db, "execute">, userId: string, sessionEpoch: number | undefined, now = Date.now()): Promise<SessionGate> {
  await fresh(db, now);
  const id = userId.toLowerCase();
  const epoch = epochs.get(id) ?? 0;
  if ((sessionEpoch ?? 0) < epoch) return "stale";
  const until = bans.get(id);
  if (until !== undefined && until > now) return "banned";
  return "ok";
}

/** Whether the account is banned now (from the cache). */
export async function isBanned(db: Pick<Db, "execute">, userId: string, now = Date.now()): Promise<boolean> {
  await fresh(db, now);
  const until = bans.get(userId.toLowerCase());
  return until !== undefined && until > now;
}

/** A bump in this process applies at once. */
export function noteEpoch(userId: string, epoch: number): void {
  if (epoch > 0) epochs.set(userId.toLowerCase(), epoch);
}
/** A new ban never shortens a longer one the account already has (a week's ban next to a permanent one). */
export function noteBan(userId: string, until: number | null): void {
  const id = userId.toLowerCase();
  bans.set(id, Math.max(bans.get(id) ?? -Infinity, until ?? Infinity));
}
export function noteUnban(userId: string): void {
  bans.delete(userId.toLowerCase());
}

/** Tests only. */
export function resetSessionGate(): void {
  epochs = new Map();
  bans = new Map();
  loadedAt = 0;
  loading = null;
}

/** The session fields WP-13 adds (lib/session.ts AppSession). */
export interface StampedSession {
  epoch?: number;
  authAt?: number;
}

/** The current epoch of an account (0 for an unknown id). */
export async function currentEpoch(db: Pick<Db, "execute">, userId: string): Promise<number> {
  const r = await db.execute<{ e: number }>(sql`select session_epoch as e from users where id = ${userId}::uuid`);
  return Number(r.rows[0]?.e ?? 0);
}

/**
 * A sign-in (password, iDos, link code, sign-up) stamps the session before save(): the account's
 * current epoch, and the time of the sign-in (re-auth, lib/integrity/reauth.ts) — only for a sign-in that
 * proves the player (`proof`, the default: a password, an iDos ticket, a new account). A link code
 * (POST /api/account/link: a sign-in or a merge by a code another session issued) proves only that its
 * user holds some session of the account — a stolen one can issue codes — so it carries no sign-in time:
 * the payout address and the late guild actions then ask for a password, iDos or the linked wallet.
 */
export async function stampSession(
  db: Pick<Db, "execute">,
  session: StampedSession,
  userId: string,
  now = Date.now(),
  opts: { proof?: boolean } = {},
): Promise<void> {
  session.epoch = await currentEpoch(db, userId);
  if (opts.proof === false) delete session.authAt;
  else session.authAt = now;
}

/**
 * «Log out everywhere» / an admin reset: the account's epoch + 1 (returned); older sessions die. Inside a
 * transaction the caller tells the cache (noteEpoch) after the commit — a rolled-back bump must not end the
 * account's sessions here; on a plain connection (`db`, autocommit) the cache learns of it at once.
 */
export async function bumpEpoch(q: Db | Tx, userId: string, opts: { inTx?: boolean } = {}): Promise<number> {
  const r = await q.execute<{ e: number }>(sql`
    update users set session_epoch = session_epoch + 1 where id = ${userId}::uuid returning session_epoch as e`);
  const e = Number(r.rows[0]?.e ?? 0);
  if (!opts.inTx) noteEpoch(userId, e);
  return e;
}
