import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { addDays, dayKey, dnRetention } from "../admin/cohorts";
import { resolvePersons, type PersonUserRow } from "../admin/person";
import { FUNNEL_STEPS, type FunnelStep, type Platform, type StoredFunnelStep } from "./types";

/**
 * Backfill of the player analytics tables (migration 027) from what the DB already holds
 * (scripts/backfill-player-analytics.ts). Pure planning (unit-tested) + one idempotent writer:
 * - activity_days: one row per actor and UTC day with a world entry, a settled exit, or the account's
 *   sign-up (users.created_at); first_at / last_at / hits over those events;
 * - player_origin: first event of every actor; source best-effort: an iDos account (idos_user_id) →
 *   idos, a wallet with a Seeker Genesis Token (seeker_checks) → seeker, else web; a guest takes the
 *   source of the account registered from it (users.guest_origin), else web;
 * - funnel_events: session (first event), registered (users.created_at), map_join / second_raid
 *   (first / second world entry; an account whose guest already entered gets second_raid on its
 *   first), first_raid_end / first_extract (raid_exits). Landing steps have no history.
 * Re-running changes nothing: activity widens first/last and keeps the larger hits; origin and
 * funnel keep the earliest time.
 */

export interface BackfillUser extends PersonUserRow {
  createdAt: number;
  idos: boolean;
  seeker: boolean;
  /** users.role is set (admins: out of the report like in /admin). */
  staff: boolean;
}

export interface BackfillSources {
  users: BackfillUser[];
  entries: Array<{ userId: string; guest: boolean; at: number }>;
  exits: Array<{ userId: string; guest: boolean; at: number; exit: string }>;
  /** analytics_exclude ids (empty when the table is not there yet). */
  excluded: string[];
}

export interface ActivityRow {
  actorId: string;
  day: string;
  source: Platform;
  guest: boolean;
  firstAt: number;
  lastAt: number;
  hits: number;
}

export interface OriginRow {
  actorId: string;
  firstAt: number;
  source: Platform;
  guest: boolean;
}

export interface FunnelRow {
  subjectId: string;
  step: StoredFunnelStep;
  at: number;
  source: Platform;
}

export interface BackfillPlan {
  activity: ActivityRow[];
  origins: OriginRow[];
  funnel: FunnelRow[];
}

export function planBackfill(s: BackfillSources): BackfillPlan {
  const users = new Map(s.users.map((u) => [u.id.toLowerCase(), u]));
  const userSource = (u: BackfillUser): Platform => (u.idos ? "idos" : u.seeker ? "seeker" : "web");
  const guestAccount = new Map<string, BackfillUser>();
  for (const u of s.users) if (u.guestOrigin) guestAccount.set(u.guestOrigin.toLowerCase(), u);
  const sourceOf = (actor: string): Platform => {
    const u = users.get(actor) ?? guestAccount.get(actor);
    return u ? userSource(u) : "web";
  };

  type Ev = { actor: string; guest: boolean; at: number; kind: "signup" | "entry" | "exit"; exit?: string };
  const events: Ev[] = [];
  for (const u of s.users) events.push({ actor: u.id.toLowerCase(), guest: false, at: u.createdAt, kind: "signup" });
  for (const e of s.entries) events.push({ actor: e.userId.toLowerCase(), guest: e.guest, at: e.at, kind: "entry" });
  for (const e of s.exits) events.push({ actor: e.userId.toLowerCase(), guest: e.guest, at: e.at, kind: "exit", exit: e.exit });
  events.sort((a, b) => a.at - b.at || a.actor.localeCompare(b.actor));

  const activity = new Map<string, ActivityRow>();
  const origins = new Map<string, OriginRow>();
  const funnel = new Map<string, FunnelRow>();
  const entriesOf = new Map<string, number>();
  const step = (actor: string, st: StoredFunnelStep, at: number) => {
    const k = `${actor}|${st}`;
    if (!funnel.has(k)) funnel.set(k, { subjectId: actor, step: st, at, source: sourceOf(actor) });
  };

  for (const e of events) {
    // An account's own rows are never guest rows (a carried exit moved to the account keeps guest = false).
    const guest = e.guest && !users.has(e.actor);
    const source = sourceOf(e.actor);
    const day = dayKey(e.at);
    const ak = `${e.actor}|${day}|${source}`;
    const a = activity.get(ak);
    if (a) {
      a.lastAt = Math.max(a.lastAt, e.at);
      a.hits++;
    } else activity.set(ak, { actorId: e.actor, day, source, guest, firstAt: e.at, lastAt: e.at, hits: 1 });
    if (!origins.has(e.actor)) origins.set(e.actor, { actorId: e.actor, firstAt: e.at, source, guest });
    step(e.actor, "session", e.at);
    if (e.kind === "signup") step(e.actor, "registered", e.at);
    if (e.kind === "entry") {
      const n = (entriesOf.get(e.actor) ?? 0) + 1;
      entriesOf.set(e.actor, n);
      if (n === 1) {
        step(e.actor, "map_join", e.at);
        const g = users.get(e.actor)?.guestOrigin?.toLowerCase();
        if (g && (entriesOf.get(g) ?? 0) > 0) step(e.actor, "second_raid", e.at);
      } else step(e.actor, "second_raid", e.at);
    }
    if (e.kind === "exit") {
      step(e.actor, "first_raid_end", e.at);
      if (e.exit === "extract") step(e.actor, "first_extract", e.at);
    }
  }
  return { activity: [...activity.values()], origins: [...origins.values()], funnel: [...funnel.values()] };
}

// ---------------------------------------------------------------------------------------- report

export interface BackfillReport {
  rows: { activity: number; origins: number; funnel: number };
  people: number;
  accounts: number;
  guestsOnly: number;
  byPlatform: Record<string, number>;
  /** People active per UTC day, the last 7 days (today last). */
  dauLast7: Array<{ day: string; dau: number }>;
  d1: { cohort: number; back: number; rate: number | null };
  d7: { cohort: number; back: number; rate: number | null };
  funnel: Array<{ step: FunnelStep; people: number }>;
}

/**
 * Aggregates of a plan, person-level and without our own traffic (staff accounts, analytics_exclude),
 * like /admin shows them. Aggregates only: no ids.
 */
export function reportBackfill(s: BackfillSources, plan: BackfillPlan, todayMs: number): BackfillReport {
  const personOf = resolvePersons(s.users);
  const staff = new Set(s.users.filter((u) => u.staff).map((u) => u.id.toLowerCase()));
  const excluded = new Set(s.excluded.map((x) => x.toLowerCase()));
  const counted = (actor: string) => {
    const p = personOf(actor);
    return !staff.has(actor) && !staff.has(p) && !excluded.has(actor) && !excluded.has(p);
  };
  const userIds = new Set(s.users.map((u) => u.id.toLowerCase()));
  const people = new Map<string, { firstDay: string; days: Set<string>; platform: Platform; platformAt: number }>();
  for (const a of plan.activity) {
    if (!counted(a.actorId)) continue;
    const p = personOf(a.actorId);
    const x = people.get(p) ?? { firstDay: a.day, days: new Set<string>(), platform: a.source, platformAt: Infinity };
    x.days.add(a.day);
    if (a.day < x.firstDay) x.firstDay = a.day;
    people.set(p, x);
  }
  for (const o of plan.origins) {
    const x = people.get(personOf(o.actorId));
    if (x && o.firstAt < x.platformAt) {
      x.platform = o.source;
      x.platformAt = o.firstAt;
    }
  }
  const today = dayKey(todayMs);
  const yesterday = addDays(today, -1);
  const list = [...people.values()];
  const byPlatform: Record<string, number> = {};
  for (const p of list) byPlatform[p.platform] = (byPlatform[p.platform] ?? 0) + 1;
  const accounts = [...people.keys()].filter((p) => userIds.has(p)).length;

  const reached = new Map<FunnelStep, Set<string>>(FUNNEL_STEPS.map((st) => [st, new Set<string>()]));
  for (const f of plan.funnel) if (counted(f.subjectId)) reached.get(f.step)!.add(personOf(f.subjectId));
  for (const [p, x] of people) if (x.days.has(addDays(x.firstDay, 1))) reached.get("returned_d1")!.add(p);

  return {
    rows: { activity: plan.activity.length, origins: plan.origins.length, funnel: plan.funnel.length },
    people: people.size,
    accounts,
    guestsOnly: people.size - accounts,
    byPlatform,
    dauLast7: Array.from({ length: 7 }, (_, i) => {
      const day = addDays(today, i - 6);
      return { day, dau: list.filter((p) => p.days.has(day)).length };
    }),
    d1: dnRetention(list, 1, yesterday),
    d7: dnRetention(list, 7, yesterday),
    funnel: FUNNEL_STEPS.map((st) => ({ step: st, people: reached.get(st)!.size })),
  };
}

// -------------------------------------------------------------------------------- DB read / write

/** Reads the sources (read-only queries). analytics_exclude may not exist yet (migration 026). */
export async function loadBackfillSources(db: Pick<Db, "execute">): Promise<BackfillSources> {
  const [u, en, ex, xt] = await Promise.all([
    db.execute<{ id: string; merged_into: string | null; guest_origin: string | null; created_at: number; idos: boolean; seeker: boolean; staff: boolean }>(sql`
      select u.id, u.merged_into, u.guest_origin, (extract(epoch from u.created_at) * 1000)::float8 as created_at,
        u.idos_user_id is not null as idos, u.role is not null as staff,
        exists (select 1 from seeker_checks s where s.wallet = u.wallet_pubkey and s.sgt_mint is not null) as seeker
      from users u`),
    db.execute<{ user_id: string; guest: boolean; at: number }>(sql`select user_id, guest, (extract(epoch from created_at) * 1000)::float8 as at from raid_entries`),
    db.execute<{ user_id: string; guest: boolean; at: number; exit: string }>(sql`select user_id, guest, (extract(epoch from at) * 1000)::float8 as at, exit from raid_exits`),
    db.execute<{ t: string | null }>(sql`select to_regclass('analytics_exclude')::text as t`),
  ]);
  const excluded = xt.rows[0]?.t ? (await db.execute<{ actor_id: string }>(sql`select actor_id from analytics_exclude`)).rows.map((r) => r.actor_id) : [];
  return sourcesFromRows({ users: u.rows, entries: en.rows, exits: ex.rows, excluded });
}

/** Raw query rows (from the DB, or a JSON dump of the same queries: scripts/backfill-player-analytics.ts) → sources. */
export function sourcesFromRows(r: {
  users: Array<{ id: string; merged_into: string | null; guest_origin: string | null; created_at: number | string; idos: boolean; seeker: boolean; staff: boolean }>;
  entries: Array<{ user_id: string; guest: boolean; at: number | string }>;
  exits: Array<{ user_id: string; guest: boolean; at: number | string; exit: string }>;
  excluded?: string[];
}): BackfillSources {
  // Epoch milliseconds (the queries above select them so; a JSON dump carries the same numbers).
  const ms = (t: number | string) => Number(t);
  return {
    users: r.users.map((x) => ({ id: x.id, mergedInto: x.merged_into, guestOrigin: x.guest_origin, createdAt: ms(x.created_at), idos: !!x.idos, seeker: !!x.seeker, staff: !!x.staff })),
    entries: r.entries.map((x) => ({ userId: x.user_id, guest: !!x.guest, at: ms(x.at) })),
    exits: r.exits.map((x) => ({ userId: x.user_id, guest: !!x.guest, at: ms(x.at), exit: x.exit })),
    excluded: r.excluded ?? [],
  };
}

const CHUNK = 500;

/** Writes a plan in one transaction (idempotent; see the module comment). */
export async function writeBackfill(db: Db, plan: BackfillPlan): Promise<void> {
  const ts = (ms: number) => new Date(ms).toISOString();
  await db.transaction(async (tx) => {
    for (let i = 0; i < plan.activity.length; i += CHUNK) {
      const part = plan.activity.slice(i, i + CHUNK);
      await tx.execute(sql`
        insert into activity_days (actor_id, day, source, guest, first_at, last_at, hits)
        values ${sql.join(part.map((a) => sql`(${a.actorId}::uuid, ${a.day}::date, ${a.source}, ${a.guest}, ${ts(a.firstAt)}::timestamptz, ${ts(a.lastAt)}::timestamptz, ${a.hits})`), sql`, `)}
        on conflict (actor_id, day, source) do update set
          first_at = least(activity_days.first_at, excluded.first_at),
          last_at = greatest(activity_days.last_at, excluded.last_at),
          hits = greatest(activity_days.hits, excluded.hits)`);
    }
    for (let i = 0; i < plan.origins.length; i += CHUNK) {
      const part = plan.origins.slice(i, i + CHUNK);
      await tx.execute(sql`
        insert into player_origin (actor_id, first_at, source, guest)
        values ${sql.join(part.map((o) => sql`(${o.actorId}::uuid, ${ts(o.firstAt)}::timestamptz, ${o.source}, ${o.guest})`), sql`, `)}
        on conflict (actor_id) do update set first_at = least(player_origin.first_at, excluded.first_at)`);
    }
    for (let i = 0; i < plan.funnel.length; i += CHUNK) {
      const part = plan.funnel.slice(i, i + CHUNK);
      await tx.execute(sql`
        insert into funnel_events (subject_id, step, at, source)
        values ${sql.join(part.map((f) => sql`(${f.subjectId}::uuid, ${f.step}, ${ts(f.at)}::timestamptz, ${f.source})`), sql`, `)}
        on conflict (subject_id, step) do update set at = least(funnel_events.at, excluded.at)`);
    }
  });
}

/** Human-readable report lines (aggregates only). */
export function formatBackfillReport(r: BackfillReport): string {
  const pct = (x: { cohort: number; back: number; rate: number | null }) =>
    x.rate === null ? `нет данных (когорта 0)` : `${Math.round(x.rate * 100)}% (${x.back} из ${x.cohort})`;
  return [
    `rows planned: activity_days ${r.rows.activity}, player_origin ${r.rows.origins}, funnel_events ${r.rows.funnel}`,
    `people (without our own traffic): ${r.people} — accounts ${r.accounts}, guests only ${r.guestsOnly}`,
    `by platform: ${Object.entries(r.byPlatform).map(([k, v]) => `${k} ${v}`).join(", ") || "—"}`,
    `DAU last 7 days: ${r.dauLast7.map((d) => `${d.day.slice(5)} ${d.dau}`).join(" · ")}`,
    `D1: ${pct(r.d1)}; D7: ${pct(r.d7)}`,
    `funnel (people, all time): ${r.funnel.map((f) => `${f.step} ${f.people}`).join(" → ")}`,
  ].join("\n");
}
