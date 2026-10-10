import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { verifySocialTask } from "@/lib/idos/spoils-social-db";
import { socialError, socialRateLimited, socialVerifyLimiter } from "@/lib/idos/spoils-social-route";
import { questCaller, questError } from "@/lib/quests/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/social/tasks/{id}/verify (body `{ url }` for social_x_post): checks the task (visit: 30 s
 * after Open; telegram: channel membership via the bot; x_post: the post's oEmbed carries the
 * player's code) and queues the SPOILS grant → `{ ok, reward }`. 409 with a reason (and `remainingMs`
 * for too_early), 503 when Telegram / X could not be reached. Throttled per player.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const who = await questCaller({ limit: false });
  if ("res" in who) return who.res;
  const gate = socialVerifyLimiter.take(who.userId);
  if (!gate.ok) return socialRateLimited(gate.retryAfterSec);
  const body = (await readJson(req)) as { url?: unknown } | null;
  try {
    const r = await verifySocialTask(db, who.userId, id, body);
    if (!r.ok) return socialError(r.code, r.remainingMs !== undefined ? { remainingMs: r.remainingMs } : {});
    return json({ ok: true, reward: r.reward, message: `Done! +${r.reward} SPOILS on the way.` });
  } catch (e) {
    console.error("[social-tasks] verify failed", e);
    return questError("internal");
  }
}
