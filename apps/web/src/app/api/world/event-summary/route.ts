import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { eventSummaryRequestSchema } from "@/lib/inventory/report-schemas";
import { worldNow } from "@/lib/world/clock";
import { finishEvent } from "@/lib/world/resource-events";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (HW §9.11, WP-10): a resource event of the room is over (DEPLETED / EXPIRED) — its
 * EventLedger. W makes it DONE, decides `contested` per side (GS P-4 p. 5), reveals r and writes the donation points
 * that waited for it. A repeat answers `already`.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = eventSummaryRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    const r = await finishEvent(db, parsed.data, worldNow());
    return Response.json(r, { status: r.status === "unknown_event" ? 404 : 200 });
  } catch (e) {
    console.error("[world/event-summary] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
