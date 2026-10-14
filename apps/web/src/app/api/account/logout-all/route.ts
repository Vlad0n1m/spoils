import { db } from "@/db/client";
import { apiError, caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { bumpEpoch } from "@/lib/integrity/session-gate";
import { getSession, sessionToken } from "@/lib/session";

export const dynamic = "force-dynamic";

/**
 * POST /api/account/logout-all — «Log out everywhere» (GS §8.8): the account's session epoch + 1, so every
 * other session (cookies elsewhere, iDos Bearer tokens that cannot be revoked otherwise) is over at its
 * next call (within INTEGRITY.SESSION_CACHE_MS on another web instance). This session stays signed in:
 * it is stamped with the new epoch (a Bearer client gets its new token back).
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: false });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const epoch = await bumpEpoch(db, c.userId);
  const s = await getSession();
  s.epoch = epoch;
  await s.save();
  const token = sessionToken(s);
  return json({ ok: true, ...(token ? { token } : {}) });
}
