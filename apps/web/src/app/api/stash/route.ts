import { db } from "@/db/client";
import { getStash } from "@/lib/inventory/stash";
import { PARAM, getNumberParam } from "@/lib/economy/params";
import { apiError, caller, json, marketConfig, registeredOnly } from "@/lib/lobby/route-helpers";
import type { StashMoneyDto, StashResponse } from "@/lib/lobby/api-types";
import { stashResponse } from "@/lib/lobby/stash-response";
import { sql } from "drizzle-orm";

export const dynamic = "force-dynamic";

/** Market wallet and the player market's rules of a user (main build only). */
async function stashMoney(userId: string): Promise<StashMoneyDto> {
  const bal = await db.execute<{ balance_cents: string }>(sql`select balance_cents from users where id = ${userId}`);
  return { balance: String(bal.rows[0]?.balance_cents ?? "0"), market: marketConfig() };
}

/**
 * Lobby stash: uniques, stacks, CR, level, active loadout, saved draft, junker multiplier and the player
 * market's rules; in the main build also the market wallet (left out in the iDos edition).
 */
export async function GET() {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const stash = await getStash(db, c.userId);
  if (!stash) return apiError(401, "no_user", "Your account no longer exists. Sign in again.");
  const [autosellMult, money] = await Promise.all([
    getNumberParam(db, PARAM.AUTOSELL_MULT),
    stashMoney(c.userId),
  ]);
  return json<StashResponse>(stashResponse(stash, autosellMult, money, marketConfig()));
}
