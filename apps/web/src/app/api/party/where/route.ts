import { db } from "@/db/client";
import { apiError, caller, json } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { partyWhere } from "@/lib/world/hex";

export const dynamic = "force-dynamic";

/** The party mates' tiles in the raid (HW §7.7; polled every WORLD_MAP.PARTY_WHERE_POLL_MS while the map is open). Only the caller's party. */
export async function GET() {
  const c = await caller();
  if (c.kind === "anon") return apiError(401, "unauthenticated", "Sign in first.");
  try {
    return json(await partyWhere(db, c.userId, worldNow()));
  } catch (e) {
    console.error("[party/where] failed", e);
    return json({ error: "internal" }, { status: 500 });
  }
}
