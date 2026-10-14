import { z } from "zod";
import { crCosmetics } from "@extract/shared";
import { db } from "@/db/client";
import { buyCrCosmetic } from "@/lib/market/trader";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";

export const dynamic = "force-dynamic";

/** The CR cosmetics on sale (loot v2, HW §10.11): titles, kill-feed sprays and banners. UI: the Traders tab (trader-junker.tsx). */
export async function GET() {
  return json({
    items: crCosmetics().map((c) => ({
      id: c.id,
      kind: c.kind,
      name: c.name,
      cr: c.cr,
      ...(c.icon ? { icon: c.icon } : {}),
      ...(c.kind === "banner" ? { hex: c.hex, hex2: c.hex2, pattern: c.pattern } : {}),
    })),
  });
}

const bodySchema = z.object({
  id: z.string().min(1).max(64),
  /** Client idempotency key (one per click). */
  requestId: z.string().uuid(),
});

/** Buy one CR cosmetic (owned once, through pass_unlocks source 'cr'). */
export async function POST(req: Request) {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Pick a cosmetic.");
  const r = await buyCrCosmetic(db, c.userId, parsed.data.id, parsed.data.requestId);
  if (!r.ok) {
    const msg =
      r.code === "insufficient_credits" ? "Not enough CR."
      : r.code === "owned" ? "You already own it."
      : r.code === "no_user" ? "Sign in again."
      : "The trader doesn't sell that.";
    const status = r.code === "insufficient_credits" || r.code === "owned" ? 409 : r.code === "no_user" ? 401 : 400;
    return apiError(status, r.code, msg);
  }
  return json(r);
}
