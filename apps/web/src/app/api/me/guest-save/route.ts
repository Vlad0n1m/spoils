import { z } from "zod";
import { db } from "@/db/client";
import { apiError, caller, json, readJson } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { markGuestSaveAsked } from "@/lib/world/me";

export const dynamic = "force-dynamic";

const Body = z.object({ entryId: z.string().uuid() });

/**
 * POST /api/me/guest-save { entryId } → { ok: true }: the lobby showed the guest's "Keep your loot"
 * sheet for that extraction (MeWorldDto.guestSave), so it is not asked again on any device.
 * 401 unauthenticated, 400 bad body.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  if (c.kind === "anon") return apiError(401, "unauthenticated", "Sign in first.");
  const body = Body.safeParse(await readJson(req));
  if (!body.success) return apiError(400, "bad_request");
  await markGuestSaveAsked(db, c.userId, body.data.entryId);
  return json({ ok: true });
}
