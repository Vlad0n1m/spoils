import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { startSocialTask } from "@/lib/idos/spoils-social-db";
import { socialError, socialRateLimited, socialStartLimiter } from "@/lib/idos/spoils-social-route";
import { questCaller, questError } from "@/lib/quests/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/social/tasks/{id}/start: Open. Records the start (the visit timer runs on server time;
 * a repeat keeps the first start) and returns `{ url, remainingMs, tgLink?, intentUrl?, xCode? }`.
 * Eligible players only (linked iDos account, level, account age): 403 with the reason otherwise.
 */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const who = await questCaller({ limit: false });
  if ("res" in who) return who.res;
  const gate = socialStartLimiter.take(who.userId);
  if (!gate.ok) return socialRateLimited(gate.retryAfterSec);
  try {
    const r = await startSocialTask(db, who.userId, id);
    if (!r.ok) return socialError(r.code);
    const { ok: _ok, ...rest } = r;
    return json({ ok: true, ...rest });
  } catch (e) {
    console.error("[social-tasks] start failed", e);
    return questError("internal");
  }
}
