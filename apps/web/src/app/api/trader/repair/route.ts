import { z } from "zod";
import { ITEM_SINKS } from "@extract/shared";
import { db } from "@/db/client";
import { repairItem } from "@/lib/market/trader";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  itemId: z.string().uuid(),
  /** Client idempotency key (one per click). */
  requestId: z.string().uuid(),
});

/**
 * Repair at the trader for CR (loot v2, HW §10.12): back to the item's maximum, the maximum drops,
 * a tradable item becomes bound; Worn finds are never repaired. UI: the Traders tab (components/lobby/trader-junker.tsx).
 */
export async function POST(req: Request) {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Pick an item to repair.");
  const r = await repairItem(db, c.userId, parsed.data.itemId, parsed.data.requestId);
  if (!r.ok) {
    const msg =
      r.code === "insufficient_credits" ? "Not enough CR."
      : r.code === "no_user" ? "Sign in again."
      : r.code === "worn" ? "Worn items can't be repaired."
      : r.code === "full" ? "Nothing to repair."
      : r.code === "not_in_stash" ? "Take the item out of the raid or the market first."
      : "The trader can't repair that.";
    const status = r.code === "insufficient_credits" || r.code === "worn" || r.code === "full" || r.code === "not_in_stash" ? 409 : r.code === "no_user" ? 401 : 400;
    return apiError(status, r.code, msg);
  }
  return json({ ...r, note: ITEM_SINKS.REPAIR_BINDS_LABEL });
}
