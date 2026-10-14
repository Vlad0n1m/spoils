import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { clientIp, loginLimiter } from "@/lib/auth-rate-limit";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { BcryptBusyError, verifyPassword } from "@/lib/password";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { getSession, sessionToken } from "@/lib/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ password: z.string().min(1).max(128) });

/**
 * POST /api/account/reauth `{ password }` — re-auth with the account's password (GS §8.8): stamps the
 * session's re-auth time, so the payout address and the guild actions of the last 30 days go through for
 * the next minutes. An iDos-only account re-auths by opening the game from iDos again (POST
 * /api/idos/session), a wallet owner by signing with the linked wallet (POST /api/wallet/link). Shares the
 * login's rate limit.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Enter your password.");
  const ip = clientIp(req);
  const gate = loginLimiter.begin(ip, c.userId);
  if (!gate.ok) {
    const res = apiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");
    res.headers.set("Retry-After", String(gate.retryAfterSec));
    return res;
  }
  const [u] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, c.userId)).limit(1);
  let ok = false;
  try {
    ok = !!u && (await verifyPassword(parsed.data.password, u.hash));
  } catch (e) {
    if (e instanceof BcryptBusyError) return apiError(503, "busy", "Try again in a moment.");
    throw e;
  }
  if (!ok) {
    loginLimiter.fail(c.userId, ip);
    return apiError(401, "invalid_credentials", "Wrong password.");
  }
  loginLimiter.succeed(c.userId, ip);
  const s = await getSession();
  s.authAt = Date.now();
  await s.save();
  const token = sessionToken(s);
  return json({ ok: true, ...(token ? { token } : {}) });
}
