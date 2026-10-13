/**
 * The player market's grant handler (lib/spoils-pay/grants.ts, reason "p2p"): the buyer paid the
 * seller (95 %) and the fee (5 %, 50/50 owner / pool) in one verified transaction; this moves the lot's
 * item to the buyer's stash and closes the lot as sold — once (it runs inside runGrant's transaction,
 * after the intent's row lock and status guard). The lot must still be reserved by this very intent;
 * anything else throws, so the intent stays `paid` with grant_error for the admin (money on record,
 * nothing moved twice). No imports from the ledger (it imports this module through grants.ts).
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../inventory/db";
import { applyMove, isUuid, lockItem } from "../inventory/transition";
import type { GrantIntent } from "../spoils-pay/grants";

export const P2P_REASON = "p2p";

/** P2P intent refId: `<lot id>.<reserve_n>` (one per reservation of the lot). */
export function p2pRefId(listingId: string, n: number): string {
  return `${listingId}.${n}`;
}

export function listingOfRef(refId: string): string | null {
  const id = refId.split(".")[0] ?? "";
  return isUuid(id) ? id : null;
}

export async function grantP2pIntent(tx: Tx, intent: GrantIntent): Promise<Record<string, unknown>> {
  const listingId = listingOfRef(intent.refId);
  if (!listingId) throw new Error(`p2p: bad ref ${intent.refId}`);
  const r = await tx.execute<{ id: string; item_id: string; seller_id: string; status: string; intent_id: string | null; reserved_by: string | null }>(
    sql`select id, item_id, seller_id, status, intent_id, reserved_by from spoils_listings where id = ${listingId} for update`,
  );
  const l = r.rows[0];
  if (!l) throw new Error("p2p: lot not found");
  if (l.status !== "active") throw new Error(`p2p: lot is ${l.status}`);
  if (l.intent_id !== intent.id || l.reserved_by !== intent.userId) throw new Error("p2p: lot is not reserved by this payment");
  const it = await lockItem(tx, l.item_id);
  if (!it || it.state !== "listed" || it.ownerId !== l.seller_id) throw new Error("p2p: lot item is not listed by the seller");
  await applyMove(tx, it, { state: "in_stash", ownerId: intent.userId, matchId: null, loadoutId: null }, { reason: "p2p_buy", refId: l.id });
  await tx.execute(sql`update spoils_listings set status = 'sold', buyer_id = ${intent.userId}, closed_at = now() where id = ${l.id}`);
  return { listingId: l.id, itemId: it.id, sellerId: l.seller_id };
}
