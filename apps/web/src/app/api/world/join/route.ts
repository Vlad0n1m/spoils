import { db } from "@/db/client";
import { trackActivity, trackMapJoin } from "@/lib/analytics/track";
import { entriesSchema } from "@/lib/lobby/join";
import { caller, json, readJson } from "@/lib/lobby/route-helpers";
import { worldJoinUnlessMaintenance } from "@/lib/maintenance/join-gate";
import { UUID_RE } from "@/lib/social/party";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * WORLD v6 PLAY (spec §4.7): body `{ entries?, dropId?, rejoinOnly? }` (the loadout to lock, else the
 * saved draft; the party drop to follow, else the party's newest live one — lib/social/party.ts;
 * `rejoinOnly: true` = only a rejoin ticket for the active entry, else 409 `not_on_map`).
 * 200 WorldJoinResponse (a fresh entry, or `rejoin: true` for the caller's active entry); errors
 * `{ error, message, serverTime, openAt?, retryInMs?, settlesAt?, key? }` (WorldJoinErrorBody); during a
 * maintenance window 503 `{ error: "maintenance", message, serverTime, maintenanceAt }` (lib/maintenance).
 * Private: never cached.
 */
export async function POST(req: Request) {
  const body = (await readJson(req)) as { entries?: unknown; dropId?: unknown; rejoinOnly?: unknown } | null;
  let entries;
  if (body?.entries !== undefined) {
    const parsed = entriesSchema.safeParse(body.entries);
    if (!parsed.success) {
      return json({ error: "bad_body", message: "Loadout data is malformed.", serverTime: worldNow() }, { status: 400 });
    }
    entries = parsed.data;
  }
  const dropId = typeof body?.dropId === "string" && UUID_RE.test(body.dropId) ? body.dropId : undefined;
  const c = await caller();
  // Maintenance window (HW §15, WP-17): from lobbyCloseAt only rejoins and admins; else 503 `maintenance`.
  const r = await worldJoinUnlessMaintenance(db, c, entries, { dropId, rejoinOnly: body?.rejoinOnly === true });
  // Analytics (lib/analytics, after the answer): a fresh entry is the map_join / second_raid step.
  if (c.kind !== "anon") {
    const actor = { userId: c.userId, guest: c.kind === "guest" };
    if (r.ok && !r.body.rejoin) await trackMapJoin(actor);
    else await trackActivity(actor);
  }
  return json(r.body, { status: r.ok ? 200 : r.status });
}
