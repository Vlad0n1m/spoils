import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { guildCaller, guildError } from "@/lib/guild/route";
import { withdrawFromStorage } from "@/lib/guild/storage";
import type { GuildOkBody } from "@/lib/guild/types";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/guild/storage/withdraw `{ id, qty? }` (WP-12, GS B-6): a storage row into the caller's stash.
 * Officers take anything; a member a few items a UTC day (BASE.STORAGE.MEMBER_TAKE_PER_DAY). 200 GuildOkBody.
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { id?: unknown; qty?: unknown } | null;
  const id = Number(body?.id);
  if (!Number.isSafeInteger(id) || id <= 0) return guildError("bad_body");
  const qty = body?.qty === undefined ? undefined : Number(body.qty);
  if (qty !== undefined && !Number.isSafeInteger(qty)) return guildError("bad_body");
  const r = await withdrawFromStorage(db, who.userId, { id, qty }, worldNow());
  if (!r.ok) return guildError(r.code);
  return json({ ok: true, message: `${r.qty > 1 ? `${r.qty} × ` : ""}${r.name} is in your stash.` } satisfies GuildOkBody);
}
