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
 * (WP-12, GS M-2). Registered users only (the lobby's Guild panel).
 */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const q = new URL(req.url).searchParams.get("q") ?? "";
  // WP-12 (M-2): guilds with a seat for the caller's level first (a recruit seat below level 10).
  const lv = await db.execute<{ level: number }>(sql`select level from users where id = ${who.userId}::uuid`);
  return json({ guilds: await searchGuilds(db, q, 20, Number(lv.rows[0]?.level ?? 1)) } satisfies GuildSearchDto);
}
