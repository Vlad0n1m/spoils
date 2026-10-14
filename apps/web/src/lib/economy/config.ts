import { MARKET } from "@extract/shared";

/**
 * Demo economy rules (critique "Live vs demo economy mode"): for the jury window the market opens at
 * level 1. Driven by ECONOMY_DEMO_RULES=1 so production keeps the memo's values without a code change.
 * (Loot v2 removed the giveaway / starter kit and its trade lock.)
 */
export function isDemoEconomyRules(): boolean {
  return process.env.ECONOMY_DEMO_RULES === "1";
}

/** Minimum level to list on the player market (lib/p2p). */
export function sellUnlockLevel(): number {
  return isDemoEconomyRules() ? 1 : MARKET.SELL_UNLOCK_LEVEL;
}
