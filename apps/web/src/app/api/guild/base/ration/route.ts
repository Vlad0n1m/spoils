import { itemDef } from "@extract/shared";
import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { claimRation } from "@/lib/guild/ration";
import { guildCaller, guildError } from "@/lib/guild/route";
import type { GuildOkBody } from "@/lib/guild/types";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/base/ration `{ ammo }` (WP-12, GS B-4/B-5): today's guild ration — ammo of your gun (light,
 * shell, heavy, bolt) + a bandage into the stash as bound `ration_*` stacks; the base burns its oil.
 * 200 GuildOkBody; errors GuildErrorBody (ration_asleep, ration_claimed, …).
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { ammo?: unknown } | null;
  const r = await claimRation(db, who.userId, body?.ammo, worldNow());
  if (!r.ok) return guildError(r.code);
  const what = r.kit.map((k) => `${k.qty} ${itemDef(k.def)?.name ?? k.def}`).join(" + ");
  return json({ ok: true, message: `Ration in your stash: ${what}.` } satisfies GuildOkBody);
}
