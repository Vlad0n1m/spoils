/**
 * The session a points award reads (GS §2, P-1…P-8): what the exit of one raid session brought, in the shape
 * of the hex world's session — legs with their tiers and times, kills with the tier of the tile, boss hits
 * with the damage share. WP-8 builds it from the legs of a hop session (`leg {no, tierMs[4]}`, the boss lives of
 * raid_boss_hits merged by `bossId`, the kills' tier and leg from pvp_kills, GS §10); for a Steppe exit `steppeSummary` is the
 * one-leg adapter of the Steppe exit (HEX_WORLD_PLAN WP-11 «до него — адаптер одной ноги»):
 *   - one leg, tier 1 (STEPPE_LEG_TIER): the Steppe has no depth points (P-3 is 5 + loot, as in the preseason);
 *   - each boss kill of the exit is one hit of share 1 on a boss of the room's tier (STEPPE_BUDGET.TIER, the
 *     tier WP-3 gave the Steppe room): BOSS_POINTS of it per kill — the preseason's value;
 *   - each kill is on the leg's tier (PVP_POINTS[1], the preseason's value); the victim's stake is unknown on
 *     the Steppe server: a victim who entered on the free kit has none (`victim_no_stake`), any other entry
 *     counts as staked;
 *   - the session entered on the free kit is the low stake of P-3 (`low_stake`, ×0.5, plan §5 decision 37).
 */
import { SEASON_RULES, STEPPE_BUDGET, lootValueOf, rowCap, type ExitType, type SettledItem, type TileTier } from "@extract/shared";

/**
 * GS P-2/P-3 V for the junk of an exit (steppeSummary adds it to the RV of the raid-found uniques the call line of
 * lib/inventory/raids.ts passes as lootCr): only the units the extractor found this session (SettledItem.foundQty from the game server,
 * sim/found.ts — junk taken from a human body or another raider's drop adds nothing; a line without it counts in full:
 * an older server) at the base price ITEM_DEFS.value through the rules book's lootValueOf — no autosell_mult, no
 * free-kit ×FREE_KIT.AUTOSELL_MULT (the free kit is P-3's low_stake ×0.5 once, on the row); dog tags never count.
 */
export function foundJunkValue(junk: readonly SettledItem[], userId: string, entryId: string): number {
  const found = junk.map((j) => ({
    def: j.def,
    qty: j.foundQty === undefined ? j.qty : Math.min(Math.max(0, j.foundQty), j.qty),
    rarity: j.rarity,
    durPct: 0,
    foundBy: userId,
  }));
  return lootValueOf(found, userId, entryId);
}

/** The Steppe session's leg tier (no depth: P-3 = 5 + loot on the Steppe). */
export const STEPPE_LEG_TIER: TileTier = 1;

/**
 * The Steppe exit's boss hits the summary keeps: the first count whose boss row already exceeds P-10's ceiling
 * (rowCap("boss") over the points of one share-1 hit on the room's tier, + 1). More kills cannot change the row — it
 * is 0 with `row_cap` either way — so the bound only keeps the array small; the numbers are the rules book's.
 */
export const STEPPE_BOSS_HITS_MAX = Math.floor(rowCap("boss") / SEASON_RULES.BOSS_POINTS[STEPPE_BUDGET.TIER]) + 1;

export interface SessionLeg {
  no: number;
  tier: TileTier;
  ms: number;
}

export interface SessionBossHit {
  /**
   * The boss's life (LegBossHit.bossId, raid_boss_hits.boss_id; hex sessions): hits of one life merge into one — the
   * highest share — so a boss two legs list counts once. Absent: the Steppe adapter's hits (one per kill).
   */
  bossId?: string;
  /** Tier of the tile the boss lived on. */
  tier: TileTier;
  /** Damage share of the boss's last HP life (0..1). */
  share: number;
  chemist?: boolean;
  legNo: number;
}

export interface SessionKill {
  /** pvp_kills.id (row ref `kill:<id>`). */
  killId: number;
  victimId: string;
  /** pvp_kills.ranked (the PvP XP rules: victim level, account age, pair kills; GS P-7 `victim_unranked`). */
  ranked: boolean;
  /** Tier of the tile of the kill. */
  tier: TileTier;
  legNo: number;
}

export interface SessionSummary {
  userId: string;
  entryId: string;
  matchId: string;
  /** GS P-1: raid_entries.guild_id — the guild at the lobby entry (null: none). */
  entryGuildId: string | null;
  /** Wall ms of the lobby entry (P-8: pass and tenure at it). */
  enteredAt: number;
  /** Wall ms of the exit. */
  exitAt: number;
  exit: ExitType;
  /** P-3: an extract (T1, or the paid one of T2). */
  extracted: boolean;
  /** Sum of the legs' time on the map. */
  onMapMs: number;
  legs: SessionLeg[];
  /** P-3 V: raid-found value (junk CR at base value + uniques RV × durability, GS P-2). */
  lootValue: number;
  /**
   * GS P-2: the uniques whose RV is in lootValue; they get items.scored_at when this session's extract row is
   * written (one uid scores once, in exactly one extract row — §8.10). Absent: none.
   */
  scoredItemIds?: readonly string[];
  /** P-3: entered from the lobby with a stake below SERVER.ACTIVE (the free kit). */
  lowStake: boolean;
  /** Member level before this session's XP (P-1 `level`). */
  level: number;
  bossHits: SessionBossHit[];
  kills: SessionKill[];
}

/** The exit of one Steppe raid as raids.ts applyExit settles it (the call line's input). */
export interface SteppeExit {
  userId: string;
  entryId: string;
  matchId: string;
  sessionGuildId: string | null;
  enteredAt: Date;
  exit: ExitType;
  onMapMs: number;
  /**
   * Raid-found loot value V (GS P-2/P-3) other than `junk`: the raid-minted uniques' RV × durability. The free kit is
   * `freeKit` below (once).
   */
  lootCr: number;
  /**
   * The exit's settled junk lines (SettledItem with foundQty): V adds foundJunkValue of them — the found units at the
   * base price ITEM_DEFS.value, no autosell_mult, no free-kit ×0.5 (GS P-2/P-3). Absent: no junk.
   */
  junk?: readonly SettledItem[];
  bossKills: number;
  /** Ranked kills of this exit (recordPvpKills); the award also reads the exit's unranked ones from pvp_kills. */
  rankedKills: readonly { killId: number; victimId: string }[];
  /** The raid-found uniques in lootCr (their items rows, created by this exit): scored_at with the extract row. */
  scoredItemIds?: readonly string[];
  /** The entry took the free kit (raid_entries.free_kit). */
  freeKit?: boolean;
  /** Level before this exit's XP. */
  level?: number;
  now: Date;
  /**
   * Hex world (WP-8, HW §7.5): the session's legs (tier and W-clock time of each room it stayed in) and the boss
   * damage shares of every leg. With it the summary is the session's, not the one-leg Steppe adapter's.
   */
  hex?: { legs: SessionLeg[]; bossHits: SessionBossHit[] };
}

const cnt = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

/**
 * The one-leg session of a Steppe exit (module doc). `unranked` — the exit's other kills (pvp_kills rows, not ranked);
 * `killTier` / `killLeg` — a hex session's kills by pvp_kills.id: the tier of the tile and the killer's leg (1-based).
 */
export function steppeSummary(
  x: SteppeExit,
  unranked: readonly { killId: number; victimId: string }[] = [],
  killTier?: ReadonlyMap<number, TileTier>,
  killLeg?: ReadonlyMap<number, number>,
): SessionSummary {
  if (x.hex && x.hex.legs.length > 0) return hexSummary(x, unranked, killTier ?? new Map(), killLeg ?? new Map());
  const onMapMs = cnt(x.onMapMs);
  const kills: SessionKill[] = [
    ...x.rankedKills.map((k) => ({ killId: k.killId, victimId: k.victimId, ranked: true, tier: STEPPE_LEG_TIER, legNo: 1 })),
    ...unranked.map((k) => ({ killId: k.killId, victimId: k.victimId, ranked: false, tier: STEPPE_LEG_TIER, legNo: 1 })),
  ].sort((a, b) => a.killId - b.killId);
  return {
    userId: x.userId,
    entryId: x.entryId,
    matchId: x.matchId,
    entryGuildId: x.sessionGuildId,
    enteredAt: x.enteredAt.getTime(),
    exitAt: x.now.getTime(),
    exit: x.exit,
    extracted: x.exit === "extract",
    onMapMs,
    legs: [{ no: 1, tier: STEPPE_LEG_TIER, ms: onMapMs }],
    lootValue: cnt(x.lootCr) + (x.junk && x.junk.length > 0 ? foundJunkValue(x.junk, x.userId, x.entryId) : 0),
    scoredItemIds: x.scoredItemIds ?? [],
    lowStake: x.freeKit === true,
    level: cnt(x.level ?? 0),
    bossHits: Array.from({ length: Math.min(STEPPE_BOSS_HITS_MAX, cnt(x.bossKills)) }, () => ({ tier: STEPPE_BUDGET.TIER as TileTier, share: 1, legNo: 1 })),
    kills,
  };
}

/**
 * A hex session's boss hits merged by boss life (GS P-6, HW §7.5): one `bossId` is one hit — the highest share any leg
 * reported, on the first leg that listed it; hits without an id stay as they are. Order kept.
 */
export function mergeBossHits(hits: readonly SessionBossHit[]): SessionBossHit[] {
  const out: SessionBossHit[] = [];
  const byId = new Map<string, number>();
  for (const h of hits) {
    const share = Math.max(0, Math.min(1, Number.isFinite(h.share) ? h.share : 0));
    if (!h.bossId) {
      out.push({ ...h, share });
      continue;
    }
    const i = byId.get(h.bossId);
    if (i === undefined) {
      byId.set(h.bossId, out.length);
      out.push({ ...h, share });
      continue;
    }
    const prev = out[i]!;
    out[i] = { ...prev, share: Math.max(prev.share, share), tier: (h.tier > prev.tier ? h.tier : prev.tier) as TileTier, legNo: Math.min(prev.legNo, h.legNo) };
  }
  return out;
}

/**
 * The summary of a hex session (WP-8): its legs as they were (tier, W-clock ms), the kills on the tier of the tile and
 * the leg they happened on (pvp_kills.tier / leg_no, else the first leg's), the legs' boss hits merged by boss life (one
 * life — one hit). Everything else as the Steppe adapter.
 */
function hexSummary(
  x: SteppeExit,
  unranked: readonly { killId: number; victimId: string }[],
  killTier: ReadonlyMap<number, TileTier>,
  killLeg: ReadonlyMap<number, number>,
): SessionSummary {
  const legs = x.hex!.legs.map((l) => ({ no: l.no, tier: l.tier, ms: cnt(l.ms) }));
  const onMapMs = legs.reduce((a, l) => a + l.ms, 0);
  const tierOf = (id: number) => killTier.get(id) ?? legs[0]!.tier;
  const legOf = (id: number) => killLeg.get(id) ?? legs[0]!.no;
  const kills: SessionKill[] = [
    ...x.rankedKills.map((k) => ({ killId: k.killId, victimId: k.victimId, ranked: true, tier: tierOf(k.killId), legNo: legOf(k.killId) })),
    ...unranked.map((k) => ({ killId: k.killId, victimId: k.victimId, ranked: false, tier: tierOf(k.killId), legNo: legOf(k.killId) })),
  ].sort((a, b) => a.killId - b.killId);
  return {
    userId: x.userId,
    entryId: x.entryId,
    matchId: x.matchId,
    entryGuildId: x.sessionGuildId,
    enteredAt: x.enteredAt.getTime(),
    exitAt: x.now.getTime(),
    exit: x.exit,
    extracted: x.exit === "extract",
    onMapMs,
    legs,
    lootValue: cnt(x.lootCr) + (x.junk && x.junk.length > 0 ? foundJunkValue(x.junk, x.userId, x.entryId) : 0),
    scoredItemIds: x.scoredItemIds ?? [],
    lowStake: x.freeKit === true,
    level: cnt(x.level ?? 0),
    bossHits: mergeBossHits(x.hex!.bossHits).slice(0, STEPPE_BOSS_HITS_MAX),
    kills,
  };
}

/** tierMs[0..3] = time on T1..T4 (P-3 depth). */
export function tierMsOf(s: Pick<SessionSummary, "legs">): number[] {
  const out = [0, 0, 0, 0];
  for (const l of s.legs) out[l.tier - 1]! += cnt(l.ms);
  return out;
}
