import { isGuildSlot } from "@extract/shared";
import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { equipDesign } from "@/lib/guild/cosmetics";
import { guildCaller, guildError } from "@/lib/guild/route";
import type { GuildOkBody } from "@/lib/guild/types";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/design/equip `{ slot, design }` (WP-12, GS B-7): the leader or an officer wears an owned
 * design in a slot the base level opened; `design: null` clears the slot. 200 GuildOkBody; errors
 * GuildErrorBody (slot_locked, design_not_owned, …).
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { slot?: unknown; design?: unknown } | null;
  if (!isGuildSlot(body?.slot) || !(body.design === null || typeof body.design === "string")) return guildError("bad_body");
  const r = await equipDesign(db, who.userId, body.slot, body.design, worldNow());
  if (!r.ok) return guildError(r.code);
  return json({ ok: true, message: r.name ? `The guild wears ${r.name} now.` : "Slot cleared." } satisfies GuildOkBody);
}
