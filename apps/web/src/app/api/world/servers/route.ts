import { WORLD_MAP } from "@extract/shared";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { serverList } from "@/lib/world/servers";

export const dynamic = "force-dynamic";

/** The server picker (HW §12.5): public, s-maxage WORLD_MAP.SERVERS_S_MAXAGE_S. */
export async function GET() {
  try {
    return json(await serverList(db, worldNow()), { cache: `public, s-maxage=${WORLD_MAP.SERVERS_S_MAXAGE_S}` });
  } catch (e) {
    console.error("[world/servers] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
