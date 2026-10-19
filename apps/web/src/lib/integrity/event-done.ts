/**
 * The event rules at an event's DONE (GS §8.3 «A-15 … на DONE ивента»; WP-10): A-3 `coexist`, A-4 `afk_hold`, A-5 `feeder`
 * and A-15 `sparring` run right after the room's summary lands (lib/world/resource-events.ts finishEvent), not only in the
 * nightly integrity run — their loaders read the done ledgers of their windows, this event's among them. The flags are
 * the nightly run's (raiseFlags is idempotent on (rule, subject, window): the night finds them raised); a new one alerts
 * the team at once. No automatic sanction (GS §8.3): A-15 confirmed is the admin's compensating rows. Scoped to the
 * event's guild sides (DetectorContext.guilds): the loaders read only those guilds' events and trophies of their windows,
 * so a DONE costs a few of a guild's ledgers, not the server's fortnight; an event without guild sides runs nothing.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { seasonNow } from "../season/config";
import { sendAlert } from "./alert";
import { afkHoldDetector, coexistDetector, feederDetector, sparringDetector } from "./detectors/events";
import { asResult, type Detector } from "./detectors/types";
import { raiseFlags } from "./flags";
import { seasonLocks } from "./season-clock";

/** The rules run at DONE, in order. */
export const EVENT_DONE_DETECTORS: readonly Detector[] = [coexistDetector, afkHoldDetector, feederDetector, sparringDetector];

export interface EventDoneFlags {
  drafts: number;
  created: number;
  /** Detector name → its status when not ok (waiting / loader_missing …). */
  notOk: Record<string, string>;
}

export async function eventDoneFlags(db: Db, now: number, alert: (text: string) => Promise<void> = sendAlert, eventId?: string): Promise<EventDoneFlags> {
  const out: EventDoneFlags = { drafts: 0, created: 0, notOk: {} };
  let guilds: string[] | undefined;
  if (eventId) {
    const g = await db.execute<{ g: string }>(sql`select distinct guild_id::text as g from world_event_participants where event_id = ${eventId}::uuid and guild_id is not null`);
    guilds = g.rows.map((x) => x.g.toLowerCase());
    if (guilds.length === 0) return out;
  }
  const season = await seasonNow(db, now);
  const ctx = { db, now: new Date(now), seasonId: season.pointsId, seasonEndsAt: season.endsAt, rosterLockAt: seasonLocks(season)?.rosterLockAt ?? null, ...(guilds ? { guilds } : {}) };
  const fresh: string[] = [];
  for (const d of EVENT_DONE_DETECTORS) {
    const r = asResult(await d.run(ctx));
    if (r.status !== "ok") out.notOk[d.name] = r.status;
    out.drafts += r.drafts.length;
    const raised = await raiseFlags(db, r.drafts, ctx.now);
    raised.forEach((f, i) => {
      if (!f.created) return;
      out.created++;
      fresh.push(`#${f.id} ${r.drafts[i]!.detector}`);
    });
  }
  if (fresh.length > 0) {
    await alert(`[SPOILS] integrity at an event's DONE${eventId ? ` (${eventId})` : ""}: ${fresh.length} new flag(s) — ${fresh.slice(0, 10).join(", ")}. Review: /admin/integrity`.slice(0, 1500));
  }
  return out;
}
