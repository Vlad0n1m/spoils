import { db } from "@/db/client";
import { clientIp } from "@/lib/auth-rate-limit";
import { apiError, json } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { siwsChainId } from "@/lib/wallet/cluster";
import { issueLoginChallenge } from "@/lib/wallet/login";
import { siwsContextFromRequest, walletNonceLimiter } from "@/lib/wallet/request";

export const dynamic = "force-dynamic";

/**
 * Sign-In with Solana challenge of the wallet sign-in (lib/wallet/login.ts): a single-use nonce, valid 10
 * minutes, plus the exact fields the wallet must sign (statement "Sign in to SPOILS with this wallet").
 * Anyone may ask (the signer may have no account yet); per-IP throttle (walletNonceLimiter).
 *   POST → { challenge: SiwsChallenge }; 400 bad_host, 429 rate_limited.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);

  const gate = walletNonceLimiter.take(clientIp(req));
  if (!gate.ok) {
    const res = apiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");
    res.headers.set("Retry-After", String(gate.retryAfterSec));
    return res;
  }
  // Only our own hosts (SIWS_ALLOWED_HOSTS; localhost while unset): a forged Host must never put another
  // domain into the message a wallet signs.
  const ctx = siwsContextFromRequest(req);
  if (!ctx) return apiError(400, "bad_host", "Open the game from its own address and try again.");
  return json({ challenge: await issueLoginChallenge(db, { ...ctx, chainId: siwsChainId() }) });
}
