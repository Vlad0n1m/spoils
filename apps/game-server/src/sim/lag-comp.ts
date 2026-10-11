/**
 * Lag compensation for human shots at NPCs. A client draws every other body INTERP_DELAY_MS in the
 * past on its own receive timeline, its patches are one trip old and its input needs another trip
 * (and a queue slot) to be applied: a marauder it aims at is drawn 200–300 ms behind the server. A
 * fighting marauder strafes at the full PLAYER.SPEED (260 px/s), so without compensation a tracer
 * that visibly runs through its body flies 50–80 px behind the real one (prod replays 09–11.10:
 * about half of the pellets that crossed a marauder as drawn did not register).
 *
 * The client stamps every input with the match clock of the world it draws (InputSample.vt). A
 * human's bullets then meet every NPC where it was `rewindMs` = clock − vt ago (at most
 * MAX_REWIND_MS), during the whole flight: on the client the tracer and the drawn marauder move on
 * the same past timeline, so what the shooter saw is what the server tests. Walls do not move.
 *
 * Only NPCs are rewound. Raiders are not (PvP keeps "you are hit where you are": no hits behind the
 * cover a raider has already reached on its own screen), NPC bullets never are (their brains see
 * the present), and an input without vt (an older client) rewinds nothing.
 */

import { SERVER_TICK_MS } from "@extract/shared";
import type { PlayerRuntime } from "./types.js";

export const LAG_COMP = {
  /** Most a shot is rewound: interpolation delay plus a slow phone round trip and a queued input. */
  MAX_REWIND_MS: 400,
  /** Two trail samples this far apart are a teleport (respawn, admin move): no interpolation across. */
  TELEPORT_PX: 200,
} as const;

/** End-of-tick samples kept: every tick of MAX_REWIND_MS plus the one before it. */
export const TRAIL_LEN = Math.ceil(LAG_COMP.MAX_REWIND_MS / SERVER_TICK_MS) + 2;

/** A ring of recent end-of-tick positions (match clock, x, y); `n` samples, the newest at `head`. */
export interface Trail {
  t: Float64Array;
  x: Float64Array;
  y: Float64Array;
  head: number;
  n: number;
}

/** How far back an input's client drew the world, applied at match clock `clock` (0 = no vt). */
export function rewindFor(clock: number, vt: number | undefined): number {
  if (vt === undefined) return 0;
  return Math.max(0, Math.min(LAG_COMP.MAX_REWIND_MS, clock - vt));
}

/** Remember where `rt` ended this tick (Match.step, once positions are final; NPCs only). */
export function recordTrail(rt: PlayerRuntime, clock: number): void {
  let tr = rt.trail;
  if (!tr) {
    tr = rt.trail = { t: new Float64Array(TRAIL_LEN), x: new Float64Array(TRAIL_LEN), y: new Float64Array(TRAIL_LEN), head: -1, n: 0 };
  }
  if (tr.n > 0 && tr.t[tr.head] === clock) {
    tr.x[tr.head] = rt.pub.x;
    tr.y[tr.head] = rt.pub.y;
    return;
  }
  tr.head = (tr.head + 1) % TRAIL_LEN;
  tr.t[tr.head] = clock;
  tr.x[tr.head] = rt.pub.x;
  tr.y[tr.head] = rt.pub.y;
  tr.n = Math.min(TRAIL_LEN, tr.n + 1);
}

/**
 * Where `rt` was at match clock `at`, into `out`: linear between the trail samples around it (the
 * client interpolates its patches the same way), its present position (pub) as the newest sample,
 * the oldest sample before the trail starts.
 */
export function trailPos(rt: PlayerRuntime, at: number, clock: number, out: { x: number; y: number }): { x: number; y: number } {
  // Newer sample (time, position) walking back from the present.
  let t1 = clock;
  let x1 = rt.pub.x;
  let y1 = rt.pub.y;
  const tr = rt.trail;
  if (tr) {
    for (let i = 0; i < tr.n; i++) {
      const k = (tr.head - i + TRAIL_LEN) % TRAIL_LEN;
      const t0 = tr.t[k]!;
      const x0 = tr.x[k]!;
      const y0 = tr.y[k]!;
      // A sample of this very tick is the present already.
      if (t0 >= t1) continue;
      // Across a teleport the body is where it landed.
      if (Math.hypot(x1 - x0, y1 - y0) > LAG_COMP.TELEPORT_PX) break;
      if (at >= t0) {
        const f = Math.min(1, (at - t0) / (t1 - t0));
        out.x = x0 + (x1 - x0) * f;
        out.y = y0 + (y1 - y0) * f;
        return out;
      }
      t1 = t0;
      x1 = x0;
      y1 = y0;
    }
  }
  out.x = x1;
  out.y = y1;
  return out;
}
