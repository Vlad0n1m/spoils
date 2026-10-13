import { z } from "zod";
import { readJson } from "@/lib/lobby/route-helpers";
import { sessionPassword } from "@/lib/session-secret";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { createPayRpc } from "@/lib/spoils-pay/rpc";
import { linkedWalletOf, payCaller, reply, swapLimiter } from "@/lib/spoils-pay/server";
import { checkSignedSwap } from "@/lib/spoils-pay/swap";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  tx: z.string().min(100).max(4_000),
  token: z.string().max(200),
});

const REASONS: Record<string, string> = {
  bad_tx: "The wallet returned an unreadable transaction.",
  bad_token: "This swap was not prepared here. Start again.",
  expired: "The swap expired. Start again.",
  not_signed: "The wallet did not sign the swap.",
  wrong_payer: "Your linked wallet changed. Start again.",
};

/**
 * POST /api/spoils/swap/send { tx, token } → { signature }: relays a wallet-signed SOL → SPOILS swap
 * built by /api/spoils/swap/build for this player (token check: same transaction, same player, 2
 * minutes, fee payer = the linked wallet) to mainnet. The client then polls GET /api/spoils/wallet
 * for the new balance. 400 with a reason when the check fails; 409 swap_failed when Solana rejects it
 * (e.g. the price moved past the slippage, or not enough SOL).
 */
export async function POST(req: Request) {
  const who = await payCaller(swapLimiter);
  if (!who.ok) return who.res;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return reply(400, { error: "bad_body", message: "Start the swap again." });
  const wallet = await linkedWalletOf(who.userId);
  if (!wallet) return reply(409, { error: "no_wallet", message: "Link a Solana wallet first." });
  const c = checkSignedSwap(sessionPassword(), who.userId, wallet, parsed.data.tx, parsed.data.token);
  if (!c.ok) return reply(400, { error: c.reason, message: REASONS[c.reason] });
  try {
    await createPayRpc(spoilsPayConfig().rpcUrl).sendTransaction(c.raw.toString("base64"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!/already been processed/i.test(msg)) {
      const why = /slippage|0x1771|6001/i.test(msg)
        ? "The price moved. Try again."
        : /insufficient|no record of a prior credit/i.test(msg)
          ? "Not enough SOL for this swap and its fee."
          : "Solana rejected the swap. Try again.";
      return reply(409, { error: "swap_failed", message: why });
    }
  }
  return reply(200, { signature: c.signature });
}
