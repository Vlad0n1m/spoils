import { z } from "zod";
import { db } from "@/db/client";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { buyFlare, flareQuote } from "@/lib/world/evac";

export const dynamic = "force-dynamic";

/** The price of the caller's next evac flare today (HW §10.11: flarePriceCr). */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  return json(await flareQuote(db, c.userId, worldNow()));
}

const bodySchema = z.object({ requestId: z.string().uuid() });

/** Buy one evac flare for CR (one per request id; the price grows through the UTC day). */
export async function POST(req: Request) {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Try again.");
  const r = await buyFlare(db, c.userId, parsed.data.requestId, worldNow());
  if (!r.ok) {
    const msg = r.code === "insufficient_credits" ? "Not enough CR." : r.code === "no_user" ? "Sign in again." : "Try again.";
    return apiError(r.code === "insufficient_credits" ? 409 : r.code === "no_user" ? 401 : 400, r.code, msg);
  }
  return json(r);
}
