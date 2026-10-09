/**
 * Pure part of the iDos → main player import (scripts/migrate-idos-db.ts): which users go over, their
 * nicknames, how an item lands in main, the CR entry. No database access here (transform.test.ts).
 */

/** Our nickname rules: 2–16 of [a-zA-Z0-9_] (lib/idos/bridge-protocol.ts nicknameBase). */
export const NICK_MAX = 16;

/** Item states that come over (as in_stash). Everything else is dropped. */
export const IMPORTED_ITEM_STATES = ["in_stash", "listed", "in_raid"] as const;

/** item_events reason/ref of the final journal row every imported item gets. */
export const IMPORT_EVENT_REASON = "idos_import";
export const IMPORT_EVENT_REF = "idos-db";
/** credit_ledger reason of the one CR entry per imported user (ref = the user id). */
export const CREDIT_REASON = "idos_import";

/** URL without the password, for logs. */
export function maskUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return "<unparsable url>";
  }
}

/** host:port/db key of a postgres URL (user/password/params ignored), to refuse source == target. */
export function dbKey(url: string): string {
  const u = new URL(url);
  const host = (u.hostname || "localhost").toLowerCase().replace(/^127\.0\.0\.1$|^\[::1\]$/, "localhost");
  const port = u.port || "5432";
  const db = decodeURIComponent(u.pathname.replace(/^\//, "")) || decodeURIComponent(u.username) || "";
  return `${host}:${port}/${db}`;
}

/**
 * First free nickname for `nick` (case-insensitive against `takenLower`): the nick itself, then
 * `<nick>_idos`, then `<nick>_2`, `_3` … The stem is cut so the result stays within NICK_MAX.
 */
export function pickNickname(nick: string, takenLower: ReadonlySet<string>): string {
  if (!takenLower.has(nick.toLowerCase())) return nick;
  const withSuffix = (suffix: string) => `${nick.slice(0, NICK_MAX - suffix.length)}${suffix}`;
  const first = withSuffix("_idos");
  if (!takenLower.has(first.toLowerCase())) return first;
  for (let n = 2; n < 100_000; n++) {
    const c = withSuffix(`_${n}`);
    if (!takenLower.has(c.toLowerCase())) return c;
  }
  throw new Error(`no free nickname for ${nick}`);
}

export interface SrcUser {
  id: string;
  email: string;
  nickname: string;
  idos_user_id: string | null;
  wallet_pubkey: string | null;
  balance_cents: string | number | bigint;
  credits: string | number;
}

export interface MainUserRef {
  id: string;
  nickname: string;
  email: string;
  idos_user_id: string | null;
  wallet_pubkey: string | null;
}

export interface SkippedUser {
  id: string;
  nickname: string;
  idosUserId: string | null;
  /** already_imported: same id / idos_user_id in main. email_taken: same email, other account. */
  reason: "already_imported" | "idos_user_taken" | "email_taken";
  mainId: string;
  mainNickname: string;
}

export interface PlannedUser<U extends SrcUser = SrcUser> {
  src: U;
  nickname: string;
  /** Set when the nickname had to change. */
  renamedFrom?: string;
  /** Linked wallet dropped because another main account already has it. */
  walletDropped: boolean;
  /** balance_cents was not 0 on iDos: reported, imported as 0. */
  moneyDroppedCents: string | null;
}

export interface UserPlan<U extends SrcUser = SrcUser> {
  import: PlannedUser<U>[];
  skipped: SkippedUser[];
}

/**
 * Users to import. A source user whose id or idos_user_id already exists in main is skipped (that is
 * what makes a re-run import nothing) and so is one whose email belongs to another main account; all
 * skips are reported for a manual merge. Nicknames are made unique against main and against the
 * users imported before them (source order = created_at).
 */
export function planUsers<U extends SrcUser>(src: readonly U[], main: readonly MainUserRef[]): UserPlan<U> {
  const byId = new Map(main.map((m) => [m.id, m]));
  const byIdos = new Map(main.filter((m) => m.idos_user_id).map((m) => [m.idos_user_id!, m]));
  const byEmail = new Map(main.map((m) => [m.email.toLowerCase(), m]));
  const wallets = new Set(main.map((m) => m.wallet_pubkey).filter((w): w is string => !!w));
  const taken = new Set(main.map((m) => m.nickname.toLowerCase()));
  const out: UserPlan<U> = { import: [], skipped: [] };
  for (const u of src) {
    const skip = (reason: SkippedUser["reason"], m: MainUserRef) =>
      out.skipped.push({ id: u.id, nickname: u.nickname, idosUserId: u.idos_user_id, reason, mainId: m.id, mainNickname: m.nickname });
    const sameId = byId.get(u.id);
    if (sameId) {
      skip("already_imported", sameId);
      continue;
    }
    const sameIdos = u.idos_user_id ? byIdos.get(u.idos_user_id) : undefined;
    if (sameIdos) {
      skip("idos_user_taken", sameIdos);
      continue;
    }
    const sameEmail = byEmail.get(u.email.toLowerCase());
    if (sameEmail) {
      skip("email_taken", sameEmail);
      continue;
    }
    const nickname = pickNickname(u.nickname, taken);
    taken.add(nickname.toLowerCase());
    byEmail.set(u.email.toLowerCase(), { id: u.id, nickname, email: u.email, idos_user_id: u.idos_user_id, wallet_pubkey: null });
    const walletDropped = !!u.wallet_pubkey && wallets.has(u.wallet_pubkey);
    if (u.wallet_pubkey && !walletDropped) wallets.add(u.wallet_pubkey);
    const cents = BigInt(u.balance_cents);
    out.import.push({
      src: u,
      nickname,
      renamedFrom: nickname === u.nickname ? undefined : u.nickname,
      walletDropped,
      moneyDroppedCents: cents === 0n ? null : cents.toString(),
    });
  }
  return out;
}

/**
 * CR decision: the user is inserted with their iDos balance and ONE credit_ledger row
 * (reason idos_import, ref = user id, delta = credits − START) — so main's
 * `credits = START + Σ credit_ledger` holds even if the iDos journal was off. Their iDos ledger rows
 * (autosell, fees … refs to raids that are not imported) are not copied. null = no row (delta 0).
 */
export function creditEntry(credits: number, start: number): { delta: number; balanceAfter: number } | null {
  const delta = credits - start;
  return delta === 0 ? null : { delta, balanceAfter: credits };
}

export interface SrcItem {
  id: string;
  state: string;
  owner_id: string | null;
  match_id: string | null;
  loadout_id: string | null;
  chain_asset: string | null;
  version: number;
}

export type ItemPlan =
  | {
      action: "import";
      /** State and owner before the import (the final journal row's from_*). */
      fromState: string;
      fromOwner: string;
      ownerId: string;
      returnedFromRaid: boolean;
      unlisted: boolean;
      /** chain_asset cleared: the asset sits in the iDos game vault, main's vault can't move it. */
      chainAssetDropped: boolean;
    }
  | { action: "drop"; reason: string };

/**
 * How one source item lands in main. Owned stash / listed / own-gear-in-raid items of an imported
 * user come over as in_stash of that user; a pool allocation in a raid (no owner), lost_pool,
 * treasury, destroyed, onchain and everything owned by a user not imported is dropped.
 */
export function planItem(item: SrcItem, imported: ReadonlySet<string>): ItemPlan {
  if (!item.owner_id) return { action: "drop", reason: `${item.state}_unowned` };
  if (!imported.has(item.owner_id)) return { action: "drop", reason: "owner_not_imported" };
  if (!(IMPORTED_ITEM_STATES as readonly string[]).includes(item.state)) return { action: "drop", reason: item.state };
  return {
    action: "import",
    fromState: item.state,
    fromOwner: item.owner_id,
    ownerId: item.owner_id,
    returnedFromRaid: item.state === "in_raid",
    unlisted: item.state === "listed",
    chainAssetDropped: !!item.chain_asset,
  };
}

/** Friend pairs where both sides are imported. */
export function keepFriendships<F extends { user_lo: string; user_hi: string }>(rows: readonly F[], imported: ReadonlySet<string>): F[] {
  return rows.filter((f) => imported.has(f.user_lo) && imported.has(f.user_hi));
}
