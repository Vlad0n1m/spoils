import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { guildCaller, guildError } from "@/lib/guild/route";
import { depositToStorage } from "@/lib/guild/storage";
import type { GuildOkBody } from "@/lib/guild/types";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/storage/deposit `{ itemId }` | `{ def, qty }` (WP-12, GS B-6): a stash item into the guild
 * storage (tenure ≥ 24 h; never a bound item or a ration; within the base level's slots). 200 GuildOkBody.
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { itemId?: unknown; def?: unknown; qty?: unknown } | null;
  const input =
    typeof body?.itemId === "string"
      ? { itemId: body.itemId }
      : typeof body?.def === "string" && Number.isSafeInteger(body?.qty)
        ? { def: body.def, qty: Number(body.qty) }
        : null;
  if (!input) return guildError("bad_body");
  const r = await depositToStorage(db, who.userId, input, worldNow());
  if (!r.ok) return guildError(r.code);
  return json({ ok: true, message: `${r.qty > 1 ? `${r.qty} × ` : ""}${r.name} is in the guild storage.` } satisfies GuildOkBody);
}
