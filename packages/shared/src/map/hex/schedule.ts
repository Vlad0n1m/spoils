/**
 * Tile cycles and wipes (docs/HEX_WORLD.md §3.2). Every tile has its own TILE.CYCLE_MS cycle on the
 * UTC grid of the engine (WORLD.CYCLE_MS, the same epoch of map numbers), shifted by its phase:
 *   phase(q, r) = mod(PHASE_Q·q + PHASE_R·r, PHASES)
 *   cycle k: startsAt = k·CYCLE_MS + phase·PHASE_STEP_MS, wipeAt = startsAt + CYCLE_MS
 *   tileCycleAt(now) = floor((now − phase·PHASE_STEP_MS) / CYCLE_MS)
 * A tile's map lives exactly one cycle; the next instance opens at the wipe of the old one, so at
 * any instant exactly one cycle of a tile runs (its room also exists PREWARM_MS before the start
 * and HARD_STOP_MS after the wipe). Pure: callers pass their own clock.
 */
import { GATE, TILE } from "../../world-rules.js";

const mod = (a: number, n: number): number => ((a % n) + n) % n;

/** Phase slot 0..PHASES − 1 of the tile (q, r). */
export function tilePhase(q: number, r: number): number {
  return mod(TILE.PHASE_Q * q + TILE.PHASE_R * r, TILE.PHASES);
}

/** Offset of a phase on the UTC grid, ms. */
export function phaseOffsetMs(phase: number): number {
  return mod(Math.floor(phase), TILE.PHASES) * TILE.PHASE_STEP_MS;
}

/** Cycle of a tile running at `now` (at the very wipe the next cycle already runs). */
export function tileCycleAt(phase: number, now: number): number {
  return Math.floor((now - phaseOffsetMs(phase)) / TILE.CYCLE_MS);
}

/** Every moment of one cycle of a tile (HW §3.2 "Жизнь комнаты"). */
export interface TileCycle {
  cycle: number;
  phase: number;
  /** The host creates the room and registers it (raids/open). */
  prewarmAt: number;
  /** The match clock runs from here (clockMs = now − startsAt). */
  startsAt: number;
  /** Entry from the lobby is open until here. */
  lobbyCloseAt: number;
  /** Arrivals through gates are open until here (GATE.CLOSE_MS). */
  gateCloseAt: number;
  /** MIA for everyone still in the room; the next instance of the tile opens. */
  wipeAt: number;
  /** The room is destroyed. */
  hardStopAt: number;
}

/** Cycle `cycle` of a tile in phase `phase`. */
export function tileCycleOf(phase: number, cycle: number): TileCycle {
  const k = Math.floor(cycle);
  const startsAt = k * TILE.CYCLE_MS + phaseOffsetMs(phase);
  const wipeAt = startsAt + TILE.CYCLE_MS;
  return {
    cycle: k,
    phase: mod(Math.floor(phase), TILE.PHASES),
    prewarmAt: startsAt - TILE.PREWARM_MS,
    startsAt,
    lobbyCloseAt: wipeAt - TILE.LOBBY_ENTRY_CLOSE_MS,
    gateCloseAt: wipeAt - GATE.CLOSE_MS,
    wipeAt,
    hardStopAt: wipeAt + TILE.HARD_STOP_MS,
  };
}

/** The cycle of a tile running at `now`. */
export function tileCycleNow(phase: number, now: number): TileCycle {
  return tileCycleOf(phase, tileCycleAt(phase, now));
}

/**
 * Time to the tile's next wipe, ms: in (0, CYCLE_MS] (a full cycle right at its start). Of the cycle
 * RUNNING at `now` — a room times itself by its own TileCycle (tileCycleOf(phase, cycle)): in its
 * PREWARM_MS before the start the running cycle is the previous one (30 s to that wipe), and in its
 * HARD_STOP_MS after the wipe it is the next one. Same for tileClockMs.
 */
export function msToWipe(phase: number, now: number): number {
  return tileCycleNow(phase, now).wipeAt - now;
}

/** Match clock of the running cycle (BattleState.clockMs), ms: in [0, CYCLE_MS); a room uses its own cycle (msToWipe). */
export function tileClockMs(phase: number, now: number): number {
  return now - tileCycleNow(phase, now).startsAt;
}

/** Entry from the lobby (T1): open until wipeAt − TILE.LOBBY_ENTRY_CLOSE_MS. */
export function lobbyEntryOpen(phase: number, now: number): boolean {
  return msToWipe(phase, now) > TILE.LOBBY_ENTRY_CLOSE_MS;
}

/** Arrivals through a gate into the tile: open until wipeAt − GATE.CLOSE_MS. */
export function gateArrivalsOpen(phase: number, now: number): boolean {
  return msToWipe(phase, now) > GATE.CLOSE_MS;
}

/** Enough time left for `Auto`, the first raid and newbies (TILE.AUTO_PICK_MIN_LEFT_MS, or a stricter minimum). */
export function autoPickOk(phase: number, now: number, minLeftMs: number = TILE.AUTO_PICK_MIN_LEFT_MS): boolean {
  return msToWipe(phase, now) >= minLeftMs;
}

/**
 * Cycles whose room exists at `now`, oldest first: [prewarmAt, hardStopAt). Usually one; two in the
 * PREWARM_MS before a start (the next room is up) and in the HARD_STOP_MS after a wipe (the old one
 * still stops).
 */
export function tileRoomsAt(phase: number, now: number): TileCycle[] {
  const k = tileCycleAt(phase, now);
  const out: TileCycle[] = [];
  for (const c of [k - 1, k, k + 1]) {
    const t = tileCycleOf(phase, c);
    if (now >= t.prewarmAt && now < t.hardStopAt) out.push(t);
  }
  return out;
}
