/**
 * Tier colours (TIER_COLORS, HW §12.2): one table for the raid map and its zone toast, the drop intro and the
 * lobby / raid world map (lib/lobby/world-map.ts TIER_CSS). Loot tier 0 is the grey of tier-less ground.
 * No Pixi here: the lobby bundle imports it.
 */
import type { LootTier } from "@extract/shared";

export const TIER_COLORS: Readonly<Record<LootTier, number>> = {
  0: 0xc9ced6,
  1: 0x8ce99a,
  2: 0xffd43b,
  3: 0xff922b,
  4: 0xff6b6b,
};

/** A TIER_COLORS entry as CSS (`#8ce99a`). */
export function tierCss(tier: LootTier): string {
  return `#${TIER_COLORS[tier].toString(16).padStart(6, "0")}`;
}
