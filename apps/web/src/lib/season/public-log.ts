/**
 * The public journals of /season (GS §6.6, §8.7; HW §4, §9.2; WP-15) beside the rules changelog (views.ts rulesView)
 * and the economy steps (lib/economy/changes.ts):
 * - `tileOpenLog` — the open level of the hex world per server (`world_tile_open`, HW §4: the daily recalculation,
 *   the rush raise, Vlad's override), newest first;
 * - `eventStatsByServer` — the resource events of the season per server (HW §9.2 «Прозрачность»: planned — resource
 *   events not VOID, event bosses aside; contested; the units minted by the book and the share of them carried out).
 * Both tables belong to other packages: 034 (WP-7) is in hex-world, 036 (WP-10) is not yet — until a table exists its
 * block is empty and the page says so, never an error. Servers stay ids here (`eu1`); the page prints worldServerName.
 * Nothing here is per player.
 */
import { sql, type SQL } from "drizzle-orm";
import { RES_EVENT_KINDS } from "@extract/shared";
import type { Db } from "../inventory/db";
import type { SeasonInfo } from "./config";

export interface TileOpenStepDto {
  at: number;
  server: string;
  /** Open level after the step (OPEN_LEVEL, 0…3) and before it (null for the first). */
  level: number;
  prev: number | null;
  /** init | daily | rush | override */
  source: string;
  reason: string | null;
}

export interface EventStatsDto {
  server: string;
  /** Events planned this season (any state but `VOID`). */
  planned: number;
  /** Of them, contested (GS P-4 p. 5, `contestedFor` at `DONE`). */
  contested: number;
  /** Units minted and the share of them carried out of the raid (to a stash, the market, a guild store or donated). */
  minted: number;
  extractedShare: number | null;
}

export interface SeasonChangelogDto {
  tiles: { available: boolean; steps: TileOpenStepDto[] };
  events: { available: boolean; servers: EventStatsDto[] };
}

const LIMIT = 100;

/** Columns of `table` that exist (empty when the table does not). */
async function columns(db: Pick<Db, "execute">, table: string): Promise<Set<string>> {
  const r = await db.execute<{ column_name: string }>(sql`
    select column_name from information_schema.columns where table_schema = current_schema() and table_name = ${table}`);
  return new Set(r.rows.map((x) => x.column_name));
}

/**
 * `world_tile_open` newest first (HW §4), or `available: false` before migration 034. Only steps in force at `now`
 * (`at <= now`), as WP-7's GET /api/world/levels (lib/world/open-level.ts levelChangelog) prints them.
 */
export async function tileOpenLog(db: Pick<Db, "execute">, now: number = Date.now(), limit = LIMIT): Promise<SeasonChangelogDto["tiles"]> {
  const cols = await columns(db, "world_tile_open");
  if (!["world_id", "at", "level", "prev_level", "source", "reason"].every((c) => cols.has(c))) return { available: false, steps: [] };
  const r = await db.execute<{ at: Date | string; world_id: string; level: number; prev_level: number | null; source: string; reason: string | null }>(sql`
    select at, world_id, level, prev_level, source, reason from world_tile_open where at <= ${new Date(now)}
    order by at desc, id desc limit ${Math.max(1, Math.min(LIMIT, limit))}`);
  return {
    available: true,
    steps: r.rows.map((x) => ({
      at: new Date(x.at).getTime(),
      server: x.world_id,
      level: Number(x.level),
      prev: x.prev_level === null ? null : Number(x.prev_level),
      source: x.source,
      reason: x.reason,
    })),
  };
}

/**
 * Resource events of the season per server (HW §9.2), or `available: false` while `world_events` (036) is missing or
 * lacks the columns this reads: `world_id`, `state`, `contested`, `minted`, a start time (`starts_at`, else
 * `created_at`) — and `resource_units (event_id, state)` for the carried-out share. WP-10 owns those tables; if its
 * columns differ, this reader is the one place to adapt.
 */
export async function eventStatsByServer(db: Pick<Db, "execute">, season: Pick<SeasonInfo, "startsAt" | "endsAt">): Promise<SeasonChangelogDto["events"]> {
  const ev = await columns(db, "world_events");
  const at = ev.has("starts_at") ? "starts_at" : ev.has("created_at") ? "created_at" : null;
  if (!at || !["id", "world_id", "state", "contested", "minted"].every((c) => ev.has(c))) return { available: false, servers: [] };
  const units = await columns(db, "resource_units");
  const withUnits = units.has("event_id") && units.has("state");
  const from = new Date(season.startsAt ?? 0);
  const to = season.endsAt === null ? null : new Date(season.endsAt);
  const atCol = sql.raw(`e.${at}`);
  // WP-10: event bosses share the table (kind warden / foreman / commander) — they are no resource events.
  const resKind = (alias: string) => (ev.has("kind") ? sql`and ${sql.raw(`${alias}.kind`)} in (${sql.join(RES_EVENT_KINDS.map((k) => sql`${k}`), sql`, `)})` : sql``);
  const inSeason = (alias: string) => sql`${sql.raw(`${alias}.${at}`)} >= ${from} ${to ? sql`and ${sql.raw(`${alias}.${at}`)} < ${to}` : sql``}`;
  // The book is the truth (HW §9.9 «minted = count(*) строк»): world_events.minted is written at DONE only, so a running
  // or a VOID event (its carried-out units still count) would read 0 there.
  const book = (states: SQL | null) => sql`(select count(*) from resource_units u join world_events e2 on e2.id = u.event_id
      where e2.world_id = e.world_id ${states ?? sql``} and ${inSeason("e2")} ${resKind("e2")})`;
  const out = withUnits ? book(sql`and u.state in ('in_stash', 'listed', 'guild_store', 'donated')`) : sql`null`;
  const minted = withUnits ? book(null) : sql`coalesce(sum(e.minted), 0)`;
  const r = await db.execute<{ world_id: string; planned: number; contested: number; minted: number; out: number | null }>(sql`
    select e.world_id, count(*) filter (where e.state <> 'VOID')::int as planned,
      count(*) filter (where e.contested)::int as contested, ${minted}::int as minted, ${out}::int as out
    from world_events e
    where ${atCol} >= ${from} ${to ? sql`and ${atCol} < ${to}` : sql``} ${resKind("e")}
    group by e.world_id order by e.world_id`);
  return {
    available: true,
    servers: r.rows.map((x) => {
      const minted = Number(x.minted);
      return {
        server: x.world_id,
        planned: Number(x.planned),
        contested: Number(x.contested),
        minted,
        extractedShare: x.out === null || minted <= 0 ? null : Math.min(1, Number(x.out) / minted),
      };
    }),
  };
}

/**
 * How long one web instance reuses the changelog (as the route's s-maxage). The event stats count the season's whole
 * resource book (every unit of every event, twice per server): /season is force-dynamic, so without this every view of
 * the public page would run that count.
 */
export const CHANGELOG_MEMO_MS = 60_000;
const changelogMemo = new Map<string, { at: number; dto: Promise<SeasonChangelogDto> }>();

/** GET /api/season/changelog: the world's open level steps and the season's event stats per server. */
export async function seasonChangelog(db: Pick<Db, "execute">, season: Pick<SeasonInfo, "startsAt" | "endsAt">, now: number = Date.now()): Promise<SeasonChangelogDto> {
  const key = `${season.startsAt}|${season.endsAt}`;
  const hit = changelogMemo.get(key);
  if (hit && now >= hit.at && now - hit.at < CHANGELOG_MEMO_MS) return hit.dto;
  const dto = Promise.all([tileOpenLog(db, now), eventStatsByServer(db, season)]).then(([tiles, events]) => ({ tiles, events }));
  if (changelogMemo.size > 8) changelogMemo.clear();
  changelogMemo.set(key, { at: now, dto });
  // A failed read is not kept: the next view tries again.
  dto.catch(() => {
    if (changelogMemo.get(key)?.dto === dto) changelogMemo.delete(key);
  });
  return dto;
}
