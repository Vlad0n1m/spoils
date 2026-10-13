import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { getGuildState } from "@/lib/guild/guild";
import { guildCaller } from "@/lib/guild/route";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/** The caller's guild, invites to them and their open requests (GuildStateDto). Private, no-store. */
export async function GET() {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  return json(await getGuildState(db, who.userId, worldNow()));
}
