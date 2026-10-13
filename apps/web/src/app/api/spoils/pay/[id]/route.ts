import { db } from "@/db/client";
import { refreshIntent } from "@/lib/spoils-pay/ledger";
import { payCaller, payErrorResponse, reply, walletDeps } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/spoils/pay/<intentId> → { intent } (IntentDto): the caller's payment intent. A wallet
 * payment that was relayed but not confirmed yet is checked on chain again here (poll this after
 * confirm answers `pending`). 404 for unknown or someone else's intents.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const { id } = await ctx.params;
  try {
    return reply(200, { intent: await refreshIntent(db, walletDeps(), who.userId, id) });
  } catch (e) {
    return payErrorResponse(e);
  }
}
