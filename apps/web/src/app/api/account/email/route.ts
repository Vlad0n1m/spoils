import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { clientIp, registerLimiter } from "@/lib/auth-rate-limit";
import { isIdosAccountEmail, isPlaceholderEmail } from "@/lib/edition";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { BcryptBusyError, hashPassword } from "@/lib/password";
import { checkSameOriginRequest } from "@/lib/request-guard";

export const dynamic = "force-dynamic";

/** Same rules as POST /api/auth/register. */
const bodySchema = z.object({
  email: z.string().email().transform((s) => s.trim().toLowerCase()),
  password: z.string().min(8).max(128),
});

/**
 * POST /api/account/email { email, password } → { status: "ok", email }: an account made by the iDos
 * sign-in or the wallet sign-in (placeholder email, no password) gets a real email login, so it can also
 * be used on the main site (or without the wallet). 400 bad_body, 401/403 (signed out / guest), 409 has_email (the account already has
 * one) / email_taken, 429 rate_limited, 503 busy.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const denied = registeredOnly(c);
  if (denied || c.kind !== "user") return denied!;
  const gate = registerLimiter.take(`email:${clientIp(req)}`);
  if (!gate.ok) return apiError(429, "rate_limited", "Too many attempts. Try again a bit later.");

  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "A valid email and a password of 8–128 characters.");
  const { email, password } = parsed.data;
  if (isIdosAccountEmail(email) || email.endsWith(".invalid")) return apiError(400, "bad_body", "Use a real email address.");

  const [me] = await db.select({ email: users.email }).from(users).where(eq(users.id, c.userId)).limit(1);
  if (!me) return apiError(401, "unauthenticated", "Sign in first.");
  if (!isPlaceholderEmail(me.email)) return apiError(409, "has_email", "This account already has an email login.");
  const [dup] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
  if (dup) return apiError(409, "email_taken", "That email is already used by another account.");

  let passwordHash: string;
  try {
    passwordHash = await hashPassword(password);
  } catch (e) {
    if (e instanceof BcryptBusyError) return apiError(503, "busy", "Busy, try again in a moment.");
    throw e;
  }
  try {
    const done = await db
      .update(users)
      .set({ email, passwordHash })
      .where(and(eq(users.id, c.userId), eq(users.email, me.email)))
      .returning({ id: users.id });
    if (done.length === 0) return apiError(409, "has_email", "This account already has an email login.");
  } catch (e) {
    // users_email_idx: someone took the email between the check and the update.
    if ((e as { code?: string }).code === "23505") return apiError(409, "email_taken", "That email is already used by another account.");
    throw e;
  }
  return json({ status: "ok", email });
}
