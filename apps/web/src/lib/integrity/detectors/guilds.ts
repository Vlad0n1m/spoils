import { sql } from "drizzle-orm";
import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import { weekKey, seasonKey, type FlagDraft } from "../flags";
import { historyNote, historyState, membershipSpans } from "../membership";
import { DAY_MS, type Detector, type DetectorContext, type DetectorResult } from "./types";

/**
 * A-7 roster_churn (GS §8.3): a guild that takes in ≥ A7.JOINS members within A7.WINDOW_DAYS (joins in
 * its first A7.NEW_GUILD_DAYS do not count — a new guild fills up); a player in ≥ A7.GUILDS_PER_SEASON
 * guilds in a season; a guild that kicked contributors within A7.KICK_DAYS. Memberships come through
 * lib/integrity/membership.ts: WP-12's guild_member_history (members who already left, kicks, earlier
 * guilds) plus the current guild_members. Without the history only current members are seen (`partial`);
 * a history table that does not match the MembershipSpan contract is an alert (`schema_mismatch`).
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
  // The kicked contributors are the evidence, not the flag's accounts: they did nothing (M-5), and an open
  // flag naming them would refuse their merges (open_flags).
  for (const [g, users] of kicks) {
    out.push({ detector: "roster_churn", subjectKind: "guild", subjectId: `${g}#kicks`, side: "self", windowKey: weekKey(i.now), userIds: [], guildId: g, seasonId, evidence: { kind: "kicks", kicked: users.length, users: [...users].sort() } });
  }
  return out;
}

export const rosterChurnDetector: Detector = {
  name: "roster_churn",
  async run(ctx): Promise<DetectorResult> {
    const now = ctx.now.getTime();
    const seasonFrom = new Date(now - SEASON_RULES.LENGTH_DAYS * DAY_MS);
    const history = await historyState(ctx.db);
    // Every membership of the season (members who already left included, once WP-12's history is there).
    const spans = await membershipSpans(ctx.db, seasonFrom, history);
    const guilds = await ctx.db.execute<{ id: string; created_at: Date }>(sql`select id::text as id, created_at from guilds`);
    const created = new Map(guilds.rows.map((g) => [g.id, new Date(g.created_at).getTime()] as const));
    const joins: JoinRow[] = spans.map((s) => ({ guildId: s.guildId, userId: s.userId, at: s.joinedAt, guildCreatedAt: created.get(s.guildId) ?? 0 }));
    const memberships: MembershipRow[] = spans.map((s) => ({ userId: s.userId, guildId: s.guildId }));
    const kickFrom = now - INTEGRITY.A7.KICK_DAYS * DAY_MS;
    const kicked = spans.filter((s) => s.end === "kicked" && s.endedAt !== null && s.endedAt >= kickFrom);
    const contributors = kicked.length ? await contributorsOf(ctx, kicked) : new Set<string>();
    const kicks: KickRow[] = kicked.map((s) => ({ guildId: s.guildId, userId: s.userId, at: s.endedAt!, contributor: contributors.has(`${s.userId}|${s.guildId}`) }));
    const drafts = rosterChurnDrafts({ joins, memberships, kicks, now }, ctx.seasonId);
    const note = historyNote(history);
    if (!note) return { drafts };
    return { drafts, status: history.state === "mismatch" ? "schema_mismatch" : "partial", note };
  },
};

/** Kicked members who had counted points in that guild (contributors), as `user|guild`. */
async function contributorsOf(ctx: DetectorContext, kicked: ReadonlyArray<{ userId: string; guildId: string }>): Promise<Set<string>> {
  const users = `{${[...new Set(kicked.map((k) => k.userId))].join(",")}}`;
  const r = await ctx.db.execute<{ user_id: string; guild_id: string }>(sql`
    select distinct user_id::text as user_id, guild_id::text as guild_id from season_points
    where user_id = any(${users}::uuid[]) and points > 0`);
  return new Set(r.rows.map((x) => `${x.user_id}|${x.guild_id}`));
}
