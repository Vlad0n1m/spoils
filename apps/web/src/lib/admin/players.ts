import { sql, type SQL } from "drizzle-orm";
import { mapNumber, worldCycleAt } from "@extract/shared";
import { isPlatform, type Platform } from "../analytics/types";
import type { Db } from "../inventory/db";
import { worldNow } from "../world/clock";
import {
  addDays,
  buildCohortRows,
  buildFunnel,
  dayKey,
  dayMs,
  mondayOf,
  overviewKpis,
  retentionCurve,
  type FunnelEventRow,
  type PeriodAggregates,
} from "./cohorts";
import { countedActorUnless } from "./exclude";
import { PERSON_MAP_CTES, countedPerson, personOf } from "./person";
import type { AdminFunnel, AdminOverview, AdminRetention, OverviewDay, PeriodDays, PersonKind, RetentionMode } from "./player-types";

/**
 * Player pages of /admin (Vlad 13.10): «Обзор», /admin/retention, /admin/funnel. Read-only. Days are
 * UTC. Our own traffic is out unless `includeInternal` (lib/admin/exclude.ts), on the actor and on its
 * person. Sources: activity_days (lobby loads and PLAY, migration 027; backfilled from the raids),
 * player_origin, funnel_events, visitors, raid_entries / raid_exits for raids and on-map time.
 * The SQL only counts; shares, deltas and "not observable yet" are lib/admin/cohorts.ts.
 *
 * Base CTEs (every query): person_map (lib/admin/person.ts); pd = active (person, day) rows; persons =
 * one row per person: first-seen day (over all history), platform (the earliest player_origin of its
 * actors, else its first activity), had_guest (ever active as a guest), account (the person is a
 * users row); pdays = distinct (person, day).
 */

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function baseCtes(include: boolean): SQL {
  return sql`${PERSON_MAP_CTES},
  pd as (
    select distinct ${personOf(sql`a.actor_id`)} as person_id, a.day, a.guest, a.source
    from activity_days a left join person_map pm on pm.actor_id = a.actor_id
    where ${countedPerson(include, sql`a.actor_id`)}
  ),
  po as (
    select distinct on (x.person_id) x.person_id, x.source from (
      select ${personOf(sql`o.actor_id`)} as person_id, o.source, o.first_at
      from player_origin o left join person_map pm on pm.actor_id = o.actor_id
    ) x
    order by x.person_id, x.first_at
  ),
  persons as (
    select p.person_id, min(p.day) as first_day,
      coalesce(min(po.source), (array_agg(p.source order by p.day, p.source))[1]) as platform,
      bool_or(p.guest) as had_guest,
      exists (select 1 from users u where u.id = p.person_id) as account
    from pd p left join po on po.person_id = p.person_id
    group by p.person_id
  ),
  pdays as (select distinct person_id, day from pd)`;
}

/** Raw rows of a with-query (the CTE list is spliced after `with recursive`). */
async function rows<T extends Record<string, unknown>>(db: Pick<Db, "execute">, ctes: SQL, body: SQL): Promise<T[]> {
  const r = await db.execute<T>(sql`with recursive ${ctes} ${body}`);
  return r.rows as T[];
}

export interface PlayerClock {
  now: Date;
  worldNowMs: number;
}

const defaultClock = (): PlayerClock => ({ now: new Date(), worldNowMs: worldNow() });

// ------------------------------------------------------------------------------------- overview

export async function adminOverview(
  db: Pick<Db, "execute">,
  opts: { days: PeriodDays; includeInternal: boolean },
  clock: PlayerClock = defaultClock(),
): Promise<AdminOverview> {
  const P = opts.days;
  const inc = opts.includeInternal;
  const today = dayKey(clock.now.getTime());
  const yesterday = addDays(today, -1);
  const from = addDays(today, -(P - 1));
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(P - 1));
  const earliest = addDays(prevTo, -29) < prevFrom ? addDays(prevTo, -29) : prevFrom;
  const fromTs = new Date(dayMs(prevFrom));
  const endTs = new Date(dayMs(today) + 86_400_000);
  const per = (col: SQL) => sql`case when ${col} between ${from}::date and ${today}::date then 'cur' when ${col} between ${prevFrom}::date and ${prevTo}::date then 'prev' end`;
  const base = baseCtes(inc);
  const wc = worldCycleAt(clock.worldNowMs);

  const [daily, uniq, cohorts, raids, exits, online] = await Promise.all([
    rows<{ day: string; dau: number; accounts: number }>(db, base, sql`
      select to_char(d.day, 'YYYY-MM-DD') as day, count(*)::int as dau, count(*) filter (where p.account)::int as accounts
      from pdays d join persons p on p.person_id = d.person_id
      where d.day between ${from}::date and ${today}::date
      group by d.day`),
    rows<Record<string, number>>(db, base, sql`
      select
        count(distinct d.person_id) filter (where d.day between ${from}::date and ${today}::date)::int as active_cur,
        count(distinct d.person_id) filter (where d.day between ${from}::date and ${today}::date and p.account)::int as acc_cur,
        count(distinct d.person_id) filter (where d.day between ${prevFrom}::date and ${prevTo}::date)::int as active_prev,
        count(distinct d.person_id) filter (where d.day between ${prevFrom}::date and ${prevTo}::date and p.account)::int as acc_prev,
        count(*) filter (where d.day between ${from}::date and ${today}::date)::int as dausum_cur,
        count(*) filter (where d.day between ${prevFrom}::date and ${prevTo}::date)::int as dausum_prev,
        count(distinct d.person_id) filter (where d.day between ${addDays(today, -6)}::date and ${today}::date)::int as wau_cur,
        count(distinct d.person_id) filter (where d.day between ${addDays(today, -29)}::date and ${today}::date)::int as mau_cur,
        count(distinct d.person_id) filter (where d.day between ${addDays(prevTo, -6)}::date and ${prevTo}::date)::int as wau_prev,
        count(distinct d.person_id) filter (where d.day between ${addDays(prevTo, -29)}::date and ${prevTo}::date)::int as mau_prev
      from pdays d join persons p on p.person_id = d.person_id
      where d.day between ${earliest}::date and ${today}::date`),
    rows<Record<string, number | string>>(db, base, sql`
      select x.per,
        count(*)::int as new_people,
        count(*) filter (where x.account)::int as new_accounts,
        count(*) filter (where x.had_guest)::int as new_guests,
        count(*) filter (where x.had_guest and x.account)::int as new_guests_converted,
        count(*) filter (where x.first_day + 1 <= ${yesterday}::date)::int as d1c,
        count(b1.person_id) filter (where x.first_day + 1 <= ${yesterday}::date)::int as d1b,
        count(*) filter (where x.first_day + 7 <= ${yesterday}::date)::int as d7c,
        count(b7.person_id) filter (where x.first_day + 7 <= ${yesterday}::date)::int as d7b,
        count(*) filter (where x.first_day + 30 <= ${yesterday}::date)::int as d30c,
        count(b30.person_id) filter (where x.first_day + 30 <= ${yesterday}::date)::int as d30b
      from (select p.*, ${per(sql`p.first_day`)} as per from persons p) x
      left join pdays b1 on b1.person_id = x.person_id and b1.day = x.first_day + 1
      left join pdays b7 on b7.person_id = x.person_id and b7.day = x.first_day + 7
      left join pdays b30 on b30.person_id = x.person_id and b30.day = x.first_day + 30
      where x.per is not null
      group by x.per`),
    rows<{ per: string; n: number }>(db, PERSON_MAP_CTES, sql`
      select ${per(sql`(e.created_at at time zone 'UTC')::date`)} as per, count(*)::int as n
      from raid_entries e left join person_map pm on pm.actor_id = e.user_id
      where e.created_at >= ${fromTs} and e.created_at < ${endTs} and ${countedPerson(inc, sql`e.user_id`)}
      group by 1`),
    rows<{ per: string; n: number; ms: number }>(db, PERSON_MAP_CTES, sql`
      select ${per(sql`(rx.at at time zone 'UTC')::date`)} as per, count(*)::int as n, coalesce(sum(rx.on_map_ms), 0)::float8 as ms
      from raid_exits rx left join person_map pm on pm.actor_id = rx.user_id
      where rx.at >= ${fromTs} and rx.at < ${endTs} and ${countedPerson(inc, sql`rx.user_id`)}
      group by 1`),
    // Same as lib/admin/metrics.ts online: active entries on the running world rows of the current cycle.
    db.execute<{ registered: number; guests: number }>(sql`
      select count(e.entry_id) filter (where not e.guest)::int as registered,
        count(e.entry_id) filter (where e.guest)::int as guests
      from raids r
      join raid_entries e on e.match_id = r.match_id and e.status = 'active'
      where r.kind = 'world' and r.cycle_id = ${wc.cycle} and r.status = 'running'
        and ${countedActorUnless(inc, sql`e.user_id`)}`),
  ]);

  const u = uniq[0] ?? {};
  const agg = (k: "cur" | "prev"): PeriodAggregates => {
    const c = cohorts.find((r) => r.per === k) ?? {};
    const g = (key: string) => num((c as Record<string, unknown>)[key]);
    return {
      dauSum: num(u[`dausum_${k}`]),
      days: P,
      active: num(u[`active_${k}`]),
      activeAccounts: num(u[`acc_${k}`]),
      wau: num(u[`wau_${k}`]),
      mau: num(u[`mau_${k}`]),
      newPeople: g("new_people"),
      newAccounts: g("new_accounts"),
      newGuests: g("new_guests"),
      newGuestsConverted: g("new_guests_converted"),
      d1: { cohort: g("d1c"), back: g("d1b") },
      d7: { cohort: g("d7c"), back: g("d7b") },
      d30: { cohort: g("d30c"), back: g("d30b") },
      raids: num(raids.find((r) => r.per === k)?.n),
      exits: num(exits.find((r) => r.per === k)?.n),
      onMapMs: num(exits.find((r) => r.per === k)?.ms),
    };
  };

  const byDay = new Map(daily.map((r) => [r.day, r]));
  const series: OverviewDay[] = [];
  for (let i = 0; i < P; i++) {
    const day = addDays(from, i);
    const r = byDay.get(day);
    const dau = num(r?.dau);
    const accounts = num(r?.accounts);
    series.push({ day, dau, accounts, guests: dau - accounts });
  }
  const on = online.rows[0];
  const registered = num(on?.registered);
  const guests = num(on?.guests);

  return {
    generatedAt: clock.now.getTime(),
    days: P,
    includeInternal: inc,
    range: { from, to: today, prevFrom, prevTo },
    online: { total: registered + guests, registered, guests, mapNumber: mapNumber(wc.cycle) },
    series,
    kpis: overviewKpis(agg("cur"), agg("prev"), P),
  };
}

// ------------------------------------------------------------------------------------ retention

export const RETENTION_MAX = { day: 30, week: 12 } as const;
export const RETENTION_COLUMNS = { day: [0, 1, 2, 3, 4, 5, 6, 7, 14, 21, 30], week: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] } as const;

export async function adminRetention(
  db: Pick<Db, "execute">,
  opts: { mode: RetentionMode; days: PeriodDays; platform: Platform | null; kind: PersonKind; includeInternal: boolean },
  clock: PlayerClock = defaultClock(),
): Promise<AdminRetention> {
  const today = dayKey(clock.now.getTime());
  const maxOffset = RETENTION_MAX[opts.mode];
  const week = opts.mode === "week";
  // Cohorts first seen in the last `days` days (week mode: from the Monday of that day's week).
  const since = week ? mondayOf(addDays(today, -(opts.days - 1))) : addDays(today, -(opts.days - 1));
  const ck = week ? sql`date_trunc('week', p.first_day)::date` : sql`p.first_day`;
  const off = week ? sql`((date_trunc('week', d.day)::date - pf.ck) / 7)` : sql`(d.day - pf.first_day)`;
  const until = week ? sql`pf.ck + ${7 * (maxOffset + 1) - 1}::int` : sql`pf.first_day + ${maxOffset}::int`;
  const filters = sql`(${opts.platform}::text is null or p.platform = ${opts.platform})
    and (${opts.kind}::text = 'all' or p.account = (${opts.kind}::text = 'account'))`;
  const r = await rows<{ cohort: string; off: number; n: number }>(
    db,
    sql`${baseCtes(opts.includeInternal)},
    pf as (select p.person_id, p.first_day, ${ck} as ck from persons p where ${filters} and p.first_day >= ${since}::date)`,
    sql`
      select to_char(pf.ck, 'YYYY-MM-DD') as cohort, -1 as off, count(*)::int as n from pf group by pf.ck
      union all
      select to_char(pf.ck, 'YYYY-MM-DD') as cohort, ${off}::int as off, count(distinct pf.person_id)::int as n
      from pf join pdays d on d.person_id = pf.person_id and d.day >= pf.first_day and d.day <= ${until}
      group by 1, 2`,
  );
  const input = {
    mode: opts.mode,
    today,
    maxOffset,
    cohorts: r.filter((x) => num(x.off) === -1).map((x) => ({ cohort: x.cohort, size: num(x.n) })),
    cells: r.filter((x) => num(x.off) >= 0).map((x) => ({ cohort: x.cohort, offset: num(x.off), n: num(x.n) })),
  };
  return {
    generatedAt: clock.now.getTime(),
    mode: opts.mode,
    platform: opts.platform,
    kind: opts.kind,
    includeInternal: opts.includeInternal,
    maxOffset,
    columns: [...RETENTION_COLUMNS[opts.mode]],
    rows: buildCohortRows(input),
    curve: retentionCurve(input),
  };
}

// --------------------------------------------------------------------------------------- funnel

export async function adminFunnel(
  db: Pick<Db, "execute">,
  opts: { days: PeriodDays; includeInternal: boolean },
  clock: PlayerClock = defaultClock(),
): Promise<AdminFunnel> {
  const today = dayKey(clock.now.getTime());
  const from = addDays(today, -(opts.days - 1));
  const fromMs = dayMs(from);
  const toMs = dayMs(today) + 86_400_000;
  const inc = opts.includeInternal;
  const r = await rows<{ person_id: string; step: string; at: number; platform: string | null; src: string | null }>(
    db,
    sql`${baseCtes(inc)},
    vis as (
      select distinct on (o.visitor_id) o.visitor_id, ${personOf(sql`o.actor_id`)} as person_id
      from player_origin o left join person_map pm on pm.actor_id = o.actor_id
      where o.visitor_id is not null
      order by o.visitor_id, o.first_at
    ),
    ev as (
      select coalesce(v.person_id, pm.person_id, f.subject_id) as person_id, f.step, f.at, f.source
      from funnel_events f
      left join vis v on v.visitor_id = f.subject_id
      left join person_map pm on pm.actor_id = f.subject_id
      where ${countedActorUnless(inc, sql`f.subject_id`)}
      union all
      select p.person_id, 'returned_d1', ((p.first_day + 1)::timestamp at time zone 'UTC'), null
      from persons p join pdays d on d.person_id = p.person_id and d.day = p.first_day + 1
    ),
    ev2 as (select * from ev where ${countedActorUnless(inc, sql`ev.person_id`)}),
    st as (
      select person_id from ev2 group by person_id
      having min(at) >= ${new Date(fromMs)} and min(at) < ${new Date(toMs)}
    )`,
    sql`
      select e.person_id, e.step, (extract(epoch from min(e.at)) * 1000)::float8 as at,
        coalesce(min(p.platform), min(vs.source)) as platform, min(e.source) as src
      from ev2 e
      join st on st.person_id = e.person_id
      left join persons p on p.person_id = e.person_id
      left join visitors vs on vs.visitor_id = e.person_id
      group by e.person_id, e.step`,
  );
  // One platform per person: its own (persons / visitors), else the first step's source, else web.
  const platformOf = new Map<string, Platform>();
  const fallback = new Map<string, { at: number; src: Platform }>();
  for (const x of r) {
    if (isPlatform(x.platform)) platformOf.set(x.person_id, x.platform);
    else if (isPlatform(x.src)) {
      const f = fallback.get(x.person_id);
      if (!f || num(x.at) < f.at) fallback.set(x.person_id, { at: num(x.at), src: x.src });
    }
  }
  const events: FunnelEventRow[] = [];
  for (const x of r) {
    const step = x.step as FunnelEventRow["step"];
    events.push({ person: x.person_id, step, at: num(x.at), platform: platformOf.get(x.person_id) ?? fallback.get(x.person_id)?.src ?? "web" });
  }
  const f = buildFunnel(events, fromMs, toMs);
  return {
    generatedAt: clock.now.getTime(),
    days: opts.days,
    includeInternal: inc,
    range: { from, to: today },
    people: f.people,
    steps: f.steps,
  };
}

// ------------------------------------------------------------------------------- query params

/** ?days= → 7 / 30 / 90 (default `def`). */
export function parsePeriod(v: string | string[] | null | undefined, def: PeriodDays = 30): PeriodDays {
  const n = Number(Array.isArray(v) ? v[0] : v);
  return n === 7 || n === 30 || n === 90 ? n : def;
}

/** ?internal=1 → include our own traffic. */
export const parseInternal = (v: string | string[] | null | undefined): boolean => (Array.isArray(v) ? v[0] : v) === "1";

export function parsePlatform(v: string | string[] | null | undefined): Platform | null {
  const s = Array.isArray(v) ? v[0] : v;
  return isPlatform(s) ? s : null;
}

export function parseKind(v: string | string[] | null | undefined): PersonKind {
  const s = Array.isArray(v) ? v[0] : v;
  return s === "account" || s === "guest" ? s : "all";
}

export const parseMode = (v: string | string[] | null | undefined): RetentionMode => ((Array.isArray(v) ? v[0] : v) === "week" ? "week" : "day");
