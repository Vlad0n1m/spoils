import { db } from "@/db/client";
import { prepareWalletPayment } from "@/lib/spoils-pay/ledger";
import { payCaller, payErrorResponse, reply, walletDeps } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/spoils/pay/<intentId>/prepare → { intentId, tx, payer, memo, spoils }: the unsigned SPOILS
 * payment transaction for the caller's linked wallet (one TransferChecked per split + memo
 * spoils:pay:<intentId>, lib/spoils-pay/tx.ts). Sign it with the wallet and POST it to …/confirm.
 * 402 insufficient_spoils, 409 no_wallet / not_pending / backend_locked, 410 expired, 503 wallet_off.
 */
export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const { id } = await ctx.params;
  try {
    return reply(200, { ...(await prepareWalletPayment(db, walletDeps(), who.userId, id)) });
  } catch (e) {
    return payErrorResponse(e);
  }
}
