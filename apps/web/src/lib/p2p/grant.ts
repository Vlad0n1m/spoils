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
import { journalUnits, unitKeys } from "../world/resource-journal";

export const P2P_REASON = "p2p";
/** WP-10: a resource lot of the market (lib/p2p/resource-lots.ts), the same rails; handled by grantResourceLot. */
export const P2P_RES_REASON = "p2p_res";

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

/**
 * The grant of a paid `p2p_res` intent (lib/spoils-pay/grants.ts; inside runGrant's transaction, once): the lot's units
 * move to the buyer's stash with clean = false, the lot is sold. The lot must still be reserved by this very intent and
 * every one of its units still listed by the seller — anything else throws (the intent stays paid with grant_error).
 */
export async function grantResourceLot(tx: Tx, intent: GrantIntent): Promise<Record<string, unknown>> {
  const listingId = listingOfRef(intent.refId);
  if (!listingId) throw new Error(`p2p_res: bad ref ${intent.refId}`);
  const r = await tx.execute<{ id: string; seller_id: string; units: number; status: string; intent_id: string | null; reserved_by: string | null }>(sql`
    select id::text as id, seller_id::text as seller_id, units, status, intent_id::text as intent_id, reserved_by::text as reserved_by
    from resource_listings where id = ${listingId}::uuid for update`);
  const l = r.rows[0];
  if (!l) throw new Error("p2p_res: lot not found");
  if (l.status !== "active") throw new Error(`p2p_res: lot is ${l.status}`);
  if (l.intent_id !== intent.id.toLowerCase() || l.reserved_by !== intent.userId.toLowerCase()) throw new Error("p2p_res: lot is not reserved by this payment");
  const up = await tx.execute<{ event_id: string; seq: number }>(sql`
    update resource_units set state = 'in_stash', owner = ${intent.userId}::uuid, listing_id = null, clean = false, updated_at = now()
    where listing_id = ${l.id}::uuid and state = 'listed' and owner = ${l.seller_id}::uuid
    returning event_id::text as event_id, seq`);
  if (up.rows.length !== Number(l.units)) throw new Error(`p2p_res: ${up.rows.length} of ${l.units} units still listed`);
  await journalUnits(tx, unitKeys(up.rows), { reason: "buy", from: "listed", to: "in_stash", userId: intent.userId, ref: l.id }, new Date());
  await tx.execute(sql`update resource_listings set status = 'sold', buyer_id = ${intent.userId}::uuid, closed_at = now() where id = ${l.id}::uuid`);
  return { listingId: l.id, units: Number(l.units), sellerId: l.seller_id };
}
