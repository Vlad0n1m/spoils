/**
 * Counters of the hex world (WP-7): the seat refusals HW §7.4 names `tile_full_denied{tile, side}` and the
 * free-kit refusals HW §8.6 names `entry_limit_hit{level}`. The project has no metrics backend, so a counter
 * is one log line (`[metric] name label=value …`, for the log search) and an hourly row of world_metrics
 * (hour, name, labels → n; /admin and SQL read it). A counter never fails its caller: it is written outside
 * the refusing transaction, after it, and errors are logged and dropped.
 *
 *   tile_full_denied{tile, side, reason}  W refused a seat: tile = "<world>:<q,r>", side = the side's guild id
 *                                 ("solo" for a side of one player: a user id per label would grow without
 *                                 bound), reason = tile_full (the tile's cap or runtime spare) / side_full
 *                                 (the side's quota)
 *   entry_limit_hit{level}        a free-kit entry refused by ENTRY.FREE_KIT_LIMIT, by the player's level
 */
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export type WorldMetric = "tile_full_denied" | "entry_limit_hit";

const HOUR = 3_600_000;

/** Labels as one stable string ("side=tile,tile=eu1:1,0": keys sorted). */
export function metricLabels(labels: Readonly<Record<string, string | number>>): string {
  return Object.keys(labels)
    .sort()
    .map((k) => `${k}=${String(labels[k]).replace(/[\s,=]/g, "_").slice(0, 64)}`)
    .join(",");
}

/** Counts one event of `name` with `labels` at `now` (log line + hourly row). Never throws. */
export async function countWorldMetric(db: Q, name: WorldMetric, labels: Readonly<Record<string, string | number>>, now: number): Promise<void> {
  const l = metricLabels(labels);
  console.info(`[metric] ${name} ${l.replace(/,/g, " ")}`);
  try {
    await db.execute(sql`
      insert into world_metrics (hour, name, labels, n) values (${new Date(Math.floor(now / HOUR) * HOUR)}, ${name}, ${l}, 1)
      on conflict (hour, name, labels) do update set n = world_metrics.n + 1`);
  } catch (e) {
    console.error(`[metric] ${name} not stored:`, e);
  }
}

/** A seat refusal (seatVerdict / pickLobbyTile): tile_full_denied{tile, side, reason}; `side` is the session's side key. */
export function seatDenied(db: Q, worldId: string, tileKey: string, side: string, refusal: "tile_full" | "side_full", now: number): Promise<void> {
  return countWorldMetric(db, "tile_full_denied", { tile: `${worldId}:${tileKey}`, side: side.startsWith("u:") ? "solo" : side, reason: refusal }, now);
}

/** A free-kit refusal (ENTRY.FREE_KIT_LIMIT): entry_limit_hit{level}. */
export function entryLimitHit(db: Q, level: number, now: number): Promise<void> {
  return countWorldMetric(db, "entry_limit_hit", { level: Math.max(0, Math.floor(level)) }, now);
}

/** Counts of a metric since `since`, by labels (tests, /admin). */
export async function worldMetricCounts(db: Q, name: WorldMetric, since: number): Promise<Record<string, number>> {
  const r = await db.execute<{ labels: string; n: number }>(sql`
    select labels, sum(n)::int as n from world_metrics where name = ${name} and hour >= ${new Date(Math.floor(since / HOUR) * HOUR)}
    group by labels`);
  return Object.fromEntries(r.rows.map((x) => [x.labels, Number(x.n)]));
}
