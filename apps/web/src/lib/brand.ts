const NAME = "SPOILS";

/**
 * Product naming in one place (WORLD v6 D28). Neutral global brand: the game is SPOILS, its one
 * always-live map is The Outskirts. Change the name here, not in components.
 * One product on every platform (spoils.gg, Android, iDos Games): no edition labels.
 */
export const BRAND = {
  name: NAME,
  mapName: "The Outskirts",
} as const;

/**
 * Places of The Outskirts (map v3, MAP_GEN_VERSION 5) for copy outside the game (news, store
 * pages, the lobby). Neutral names, no regional motifs. The generator's zone names
 * (packages/shared map/steppe.ts STEPPE_ZONES) are the source of truth; brand.test.ts keeps this
 * list equal to them.
 */
export const PLACE_NAMES = [
  "Dawnfield",
  "Red Barn Farm",
  "Summer Cabins",
  "Fuel Stop",
  "Sawmill",
  "Grain Elevator",
  "Rail Depot",
  "Bridge Checkpoint",
  "Radar Base",
  "Quarry",
  // New in map v2 (map v3 cut its Pump Station, Ranger Station and Truck Stop).
  "Millbrook",
  "Relay Hill",
] as const;
