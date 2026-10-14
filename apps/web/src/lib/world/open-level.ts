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
 *     the table itself. Handles: POST /api/admin/world/level (admins), apps/web/scripts/world-level.ts (CLI);
 *   - a level going down posts `Sector C closes — low population` to the world feed (HW §4.2), one line per
 *     sector losing tiles (announceLevelDrop, after the change is committed).
 * Every change is a new row, never an update: the history is the changelog.
 */
import { sql } from "drizzle-orm";
import {
  OPEN_LEVEL,
  TILE,
  hexLayout,
  openLevelAt,
  openLevelOverrideAllowed,
  recalcOpenLevel,
  rushRaise,
  tilesAtLevel,
  type FillSample,
  type OpenLevel,
  type OpenLevelChange,
  type OpenLevelSource,
  type WorldLevelLogDto,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { postFeedSafe } from "./feed-post";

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
 * last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season (`seasonEndsAt` null: no end set → allowed) and for a
 * server that does not exist or is closed. A lower level posts its sector_closes lines.
 */
export async function overrideOpenLevel(
  db: Db,
  a: { worldId: string; level: OpenLevel; reason: string; by: string | null; now: number; seasonEndsAt: number | null },
): Promise<{ ok: true; from: OpenLevel; to: OpenLevel } | { ok: false; code: "season_end" | "bad_level" | "no_server" }> {
  if (!Number.isInteger(a.level) || a.level < 0 || a.level > 3) return { ok: false, code: "bad_level" };
  if (a.seasonEndsAt !== null && !openLevelOverrideAllowed(a.now, a.seasonEndsAt)) return { ok: false, code: "season_end" };
  const srv = await db.execute<{ layout_id: string }>(sql`select layout_id from world_servers where id = ${a.worldId} and status <> 'closed'`);
  if (!srv.rows[0]) return { ok: false, code: "no_server" };
  const from = await currentLevel(db, a.worldId, a.now);
  await recordLevelChange(db, { worldId: a.worldId, at: a.now, level: a.level, source: "override", reason: a.reason.slice(0, 200), by: a.by });
  await announceLevelDrop(db, a.worldId, from, a.level, a.now, srv.rows[0].layout_id);
  return { ok: true, from, to: a.level };
}

/**
 * The public changelog of a server's open level (GET /api/world/levels, HW §4.2): its level at `now` and its
 * last `limit` changes, newest first (time, was → now, source, reason). No `by`: the account stays private.
 * null for an unknown or closed server.
 */
export async function levelChangelog(db: Q, worldId: string, now: number, limit = 50): Promise<WorldLevelLogDto | null> {
  const srv = await db.execute<{ id: string; name: string }>(sql`select id, name from world_servers where id = ${worldId} and status <> 'closed'`);
  const s = srv.rows[0];
  if (!s) return null;
  const r = await db.execute<{ at: Date | string; level: number; prev_level: number | null; source: string; reason: string | null }>(sql`
    select at, level, prev_level, source, reason from world_tile_open
    where world_id = ${worldId} and at <= ${new Date(now)}
    order by at desc, id desc limit ${Math.max(1, Math.min(200, Math.floor(limit)))}`);
  const lvl = (v: number): OpenLevel => Math.max(0, Math.min(3, Math.floor(v))) as OpenLevel;
  return {
    serverId: s.id,
    name: s.name,
    serverTime: now,
    level: await currentLevel(db, worldId, now),
    changes: r.rows.map((x) => ({
      at: new Date(x.at).getTime(),
      from: x.prev_level === null ? null : lvl(Number(x.prev_level)),
      to: lvl(Number(x.level)),
      source: x.source as WorldLevelLogDto["changes"][number]["source"],
      reason: x.reason,
    })),
  };
}

/** Sectors that lose tiles when a server goes from level `from` to `to` (A → C → B order of HW §4.2), sorted. */
export function closingSectors(from: OpenLevel, to: OpenLevel, layoutId: string = TILE.LAYOUT_ID): string[] {
  if (to >= from) return [];
  const layout = hexLayout(layoutId);
  const stays = new Set(tilesAtLevel(to, layout));
  const sectors = new Set<string>();
  for (const k of tilesAtLevel(from, layout)) if (!stays.has(k)) sectors.add(layout.byKey.get(k)!.sector);
  return [...sectors].sort();
}

/**
 * HW §4.2: a lower level seals tiles at their next wipes — the feed says `Sector C closes — low population`
 * now, one tile cycle ahead (a line per sector losing tiles; L1 → L0 closes the outer tiles of sector A).
 * Call it after the change is committed (postFeed writes in its own transactions). Never throws.
 */
export async function announceLevelDrop(db: Db, worldId: string, from: OpenLevel, to: OpenLevel, now: number, layoutId?: string): Promise<string[]> {
  if (to >= from) return [];
  let lid = layoutId;
  if (!lid) {
    const r = await db.execute<{ layout_id: string }>(sql`select layout_id from world_servers where id = ${worldId}`);
    lid = r.rows[0]?.layout_id ?? TILE.LAYOUT_ID;
  }
  const sectors = closingSectors(from, to, lid);
  for (const sector of sectors) await postFeedSafe(db, { kind: "sector_closes", world: worldId, fields: { sector } }, now);
  return sectors;
}
