import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { hopArriveRequestSchema } from "@/lib/inventory/report-schemas";
import { arriveHopChecked } from "@/lib/inventory/hop-corrupt";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * Host → web, HMAC-signed (WP-8, HW §7.6 step 8): room B admits a committed hop — the transit ticket's join (`by:
 * "client"`) or B itself after HOP.ARRIVE_GRACE_MS (`by: "server"`). 200 `{status: "arrived", snapshot}` once, then
 * `{status: "already_arrived", entryId, legNo}`; 409 `{status: "refused", reason}` — `hash_mismatch` when the snapshot
 * W holds does not add up: never handed out, the hop settled as corrupt (lib/inventory/hop-corrupt.ts).
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = hopArriveRequestSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    const r = await arriveHopChecked(db, parsed.data, worldNow());
    return Response.json(r.res, { status: r.status });
  } catch (e) {
    console.error("[raids/hop/arrive] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
