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
import { prizeHolders, scoreHolders, tenureMs, type MemberEnd, type MembershipSpan } from "@extract/shared";
import { seasonLocks } from "../integrity/season-clock";
import { currentSeason, type SeasonInfo } from "../season/config";
import type { Q } from "../social/common";

const ms = (d: Date | string | null): number | null => (d === null ? null : new Date(d).getTime());

/**
 * The live season board counts a guild's score over its score holders (M-8). false while the board still
 * sums the guild's season rows by guild id (the v0 board, lib/season/points.ts: a voluntary leaver's points
 * stay in the old guild's score). The M-4 leave confirmation reads it, so it never promises what the board
 * does not do. WP-11 sets it to true in the commit that moves the board to scoreHoldersByGuild.
 */
export const BOARD_COUNTS_HOLDERS = false;
const uuidList = (ids: readonly string[]) => `{${ids.join(",")}}`;

/** The season's roster lock (T−21) in wall ms; never in the preseason or without an end date. */
export function rosterLockAt(season: Pick<SeasonInfo, "id" | "endsAt" | "preseason"> = currentSeason()): number {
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
export async function scoreHoldersOf(q: Q, guildId: string, at: number, lockAt: number = rosterLockAt()): Promise<string[]> {
  const g = guildId.toLowerCase();
  return scoreHolders(await guildSpans(q, [g]), g, at, lockAt);
}

/** M-8 prize holders of `guildId` at `at` (sorted user ids): score holders who did not leave of their own will. */
export async function prizeHoldersOf(q: Q, guildId: string, at: number, lockAt: number = rosterLockAt()): Promise<string[]> {
  const g = guildId.toLowerCase();
  return prizeHolders(await guildSpans(q, [g]), g, at, lockAt);
}

/** Score holders of many guilds at once (the board): guild id → sorted user ids (guilds without holders absent). */
export async function scoreHoldersByGuild(q: Q, guildIds: readonly string[], at: number, lockAt: number = rosterLockAt()): Promise<Map<string, string[]>> {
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
