/**
 * The legs of a hex session (WP-8; docs/HEX_WORLD.md §7.5): a session is one raid_entries row; each stay in one room
 * is a leg (raid_legs). A room's exit report holds only its own leg — the room in B starts its counters at zero — so
 * the web sums the session at its final exit: time on the map Σ (left_at − entered_at) by W's clock, the counters of
 * every closed leg (TransitLeg in raid_legs.leg) plus the final report, the kills of every leg (raid_kills). applyExit
 * runs once per session, on the final exit: a hop never runs it (XP, points, lock_raids, quests, pass).
 */
import { sql } from "drizzle-orm";
import { BOSS_KINDS, NEWBIE, type BossKind, type PlayerExitReport, type RaidStats, type TileTier, type TransitLeg } from "@extract/shared";
import type { Tx } from "./db";
import { insertLegBossHits, insertLegKills } from "./hop";

export interface LegRow {
  legNo: number;
  matchId: string;
  tileKey: string | null;
  tier: number | null;
  enteredAt: number;
  leftAt: number | null;
  leg: TransitLeg | null;
}

/** The session's legs in order. */
export async function sessionLegs(tx: Pick<Tx, "execute">, entryId: string): Promise<LegRow[]> {
  const r = await tx.execute<{ leg_no: number; match_id: string; tile_key: string | null; tier: number | null; entered_at: Date | string; left_at: Date | string | null; leg: TransitLeg | null }>(sql`
    select leg_no, match_id, tile_key, tier, entered_at, left_at, leg from raid_legs where entry_id = ${entryId} order by leg_no`);
  return r.rows.map((x) => ({
    legNo: Number(x.leg_no),
    matchId: String(x.match_id),
    tileKey: x.tile_key,
    tier: x.tier === null ? null : Number(x.tier),
    enteredAt: new Date(x.entered_at).getTime(),
    leftAt: x.left_at ? new Date(x.left_at).getTime() : null,
    leg: x.leg,
  }));
}

/** The wipe (raids.ends_at, W ms) of each leg's room, by leg number. */
export async function legRoomEnds(tx: Pick<Tx, "execute">, entryId: string): Promise<Map<number, number>> {
  const r = await tx.execute<{ leg_no: number; ends_at: Date | string | null }>(sql`
    select l.leg_no, r.ends_at from raid_legs l join raids r on r.match_id = l.match_id where l.entry_id = ${entryId}`);
  const out = new Map<number, number>();
  for (const x of r.rows) if (x.ends_at) out.set(Number(x.leg_no), new Date(x.ends_at).getTime());
  return out;
}

/**
 * `First crossing` as W reads it from the session's legs (HW §8.5): a leg entered through a gate (leg ≥ 1) on a
 * NEWBIE.FIRST_CROSSING_TIER tile with NEWBIE.FIRST_CROSSING_MIN_LEFT_MS or more from that commit to the room's wipe, and
 * a later final leg on T1. The host checks the same at the arrival (later than the commit, so with less time left): a
 * route it accepted always passes here. The marked containers are the host's word (W cannot see them).
 */
export function firstCrossingLegsOk(legs: readonly LegRow[], ends: ReadonlyMap<number, number>): boolean {
  if (legs.length < 3) return false;
  const last = legs.reduce((m, l) => (l.legNo > m.legNo ? l : m), legs[0]!);
  if (last.tier !== 1) return false;
  return legs.some((l) => {
    if (l.legNo < 1 || l.legNo >= last.legNo || l.tier !== NEWBIE.FIRST_CROSSING_TIER) return false;
    const end = ends.get(l.legNo);
    return end !== undefined && end - l.enteredAt >= NEWBIE.FIRST_CROSSING_MIN_LEFT_MS;
  });
}

/**
 * onMapMs of the session (HW §7.5): Σ (left_at − entered_at) of its legs; an open leg runs to `now`. The legs touch (a
 * hop's commit closes one and opens the next at the same instant), so the sum is the first entry to the last exit; only
 * the total is clamped, not each leg: the lobby entry and the exit are stamped by raids/enter and raids/exit, the hop
 * boundaries by the hop routes on the world clock, and with a dev clock offset (WORLD_DEV_CLOCK_OFFSET_MS) a per-leg
 * clamp turned the final leg's negative stretch into 0 and added the offset to the session (live run 19.10: a 3-minute
 * session counted as 32). The two clocks agree in production; the sum is right either way.
 */
export function sessionOnMapMs(legs: readonly LegRow[], now: number): number {
  let sum = 0;
  for (const l of legs) sum += (l.leftAt ?? now) - l.enteredAt;
  return Math.max(0, Math.min(sum, 2_000_000_000));
}

const STAT_KEYS = ["shotsFired", "dmgDealt", "containersSearched", "corpsesSearched", "bossKills", "npcKills", "guardKills", "hotContainers", "objectives"] as const;

/**
 * The session's report: the final leg's report with the closed legs' counters added (stats, kills, victims, boss
 * trophies); items (extracted / lost / destroyed) are the final room's only — a hop moved everything else.
 */
export function mergeSessionReport(report: PlayerExitReport, legs: readonly LegRow[], finalLegNo: number): PlayerExitReport {
  // The closed legs a hop ended (their TransitLeg); the final leg is the report itself.
  const closed = legs.filter((l) => l.legNo !== finalLegNo && l.leg && l.leftAt !== null && l.leg.stats);
  if (closed.length === 0) return report;
  const stats: RaidStats = { ...report.stats };
  let kills = report.kills;
  const victims = [...(report.victims ?? [])];
  const trophies = new Set<BossKind>(report.bossTrophies ?? []);
  for (const l of closed) {
    const leg = l.leg!;
    for (const k of STAT_KEYS) {
      const add = Number((leg.stats as unknown as Record<string, number | undefined>)[k] ?? 0);
      if (!Number.isFinite(add) || add <= 0) continue;
      (stats as unknown as Record<string, number>)[k] = Number((stats as unknown as Record<string, number | undefined>)[k] ?? 0) + add;
    }
    kills += leg.victims?.length ?? 0;
    victims.push(...(leg.victims ?? []));
    for (const t of leg.bossTrophies ?? []) trophies.add(t);
  }
  const out: PlayerExitReport = { ...report, stats, kills, victims };
  if (trophies.size > 0) out.bossTrophies = [...trophies];
  return out;
}

/**
 * Closes the session's final leg at its exit: left_at = now and the leg's own report (tierMs, boss hits, kills) for
 * the season summary; its kills go to raid_kills. A session without a leg row (no hop) gets one now, so every hex
 * session ends with complete legs.
 */
export async function closeFinalLeg(
  tx: Pick<Tx, "execute">,
  e: { entryId: string; legNo: number; userId: string; matchId: string; tileKey: string | null; createdAt: number },
  report: PlayerExitReport,
  room: { startedAt: number; tier: number | null },
  now: number,
): Promise<void> {
  await tx.execute(sql`
    insert into raid_legs (entry_id, leg_no, match_id, tile_key, tier, entered_at)
    values (${e.entryId}, ${e.legNo}, ${e.matchId}, ${e.tileKey}, ${room.tier}, ${new Date(e.createdAt)})
    on conflict (entry_id, leg_no) do nothing`);
  const leg = {
    legNo: e.legNo,
    matchId: e.matchId,
    tileKey: e.tileKey ?? "",
    tier: room.tier ?? 1,
    tierMs: report.tierMs ?? null,
    bossHits: report.bossHits ?? [],
    kills: report.victimKills ?? [],
  };
  await tx.execute(sql`
    update raid_legs set left_at = coalesce(left_at, ${new Date(now)}), leg = coalesce(leg, ${JSON.stringify(leg)}::jsonb)
    where entry_id = ${e.entryId} and leg_no = ${e.legNo}`);
  if (report.victimKills?.length) {
    await insertLegKills(tx, { entryId: e.entryId, legNo: e.legNo, killerId: e.userId, matchId: e.matchId, tileKey: e.tileKey, startedAt: room.startedAt }, report.victimKills);
  }
  await insertLegBossHits(tx, { entryId: e.entryId, legNo: e.legNo, matchId: e.matchId, tier: room.tier ?? 1 }, report.bossHits ?? [], report.stats?.bossKills ?? 0, now);
}

/** One boss life the session hit (the merge of its legs' raid_boss_hits rows). */
export interface SessionBossLife {
  bossId: string;
  kind: BossKind | null;
  tier: TileTier;
  /** The highest share any leg reported for this life (basis points). */
  dmgBps: number;
  /** The first leg (raid leg_no) that listed it. */
  legNo: number;
}

/**
 * The session's boss lives (GS P-6 over its legs): raid_boss_hits merged by boss_id — one boss life is one hit with the
 * highest share a leg reported (a room that counts the session's damage by its entry reports the life again on the
 * return; a repeat never adds), in the order the legs met them.
 */
export async function sessionBossHits(tx: Pick<Tx, "execute">, entryId: string): Promise<SessionBossLife[]> {
  const r = await tx.execute<{ boss_id: string; kind: string | null; tier: number; dmg_bps: number; leg_no: number }>(sql`
    select boss_id, max(kind) as kind, max(tier)::int as tier, max(dmg_bps)::int as dmg_bps, min(leg_no)::int as leg_no
    from raid_boss_hits where entry_id = ${entryId} group by boss_id order by min(leg_no), boss_id`);
  return r.rows.map((x) => ({
    bossId: x.boss_id,
    kind: x.kind && (BOSS_KINDS as readonly string[]).includes(x.kind) ? (x.kind as BossKind) : null,
    tier: Math.max(1, Math.min(4, Number(x.tier))) as TileTier,
    dmgBps: Math.max(0, Math.min(10_000, Number(x.dmg_bps))),
    legNo: Number(x.leg_no),
  }));
}

/** One kill of the session as the PvP settlement reads it (raid_kills, or a pre-WP-8 report's `victims`). */
export interface SessionVictim {
  victimId: string;
  victimEntryId?: string | null;
  /** The killer's leg of the kill (raid_kills.leg_no). */
  legNo?: number;
  killedAt?: number;
  tier?: number | null;
  tileKey?: string | null;
  stakeCents?: number;
  dmg?: number;
}

/** Every kill of the session from raid_kills (all legs, in leg and seq order). */
export async function sessionKills(tx: Pick<Tx, "execute">, entryId: string): Promise<SessionVictim[]> {
  const r = await tx.execute<{ victim_id: string; victim_entry_id: string | null; leg_no: number; at: Date | string; tier: number | null; tile_key: string | null; victim_stake_cents: number; victim_dmg: number }>(sql`
    select victim_id, victim_entry_id, leg_no, at, tier, tile_key, victim_stake_cents, victim_dmg from raid_kills
    where entry_id = ${entryId} order by leg_no, seq`);
  return r.rows.map((k) => ({
    victimId: String(k.victim_id),
    victimEntryId: k.victim_entry_id,
    legNo: Number(k.leg_no),
    killedAt: new Date(k.at).getTime(),
    tier: k.tier === null ? null : Number(k.tier),
    tileKey: k.tile_key,
    stakeCents: Number(k.victim_stake_cents),
    dmg: Number(k.victim_dmg),
  }));
}
