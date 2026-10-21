/**
 * The SPOILS store's grant handler (lib/spoils-pay/grants.ts, reason "store"). Runs once per paid
 * intent, inside the transaction that marks it granted (lib/spoils-pay/ledger.ts runGrant): the
 * product's uniques go to the buyer's stash (origin 'primary_sale', trade lock of STORE.LOCK_RAIDS raids,
 * full durability, an item_events row each; bound only for a `bound` product — none since the 21.10 starter packs), its stacks are added, its
 * cosmetic becomes owned (a pass_unlocks row, source 'store'). No imports from the ledger (it imports
 * this module through grants.ts).
 */
import { sql } from "drizzle-orm";
import { STORE, storeProduct } from "@extract/shared";
import { itemEvents, items } from "../../db/schema";
import type { Tx } from "../inventory/db";
import { addStack } from "../inventory/transition";
import type { GrantIntent } from "../spoils-pay/grants";

export const STORE_REASON = "store";

/** Store intent refId: `<product id>.<request uuid>` (lib/spoils-pay/rules.ts REF_ID_RE). */
export function storeRefId(productId: string, requestId: string): string {
  return `${productId}.${requestId}`;
}

export function productOfRef(refId: string): string | null {
  const i = refId.indexOf(".");
  return i > 0 ? refId.slice(0, i) : null;
}

export async function grantStoreIntent(tx: Tx, intent: GrantIntent): Promise<Record<string, unknown>> {
  const product = storeProduct(productOfRef(intent.refId));
  if (!product) throw new Error(`store: unknown product in ${intent.refId}`);
  const ref = `store:${intent.id}`;
  let itemIds: string[] = [];
  if (product.items?.length) {
    const rows = await tx
      .insert(items)
      .values(
        product.items.map((it) => ({
          defId: it.def,
          rarity: it.rarity,
          durability: 100,
          maxDurability: 100,
          state: "in_stash" as const,
          ownerId: intent.userId,
          origin: "primary_sale" as const,
          lockRaids: STORE.LOCK_RAIDS,
          bound: product.bound === true,
        })),
      )
      .returning({ id: items.id });
    itemIds = rows.map((r) => r.id);
    await tx.insert(itemEvents).values(itemIds.map((id) => ({ itemId: id, toState: "in_stash" as const, toOwner: intent.userId, reason: "grant", refId: ref })));
  }
  for (const s of product.stacks ?? []) await addStack(tx, intent.userId, s.def, s.qty);
  if (product.cosmetic) {
    await tx.execute(sql`
      insert into pass_unlocks (user_id, reward_id, source) values (${intent.userId}, ${product.cosmetic}, 'store')
      on conflict (user_id, reward_id) do nothing`);
  }
  return { product: product.id, itemIds, ...(product.cosmetic ? { cosmetic: product.cosmetic } : {}) };
}
