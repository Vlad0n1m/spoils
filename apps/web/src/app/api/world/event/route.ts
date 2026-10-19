import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { resStateReportSchema, worldEventReportSchema } from "@/lib/inventory/report-schemas";
import { recordWorldEvent } from "@/lib/inventory/world";
import { worldNow } from "@/lib/world/clock";
import { eventState } from "@/lib/world/resource-events";

export const dynamic = "force-dynamic";

/**
 * Game server → web, HMAC-signed, fire-and-forget: the event boss of a shard was killed (lobby
 * "killed by" line, News feed). Idempotent: only the first report is stored.
 * WP-10 (HW §9.2, §9.12): `{kind: "res_state", eventId, matchId, state}` — a room skipped a late plan (W voids it:
 * nothing shows on the map) or started one.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  if ((signed.json as { kind?: unknown } | null)?.kind === "res_state") {
    const rs = resStateReportSchema.safeParse(signed.json);
    if (!rs.success) return Response.json({ error: "bad_body", details: rs.error.flatten() }, { status: 400 });
    try {
      const r = await eventState(db, rs.data, worldNow());
      return Response.json(r, { status: r.status === "ok" ? 200 : 404 });
    } catch (e) {
      console.error("[world/event] res_state failed", e);
      return Response.json({ error: "internal" }, { status: 500 });
    }
  }
  const parsed = worldEventReportSchema.safeParse(signed.json);
  if (!parsed.success) {
    return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  }
  try {
    const r = await recordWorldEvent(db, parsed.data);
    if (r.status === "unknown") return Response.json({ error: "unknown_match" }, { status: 404 });
    return Response.json({ ok: true, ...r });
  } catch (e) {
    console.error("[world/event] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
