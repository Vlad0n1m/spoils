import { db } from "@/db/client";
import { ECONOMY_CHANGES_LIMIT, economyChanges, type EconomyChangesDto } from "@/lib/economy/changes";
import { apiError, json } from "@/lib/lobby/route-helpers";

export const dynamic = "force-dynamic";

/**
 * GET /api/economy/changes[?limit=N] — the public "Economy changes" journal (HW §10.15): every automatic step of
 * mint_mult and the junk autosell multiplier (economy_param_log), newest first, and the values in force now.
 * Public, cached 60 s at the edge; the regulator moves at most once a day.
 */
export async function GET(req: Request) {
  const raw = Number(new URL(req.url).searchParams.get("limit") ?? ECONOMY_CHANGES_LIMIT);
  try {
    return json<EconomyChangesDto>(await economyChanges(db, { limit: Number.isFinite(raw) ? raw : ECONOMY_CHANGES_LIMIT }), {
      cache: "public, max-age=0, s-maxage=60",
    });
  } catch (e) {
    console.error("[economy/changes] failed", e);
    return apiError(503, "unavailable", "Economy changes are unavailable right now.");
  }
}
