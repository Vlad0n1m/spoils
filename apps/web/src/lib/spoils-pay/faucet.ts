import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { SPOILS_BASE } from "./rules";

/**
 * Quest SPOILS and the season pool (GS §8.9, WP-13). The loop it closes: alts earn quest SPOILS (up to
 * 800 a day), spend them on passes and guilds through the iDos backend, half of that lands in the pool,
 * and a cartel takes the pool back as a prize — the pool would grow from emission. So:
 *  - received quest SPOILS are a stock: spoils_grants sent / claimed / iou of the account, all of them
 *    (a preseason reward spent in the season counts), stored as received_base in its row of the season;
 *  - an iDos-backend payment adds to the pool only for the part of the account's iDos spending ABOVE
 *    that stock, the spending counted over ALL seasons (the sum of idos_spent_base of every row of the
 *    account): a quest SPOILS covers one spend, once — spent in S1 it does not cover an S2 spend again,
 *    and hoarded in S1 it still covers a spend in S2 (spoils_faucet keeps one row per season for the
 *    Payouts tab: what that season's spends were and how much pool share they skipped). The pool split
 *    of the part quest SPOILS paid moves to the owner split. Wallet payments never change (faucetShare is
 *    called for every payment and leaves them as they are);
 *  - quest rewards: at most INTEGRITY.QUEST_ACCOUNTS_PER_DEVICE_DAY account per device hash a UTC day
 *    (questDeviceFree, lib/idos/spoils-grants.ts) — only while session marks are on.
 * The admin Payouts tab shows how much of the pool came through iDos and how much of it quest SPOILS
 * paid (faucetSummary).
 */

export interface FaucetSplit {
  kind: "owner" | "pool" | "recipient";
  wallet: string | null;
  bps: number;
  /** Base units, as a decimal string. */
  amount: string;
  role?: string;
}

export interface FaucetIntent {
  user_id: string;
  season_id: string;
  amount_base: string;
  splits: FaucetSplit[];
}

/** Quest and social SPOILS the account has received (all time: the stock its iDos spends draw on), in base units. */
export async function receivedBase(q: Db | Tx, userId: string): Promise<bigint> {
  const r = await q.execute<{ s: string }>(sql`
    select coalesce(sum(amount_hint), 0)::text as s from spoils_grants
    where user_id = ${userId}::uuid and status in ('sent', 'claimed', 'iou')`);
  return BigInt(r.rows[0]?.s ?? "0") * SPOILS_BASE;
}

/**
 * The part of a spend of `amount` that quest SPOILS paid, given what the account spent through iDos
 * before and what it received (pure): the spending is counted against the received SPOILS first.
 */
export function faucetCovered(spentBefore: bigint, amount: bigint, received: bigint): bigint {
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  const covered = min(spentBefore + amount, received) - min(spentBefore, received);
  return covered < 0n ? 0n : covered > amount ? amount : covered;
}

/**
 * Moves `skipped` base units from the pool splits (in order) to the owner split (pure). Returns new
 * splits; the total never changes.
 */
export function moveToOwner(splits: readonly FaucetSplit[], skipped: bigint): FaucetSplit[] {
  if (skipped <= 0n) return splits.map((s) => ({ ...s }));
  const out = splits.map((s) => ({ ...s }));
  let left = skipped;
  for (const s of out) {
    if (s.kind !== "pool" || left === 0n) continue;
    const a = BigInt(s.amount);
    const take = a < left ? a : left;
    s.amount = (a - take).toString();
    left -= take;
  }
  const moved = skipped - left;
  const owner = out.find((s) => s.kind === "owner");
  if (owner) owner.amount = (BigInt(owner.amount) + moved).toString();
  else out.push({ kind: "owner", wallet: null, bps: 0, amount: moved.toString(), role: "faucet" });
  return out;
}

/**
 * The payment-record hook (ledger.ts recordPayment, one call line): for an iDos payment, the splits with
 * the faucet-funded share of the pool moved to the owner, and the account's faucet row updated (inside
 * the payment's transaction, row-locked). Any other backend: the splits unchanged.
 */
export async function faucetShare(tx: Tx, it: FaucetIntent, backend: string, now: Date = new Date()): Promise<FaucetSplit[]> {
  if (backend !== "idos") return it.splits;
  const amount = BigInt(it.amount_base);
  if (amount <= 0n) return it.splits;
  await tx.execute(sql`
    insert into spoils_faucet (user_id, season_id, updated_at) values (${it.user_id}::uuid, ${it.season_id}, ${now})
    on conflict (user_id, season_id) do nothing`);
  // The account's rows, locked (this season's was just made): its iDos spending over every season so far.
  const rows = await tx.execute<{ spent: string }>(sql`
    select idos_spent_base::text as spent from spoils_faucet where user_id = ${it.user_id}::uuid order by season_id for update`);
  const spentBefore = rows.rows.reduce((n, r) => n + BigInt(r.spent), 0n);
  const received = await receivedBase(tx, it.user_id);
  const covered = faucetCovered(spentBefore, amount, received);
  const pool = it.splits.filter((s) => s.kind === "pool").reduce((n, s) => n + BigInt(s.amount), 0n);
  const skipped = covered > 0n ? (pool * covered) / amount : 0n;
  await tx.execute(sql`
    update spoils_faucet set received_base = ${received.toString()}::bigint,
      idos_spent_base = idos_spent_base + ${amount.toString()}::bigint,
      pool_skipped_base = pool_skipped_base + ${skipped.toString()}::bigint, updated_at = ${now}
    where user_id = ${it.user_id}::uuid and season_id = ${it.season_id}`);
  return moveToOwner(it.splits, skipped);
}

/**
 * Quest rewards per device (GS §8.9): false when another account that shares one of this account's
 * device hashes of `day` already has a daily-task grant that day. True whenever marks are off (no rows).
 */
export async function questDeviceFree(q: Db | Tx, userId: string, day: string): Promise<boolean> {
  const r = await q.execute<{ n: number }>(sql`
    select count(distinct g.user_id)::int as n
    from session_marks m
    join session_marks o on o.kind = 'dev' and o.hash = m.hash and o.salt = m.salt and o.day = m.day and o.user_id <> m.user_id
    join spoils_grants g on g.user_id = o.user_id and g.day = ${day}::date and g.quest_slot >= 1
    where m.user_id = ${userId}::uuid and m.kind = 'dev' and m.day = ${day}::date`);
  return Number(r.rows[0]?.n ?? 0) < INTEGRITY.QUEST_ACCOUNTS_PER_DEVICE_DAY;
}

export interface FaucetSummary {
  seasonId: string;
  /** Pool from iDos spends (owed, base units as decimal strings) and the share quest SPOILS kept out of it. */
  poolFromIdos: string;
  poolSkipped: string;
  received: string;
  idosSpent: string;
  accounts: number;
}

export async function faucetSummary(db: Pick<Db, "execute">, seasonId: string): Promise<FaucetSummary> {
  const [f, p] = await Promise.all([
    db.execute<{ received: string; spent: string; skipped: string; n: number }>(sql`
      select coalesce(sum(received_base), 0)::text as received, coalesce(sum(idos_spent_base), 0)::text as spent,
        coalesce(sum(pool_skipped_base), 0)::text as skipped, count(*)::int as n
      from spoils_faucet where season_id = ${seasonId}`),
    db.execute<{ owed: string }>(sql`
      select coalesce(sum(amount_base), 0)::text as owed from spoils_pay_splits where season_id = ${seasonId} and settlement = 'owed_to_pool'`),
  ]);
  const row = f.rows[0];
  return {
    seasonId,
    poolFromIdos: p.rows[0]?.owed ?? "0",
    poolSkipped: row?.skipped ?? "0",
    received: row?.received ?? "0",
    idosSpent: row?.spent ?? "0",
    accounts: Number(row?.n ?? 0),
  };
}
