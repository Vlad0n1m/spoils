import { KeyedBucket, clientIp } from "@/lib/auth-rate-limit";
import { reply } from "@/lib/idos/shop-route";

export const dynamic = "force-dynamic";

/**
 * Solana mainnet JSON-RPC proxy for the iDos shell's donate page (deploy/idos-shell/src/donate.tsx).
 * The public RPC answers 403 "Access forbidden" to browser origins, while a server call goes
 * through. Only the methods @idosgames/wallet's platform-pool adapter needs (deposit_spl + polling
 * confirmation), one request per call, small bodies, per-IP rate limit. CORS for the shell origins
 * comes from middleware.ts; 404 while IDOS_TITLE_IDS is empty (isIdosApiPath).
 * Upstream: SOLANA_MAINNET_RPC_URL, else https://api.mainnet-beta.solana.com.
 */
const METHODS = new Set([
  "getTokenSupply",
  "getAccountInfo",
  "getLatestBlockhash",
  "sendTransaction",
  "getSignatureStatuses",
  "getBlockHeight",
]);
const MAX_BODY = 16_384;
const limiter = new KeyedBucket({ burst: 60, refillMs: 1_000, maxKeys: 10_000 });

export async function POST(req: Request) {
  const gate = limiter.take(clientIp(req));
  if (!gate.ok) return reply(429, { error: "rate_limited" }, { "Retry-After": String(gate.retryAfterSec) });
  const text = await req.text();
  if (text.length > MAX_BODY) return reply(413, { error: "too_large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return reply(400, { error: "bad_json" });
  }
  const method = (body as { method?: unknown } | null)?.method;
  if (Array.isArray(body) || typeof method !== "string" || !METHODS.has(method)) {
    return reply(400, { error: "method_not_allowed" });
  }
  const upstream = process.env.SOLANA_MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";
  try {
    const r = await fetch(upstream, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: text,
      signal: AbortSignal.timeout(15_000),
    });
    return new Response(await r.text(), {
      status: r.status,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  } catch {
    return reply(502, { error: "rpc_unavailable" });
  }
}
