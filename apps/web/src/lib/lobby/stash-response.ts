import type { MarketConfigDto, StashDto, StashMoneyDto, StashResponse } from "./api-types";

/**
 * Body of GET /api/stash. `money` (market wallet, market rules) is null in the iDos edition (no wallet,
 * docs/IDOS_EDITION.md §3.5): the wallet is then left out entirely, not sent as zero, so nothing in the
 * edition can show or act on it. The player market's rules (`market`) are still sent there.
 */
export function stashResponse(
  stash: StashDto,
  autosellMult: number,
  money: StashMoneyDto | null,
  market: MarketConfigDto | null = null,
): StashResponse {
  if (money) return { ...stash, ...money, autosellMult };
  return market ? { ...stash, market, autosellMult } : { ...stash, autosellMult };
}

/** Whether a /api/stash body carries the wallet fields (main build) — false in the iDos edition. */
export function hasStashMoney<T extends Partial<StashMoneyDto>>(s: T): s is T & StashMoneyDto {
  return typeof s.balance === "string" && s.market !== undefined;
}

/** Whether a /api/stash body carries the player market's rules (both builds; absent only in old bodies). */
export function hasStashMarket<T extends Partial<StashMoneyDto>>(s: T): s is T & Pick<StashMoneyDto, "market"> {
  return s.market !== undefined;
}
