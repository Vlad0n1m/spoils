/**
 * Read-only view of the SPOILS payment rails for admins (GET /api/admin/spoils-pay): season pool
 * balances, totals by reason and backend, what is owed (pool part of iDos spends not moved yet,
 * iDos refunds, duplicate wallet payments) and the latest intents. Nothing here writes.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { formatBase } from "./rules";

export interface AdminSpoilsPay {
  pools: Array<{ seasonId: string; onchain: string; owed: string; moved: string; owedNotMoved: string; total: string }>;
  byReason: Array<{ reason: string; backend: string | null; status: string; count: number; spoils: string }>;
  splitsBySettlement: Array<{ seasonId: string; kind: string; settlement: string; spoils: string }>;
  refundsOwed: Array<{ id: string; userId: string; reason: string; spoils: string; detail: unknown; at: number }>;
  duplicates: Array<{ intentId: string; signature: string | null; payer: string | null; spoils: string; at: number }>;
  grantErrors: Array<{ id: string; reason: string; refId: string; error: string; at: number }>;
  recent: Array<{
    id: string;
    userId: string;
    nickname: string | null;
    reason: string;
    refId: string;
    status: string;
    backend: string | null;
    spoils: string;
    usdCents: number | null;
    signature: string | null;
    createdAt: number;
  }>;
}

const t = (v: Date | string | null) => (v ? new Date(v).getTime() : 0);

export async function adminSpoilsPay(db: Db, limit = 50): Promise<AdminSpoilsPay> {
  const [pools, byReason, splits, refunds, dups, grantErrors, recent] = await Promise.all([
    db.execute<{ season_id: string; onchain_base: string; owed_base: string; moved_base: string }>(
      sql`select season_id, onchain_base, owed_base, moved_base from spoils_season_pool order by season_id`,
    ),
    db.execute<{ reason: string; backend: string | null; status: string; n: number; base: string }>(sql`
      select reason, backend, status, count(*)::int as n, coalesce(sum(amount_base), 0)::text as base
      from spoils_intents group by reason, backend, status order by reason, backend, status`),
    db.execute<{ season_id: string; kind: string; settlement: string; base: string }>(sql`
      select season_id, kind, settlement, sum(amount_base)::text as base
      from spoils_pay_splits group by season_id, kind, settlement order by season_id, kind, settlement`),
    db.execute<{ id: string; user_id: string; reason: string; amount_base: string; detail: unknown; updated_at: Date }>(sql`
      select id, user_id, reason, amount_base, detail, updated_at from spoils_intents where status = 'refund_owed' order by updated_at desc limit ${limit}`),
    db.execute<{ intent_id: string; signature: string | null; payer: string | null; amount_base: string; created_at: Date }>(sql`
      select intent_id, signature, payer, amount_base, created_at from spoils_payments where duplicate order by created_at desc limit ${limit}`),
    db.execute<{ id: string; reason: string; ref_id: string; grant_error: string; updated_at: Date }>(sql`
      select id, reason, ref_id, grant_error, updated_at from spoils_intents
      where status = 'paid' and grant_error is not null order by updated_at desc limit ${limit}`),
    db.execute<{
      id: string;
      user_id: string;
      nickname: string | null;
      reason: string;
      ref_id: string;
      status: string;
      backend: string | null;
      amount_base: string;
      usd_cents: number | null;
      signature: string | null;
      created_at: Date;
    }>(sql`
      select i.id, i.user_id, u.nickname, i.reason, i.ref_id, i.status, i.backend, i.amount_base, i.usd_cents,
             p.signature, i.created_at
      from spoils_intents i
      left join users u on u.id = i.user_id
      left join spoils_payments p on p.intent_id = i.id and not p.duplicate
      order by i.created_at desc limit ${limit}`),
  ]);
  return {
    pools: pools.rows.map((p) => {
      const onchain = BigInt(p.onchain_base);
      const owed = BigInt(p.owed_base);
      const moved = BigInt(p.moved_base);
      return {
        seasonId: p.season_id,
        onchain: formatBase(onchain),
        owed: formatBase(owed),
        moved: formatBase(moved),
        owedNotMoved: formatBase(owed - moved),
        total: formatBase(onchain + owed),
      };
    }),
    byReason: byReason.rows.map((r) => ({ reason: r.reason, backend: r.backend, status: r.status, count: Number(r.n), spoils: formatBase(r.base) })),
    splitsBySettlement: splits.rows.map((s) => ({ seasonId: s.season_id, kind: s.kind, settlement: s.settlement, spoils: formatBase(s.base) })),
    refundsOwed: refunds.rows.map((r) => ({ id: r.id, userId: r.user_id, reason: r.reason, spoils: formatBase(r.amount_base), detail: r.detail, at: t(r.updated_at) })),
    duplicates: dups.rows.map((d) => ({ intentId: d.intent_id, signature: d.signature, payer: d.payer, spoils: formatBase(d.amount_base), at: t(d.created_at) })),
    grantErrors: grantErrors.rows.map((g) => ({ id: g.id, reason: g.reason, refId: g.ref_id, error: g.grant_error, at: t(g.updated_at) })),
    recent: recent.rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      nickname: r.nickname,
      reason: r.reason,
      refId: r.ref_id,
      status: r.status,
      backend: r.backend,
      spoils: formatBase(r.amount_base),
      usdCents: r.usd_cents,
      signature: r.signature,
      createdAt: t(r.created_at),
    })),
  };
}
