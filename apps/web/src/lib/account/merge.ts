import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { isIdosAccountEmail } from "../edition";
import type { Db, Tx } from "../inventory/db";
import { applyMove, lockItem } from "../inventory/transition";
import { partyShouldDissolve } from "../social/rules";
import { dropUnusedCodes } from "./link";
import { BASE, SEASON_RULES } from "@extract/shared";
import { openFlagCount } from "../integrity/flags";
import { linkMergedPair } from "../integrity/graph";
import { inheritPayoutDest, payoutDestLocks } from "../integrity/payout-dest";
import { seasonRosterMembers } from "../integrity/membership";
import { inMergeLock, seasonLocks } from "../integrity/season-clock";
import { listSeasons, seasonNow, type SeasonInfo } from "../season/config";
import { boardTopGuildIds } from "../season/points";
import { chatContextChanged, mergeChat, partyChatChanged } from "../chat/membership";
import { lastMemberBlock, removeMember } from "../guild/members";

/**
 * Merging two accounts of one player (POST /api/account/link with confirm). The account with more
 * XP (tie: the older one) is the primary and keeps living; the other (secondary) hands over
 * everything it owns and stays behind as an empty row with merged_into = primary, so its history
 * rows that cannot move (and its email login, see below) still resolve.
 *
 * Every user-keyed table of db/schema.ts is handled in ONE transaction (executeMerge) that keeps the
 * nightly invariants (lib/admin/invariants.ts) green:
 *  - items: open market lots of the secondary are cancelled first (item back in the stash, journal
 *    'delist'), then every item it owns moves with an item_events row reason 'merge', ref = the
 *    secondary id (item_journal);
 *  - CR: a 'merge_out' credit_ledger row takes the secondary to 0, a 'merge_in' row gives the
 *    primary the same amount (credits = START + Σ ledger on both);
 *  - market money: the secondary's money_ledger rows are RE-KEYED to the primary (a negative
 *    transfer row would fail house_only_receives) and balance_cents moves with them;
 *  - the staff role moves with the owner (the secondary's old sessions must not keep /admin);
 *  - history (raids, kills, trades, deposits, on-chain ops, …) is re-keyed; per-day state
 *    (quest slots, weekly tasks, loadout draft, presence) keeps the primary's.
 *
 * Credentials. When the primary has only a placeholder email (an iDos-made account) and the
 * secondary has a real email + password, both MOVE to the primary and the secondary gets an
 * unusable placeholder. Otherwise the secondary KEEPS its email and its real password hash: its
 * owner can still sign in with them and the login route resolves the session to the primary
 * (merged_into). This is safe because a merged row is never usable on its own: every sign-in path
 * (login, iDos, link code) resolves the chain, and a session that still names it is dropped
 * (lib/account/merged.ts). Scrambling the hash instead would silently lock that owner out of the
 * merged account.
 */

export type MergeRefusal =
  | "wallet_conflict"
  | "idos_conflict"
  | "in_raid"
  | "pending_onchain"
  | "already_merged"
  | "open_flags"
  | "season_lock"
  | "guild_last_member";

export const REFUSAL_MESSAGES: Record<MergeRefusal, string> = {
  wallet_conflict: "Both accounts have a different Solana wallet linked. Unlink the wallet on one of them first.",
  idos_conflict: "Both accounts belong to different iDos accounts and cannot be merged.",
  in_raid: "One of the accounts is in a raid or has a locked loadout. Finish the raid or unlock the loadout first.",
  pending_onchain: "One of the accounts has an on-chain transaction in progress. Try again in a few minutes.",
  already_merged: "One of the accounts was already merged into another account.",
  open_flags: "One of the accounts is under review. Merging opens again once the review is closed.",
  season_lock: "Members of the season's top guilds can't merge accounts from the roster lock until the season payout.",
  guild_last_member: `The account that merges in is the last member of a guild with season points. Its leader disbands that guild first (it takes ${BASE.DISBAND_DELAY_MS / 3_600_000} h), or wait until the season is final.`,
};

export class MergeRefused extends Error {
  constructor(readonly code: MergeRefusal) {
    super(code);
  }
}

/** A prepared on-chain op this young may still be signed and sent (its blockhash lives ~1–2 min). */
const PREPARED_OP_LIVE_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

export interface AccountSummary {
  nickname: string;
  level: number;
  xp: number;
  credits: number;
  /** Owned items that are not destroyed or on chain. */
  items: number;
  wallet: string | null;
  idos: boolean;
  /** A real email login (not an iDos placeholder). */
  emailLogin: boolean;
}

type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  nickname: string;
  balance_cents: string;
  credits: string | number;
  xp: number;
  level: number;
  matches_played: number;
  starter_claimed_at: Date | string | null;
  wallet_pubkey: string | null;
  wallet_linked_at: Date | string | null;
  idos_user_id: string | null;
  spoils_balance: string | null;
  spoils_balance_at: Date | string | null;
  merged_into: string | null;
  role: "admin" | null;
  created_at: Date | string;
};

async function loadUsers(q: Db | Tx, ids: readonly string[], lock: boolean): Promise<Map<string, UserRow>> {
  const sorted = [...ids].sort();
  const r = await q.execute<UserRow>(sql`
    select id, email, password_hash, nickname, balance_cents::text as balance_cents, credits, xp, level, matches_played,
           starter_claimed_at, wallet_pubkey, wallet_linked_at, idos_user_id, spoils_balance::text as spoils_balance, spoils_balance_at, merged_into, role, created_at
    from users where id in (${sql.join(sorted.map((id) => sql`${id}::uuid`), sql`, `)})
    order by id ${lock ? sql`for update` : sql``}`);
  return new Map(r.rows.map((u) => [String(u.id), u]));
}

/** Higher XP is the primary; a tie goes to the older account (then the smaller id). */
export function choosePrimary<T extends { id: string; xp: number; createdAt: Date }>(a: T, b: T): { primary: T; secondary: T } {
  if (a.xp !== b.xp) return a.xp > b.xp ? { primary: a, secondary: b } : { primary: b, secondary: a };
  const ta = a.createdAt.getTime();
  const tb = b.createdAt.getTime();
  if (ta !== tb) return ta < tb ? { primary: a, secondary: b } : { primary: b, secondary: a };
  return a.id < b.id ? { primary: a, secondary: b } : { primary: b, secondary: a };
}

function pick(a: UserRow, b: UserRow): { p: UserRow; s: UserRow } {
  const wrap = (u: UserRow) => ({ id: u.id, xp: Number(u.xp), createdAt: new Date(u.created_at), u });
  const { primary, secondary } = choosePrimary(wrap(a), wrap(b));
  return { p: primary.u, s: secondary.u };
}

/** The first rule that forbids merging these two accounts, or null. */
async function refusalOf(q: Db | Tx, a: UserRow, b: UserRow, now: Date, season: SeasonInfo): Promise<MergeRefusal | null> {
  if (a.merged_into || b.merged_into) return "already_merged";
  if (a.wallet_pubkey && b.wallet_pubkey && a.wallet_pubkey !== b.wallet_pubkey) return "wallet_conflict";
  if (a.idos_user_id && b.idos_user_id && a.idos_user_id !== b.idos_user_id) return "idos_conflict";
  const ids = sql`(${a.id}::uuid, ${b.id}::uuid)`;
  const raid = await q.execute<{ n: number }>(sql`
    select (select count(*) from raid_entries where user_id in ${ids} and status = 'active')
         + (select count(*) from loadouts where user_id in ${ids} and status in ('locked', 'in_raid'))
         + (select count(*) from items where owner_id in ${ids} and state = 'in_raid') as n`);
  if (Number(raid.rows[0]?.n ?? 0) > 0) return "in_raid";
  const ops = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from onchain_ops
    where user_id in ${ids}
      and (status = 'sent' or (status = 'prepared' and created_at > ${new Date(now.getTime() - PREPARED_OP_LIVE_MS)}))`);
  if (Number(ops.rows[0]?.n ?? 0) > 0) return "pending_onchain";
  // WP-13 (GS §5.7): not while a flag on either account is open, and not for members of the board's
  // top guilds from the roster lock (T−21) until the payout — current members and the T−21 roster
  // (a member who left or was kicked after the lock still holds the score and maybe the prize, M-8).
  if ((await openFlagCount(q, [a.id, b.id])) > 0) return "open_flags";
  // The lock runs from each season's T−21 to its payout: the running season's, and — once the next season has started
  // — the season that ended and is still under review until its Final (the season running now alone missed it; WP-16).
  const lockSeasons = [season, ...(await listSeasons(q)).filter((x) => x.pointsId !== season.pointsId && !x.preseason)];
  for (const sx of lockSeasons) {
    const locks = seasonLocks(sx);
    if (!locks || !inMergeLock(locks, now.getTime())) continue;
    const top = await boardTopGuildIds(q, sx, SEASON_RULES.TOP_PLACES, now.getTime());
    const seasonFrom = locks.endsAt - SEASON_RULES.LENGTH_DAYS * DAY_MS;
    const held = await seasonRosterMembers(q, [a.id, b.id], top, { now: now.getTime(), lockAt: locks.rosterLockAt, seasonFrom });
    if (held.length > 0) return "season_lock";
  }
  // WP-12 (GS §5.7, M-6): the secondary leaves its guild through the leave code; the last member of a guild
  // with season points cannot leave it (the guild would disband without the 72 h, the veto and the lock).
  const { p, s } = pick(a, b);
  const gm = await q.execute<{ user_id: string; guild_id: string }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id from guild_members where user_id in ${ids}`);
  const sg = gm.rows.find((x) => x.user_id === String(s.id));
  const pg = gm.rows.find((x) => x.user_id === String(p.id));
  if (sg && pg && sg.guild_id !== pg.guild_id && (await lastMemberBlock(q, sg.guild_id, String(s.id), now.getTime(), season))) {
    return "guild_last_member";
  }
  return null;
}

async function summaryOf(q: Db | Tx, u: UserRow): Promise<AccountSummary> {
  const r = await q.execute<{ n: number }>(
    sql`select count(*)::int as n from items where owner_id = ${u.id}::uuid and state not in ('destroyed', 'onchain')`,
  );
  return {
    nickname: u.nickname,
    level: Number(u.level),
    xp: Number(u.xp),
    credits: Number(u.credits),
    items: Number(r.rows[0]?.n ?? 0),
    wallet: u.wallet_pubkey,
    idos: u.idos_user_id !== null,
    emailLogin: hasRealLogin(u),
  };
}

/** A real email the owner can sign in with (not an iDos / merge placeholder, a bcrypt hash). */
function hasRealLogin(u: Pick<UserRow, "email" | "password_hash">): boolean {
  return !isIdosAccountEmail(u.email) && !u.email.toLowerCase().endsWith("@merged.invalid") && !u.password_hash.startsWith("!");
}

export type MergePreview =
  | { ok: true; primaryId: string; secondaryId: string; primary: AccountSummary; secondary: AccountSummary; callerIs: "primary" | "secondary" }
  | { ok: false; error: MergeRefusal | "not_found" | "same_account" };

/** What a merge of the caller's account with the code owner's would do (nothing is written). */
export async function previewMerge(db: Db, callerUserId: string, codeOwnerId: string, now = new Date(), seasonIn?: SeasonInfo): Promise<MergePreview> {
  // The season of the T−21 lock: the `seasons` table (never the process's env fallback, lib/season/config.ts).
  const season = seasonIn ?? (await seasonNow(db, now.getTime()));
  if (callerUserId === codeOwnerId) return { ok: false, error: "same_account" };
  const rows = await loadUsers(db, [callerUserId, codeOwnerId], false);
  const a = rows.get(callerUserId);
  const b = rows.get(codeOwnerId);
  if (!a || !b) return { ok: false, error: "not_found" };
  const refusal = await refusalOf(db, a, b, now, season);
  if (refusal) return { ok: false, error: refusal };
  const { p, s } = pick(a, b);
  return {
    ok: true,
    primaryId: p.id,
    secondaryId: s.id,
    primary: await summaryOf(db, p),
    secondary: await summaryOf(db, s),
    callerIs: p.id === callerUserId ? "primary" : "secondary",
  };
}

export interface MergeResult {
  primaryId: string;
  secondaryId: string;
  nickname: string;
}

/**
 * Merges the two accounts inside `tx` (the caller runs it in one transaction together with the link
 * code's consumption). Throws MergeRefused when a rule forbids it; nothing is written then.
 */
export async function executeMergeTx(tx: Tx, callerUserId: string, codeOwnerId: string, now = new Date(), seasonIn?: SeasonInfo): Promise<MergeResult> {
  const season = seasonIn ?? (await seasonNow(tx, now.getTime()));
  if (callerUserId === codeOwnerId) throw new Error("same_account");
  // Both rows locked in id order (two merges of overlapping pairs never deadlock).
  const rows = await loadUsers(tx, [callerUserId, codeOwnerId], true);
  const a = rows.get(callerUserId);
  const b = rows.get(codeOwnerId);
  if (!a || !b) throw new Error("not_found");
  const refusal = await refusalOf(tx, a, b, now, season);
  if (refusal) throw new MergeRefused(refusal);
  const { p, s } = pick(a, b);
  const P = p.id;
  const S = s.id;
  const ref = S;

  // ---- market lots of the secondary: cancel (items back to its stash) before the items move.
  const lots = await tx.execute<{ id: string; item_id: string }>(
    sql`select id, item_id from listings where seller_id = ${S}::uuid and status in ('pending', 'active') order by id for update`,
  );
  for (const l of lots.rows) {
    await tx.execute(sql`update listings set status = 'cancelled', closed_at = ${now} where id = ${l.id}`);
    const it = await lockItem(tx, l.item_id);
    if (it && it.state === "listed") await applyMove(tx, it, { state: "in_stash" }, { reason: "delist", refId: l.id });
  }
  await tx.execute(sql`update listings set seller_id = ${P}::uuid where seller_id = ${S}::uuid`);

  // ---- items: every item the secondary owns (in the stash, or in its wallet) changes owner.
  const owned = await tx.execute<{ id: string }>(sql`select id from items where owner_id = ${S}::uuid order by id`);
  for (const { id } of owned.rows) {
    const it = await lockItem(tx, id);
    if (!it || it.ownerId !== S) continue;
    await applyMove(tx, it, { state: it.state, ownerId: P }, { reason: "merge", refId: ref });
  }

  // ---- fungible stash: sum the stacks.
  await tx.execute(sql`
    insert into stash_stacks (user_id, def_id, qty)
    select ${P}::uuid, def_id, qty from stash_stacks where user_id = ${S}::uuid
    on conflict (user_id, def_id) do update set qty = stash_stacks.qty + excluded.qty`);
  await tx.execute(sql`delete from stash_stacks where user_id = ${S}::uuid`);

  // ---- loadouts (only closed ones exist: an active one refuses the merge); draft: keep the primary's.
  await tx.execute(sql`update loadouts set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`delete from loadout_drafts where user_id = ${S}::uuid`);

  // ---- CR: merge_out on the secondary, merge_in on the primary (credits = START + Σ ledger on both).
  const sCredits = Number(s.credits);
  const pCredits = Number(p.credits);
  if (sCredits > 0) {
    await tx.execute(sql`
      insert into credit_ledger (user_id, delta, reason, ref_id, balance_after, at)
      values (${S}::uuid, ${-sCredits}, 'merge_out', ${ref}, 0, ${now}),
             (${P}::uuid, ${sCredits}, 'merge_in', ${ref}, ${pCredits + sCredits}, ${now})`);
  }

  // ---- market money: re-key the journal, move the balance with it.
  const clash = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from money_ledger s join money_ledger p
      on p.account = ${P} and p.reason = s.reason and p.ref_id = s.ref_id
    where s.account = ${S}`);
  if (Number(clash.rows[0]?.n ?? 0) > 0) throw new Error("money_ledger_clash");
  await tx.execute(sql`update money_ledger set account = ${P} where account = ${S}`);

  // ---- history re-keyed to the primary.
  await tx.execute(sql`update deposits set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update withdrawals set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update raid_exits set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update raid_entries set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update pvp_kills set killer_id = ${P}::uuid where killer_id = ${S}::uuid`);
  await tx.execute(sql`update pvp_kills set victim_id = ${P}::uuid where victim_id = ${S}::uuid`);
  await tx.execute(sql`update dog_tag_payouts set extractor_id = ${P}::uuid where extractor_id = ${S}::uuid`);
  await tx.execute(sql`update dog_tag_payouts set victim_key = ${P} where victim_key = ${S}`);
  await tx.execute(sql`update trades set seller_id = ${P}::uuid where seller_id = ${S}::uuid`);
  await tx.execute(sql`update trades set buyer_id = ${P}::uuid where buyer_id = ${S}::uuid`);
  await tx.execute(sql`update match_participants set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`
    update match_instant_payouts m set user_id = ${P}::uuid where m.user_id = ${S}::uuid
      and not exists (select 1 from match_instant_payouts x where x.match_id = m.match_id and x.user_id = ${P}::uuid)`);
  await tx.execute(sql`update onchain_ops set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update seeker_claims set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update bug_reports set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`
    update idos_orders o set user_id = ${P}::uuid where o.user_id = ${S}::uuid
      and not exists (select 1 from idos_orders x where x.user_id = ${P}::uuid and x.request_id = o.request_id)`);
  // SPOILS task grants (lib/idos/spoils-grants.ts): they belong to the iDos account, which moves to
  // the primary with idos_user_id (two different iDos accounts refuse the merge). The grant ids keep
  // the secondary's id: they are the iDos script's dedup keys and may already have been sent.
  await tx.execute(sql`update spoils_grants set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  // SPOILS payment intents (lib/spoils-pay): the purchases and their payments follow the player.
  await tx.execute(sql`update spoils_intents set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  // Guilds on SPOILS + seasons (migration 030): guild orders follow the payer; a season pass moves for
  // the seasons the primary has none (both had one: the primary's stays, the secondary's payment stays
  // on record through its intent); season points rows are re-keyed (source + ref is unique without the
  // user, so nothing clashes): the personal contribution follows the player, the guild totals do not change.
  await tx.execute(sql`update guild_create_orders set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  // GS §5.7 / Z-1 (WP-13): a pass moved by a merge counts as bought at the merge.
  await tx.execute(sql`
    update season_passes s set user_id = ${P}::uuid, created_at = ${now} where s.user_id = ${S}::uuid
      and not exists (select 1 from season_passes x where x.user_id = ${P}::uuid and x.season_id = s.season_id)`);
  await tx.execute(sql`delete from season_passes where user_id = ${S}::uuid`);
  await tx.execute(sql`update season_points set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  // Social tasks (lib/idos/spoils-social-db.ts): a task done (or started) by the secondary moves unless
  // the primary has that task already (its row wins; a done one beats a started one). The Telegram
  // binding moves when the primary has none (one Telegram account per SPOILS account).
  await tx.execute(sql`
    delete from social_task_progress p where p.user_id = ${P}::uuid and p.status = 'started'
      and exists (select 1 from social_task_progress s where s.user_id = ${S}::uuid and s.task_id = p.task_id and s.status = 'done')`);
  await tx.execute(sql`
    update social_task_progress s set user_id = ${P}::uuid where s.user_id = ${S}::uuid
      and not exists (select 1 from social_task_progress x where x.user_id = ${P}::uuid and x.task_id = s.task_id)`);
  await tx.execute(sql`delete from social_task_progress where user_id = ${S}::uuid`);
  await tx.execute(sql`
    delete from social_tg_links p where p.user_id = ${P}::uuid and p.tg_user_id is null
      and exists (select 1 from social_tg_links s where s.user_id = ${S}::uuid and s.tg_user_id is not null)`);
  await tx.execute(sql`
    update social_tg_links set user_id = ${P}::uuid where user_id = ${S}::uuid
      and not exists (select 1 from social_tg_links x where x.user_id = ${P}::uuid)`);
  await tx.execute(sql`delete from social_tg_links where user_id = ${S}::uuid`);
  // Integrity (WP-13, GS §5.7, §8): sanctions and appeals follow the player (a merge never washes a
  // ban off); the two ids stay a linked pair in account_links, and the secondary keeps its own links and
  // session marks (it remains a node of the graph); quest SPOILS counted for the pool add up; the
  // primary keeps its payout address, or takes the secondary's when it has none — for the primary that is
  // an address set now (Z-6 after T−14, payout-dest.ts inheritPayoutDest).
  await tx.execute(sql`update user_sanctions set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update sanction_appeals set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await linkMergedPair(tx, P, S, now);
  await tx.execute(sql`
    insert into spoils_faucet (user_id, season_id, received_base, idos_spent_base, pool_skipped_base, updated_at)
    select ${P}::uuid, season_id, received_base, idos_spent_base, pool_skipped_base, ${now} from spoils_faucet where user_id = ${S}::uuid
    on conflict (user_id, season_id) do update set
      received_base = spoils_faucet.received_base + excluded.received_base,
      idos_spent_base = spoils_faucet.idos_spent_base + excluded.idos_spent_base,
      pool_skipped_base = spoils_faucet.pool_skipped_base + excluded.pool_skipped_base,
      updated_at = excluded.updated_at`);
  await tx.execute(sql`delete from spoils_faucet where user_id = ${S}::uuid`);
  // Z-6: flagged for every season whose payouts the inherited address can reach (an ended one still paying, too).
  await inheritPayoutDest(tx, P, S, seasonIn ? seasonLocks(season) : await payoutDestLocks(tx, now.getTime()), now);
  await tx.execute(sql`update users set payout_dest = null, payout_dest_at = null, session_epoch = session_epoch + 1 where id = ${S}::uuid`);
  // Older merges into the secondary now point straight at the primary.
  await tx.execute(sql`update users set merged_into = ${P}::uuid where merged_into = ${S}::uuid`);

  // ---- daily / weekly tasks: the primary's slots stay; finished-task log rows move where free.
  await tx.execute(sql`delete from quest_slots where user_id = ${S}::uuid`);
  await tx.execute(sql`
    update quest_log q set user_id = ${P}::uuid where q.user_id = ${S}::uuid
      and not exists (select 1 from quest_log x where x.user_id = ${P}::uuid and x.day = q.day and x.slot = q.slot)`);
  await tx.execute(sql`delete from pass_weekly where user_id = ${S}::uuid`);

  // ---- Alpha Pass AP: the larger total wins (its log moves / stays), the other log is dropped.
  const ap = await tx.execute<{ p: number; s: number }>(sql`
    select coalesce(sum(ap) filter (where user_id = ${P}::uuid), 0)::int as p,
           coalesce(sum(ap) filter (where user_id = ${S}::uuid), 0)::int as s
    from pass_ap_log where user_id in (${P}::uuid, ${S}::uuid)`);
  if (Number(ap.rows[0]?.s ?? 0) > Number(ap.rows[0]?.p ?? 0)) {
    await tx.execute(sql`delete from pass_ap_log where user_id = ${P}::uuid`);
    await tx.execute(sql`update pass_ap_log set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  } else {
    await tx.execute(sql`delete from pass_ap_log where user_id = ${S}::uuid`);
  }

  // ---- cosmetics owned: union.
  await tx.execute(sql`
    insert into pass_unlocks (user_id, reward_id, source, at)
    select ${P}::uuid, reward_id, source, at from pass_unlocks where user_id = ${S}::uuid
    on conflict do nothing`);
  await tx.execute(sql`delete from pass_unlocks where user_id = ${S}::uuid`);

  // ---- survey: keep the primary's, else take the secondary's.
  await tx.execute(sql`
    update alpha_survey set user_id = ${P}::uuid where user_id = ${S}::uuid
      and not exists (select 1 from alpha_survey where user_id = ${P}::uuid)`);

  // ---- social.
  await mergeFriendships(tx, P, S);
  await leaveParties(tx, S, now);
  await mergeGuild(tx, P, S, now, season);
  await tx.execute(sql`delete from user_presence where user_id = ${S}::uuid`);
  await tx.execute(sql`delete from wallet_link_nonces where user_id = ${S}::uuid`);
  await dropUnusedCodes(tx, S);

  // ---- the user rows. Unique columns (wallet, iDos id, email) are cleared on the secondary first.
  const moveWallet = !p.wallet_pubkey && s.wallet_pubkey !== null;
  const moveIdos = !p.idos_user_id && s.idos_user_id !== null;
  const moveLogin = !hasRealLogin(p) && hasRealLogin(s);
  const sMoney = BigInt(s.balance_cents);
  await tx.execute(sql`
    update users set
      credits = 0,
      balance_cents = 0,
      xp = 0,
      level = 1,
      matches_played = 0,
      role = null,
      merged_into = ${P}::uuid
      ${moveWallet ? sql`, wallet_pubkey = null, wallet_linked_at = null` : sql``}
      ${moveIdos ? sql`, idos_user_id = null, spoils_balance = null, spoils_balance_at = null` : sql``}
      ${moveLogin ? sql`, email = ${`merged-${S}@merged.invalid`}, password_hash = ${`!merged:${randomBytes(16).toString("hex")}`}` : sql``}
    where id = ${S}::uuid`);
  await tx.execute(sql`
    update users set
      credits = credits + ${sCredits},
      balance_cents = balance_cents + ${sMoney.toString()}::bigint,
      xp = greatest(xp, ${Number(s.xp)}),
      level = greatest(level, ${Number(s.level)}),
      matches_played = matches_played + ${Number(s.matches_played)},
      role = coalesce(role, ${s.role}),
      starter_claimed_at = coalesce(starter_claimed_at, ${s.starter_claimed_at ? new Date(s.starter_claimed_at) : null})
      ${moveWallet ? sql`, wallet_pubkey = ${s.wallet_pubkey}, wallet_linked_at = ${s.wallet_linked_at ? new Date(s.wallet_linked_at) : now}` : sql``}
      ${moveIdos ? sql`, idos_user_id = ${s.idos_user_id}, spoils_balance = ${s.spoils_balance}::numeric, spoils_balance_at = ${s.spoils_balance_at ? new Date(s.spoils_balance_at) : null}` : sql``}
      ${moveLogin ? sql`, email = ${s.email}, password_hash = ${s.password_hash}` : sql``}
    where id = ${P}::uuid`);

  return { primaryId: P, secondaryId: S, nickname: p.nickname };
}

/** executeMergeTx in its own transaction. */
export async function executeMerge(db: Db, callerUserId: string, codeOwnerId: string, now = new Date(), season?: SeasonInfo): Promise<MergeResult> {
  return db.transaction((tx) => executeMergeTx(tx, callerUserId, codeOwnerId, now, season));
}

/**
 * Guild membership (docs/GUILDS.md: it moves with the other user-keyed tables). The secondary's
 * membership moves to the primary when the primary has no guild (role, join date and recruit seat kept);
 * otherwise the primary keeps its own guild and the secondary leaves its one through the same leave code
 * as a player's own leave (WP-12, GS §5.7, lib/guild/members.ts removeMember: the history span closes as
 * `left` with reason `merge` — for the score it is a leave, M-4 — a leader hands over to the successor,
 * the last member out disbands it — refused for a guild with season points, M-6: guild_last_member — a
 * freed main seat goes to a recruit). The secondary's history spans,
 * rations, journal lines and storage deposits follow the primary (its season points do too). Invites and
 * requests follow where they do not clash; the leave pause keeps the later end of the two.
 */
async function mergeGuild(tx: Tx, P: string, S: string, now: Date, season: SeasonInfo): Promise<void> {
  const r = await tx.execute<{ user_id: string; guild_id: string; role: string }>(sql`
    select user_id, guild_id, role from guild_members where user_id in (${P}::uuid, ${S}::uuid) for update`);
  const p = r.rows.find((x) => String(x.user_id) === P);
  const s = r.rows.find((x) => String(x.user_id) === S);
  if (s && !p) {
    await tx.execute(sql`update guild_members set user_id = ${P}::uuid where user_id = ${S}::uuid`);
    await tx.execute(sql`update guild_pending_actions set target_id = ${P}::uuid where target_id = ${S}::uuid and status = 'pending'`);
    // WP-14 client: the primary's Guild tab and the Guild panel's chat get the guild's channel at once (lib/chat/membership.ts).
    await chatContextChanged(tx, P);
  } else if (s && p) {
    await tx.execute(sql`select 1 from guilds where id = ${s.guild_id}::uuid for update`);
    const nick = await tx.execute<{ nickname: string }>(sql`select nickname from users where id = ${S}::uuid`);
    const out = await removeMember(tx, String(s.guild_id), S, "left", now.getTime(), {
      reason: "merge",
      line: `${nick.rows[0]?.nickname ?? "A member"} left`,
      cooldown: false,
      season,
    });
    // refusalOf checked it before the guild lock; a member who left since is caught here (the merge rolls back).
    if (out.blocked) throw new MergeRefused("guild_last_member");
  }
  // WP-12: the secondary's guild history follows the player (all its spans are closed or moved by now).
  await tx.execute(sql`
    update guild_member_history set ended_at = ${now}, "end" = 'left', reason = 'merge'
    where user_id = ${P}::uuid and ended_at is null and exists (select 1 from guild_member_history h where h.user_id = ${S}::uuid and h.ended_at is null)`);
  await tx.execute(sql`update guild_member_history set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`
    update guild_rations r set user_id = ${P}::uuid where r.user_id = ${S}::uuid
      and not exists (select 1 from guild_rations x where x.user_id = ${P}::uuid and x.day = r.day)`);
  await tx.execute(sql`delete from guild_rations where user_id = ${S}::uuid`);
  await tx.execute(sql`update guild_base_log set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update guild_storage set deposited_by = ${P}::uuid where deposited_by = ${S}::uuid`);
  await tx.execute(sql`update guild_pending_actions set actor_id = ${P}::uuid where actor_id = ${S}::uuid`);
  await tx.execute(sql`
    update guild_donations d set user_id = ${P}::uuid where d.user_id = ${S}::uuid
      and not exists (select 1 from guild_donations x where x.user_id = ${P}::uuid and x.request_id = d.request_id)`);
  const inGuild = Boolean(p || s);
  if (inGuild) {
    await tx.execute(sql`delete from guild_invites where to_id = ${S}::uuid`);
    await tx.execute(sql`delete from guild_requests where user_id = ${S}::uuid`);
  } else {
    await tx.execute(sql`
      update guild_invites i set to_id = ${P}::uuid where i.to_id = ${S}::uuid
        and not exists (select 1 from guild_invites x where x.guild_id = i.guild_id and x.to_id = ${P}::uuid)`);
    await tx.execute(sql`delete from guild_invites where to_id = ${S}::uuid`);
    await tx.execute(sql`
      update guild_requests q set user_id = ${P}::uuid where q.user_id = ${S}::uuid
        and not exists (select 1 from guild_requests x where x.guild_id = q.guild_id and x.user_id = ${P}::uuid)`);
    await tx.execute(sql`delete from guild_requests where user_id = ${S}::uuid`);
  }
  await tx.execute(sql`update guild_invites set from_id = ${P}::uuid where from_id = ${S}::uuid`);
  await tx.execute(sql`
    insert into guild_cooldowns (user_id, until) select ${P}::uuid, until from guild_cooldowns where user_id = ${S}::uuid
    on conflict (user_id) do update set until = greatest(guild_cooldowns.until, excluded.until)`);
  await tx.execute(sql`delete from guild_cooldowns where user_id = ${S}::uuid`);
  await tx.execute(sql`update guilds set created_by = ${P}::uuid where created_by = ${S}::uuid`);
  await mergeChat(tx, P, S);
  await tx.execute(sql`delete from party_requests where from_id = ${S}::uuid`);
}

type FriendRow = { user_lo: string; user_hi: string; requested_by: string; status: "pending" | "accepted"; created_at: Date; accepted_at: Date | null };

/**
 * Friend pairs of the secondary become the primary's: the pair with the primary itself is dropped,
 * a pair the primary already has with that player keeps the better status (accepted over pending).
 */
async function mergeFriendships(tx: Tx, P: string, S: string): Promise<void> {
  const r = await tx.execute<FriendRow>(sql`
    select user_lo, user_hi, requested_by, status, created_at, accepted_at from friendships
    where user_lo = ${S}::uuid or user_hi = ${S}::uuid for update`);
  await tx.execute(sql`delete from friendships where user_lo = ${S}::uuid or user_hi = ${S}::uuid`);
  for (const f of r.rows) {
    const other = String(f.user_lo) === S ? String(f.user_hi) : String(f.user_lo);
    if (other === P) continue;
    const [lo, hi] = P < other ? [P, other] : [other, P];
    const requestedBy = String(f.requested_by) === S ? P : other;
    await tx.execute(sql`
      insert into friendships (user_lo, user_hi, requested_by, status, created_at, accepted_at)
      values (${lo}::uuid, ${hi}::uuid, ${requestedBy}::uuid, ${f.status}, ${f.created_at}, ${f.accepted_at})
      on conflict (user_lo, user_hi) do update set
        status = 'accepted',
        accepted_at = coalesce(friendships.accepted_at, excluded.accepted_at)
      where friendships.status = 'pending' and excluded.status = 'accepted'`);
  }
}

/**
 * Takes the secondary out of every party: its membership and invites go, a party it led passes to
 * its longest member, a party left too small (and nobody invited) is dissolved — the same rules as
 * lib/social/party.ts settleParty.
 */
async function leaveParties(tx: Tx, S: string, now: Date): Promise<void> {
  const touched = await tx.execute<{ id: string }>(sql`
    select distinct id from (
      select party_id as id from party_members where user_id = ${S}::uuid
      union select id from parties where leader_id = ${S}::uuid
      union select party_id from party_invites where from_id = ${S}::uuid or to_id = ${S}::uuid) x
    order by id`);
  await tx.execute(sql`delete from party_invites where from_id = ${S}::uuid or to_id = ${S}::uuid`);
  await tx.execute(sql`delete from party_members where user_id = ${S}::uuid`);
  for (const { id } of touched.rows) {
    const locked = await tx.execute(sql`select id from parties where id = ${id}::uuid for update`);
    if (locked.rows.length === 0) continue;
    await tx.execute(sql`delete from party_invites where party_id = ${id}::uuid and expires_at <= ${now}`);
    const c = await tx.execute<{ members: number; live: number }>(sql`
      select (select count(*)::int from party_members where party_id = ${id}::uuid) as members,
             (select count(*)::int from party_invites where party_id = ${id}::uuid) as live`);
    const members = Number(c.rows[0]?.members ?? 0);
    const live = Number(c.rows[0]?.live ?? 0);
    if (members === 0 || partyShouldDissolve(members, live)) {
      // WP-14 client (§5 п. 608): the Party tab of the member left behind goes at once, as in settleParty.
      await partyChatChanged(tx, id);
      await tx.execute(sql`delete from parties where id = ${id}::uuid`);
      continue;
    }
    await tx.execute(sql`
      update parties p set leader_id = (
        select m.user_id from party_members m where m.party_id = p.id order by m.joined_at, m.user_id limit 1)
      where p.id = ${id}::uuid
        and not exists (select 1 from party_members m where m.party_id = p.id and m.user_id = p.leader_id)`);
  }
}
