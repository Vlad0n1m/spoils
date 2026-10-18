/**
 * Arrivals into room B (WP-8; docs/HEX_WORLD.md §7.6 steps 8–9): a committed hop becomes a runtime of B exactly once.
 *
 *   - the client's join with a transit ticket (BattleRoom.onAuth → TileDirectory.admit) and B's own claim of a hop
 *     committed more than HOP.ARRIVE_GRACE_MS ago (the assignment's `hops`: a body without a client — committing and
 *     closing the app gains nothing, at B's wipe that body is MIA) both go through `arrive`;
 *   - per room: one promise per entry (parallel calls — the client and the claim in one tick, two joins — wait for the
 *     same one) and the set of accepted hops;
 *   - W's `arrive` answers the snapshot once (committed → arrived); B checks its itemsHash and ids (a mismatch: refused,
 *     and `report` tells W — hop/corrupt: the A-13 flag of severity 3, the session voided) and puts it on the map
 *     (Match.arriveHuman: the parked index, an arrival point, the shield); a repeat gets `already_arrived` — the runtime
 *     this room already placed is rejoined, or `exit_settling`.
 */
import { itemsHashOf, snapshotHashOk, type HopArriveRequest, type HopArriveResponse, type HopCorruptRequest, type TransitSnapshot } from "@extract/shared";
import type { PlayerRuntime } from "../sim/types.js";

/** What B needs of a tile room's Match for an arrival. */
export interface ArrivalMatch {
  readonly ended: boolean;
  entryById(entryId: string): PlayerRuntime | undefined;
  arriveHuman(snap: TransitSnapshot): PlayerRuntime;
  wake(): void;
}

export type ArrivalOutcome =
  /** The session is on this room's map now (placed by this call or an earlier one). */
  | "here"
  /** W refused (the hop is not committed into this room, the session moved on, the room is gone). */
  | "refused"
  /** W already handed the snapshot to an earlier arrival, and the session is not on this map (it left again). */
  | "settling"
  /** No clear answer from W (the caller retries: the client's join, the next assignment poll). */
  | "unavailable"
  /** The snapshot does not add up (itemsHash): never placed. */
  | "corrupt";

export interface ArrivalBook {
  /** In flight by entry id (parallel arrivals of one session wait for one promise). */
  readonly running: Map<string, Promise<ArrivalOutcome>>;
  /** Hops this room accepted (the snapshot became a runtime). */
  readonly accepted: Set<string>;
  /**
   * Arrivals W gave no clear answer to (hop id → entry id): W may have marked the hop arrived and the answer was lost.
   * The room asks again itself (`by: "server"`, TileDirectory on every assignment) until a clear answer — a client
   * that gave up never leaves the session stranded in W's books with nobody on the map (plan §5 п. 562).
   */
  readonly unanswered: Map<string, string>;
}

export function newArrivalBook(): ArrivalBook {
  return { running: new Map(), accepted: new Set(), unanswered: new Map() };
}

/**
 * The arrival of hop `hopId` (session `entryId`) into room `matchId`, `by` the client or the server. Idempotent: an
 * accepted hop or a living runtime of the entry is `here` without a W call.
 */
export function arrive(
  book: ArrivalBook,
  m: ArrivalMatch,
  a: { hopId: string; entryId: string; matchId: string; by: "client" | "server" },
  call: (req: HopArriveRequest) => Promise<HopArriveResponse | null>,
  report: ((req: HopCorruptRequest) => Promise<unknown>) | null = null,
): Promise<ArrivalOutcome> {
  const live = m.entryById(a.entryId);
  if (live?.pub.alive && (book.accepted.has(a.hopId) || !live.transit)) return Promise.resolve("here");
  const running = book.running.get(a.entryId);
  if (running) return running;
  const p = (async (): Promise<ArrivalOutcome> => {
    let res: HopArriveResponse | null = null;
    try {
      res = await call({ hopId: a.hopId, matchId: a.matchId, by: a.by });
    } catch (e) {
      console.error(`[arrivals] arrive ${a.hopId} failed:`, e);
    }
    if (!res) {
      book.unanswered.set(a.hopId, a.entryId);
      return "unavailable";
    }
    book.unanswered.delete(a.hopId);
    if (res.status === "refused") return "refused";
    if (res.status === "already_arrived") {
      // A repeat. W sends the snapshot again while the session is still on this leg here (the first answer may have
      // been lost): placed only when this room holds no runtime of that leg and never accepted the hop — never twice.
      const rt = m.entryById(a.entryId);
      if (!res.snapshot || book.accepted.has(a.hopId) || (rt && (rt.legNo ?? 0) >= res.legNo)) return rt?.pub.alive ? "here" : "settling";
    }
    const snap = res.snapshot;
    if (!snap) return "settling";
    const ids = snap.entryId.toLowerCase() === a.entryId.toLowerCase() && snap.hopId.toLowerCase() === a.hopId.toLowerCase();
    if (!ids || !snapshotHashOk(snap)) {
      // HW §7.6 step 8: refused, and W flags it (severity 3) and voids the session — the player loses nothing to it.
      const got = itemsHashOf(snap.items ?? [], snap.res ?? []);
      console.error(`[integrity] severity 3: hop ${a.hopId} into ${a.matchId}: the snapshot does not add up (${ids ? `itemsHash ${got} ≠ ${snap.itemsHash}` : "ids"}); not placed`);
      if (report) {
        try {
          await report({ hopId: a.hopId, matchId: a.matchId, reason: ids ? "items_hash" : "ids", got, want: String(snap.itemsHash ?? "").slice(0, 16) });
        } catch (e) {
          console.error(`[arrivals] corrupt report of ${a.hopId} failed:`, e);
        }
      }
      return "corrupt";
    }
    if (m.ended) return "refused";
    m.wake();
    try {
      m.arriveHuman(snap);
    } catch (e) {
      console.error(`[arrivals] ${a.matchId}/${a.entryId}: arriveHuman failed:`, e);
      return "refused";
    }
    book.accepted.add(a.hopId);
    return "here";
  })();
  book.running.set(a.entryId, p);
  void p.finally(() => {
    if (book.running.get(a.entryId) === p) book.running.delete(a.entryId);
  });
  return p;
}
