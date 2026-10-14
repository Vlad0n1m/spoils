/**
 * Hold, release and void of season points (GS §8.6–§8.7, WP-11). season_points never changes after it is
 * written (migration 037's trigger): a hold or a release is a season_point_marks row (the latest mark of a
 * row wins — a held row counts nowhere until released), a void is a compensating row (`voids_id`, `rule`,
 * points ≤ 0) that takes the rest of the voided row out of every total. The global pause is
 * economy_params.season_points_paused: while it is 1 every new row is written with a `hold` mark (award.ts:
 * rule §8.7, no flag, note PAUSE_HOLD_NOTE); pausing and resuming are public changelog lines (season_rules_changelog).
 * The pause's holds are lifted publicly for the whole season at once (releasePaused, after the resume: GS P-10,
 * §8.6 — a global hold needs no flag); a row Vlad held with a flag on top of the pause stays held.
 *
 * Writes are Vlad's only (INTEGRITY_WRITERS, the route app/api/admin/season/marks), each an admin_audit row
 * with its flag. A hold or void of one guild needs a flag of THAT guild (integrity_flags.guild_id); of one
 * account's rows a flag that concerns the account (flagConcerns: its own, a merged one's, or its guild's).
 * week-close.ts writes its P-11 / P-12 compensations through writeCompensation too.
 */
import { sql, type SQL } from "drizzle-orm";
import { POINT_SOURCES, SEASON_RULES_V, type PointSource, type ZeroReason } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { writeAudit, type AuditActor } from "../integrity/audit";
import { flagConcerns } from "../integrity/sanctions";
import { ensureUserWeek } from "./user-weeks";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** economy_params key of the global pause (GS P-10, §8.7). */
export const PARAM_SEASON_POINTS_PAUSED = "season_points_paused";
/** The note of the pause's hold marks (award.ts: rule §8.7, no flag) — what releasePaused lifts. */
export const PAUSE_HOLD_NOTE = PARAM_SEASON_POINTS_PAUSED;
/** The public changelog line of a release of the pause's holds. */
export const PARAM_SEASON_POINTS_PAUSE_RELEASE = "season_points_paused_release";

/** The global pause is on. */
export async function pointsPaused(q: Q): Promise<boolean> {
  const r = await q.execute<{ value: unknown }>(sql`select value from economy_params where key = ${PARAM_SEASON_POINTS_PAUSED}`);
  const v = r.rows[0]?.value;
  return typeof v === "number" ? v >= 1 : v === true || v === "1";
}

/**
 * SQL boolean: point row `alias` is held now — its latest mark is `hold`. Rows without marks are not held.
 */
export function heldSql(alias: string): SQL {
  return sql`coalesce((select m.kind = 'hold' from season_point_marks m where m.point_id = ${sql.raw(alias)}.id order by m.at desc, m.id desc limit 1), false)`;
}

/** One original row as a compensation reads it. */
export interface VoidTarget {
  id: number;
  seasonId: string;
  guildId: string | null;
  userId: string;
  origUserId: string | null;
  /** The roster's account of a row a merge re-pointed after the roster lock (board.ts HOLDER_KEY); the void keeps it. */
  lockUserId: string | null;
  source: PointSource;
  points: number;
  week: string;
  at: number;
  /** Already voided (Σ of its compensating rows, ≤ 0). */
  voided: number;
}

/** Rows to void or mark: what is left of each (points + already voided). */
export async function voidTargets(q: Q, where: SQL): Promise<VoidTarget[]> {
  const r = await q.execute<{
    id: number; season_id: string; guild_id: string | null; user_id: string; orig_user_id: string | null; lock_user_id: string | null;
    source: PointSource; points: number; week: string; at: Date | string; voided: number;
  }>(sql`
    select p.id, p.season_id, p.guild_id::text as guild_id, p.user_id::text as user_id, p.orig_user_id::text as orig_user_id,
      p.lock_user_id::text as lock_user_id, p.source,
      p.points, to_char(p.week, 'YYYY-MM-DD') as week, p.at,
      coalesce((select sum(c.points) from season_points c where c.voids_id = p.id), 0)::int as voided
    from season_points p where p.voids_id is null and (${where}) order by p.at, p.id`);
  return r.rows.map((x) => ({
    id: Number(x.id),
    seasonId: x.season_id,
    guildId: x.guild_id,
    userId: x.user_id,
    origUserId: x.orig_user_id,
    lockUserId: x.lock_user_id,
    source: x.source,
    points: Number(x.points),
    week: x.week,
    at: new Date(x.at).getTime(),
    voided: Number(x.voided),
  }));
}

/**
 * A compensating row for `t`: −cut points (cut ≤ what is left of it), same season, guild, account, source and
 * week, rule `rule`, ref `void:<key>:<id>` (one per original row and key — a re-run writes nothing). Keeps
 * season_user_weeks.counted equal to the account's rows (§8.10). Returns the points taken (≥ 0).
 */
export async function writeCompensation(
  tx: Pick<Tx, "execute">,
  t: VoidTarget,
  cut: number,
  i: { rule: string; key: string; reason?: ZeroReason | null; now: Date },
): Promise<number> {
  const left = t.points + t.voided;
  const take = Math.min(Math.max(0, Math.floor(cut)), left);
  if (take <= 0) return 0;
  // The account's week row first (seeded from the journal when missing — before this row is added to it).
  await ensureUserWeek(tx, t.seasonId, t.origUserId ?? t.userId, t.week);
  const ins = await tx.execute<{ id: number }>(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, zero_reason, voids_id, rule, orig_user_id, lock_user_id)
    values (${t.seasonId}, ${t.guildId}::uuid, ${t.userId}::uuid, ${t.source}, ${`void:${i.key}:${t.id}`}, 0, ${-take}, ${t.week}::date, ${i.now},
      ${i.reason ?? null}, ${t.id}, ${i.rule}, ${t.origUserId}::uuid, ${t.lockUserId}::uuid)
    on conflict (source, ref_id) do nothing returning id`);
  if (ins.rows.length === 0) return 0;
  t.voided -= take;
  await tx.execute(sql`
    update season_user_weeks set counted = counted - ${take}, updated_at = ${i.now}
    where season_id = ${t.seasonId} and user_id = ${t.origUserId ?? t.userId}::uuid and week = ${t.week}::date`);
  return take;
}

/** Which rows an admin action takes (always one season; at least a guild, an account or row ids). */
export interface MarkSelection {
  seasonId: string;
  guildId?: string | null;
  userId?: string | null;
  /** A season week date (YYYY-MM-DD). */
  week?: string | null;
  source?: PointSource | null;
  pointIds?: readonly number[] | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WEEK_RE = /^\d{4}-\d{2}-\d{2}$/;

export type MarkError =
  | "bad_selection" | "needs_flag" | "unknown_flag" | "flag_not_theirs" | "nothing_selected" | "bad_rule";
export type MarkResult = { ok: true; rows: number; points: number } | { ok: false; error: MarkError };

function selectionSql(s: MarkSelection): SQL | null {
  const parts: SQL[] = [sql`p.season_id = ${s.seasonId}`];
  let narrowed = false;
  if (s.guildId) {
    if (!UUID_RE.test(s.guildId)) return null;
    parts.push(sql`p.guild_id = ${s.guildId}::uuid`);
    narrowed = true;
  }
  if (s.userId) {
    if (!UUID_RE.test(s.userId)) return null;
    parts.push(sql`coalesce(p.orig_user_id, p.user_id) = ${s.userId}::uuid`);
    narrowed = true;
  }
  if (s.pointIds && s.pointIds.length > 0) {
    if (!s.pointIds.every((n) => Number.isSafeInteger(n) && n > 0)) return null;
    parts.push(sql`p.id = any(${`{${s.pointIds.join(",")}}`}::bigint[])`);
    narrowed = true;
  }
  if (s.week) {
    if (!WEEK_RE.test(s.week)) return null;
    parts.push(sql`p.week = ${s.week}::date`);
  }
  if (s.source) {
    if (!POINT_SOURCES.includes(s.source)) return null;
    parts.push(sql`p.source = ${s.source}`);
  }
  return narrowed ? sql.join(parts, sql` and `) : null;
}

/**
 * GS §8.6: the flag an action rests on must be about what it takes — a guild's rows need a flag of that guild,
 * an account's rows (or row ids) a flag that concerns every account involved.
 */
async function flagAllows(q: Pick<Db, "execute">, flagId: number, s: MarkSelection, users: readonly string[]): Promise<MarkError | null> {
  const f = await q.execute<{ guild_id: string | null }>(sql`select guild_id::text as guild_id from integrity_flags where id = ${flagId}`);
  if (f.rows.length === 0) return "unknown_flag";
  const flagGuild = f.rows[0]!.guild_id?.toLowerCase() ?? null;
  if (s.guildId && !s.userId && !(s.pointIds && s.pointIds.length > 0)) {
    return flagGuild === s.guildId.toLowerCase() ? null : "flag_not_theirs";
  }
  for (const u of users) {
    if ((await flagConcerns(q, flagId, u)) !== true) return "flag_not_theirs";
  }
  return null;
}

async function selected(q: Pick<Db, "execute">, s: MarkSelection, flagId: number | null): Promise<{ error: MarkError } | { rows: VoidTarget[] }> {
  const where = selectionSql(s);
  if (!where) return { error: "bad_selection" };
  if (flagId === null || !Number.isSafeInteger(flagId)) return { error: "needs_flag" };
  const rows = await voidTargets(q, where);
  if (rows.length === 0) return { error: "nothing_selected" };
  const users = [...new Set(rows.map((r) => (r.origUserId ?? r.userId).toLowerCase()))];
  const deny = await flagAllows(q, flagId, s, users);
  return deny ? { error: deny } : { rows };
}

const RULE_RE = /^[A-Z]-\d{1,2}[a-z]?$|^§\d+(\.\d+)?$/;

async function mark(db: Db, actor: AuditActor, kind: "hold" | "release", i: { selection: MarkSelection; flagId: number | null; rule: string; note?: string | null }, now: Date): Promise<MarkResult> {
  if (!RULE_RE.test(i.rule)) return { ok: false, error: "bad_rule" };
  return db.transaction(async (tx) => {
    const sel = await selected(tx, i.selection, i.flagId);
    if ("error" in sel) return { ok: false as const, error: sel.error };
    for (const r of sel.rows) {
      await tx.execute(sql`
        insert into season_point_marks (point_id, kind, rule, flag_id, by, note, at)
        values (${r.id}, ${kind}, ${i.rule}, ${i.flagId}, ${actor.id}, ${i.note ?? null}, ${now})`);
    }
    const points = sel.rows.reduce((n, r) => n + r.points + r.voided, 0);
    await writeAudit(tx, actor, {
      action: `season_${kind}`,
      target: `flag:${i.flagId}`,
      newValue: { selection: i.selection, rule: i.rule, rows: sel.rows.length, points },
      note: i.note ?? null,
    }, now);
    return { ok: true as const, rows: sel.rows.length, points };
  });
}

/** Hold rows (GS §8.7): they count nowhere until released. */
export function holdPoints(db: Db, actor: AuditActor, i: { selection: MarkSelection; flagId: number | null; rule: string; note?: string | null }, now: Date = new Date()): Promise<MarkResult> {
  return mark(db, actor, "hold", i, now);
}

/** Release held rows (GS §8.7). */
export function releasePoints(db: Db, actor: AuditActor, i: { selection: MarkSelection; flagId: number | null; rule: string; note?: string | null }, now: Date = new Date()): Promise<MarkResult> {
  return mark(db, actor, "release", i, now);
}

/** Void what is left of the selected rows with compensating rows of rule `rule` (`Removed: rule N`). */
export async function voidPoints(db: Db, actor: AuditActor, i: { selection: MarkSelection; flagId: number | null; rule: string; note?: string | null }, now: Date = new Date()): Promise<MarkResult> {
  if (!RULE_RE.test(i.rule)) return { ok: false, error: "bad_rule" };
  return db.transaction(async (tx) => {
    const sel = await selected(tx, i.selection, i.flagId);
    if ("error" in sel) return { ok: false as const, error: sel.error };
    let points = 0;
    let rows = 0;
    for (const r of sel.rows) {
      const took = await writeCompensation(tx, r, r.points + r.voided, { rule: i.rule, key: `${i.rule}:f${i.flagId}`, now });
      if (took > 0) {
        points += took;
        rows++;
      }
    }
    await writeAudit(tx, actor, {
      action: "season_void",
      target: `flag:${i.flagId}`,
      newValue: { selection: i.selection, rule: i.rule, rows, points },
      note: i.note ?? null,
    }, now);
    return { ok: true as const, rows, points };
  });
}

/** Turn the global pause on or off: the param, a public changelog line and an admin_audit row. */
export async function setPointsPaused(db: Db, actor: AuditActor, paused: boolean, i: { seasonId: string; reason: string }, now: Date = new Date()): Promise<{ ok: true; changed: boolean }> {
  return db.transaction(async (tx) => {
    const was = await pointsPaused(tx);
    if (was === paused) return { ok: true as const, changed: false };
    await tx.execute(sql`
      insert into economy_params (key, value, updated_at) values (${PARAM_SEASON_POINTS_PAUSED}, ${JSON.stringify(paused ? 1 : 0)}::jsonb, ${now})
      on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`);
    await tx.execute(sql`
      insert into season_rules_changelog (season_id, version, param, old_value, new_value, reason, by, at)
      values (${i.seasonId}, ${SEASON_RULES_V}, ${PARAM_SEASON_POINTS_PAUSED}, ${JSON.stringify(was ? 1 : 0)}::jsonb, ${JSON.stringify(paused ? 1 : 0)}::jsonb,
        ${i.reason.slice(0, 500)}, ${actor.id}, ${now})`);
    await writeAudit(tx, actor, { action: "season_pause", target: PARAM_SEASON_POINTS_PAUSED, oldValue: was, newValue: paused, note: i.reason }, now);
    return { ok: true as const, changed: true };
  });
}

export type ReleasePausedResult =
  | { ok: true; rows: number; points: number }
  | { ok: false; error: "still_paused" | "nothing_held" };

/**
 * Lift the global pause's holds (GS P-10, §8.6–§8.7): a `release` mark (rule §8.7, no flag) on every row of the
 * season whose latest mark is still the pause's hold — rows held since with a flag (a later flagged hold) stay
 * held, voided rows stay out through their compensations. Refused while the pause is on (new rows would keep
 * being held). Public: a changelog line `season_points_paused_release` (held rows → 0, the reason) and an
 * admin_audit row. A second run finds nothing (`nothing_held`).
 */
export async function releasePaused(db: Db, actor: AuditActor, i: { seasonId: string; reason: string }, now: Date = new Date()): Promise<ReleasePausedResult> {
  return db.transaction(async (tx) => {
    // The param row first, FOR UPDATE: a concurrent pause waits, so no row is held after this snapshot and missed.
    await tx.execute(sql`select 1 from economy_params where key = ${PARAM_SEASON_POINTS_PAUSED} for update`);
    if (await pointsPaused(tx)) return { ok: false as const, error: "still_paused" as const };
    const r = await tx.execute<{ id: number; points: number }>(sql`
      with held as (
        select p.id, p.points + coalesce((select sum(c.points) from season_points c where c.voids_id = p.id), 0) as left_points
        from season_points p
        where p.season_id = ${i.seasonId} and p.voids_id is null
          and exists (
            select 1 from (select m.kind, m.flag_id, m.note from season_point_marks m where m.point_id = p.id order by m.at desc, m.id desc limit 1) l
            where l.kind = 'hold' and l.flag_id is null and l.note = ${PAUSE_HOLD_NOTE})
      ), marked as (
        insert into season_point_marks (point_id, kind, rule, flag_id, by, note, at)
        select h.id, 'release', '§8.7', null, ${actor.id}, ${PAUSE_HOLD_NOTE}, ${now} from held h
        returning point_id
      )
      select h.id, h.left_points::int as points from held h join marked m on m.point_id = h.id`);
    if (r.rows.length === 0) return { ok: false as const, error: "nothing_held" as const };
    const rows = r.rows.length;
    const points = r.rows.reduce((n, x) => n + Math.max(0, Number(x.points)), 0);
    await tx.execute(sql`
      insert into season_rules_changelog (season_id, version, param, old_value, new_value, reason, by, at)
      values (${i.seasonId}, ${SEASON_RULES_V}, ${PARAM_SEASON_POINTS_PAUSE_RELEASE}, ${JSON.stringify({ held: rows, points })}::jsonb,
        ${JSON.stringify({ held: 0 })}::jsonb, ${i.reason.slice(0, 500)}, ${actor.id}, ${now})`);
    await writeAudit(tx, actor, { action: "season_release_paused", target: PARAM_SEASON_POINTS_PAUSED, newValue: { seasonId: i.seasonId, rows, points }, note: i.reason }, now);
    return { ok: true as const, rows, points };
  });
}
