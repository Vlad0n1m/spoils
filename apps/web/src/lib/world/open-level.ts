/**
 * Open level of a world server on the web (HW §4; shared map/hex/open-level.ts does the math):
 *   - the history: world_tile_open rows of the server, oldest first — the OpenLevelSource every
 *     openTiles / tileOpenState / rushRaise / recalcOpenLevel call of W reads (a tile follows a change
 *     from its next prewarm, so the set of open tiles changes without MIA);
 *   - the daily recalculation (cron economy-daily, OPEN_LEVEL.RECALC_AT_UTC): the p75 of concurrent
 *     active sessions over the 7 days ending at each of the last days, from world_fill_samples.active;
 *   - the rush raise (W's world minute): world_fill_samples.fill of the last RUSH_HOLD_MS + a margin;
 *   - Vlad's manual override: one more change row (source 'override'), refused in the last
 *     OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season (openLevelOverrideAllowed); the public changelog is
 *     the table itself.
 * Every change is a new row, never an update: the history is the changelog.
 */
import { sql } from "drizzle-orm";
import {
  OPEN_LEVEL,
  openLevelAt,
  openLevelOverrideAllowed,
  recalcOpenLevel,
  rushRaise,
  type FillSample,
  type OpenLevel,
  type OpenLevelChange,
  type OpenLevelSource,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY = 86_400_000;
/** p75 window of the open level (HW §4.1: "p75 активных одновременно за 7 дней"). */
export const P75_WINDOW_DAYS = 7;

/** The server's level changes, oldest first (empty: L0 — openLevelAt of an empty history). */
export async function levelHistory(db: Q, worldId: string): Promise<OpenLevelChange[]> {
  const r = await db.execute<{ at: Date | string; level: number }>(sql`
    select at, level from world_tile_open where world_id = ${worldId} order by at, id`);
  return r.rows.map((x) => ({ at: new Date(x.at).getTime(), level: Number(x.level) as OpenLevel }));
}

export async function levelSource(db: Q, worldId: string): Promise<OpenLevelSource> {
  return { levels: await levelHistory(db, worldId) };
}

export async function currentLevel(db: Q, worldId: string, now: number): Promise<OpenLevel> {
  return openLevelAt(await levelSource(db, worldId), now);
}

export interface LevelChangeInput {
  worldId: string;
  at: number;
  level: OpenLevel;
  source: "init" | "daily" | "rush" | "override";
  reason?: string | null;
  p75?: number | null;
  by?: string | null;
}

/** Appends a change row (the previous level recorded beside it). */
export async function recordLevelChange(db: Q, c: LevelChangeInput): Promise<void> {
  const prev = openLevelAt({ levels: await levelHistory(db, c.worldId) }, c.at);
  await db.execute(sql`
    insert into world_tile_open (world_id, at, level, prev_level, source, reason, p75, by)
    values (${c.worldId}, ${new Date(c.at)}, ${c.level}, ${prev}, ${c.source}, ${c.reason ?? null}, ${c.p75 ?? null}, ${c.by ?? null})`);
}

/**
 * p75 of the active-session samples in (end − P75_WINDOW_DAYS, end], or NaN without samples (a missing
 * measurement, never an empty server: recalcOpenLevel then does not go down).
 */
export async function activeP75(db: Q, worldId: string, end: number): Promise<number> {
  const r = await db.execute<{ p: number | null; n: number }>(sql`
    select percentile_cont(0.75) within group (order by active)::float8 as p, count(*)::int as n
    from world_fill_samples
    where world_id = ${worldId} and at > ${new Date(end - P75_WINDOW_DAYS * DAY)} and at <= ${new Date(end)}`);
  const row = r.rows[0];
  return row && Number(row.n) > 0 && row.p !== null ? Number(row.p) : NaN;
}

/**
 * Daily recalculation of one server at `now` (economy-daily, 00:05 UTC): the 7-day p75 ending at each of
 * the last DOWN_AFTER_DAYS UTC midnights (oldest first; the latest one is today's 00:00) → recalcOpenLevel
 * over the history. A new level is recorded from `now` (source 'daily'). Returns the level in force after.
 */
export async function recalcServerLevel(db: Q, worldId: string, now: number): Promise<{ from: OpenLevel; to: OpenLevel; p75: number }> {
  const src = await levelSource(db, worldId);
  const from = openLevelAt(src, now);
  const midnight = Math.floor(now / DAY) * DAY;
  const days: number[] = [];
  for (let i = OPEN_LEVEL.DOWN_AFTER_DAYS - 1; i >= 0; i--) days.push(await activeP75(db, worldId, midnight - i * DAY));
  const to = recalcOpenLevel(src, days, now);
  const p75 = days[days.length - 1]!;
  if (to !== from) {
    await recordLevelChange(db, { worldId, at: now, level: to, source: "daily", reason: to > from ? "up" : "down", p75: Number.isFinite(p75) ? p75 : null });
  }
  return { from, to, p75 };
}

/** The rush raise of one server at `now` (W's world minute): one level up when the open tiles stayed full. */
export async function rushCheck(db: Q, worldId: string, now: number): Promise<{ from: OpenLevel; to: OpenLevel }> {
  const src = await levelSource(db, worldId);
  const from = openLevelAt(src, now);
  const since = now - OPEN_LEVEL.RUSH_HOLD_MS - 2 * OPEN_LEVEL.RUSH_SAMPLE_GAP_MS;
  const r = await db.execute<{ at: Date | string; fill: number }>(sql`
    select at, fill from world_fill_samples where world_id = ${worldId} and at > ${new Date(since)} and at <= ${new Date(now)} order by at`);
  const samples: FillSample[] = r.rows.map((x) => ({ at: new Date(x.at).getTime(), fill: Number(x.fill) }));
  const to = rushRaise(src, samples, now);
  if (to !== from) await recordLevelChange(db, { worldId, at: now, level: to, source: "rush", reason: "open tiles full" });
  return { from, to };
}

/**
 * Vlad's manual override (HW §4.2): from the next wipe of each tile, like every change; refused in the
 * last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season (`seasonEndsAt` null: no end set → allowed).
 */
export async function overrideOpenLevel(
  db: Q,
  a: { worldId: string; level: OpenLevel; reason: string; by: string; now: number; seasonEndsAt: number | null },
): Promise<{ ok: true } | { ok: false; code: "season_end" | "bad_level" }> {
  if (!Number.isInteger(a.level) || a.level < 0 || a.level > 3) return { ok: false, code: "bad_level" };
  if (a.seasonEndsAt !== null && !openLevelOverrideAllowed(a.now, a.seasonEndsAt)) return { ok: false, code: "season_end" };
  await recordLevelChange(db, { worldId: a.worldId, at: a.now, level: a.level, source: "override", reason: a.reason.slice(0, 200), by: a.by });
  return { ok: true };
}
