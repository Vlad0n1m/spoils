/**
 * "The Outskirts" template, MAP_GEN_VERSION 5 (map v3), written in BLOCK units on a 20-block map.
 * Coordinates are fractions of a block; the generator multiplies by WORLD.BLOCK and rounds to
 * integers.
 *
 * Map v3 (owner 11.10: "less running, a bit tighter") shrinks the 28-block map v2 to 20 blocks
 * (≈ 51 % of the area). Places sit in a core about 2.3 blocks in from every edge, so the spawn band
 * along the edges stays clear of every garrison (spawns keep POI_GARRISON.SPAWN_CLEAR_PX from POI
 * buildings, spots.ts); the big places shrink with the map (Dawnfield, Millbrook, the Summer Cabins,
 * the Grain Elevator and the Radar Base keep 35–65 % of their buildings, the Rail Depot four of
 * five) so the loot per km² of every tier stays at the 24-block layout's (balanceTiers). Three map
 * v2 places are cut to make that budget: the Pump Station, the Ranger Station and the Truck Stop.
 *
 * Geography: a N–S river at x ≈ 12.6–13.2 splits the map; the east bank (Radar Base, Relay Hill,
 * Bridge Checkpoint, Quarry) is the high-risk side. Exactly three crossings: the ford (north,
 * SHALLOW 0.6× speed), the highway bridge (centre, watched by the Checkpoint) and the rail bridge
 * (south).
 */

import type { BossKind, LootTier, MapSide, Road, ZoneKind } from "./types.js";

export interface ZoneTemplate {
  id: string;
  name: string;
  kind: ZoneKind;
  tier: LootTier;
  /** [x, y, w, h] in blocks. */
  rect: readonly [number, number, number, number];
  boss?: BossKind;
}

export const STEPPE_ZONES: readonly ZoneTemplate[] = [
  { id: "zarya", name: "Dawnfield", kind: "village", tier: 2, rect: [2.3, 2.3, 4.4, 2.9] },
  { id: "kolkhoz", name: "Red Barn Farm", kind: "farm", tier: 2, rect: [2.4, 5.9, 2.9, 2.5] },
  { id: "dachas", name: "Summer Cabins", kind: "village", tier: 1, rect: [2.4, 12.3, 3.0, 3.1] },
  { id: "fuel", name: "Fuel Stop", kind: "gas", tier: 1, rect: [7.4, 10.5, 2.4, 2.2] },
  { id: "sawmill", name: "Sawmill", kind: "lumber", tier: 2, rect: [7.6, 2.0, 3.8, 2.6] },
  { id: "elevator", name: "Grain Elevator", kind: "industrial", tier: 3, rect: [7.0, 5.6, 4.2, 3.6], boss: "foreman" },
  { id: "depot", name: "Rail Depot", kind: "rail", tier: 2, rect: [6.2, 13.4, 5.0, 4.3], boss: "warden" },
  { id: "checkpoint", name: "Bridge Checkpoint", kind: "checkpoint", tier: 2, rect: [13.6, 9.2, 2.2, 2.0] },
  { id: "radar", name: "Radar Base", kind: "military", tier: 4, rect: [13.9, 2.3, 3.8, 3.8], boss: "commander" },
  { id: "quarry", name: "Quarry", kind: "quarry", tier: 2, rect: [14.4, 12.2, 3.2, 3.2] },
  { id: "millbrook", name: "Millbrook", kind: "village", tier: 2, rect: [3.2, 8.9, 3.6, 3.0] },
  { id: "relay", name: "Relay Hill", kind: "military", tier: 3, rect: [15.4, 6.8, 2.4, 2.2] },
];

export interface RoadTemplate {
  id: string;
  kind: Road["kind"];
  /** Band width in px (not scaled with BLOCK: a road is as wide as a car, not as a block). */
  width: number;
  /** [x, y] pairs in blocks. */
  pts: ReadonlyArray<readonly [number, number]>;
}

export const STEPPE_ROADS: readonly RoadTemplate[] = [
  // Highway: W edge → Millbrook main street → Fuel Stop → under the Elevator → bridge → Checkpoint →
  // E edge. Straight over the river so the bridge band (STEPPE_CROSSINGS[1]) holds it.
  { id: "highway", kind: "asphalt", width: 256, pts: [[0, 10.6], [2.6, 10.4], [7.0, 10.4], [9.2, 10.9], [11.4, 10.2], [14.6, 10.2], [20, 10.5]] },
  // N–S road: N edge → Dawnfield → past the farm → Millbrook crossroads → Rail Depot → S edge.
  // Straight through Dawnfield: frontageLots lines the lots up on the road's x at each row.
  { id: "ns", kind: "dirt", width: 160, pts: [[4.4, 0], [4.4, 5.4], [5.8, 5.7], [6.2, 8.6], [5.0, 10.4], [5.2, 12.0], [6.8, 14.2], [7.4, 20]] },
  // Sawmill spur: leaves the N–S road north of Dawnfield, crosses the sawmill yard and runs on to N2.
  { id: "sawmill", kind: "dirt", width: 160, pts: [[4.4, 2.0], [6.6, 1.9], [8.4, 2.5], [9.3, 1.6], [9.6, 0]] },
  // Ford trail: Dawnfield → ford → Radar Base west gate.
  { id: "ford", kind: "dirt", width: 128, pts: [[6.8, 4.9], [9.0, 4.8], [11.0, 4.8], [14.2, 4.8], [14.6, 4.4]] },
  // Radar spur: Checkpoint → past Relay Hill → Radar Base south gate.
  { id: "radar", kind: "dirt", width: 160, pts: [[14.7, 10.2], [14.6, 8.2], [15.0, 6.9], [15.3, 5.9]] },
  // Relay Hill gate road.
  { id: "relay", kind: "dirt", width: 128, pts: [[14.62, 8.0], [16.4, 8.0]] },
  // Quarry spur.
  { id: "quarry", kind: "dirt", width: 160, pts: [[14.8, 10.25], [15.6, 11.8], [16.0, 13.4]] },
  // Dacha spur: straight N–S through the Summer Cabins (lots line up on it like in Dawnfield).
  { id: "dacha", kind: "dirt", width: 160, pts: [[5.2, 12.0], [3.5, 12.25], [3.5, 15.4]] },
  // Rail main line W–E (rail bridge at x ≈ 12.8).
  { id: "rail", kind: "rail", width: 128, pts: [[0, 15.6], [20, 15.6]] },
  // Depot side tracks (wagon rows).
  { id: "track-n", kind: "rail", width: 128, pts: [[6.5, 14.85], [11.0, 14.85]] },
  { id: "track-s", kind: "rail", width: 128, pts: [[6.5, 16.35], [11.0, 16.35]] },
];

/** River centre line in blocks; ~420 px wide deep water (MOVE-only: you can shoot and see across). */
export const STEPPE_RIVER: ReadonlyArray<readonly [number, number]> = [
  [12.9, 0], [12.6, 4.4], [13.2, 9.8], [12.7, 14.4], [13.2, 20],
];
export const RIVER_HALF_WIDTH = 210;
/** Muddy bank painted as DIRT around the water. */
export const RIVER_BANK = 96;

export interface CrossingTemplate {
  name: string;
  /** Centre y of the horizontal band, in blocks. */
  y: number;
  /** Band height in px; every WATER cell inside becomes BRIDGE / SHALLOW. */
  height: number;
  kind: "bridge" | "ford";
}

export const STEPPE_CROSSINGS: readonly CrossingTemplate[] = [
  { name: "Ford", y: 4.8, height: 384, kind: "ford" },
  { name: "Highway Bridge", y: 10.2, height: 256, kind: "bridge" },
  { name: "Rail Bridge", y: 15.6, height: 256, kind: "bridge" },
];

export interface ExtractTemplate {
  id: string;
  name: string;
  side: MapSide;
  /** [x, y] in blocks. */
  at: readonly [number, number];
  closesAtMs?: number;
}

/**
 * 8 always-open extracts, 2 per side (critique: paid/switch/timed are cut). Order is the bit order
 * of extractMask. N2 and S2 close early (memo §6); every side keeps an always-open option among
 * its allowed extracts.
 */
export const STEPPE_EXTRACTS: readonly ExtractTemplate[] = [
  { id: "N1", name: "Pine Trail", side: 0, at: [4.4, 0.42] },
  { id: "N2", name: "Sawmill Road", side: 0, at: [9.6, 0.42], closesAtMs: 25 * 60_000 },
  { id: "E1", name: "Radar Gate", side: 1, at: [19.58, 6.4] },
  { id: "E2", name: "Quarry Truck", side: 1, at: [19.58, 13.8] },
  { id: "S1", name: "Rail Tunnel", side: 2, at: [7.4, 19.58] },
  { id: "S2", name: "Southern Ford", side: 2, at: [17.0, 19.58], closesAtMs: 25 * 60_000 },
  { id: "W1", name: "Highway West", side: 3, at: [0.42, 10.6] },
  { id: "W2", name: "Cabin Fence", side: 3, at: [0.42, 14.2] },
];

export const EXTRACT_RADIUS = 150;

/**
 * Boss spawn chance per match (loot economy v4; BossSpot.chance, BOSSES[kind].spawnChance). Bosses
 * are not part of mapHash, so these never change the layout.
 */
export const BOSS_CHANCE: Readonly<Record<BossKind, number>> = { foreman: 0.8, commander: 0.7, warden: 0.6 };

/** Guard posts per boss (= BOSSES[kind].guards.length; the Commander's third post is the watch post). */
export const BOSS_GUARD_COUNT: Readonly<Record<BossKind, number>> = { foreman: 2, commander: 3, warden: 2 };

/** Building archetypes a boss prefers for its room, in order (placeBosses). */
export const BOSS_BUILDING_PREFS: Readonly<Record<BossKind, readonly ("office" | "warehouse" | "bunker" | "barracks")[]>> = {
  foreman: ["office", "warehouse"],
  commander: ["office", "bunker", "barracks"],
  warden: ["warehouse"],
};

/**
 * Marauder squads of the map v2 places (NPC MODEL v5 posts). NPC_CAMPS (npc.ts) keys squads by
 * zone id and only knows the ten places of the 24-block layout; a zone it does not list takes its
 * row here, else CAMP_BY_TIER. Sized by POI tier like the existing camps: T2 two squads, T3 one big
 * one. Alpha softening (2026-10): chances here and in CAMP_BY_TIER are the old ones × 0.75.
 */
export const ZONE_CAMPS: Readonly<Record<string, { squads: number; size: readonly [number, number]; chance: number }>> = {
  millbrook: { squads: 2, size: [1, 3], chance: 0.525 },
  // One squad: T3 marauders also carry pool uniques (NPC_CARRIER), and a second squad would grow
  // the carriers' share of the pool release past the containers' (+30 % carriers vs +36 % T3/T4 boxes).
  relay: { squads: 1, size: [2, 3], chance: 0.6375 },
};

/** Default squads by tier for a zone in neither NPC_CAMPS nor ZONE_CAMPS. */
export const CAMP_BY_TIER: Readonly<Record<LootTier, { squads: number; size: readonly [number, number]; chance: number }>> = {
  0: { squads: 0, size: [1, 2], chance: 0.375 },
  1: { squads: 1, size: [1, 2], chance: 0.45 },
  2: { squads: 2, size: [1, 3], chance: 0.525 },
  3: { squads: 2, size: [2, 3], chance: 0.6375 },
  4: { squads: 1, size: [2, 3], chance: 0.75 },
};
