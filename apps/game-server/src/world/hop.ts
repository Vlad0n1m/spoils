/**
 * The hop protocol on room A's host (WP-8; docs/HEX_WORLD.md §7.6 steps 2–6, «Сбои»): the HopPort of a tile room's
 * GateSystem. It owns the W calls and their timing; the sim owns the state (sim/gates.ts).
 *
 *   reserve  one call at HOP.RESERVE_AT_MS of the channel; no answer → the channel waits HOP.RESERVE_WAIT_MS past its
 *            end and gives up (the abort below returns the seat; a reserve that lands after it meets W's tombstone);
 *            a `reserved` answer that finds its channel gone (broken or restarted meanwhile) is aborted again (п. 564);
 *   commit   from the freeze: retries from HOP.COMMIT_RETRY_MS, doubling, until HOP.ABORT_AFTER_MS without a clear
 *            answer; then abort, repeated (backoff capped) until a clear answer — `aborted` unfreezes the raider,
 *            the commit's stored answer moves it to B. Only an answer unfreezes, never a timeout: whoever takes W's
 *            lock first decides. Past ABORT_AFTER_MS only the abort is repeated, not «abort/commit» (HW §7.6 step 6):
 *            an abort of a committed hop answers the commit's stored ticket, so it settles both ways (п. 566). 409 from
 *            the commit → unfreeze («Gate failed — try again»); `settled` from either (W committed it, then closed it
 *            before B placed the session: B ended or was voided first) → the raider leaves as on a commit, the client
 *            gets no ticket (п. 570);
 *   abort    of a hop given up before its commit: fire and forget with a few retries (W's tombstone settles the order).
 * Every call carries the hop id (W's idempotency key). While W does not answer, the raider stays frozen in A —
 * hidden and safe; at A's wipe the end report lists it in `inflight` with the time W did not answer.
 */
import { HOP, type HopAbortRequest, type HopAbortResponse, type HopCommitRequest, type HopCommitResponse, type HopReserveRequest, type HopReserveResponse } from "@extract/shared";
import type { GateSystem, HopPort, TransitHold } from "../sim/gates.js";

export interface HopDriverDeps {
  reserve(req: HopReserveRequest): Promise<HopReserveResponse | null>;
  commit(req: HopCommitRequest): Promise<HopCommitResponse | null>;
  abort(req: HopAbortRequest): Promise<HopAbortResponse | null>;
  /** Wall ms (the room's Match.now). */
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(h: unknown): void;
}

/** The abort's retry pause is capped (the raider waits frozen; W should hear from us at least this often). */
export const ABORT_RETRY_MAX_MS = 2_000;
/** A pre-commit abort (the channel broke) is retried this many times; W's tombstone covers a lost one. */
export const PRECOMMIT_ABORT_ATTEMPTS = 4;

export class HopDriver implements HopPort {
  private stopped = false;
  private readonly timers = new Set<unknown>();

  constructor(
    private readonly gates: GateSystem,
    private readonly fromMatch: string,
    private readonly deps: HopDriverDeps,
  ) {}

  /** The room is gone: no more calls (W's end and voids settle what is left). */
  stop(): void {
    this.stopped = true;
    for (const t of this.timers) this.deps.clearTimer(t);
    this.timers.clear();
  }

  private later(ms: number, fn: () => void): void {
    if (this.stopped) return;
    const h = this.deps.setTimer(() => {
      this.timers.delete(h);
      if (!this.stopped) fn();
    }, ms);
    this.timers.add(h);
  }

  reserve(req: HopReserveRequest): void {
    void (async () => {
      let res: HopReserveResponse | null = null;
      try {
        res = await this.deps.reserve(req);
      } catch (e) {
        console.error(`[hop] reserve ${req.hopId} failed:`, e);
      }
      if (this.stopped) return;
      // A seat W reserved for a channel that broke meanwhile (its own abort attempts may all have been lost): given back
      // again, or the claim and the session's one open hop stay held up to HOP.RESERVE_TTL_MS (plan §5 п. 564).
      if (!this.gates.onReserveAnswer(req.hopId, res) && res?.status === "reserved") this.abort(req.hopId, req.entryId);
    })();
  }

  commit(hold: TransitHold): void {
    this.commitAttempt(hold, HOP.COMMIT_RETRY_MS);
  }

  private commitAttempt(hold: TransitHold, nextWait: number): void {
    void (async () => {
      let res: HopCommitResponse | null = null;
      try {
        res = await this.deps.commit({ hopId: hold.hopId, snapshot: hold.snapshot });
      } catch (e) {
        console.error(`[hop] commit ${hold.hopId} failed:`, e);
      }
      if (this.stopped || !this.gates.transit.has(hold.hopId)) return;
      if (res?.status === "committed") {
        hold.answered = true;
        const { status: _s, ...msg } = res;
        void _s;
        this.gates.onCommitted(hold.hopId, msg);
        return;
      }
      if (res?.status === "refused") {
        hold.answered = true;
        this.gates.onCommitRefused(hold.hopId);
        return;
      }
      if (res?.status === "settled") {
        hold.answered = true;
        this.gates.onSettled(hold.hopId);
        return;
      }
      // No clear answer: retry the commit until HOP.ABORT_AFTER_MS, then abort until a clear answer.
      if (this.deps.now() - hold.commitSince + nextWait < HOP.ABORT_AFTER_MS) this.later(nextWait, () => this.commitAttempt(hold, nextWait * 2));
      else this.later(Math.min(nextWait, ABORT_RETRY_MAX_MS), () => this.abortFrozen(hold, HOP.COMMIT_RETRY_MS));
    })();
  }

  /**
   * The abort of a frozen hop: repeated until W answers `aborted` (unfreeze), with the commit (move to B) or `settled`
   * (the committed hop closed with B: let go, no ticket).
   */
  private abortFrozen(hold: TransitHold, nextWait: number): void {
    void (async () => {
      let res: HopAbortResponse | null = null;
      try {
        res = await this.deps.abort({ hopId: hold.hopId, entryId: hold.snapshot.entryId, fromMatch: this.fromMatch });
      } catch (e) {
        console.error(`[hop] abort ${hold.hopId} failed:`, e);
      }
      if (this.stopped || !this.gates.transit.has(hold.hopId)) return;
      if (res?.status === "committed") {
        hold.answered = true;
        const { status: _s, ...msg } = res;
        void _s;
        this.gates.onCommitted(hold.hopId, msg);
        return;
      }
      if (res?.status === "aborted") {
        hold.answered = true;
        this.gates.onCommitRefused(hold.hopId);
        return;
      }
      if (res?.status === "settled") {
        hold.answered = true;
        this.gates.onSettled(hold.hopId);
        return;
      }
      this.later(Math.min(nextWait, ABORT_RETRY_MAX_MS), () => this.abortFrozen(hold, nextWait * 2));
    })();
  }

  abort(hopId: string, entryId: string): void {
    const attempt = (n: number, wait: number) => {
      void (async () => {
        let res: HopAbortResponse | null = null;
        try {
          res = await this.deps.abort({ hopId, entryId, fromMatch: this.fromMatch });
        } catch (e) {
          console.error(`[hop] abort ${hopId} failed:`, e);
        }
        if (res || n + 1 >= PRECOMMIT_ABORT_ATTEMPTS) return;
        this.later(wait, () => attempt(n + 1, wait * 2));
      })();
    };
    attempt(0, HOP.COMMIT_RETRY_MS);
  }
}
