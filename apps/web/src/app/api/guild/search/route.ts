import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { searchGuilds } from "@/lib/guild/guild";
import { guildCaller } from "@/lib/guild/route";
import type { GuildSearchDto } from "@/lib/guild/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/guild/search?q=<tag or name> (GuildSearchDto): live guilds by tag or name, joinable first;
 * no query = the biggest open / request guilds; guilds with a seat for the caller's level before full ones
 * and, after the caller's first extraction (below level 10), guilds with a free recruit seat for them first
 * (WP-12, GS M-2). Registered users only (the lobby's Guild panel).
 */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const me = await db.execute<{ level: number; extracted: boolean }>(sql`
    select level, exists (select 1 from raid_exits x where x.user_id = u.id and x.exit = 'extract') as extracted
    from users u where u.id = ${who.userId}::uuid`);
  const level = Number(me.rows[0]?.level ?? 1);
  return json({ guilds: await searchGuilds(db, q, 20, level, { recruitFirst: Boolean(me.rows[0]?.extracted) }) } satisfies GuildSearchDto);
}
