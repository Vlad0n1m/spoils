import { z } from "zod";
import { db } from "@/db/client";
import { redeemLinkCode } from "@/lib/account/redeem";
import { carryGuestOnSignIn } from "@/lib/account/guest-carry";
import { linkEnterLimiter, rateLimited } from "@/lib/account/limits";
import { clientIp } from "@/lib/auth-rate-limit";
import { apiError, caller, json, readJson } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { getSession, sessionToken } from "@/lib/session";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  code: z.string().max(32),
  confirm: z.boolean().optional(),
});

/**
 * POST /api/account/link { code, confirm? } — enter a link code issued by POST /api/account/link-code.
 *  - signed out / guest: sign in as the code's account → { status: "signed_in", nickname, token?, carried }
 *    (a guest's newest extraction moves into that account: lib/account/guest-carry.ts);
 *  - signed in to another account, no confirm: → { status: "preview", primary, secondary, callerIs }
 *    (the code is not used up);
 *  - confirm: true: merge the two accounts into the primary (more XP, tie: older), switch the session
 *    to it → { status: "merged", nickname, token? }.
 * token: the new session seal for a client that keeps its session as a Bearer token (lib/session.ts).
 * Errors: 400 bad_body / same_account, 404 invalid_code, 409 wallet_conflict / idos_conflict /
 * in_raid / pending_onchain / already_merged (with `message`), 429 rate_limited.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const gate = linkEnterLimiter.take(clientIp(req));
  if (!gate.ok) return rateLimited(gate);

  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Send { code, confirm? }.");

  const c = await caller();
  const r = await redeemLinkCode(db, c.kind === "user" ? { kind: "user", userId: c.userId } : { kind: c.kind }, parsed.data.code, parsed.data.confirm === true);
  switch (r.status) {
    case "error":
      return apiError(r.http, r.error, r.message);
    case "preview":
      return json({ status: "preview", primary: r.primary, secondary: r.secondary, callerIs: r.callerIs });
    case "signed_in":
    case "merged": {
      const session = await getSession();
      session.guest = false;
      session.userId = r.session.userId;
      session.nickname = r.session.nickname;
      await session.save();
      const token = sessionToken(session);
      const carried = c.kind === "guest" ? await carryGuestOnSignIn(db, c.userId, r.session.userId) : null;
      return json({ status: r.status, nickname: r.session.nickname, ...(token ? { token } : {}), carried });
    }
  }
}
