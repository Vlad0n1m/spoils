import { sql } from "drizzle-orm";
import { CONSUMABLES_CR, cosmeticDef, repairQuote, type ConsumableId } from "@extract/shared";
import { itemEvents } from "../../db/schema";
import { credit } from "../economy/ledger";
import type { Db } from "../inventory/db";
import { addStack, isUuid, lockItem } from "../inventory/transition";

/** Packs per purchase: enough for a full backpack of ammo, small enough that a misclick is cheap. */
export const MAX_PACKS = 20;

export function isConsumableId(v: string): v is ConsumableId {
  return Object.prototype.hasOwnProperty.call(CONSUMABLES_CR, v);
}

export type JunkerBuyResult =
  | { ok: true; applied: boolean; credits: number; qty: number; def: ConsumableId }
  | { ok: false; code: "bad_item" | "bad_qty" | "insufficient_credits" | "no_user" | "bad_request" };

/**
 * Junker shop (critique cut 2: consumables only). Debits CR and adds the stack in one
 * transaction. `requestId` is the client's idempotency key: the credit ledger is
 * UNIQUE(user, "consumables", ref), so a double-submitted click charges and delivers once.
 */
export async function buyConsumables(
  db: Db,
  userId: string,
  def: string,
  packs: number,
  requestId: string,
): Promise<JunkerBuyResult> {
  if (!isConsumableId(def)) return { ok: false, code: "bad_item" };
  if (!Number.isInteger(packs) || packs < 1 || packs > MAX_PACKS) return { ok: false, code: "bad_qty" };
  if (!isUuid(requestId)) return { ok: false, code: "bad_request" };
  const offer = CONSUMABLES_CR[def];
  return db.transaction(async (tx) => {
    const c = await credit(tx, userId, -offer.cr * packs, "consumables", `junker:${requestId}`);
    if (!c.ok) return { ok: false, code: c.code } as const;
    if (c.applied) await addStack(tx, userId, def, offer.qty * packs);
    const s = await tx.execute<{ qty: number }>(
      sql`select qty from stash_stacks where user_id = ${userId} and def_id = ${def}`,
    );
    return { ok: true, applied: c.applied, credits: c.balance, qty: Number(s.rows[0]?.qty ?? 0), def } as const;
  });
}

export type RepairCode = "bad_request" | "not_found" | "not_in_stash" | "worn" | "full" | "insufficient_credits" | "no_user";
export type RepairResult =
  | { ok: true; applied: boolean; credits: number; itemId: string; durability: number; maxDurability: number; bound: boolean; cr: number }
  | { ok: false; code: RepairCode };

/**
 * Repair at the trader (loot v2, HW §10.12): restores a stash unique to its maximum for CR
 * (repairQuote: ITEM_SINKS.REPAIR_CR_PER_POINT by kind and rarity / level), the maximum drops by
 * REPAIR_MAX_DECAY of what was restored, and a tradable item becomes BOUND ("Repairing makes this item
 * yours only"): the "buy worn → repair for CR → sell" arbitrage is closed. A Worn find (mint_class
 * 'worn') is never repaired. `requestId` is the idempotency key (credit ledger UNIQUE(user, "repair",
 * ref)): a double click charges and repairs once; the replay answers the item as it is.
 */
export async function repairItem(db: Db, userId: string, itemId: string, requestId: string): Promise<RepairResult> {
  if (!isUuid(requestId) || !isUuid(itemId)) return { ok: false, code: "bad_request" };
  return db.transaction(async (tx) => {
    const it = await lockItem(tx, itemId);
    if (!it || it.ownerId !== userId) return { ok: false, code: "not_found" } as const;
    const mc = await tx.execute<{ mint_class: string | null }>(sql`select mint_class from items where id = ${itemId}`);
    const ref = `repair:${requestId}`;
    const done = await tx.execute<{ n: number }>(sql`select count(*)::int as n from credit_ledger where user_id = ${userId} and reason = 'repair' and ref_id = ${ref}`);
    if (Number(done.rows[0]?.n ?? 0) > 0) {
      const bal = await tx.execute<{ credits: string }>(sql`select credits from users where id = ${userId}`);
      return { ok: true, applied: false, credits: Number(bal.rows[0]?.credits ?? 0), itemId, durability: it.durability, maxDurability: it.maxDurability, bound: it.bound, cr: 0 } as const;
    }
    if (it.state !== "in_stash") return { ok: false, code: "not_in_stash" } as const;
    if (mc.rows[0]?.mint_class === "worn") return { ok: false, code: "worn" } as const;
    const q = repairQuote(it.defId, it.rarity, it.durability, it.maxDurability);
    if (!q) return { ok: false, code: "full" } as const;
    const c = await credit(tx, userId, -q.cr, "repair", ref);
    if (!c.ok) return { ok: false, code: c.code } as const;
    const max = Math.max(0, q.maxAfter);
    await tx.execute(sql`
      update items set durability = ${max}, max_durability = ${max}, bound = true, version = version + 1, updated_at = now()
      where id = ${itemId}`);
    await tx.insert(itemEvents).values({
      itemId, fromState: "in_stash", toState: "in_stash", fromOwner: userId, toOwner: userId, reason: "repair", refId: ref, durability: max,
    });
    return { ok: true, applied: true, credits: c.balance, itemId, durability: max, maxDurability: max, bound: true, cr: q.cr } as const;
  });
}

export type CosmeticBuyResult =
  | { ok: true; applied: boolean; credits: number; id: string }
  | { ok: false; code: "bad_item" | "owned" | "insufficient_credits" | "no_user" | "bad_request" };

/**
 * A CR cosmetic (loot v2, HW §10.11: the CR sink in place of the bound gear for CR; only categories
 * the store does not sell — titles and kill-feed sprays): debits its CR (crCosmetics price) and grants it through a
 * pass_unlocks row (source 'cr'), once. `requestId` is the idempotency key (credit ledger UNIQUE(user,
 * "cosmetic", ref)); one already owned is refused before anything is charged.
 */
export async function buyCrCosmetic(db: Db, userId: string, id: string, requestId: string): Promise<CosmeticBuyResult> {
  const def = cosmeticDef(id);
  if (!def || def.grant !== "cr" || !(typeof def.cr === "number" && def.cr > 0)) return { ok: false, code: "bad_item" };
  if (!isUuid(requestId)) return { ok: false, code: "bad_request" };
  return db.transaction(async (tx) => {
    const ref = `cosmetic:${requestId}`;
    // The user row first (credit() takes the same lock): two clicks with different request ids serialize here, so
    // the second sees the first one's pass_unlocks row and is refused as owned instead of paying for nothing.
    const me = await tx.execute(sql`select 1 from users where id = ${userId} for update`);
    if (me.rows.length === 0) return { ok: false, code: "no_user" } as const;
    const replay = await tx.execute<{ n: number }>(sql`select count(*)::int as n from credit_ledger where user_id = ${userId} and reason = 'cosmetic' and ref_id = ${ref}`);
    const owned = await tx.execute<{ n: number }>(sql`select count(*)::int as n from pass_unlocks where user_id = ${userId} and reward_id = ${def.id}`);
    if (Number(owned.rows[0]?.n ?? 0) > 0 && Number(replay.rows[0]?.n ?? 0) === 0) return { ok: false, code: "owned" } as const;
    const c = await credit(tx, userId, -def.cr!, "cosmetic", ref);
    if (!c.ok) return { ok: false, code: c.code } as const;
    if (c.applied) {
      await tx.execute(sql`insert into pass_unlocks (user_id, reward_id, source, at) values (${userId}, ${def.id}, 'cr', now()) on conflict do nothing`);
    }
    return { ok: true, applied: c.applied, credits: c.balance, id: def.id } as const;
  });
}
