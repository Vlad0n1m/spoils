import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { upgradeBase } from "@/lib/guild/base";
import { guildCaller, guildError } from "@/lib/guild/route";
import type { GuildOkBody } from "@/lib/guild/types";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/base/upgrade `{ to }` (WP-12, GS B-3): the leader or an officer raises the base to level
 * `to` (only from to − 1: a double click upgrades once). 200 GuildOkBody; errors GuildErrorBody.
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { to?: unknown } | null;
  const to = Number(body?.to);
  if (!Number.isInteger(to)) return guildError("bad_body");
  const r = await upgradeBase(db, who.userId, to, worldNow());
  if (!r.ok) return guildError(r.code);
  return json({ ok: true, message: `The base is now ${r.label}.` } satisfies GuildOkBody);
}
