import { spoilsMint } from "@/lib/idos/token-price";
import { formatBase } from "@/lib/spoils-pay/rules";
import { payCaller, reply, swapLimiter } from "@/lib/spoils-pay/server";
import { SWAP, fetchSwapQuote, validLamports } from "@/lib/spoils-pay/swap";

export const dynamic = "force-dynamic";

/**
 * GET /api/spoils/swap/quote?lamports=<n>&slippageBps=<n> → { inLamports, out, minOut, priceImpactPct,
 * slippageBps, route }: what `lamports` of SOL buys in SPOILS now (Jupiter lite-api; display only, the
 * build step re-quotes). 400 bad amount (0.001 … 5 SOL), 502 no_quote.
 */
export async function GET(req: Request) {
  const who = await payCaller(swapLimiter);
  if (!who.ok) return who.res;
  const p = new URL(req.url).searchParams;
  const lamports = Number(p.get("lamports"));
  const slippageBps = p.get("slippageBps") ? Number(p.get("slippageBps")) : SWAP.SLIPPAGE_BPS;
  if (!validLamports(lamports)) return reply(400, { error: "bad_amount", message: "Enter between 0.001 and 5 SOL." });
  const q = await fetchSwapQuote(lamports, spoilsMint(), { slippageBps });
  if (!q) return reply(502, { error: "no_quote", message: "No SOL → SPOILS price right now. Try again in a moment." });
  return reply(200, {
    inLamports: q.inLamports,
    out: formatBase(q.outAmount),
    minOut: formatBase(q.minOut),
    priceImpactPct: q.priceImpactPct,
    slippageBps: q.slippageBps,
    route: q.route,
  });
}
