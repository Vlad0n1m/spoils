import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { startDesignBuy } from "@/lib/guild/cosmetics";
import { guildCaller, guildError } from "@/lib/guild/route";
import type { GuildPayOkBody } from "@/lib/guild/types";
import { payErrorResponse } from "@/lib/spoils-pay/server";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/design/buy `{ design }` (WP-12, GS B-7): the leader or an officer starts buying a design for
 * the guild — answers GuildPayOkBody with the SPOILS payment intent to pay (PayBox); the guild owns the design
 * once it is paid. A design without Vlad's price is refused (design_off_sale); 503 no_price without a live
 * SPOILS price. Errors GuildErrorBody or the payment rails' body.
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { design?: unknown } | null;
  if (typeof body?.design !== "string") return guildError("bad_body");
  try {
    const r = await startDesignBuy(db, who.userId, body.design, worldNow(), { price: () => spoilsSpot.get() });
    if (!r.ok) return guildError(r.code);
    return json({ ok: true, message: `Pay to add ${r.name} to the guild's designs.`, intent: r.intent } satisfies GuildPayOkBody);
  } catch (e) {
    return payErrorResponse(e);
  }
}
