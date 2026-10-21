/**
 * CR lots of the player market (pivot 21.10, docs/SPOILS_ECONOMY_V2.md «Рынок»): a lot priced in CR is bought at once,
 * inside one DB transaction, on the CR ledger (lib/economy/ledger.ts credit — idempotent per (user, reason, ref)):
 *   the buyer pays the price (`market_buy`, ref = the lot id), the seller receives the price minus the market fee
 *   (`market_sale`, ref = the lot id); the fee (crMarketFee, MARKET.FEE_BPS) is a sink — nobody receives it.
 * No wallets, no reservation, no SPOILS: CR never converts to money (economy rules). The callers (market.ts for gear,
 * resource-lots.ts for resources) lock the lot, move what it holds and close it in the same transaction.
 */
import { MARKET, crMarketFee } from "@extract/shared";
import type { Tx } from "../inventory/db";
import { credit } from "../economy/ledger";

/** A CR price is a whole number of CR in 1…MARKET.CR_PRICE_MAX. */
export function isCrPrice(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= MARKET.CR_PRICE_MAX;
}

export type CrSettle = { ok: true; buyerCredits: number; sellerGets: number; fee: number } | { ok: false; code: "no_credits" };

/**
 * Moves the CR of a sold lot (module doc). Run inside the transaction that holds the lot's row lock; a refusal
 * (`no_credits`) writes nothing — the caller aborts the transaction.
 */
export async function settleCrLot(tx: Tx, i: { buyerId: string; sellerId: string; price: number; lotId: string }): Promise<CrSettle> {
  const fee = crMarketFee(i.price);
  const paid = await credit(tx, i.buyerId, -i.price, "market_buy", i.lotId);
  if (!paid.ok) return { ok: false, code: "no_credits" };
  const got = await credit(tx, i.sellerId, i.price - fee, "market_sale", i.lotId);
  if (!got.ok) throw new Error(`p2p cr: the seller's credit failed (${got.code})`);
  return { ok: true, buyerCredits: paid.balance, sellerGets: i.price - fee, fee };
}
