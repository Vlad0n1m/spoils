import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { readReplay } from "@/lib/admin/replay";
import { adminRoute } from "@/lib/admin/server";
import { auditSeasonRead } from "@/lib/integrity/audit";
import { REPLAY } from "@extract/shared";

export const dynamic = "force-dynamic";

/** GET /api/admin/replays/:matchId: the replay row and its chunk index (no data). Admins only (else 404). */
export async function GET(_req: Request, ctx: { params: Promise<{ matchId: string }> }) {
  return adminRoute(async (admin) => {
    const { matchId } = await ctx.params;
    const r = await readReplay(db, matchId);
    if (!r) return adminJson({ error: "not_found", message: `Такого реплея нет (или он старше ${REPLAY.RETENTION_DAYS} дней).` }, 404);
    await auditSeasonRead(db, admin, `replay:${r.replay.matchId}`); // WP-13 (GS §5.8): a replay opened while a season runs
    return adminJson(r);
  });
}
