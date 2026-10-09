import { db } from "@/db/client";
import { issueLinkCode } from "@/lib/account/link";
import { linkCodeIpLimiter, linkCodeUserLimiter, rateLimited } from "@/lib/account/limits";
import { clientIp } from "@/lib/auth-rate-limit";
import { apiError, caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

/**
 * POST /api/account/link-code → { code: "ABCD-EFGH", expiresAt: ISO }: a one-time code (10 minutes)
 * that signs another device in to this account, or merges another account into / with it
 * (POST /api/account/link). A new code invalidates the previous unused one.
 * 401 unauthenticated, 403 guest, 429 rate_limited.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: false });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const denied = registeredOnly(c);
  if (denied || c.kind !== "user") return denied!;
  const ip = linkCodeIpLimiter.take(clientIp(req));
  if (!ip.ok) return rateLimited(ip);
  const user = linkCodeUserLimiter.take(c.userId);
  if (!user.ok) return rateLimited(user);
  const issued = await issueLinkCode(db, c.userId);
  return json({ code: issued.code, expiresAt: issued.expiresAt.toISOString() });
}
