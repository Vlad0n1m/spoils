import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { searchGuilds } from "@/lib/guild/guild";
import { guildCaller } from "@/lib/guild/route";
import type { GuildSearchDto } from "@/lib/guild/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/guild/search?q=<tag or name> (GuildSearchDto): live guilds by tag or name, joinable first;
 * no query = the biggest open / request guilds. Registered users only (the lobby's Guild panel).
 */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return json({ guilds: await searchGuilds(db, q) } satisfies GuildSearchDto);
}
