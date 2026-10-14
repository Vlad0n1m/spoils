import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../../inventory/db";
import { weekKey, type FlagDraft } from "../flags";
import { DAY_MS, type Detector } from "./types";

/**
 * A-2 (GS §8.3), over the ranked kills of the last A2.WINDOW_DAYS:
 *  - pvp_matrix: a guild takes more than A2.GUILD_SHARE of its kills (from A2.SHARE_MIN_KILLS kills on)
 *    from one victim guild — a feeding farm; or two guilds kill each other ≥ A2.MUTUAL_KILLS times with
 *    a ratio within A2.RATIO_MIN…A2.RATIO_MAX — a kill trade. Killer side.
 *  - passive_victim: a victim died to one guild without a shot and without damage at least
 *    A5.PER_PAIR_WEEK times in the window. Victim side: a signal, never a failure on its own; when
 *    confirmed only the killer's rows from these victims are voided (A-2), never the place. The flag
 *    names the victim only (GS §8.1 «флаги висят на стороне жертвы»): the killers are evidence, so feeding
 *    a rival neither blocks the rival's merges (open_flags) nor counts its members as confirmed (A-14).
 * Guilds are the raid sessions' guilds (raid_entries.guild_id, GS P-1): the killer's entry, and the
 * victim's entry in the same match.
 */

export interface KillRow {
  killerId: string;
  victimId: string;
  killerGuild: string | null;
  victimGuild: string | null;
  /** The victim's exit report of that death: shots fired and damage dealt (null = no report). */
  victimShots: number | null;
  victimDmg: number | null;
}

/** pvp_matrix drafts (pure). */
export function pvpMatrixDrafts(kills: readonly KillRow[], windowKey: string, seasonId: string): FlagDraft[] {
  const a = INTEGRITY.A2;
  const total = new Map<string, number>();
  const pair = new Map<string, number>();
  for (const k of kills) {
    if (!k.killerGuild) continue;
    total.set(k.killerGuild, (total.get(k.killerGuild) ?? 0) + 1);
    if (!k.victimGuild || k.victimGuild === k.killerGuild) continue;
    const key = `${k.killerGuild}>${k.victimGuild}`;
    pair.set(key, (pair.get(key) ?? 0) + 1);
  }
  const out: FlagDraft[] = [];
  for (const [key, n] of pair) {
    const [g, v] = key.split(">") as [string, string];
    const t = total.get(g) ?? 0;
    if (t >= a.SHARE_MIN_KILLS && n / t > a.GUILD_SHARE) {
      out.push({
        detector: "pvp_matrix",
        subjectKind: "guild",
        subjectId: key,
        side: "killer",
        windowKey,
        userIds: [],
        guildId: g,
        seasonId,
        evidence: { kind: "share", victimGuild: v, kills: n, total: t, share: Math.round((n / t) * 1000) / 1000 },
      });
    }
    if (g < v) {
      const back = pair.get(`${v}>${g}`) ?? 0;
      if (back > 0 && n + back >= a.MUTUAL_KILLS) {
        const ratio = n / back;
        if (ratio >= a.RATIO_MIN && ratio <= a.RATIO_MAX) {
          out.push({
            detector: "pvp_matrix",
            subjectKind: "guild",
            subjectId: `${g}:${v}`,
            side: "killer",
            windowKey,
            userIds: [],
            guildId: g,
            seasonId,
            evidence: { kind: "mutual", guilds: [g, v], kills: [n, back], ratio: Math.round(ratio * 1000) / 1000 },
          });
        }
      }
    }
  }
  return out;
}

/** passive_victim drafts (pure). */
export function passiveVictimDrafts(kills: readonly KillRow[], windowKey: string, seasonId: string): FlagDraft[] {
  const n = new Map<string, { victim: string; guild: string; killers: Set<string>; count: number }>();
  for (const k of kills) {
    if (!k.killerGuild || k.victimShots === null || k.victimDmg === null) continue;
    if (k.victimShots > 0 || k.victimDmg > 0) continue;
    const key = `${k.victimId}<${k.killerGuild}`;
    let e = n.get(key);
    if (!e) n.set(key, (e = { victim: k.victimId, guild: k.killerGuild, killers: new Set(), count: 0 }));
    e.count++;
    e.killers.add(k.killerId);
  }
  const out: FlagDraft[] = [];
  for (const [key, e] of n) {
    if (e.count < INTEGRITY.A5.PER_PAIR_WEEK) continue;
    out.push({
      detector: "passive_victim",
      subjectKind: "user",
      subjectId: key,
      side: "victim",
      windowKey,
      userIds: [e.victim],
      guildId: e.guild,
      seasonId,
      evidence: { killerGuild: e.guild, passiveDeaths: e.count, killers: [...e.killers].sort() },
    });
  }
  return out;
}

export async function loadKills(db: Pick<Db, "execute">, since: Date): Promise<KillRow[]> {
  const r = await db.execute<{
    killer_id: string;
    victim_id: string;
    killer_guild: string | null;
    victim_guild: string | null;
    shots: number | null;
    dmg: number | null;
  }>(sql`
    select k.killer_id::text as killer_id, k.victim_id::text as victim_id, ke.guild_id::text as killer_guild,
      ve.guild_id::text as victim_guild,
      (vx.report->'stats'->>'shotsFired')::numeric::int as shots, (vx.report->'stats'->>'dmgDealt')::numeric as dmg
    from pvp_kills k
    left join raid_entries ke on ke.entry_id = k.entry_id
    left join lateral (
      select e.entry_id, e.guild_id from raid_entries e
      where e.match_id = k.match_id and e.user_id = k.victim_id and e.created_at <= k.at
      order by e.created_at desc limit 1) ve on true
    left join raid_exits vx on vx.entry_id = ve.entry_id
    where k.ranked and k.at >= ${since}`);
  return r.rows.map((x) => ({
    killerId: x.killer_id,
    victimId: x.victim_id,
    killerGuild: x.killer_guild,
    victimGuild: x.victim_guild,
    victimShots: x.shots === null ? null : Number(x.shots),
    victimDmg: x.dmg === null ? null : Number(x.dmg),
  }));
}

const windowStart = (now: Date) => new Date(now.getTime() - INTEGRITY.A2.WINDOW_DAYS * DAY_MS);

export const pvpMatrixDetector: Detector = {
  name: "pvp_matrix",
  async run(ctx) {
    return pvpMatrixDrafts(await loadKills(ctx.db, windowStart(ctx.now)), weekKey(ctx.now), ctx.seasonId);
  },
};

export const passiveVictimDetector: Detector = {
  name: "passive_victim",
  async run(ctx) {
    return passiveVictimDrafts(await loadKills(ctx.db, windowStart(ctx.now)), weekKey(ctx.now), ctx.seasonId);
  },
};
