import { z } from "zod";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { confirmWalletPayment } from "@/lib/spoils-pay/ledger";
import { payCaller, payErrorResponse, reply, walletDeps } from "@/lib/spoils-pay/server";

export const dynamic = "force-dynamic";

const bodySchema = z
  .object({
    /** The prepared transaction signed by the wallet (base64): the server relays it. */
    signedTx: z.string().min(100).max(4_000).optional(),
    /** Or the signature of a transaction the wallet sent itself. */
    signature: z.string().min(64).max(90).optional(),
  })
  .refine((b) => Boolean(b.signedTx) !== Boolean(b.signature));

/**
 * POST /api/spoils/pay/<intentId>/confirm { signedTx } | { signature } → { status, intent, signature?,
 * duplicate?, message? }. status: granted (delivered), paid (payment recorded; the delivery failed and
 * is on record), pending (not confirmed yet: poll GET /api/spoils/pay/<id>). Nothing is granted
 * before the payment is verified on chain (lib/spoils-pay/verify.ts): 422 verify_failed { detail:
 * signer_not_linked | wrong_mint | wrong_amount | wrong_destination | missing_memo | wrong_memo |
 * missing_transfer }, 409 signature_reused / tx_failed, 400 bad_signature.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Send the signed transaction or its signature." });
  const { id } = await ctx.params;
  try {
    const r = await confirmWalletPayment(db, walletDeps(), who.userId, id, parsed.data);
    return reply(200, { ...r });
  } catch (e) {
    return payErrorResponse(e);
  }
}
