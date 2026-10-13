import { z } from "zod";
import { db } from "@/db/client";
import { buyLimiter, rateLimited, reply, shopCaller } from "@/lib/idos/shop-route";
import { IDOS_TICKET_RE } from "@/lib/idos/verify";
import { readJson } from "@/lib/lobby/route-helpers";
import { payIntentWithIdos } from "@/lib/spoils-pay/ledger";
import { payErrorResponse } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  /** The player's current iDos session ticket (never stored); iDos checks it on every payment call. */
  ticket: z.string().regex(IDOS_TICKET_RE),
});

/**
 * POST /api/idos/pay/<intentId> { ticket } → { status, intent, message? }: pays a SPOILS payment
 * intent from the player's iDos balance (inside the iDos frame, where the wallet is unavailable:
 * WALLET_USE_SITE_PANEL) with the Title store offers pay_100k / pay_1k (lib/idos/store-pay.ts). Retry
 * the same intent after `pending` (iDos did not answer): the same iDos keys are re-sent, nothing is
 * paid twice. 402 idos_failed { detail: insufficient_spoils … }, 401 when iDos refused the ticket,
 * 409 idos_unsupported (a P2P payment needs a wallet) / backend_locked; 404 without IDOS_TITLE_IDS.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const who = await shopCaller(req, { post: true });
  if (!who.ok) return who.res;
  const gate = buyLimiter.take(who.userId);
  if (!gate.ok) return rateLimited(gate.retryAfterSec);
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Reload the game and try again." });
  const { id } = await ctx.params;
  try {
    const r = await payIntentWithIdos(db, who.userId, { titleId: who.titleId, userId: who.idosUserId, ticket: parsed.data.ticket }, id);
    return reply(200, { ...r });
  } catch (e) {
    return payErrorResponse(e);
  }
}
