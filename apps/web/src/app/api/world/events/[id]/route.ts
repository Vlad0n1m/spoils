import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { eventResult } from "@/lib/world/resource-events";

export const dynamic = "force-dynamic";

/**
 * GET /api/world/events/<id> (public, HW §9.2): one event's result — state, units by state of the book, the sides'
 * tags with their units and `contested`, the planner's inputs, seed_hash and, after DONE or VOID, r (sha256(r) = seed_hash:
 * anyone can re-run the plan). No account ids.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  try {
    const r = await eventResult(db, id);
    if (!r) return json({ error: "not_found" }, { status: 404 });
    return json(r, { cache: r.state === "DONE" || r.state === "VOID" ? "public, s-maxage=300" : "public, s-maxage=15" });
  } catch (e) {
    console.error("[world/events/id] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
