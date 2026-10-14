/**
 * Event planner of the hex world (HW §9.2, cron `world-event-plan`): WP-10 fills it. WP-7 only fixes the
 * provider contract the assignment and raids/open read (plan §0.3 "Контракт assignment"):
 *   - `cyclePlan` — the yard set and the event plan of one tile cycle (raids/open answers `plan`; the
 *     assignment gives the host `siteKind` of each cycle before the room is created);
 *   - `plansForHost` — the plans of a host's rooms for `WorldAssignment.plans`;
 *   - `planWorldEvents` — the minute job (called by /api/cron/world-event-plan after W's world upkeep).
 * Until WP-10: every cycle is idle, there are no plans, the job does nothing.
 */
import type { SiteKind } from "@extract/shared";
import type { Db } from "../inventory/db";

export interface CyclePlan {
  siteKind: SiteKind;
  /** The event plan (WP-10's shape); null = no event this cycle. */
  plan: unknown | null;
}

/** The plan of (world, tile, cycle); only open tiles get events (openTiles), WP-10 decides the rest. */
export async function cyclePlan(_db: Pick<Db, "execute">, _worldId: string, _tileKey: string, _cycle: number): Promise<CyclePlan> {
  return { siteKind: "idle", plan: null };
}

/** WorldAssignment.plans for `hostId`'s rooms. */
export async function plansForHost(_db: Pick<Db, "execute">, _worldId: string, _hostId: string, _now: number): Promise<unknown[]> {
  return [];
}

/** The minute job of the planner (WP-10). Returns how many plans it wrote. */
export async function planWorldEvents(_db: Db, _now: number): Promise<number> {
  return 0;
}
