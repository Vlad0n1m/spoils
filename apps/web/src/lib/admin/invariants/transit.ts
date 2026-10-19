import { sql } from "drizzle-orm";
import type { Db, Tx } from "../../inventory/db";
import type { CheckDef } from "./check";

/** How far back the nightly transit check reads committed hops (bounded: 20 s per check). */
export const TRANSIT_CHECK_DAYS = 8;

/** Journal reasons of the commit's finds: a row the commit created (journaled under A; a carried row's 'hop' under B). */
const CREATED = ["mint_found", "field_found", "alpha_found", "first_raid"];

export interface TransitMismatch {
  hopId: string;
  userId: string;
  /** uids the hop carried that the commit did not move (or dropped: hop_dropped). */
  missing: number;
  /** uids the commit moved that the hop's snapshot does not list. */
  extra: number;
}

/**
 * transit_conservation (docs/HEX_WORLD.md §7.6 «Инварианты», WP-8): for every hop committed since `since`, the set of
 * uids it carried equals the set the commit moved — the snapshot's uids (stored after the commit's own drops) and the
 * dropped ones (item_events hop_dropped) against the commit's journal (item_events ref = the hop: a carried row
 * 'hop', a created find mint_found / field_found / alpha_found / first_raid). Resource seqs join with WP-10's book
 * (resource_units). One row per hop that does not add up.
 * The journal is read by room — the commit writes a carried row's event under B, a created find's and a dropped uid's
 * under A — so the lookups use item_events_match_idx (match_id, reason) instead of a scan of the whole journal (it has no
 * ref_id index; this runs every night over TRANSIT_CHECK_DAYS of hops, and the A-13 loader once more).
 */
export async function transitMismatches(q: Pick<Db, "execute"> | Pick<Tx, "execute">, since: Date): Promise<TransitMismatch[]> {
  const r = await q.execute<{ hop_id: string; user_id: string; missing: number; extra: number }>(sql`
    with h as (
      select hop_id, user_id, snapshot, from_match, to_match from raid_hops
      where state in ('committed', 'arrived') and committed_at >= ${since} and snapshot is not null
    ),
    carried as (
      select h.hop_id, lower(i->>'uid') as uid from h, jsonb_array_elements(h.snapshot->'items') i
      where coalesce(i->>'uid', '') <> ''
      union
      select h.hop_id, e.item_id::text as uid from h join item_events e
        on e.match_id = h.from_match and e.reason = 'hop_dropped' and e.ref_id = h.hop_id::text
    ),
    moved as (
      select h.hop_id, e.item_id::text as uid from h join item_events e
        on e.match_id = h.to_match and e.reason = 'hop' and e.ref_id = h.hop_id::text
      union
      select h.hop_id, e.item_id::text as uid from h join item_events e
        on e.match_id = h.from_match and e.reason in (${sql.join(CREATED.map((x) => sql`${x}`), sql`, `)}) and e.ref_id = h.hop_id::text
    )
    select h.hop_id::text as hop_id, h.user_id::text as user_id,
      (select count(*)::int from carried c where c.hop_id = h.hop_id
        and not exists (select 1 from moved m where m.hop_id = c.hop_id and m.uid = c.uid)) as missing,
      (select count(*)::int from moved m where m.hop_id = h.hop_id
        and not exists (select 1 from carried c where c.hop_id = m.hop_id and c.uid = m.uid)) as extra
    from h`);
  return r.rows
    .filter((x) => Number(x.missing) > 0 || Number(x.extra) > 0)
    .map((x) => ({ hopId: x.hop_id, userId: x.user_id, missing: Number(x.missing), extra: Number(x.extra) }))
    .sort((a, b) => a.hopId.localeCompare(b.hopId));
}

export const transitCheck: CheckDef = {
  key: "transit_conservation",
  title: "Хоп: множество uid до перехода равно множеству после (HW §7.6)",
  run: async (tx) => {
    const bad = await transitMismatches(tx, new Date(Date.now() - TRANSIT_CHECK_DAYS * 86_400_000));
    return { count: bad.length, sample: bad.slice(0, 10).map((b) => `hop:${b.hopId} -${b.missing} +${b.extra}`) };
  },
};
