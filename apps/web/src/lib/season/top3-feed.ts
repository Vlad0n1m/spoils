/**
 * The world feed's `season_top3` line (HW §11.1: `[XYZ] moved to #2 in Season 1`, also in Global; WP-11 is its
 * producer, plan WP-14). Not a radar (HW §11.1: no live positions in the feed): it is written once a day from the
 * board's daily snapshot (season_board_daily, cron season-week-close) — a guild that stands in a prize place
 * (1…PRIZE.POOL_BPS.length) and stood lower, or not at all, in the season's previous snapshot. Nothing in the
 * preseason (no prizes) and nothing for a disbanded guild.
 *
 * The line goes through WP-14's `postFeed` (lib/world/events.ts: template, channels, limits). Until WP-14 is merged
 * the default poster is `postFeedStub` (writes nothing); the merge swaps the default for `postFeed` — one line, the
 * post's shape is WP-14's FeedPost already. The server is the default world (env SPOILS_WORLD_ID, `eu1` — WP-14's
 * chatWorld) until the guild's home server is known (WP-12 / WP-7 `homeServer`).
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES, feedText } from "@extract/shared";
import type { Db } from "../inventory/db";
import type { SeasonInfo } from "./config";

const DAY_MS = 86_400_000;

/** One `season_top3` feed post, in the shape of WP-14's FeedPost (lib/world/events.ts). */
export interface SeasonTop3Post {
  kind: "season_top3";
  world: string;
  fields: { place: number; season: string };
  guildId: string;
  tag: string;
}

/** WP-14's postFeed signature (the result is not read). */
export type FeedPoster = (db: Db, post: SeasonTop3Post, now: number) => Promise<unknown>;

/** Until WP-14's postFeed is merged: no feed exists, nothing is written (the cron's answer lists the moves). */
export const postFeedStub: FeedPoster = async () => ({ channels: [], outcome: {}, published: 0 });

/** The server of the line until the guild's home server is known: WP-14's chatWorld (env SPOILS_WORLD_ID, `eu1`). */
export function feedWorld(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const w = env.SPOILS_WORLD_ID?.trim().toLowerCase();
  return w && /^[a-z0-9-]{1,16}$/.test(w) ? w : "eu1";
}

export interface Top3Move {
  guildId: string;
  tag: string;
  place: number;
  /** The place in the previous snapshot, null when the guild was not on it. */
  from: number | null;
}

/** Guilds now in a prize place that stood lower (or nowhere) before, best place first (pure). */
export function top3Moves(
  prev: ReadonlyMap<string, number>,
  now: ReadonlyArray<{ guildId: string; tag: string; pos: number }>,
  places: number = SEASON_RULES.PRIZE.POOL_BPS.length,
): Top3Move[] {
  return now
    .filter((g) => g.pos <= places)
    .map((g) => ({ guildId: g.guildId, tag: g.tag, place: g.pos, from: prev.get(g.guildId) ?? null }))
    .filter((m) => m.from === null || m.from > m.place)
    .sort((a, b) => a.place - b.place);
}

/** The season as the feed names it: the name before its subtitle ("Season 1 — Founders" → "Season 1", HW §11.1). */
export function feedSeasonName(name: string): string {
  return name.split(" — ")[0]!.trim() || name;
}

/** The feed text of a move (the feed template, CHAT.FEED.season_top3). */
export function top3Text(m: Pick<Top3Move, "tag" | "place">, seasonName: string): string {
  return feedText("season_top3", { tag: `[${m.tag}]`, place: m.place, season: seasonName });
}

/**
 * Posts the day's moves into the prize places (module doc): today's snapshot against the season's latest earlier
 * one. Call it once a day, after snapshotBoardDaily wrote the day (the cron does it only when the snapshot is new).
 */
export async function postSeasonTop3(
  db: Db,
  season: SeasonInfo,
  now: Date = new Date(),
  opts: { post?: FeedPoster; world?: string } = {},
): Promise<Top3Move[]> {
  if (season.preseason) return [];
  const day = new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS).toISOString().slice(0, 10);
  const places = SEASON_RULES.PRIZE.POOL_BPS.length;
  const today = await db.execute<{ guild_id: string; tag: string; pos: number }>(sql`
    select d.guild_id::text as guild_id, g.tag, d.pos from season_board_daily d join guilds g on g.id = d.guild_id
    where d.season_id = ${season.pointsId} and d.day = ${day}::date and d.pos <= ${places} and g.disbanded_at is null
    order by d.pos`);
  if (today.rows.length === 0) return [];
  const before = await db.execute<{ guild_id: string; pos: number }>(sql`
    select guild_id::text as guild_id, pos from season_board_daily
    where season_id = ${season.pointsId} and day = (
      select max(day) from season_board_daily where season_id = ${season.pointsId} and day < ${day}::date)`);
  const prev = new Map(before.rows.map((x) => [x.guild_id.toLowerCase(), Number(x.pos)] as const));
  const moves = top3Moves(prev, today.rows.map((x) => ({ guildId: x.guild_id.toLowerCase(), tag: x.tag, pos: Number(x.pos) })), places);
  const post = opts.post ?? postFeedStub;
  const world = opts.world ?? feedWorld();
  for (const m of moves) {
    await post(db, { kind: "season_top3", world, fields: { place: m.place, season: feedSeasonName(season.name) }, guildId: m.guildId, tag: m.tag }, now.getTime());
  }
  return moves;
}
