import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { startPrint } from "@/lib/guild/cosmetics";
import { guildCaller, guildError } from "@/lib/guild/route";
import type { GuildPayOkBody } from "@/lib/guild/types";
import { payErrorResponse } from "@/lib/spoils-pay/server";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { parseNickname } from "@/lib/social/rules";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/workshop/print `{ skin, nickname }` (WP-12, GS §4.6): the leader or an officer prints a
 * workshop skin for a member — the BP leave the base store now, the print fee is the SPOILS payment intent of
 * the answer (GuildPayOkBody, paid with PayBox); the member owns the skin once it is paid, and the BP come back
 * if it never is. Refused while Vlad's fee is not set (print_fee). Errors GuildErrorBody or the rails' body.
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { skin?: unknown; nickname?: unknown } | null;
  const nick = parseNickname(body?.nickname);
  if (typeof body?.skin !== "string" || !nick) return guildError("bad_body");
  try {
    const r = await startPrint(db, who.userId, body.skin, nick, worldNow(), { price: () => spoilsSpot.get() });
    if (!r.ok) return guildError(r.code);
    return json({ ok: true, message: `Pay the print fee: ${r.name} for ${r.nickname}.`, intent: r.intent } satisfies GuildPayOkBody);
  } catch (e) {
    return payErrorResponse(e);
  }
}
