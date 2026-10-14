/**
 * Loot v2 placement (docs/HEX_WORLD.md §10.5; WP-3): where a budget mint of the room goes. The file
 * was the lost pool's placement (WORLD v6 D18); the mechanism stays, the items now come from the
 * room's tradable budget (sim/mint.ts) and nothing is released by the web any more.
 *
 * Targets, each at least BUDGET.PLACE_CLEAR_PX from every living human:
 * - untouched static containers without a placed mint this cycle (never a hot-zone / late refill,
 *   never behind a gate that is still locked), weight BUDGET.TARGET_WEIGHT[kind] × (zone tier + 1)²,
 *   × TARGET_LOCKED_MULT in a locked room whose gate is open, × TARGET_BOSS_MULT within
 *   TARGET_BOSS_PX of the living event boss;
 * - living marauders of T3/T4 POI posts (NPC_CARRIER) holding fewer than MAX_PER_NPC placed items,
 *   weight npcCarrierWeight(post tier);
 * - the map's loot spots of tier ≥ LOOT_SPOT_MIN_TIER (HW §10.5 "точки лута T2+ — 0,5"), one budget mint per spot
 *   per cycle, never inside a room whose gate is still locked: weight BUDGET.TARGET_LOOT_SPOT × (tier + 1)²
 *   (× TARGET_BOSS_MULT near the living event boss), the item lies on the floor (map floor loot: it never expires).
 * No target → the caller retries every BUDGET.RETRY_MS. Draws come from mulberry32(lootSeed ^ n), so
 * placement never disturbs the match rng. A container mint nobody opened for BUDGET.REPLACE_AFTER_MS
 * moves to a new target by the same rule (MintSystem.replace; containers.withdrawMinted).
 *
 * Why no still-locked room (WP-3 world harness, seeds 1–8): the locked rooms' containers held a
 * third of the placement weight (×4) and were never opened without a key, so most budget mints
 * placed there were left at the wipe and the room's M never reached the regulator.
 */

import {
  BUDGET,
  CONTAINER_STATE,
  NPC_CARRIER,
  mulberry32,
  npcCarrierEligible,
  npcCarrierWeight,
  type ItemLike,
} from "@extract/shared";
import { stow } from "./boss.js";
import type { Match } from "./match.js";
import type { PlayerRuntime } from "./types.js";

/** FNV-1a of a string (placement rng stream per uid). */
export function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** One placement candidate. */
export interface MintTarget {
  x: number;
  y: number;
  weight: number;
  /** MapData.containers index, or -1 for a carrier or a loot spot. */
  container: number;
  npc: PlayerRuntime | null;
  /** MapData.lootSpots index of a floor placement, else -1 (absent on older callers: -1). */
  spot?: number;
  /** Zone tier of the container / the carrier's post / the loot spot (the mint table: mintTableTier). */
  tier: number;
}

/** Loot spots below this tier never get a budget mint (HW §10.5: T2+). */
export const LOOT_SPOT_MIN_TIER = 2;

/** × TARGET_BOSS_MULT within TARGET_BOSS_PX of the living event boss's spot. */
function bossMult(m: Match, x: number, y: number): number {
  const boss = m.eventBoss();
  const at = boss?.pub.alive ? m.eventBossSpot : null;
  const b = BUDGET;
  return at && (at.x - x) ** 2 + (at.y - y) ** 2 <= b.TARGET_BOSS_PX * b.TARGET_BOSS_PX ? b.TARGET_BOSS_MULT : 1;
}

/** Placement weight of loot spot `i` (BUDGET.TARGET_LOOT_SPOT × (tier + 1)² × near the boss). */
export function lootSpotTargetWeight(m: Match, i: number): number {
  const spot = m.map.lootSpots[i]!;
  return BUDGET.TARGET_LOOT_SPOT * (spot.tier + 1) * (spot.tier + 1) * bossMult(m, spot.x, spot.y);
}

/** Placement weight of container `idx` (BUDGET.TARGET_WEIGHT × (tier + 1)² × locked × near the boss). */
export function containerTargetWeight(m: Match, idx: number): number {
  const spot = m.map.containers[idx]!;
  const b = BUDGET;
  let w = b.TARGET_WEIGHT[spot.kind] * (spot.tier + 1) * (spot.tier + 1);
  if (m.objectives.strongroomOf(idx)) w *= b.TARGET_LOCKED_MULT;
  return w * bossMult(m, spot.x, spot.y);
}

/**
 * Valid targets now. `minHumanPx` > 0 drops every candidate within that distance of a living human
 * (BUDGET.PLACE_CLEAR_PX for a placement, 0 for the count the web is told).
 */
export function mintCandidates(m: Match, minHumanPx: number): MintTarget[] {
  const humans: Array<{ x: number; y: number }> = [];
  if (minHumanPx > 0) for (const rt of m.allRuntimes()) if (!rt.isNpc && rt.pub.alive) humans.push(rt.pub);
  const far = (x: number, y: number) => humans.every((h) => (h.x - x) ** 2 + (h.y - y) ** 2 >= minHumanPx * minHumanPx);
  const out: MintTarget[] = [];
  m.map.containers.forEach((spot, idx) => {
    if (!m.containers.mintTargetOk(idx) || m.objectives.containerLocked(idx) || !far(spot.x, spot.y)) return;
    out.push({ x: spot.x, y: spot.y, weight: containerTargetWeight(m, idx), container: idx, npc: null, spot: -1, tier: spot.tier });
  });
  if (m.mint.enabled) {
    m.map.lootSpots.forEach((spot, i) => {
      if (spot.tier < LOOT_SPOT_MIN_TIER || m.mint.lootSpotUsed(i) || !far(spot.x, spot.y)) return;
      if (m.objectives.pointLocked(spot.x, spot.y)) return;
      out.push({ x: spot.x, y: spot.y, weight: lootSpotTargetWeight(m, i), container: -1, npc: null, spot: i, tier: spot.tier });
    });
  }
  for (const sq of m.npcs.squads) {
    const post = sq.post;
    if (sq.type !== "marauder" || !post || post.kind === "road" || !npcCarrierEligible(post.tier)) continue;
    for (const rt of sq.members) {
      if (!rt.pub.alive || !far(rt.pub.x, rt.pub.y)) continue;
      let carried = 0;
      for (const it of rt.self.slots.values()) if (it.uid && m.mint.placedOn(it.uid)) carried++;
      if (carried >= NPC_CARRIER.MAX_PER_NPC) continue;
      out.push({ x: rt.pub.x, y: rt.pub.y, weight: npcCarrierWeight(post.tier), container: -1, npc: rt, spot: -1, tier: post.tier });
    }
  }
  return out;
}

/** Valid targets on the map now, without the human-distance rule (EntryRequest.targets, kept for older webs). */
export function mintTargetCount(m: Match): number {
  return mintCandidates(m, 0).length;
}

/** A weighted pick among `cands` (one draw of `rng`), or null when there is none. */
export function pickTarget(cands: readonly MintTarget[], rng: () => number): MintTarget | null {
  if (cands.length === 0) return null;
  const total = cands.reduce((s, c) => s + c.weight, 0);
  let roll = rng() * total;
  for (const c of cands) {
    roll -= c.weight;
    if (roll <= 0) return c;
  }
  return cands[cands.length - 1]!;
}

/**
 * Put a registered mint into `t` (a container rolls it in on first open; a carrier stows it; a loot spot gets it
 * on the floor). False when it no longer fits.
 */
export function placeInto(m: Match, t: MintTarget, it: ItemLike): boolean {
  if (t.npc) return t.npc.pub.alive && stow(t.npc, it);
  if ((t.spot ?? -1) >= 0) return m.mint.placeOnSpot(t.spot!, it);
  if (m.containers.stateOf(t.container) !== CONTAINER_STATE.UNTOUCHED || !m.containers.mintTargetOk(t.container)) return false;
  m.containers.placeMinted(t.container, it);
  return true;
}

/** The placement stream of mint `n` of this room. */
export function placeRng(m: Match, n: number): () => number {
  return mulberry32((m.lootSeed ^ Math.imul(n + 1, 0x9e3779b1)) >>> 0);
}
