import { db } from "@/db/client";
import { caller, json, registeredOnly } from "@/lib/lobby/route-helpers";
import { boardMe } from "@/lib/season/views";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/season/board/me → BoardMeDto (GS §6.3, §6.8, WP-11): the caller's weekly account limit (P-11), their
 * guild's board row, their prize contribution and share (if the season ended now), the prize checklist
 * (prizeEligible) and their latest journal rows with the zero reasons (GS §9.5: tier, leg, reference, the PvP victim's
 * guild, a donation's units). `?weeks=1` (the board's week tabs) adds the guild's rows on this and last week's board
 * (GS §6.1: the own row at the bottom of every tab). Registered players only; no-store.
 */
export async function GET(req: Request) {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const weeks = new URL(req.url).searchParams.get("weeks") === "1";
  return json(await boardMe(db, c.userId, worldNow(), undefined, { weeks }));
}
