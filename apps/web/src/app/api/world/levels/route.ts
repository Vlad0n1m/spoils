import { WORLD_LEVELS_S_MAXAGE_S } from "@extract/shared";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { levelChangelog } from "@/lib/world/open-level";

export const dynamic = "force-dynamic";

/**
 * The public changelog of a world server's open level (HW §4.2, for /season — WP-15 renders it): the level now
 * and its changes, newest first (time, was → now, source, reason). Public, no account ids, s-maxage
 * WORLD_LEVELS_S_MAXAGE_S.
 */
export async function GET(req: Request) {
  const server = new URL(req.url).searchParams.get("server") ?? "";
  if (!/^[a-z0-9]{1,16}$/.test(server)) return json({ error: "bad_server" }, { status: 400 });
  try {
    const dto = await levelChangelog(db, server, worldNow());
    const cache = `public, s-maxage=${WORLD_LEVELS_S_MAXAGE_S}`;
    if (!dto) return json({ error: "no_server" }, { status: 404, cache });
    return json(dto, { cache });
  } catch (e) {
    console.error("[world/levels] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
