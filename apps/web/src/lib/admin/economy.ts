import { sql, type SQL } from "drizzle-orm";
import { MARKET, PASS_TIERS, passTierOf, type TileTier } from "@extract/shared";
import type { Db } from "../inventory/db";
import { mintMd } from "../economy/daily";
import { getNumberParam, mintMultParam } from "../economy/params";
import { SOCIAL_TASKS } from "../idos/spoils-social";
import { spoilsRewardFor } from "../idos/spoils-rules";
import { countedActorUnless } from "./exclude";
import { fillDays, type AdminPeriod } from "./period";

/**
 * The extra sections of /admin/economy over a 7 / 30 / 90-day UTC window (the CR / house / items / KPI
 * part stays lib/admin/metrics.ts, 7 days, unchanged). Our own traffic is left out unless ?internal=1.
 * Index use:
 * - the P2P market (SPOILS): spoils_listings, no created_at / closed_at index — a scan (small table);
 * - loot v2: the regulator's 7-day M / D (lib/economy/daily.ts mintMd, its indexes), finds by class
 *   (items_found_tier_idx), destroyed items by reason (item_events_destroyed_at_idx), legendary tokens
 *   (raids_legendary_day_idx), the public journal economy_param_log (economy_param_log_key_at_idx);
 * - SPOILS grants: spoils_grants_day_idx (day range); title-wide budgets: spoils_grant_days /
 *   spoils_social_days primary keys; social tasks: a scan of social_task_progress (no time index);
 * - Alpha Pass: pass_ap_log and pass_unlocks have no time index, scanned (one row per award / unlock).
 * Loot v2 (WP-3) removed the CR market (listings / trades), the treasury and the SOL escrow (onchain_ops):
 * none of them is shown any more.
 */

export interface AdminEconomyExtra {
  generatedAt: number;
  days: number;
  internal: boolean;
  dayKeys: string[];
  /** The player market in SPOILS (lib/p2p, spoils_listings). */
  market: {
    /** Lots listed per day (created_at). */
    lotsByDay: number[];
    /** Lots sold per day (status 'sold', closed_at). */
    salesByDay: number[];
    /** Whole SPOILS of the lots sold per day. */
    volumeByDay: number[];
    /** feeSpoils: the market fee of the volume (MARKET.FEE_BPS; it goes 50/50 owner / pool, p2pSplits). */
    totals: { lots: number; sales: number; volumeSpoils: number; feeSpoils: number; buyers: number; sellers: number };
    /** Lots listed inside the window by their current status. */
    lotStatus: Array<{ status: string; n: number }>;
    topTemplates: Array<{ template: string; sales: number; volumeSpoils: number }>;
  };
  /** Loot v2 (HW §10.5–§10.16). */
  loot: {
    /** The regulator now: per tier the 7-day M and D (RV cents and counts), M / D and mint_mult. */
    regulator: Array<{ tier: TileTier; mintedRv: number; minted: number; destroyedRv: number; destroyed: number; md: number | null; mintMult: number }>;
    /** Finds created in the window (origin 'mint'): tradable (and those bound by the soft cap or a repair), Worn, field finds. */
    finds: { tradable: number; tradableBound: number; worn: number; field: number };
    /** Items destroyed in the window by item_events reason (break, mia, expire, armor_zero, wear_zero, sweep, guest, migration…). */
    destroyedByReason: Array<{ reason: string; n: number }>;
    /** Rooms opened in the window with a legendary token, and legendaries their end reports made. */
    legendary: { tokens: number; made: number };
    /** The latest automatic steps of economy parameters (economy_param_log, newest first). */
    steps: Array<{ key: string; from: number | null; to: number; reason: string; at: number }>;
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

  const [lots, lotStatus, sales, saleTotals, topTemplates, finds, destroyed, legendary, steps, grants, grantPlayers, titleDays, socialDays, social, ap, apPlayers, unlocks, tiers] =
    await Promise.all([
      db.execute<{ day: string; n: number }>(sql`
        select to_char(l.created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n
        from spoils_listings l
        where l.created_at >= ${since} and l.created_at <= ${now} and ${ex(sql`l.seller_id`)}
        group by 1`),
      db.execute<{ status: string; n: number }>(sql`
        select l.status as status, count(*)::int as n
        from spoils_listings l
        where l.created_at >= ${since} and l.created_at <= ${now} and ${ex(sql`l.seller_id`)}
        group by 1 order by 2 desc`),
      db.execute<{ day: string; n: number; v: number }>(sql`
        select to_char(l.closed_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n, sum(l.price_spoils)::float8 as v
        from spoils_listings l
        where l.status = 'sold' and l.closed_at >= ${since} and l.closed_at <= ${now} and ${ex(sql`l.buyer_id`)}
        group by 1`),
      db.execute<{ v: number | null; buyers: number; sellers: number }>(sql`
        select sum(l.price_spoils)::float8 as v, count(distinct l.buyer_id)::int as buyers, count(distinct l.seller_id)::int as sellers
        from spoils_listings l
        where l.status = 'sold' and l.closed_at >= ${since} and l.closed_at <= ${now} and ${ex(sql`l.buyer_id`)}`),
      db.execute<{ template: string; n: number; v: number }>(sql`
        select l.template, count(*)::int as n, sum(l.price_spoils)::float8 as v
        from spoils_listings l
        where l.status = 'sold' and l.closed_at >= ${since} and l.closed_at <= ${now} and ${ex(sql`l.buyer_id`)}
        group by 1 order by 2 desc, 1 limit 10`),
      db.execute<{ tradable: number; tradable_bound: number; worn: number; field: number }>(sql`
        select
          count(*) filter (where i.mint_class = 'tradable' and not i.bound)::int as tradable,
          count(*) filter (where i.mint_class = 'tradable' and i.bound)::int as tradable_bound,
          count(*) filter (where i.mint_class = 'worn' and not f.field)::int as worn,
          count(*) filter (where f.field)::int as field
        from items i
        cross join lateral (select exists (select 1 from item_events e where e.item_id = i.id and e.reason = 'field_found') as field) f
        where i.origin = 'mint' and i.found_tier is not null and i.found_at >= ${since} and i.found_at <= ${now}
          and (i.found_by is null or ${ex(sql`i.found_by`)})`),
      db.execute<{ reason: string; n: number }>(sql`
        select e.reason, count(distinct e.item_id)::int as n
        from item_events e
        where e.to_state = 'destroyed' and e.at >= ${since} and e.at <= ${now}
        group by 1 order by 2 desc, 1`),
      db.execute<{ tokens: number; made: number }>(sql`
        select count(*)::int as tokens,
          coalesce(sum(coalesce((mr.payload->'mint'->>'legendary')::int, 0)), 0)::int as made
        from raids r left join match_results mr on mr.match_id = r.match_id
        where r.legendary_token is not null and r.started_at >= ${since} and r.started_at <= ${now}`),
      db.execute<{ key: string; from_value: unknown; to_value: unknown; reason: string; at: Date | string }>(sql`
        select key, from_value, to_value, reason, at from economy_param_log
        where at >= ${since} and at <= ${now}
        order by at desc, id desc limit 20`),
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

  // ---- market (P2P, SPOILS)
  const saleTotal = saleTotals.rows[0];
  const lotsByDay = fillDays(p.dayKeys, lots.rows.map((r) => ({ day: r.day, v: num(r.n) })));
  const salesByDay = fillDays(p.dayKeys, sales.rows.map((r) => ({ day: r.day, v: num(r.n) })));
  const volumeSpoils = num(saleTotal?.v);

  // ---- loot v2: the regulator over its own 7-day window ending now (the same numbers economy-daily reads)
  const md = await mintMd(db, now);
  const regulator = [];
  for (const t of [1, 2, 3, 4] as const) {
    const v = md[t];
    regulator.push({ tier: t, ...v, md: v.destroyedRv > 0 ? Math.round((v.mintedRv / v.destroyedRv) * 1000) / 1000 : null, mintMult: await getNumberParam(db, mintMultParam(t)) });
  }
  const f = finds.rows[0];
  const leg = legendary.rows[0];
  const numOrNull = (v: unknown): number | null => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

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
      lotsByDay,
      salesByDay,
      volumeByDay: fillDays(p.dayKeys, sales.rows.map((r) => ({ day: r.day, v: num(r.v) }))),
      totals: {
        lots: lotsByDay.reduce((a, b) => a + b, 0),
        sales: salesByDay.reduce((a, b) => a + b, 0),
        volumeSpoils,
        feeSpoils: Math.floor((volumeSpoils * MARKET.FEE_BPS) / 10_000),
        buyers: num(saleTotal?.buyers),
        sellers: num(saleTotal?.sellers),
      },
      lotStatus: lotStatus.rows.map((r) => ({ status: r.status, n: num(r.n) })),
      topTemplates: topTemplates.rows.map((r) => ({ template: r.template, sales: num(r.n), volumeSpoils: num(r.v) })),
    },
    loot: {
      regulator,
      finds: { tradable: num(f?.tradable), tradableBound: num(f?.tradable_bound), worn: num(f?.worn), field: num(f?.field) },
      destroyedByReason: destroyed.rows.map((r) => ({ reason: r.reason, n: num(r.n) })),
      legendary: { tokens: num(leg?.tokens), made: num(leg?.made) },
      steps: steps.rows.map((r) => ({ key: r.key, from: numOrNull(r.from_value), to: num(r.to_value), reason: r.reason, at: new Date(r.at).getTime() })),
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
