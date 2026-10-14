/**
 * The stake of a raider on this room (docs/HEX_WORLD.md §10.2, loot v2 WP-3): Σ RV × durability% of
 * the equipped gear — the weapons in w1 / w2, the armor, the backpack — that is not bound, not the
 * FREE kit and not worn below STAKE.MIN_DUR (shared stakeCentsOf). Backpack contents never count;
 * guests and the free kit have 0. One function for the budget's credited arrivals and the class of a
 * find (sim/mint.ts); the web uses the same stakeCentsOf on DB rows.
 *
 * Bound in a raid: a loadout entry the web marked bound (LoadoutSnapshot entry `bound`), a find of
 * class "worn" (sim/mint.ts MintInfo.cls) and a first raider's crate item (always bound on the web).
 */

import { stakeCentsOf, stakeItemsOf, type ItemLike } from "@extract/shared";
import type { Match } from "./match.js";
import type { PlayerRuntime } from "./types.js";

/** Is `it` bound for the stake (see the module comment)? Items without a uid are FREE or fungible. */
export function boundInRaid(m: Match, it: ItemLike): boolean {
  if (!it.uid) return false;
  if (m.boundUids.has(it.uid)) return true;
  const origin = m.ledger.known.get(it.uid)?.origin;
  if (origin === "first_raid" || origin === "field") return true;
  if (origin === "mint") return m.mint.info.get(it.uid)?.cls === "worn";
  return false;
}

/** The runtime's stake now, in cents (0 for NPCs and guests). */
export function stakeCentsOfRuntime(m: Match, rt: PlayerRuntime): number {
  if (rt.isNpc || rt.guest) return 0;
  return stakeCentsOf(stakeItemsOf(rt.self.slots, (it) => boundInRaid(m, it), true));
}
