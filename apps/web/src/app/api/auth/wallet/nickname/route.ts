import { z } from "zod";
import { db } from "@/db/client";
import { getSession } from "@/lib/session";
import { clientIp, guestLimiter } from "@/lib/auth-rate-limit";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { chooseWalletNickname } from "@/lib/wallet/login";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ nickname: z.string().max(32) });

const ERRORS = {
  bad_nickname: [400, "2–16 letters, numbers or underscores."],
  name_filtered: [400, "That nickname isn't allowed. Pick another one."],
  nickname_taken: [409, "That nickname is already taken."],
  pick_closed: [409, "Your nickname is already set."],
} as const;

/**
 * The one free nickname pick of an account made by the wallet sign-in (POST /api/auth/wallet answered
 * "created" with a generated name): POST { nickname } → { status: "ok", nickname }. Sending the current
 * name keeps it and closes the pick. Open NICKNAME_PICK_MS after the sign-up (lib/wallet/login.ts).
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const gate = guestLimiter.take(`wallet-nick:${clientIp(req)}`);
  if (!gate.ok) return apiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.");

  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_nickname", ERRORS.bad_nickname[1]);
  const r = await chooseWalletNickname(db, c.userId, parsed.data.nickname.trim());
  if (!r.ok) {
    const [status, message] = ERRORS[r.error];
    return apiError(status, r.error, message);
  }
  const session = await getSession();
  if (session.userId === c.userId) {
    session.nickname = r.nickname;
    await session.save();
  }
  return json({ status: "ok", nickname: r.nickname });
}
