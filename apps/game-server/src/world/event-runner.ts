/**
 * Event runner of a hex host (WP-10; HW §9.2, §9.12; plan §0.3): the assignment's `plans` — W's event plans of this
 * host's tiles for the running and the next cycle — applied to the rooms (TileDirectory.fetch calls applyEventPlans
 * on every assignment that lands; a room created after its plan came gets it on the next poll, ≤ ASSIGNMENT_POLL_MS).
 *
 *   - a resource plan → the room's ResourceEvents (sim/resource-events.ts: the yard's event, its timers, minted / cap);
 *     the room's posts (mints, state, summary) go through the process' ResPostQueue (world/res-posts.ts);
 *   - an event boss → the boss stands at its spot (Match.startEventBoss), before the cycle starts;
 *   - every applied plan → its raid ticker lines (`Oil pump starts in 1:00`, `Boss is awake`: feed-relay.ts
 *     scheduleEventTicker — every assignment repeats the plan, the keys are replaced);
 *   - a plan the room cannot run — too late (first seen later than startsAt − RES_PLAN.SKIP_IF_LATER_THAN_MS), another
 *     yard set — is `skipped`: W is told once (POST /api/world/event res_state, it voids the plan) and its lines are
 *     cancelled (cancelEventTicker); a `void` plan cancels its lines and stops the event if it has not started.
 * Lateness is judged by when THIS host first saw the plan (W's serverTime of that assignment), not by when the room was
 * created: a boss plan is always there before its room's prewarm.
 */
import { isBossEventKind, planTooLate, type WorldEventPlan } from "@extract/shared";
import { cancelEventTicker, scheduleEventTicker } from "./feed-relay.js";
import { resPosts, type ResPostQueue } from "./res-posts.js";
import type { TileDirectory, TileRoom } from "./tile-directory.js";

/** Plan id → W's time this host first saw it (the lateness of a plan). Bounded: plans of past cycles are dropped. */
const firstSeen = new Map<string, number>();
/** Plans this host told W it skipped (once). */
const skippedSent = new Set<string>();
const FIRST_SEEN_MAX = 4_096;

/** The queue the rooms post through (tests swap it). */
let queue: ResPostQueue = resPosts;
export function setResPostQueue(q: ResPostQueue): void {
  queue = q;
}

/** Wires a room's ResourceEvents to the post queue (idempotent). */
function wire(room: TileRoom): void {
  const ev = room.match.resEvents;
  if (ev.ports) return;
  ev.ports = {
    mint: (body) => queue.push({ path: "/api/world/resource-mint", body }),
    summary: (body) => queue.push({ path: "/api/world/event-summary", body }),
    state: (body) => queue.push({ path: "/api/world/event", body }),
  };
}

export function applyEventPlans(dir: TileDirectory, plans: readonly WorldEventPlan[]): void {
  const now = dir.current()?.serverTime ?? Date.now();
  for (const p of plans) {
    if (!firstSeen.has(p.id)) firstSeen.set(p.id, now);
    const e = dir.roomOf(p.tileKey, p.cycle);
    if (!e || e.room.disposed || e.room.match.ended) continue;
    applyPlanToRoom(e.room, p, firstSeen.get(p.id)!);
  }
  if (firstSeen.size > FIRST_SEEN_MAX) {
    const keep = new Set(plans.map((p) => p.id));
    for (const id of firstSeen.keys()) if (!keep.has(id)) firstSeen.delete(id);
    for (const id of skippedSent) if (!keep.has(id)) skippedSent.delete(id);
  }
  void queue.flush();
}

/** One plan on one room (exported for the tests): run it, schedule its ticker lines, or cancel them and tell W. */
export function applyPlanToRoom(room: TileRoom, p: WorldEventPlan, seenAt: number): "applied" | "same" | "skipped" | "ignored" | "void" {
  const m = room.match;
  if (p.state === "void") {
    cancelEventTicker(room, p.id);
    m.resEvents.apply(p, seenAt);
    return "void";
  }
  if (isBossEventKind(p.kind) && !m.eventBoss() && m.tile && !m.tile.reopenEmpty && !planTooLate(p, seenAt)) m.startEventBoss(p.kind);
  wire(room);
  const r = m.resEvents.apply(p, seenAt);
  if (r === "skipped") {
    cancelEventTicker(room, p.id);
    if (!skippedSent.has(p.id)) {
      skippedSent.add(p.id);
      queue.push({ path: "/api/world/event", body: { kind: "res_state", eventId: p.id, matchId: m.state.matchId, state: "skipped" } });
    }
    return r;
  }
  if (r === "applied" || r === "same") scheduleEventTicker(room, { id: p.id, kind: p.kind, startsAt: p.startsAt });
  return r;
}

/** Tests: forget what was seen. */
export function resetEventRunner(): void {
  firstSeen.clear();
  skippedSent.clear();
  queue = resPosts;
}
