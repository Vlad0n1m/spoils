import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { getGuildState } from "@/lib/guild/guild";
import { settlePaidGuildCreates } from "@/lib/guild/create-pay";
import { guildCaller } from "@/lib/guild/route";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/** The caller's guild, invites to them and their open requests (GuildStateDto). Private, no-store. */
export async function GET() {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  // A paid founding whose grant failed earlier (e.g. the payer was in another guild then) is retried here.
  await settlePaidGuildCreates(db, who.userId).catch(() => undefined);
  return json(await getGuildState(db, who.userId, worldNow()));
}
