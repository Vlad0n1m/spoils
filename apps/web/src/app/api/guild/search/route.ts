import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { joinListFor } from "@/lib/guild/guild";
import { guildCaller } from "@/lib/guild/route";
import type { GuildSearchDto } from "@/lib/guild/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/guild/search?q=<tag or name> (GuildSearchDto): live guilds by tag or name, joinable first;
 * no query = the biggest open / request guilds; guilds with a seat for the caller's level before full ones
 * and, after the caller's first extraction (below level 10), guilds with a free recruit seat for them first
 * (WP-12, GS M-2: joinListFor). Registered users only (the lobby's Guild panel).
 */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return json({ guilds: await joinListFor(db, who.userId, q) } satisfies GuildSearchDto);
}
