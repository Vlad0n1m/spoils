import { sql } from "drizzle-orm";
import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import { weekKey, seasonKey, type FlagDraft } from "../flags";
import { DAY_MS, tableExists, type Detector } from "./types";

/**
 * A-7 roster_churn (GS §8.3): a guild that takes in ≥ A7.JOINS members within A7.WINDOW_DAYS (joins in
 * its first A7.NEW_GUILD_DAYS do not count — a new guild fills up); a player in ≥ A7.GUILDS_PER_SEASON
 * guilds in a season; a guild that kicked contributors within A7.KICK_DAYS. Joins of current members come
 * from guild_members; leaves, kicks and earlier guilds need WP-12's membership history
 * (guild_member_history), read once that table exists.
 */

export interface JoinRow {
  guildId: string;
  userId: string;
  at: number;
  guildCreatedAt: number;
}

export interface MembershipRow {
  userId: string;
  guildId: string;
}

export interface KickRow {
  guildId: string;
  userId: string;
  at: number;
  /** The kicked member had counted points in the guild (a contributor). */
  contributor: boolean;
}

/** roster_churn drafts (pure). */
export function rosterChurnDrafts(
  i: { joins: readonly JoinRow[]; memberships: readonly MembershipRow[]; kicks: readonly KickRow[]; now: number },
  seasonId: string,
): FlagDraft[] {
  const a = INTEGRITY.A7;
  const out: FlagDraft[] = [];
  const from = i.now - a.WINDOW_DAYS * DAY_MS;
  const joins = new Map<string, string[]>();
  for (const j of i.joins) {
    if (j.at < from || j.at > i.now || j.at < j.guildCreatedAt + a.NEW_GUILD_DAYS * DAY_MS) continue;
    const l = joins.get(j.guildId);
    if (l) l.push(j.userId);
    else joins.set(j.guildId, [j.userId]);
  }
  for (const [g, users] of joins) {
    if (users.length < a.JOINS) continue;
    out.push({ detector: "roster_churn", subjectKind: "guild", subjectId: g, side: "self", windowKey: weekKey(i.now), userIds: [], guildId: g, seasonId, evidence: { kind: "joins", joins: users.length } });
  }
  const guildsOf = new Map<string, Set<string>>();
  for (const m of i.memberships) {
    let s = guildsOf.get(m.userId);
    if (!s) guildsOf.set(m.userId, (s = new Set()));
    s.add(m.guildId);
  }
  for (const [u, gs] of guildsOf) {
    if (gs.size < a.GUILDS_PER_SEASON) continue;
    out.push({ detector: "roster_churn", subjectKind: "user", subjectId: u, side: "self", windowKey: seasonKey(seasonId), userIds: [u], seasonId, evidence: { kind: "guilds", guilds: [...gs].sort() } });
  }
  const kickFrom = i.now - a.KICK_DAYS * DAY_MS;
  const kicks = new Map<string, string[]>();
  for (const k of i.kicks) {
    if (!k.contributor || k.at < kickFrom || k.at > i.now) continue;
    const l = kicks.get(k.guildId);
    if (l) l.push(k.userId);
    else kicks.set(k.guildId, [k.userId]);
  }
  for (const [g, users] of kicks) {
    out.push({ detector: "roster_churn", subjectKind: "guild", subjectId: `${g}#kicks`, side: "self", windowKey: weekKey(i.now), userIds: users, guildId: g, seasonId, evidence: { kind: "kicks", kicked: users.length } });
  }
  return out;
}

export const rosterChurnDetector: Detector = {
  name: "roster_churn",
  async run(ctx) {
    const now = ctx.now.getTime();
    const since = new Date(now - INTEGRITY.A7.WINDOW_DAYS * DAY_MS);
    const j = await ctx.db.execute<{ guild_id: string; user_id: string; at: Date; created_at: Date }>(sql`
      select m.guild_id::text as guild_id, m.user_id::text as user_id, m.joined_at as at, g.created_at
      from guild_members m join guilds g on g.id = m.guild_id where m.joined_at >= ${since}`);
    const joins = j.rows.map((x) => ({ guildId: x.guild_id, userId: x.user_id, at: new Date(x.at).getTime(), guildCreatedAt: new Date(x.created_at).getTime() }));
    // WP-12's membership history: leaves and kicks of the season (read only once it exists).
    const history = (await tableExists(ctx.db, "guild_member_history")) ? await readHistory(ctx, now) : { memberships: [], kicks: [] };
    return rosterChurnDrafts({ joins, ...history, now }, ctx.seasonId);
  },
};

/** guild_member_history (WP-12): user_id, guild_id, joined_at, left_at, end ('left' | 'kicked' | 'disbanded'). */
async function readHistory(ctx: Parameters<Detector["run"]>[0], now: number): Promise<{ memberships: MembershipRow[]; kicks: KickRow[] }> {
  try {
    const m = await ctx.db.execute<{ user_id: string; guild_id: string }>(sql`
      select distinct user_id::text as user_id, guild_id::text as guild_id from guild_member_history
      where coalesce(left_at, now()) >= ${new Date(now - SEASON_RULES.LENGTH_DAYS * DAY_MS)}`);
    const k = await ctx.db.execute<{ user_id: string; guild_id: string; at: Date; contributor: boolean }>(sql`
      select h.user_id::text as user_id, h.guild_id::text as guild_id, h.left_at as at,
        exists (select 1 from season_points p where p.user_id = h.user_id and p.guild_id = h.guild_id and p.points > 0) as contributor
      from guild_member_history h where h."end" = 'kicked' and h.left_at >= ${new Date(now - INTEGRITY.A7.KICK_DAYS * DAY_MS)}`);
    return {
      memberships: m.rows.map((x) => ({ userId: x.user_id, guildId: x.guild_id })),
      kicks: k.rows.map((x) => ({ guildId: x.guild_id, userId: x.user_id, at: new Date(x.at).getTime(), contributor: x.contributor === true })),
    };
  } catch (e) {
    // The history table of WP-12 may differ from this reading of its plan: no history rather than no run.
    console.warn("[integrity] roster_churn: guild_member_history unreadable", e instanceof Error ? e.message : e);
    return { memberships: [], kicks: [] };
  }
}
