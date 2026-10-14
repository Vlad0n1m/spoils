import { WORLD_MAP } from "@extract/shared";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { worldHexMemo } from "@/lib/world/hex";

export const dynamic = "force-dynamic";

/**
 * The world map of a server (HW §12.1): public, no user data — memo WORLD_MAP.HEX_MEMO_MS in the process,
 * `s-maxage` WORLD_MAP.HEX_S_MAXAGE_S for nginx proxy_cache (the key carries no cookie or Authorization).
 */
export async function GET(req: Request) {
  const server = new URL(req.url).searchParams.get("server") ?? "";
  if (!/^[a-z0-9]{1,16}$/.test(server)) return json({ error: "bad_server" }, { status: 400 });
  try {
    const dto = await worldHexMemo(db, server, worldNow());
    // Public either way: a 404 of an unknown id is cached by nginx too (deploy/nginx/spoils.conf world_hex), so
    // made-up ids reach the web once per s-maxage each; the process memo never stores them.
    const cache = `public, s-maxage=${WORLD_MAP.HEX_S_MAXAGE_S}`;
    if (!dto) return json({ error: "no_server" }, { status: 404, cache });
    return json(dto, { cache });
  } catch (e) {
    console.error("[world/hex] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
