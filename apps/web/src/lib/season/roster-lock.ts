/**
 * The T−21 roster snapshot (GS §5.5 M-8, cron `season-roster-lock` hourly; WP-11). When a live season reaches
 * its roster_lock_at, the score holders of every guild at that moment are written to season_rosters — once:
 * a later run finds the season's rows and writes nothing — with the account's single claim (season_claims).
 * From then on the board counts a guild's rows by this roster only: later joiners bring nothing, a member who
 * leaves keeps their points in the score (and loses the prize right, M-4), a kicked one keeps both (M-5).
 * The holders at the lock come from holders.ts (WP-12's membership history when present, else the current
 * members: the cron then snapshots the roster as it stands within the hour after the lock).
 */
import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { seasonNow, type SeasonInfo } from "./config";
import { holdersAt } from "./holders";
import { writeClaims } from "./claims";

/** Advisory lock of the snapshot: two cron runs never write it twice. */
const ROSTER_LOCK_NS = 727_103;

export interface RosterLockResult {
  seasonId: string;
  /** done — written now; already — written before; not_due — before T−21 (or the preseason / no end). */
  status: "done" | "already" | "not_due";
  rows: number;
  claims: number;
}

/** Writes the season's T−21 roster once (module doc). */
export async function lockRosterIfDue(db: Db, now: Date = new Date(), seasonIn?: SeasonInfo): Promise<RosterLockResult> {
  const season = seasonIn ?? (await seasonNow(db, now.getTime()));
  const base = { seasonId: season.pointsId, rows: 0, claims: 0 };
  if (season.preseason || season.rosterLockAt === null || now.getTime() < season.rosterLockAt) return { ...base, status: "not_due" };
  const lockAt = season.rosterLockAt;
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${ROSTER_LOCK_NS}, hashtext(${season.pointsId}))`);
    const had = await tx.execute(sql`select 1 from season_rosters where season_id = ${season.pointsId} limit 1`);
    if (had.rows.length > 0) return { ...base, status: "already" as const };
    // Holders at the lock instant — the rule itself (no roster rows yet, so holders.ts evaluates it at lockAt).
    const h = await holdersAt(tx, { ...season, rosterLockAt: lockAt + 1 }, lockAt);
    const kicked = new Set<string>();
    for (const s of h.spans) if (s.end === "kicked" && s.endedAt !== null && s.endedAt <= lockAt) kicked.add(`${s.userId}|${s.guildId}`);
    const joined = new Map<string, number>();
    for (const s of h.spans) {
      if (s.endedAt === null || s.endedAt > lockAt) joined.set(`${s.userId}|${s.guildId}`, s.joinedAt);
    }
    const roster: Array<{ userId: string; guildId: string }> = [];
    let rows = 0;
    for (const [g, users] of h.score) {
      for (const u of [...users].sort()) {
        const key = `${u}|${g}`;
        const kind = joined.has(key) ? "member" : kicked.has(key) ? "kicked" : "member";
        const ins = await tx.execute(sql`
          insert into season_rosters (season_id, user_id, guild_id, kind, joined_at, locked_at)
          values (${season.pointsId}, ${u}::uuid, ${g}::uuid, ${kind}, ${joined.has(key) ? new Date(joined.get(key)!) : null}, ${now})
          on conflict do nothing returning user_id`);
        rows += ins.rows.length;
        // A member who left before 038 (holders.ts ghosts) keeps the score but has no prize right: no claim.
        if (!h.ghosts.has(key)) roster.push({ userId: u, guildId: g });
      }
    }
    // Every score holder at the lock is a prize holder then (a voluntary leaver is no holder at all), except the
    // members who left before 038 (no membership on record).
    const claims = await writeClaims(tx, season.pointsId, roster, now);
    return { ...base, status: "done" as const, rows, claims };
  });
}
