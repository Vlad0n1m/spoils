/**
 * WORLD v6 late-join spawn (spec D10). A raider dropping into a live map takes a MapData spawn spot
 * as far as possible from the people already there:
 *
 *   threats = living humans + spots handed out in the last RECENT_MS (two admissions in one second
 *             must not land together) + the user's own corpses of this cycle (no "respawn on my body")
 *   d(spot) = distance to the nearest threat (Infinity with none)
 *   tier 1: d ≥ WORLD.LATE_SPAWN_MIN_HUMAN_PX; tier 2: d ≥ WORLD.LATE_SPAWN_FALLBACK_PX; tier 3: any
 *   (a hex T1 tile: ENTRY.LATE_SPAWN_PX of the rules book, HW §8.3 — the same distances today)
 *   pick uniformly among the top 25 % (by d) of the first non-empty tier.
 *
 * Spots inside NPC camps are dropped first (spawnsClearOfNpcs, same rule as the roster spawn).
 * Pure apart from the rng draw; Match owns the recent-spawn list.
 *
 * Party drop (shared party.ts, JoinTicket.dropId): the first admitted member of a drop picks a spot
 * with the rules above (the corpses of every user of the party seen on this shard count as threats
 * too, so nobody of the party lands on their own body) and opens the drop: that spot and its side are
 * the drop's landing zone. Every later member of the same drop (same partyId) admitted within
 * PARTY.DROP_TTL_MS of it lands PARTY_SPAWN_MIN_PX–PARTY_SPAWN_MAX_PX from the landing zone — even
 * when the first member has walked off or died meanwhile — via partySpawnNear: a fixed spread per
 * member slot, walk-grid cell centres only, the landing zone's connected walk component, re-checked
 * against the solids, apart from each other and from the living members of the drop. Always on the
 * landing zone's side, so the whole drop shares its extracts (extractMaskOf). No rng and no fallback
 * to a far entry spot: the same drop always spreads the same way and its members always land together.
 * A user who already landed with the drop (died and re-enters within the window) is past the drop and
 * takes a normal entry spot (never next to their own body). After the window a member of the drop
 * spawns as above (a new landing zone for anyone after them).
 *
 * First raid (first-raid.ts): a solo first raider takes the same pick over the quiet spots near an
 * extract it may use only (firstRaidSpots, nearExtractSpots), with a lone low-class marauder in reach
 * when any of them has one (firstRaidTargetSpots); a first raider in a party drop lands with the drop
 * (the quest chain runs for them all the same).
 */

import {
  ENTRY,
  FIRST_RAID,
  PARTY,
  PLAYER,
  WORLD,
  extractMask,
  nearestWalkCell,
  resolveCircle,
  walkCellOf,
  type CollisionIndex,
  type MapSide,
  type Rng,
  type WalkGrid,
} from "@extract/shared";
import type { Match } from "./match.js";
import type { RegionGraph } from "./regions.js";

/** A spot handed out this recently still counts as occupied. */
export const RECENT_SPAWN_MS = 5_000;
/** Share of the best spots of a tier the pick is drawn from. */
export const SPAWN_TOP_SHARE = 0.25;

export interface SpawnSpot {
  x: number;
  y: number;
  side: MapSide;
}

/**
 * Pick the entry spot of `userId` (see the module comment) and remember it as recently handed out.
 * `corpseOwners`: more users whose corpses of this cycle count as threats (a party drop's landing zone).
 * `prefer` (a first raider: firstRaidSpots) narrows the candidates, applied to the spots clear of every
 * threat by WORLD.LATE_SPAWN_FALLBACK_PX (all of them when none is), so a preference never stacks a
 * raider onto a human or a fresh spawn; an empty preference leaves every spot.
 */
export function pickEntrySpawn(
  m: Match,
  rng: Rng,
  userId: string,
  corpseOwners?: ReadonlySet<string>,
  prefer?: (spots: readonly EntrySpot[]) => readonly EntrySpot[],
): SpawnSpot {
  const clock = m.clock;
  const recent = m.recentSpawns;
  while (recent.length > 0 && clock - recent[0]!.at > RECENT_SPAWN_MS) recent.shift();
  const threats: Array<{ x: number; y: number }> = [];
  for (const rt of m.allRuntimes()) if (!rt.isNpc && rt.pub.alive) threats.push(rt.pub);
  for (const r of recent) threats.push(r);
  for (const t of m.containers.corpses()) {
    if (t.ownerUser !== null && (t.ownerUser === userId || corpseOwners?.has(t.ownerUser))) threats.push(t);
  }
  let spots: readonly EntrySpot[] = m.entrySpots();
  const tiers = lateSpawnTiers(m);
  if (prefer) {
    const free = spots.filter((s) => nearestThreat(s, threats) >= tiers[1]);
    const want = prefer(free.length > 0 ? free : spots);
    if (want.length > 0) spots = want;
  }
  const spot = chooseSpawn(rng, spots, threats, tiers) ?? { x: m.map.width / 2, y: m.map.height / 2, side: 0 as MapSide };
  recent.push({ x: spot.x, y: spot.y, at: clock });
  return spot;
}

type EntrySpot = { x: number; y: number; side: MapSide };

/** Distance from `s` to the nearest of `threats` (Infinity with none). */
function nearestThreat(s: { x: number; y: number }, threats: ReadonlyArray<{ x: number; y: number }>): number {
  let d = Infinity;
  for (const t of threats) d = Math.min(d, Math.hypot(t.x - s.x, t.y - s.y));
  return d;
}

/** Late-entry distance tiers (px) of a room: a hex tile's ENTRY.LATE_SPAWN_PX (HW §8.3), else the Steppe's WORLD ones. */
export function lateSpawnTiers(m: Pick<Match, "tile">): readonly [number, number] {
  return m.tile ? ENTRY.LATE_SPAWN_PX : [WORLD.LATE_SPAWN_MIN_HUMAN_PX, WORLD.LATE_SPAWN_FALLBACK_PX];
}

/** The tiered top-25 % pick of pickEntrySpawn over `spots` (exported for tests); null without spots. */
export function chooseSpawn<T extends { x: number; y: number }>(
  rng: Rng,
  spots: readonly T[],
  threats: ReadonlyArray<{ x: number; y: number }>,
  late: readonly [number, number] = [WORLD.LATE_SPAWN_MIN_HUMAN_PX, WORLD.LATE_SPAWN_FALLBACK_PX],
): T | null {
  if (spots.length === 0) return null;
  const scored = spots.map((s) => ({ s, d: nearestThreat(s, threats) }));
  const tiers = [late[0], late[1], -Infinity];
  for (const min of tiers) {
    const tier = scored.filter((c) => c.d >= min);
    if (tier.length === 0) continue;
    tier.sort((a, b) => b.d - a.d);
    // Ties at the cut stay in (an empty map: every spot is "infinitely" far, all are candidates).
    const cut = tier[Math.max(1, Math.ceil(tier.length * SPAWN_TOP_SHARE)) - 1]!.d;
    const top = tier.filter((c) => c.d >= cut);
    return top[Math.floor(rng() * top.length)]!.s;
  }
  return null;
}

// ---------------------------------------------------------------- party drop

/** Later members of a party drop land at least this far from the drop's landing zone… */
export const PARTY_SPAWN_MIN_PX = PARTY.SPAWN_MIN_PX;
/** …and at most this far. */
export const PARTY_SPAWN_MAX_PX = PARTY.SPAWN_NEAR_PX;
/** Members of one drop never land closer than this to each other (two bodies plus a step). */
export const PARTY_SPAWN_GAP_PX = 2 * PLAYER.RADIUS + 16;
/** Ring radii tried in order (each candidate is snapped to its walk cell centre, then range-checked). */
const PARTY_RING_PX = [210, 250, 175, 285, 160] as const;
/** Directions tried per radius: the slot's own bearing, then ± k · 22.5° around it. */
const PARTY_RING_STEPS = 16;
/** Golden angle: slot k's bearing, so up to 3 later members fan out evenly around the anchor. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** One party drop on a shard (Match.partyDrops, keyed by dropId). */
export interface PartyDropAnchor {
  partyId: string;
  /** The landing zone: the first member's spot… */
  x: number;
  y: number;
  /** …and side (every member of the drop gets it, so the drop shares its extracts). */
  side: MapSide;
  /** Match clock of the first member's spawn. */
  at: number;
  /** Spots handed out to this drop so far (landing zone first). */
  spots: Array<{ x: number; y: number }>;
  /** Users who landed with this drop (a second entry of one of them is not part of the drop). */
  users: Set<string>;
}

/**
 * Entry spot of a party drop member (module comment): the drop's first member (or the first after
 * the window) picks a normal entry spot and opens the landing zone; later members land next to it,
 * on its side.
 */
export function pickDropSpawn(m: Match, rng: Rng, userId: string, dropId: string, partyId: string): SpawnSpot {
  const clock = m.clock;
  for (const [id, d] of m.partyDrops) if (clock - d.at > PARTY.DROP_TTL_MS) m.partyDrops.delete(id);
  const d = m.partyDrops.get(dropId);
  if (!d) {
    const spot = pickEntrySpawn(m, rng, userId, partyUsersOf(m, partyId));
    m.partyDrops.set(dropId, { partyId, x: spot.x, y: spot.y, side: spot.side, at: clock, spots: [{ x: spot.x, y: spot.y }], users: new Set([userId]) });
    return spot;
  }
  // A ticket can only carry a dropId of its own party (both signed by the web); anything else drops solo.
  if (d.partyId !== partyId) return pickEntrySpawn(m, rng, userId);
  // Already landed with this drop (died, re-enters within the window): a normal entry, off the own body.
  if (d.users.has(userId)) return pickEntrySpawn(m, rng, userId);
  // The landing zone, wherever the members who landed before have gone since; keep clear of those
  // still standing near it.
  const taken: Array<{ x: number; y: number }> = [...d.spots];
  for (const rt of m.allRuntimes()) {
    if (rt.isNpc || !rt.pub.alive || rt.dropId !== dropId || rt.partyId !== partyId || rt.userId === userId) continue;
    taken.push(rt.pub);
  }
  const p = partySpawnNear({ walk: m.mapRt.walk, regions: m.mapRt.regions, idx: m.idx, width: m.map.width, height: m.map.height }, d, d.spots.length, taken);
  d.spots.push(p);
  d.users.add(userId);
  m.recentSpawns.push({ x: p.x, y: p.y, at: clock });
  return { x: p.x, y: p.y, side: d.side };
}

/** Users of `partyId` seen on this shard (any of their runtimes, alive or not). */
function partyUsersOf(m: Match, partyId: string): Set<string> {
  const out = new Set<string>();
  for (const rt of m.allRuntimes()) if (!rt.isNpc && rt.partyId === partyId && rt.userId) out.add(rt.userId);
  return out;
}

/** What partySpawnNear needs of a map runtime. */
export interface PartySpawnMap {
  walk: WalkGrid;
  regions: Pick<RegionGraph, "region" | "comp">;
  idx: CollisionIndex;
  width: number;
  height: number;
}

/**
 * Deterministic spot for member `slot` (1, 2, 3 …) of a drop anchored at `anchor`: the first
 * candidate (ring radii × directions around the slot's golden-angle bearing) that is a walkable walk
 * cell centre PARTY_SPAWN_MIN_PX–PARTY_SPAWN_MAX_PX from the anchor, in the anchor's connected walk
 * component (never behind a wall it cannot walk around), clear of every solid (resolveCircle leaves
 * it in place) and PARTY_SPAWN_GAP_PX from every spot in `taken`. Fallbacks: the nearest such cell
 * closer than the ring, then the anchor itself.
 */
export function partySpawnNear(
  rt: PartySpawnMap,
  anchor: { x: number; y: number },
  slot: number,
  taken: ReadonlyArray<{ x: number; y: number }>,
): { x: number; y: number } {
  const g = rt.walk;
  const home = nearestWalkCell(g, anchor.x, anchor.y, 96);
  const compOf = (cell: number) => {
    const r = rt.regions.region[cell] ?? -1;
    return r < 0 ? -1 : (rt.regions.comp[r] ?? -1);
  };
  const comp = home >= 0 ? compOf(home) : -1;
  const margin = PLAYER.RADIUS + 8;
  const clear = (x: number, y: number) => {
    if (x < margin || y < margin || x > rt.width - margin || y > rt.height - margin) return false;
    const cell = walkCellOf(g, x, y);
    if (g.blocked[cell]) return false;
    if (comp >= 0 && compOf(cell) !== comp) return false;
    const r = resolveCircle(rt.idx, x, y, PLAYER.RADIUS);
    if (Math.abs(r.x - x) > 1e-6 || Math.abs(r.y - y) > 1e-6) return false;
    for (const t of taken) if (Math.hypot(t.x - x, t.y - y) < PARTY_SPAWN_GAP_PX) return false;
    return true;
  };
  const centre = (x: number, y: number) => {
    const cell = walkCellOf(g, x, y);
    return { x: ((cell % g.cols) + 0.5) * g.cell, y: (Math.floor(cell / g.cols) + 0.5) * g.cell };
  };
  const bearing = Math.max(1, slot) * GOLDEN_ANGLE;
  for (const radius of PARTY_RING_PX) {
    for (let j = 0; j < PARTY_RING_STEPS; j++) {
      const a = bearing + (j % 2 === 1 ? 1 : -1) * Math.ceil(j / 2) * ((2 * Math.PI) / PARTY_RING_STEPS);
      const c = centre(anchor.x + Math.cos(a) * radius, anchor.y + Math.sin(a) * radius);
      const d = Math.hypot(c.x - anchor.x, c.y - anchor.y);
      if (d < PARTY_SPAWN_MIN_PX || d > PARTY_SPAWN_MAX_PX) continue;
      if (clear(c.x, c.y)) return c;
    }
  }
  // A cramped anchor (corridor, building): the nearest free cell centre inside the ring's reach.
  const reach = Math.ceil(PARTY_SPAWN_MAX_PX / g.cell);
  const c0 = Math.floor(anchor.x / g.cell);
  const r0 = Math.floor(anchor.y / g.cell);
  let best: { x: number; y: number } | null = null;
  let bestD = Infinity;
  for (let dr = -reach; dr <= reach; dr++) {
    for (let dc = -reach; dc <= reach; dc++) {
      const col = c0 + dc;
      const row = r0 + dr;
      if (col < 0 || row < 0 || col >= g.cols || row >= g.rows) continue;
      const x = (col + 0.5) * g.cell;
      const y = (row + 0.5) * g.cell;
      const d = Math.hypot(x - anchor.x, y - anchor.y);
      if (d > PARTY_SPAWN_MAX_PX || d >= bestD) continue;
      if (clear(x, y)) {
        best = { x, y };
        bestD = d;
      }
    }
  }
  return best ?? { x: anchor.x, y: anchor.y };
}

// ---------------------------------------------------------------- first raid

/**
 * First raid (JoinTicket.tutorial, first-raid.ts): a normal entry spot (pickEntrySpawn's threat tiers
 * and recent-spot rule) among the quiet ones near an extract (nearExtractSpots of firstRaidSpots) of
 * the spots clear of other raiders, and of those the ones with a lone low-class marauder in reach for
 * the chain's fight (firstRaidTargetSpots). Replaces the old tutorial spawn next to a marauder post,
 * which got 6 of 8 newcomers killed within a minute.
 */
export function pickFirstRaidSpawn(m: Match, rng: Rng, userId: string): SpawnSpot {
  return pickEntrySpawn(m, rng, userId, undefined, (spots) => firstRaidTargetSpots(m, nearExtractSpots(m, firstRaidSpots(m, spots))));
}

/**
 * Of `spots`, those with a lone low-class marauder within FIRST_RAID.LONE_LOW_REACH_PX (first-raid.ts
 * loneLowNear: the chain's first pick); none has one: every spot (the chain falls back to the cheapest
 * marauder). E2E 12.10: two of three newcomers dropped in the north-east corner, where the nearest low
 * posts stood 380+ m off, and were led to a mid-class SMG marauder next to a rifle pair.
 */
export function firstRaidTargetSpots<T extends { x: number; y: number }>(m: Match, spots: readonly T[]): readonly T[] {
  const withTarget = spots.filter((s) => m.firstRaid.loneLowNear(s.x, s.y) !== null);
  return withTarget.length > 0 ? withTarget : spots;
}

/**
 * The quiet entry spots for a first raider: no NPC post (of a squad still standing) and no living NPC
 * within FIRST_RAID.NPC_CLEAR_PX. No quiet spot at all: every spot (the normal entry rules decide).
 */
export function firstRaidSpots<T extends { x: number; y: number }>(m: Match, spots: readonly T[]): readonly T[] {
  const npcs = npcPoints(m);
  const clear2 = FIRST_RAID.NPC_CLEAR_PX ** 2;
  const quiet = spots.filter((s) => npcs.every((q) => (q.x - s.x) ** 2 + (q.y - s.y) ** 2 >= clear2));
  return quiet.length > 0 ? quiet : spots;
}

/**
 * Of `spots`, those with an extract their side may use (extractMask; a map that leaves the side none:
 * every extract) within FIRST_RAID.EXTRACT_NEAR_PX — at least the NEAR_SPOTS_MIN nearest to one (ties
 * at the cut stay in). A map without extracts: every spot.
 */
export function nearExtractSpots<T extends { x: number; y: number; side: MapSide }>(m: Match, spots: readonly T[]): readonly T[] {
  const extracts = m.map.extracts;
  if (extracts.length === 0 || spots.length === 0) return spots;
  const all = (1 << Math.min(8, extracts.length)) - 1;
  const dist = spots.map((s) => {
    const mask = extractMask(m.map, s.side) || all;
    let d = Infinity;
    extracts.forEach((e, i) => {
      if (mask & (1 << i)) d = Math.min(d, Math.hypot(e.x - s.x, e.y - s.y));
    });
    return d;
  });
  const sorted = [...dist].sort((a, b) => a - b);
  const cut = Math.max(FIRST_RAID.EXTRACT_NEAR_PX, sorted[Math.min(FIRST_RAID.NEAR_SPOTS_MIN, sorted.length) - 1]!);
  return spots.filter((_, i) => dist[i]! <= cut);
}

/** Where NPCs are: the posts of marauder squads with a living member, and every living NPC. */
export function npcPoints(m: Match): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  for (const sq of m.npcs.squads) {
    if (sq.retired) continue;
    let alive = false;
    for (const rt of sq.members) {
      if (!rt.pub.alive) continue;
      alive = true;
      out.push(rt.pub);
    }
    if (alive && sq.post) out.push(sq.post);
  }
  return out;
}
