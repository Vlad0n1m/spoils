import { db } from "@/db/client";
import { trackActivity, trackMapJoin } from "@/lib/analytics/track";
import { entriesSchema, hexJoin } from "@/lib/lobby/join";
import { caller, json, readJson } from "@/lib/lobby/route-helpers";
import { worldJoinUnlessMaintenance } from "@/lib/maintenance/join-gate";
import { UUID_RE } from "@/lib/social/party";
import { worldNow } from "@/lib/world/clock";
import { hexEnabled } from "@/lib/world/flags";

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
  const body = (await readJson(req)) as
    | { entries?: unknown; dropId?: unknown; rejoinOnly?: unknown; server?: unknown; tile?: unknown; protocolV?: unknown; worldDigest?: unknown }
    | null;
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
  // Hex world (WP-7, HW §8.3, §12.2): `{ server, tile | "auto", protocolV, worldDigest? }` once the `world_hex` flag is on.
  // Both paths close the lobby in a maintenance window (HW §15, plan §5 p. 111, 115): hexJoin itself (503
  // `maintenance` from lobbyCloseAt, rejoins and admins pass), the Steppe flow through the WP-17 gate.
  const r = (await hexEnabled(db))
    ? await hexJoin(db, c, {
        server: typeof body?.server === "string" && /^[a-z0-9]{1,16}$/.test(body.server) ? body.server : undefined,
        tile: typeof body?.tile === "string" && /^(auto|-?\d{1,2},-?\d{1,2})$/.test(body.tile) ? body.tile : undefined,
        protocolV: typeof body?.protocolV === "number" ? body.protocolV : undefined,
        worldDigest: typeof body?.worldDigest === "string" ? body.worldDigest.slice(0, 16) : undefined,
        entries,
        dropId,
        rejoinOnly: body?.rejoinOnly === true,
      })
    : await worldJoinUnlessMaintenance(db, c, entries, { dropId, rejoinOnly: body?.rejoinOnly === true });
  // Analytics (lib/analytics, after the answer): a fresh entry is the map_join / second_raid step.
  if (c.kind !== "anon") {
    const actor = { userId: c.userId, guest: c.kind === "guest" };
    if (r.ok && !r.body.rejoin) await trackMapJoin(actor);
    else await trackActivity(actor);
  }
  return json(r.body, { status: r.ok ? 200 : r.status });
}
