import { db } from "@/db/client";
import { apiError, json, readJson } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { fileAppeal, sanctionsOf } from "@/lib/integrity/sanctions";
import { getSession } from "@/lib/session";
import { sessionGate } from "@/lib/integrity/session-gate";

export const dynamic = "force-dynamic";

const APPEAL_ERRORS = {
  not_found: [404, "Unknown sanction."],
  not_yours: [404, "Unknown sanction."],
  revoked: [409, "This sanction was lifted already."],
  already_appealed: [409, "You already appealed this sanction."],
  too_late: [409, "The appeal window for this sanction is over."],
  bad_text: [400, "Write what happened, briefly."],
} as const;

/**
 * The player's own sanctions and appeals (GS §8.4). Read from the session directly, not caller(): a
 * banned account is anonymous to every other route but must still see why and appeal.
 *   GET  → { sanctions: SanctionDto[] } (the latest, live or not; never a shadow mute or ignored reports)
 *   POST { sanctionId, text } → files the one appeal of that sanction (within the appeal window)
 * A session older than the account's epoch (Log out everywhere) is refused like everywhere else.
 */

async function owner(): Promise<string | null> {
  const s = await getSession();
  if (!s.userId || s.guest) return null;
  if ((await sessionGate(db, s.userId, s.epoch)) === "stale") return null;
  return s.userId;
}
export async function GET() {
  const userId = await owner();
  if (!userId) return apiError(401, "unauthenticated", "Sign in first.");
  return json({ sanctions: await sanctionsOf(db, userId, { forPlayer: true }) });
}

export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const userId = await owner();
  if (!userId) return apiError(401, "unauthenticated", "Sign in first.");
  const body = (await readJson(req)) as { sanctionId?: unknown; text?: unknown } | null;
  const id = Number(body?.sanctionId);
  if (!Number.isSafeInteger(id) || id <= 0 || typeof body?.text !== "string") return apiError(400, "bad_body", "Send { sanctionId, text }.");
  const r = await fileAppeal(db, userId, id, body.text);
  if (!r.ok) {
    const [status, message] = APPEAL_ERRORS[r.error];
    return apiError(status, r.error, message);
  }
  return json({ appeal: r.appeal });
}
