import { sql } from "drizzle-orm";
import { countAndSample, type CheckDef } from "./check";

/** How far back the nightly resource hop check reads committed hops (as transit_conservation, TRANSIT_CHECK_DAYS). */
export const RES_HOP_CHECK_DAYS = 8;

/**
 * The resource book's nightly checks (HW §9.9, WP-10; lib/world/resource-events.ts):
 *   - resource_event_equation — every event's units add up: in_raid + in_stash + listed + guild_store + donated +
 *     destroyed + void = minted = count(*) ≤ cap (no seq above the cap, a DONE event's minted = its rows);
 *   - resource_placement — each unit's columns agree with its state (in_raid: a room, no owner; in_stash: an owner, no
 *     room; donated: a donation; destroyed / void: nobody's with a reason), and an in_raid unit hangs off a running room;
 *   - donation_units — every donation's units and BP equal the units that point at it;
 *   - resource_journal — every unit's journal (resource_unit_events, HW §9.11) starts with its mint and its last row
 *     ends in the unit's state: no move left unjournaled;
 *   - resource_hop_conservation — the resource half of WP-8's transit_conservation (HW §7.6 «Инварианты»; its handoff
 *     to WP-10): for every hop committed in the last RES_HOP_CHECK_DAYS, the seqs its snapshot carried (`res`) equal the
 *     seqs its commit moved — the journal's `hop` rows and the `mint_late` rows written under the hop. A seq the commit
 *     dropped (hop_dropped, alerted then) is out of the stored snapshot already, as transit_conservation's uids are.
 */
export const resourceChecks: readonly CheckDef[] = [
  {
    key: "resource_event_equation",
    title: "Ивент: сумма единиц по состояниям = выдано = count(*) ≤ кап (HW §9.9)",
    run: (tx) =>
      countAndSample(
        tx,
        sql`
        select e.id::text as id from world_events e
        left join (select event_id, count(*)::int as n, max(seq) as top from resource_units group by event_id) u on u.event_id = e.id
        where coalesce(u.n, 0) > e.cap or coalesce(u.top, 0) > e.cap or (e.state = 'DONE' and e.minted <> coalesce(u.n, 0))`,
      ),
  },
  {
    key: "resource_placement",
    title: "Единица ресурса ровно в одном месте: колонки совпадают с состоянием (HW §9.9)",
    run: (tx) =>
      countAndSample(
        tx,
        sql`
        select u.event_id::text || ':' || u.seq::text as id from resource_units u
        left join raids r on r.match_id = u.match_id
        where not (
          (u.state = 'in_raid' and u.match_id is not null and u.owner is null and r.status = 'running')
          or (u.state = 'in_stash' and u.owner is not null and u.match_id is null and u.extracted_by is not null)
          or (u.state = 'listed' and u.match_id is null and u.listing_id is not null)
          or (u.state = 'guild_store' and u.owner is null and u.match_id is null and not u.clean)
          or (u.state = 'donated' and u.owner is null and u.match_id is null and u.donation_id is not null)
          or (u.state in ('destroyed', 'void') and u.owner is null and u.match_id is null and u.end_reason is not null))`,
      ),
  },
  {
    key: "donation_units",
    title: "Донат: единицы и BP доната равны единицам, которые на него ссылаются (GS B-2)",
    run: (tx) =>
      countAndSample(
        tx,
        sql`
        select d.id::text as id from guild_donations d
        left join (select donation_id, count(*)::int as n, coalesce(sum(w), 0)::int as bp from resource_units where donation_id is not null group by donation_id) u
          on u.donation_id = d.id
        where coalesce(u.n, 0) <> d.units or coalesce(u.bp, 0) <> d.bp`,
      ),
  },
  {
    key: "resource_journal",
    title: "Журнал единицы ресурса начинается с выдачи и кончается её текущим состоянием (HW §9.11)",
    run: (tx) =>
      countAndSample(
        tx,
        sql`
        select u.event_id::text || ':' || u.seq::text as id from resource_units u
        left join lateral (
          select j.to_state from resource_unit_events j where j.event_id = u.event_id and j.seq = u.seq order by j.id desc limit 1
        ) last on true
        left join lateral (
          select j.reason from resource_unit_events j where j.event_id = u.event_id and j.seq = u.seq order by j.id limit 1
        ) first on true
        where last.to_state is distinct from u.state or first.reason not in ('mint', 'mint_late')`,
      ),
  },
  {
    key: "resource_hop_conservation",
    title: "Хоп: единицы ресурса снимка равны единицам, которые перенёс commit (HW §7.6, §9.9)",
    run: (tx) =>
      countAndSample(
        tx,
        sql`
        with h as (
          select hop_id, snapshot from raid_hops
          where state in ('committed', 'arrived') and committed_at >= now() - make_interval(days => ${RES_HOP_CHECK_DAYS})
            and snapshot is not null and jsonb_typeof(snapshot->'res') = 'array' and jsonb_array_length(snapshot->'res') > 0
        ),
        carried as (
          select h.hop_id, (r->>'ev')::uuid as ev, q::int as seq
          from h, jsonb_array_elements(h.snapshot->'res') r, jsonb_array_elements_text(r->'seqs') q
          where (r->>'ev') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        ),
        moved as (
          select h.hop_id, j.event_id as ev, j.seq from h join resource_unit_events j
            on j.ref_id = h.hop_id::text and j.reason in ('hop', 'mint_late')
        )
        select distinct h.hop_id::text as id from h
        where exists (select 1 from carried c where c.hop_id = h.hop_id and not exists (select 1 from moved m where m.hop_id = c.hop_id and m.ev = c.ev and m.seq = c.seq))
           or exists (select 1 from moved m where m.hop_id = h.hop_id and not exists (select 1 from carried c where c.hop_id = m.hop_id and c.ev = m.ev and c.seq = m.seq))`,
      ),
  },
];
