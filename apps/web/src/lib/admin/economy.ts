import { sql, type SQL } from "drizzle-orm";
import { PASS_TIERS, passTierOf } from "@extract/shared";
import type { Db } from "../inventory/db";
import { SOCIAL_TASKS } from "../idos/spoils-social";
import { spoilsRewardFor } from "../idos/spoils-rules";
import { countedActorUnless } from "./exclude";
import { fillDays, type AdminPeriod } from "./period";

/**
 * The extra sections of /admin/economy over a 7 / 30 / 90-day UTC window (the CR / house / items / KPI
 * part stays lib/admin/metrics.ts, 7 days, unchanged). Our own traffic is left out unless ?internal=1.
 * Index use:
 * - trades: trades_at_idx (at range); listings created: no created_at index, a scan of listings
 *   (small table; see the admin report);
 * - SPOILS grants: spoils_grants_day_idx (day range); title-wide budgets: spoils_grant_days /
 *   spoils_social_days primary keys; social tasks: a scan of social_task_progress (no time index);
 * - Alpha Pass: pass_ap_log and pass_unlocks have no time index, scanned (one row per award / unlock);
 * - on-chain market: onchain_ops_status_idx (status 'done', created_at range).
 */

export interface AdminEconomyExtra {
  generatedAt: number;
  days: number;
  internal: boolean;
  dayKeys: string[];
  market: {
    listingsByDay: number[];
    /** Treasury / NPC lots among them (seller_id NULL). */
    treasuryListingsByDay: number[];
    tradesByDay: number[];
    /** Minor units (balance_cents) as numbers, for the chart. */
    volumeByDay: number[];
    totals: { listings: number; treasuryListings: number; trades: number; volumeMinor: string; feeMinor: string; buyers: number; sellers: number };
    /** Listings by their current status (created inside the window). */
    listingStatus: Array<{ status: string; n: number }>;
    topTemplates: Array<{ template: string; trades: number; volumeMinor: string }>;
    onchain: Array<{ action: string; n: number }>;
  };
  spoils: {
    grantsByDay: number[];
    /** Expected SPOILS by day (daily task 100 / 200 / 500, social task reward), whatever the grant status. */
    amountByDay: number[];
    byReason: Array<{ reason: string; label: string; n: number; spoils: number }>;
    byStatus: Array<{ status: string; n: number }>;
    players: number;
    /** Title-wide counters (spoils_grant_days / spoils_social_days) of the window. */
    titleDaily: number;
    titleSocial: number;
    social: Array<{ task: string; title: string; started: number; done: number }>;
  };
  pass: {
    apByDay: number[];
    bySource: Array<{ source: string; awards: number; ap: number }>;
    players: number;
    unlocks: Array<{ source: string; n: number }>;
    unlocksByReward: Array<{ reward: string; n: number }>;
    /** All time: players by Alpha Pass tier (0 = no tier yet, players with any AP only). */
    tiers: Array<{ tier: number; n: number }>;
  };
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

const SOCIAL_BY_ID = new Map(SOCIAL_TASKS.map((t) => [t.id as string, t]));

/** Reason key of a spoils_grants row: "daily:1".."daily:3" or "social:<task>". */
export function spoilsReason(questSlot: number, grantId: string): string {
  if (questSlot > 0) return `daily:${questSlot}`;
  const task = grantId.split(":")[1] ?? "?";
  return `social:${task}`;
}

function spoilsReasonLabel(reason: string): string {
  if (reason.startsWith("daily:")) return `Дневное задание №${reason.slice(6)}`;
  const t = SOCIAL_BY_ID.get(reason.slice(7));
  return t ? `Соцзадание: ${t.title}` : `Соцзадание: ${reason.slice(7)}`;
}

/** The SPOILS a grant pays (the iDos quest reward), or 0 when unknown. */
function spoilsAmount(reason: string): number {
  if (reason.startsWith("daily:")) return spoilsRewardFor(Number(reason.slice(6))) ?? 0;
  return SOCIAL_BY_ID.get(reason.slice(7))?.reward ?? 0;
}

export async function adminEconomyExtra(db: Db, p: AdminPeriod): Promise<AdminEconomyExtra> {
  const since = new Date(p.sinceMs);
  const now = new Date(p.nowMs);
  const sinceDay = p.dayKeys[0]!;
  const lastDay = p.dayKeys[p.dayKeys.length - 1]!;
  const ex = (col: SQL) => countedActorUnless(p.internal, col);

  const [listings, listingStatus, trades, tradeTotals, topTemplates, onchain, grants, grantPlayers, titleDays, socialDays, social, ap, apPlayers, unlocks, tiers] =
    await Promise.all([
      db.execute<{ day: string; n: number; treasury: number }>(sql`
        select to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n,
          count(*) filter (where l.seller_id is null)::int as treasury
        from listings l
        where l.created_at >= ${since} and l.created_at <= ${now} and (l.seller_id is null or ${ex(sql`l.seller_id`)})
        group by 1`),
      db.execute<{ status: string; n: number }>(sql`
        select l.status::text as status, count(*)::int as n
        from listings l
        where l.created_at >= ${since} and l.created_at <= ${now} and (l.seller_id is null or ${ex(sql`l.seller_id`)})
        group by 1 order by 2 desc`),
      db.execute<{ day: string; n: number; v: string }>(sql`
        select to_char(t.at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n, sum(t.price_minor)::text as v
        from trades t
        where t.at >= ${since} and t.at <= ${now} and ${ex(sql`t.buyer_id`)}
        group by 1`),
      db.execute<{ v: string | null; fee: string | null; buyers: number; sellers: number }>(sql`
        select sum(t.price_minor)::text as v, sum(t.fee_minor)::text as fee,
          count(distinct t.buyer_id)::int as buyers, count(distinct t.seller_id)::int as sellers
        from trades t
        where t.at >= ${since} and t.at <= ${now} and ${ex(sql`t.buyer_id`)}`),
      db.execute<{ template: string; n: number; v: string }>(sql`
        select t.template, count(*)::int as n, sum(t.price_minor)::text as v
        from trades t
        where t.at >= ${since} and t.at <= ${now} and ${ex(sql`t.buyer_id`)}
        group by 1 order by 2 desc, 1 limit 10`),
      db.execute<{ action: string; n: number }>(sql`
        select o.action, count(*)::int as n
        from onchain_ops o
        where o.status = 'done' and o.created_at >= ${since} and o.created_at <= ${now} and ${ex(sql`o.user_id`)}
        group by 1 order by 2 desc`),
      db.execute<{ day: string; slot: number; grant_id: string; status: string }>(sql`
        select to_char(g.day, 'YYYY-MM-DD') as day, g.quest_slot::int as slot, g.grant_id, g.status
        from spoils_grants g
        where g.day >= ${sinceDay}::date and g.day <= ${lastDay}::date and ${ex(sql`g.user_id`)}`),
      db.execute<{ n: number }>(sql`
        select count(distinct g.user_id)::int as n from spoils_grants g
        where g.day >= ${sinceDay}::date and g.day <= ${lastDay}::date and ${ex(sql`g.user_id`)}`),
      db.execute<{ n: number }>(sql`
        select coalesce(sum(grants), 0)::int as n from spoils_grant_days where day >= ${sinceDay}::date and day <= ${lastDay}::date`),
      db.execute<{ n: number }>(sql`
        select coalesce(sum(grants), 0)::int as n from spoils_social_days where day >= ${sinceDay}::date and day <= ${lastDay}::date`),
      db.execute<{ task: string; started: number; done: number }>(sql`
        select s.task_id as task,
          count(*) filter (where s.started_at >= ${since} and s.started_at <= ${now})::int as started,
          count(*) filter (where s.status = 'done' and s.done_at >= ${since} and s.done_at <= ${now})::int as done
        from social_task_progress s
        where (s.started_at >= ${since} or s.done_at >= ${since}) and ${ex(sql`s.user_id`)}
        group by 1 order by 1`),
      db.execute<{ day: string; source: string; awards: number; ap: number }>(sql`
        select to_char(a.at at time zone 'UTC', 'YYYY-MM-DD') as day, a.source, count(*)::int as awards, sum(a.ap)::int as ap
        from pass_ap_log a
        where a.at >= ${since} and a.at <= ${now} and ${ex(sql`a.user_id`)}
        group by 1, 2`),
      db.execute<{ n: number }>(sql`
        select count(distinct a.user_id)::int as n from pass_ap_log a
        where a.at >= ${since} and a.at <= ${now} and ${ex(sql`a.user_id`)}`),
      db.execute<{ source: string; reward: string; n: number }>(sql`
        select u.source, u.reward_id as reward, count(*)::int as n
        from pass_unlocks u
        where u.at >= ${since} and u.at <= ${now} and ${ex(sql`u.user_id`)}
        group by 1, 2`),
      db.execute<{ ap: number }>(sql`
        select sum(a.ap)::int as ap from pass_ap_log a where ${ex(sql`a.user_id`)} group by a.user_id`),
    ]);

  // ---- market
  const tradeTotal = tradeTotals.rows[0];
  const listingsByDay = fillDays(p.dayKeys, listings.rows.map((r) => ({ day: r.day, v: num(r.n) })));
  const treasuryListingsByDay = fillDays(p.dayKeys, listings.rows.map((r) => ({ day: r.day, v: num(r.treasury) })));
  const tradesByDay = fillDays(p.dayKeys, trades.rows.map((r) => ({ day: r.day, v: num(r.n) })));

  // ---- SPOILS
  const reasons = new Map<string, { n: number; spoils: number }>();
  const statuses = new Map<string, number>();
  const grantDays: Array<{ day: string; v: number }> = [];
  const amountDays: Array<{ day: string; v: number }> = [];
  for (const g of grants.rows) {
    const reason = spoilsReason(num(g.slot), g.grant_id);
    const amount = spoilsAmount(reason);
    const x = reasons.get(reason) ?? { n: 0, spoils: 0 };
    x.n += 1;
    x.spoils += amount;
    reasons.set(reason, x);
    statuses.set(g.status, (statuses.get(g.status) ?? 0) + 1);
    grantDays.push({ day: g.day, v: 1 });
    amountDays.push({ day: g.day, v: amount });
  }

  // ---- pass
  const sources = new Map<string, { awards: number; ap: number }>();
  for (const r of ap.rows) {
    const x = sources.get(r.source) ?? { awards: 0, ap: 0 };
    x.awards += num(r.awards);
    x.ap += num(r.ap);
    sources.set(r.source, x);
  }
  const unlockSources = new Map<string, number>();
  const unlockRewards = new Map<string, number>();
  for (const r of unlocks.rows) {
    unlockSources.set(r.source, (unlockSources.get(r.source) ?? 0) + num(r.n));
    unlockRewards.set(r.reward, (unlockRewards.get(r.reward) ?? 0) + num(r.n));
  }
  const tierCounts = new Map<number, number>();
  for (const r of tiers.rows) {
    const t = passTierOf(num(r.ap));
    tierCounts.set(t, (tierCounts.get(t) ?? 0) + 1);
  }

  return {
    generatedAt: p.nowMs,
    days: p.days,
    internal: p.internal,
    dayKeys: p.dayKeys,
    market: {
      listingsByDay,
      treasuryListingsByDay,
      tradesByDay,
      volumeByDay: fillDays(p.dayKeys, trades.rows.map((r) => ({ day: r.day, v: num(r.v) }))),
      totals: {
        listings: listingsByDay.reduce((a, b) => a + b, 0),
        treasuryListings: treasuryListingsByDay.reduce((a, b) => a + b, 0),
        trades: tradesByDay.reduce((a, b) => a + b, 0),
        volumeMinor: tradeTotal?.v ?? "0",
        feeMinor: tradeTotal?.fee ?? "0",
        buyers: num(tradeTotal?.buyers),
        sellers: num(tradeTotal?.sellers),
      },
      listingStatus: listingStatus.rows.map((r) => ({ status: r.status, n: num(r.n) })),
      topTemplates: topTemplates.rows.map((r) => ({ template: r.template, trades: num(r.n), volumeMinor: r.v ?? "0" })),
      onchain: onchain.rows.map((r) => ({ action: r.action, n: num(r.n) })),
    },
    spoils: {
      grantsByDay: fillDays(p.dayKeys, grantDays),
      amountByDay: fillDays(p.dayKeys, amountDays),
      byReason: [...reasons.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([reason, x]) => ({ reason, label: spoilsReasonLabel(reason), n: x.n, spoils: x.spoils })),
      byStatus: [...statuses.entries()].sort((a, b) => b[1] - a[1]).map(([status, n]) => ({ status, n })),
      players: num(grantPlayers.rows[0]?.n),
      titleDaily: num(titleDays.rows[0]?.n),
      titleSocial: num(socialDays.rows[0]?.n),
      social: social.rows.map((r) => ({ task: r.task, title: SOCIAL_BY_ID.get(r.task)?.title ?? r.task, started: num(r.started), done: num(r.done) })),
    },
    pass: {
      apByDay: fillDays(p.dayKeys, ap.rows.map((r) => ({ day: r.day, v: num(r.ap) }))),
      bySource: [...sources.entries()].sort((a, b) => b[1].ap - a[1].ap).map(([source, x]) => ({ source, ...x })),
      players: num(apPlayers.rows[0]?.n),
      unlocks: [...unlockSources.entries()].sort((a, b) => b[1] - a[1]).map(([source, n]) => ({ source, n })),
      unlocksByReward: [...unlockRewards.entries()].sort((a, b) => b[1] - a[1]).map(([reward, n]) => ({ reward, n })),
      tiers: [0, ...PASS_TIERS.map((t) => t.tier)].map((tier) => ({ tier, n: tierCounts.get(tier) ?? 0 })),
    },
  };
}
