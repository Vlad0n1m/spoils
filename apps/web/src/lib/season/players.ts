/**
 * The players' season board (GS §6.2, WP-15): Leaderboards · Season — each player's counted season points (the sum of
 * their journal rows in the season: compensations included, rows under review — the last mark `hold` — left out),
 * filter `All` / `My guild` (the caller's guild's current members). Staff (§5.8: an admin, an analytics-excluded
 * account or one directly linked to them) and guests are never on it; a guest sees `Register to get ranked`.
 * Ties share a rank (1, 2, 2, 4); among them the one whose last row that moved the value is older is listed first.
 *
 * Every open Leaderboards panel polls it, so the ranked list is memoized per season (and guild) for
 * SEASON_RULES.BOARD.API_MEMO_MS per process, like the guild board (views.ts); the caller's own place is read from
 * that list. Points pay nothing here: this is the personal mirror of the guild board, never a prize. A player's guild
 * tag wears the guild's colour and frame (B-7): one guildLooks read for the listed rows, memoized with the list.
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
import type { Db } from "../inventory/db";
import { isStaff } from "./award";
import { seasonNow, type SeasonInfo } from "./config";
import { tagLooks } from "./views";
import type { BoardLookDto, PlayersSeasonDto } from "./types";

export type PlayersScope = "all" | "guild";

interface Ranked {
  rank: number;
  uid: string;
  nickname: string;
  level: number;
  value: number;
  tag: string | null;
  guildId: string | null;
}

interface Listed {
  list: Ranked[];
  /** The listed rows' guilds' tag looks (B-7). */
  looks: Map<string, BoardLookDto>;
}

const memo = new Map<string, { at: number; v: Promise<Listed> }>();
/** A memo larger than this drops its expired entries on the next write. */
const MEMO_SWEEP = 256;

/** Drop the memo (tests). */
export function resetPlayersMemo(): void {
  memo.clear();
}

/** Staff of GS §5.8 as a CTE named `staff` (admins, analytics_exclude and the accounts directly linked to them). */
const STAFF_CTE = sql`staff0 as (select id from users where role = 'admin' union select actor_id from analytics_exclude),
  staff as (
    select id from staff0
    union select l.user_hi from account_links l where l.linked and l.user_lo in (select id from staff0)
    union select l.user_lo from account_links l where l.linked and l.user_hi in (select id from staff0)
  )`;

/** The whole ranked list of a season (guild — only that guild's current members). */
async function rankedPlayers(db: Db, season: Pick<SeasonInfo, "pointsId">, guildId: string | null): Promise<Ranked[]> {
  const members = guildId ? sql`and p.user_id in (select user_id from guild_members where guild_id = ${guildId}::uuid)` : sql``;
  const r = await db.execute<{ rank: number; uid: string; nickname: string; level: number; value: number; tag: string | null; guild_id: string | null }>(sql`
    with ${STAFF_CTE},
    held as (select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc),
    t as (
      select p.user_id as uid, sum(p.points)::bigint as value, max(p.at) filter (where p.points <> 0) as last
      from season_points p left join held h on h.point_id = coalesce(p.voids_id, p.id)
      where p.season_id = ${season.pointsId} and h.kind is distinct from 'hold' ${members}
      group by p.user_id
    )
    select rank() over (order by t.value desc)::int as rank, u.id::text as uid, u.nickname, u.level, t.value::bigint as value,
      mg.tag, mg.id::text as guild_id
    from t join users u on u.id = t.uid
    left join lateral (
      select g.id, g.tag from guild_members gm join guilds g on g.id = gm.guild_id where gm.user_id = u.id and g.disbanded_at is null limit 1
    ) mg on true
    where t.value > 0 and t.uid not in (select id from staff)
    order by t.value desc, t.last asc, u.nickname asc`);
  return r.rows.map((x) => ({
    rank: Number(x.rank),
    uid: x.uid.toLowerCase(),
    nickname: x.nickname,
    level: Number(x.level),
    value: Number(x.value),
    tag: x.tag,
    guildId: x.guild_id?.toLowerCase() ?? null,
  }));
}

/** The ranked list and the looks of its listed rows' guilds (one guildLooks read). */
async function listed(db: Db, season: Pick<SeasonInfo, "pointsId">, guildId: string | null): Promise<Listed> {
  const list = await rankedPlayers(db, season, guildId);
  const ids = [...new Set(list.slice(0, SEASON_RULES.BOARD.TOP).flatMap((r) => (r.guildId ? [r.guildId] : [])))];
  return { list, looks: ids.length > 0 ? await tagLooks(db, ids) : new Map() };
}

function remembered(db: Db, season: Pick<SeasonInfo, "pointsId">, guildId: string | null, now: number): Promise<Listed> {
  const key = `${season.pointsId}:${guildId ?? "*"}`;
  const fresh = (at: number) => now - at >= 0 && now - at < SEASON_RULES.BOARD.API_MEMO_MS;
  const hit = memo.get(key);
  if (hit && fresh(hit.at)) return hit.v;
  if (memo.size > MEMO_SWEEP) for (const [k, e] of memo) if (!fresh(e.at)) memo.delete(k);
  const v = listed(db, season, guildId);
  const entry = { at: now, v };
  memo.set(key, entry);
  v.catch(() => {
    if (memo.get(key) === entry) memo.delete(key);
  });
  return v;
}

/**
 * GET /api/season/players (module doc). `me` — the caller's user id (null: anon or guest); `scope: "guild"` without
 * a guild answers an empty board.
 */
export async function playersSeasonBoard(
  db: Db,
  opts: { me: string | null; guest?: boolean; scope: PlayersScope; now: number; season?: SeasonInfo },
): Promise<PlayersSeasonDto> {
  const season = opts.season ?? (await seasonNow(db, opts.now));
  const me = opts.me?.toLowerCase() ?? null;
  let guildId: string | null = null;
  let guildTag: string | null = null;
  if (me) {
    const g = await db.execute<{ guild_id: string; tag: string }>(sql`
      select g.id::text as guild_id, g.tag from guild_members gm join guilds g on g.id = gm.guild_id and g.disbanded_at is null
      where gm.user_id = ${me}::uuid`);
    guildId = g.rows[0]?.guild_id.toLowerCase() ?? null;
    guildTag = g.rows[0]?.tag ?? null;
  }
  const scope: PlayersScope = opts.scope === "guild" ? "guild" : "all";
  const { list, looks } = scope === "guild" && !guildId ? { list: [], looks: new Map<string, BoardLookDto>() } : await remembered(db, season, scope === "guild" ? guildId : null, opts.now);
  const staff = me ? await isStaff(db, me) : false;
  const mine = me ? (list.find((r) => r.uid === me) ?? null) : null;
  return {
    season: { id: season.pointsId, name: season.name, preseason: season.preseason },
    scope,
    guildTag,
    updatedAt: opts.now,
    rows: list.slice(0, SEASON_RULES.BOARD.TOP).map((r) => {
      const look = r.guildId ? looks.get(r.guildId) : undefined;
      return { rank: r.rank, nickname: r.nickname, level: r.level, value: r.value, ...(r.tag ? { tag: r.tag } : {}), ...(r.tag && look ? { look } : {}) };
    }),
    me: mine ? { rank: mine.rank, value: mine.value } : null,
    ranked: me !== null && !opts.guest && !staff,
  };
}
