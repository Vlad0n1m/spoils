import { RESOURCE_KEYS, donateDoneLabel, type ResourceKey } from "@extract/shared";
import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { DONATE_ERR, donate, donateWindow } from "@/lib/guild/donate";
import { guildCaller, guildError } from "@/lib/guild/route";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/** Units a request may donate at most (a stash rarely holds more of one resource). */
const DONATE_MAX_UNITS = 10_000;

/**
 * GET /api/guild/base/donate (WP-10, GS B-2, P-4): the caller's Donate window — per resource of the stash the units, BP,
 * how many count for points now (`Counts for points`) and the base-only rest, and `Pending: N pts · donate by …`.
 * 200 DonateStateDto; 403 no_guild.
 */
export async function GET() {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const s = await donateWindow(db, who.userId, worldNow());
  if (!s) return guildError("no_guild");
  return json(s);
}

/**
 * POST /api/guild/base/donate `{ requestId, resource, units }` (WP-10, GS B-2, P-4, P-5): the member's stash units of a
 * resource go to the base store (BP at once); points by P-4 / P-5 — now for done events, at their DONE otherwise.
 * `requestId` makes it idempotent: a double click donates once and both answers are the same.
 * 200 `{units, bp, scoredUnits, points, message}`; errors GuildErrorBody.
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { requestId?: unknown; resource?: unknown; units?: unknown } | null;
  const requestId = typeof body?.requestId === "string" ? body.requestId.trim() : "";
  const resource = body?.resource;
  const units = Number(body?.units);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(requestId) || !(RESOURCE_KEYS as readonly unknown[]).includes(resource) || !Number.isInteger(units) || units < 1 || units > DONATE_MAX_UNITS) {
    return guildError("bad_body");
  }
  const r = await donate(db, who.userId, { requestId, resource: resource as ResourceKey, units }, worldNow());
  if (!r.ok) {
    if (r.code === "nothing_to_donate") {
      const e = DONATE_ERR.nothing_to_donate;
      return json({ error: r.code, message: e.message }, { status: e.status });
    }
    return guildError(r.code);
  }
  return json({ units: r.units, bp: r.bp, scoredUnits: r.scoredUnits, points: r.points, message: donateDoneLabel(r.units, r.bp, r.scoredUnits, r.points) });
}
