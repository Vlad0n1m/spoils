import { createPayRpc } from "@/lib/spoils-pay/rpc";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { formatBase } from "@/lib/spoils-pay/rules";
import { linkedWalletOf, payCaller, reply } from "@/lib/spoils-pay/server";
import { formatSol } from "@/lib/onchain/sol";

export const dynamic = "force-dynamic";

/**
 * GET /api/spoils/wallet → { wallet, spoils, spoilsBase, sol, lamports, mint, payEnabled }: the SPOILS
 * and SOL balance of the caller's linked wallet on mainnet (read-only). wallet null when none is
 * linked; 502 rpc_unavailable when mainnet does not answer. payEnabled = the wallet backend is on.
 */
export async function GET() {
  const who = await payCaller();
  if (!who.ok) return who.res;
  const cfg = spoilsPayConfig();
  const wallet = await linkedWalletOf(who.userId);
  if (!wallet) return reply(200, { wallet: null, spoils: null, sol: null, mint: cfg.mint, payEnabled: cfg.wallets !== null });
  const rpc = createPayRpc(cfg.rpcUrl, { timeoutMs: 8_000 });
  try {
    const [base, lamports] = await Promise.all([rpc.getTokenBalance(wallet, cfg.mint), rpc.getSolBalance(wallet)]);
    return reply(200, {
      wallet,
      spoils: formatBase(base),
      spoilsBase: base.toString(),
      sol: formatSol(BigInt(lamports)),
      lamports,
      mint: cfg.mint,
      payEnabled: cfg.wallets !== null,
    });
  } catch {
    return reply(502, { error: "rpc_unavailable", message: "Solana did not answer. Try again in a moment.", wallet });
  }
}
