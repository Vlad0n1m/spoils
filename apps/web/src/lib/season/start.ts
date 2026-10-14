/**
 * Starting a season (GS §1, WP-11): the hex world launch day writes the Season 1 row — the points reset (the
 * board reads the new season from its starts_at on; the preseason `s0` stays in the journal). A season's dates
 * move only after a changelog line (season_rules_changelog), so this writes, in one transaction:
 *   1. a changelog line and ends_at = the new start for every open-ended earlier season (the preseason);
 *   2. a changelog line `season_start` and the season row: ends_at = starts_at + LENGTH_DAYS, roster_lock_at =
 *      T − ROSTER_LOCK_DAYS (seasonSchedule), rules_version = SEASON_RULES_V, rules_sha256 = the running code's
 *      rules hash when `freeze` (Rules v1.0 frozen), else null.
 * Idempotent: an existing row of that id is left as it is (`exists`). CLI: apps/web/scripts/season-start.ts.
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES_V, seasonSchedule } from "@extract/shared";
import type { Db } from "../inventory/db";
import { resetSeasonCache } from "./config";
import { codeRulesSha256 } from "./views";

export interface SeasonStart {
  id: string;
  name: string;
  /** 00:00 UTC of the launch day (wall ms). */
  startsAt: number;
  /** Write the running code's rules hash (Rules v1.0 frozen). */
  freeze?: boolean;
  reason?: string;
}

export type SeasonStartResult = { status: "started" | "exists"; endsAt: number; rosterLockAt: number; closed: string[] };

export async function startSeason(db: Db, s: SeasonStart, now: Date = new Date()): Promise<SeasonStartResult> {
  if (!/^[a-z0-9_-]{1,16}$/i.test(s.id)) throw new Error("season id: 1–16 letters, digits, _ or -");
  if (s.startsAt % 86_400_000 !== 0) throw new Error("a season starts at 00:00 UTC");
  const sched = seasonSchedule(s.startsAt);
  const out = await db.transaction(async (tx) => {
    const had = await tx.execute(sql`select 1 from seasons where id = ${s.id}`);
    if (had.rows.length > 0) return { status: "exists" as const, endsAt: sched.endsAt, rosterLockAt: sched.rosterLockAt, closed: [] };
    const open = await tx.execute<{ id: string }>(sql`
      select id from seasons where ends_at is null and starts_at < ${new Date(s.startsAt)} order by starts_at for update`);
    const closed: string[] = [];
    for (const o of open.rows) {
      await tx.execute(sql`
        insert into season_rules_changelog (season_id, version, param, old_value, new_value, reason, at)
        values (${o.id}, ${SEASON_RULES_V}, 'ends_at', 'null'::jsonb, ${JSON.stringify(new Date(s.startsAt).toISOString())}::jsonb,
          ${`${s.id} starts: ${o.id} ends`}, ${now})`);
      await tx.execute(sql`update seasons set ends_at = ${new Date(s.startsAt)} where id = ${o.id}`);
      closed.push(o.id);
    }
    const sha = s.freeze ? codeRulesSha256() : null;
    await tx.execute(sql`
      insert into season_rules_changelog (season_id, version, effective_week, param, old_value, new_value, reason, at)
      values (${s.id}, ${SEASON_RULES_V}, 1, 'season_start', null,
        ${JSON.stringify({ startsAt: new Date(s.startsAt).toISOString(), endsAt: new Date(sched.endsAt).toISOString(), rulesSha256: sha })}::jsonb,
        ${(s.reason ?? `${s.name} starts`).slice(0, 500)}, ${now})`);
    await tx.execute(sql`
      insert into seasons (id, name, starts_at, ends_at, rules_version, rules_sha256, roster_lock_at, status)
      values (${s.id}, ${s.name.slice(0, 60)}, ${new Date(s.startsAt)}, ${new Date(sched.endsAt)}, ${SEASON_RULES_V}, ${sha},
        ${new Date(sched.rosterLockAt)}, 'live')`);
    return { status: "started" as const, endsAt: sched.endsAt, rosterLockAt: sched.rosterLockAt, closed };
  });
  resetSeasonCache();
  return out;
}
