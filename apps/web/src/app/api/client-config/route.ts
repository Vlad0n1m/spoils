import { PROTOCOL_V, WORLD_MAP, WORLD_RULES_V, type ClientConfigDto } from "@extract/shared";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { hexEnabled } from "@/lib/world/flags";

export const dynamic = "force-dynamic";

/**
 * Client flags (HW §14, §15): the hex world switch, chat (WP-14), Territory and the released event kinds
 * (WP-10) — off until those packages turn them on — the rules version and the protocol. Public, the same
 * for everyone, s-maxage WORLD_MAP.CLIENT_CONFIG_S_MAXAGE_S.
 */
export async function GET() {
  try {
    const body: ClientConfigDto = {
      features: { hex: await hexEnabled(db), chat: false, territory: false, events: [] },
      rulesVersion: WORLD_RULES_V,
      protocolV: PROTOCOL_V,
    };
    return json(body, { cache: `public, s-maxage=${WORLD_MAP.CLIENT_CONFIG_S_MAXAGE_S}` });
  } catch (e) {
    console.error("[client-config] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
