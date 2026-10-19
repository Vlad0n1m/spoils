/**
 * Cron `resource-score` (GS P-4 «строки очков для ивента, который ещё не DONE, пишет задача resource-score, когда
 * приходит DONE (≤ 30 мин)», §10: по событию + раз в 5 мин; WP-10). A donation builds the base at once; its points
 * need the event's `contested` (P-4 p. 5), known only at DONE. The event's summary (lib/world/resource-events.ts
 * finishEvent) calls `scoreEvent` right away; this job sweeps every 5 min for what that call missed (a failure, a web
 * restart) and for VOID events (a crashed room never sends its summary: its units score as uncontested); first it
 * voids the events still not DONE RES_PLAN.STUCK_AFTER_MS after their end (sweepStuckEvents). Each
 * (donation, event) is scored once: the rows are unique on (source, ref = `<donation>:<event>`)
 * (lib/guild/donate.ts scoreDonationEvent).
 */
import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { scoreDonationEvent } from "../guild/donate";
import { sweepStuckEvents } from "../world/resource-events";
import { planQueueAlerts } from "../world/event-planner";

/** Pairs scored in one run at most (the next run takes the rest). */
export const RESOURCE_SCORE_BATCH = 200;

/** The points of every donation holding units of `eventId` (the event just became DONE / VOID). Returns points written. */
export async function scoreEvent(db: Db, eventId: string, now: number): Promise<number> {
  const r = await db.execute<{ donation_id: number }>(sql`
    select distinct donation_id from resource_units
    where event_id = ${eventId}::uuid and state = 'donated' and donation_id is not null order by donation_id`);
  let points = 0;
  for (const d of r.rows) points += await db.transaction((tx) => scoreDonationEvent(tx, Number(d.donation_id), eventId, now));
  return points;
}

export interface ResourceScoreResult {
  pairs: number;
  points: number;
  /** Events voided by the sweep (lib/world/resource-events.ts sweepStuckEvents). */
  voided: number;
  /** Servers in prime time without a plan for RES_PLAN.QUEUE_ALERT.QUIET_MS (HW §9.12, event-planner.ts planQueueAlerts). */
  quietServers: string[];
}

/** Donations older than this are no longer swept (their deadline is long past: their rows were written or never can be). */
export const RESOURCE_SCORE_WINDOW_MS = 14 * 86_400_000;

/**
 * The sweep: (donation, event) pairs of decided events without a row yet, oldest donation first, among the donations of
 * the last RESOURCE_SCORE_WINDOW_MS (a pair outside any season writes nothing and must not hold the head of the queue
 * for ever).
 */
export async function resourceScore(db: Db, now: number, limit = RESOURCE_SCORE_BATCH): Promise<ResourceScoreResult> {
  // First the events W gives up on (a lost summary, a plan that never ran): VOID, so their units score below.
  const voided = await sweepStuckEvents(db, now);
  const r = await db.execute<{ donation_id: number; event_id: string }>(sql`
    select distinct u.donation_id, u.event_id::text as event_id
    from resource_units u join world_events e on e.id = u.event_id join guild_donations d on d.id = u.donation_id
    where u.state = 'donated' and u.donation_id is not null and e.state in ('DONE', 'VOID')
      and d.at > ${new Date(now - RESOURCE_SCORE_WINDOW_MS)}
      and not exists (
        select 1 from season_points p where p.source in ('donate', 'trophy') and p.ref_id = u.donation_id::text || ':' || u.event_id::text)
    order by u.donation_id, event_id
    limit ${Math.max(1, Math.floor(limit))}`);
  let points = 0;
  for (const x of r.rows) points += await db.transaction((tx) => scoreDonationEvent(tx, Number(x.donation_id), x.event_id, now));
  // HW §9.12: the planner's empty queue in prime time (here, not in the planner: it must fire when the planner is down).
  const quietServers = await planQueueAlerts(db, now).catch((e) => {
    console.error("[resource-score] plan queue check failed:", e);
    return [] as string[];
  });
  return { pairs: r.rows.length, points, voided, quietServers };
}
