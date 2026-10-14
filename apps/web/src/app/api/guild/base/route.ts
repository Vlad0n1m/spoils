import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { getBasePoll, getBaseState } from "@/lib/guild/base";
import { guildCaller, guildError } from "@/lib/guild/route";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/guild/base (WP-12, GS §6.4): the Base tab of the caller's guild — level, store, the next step's
 * gates (with the B-1 replacements), power, today's ration, the storage, cosmetic slots, the journal
 * (GuildBaseDto). Private, no-store. Due delayed guild actions run first.
 * `?poll=1` — the tab's 15 s poll (GuildBasePollDto): without the cosmetics and the caller's deposit candidates.
 */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const poll = new URL(req.url).searchParams.get("poll") === "1";
  const base = poll ? await getBasePoll(db, who.userId, worldNow()) : await getBaseState(db, who.userId, worldNow());
  if (!base) return guildError("no_guild");
  return json(base);
}
