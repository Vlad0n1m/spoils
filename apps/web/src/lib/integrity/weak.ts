import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../inventory/db";

/**
 * Weak signals of GS §8.2 besides the shared network (signals.ts sharedMarks): hints for the reviewer in
 * the guild dossier, never a rule, never an edge of the account graph, never a flag.
 *  - skewed P2P trades: a market trade of an account priced below WEAK.P2P_PRICE_LOW or above
 *    WEAK.P2P_PRICE_HIGH × the median of its template over the window (the median of the trades counted
 *    for the price index — linked-account and pair-repeat trades are not — and only with at least
 *    WEAK.P2P_MEDIAN_MIN of them, so a thin market says nothing);
 *  - tile co-entries: two accounts entering the same tile within WEAK.TILE_ENTRY_GAP_MS of each other on
 *    ≥ WEAK.TILE_ENTRIES tiles. A tile instance is a room (a raid's match: one cycle of one tile, a Steppe
 *    shard-cycle); WP-8: an entry is a lobby entry or an arrival through a gate (raid_legs: every leg's room
 *    and the time it began), so a pair that meets by gates counts as one that drops together.
 */

export interface SkewedTrade {
  seller: string | null;
  buyer: string;
  template: string;
  priceMinor: string;
  medianMinor: string;
  /** price / median, rounded to 0.01. */
  ratio: number;
  at: string;
}

export interface CoEntryPair {
  a: string;
  b: string;
  /** Tiles both entered within TILE_ENTRY_GAP_MS. */
  tiles: number;
}

const DAY = 86_400_000;
const uuidArr = (ids: readonly string[]) => `{${ids.filter((u) => /^[0-9a-f-]{36}$/i.test(u)).join(",")}}`;

/** Skewed trades with a seller or a buyer among `ids` in the window (newest first, at most `limit`). */
export async function skewedTrades(db: Pick<Db, "execute">, ids: readonly string[], now: Date, limit = 100): Promise<SkewedTrade[]> {
  if (ids.length === 0) return [];
  const since = new Date(now.getTime() - INTEGRITY.WEAK.WINDOW_DAYS * DAY);
  const r = await db.execute<{ seller: string | null; buyer: string; template: string; price: string; median: string; at: Date }>(sql`
    with med as (
      select template, percentile_cont(0.5) within group (order by price_minor) as m
      from trades where at >= ${since} and at <= ${now} and counted_for_index
      group by template having count(*) >= ${INTEGRITY.WEAK.P2P_MEDIAN_MIN}
    )
    select t.seller_id::text as seller, t.buyer_id::text as buyer, t.template, t.price_minor::text as price, round(med.m)::text as median, t.at
    from trades t join med on med.template = t.template
    where t.at >= ${since} and t.at <= ${now}
      and (t.seller_id = any(${uuidArr(ids)}::uuid[]) or t.buyer_id = any(${uuidArr(ids)}::uuid[]))
      and med.m > 0
      and (t.price_minor < ${INTEGRITY.WEAK.P2P_PRICE_LOW} * med.m or t.price_minor > ${INTEGRITY.WEAK.P2P_PRICE_HIGH} * med.m)
    order by t.at desc limit ${limit}`);
  return r.rows.map((x) => ({
    seller: x.seller,
    buyer: x.buyer,
    template: x.template,
    priceMinor: x.price,
    medianMinor: x.median,
    ratio: Math.round((Number(x.price) / Math.max(1, Number(x.median))) * 100) / 100,
    at: new Date(x.at).toISOString(),
  }));
}

/** Pairs (one of them among `ids`) entering the same tile within TILE_ENTRY_GAP_MS on ≥ TILE_ENTRIES tiles. */
export async function tileCoEntries(db: Pick<Db, "execute">, ids: readonly string[], now: Date): Promise<CoEntryPair[]> {
  if (ids.length === 0) return [];
  const since = new Date(now.getTime() - INTEGRITY.WEAK.WINDOW_DAYS * DAY);
  const r = await db.execute<{ a: string; b: string; tiles: number }>(sql`
    with ent as (
      select e.user_id, l.match_id, l.entered_at as created_at from raid_legs l join raid_entries e on e.entry_id = l.entry_id
      where l.entered_at >= ${since} and l.entered_at <= ${now}
      union all
      select e.user_id, e.match_id, e.created_at from raid_entries e
      where e.created_at >= ${since} and e.created_at <= ${now} and e.leg_no = 0
        and not exists (select 1 from raid_legs l where l.entry_id = e.entry_id)
    ), mine as (
      select user_id, match_id, created_at from ent where user_id = any(${uuidArr(ids)}::uuid[])
    ), pairs as (
      select distinct least(x.user_id, y.user_id) as a, greatest(x.user_id, y.user_id) as b, x.match_id
      from mine x join ent y on y.match_id = x.match_id and y.user_id <> x.user_id
        and y.created_at between x.created_at - ${INTEGRITY.WEAK.TILE_ENTRY_GAP_MS} * interval '1 millisecond'
                             and x.created_at + ${INTEGRITY.WEAK.TILE_ENTRY_GAP_MS} * interval '1 millisecond'
    )
    select a::text as a, b::text as b, count(*)::int as tiles from pairs group by a, b
    having count(*) >= ${INTEGRITY.WEAK.TILE_ENTRIES}
    order by tiles desc, a, b limit 100`);
  return r.rows.map((x) => ({ a: x.a, b: x.b, tiles: Number(x.tiles) }));
}
