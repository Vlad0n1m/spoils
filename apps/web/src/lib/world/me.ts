import { sql } from "drizzle-orm";
import {
  BOSS_KINDS,
  bossTrophyId,
  cosmeticDef,
  levelForXp,
  mapNumber,
  worldCycleOf,
  type ExitType,
  type LastRaidDto,
  type MeWorldDto,
  type PlayerExitReport,
  type XpLine,
} from "@extract/shared";
import { ftueDueSql } from "../inventory/world";
import type { Db } from "../inventory/db";
import { GUEST_CARRY_WINDOW_MS, voidStaleForUser } from "../inventory/raids";
import { worldNow } from "./clock";
import { serverRestartOf } from "./restart";

/**
 * GET /api/me/world (spec §4.9, private, no-store): the caller's world state for the lobby.
 * Runs the user's lazy void first (voidStaleForUser, as /api/world/join does), so an entry on the
 * shard of a crashed or restarted game server is voided here instead of showing as rejoinable.
 * - activeEntry: their active raid_entries row; `rejoinable` = its shard row is running and its map
 *   has not wiped yet — the open cycle, or the closing previous one during the overlap (then
 *   /api/world/join hands back a rejoin ticket for it).
 * - lastRaid: their newest raid_exits row that belongs to an entry (world exits; legacy exits have
 *   no raid_entries row). `levelBefore = levelForXp(users.xp − row.xp)` is valid because that exit is
 *   the newest XP change. `kills.npcs` counts every NPC (marauders, guards and bosses);
 *   `kills.bosses` is the boss part of it; `kills.players` = human kills of the report;
 *   `trophies` = the boss trophy titles of the report (bossTrophies), by name; `killedBy` /
 *   `killedByRole` = the report's killer on a death.
 * Guests (no users row) get level 0.
 * - guestSave: see MeWorldDto.guestSave (the "Keep your loot" sheet, on any device of the session).
 * - firstRaidDue: no extraction on the first-raid chain yet (inventory/world.ts ftueDueSql) — a newcomer the
 *   hex world's Auto treats as a first raid; the lobby gives such a player no tile choice (WP-9).
 */
export async function meWorld(db: Db, userId: string, now = worldNow()): Promise<MeWorldDto> {
  await voidStaleForUser(db, userId, new Date(now));
  const [act, last, user] = await Promise.all([
    db.execute<{ entry_id: string; match_id: string; cycle_id: number; ends_at: Date | string | null; status: string | null; raid_cycle: number | null; kind: string | null }>(sql`
      select e.entry_id, e.match_id, e.cycle_id, r.ends_at, r.status, r.cycle_id as raid_cycle, r.kind
      from raid_entries e left join raids r on r.match_id = e.match_id
      where e.user_id = ${userId} and e.status = 'active'
      order by e.created_at desc limit 1`),
    db.execute<{
      entry_id: string;
      cycle_id: number;
      exit: ExitType;
      at: Date | string;
      on_map_ms: number;
      xp: number;
      xp_lines: XpLine[] | null;
      credits: number;
      npc_kills: number;
      boss_kills: number;
      report: PlayerExitReport | null;
      guest: boolean;
      save_prompt_at: Date | string | null;
    }>(sql`
      select x.entry_id, e.cycle_id, x.exit, x.at, x.on_map_ms, x.xp, x.xp_lines, x.credits, x.npc_kills, x.boss_kills, x.report,
        x.guest, x.save_prompt_at
      from raid_exits x join raid_entries e on e.entry_id = x.entry_id
      where x.user_id = ${userId}
      order by x.at desc limit 1`),
    db.execute<{ xp: number }>(sql`select xp from users where id = ${userId}`),
  ]);

  const a = act.rows[0];
  const activeEntry: MeWorldDto["activeEntry"] = a
    ? {
        matchId: a.match_id,
        entryId: a.entry_id,
        cycle: Number(a.cycle_id),
        wipeAt: a.ends_at ? new Date(a.ends_at).getTime() : 0,
        // Overlapping maps: the entry's map may be the closing previous cycle, rejoinable until its wipe. A hex tile
        // room (WP-7) wipes on its tile's own phase (raids.ends_at), not on the Steppe clock its tile cycle number
        // would give to worldCycleOf: that one is up to a whole cycle off.
        rejoinable:
          a.status === "running" &&
          (a.kind === "tile"
            ? a.ends_at !== null && now < new Date(a.ends_at).getTime()
            : a.raid_cycle !== null && now < worldCycleOf(Number(a.raid_cycle)).wipeAt),
      }
    : null;

  const l = last.rows[0];
  const xpNow = user.rows[0] ? Number(user.rows[0].xp) : null;
  let lastRaid: LastRaidDto | null = null;
  if (l) {
    const xp = Number(l.xp);
    const report = l.report;
    const players = Math.max(0, Math.floor(Number(report?.kills ?? report?.victims?.length ?? 0)) || 0);
    const npcs = Number(l.npc_kills);
    const bosses = Number(l.boss_kills);
    lastRaid = {
      entryId: l.entry_id,
      cycle: Number(l.cycle_id),
      mapNumber: mapNumber(Number(l.cycle_id)),
      exit: l.exit,
      at: new Date(l.at).getTime(),
      onMapMs: Number(l.on_map_ms),
      xp,
      xpLines: Array.isArray(l.xp_lines) ? l.xp_lines : [],
      credits: Number(l.credits),
      levelBefore: xpNow === null ? 0 : levelForXp(Math.max(0, xpNow - xp)),
      level: xpNow === null ? 0 : levelForXp(xpNow),
      kills: { players, npcs: npcs + bosses, bosses },
    };
    // Boss trophies earned this raid (the titles granted at settlement), by name.
    const trophies = (Array.isArray(report?.bossTrophies) ? report.bossTrophies : [])
      .map((k) => (BOSS_KINDS.includes(k) ? cosmeticDef(bossTrophyId(k))?.name : undefined))
      .filter((n): n is string => !!n);
    if (trophies.length > 0) lastRaid.trophies = trophies;
    // Death: who killed you (the report's killedBy, NPCs by role display key).
    if (l.exit === "dead" && typeof report?.killedBy === "string" && report.killedBy) {
      lastRaid.killedBy = report.killedBy.slice(0, 64);
      lastRaid.killedByRole = Number(report.killedByRole ?? 0) || 0;
    }
  }
  // Hex world (WP-9, HW §8.5, §12.2): still a first raid for the server (no extraction on the first-raid chain,
  // the rule WP-7's Auto and admission use) — the lobby offers no tile choice until this is false.
  const due = await db.execute<{ due: boolean }>(sql`select ${ftueDueSql(userId)} as due`);
  const out: MeWorldDto & { firstRaidDue: boolean } = { serverTime: now, activeEntry, lastRaid, firstRaidDue: due.rows[0]?.due === true };
  // Guest save prompt: an extraction on the first-raid chain, not asked yet, still carriable.
  if (
    l &&
    l.guest &&
    l.exit === "extract" &&
    typeof l.report?.firstRaid === "number" &&
    !l.save_prompt_at &&
    now - new Date(l.at).getTime() < GUEST_CARRY_WINDOW_MS
  ) {
    const kept = (Array.isArray(l.report.extracted) ? l.report.extracted : []).filter((it) => !!it.uid).length;
    out.guestSave = { entryId: l.entry_id, kept };
  }
  // Hex world (HW §5.5): the last session ended in a host crash — `Server restarted — your gear is back in your stash`.
  if (!a) {
    const restarted = await serverRestartOf(db, userId);
    if (restarted) out.restarted = restarted;
  }
  return out;
}

/** POST /api/me/guest-save: the lobby asked (any button). Only the caller's own row. */
export async function markGuestSaveAsked(db: Db, userId: string, entryId: string, now = new Date()): Promise<void> {
  await db.execute(sql`
    update raid_exits set save_prompt_at = ${now}
    where entry_id = ${entryId} and user_id = ${userId} and save_prompt_at is null`);
}
