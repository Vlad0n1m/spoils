import { z } from "zod";
import { db } from "@/db/client";
import { KeyedBucket } from "@/lib/auth-rate-limit";
import { rateLimited, reply, shopCaller } from "@/lib/idos/shop-route";
import { flushSpoilsGrants } from "@/lib/idos/spoils-grants";
import { spoilsConfig } from "@/lib/idos/spoils-rules";
import { IDOS_TICKET_RE } from "@/lib/idos/verify";
import { readJson } from "@/lib/lobby/route-helpers";

export const dynamic = "force-dynamic";

/** Syncs per player (each one makes up to two iDos calls per grant): 4 at once, then one every 15 s. */
const syncLimiter = new KeyedBucket({ burst: 4, refillMs: 15_000, maxKeys: 10_000 });

const bodySchema = z.object({ ticket: z.string().regex(IDOS_TICKET_RE) });

/**
 * Sends the caller's waiting SPOILS task grants to iDos with their live session ticket
 * (lib/idos/spoils-grants.ts flushSpoilsGrants): Cloud Code spoilsAward, then ClaimQuestReward.
 * Edition only, accounts made by the iDos sign-in bridge. The ticket is a credential: POST body only.
 * → { claimed, iou, failed, stopped? }; 404 while SPOILS_REWARDS_ENABLED is off; 401 invalid_session
 * when iDos refused the ticket (the grants stay queued).
 */
export async function POST(req: Request) {
  const who = await shopCaller(req, { post: true });
  if (!who.ok) return who.res;
  if (!spoilsConfig().enabled) return reply(404, { error: "not_found" });
  const gate = syncLimiter.take(who.userId);
  if (!gate.ok) return rateLimited(gate.retryAfterSec);
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body" });
  try {
    const r = await flushSpoilsGrants(db, who.userId, parsed.data.ticket);
    if (r.stopped === "invalid_session") {
      return reply(401, { error: "invalid_session", message: "Your iDos session has expired. Reload the game.", ...r });
    }
    return reply(200, { ...r });
  } catch (e) {
    console.error("[spoils] sync failed", e);
    return reply(500, { error: "internal" });
  }
}
