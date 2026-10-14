import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { marksSecret, parseDeviceHint } from "@/lib/integrity/signals";
import { trackMarks } from "@/lib/integrity/track-marks";

export const dynamic = "force-dynamic";

/**
 * POST /api/integrity/device `{ gpu, screen, tz, lang, install }` (lib/integrity/device-hint.ts sends it
 * once a day from the lobby): the device mark of the account (GS §8.2), stored only as an HMAC.
 * 200 `{ marks }` for a registered account — false when marks are off (nothing stored); guests and anonymous
 * callers 403/401.
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return apiError(blocked.status, blocked.error);
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  if (!marksSecret()) return json({ marks: false });
  const hint = parseDeviceHint(await readJson(req));
  if (!hint) return apiError(400, "bad_body", "Nothing to record.");
  await trackMarks(c.userId, hint);
  return json({ marks: true });
}
