import { sql } from "drizzle-orm";
import { CHAT, feedChannels, feedText, mapNumber, worldCycleAt, worldCycleOf, type FeedKind, type WorldEventDto, type WorldEventsDto } from "@extract/shared";
import type { Db } from "../inventory/db";
import { chatWorlds } from "../chat/channels";
import { enqueueFeed, flushFeed } from "../chat/feed";
import { bossInfo } from "./boss-info";
import { worldNow } from "./clock";

// ---------------------------------------------------------------- the world feed (WP-14, HW §11.1)

/**
 * One event for the world feed. The producers only import postFeed and keep this shape (plan WP-14):
 * `sector_closes`, `server_opened` — WP-7; `boss_killed`, `legendary_extracted` — WP-8; `event_*` — WP-10;
 * `base_level` — WP-12; `season_top3` — WP-11.
 */
export interface FeedPost {
  kind: FeedKind;
  /** The server where it happened ("eu1"). */
  world: string;
  /** Template fields of CHAT.FEED[kind].text: nick, boss, tile, tier, event, time, units, item, level, place, season, sector, server. */
  fields: Readonly<Record<string, string | number>>;
  /** The player `{nick}` names: «Hide my name in the world feed» turns the nick into CHAT.HIDE_NAME_AS. */
  userId?: string | null;
  /** The guild at the moment of the event (meta) and its tag (`{tag}` reads "[ABC]"). */
  guildId?: string | null;
  tag?: string | null;
  /** Every server, for `allServers` kinds (server_opened); default — the known servers (chatWorlds). */
  worlds?: readonly string[];
}

export interface FeedPostResult {
  /** Channels the line went to (feed and, for `global` kinds, Global). */
  channels: string[];
  /** Per channel: merged into a twin, or queued (published at once when its gap allows). */
  outcome: Record<string, "merged" | "queued">;
  published: number;
}

/**
 * Writes one feed line (HW §11.1): the text from the template (the tag only after the fact — no live
 * holders, positions or wipes in the feed), to `sys:<world>` and — for `global` kinds — Global, to every
 * server for `allServers` kinds (feedChannels). Limits and merging: lib/chat/feed.ts (≤ 1 line per
 * CHAT.FEED_GAP_MS per server, ≤ 1 system line per CHAT.GLOBAL_SYS_GAP_MS in Global, same events merged).
 */
export async function postFeed(db: Db, post: FeedPost, now: number = worldNow()): Promise<FeedPostResult> {
  const fields: Record<string, string | number> = { ...post.fields };
  if (fields.tag === undefined) fields.tag = post.tag ? `[${post.tag}]` : "";
  if (post.userId) {
    const r = await db.execute<{ hide: boolean }>(sql`select feed_hide_name as hide from users where id = ${post.userId}::uuid`);
    if (r.rows[0]?.hide) fields.nick = CHAT.HIDE_NAME_AS;
  }
  const text = feedText(post.kind, fields).slice(0, 400);
  const channels = feedChannels(post.kind, post.world, post.worlds ?? chatWorlds());
  const outcome: Record<string, "merged" | "queued"> = {};
  for (const ch of channels) {
    outcome[ch] = await db.transaction((tx) => enqueueFeed(tx, ch, { kind: post.kind, text, guildId: post.guildId ?? null, tag: post.tag ?? null }, now));
  }
  let published = 0;
  for (const ch of channels) published += await flushFeed(db, ch, now);
  return { channels, outcome, published };
}

/** World rows of the last WORLD_EVENTS_CYCLES cycles feed the News feed (≈ 18 h). */
export const WORLD_EVENTS_CYCLES = 24;
export const WORLD_EVENTS_DEFAULT_LIMIT = 20;
export const WORLD_EVENTS_MAX_LIMIT = 50;

/** Same instant and cycle (never in practice): wipe before kill before spawn, newest first. */
const KIND_ORDER: Readonly<Record<WorldEventDto["kind"], number>> = { wiped: 0, boss_killed: 1, boss_spawned: 2 };

type EventRow = {
  match_id: string;
  cycle_id: number;
  status: string;
  map_id: string;
  ends_at: Date | string;
  boss_kind: string | null;
  boss_zone: string | null;
  boss_killed_by: string | null;
  boss_killed_at: Date | string | null;
  entries: number;
  extracted: number;
  died: number;
  mia: number;
};

/**
 * GET /api/world/events (spec §4.9, D27): News derived from world raids rows, no news table.
 * - `boss_spawned`: a row with an event boss, at = its map's opening (worldCycleOf startAt; not
 *   before it has opened; a voided row counts too: the boss did spawn before the crash).
 * - `boss_killed`: the cycle's first boss_killed_at over its shards, by = the killer's nickname
 *   ("" = not killed by a raider).
 * - `wiped`: the cycle's settled rows (all its shards) summed, at = ends_at (the wipe).
 * Ids are `"<cycle>:<kind>"`, so a cycle with several rows (shards, or a restart mid-cycle) shows
 * each kind once. Newest first, at most `limit`.
 */
export async function worldEvents(db: Db, limit = WORLD_EVENTS_DEFAULT_LIMIT, now = worldNow()): Promise<WorldEventsDto> {
  const n = Math.max(1, Math.min(WORLD_EVENTS_MAX_LIMIT, Math.floor(limit) || WORLD_EVENTS_DEFAULT_LIMIT));
  const cycle = worldCycleAt(now).cycle;
  // One pass over each shard's exits (not one per exit type): docs/DB_REVIEW.md.
  const r = await db.execute<EventRow>(sql`
    select r.match_id, r.cycle_id, r.status, r.map_id, r.ends_at, r.boss_kind, r.boss_zone, r.boss_killed_by, r.boss_killed_at,
      e.entries, x.extracted, x.died, x.mia
    from raids r
    cross join lateral (select count(*)::int as entries from raid_entries e where e.match_id = r.match_id) e
    cross join lateral (
      select count(*) filter (where x.exit = 'extract')::int as extracted,
             count(*) filter (where x.exit = 'dead')::int as died,
             count(*) filter (where x.exit = 'mia')::int as mia
      from raid_exits x where x.match_id = r.match_id) x
    where r.kind = 'world' and r.cycle_id > ${cycle - WORLD_EVENTS_CYCLES} and r.cycle_id <= ${cycle}
    order by r.started_at desc`);

  const byId = new Map<string, WorldEventDto>();
  const put = (e: WorldEventDto) => {
    if (e.at <= now && !byId.has(e.id)) byId.set(e.id, e);
  };
  // Several shards per cycle (WORLD.MAX_SHARDS): one `wiped` per cycle summing its settled shards,
  // and the cycle's first boss kill (each shard runs its own instance of the cycle's boss).
  const settled = new Map<number, { at: number; entries: number; extracted: number; died: number; mia: number }>();
  for (const row of r.rows) {
    if (row.status !== "settled") continue;
    const c = Number(row.cycle_id);
    const s = settled.get(c) ?? { at: 0, entries: 0, extracted: 0, died: 0, mia: 0 };
    s.at = Math.max(s.at, new Date(row.ends_at).getTime());
    s.entries += Number(row.entries);
    s.extracted += Number(row.extracted);
    s.died += Number(row.died);
    s.mia += Number(row.mia);
    settled.set(c, s);
  }
  const rows = [...r.rows].sort((a, b) => {
    const ka = a.boss_killed_at ? new Date(a.boss_killed_at).getTime() : Infinity;
    const kb = b.boss_killed_at ? new Date(b.boss_killed_at).getTime() : Infinity;
    return ka - kb;
  });
  for (const row of rows) {
    const c = Number(row.cycle_id);
    const base = { cycle: c, mapNumber: mapNumber(c) };
    const info = bossInfo(row.boss_kind, row.boss_zone, row.map_id);
    const boss = info ? { kind: info.kind, name: info.name, zoneName: info.zoneName } : undefined;
    if (boss) {
      put({ id: `${c}:boss_spawned`, at: worldCycleOf(c).startAt, kind: "boss_spawned", boss, ...base });
    }
    if (boss && row.boss_killed_at) {
      put({
        id: `${c}:boss_killed`,
        at: new Date(row.boss_killed_at).getTime(),
        kind: "boss_killed",
        boss,
        by: row.boss_killed_by ?? "",
        ...base,
      });
    }
    const s = settled.get(c);
    if (s) put({ id: `${c}:wiped`, at: s.at, kind: "wiped", stats: { entries: s.entries, extracted: s.extracted, died: s.died, mia: s.mia }, ...base });
  }
  const events = [...byId.values()]
    .sort((a, b) => b.at - a.at || b.cycle - a.cycle || KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    .slice(0, n);
  return { events };
}
