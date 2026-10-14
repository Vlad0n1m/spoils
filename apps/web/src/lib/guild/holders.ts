/**
 * Score and prize holders of a guild (docs/GUILD_SEASON_RULES.md §5.5, M-8) — the web side of the rules
 * book's scoreHolders / prizeHolders (season-rules.ts) over guild_member_history (WP-12). The contract for
 * WP-11 (the board counts the rows of score holders: `S(g, w)`), WP-16 (prizes go to prize holders) and
 * the integrity rules:
 * - before the roster lock (T−21): current members and members kicked from g who have not joined
 *   another guild; a voluntary leaver's points leave the score (M-4);
 * - from the lock on: the roster at the lock in full (later leavers and kicked members in, later joiners
 *   out); prize holders are the score holders minus those who left of their own will.
 * Open spans are stored (migration 038); current guild_members rows without one (none after the backfill)
 * are added as open spans, so a missed write never drops a member.
 */
import { sql } from "drizzle-orm";
import { isScoreHolder, prizeHolders, scoreHolders, tenureMs, type MemberEnd, type MembershipSpan } from "@extract/shared";
import { seasonLocks } from "../integrity/season-clock";
import { seasonNow, type SeasonInfo } from "../season/config";
import type { Db, Tx } from "../inventory/db";

/** Any reader (a pool, a transaction, the board's narrowed one). */
type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const ms = (d: Date | string | null): number | null => (d === null ? null : new Date(d).getTime());

const uuidList = (ids: readonly string[]) => `{${ids.join(",")}}`;

/** The season's roster lock (T−21) in wall ms; never in the preseason or without an end date. */
export function rosterLockAt(season: Pick<SeasonInfo, "id" | "endsAt" | "preseason">): number {
  return seasonLocks(season)?.rosterLockAt ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Every span (any guild) of the users who were ever in one of `guildIds` (all users when null), plus
 * current members without a stored open span. Ordered by user and join time.
 */
export async function guildSpans(q: Q, guildIds: readonly string[] | null, userIds: readonly string[] | null = null): Promise<MembershipSpan[]> {
  const who = guildIds
    ? sql`user_id in (select user_id from guild_member_history where guild_id = any(${uuidList(guildIds)}::uuid[])
        union select user_id from guild_members where guild_id = any(${uuidList(guildIds)}::uuid[]))`
    : sql`true`;
  const users = userIds ? sql`and user_id = any(${uuidList(userIds)}::uuid[])` : sql``;
  const h = await q.execute<{ user_id: string; guild_id: string; joined_at: Date; ended_at: Date | null; end: MemberEnd | null }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id, joined_at, ended_at, "end" from guild_member_history
    where ${who} ${users} order by user_id, joined_at, id`);
  const out: MembershipSpan[] = h.rows.map((x) => ({
    userId: x.user_id.toLowerCase(),
    guildId: x.guild_id.toLowerCase(),
    joinedAt: ms(x.joined_at)!,
    endedAt: ms(x.ended_at),
    end: x.end,
  }));
  const open = new Set(out.filter((s) => s.endedAt === null).map((s) => `${s.userId}|${s.guildId}`));
  const m = await q.execute<{ user_id: string; guild_id: string; joined_at: Date }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id, joined_at from guild_members
    where ${guildIds ? sql`guild_id = any(${uuidList(guildIds)}::uuid[])` : sql`true`} ${users}`);
  for (const x of m.rows) {
    const s = { userId: x.user_id.toLowerCase(), guildId: x.guild_id.toLowerCase(), joinedAt: ms(x.joined_at)!, endedAt: null, end: null };
    if (!open.has(`${s.userId}|${s.guildId}`)) out.push(s);
  }
  return out;
}

/** M-8 score holders of `guildId` at `at` (sorted user ids). */
export async function scoreHoldersOf(q: Q, guildId: string, at: number, lockAt?: number): Promise<string[]> {
  const g = guildId.toLowerCase();
  return scoreHolders(await guildSpans(q, [g]), g, at, lockAt ?? rosterLockAt(await seasonNow(q, at)));
}

/** M-8 prize holders of `guildId` at `at` (sorted user ids): score holders who did not leave of their own will. */
export async function prizeHoldersOf(q: Q, guildId: string, at: number, lockAt?: number): Promise<string[]> {
  const g = guildId.toLowerCase();
  return prizeHolders(await guildSpans(q, [g]), g, at, lockAt ?? rosterLockAt(await seasonNow(q, at)));
}

/** Score holders of many guilds at once (the board): guild id → sorted user ids (guilds without holders absent). */
export async function scoreHoldersByGuild(q: Q, guildIds: readonly string[], at: number, lockAtIn?: number): Promise<Map<string, string[]>> {
  const lockAt = lockAtIn ?? rosterLockAt(await seasonNow(q, at));
  const gs = guildIds.map((g) => g.toLowerCase());
  const out = new Map<string, string[]>();
  if (gs.length === 0) return out;
  const spans = await guildSpans(q, gs);
  for (const g of gs) {
    const h = scoreHolders(spans, g, at, lockAt);
    if (h.length > 0) out.set(g, h);
  }
  return out;
}

/** §5.5 tenure of `userId` in `guildId` over [from, to] (the sum of spans; a kick and a return do not reset it). */
export async function tenureOf(q: Q, userId: string, guildId: string, from: number, to: number): Promise<number> {
  const u = userId.toLowerCase();
  return tenureMs(await guildSpans(q, null, [u]), guildId.toLowerCase(), from, to);
}

/** (guild, user) pairs as two parallel arrays (lower-case ids), the shape the board's SQL unnests. */
export interface ScorePairs {
  guilds: string[];
  users: string[];
}

/**
 * The (guild, user) pairs whose season rows a guild's score does not count at `at` (M-4, M-8): the user is not
 * a score holder of that guild — before the roster lock a voluntary leaver, or a kicked member who joined
 * another guild since; from the lock on anyone outside the roster at the lock (a later joiner). Candidates
 * come from the history — closed spans (left, kicked) of users who are not members of that guild now and,
 * from the lock on, members who joined after it — and the rules book decides (isScoreHolder over all of the
 * user's spans). A member who left before migration 038 has no history row: their points stay (the history
 * cannot tell a leave from a kick). `guildId` narrows it to one guild.
 * With `season.pointsId` (every board read) only pairs with season_points rows under it are candidates: a pair
 * without rows takes nothing out of the score, and the history keeps every leave of every season — without
 * the filter each board read (the public /season page, every top-10 check, the 5-minute cron) would walk all
 * of it and every leaver's spans, growing season after season.
 */
export async function nonHolderPairs(
  q: Q,
  season: Pick<SeasonInfo, "id" | "endsAt" | "preseason"> & Partial<Pick<SeasonInfo, "pointsId">>,
  at: number,
  guildId: string | null = null,
): Promise<ScorePairs> {
  const lockAt = rosterLockAt(season);
  const one = (col: string) => (guildId ? sql`and ${sql.raw(col)} = ${guildId.toLowerCase()}::uuid` : sql``);
  const scored = (alias: string) =>
    season.pointsId
      ? sql`and exists (select 1 from season_points p where p.season_id = ${season.pointsId}
          and p.user_id = ${sql.raw(alias)}.user_id and p.guild_id = ${sql.raw(alias)}.guild_id)`
      : sql``;
  const c = await q.execute<{ guild_id: string; user_id: string }>(sql`
    select distinct h.guild_id::text as guild_id, h.user_id::text as user_id from guild_member_history h
    where h.ended_at is not null and h."end" in ('left', 'kicked') ${one("h.guild_id")}
      and not exists (select 1 from guild_members m where m.user_id = h.user_id and m.guild_id = h.guild_id)
      ${scored("h")}
    ${at >= lockAt
      ? sql`union select m.guild_id::text as guild_id, m.user_id::text as user_id from guild_members m
          where m.joined_at > ${new Date(lockAt)} ${one("m.guild_id")} ${scored("m")}`
      : sql``}`);
  const out: ScorePairs = { guilds: [], users: [] };
  if (c.rows.length === 0) return out;
  const users = [...new Set(c.rows.map((x) => x.user_id.toLowerCase()))];
  const spansOf = new Map<string, MembershipSpan[]>();
  for (const s of await guildSpans(q, null, users)) {
    const l = spansOf.get(s.userId);
    if (l) l.push(s);
    else spansOf.set(s.userId, [s]);
  }
  for (const x of c.rows) {
    const u = x.user_id.toLowerCase();
    const g = x.guild_id.toLowerCase();
    if (isScoreHolder(spansOf.get(u) ?? [], g, at, lockAt)) continue;
    out.guilds.push(g);
    out.users.push(u);
  }
  return out;
}
