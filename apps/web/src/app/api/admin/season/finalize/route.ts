import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { finalizeSeason } from "@/lib/season/final";
import { FINAL_MESSAGE, endSeason, parseSpoils } from "@/lib/season/payout-route";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/admin/season/finalize — the Final (GS §7.5, WP-16), INTEGRITY_WRITERS only (Vlad):
 *   { fundExtra?: "250000" (whole SPOILS added to the fund snapshot: a seed, a sponsor), reason?, seasonId? }
 * From T+8 d and 72 h after the Provisional, with no open appeal: the manifest twice (the same hash, the sum ≤ the
 * fund), the payout rows, the final results and season row (public changelog), the prize tags held (M-7). A repeat
 * answers the stored Final. One admin_audit row.
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    const now = new Date();
    const season = await endSeason(db, now.getTime(), typeof b?.seasonId === "string" ? b.seasonId : null);
    if (!season) return adminJson({ error: "no_season", message: FINAL_MESSAGE.no_season }, 404);
    const extra = b?.fundExtra === undefined || b.fundExtra === null || b.fundExtra === "" ? 0n : parseSpoils(b.fundExtra);
    if (extra === null) return adminJson({ error: "bad_fund", message: FINAL_MESSAGE.bad_fund }, 400);
    const r = await finalizeSeason(db, admin, season, { fundExtraBase: extra, reason: noteOf(b?.reason) }, now);
    if (!r.ok) return adminJson({ ...r, message: FINAL_MESSAGE[r.error] ?? r.error }, r.error === "mismatch" || r.error === "over_fund" ? 409 : 400);
    return adminJson(r);
  });
}
