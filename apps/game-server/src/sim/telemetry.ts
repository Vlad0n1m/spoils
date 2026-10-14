/**
 * Exit telemetry for the bot detector A-11 (docs/GUILD_SEASON_RULES.md §8.3, WP-13): counters only — no
 * positions over time, no raw inputs — sent with the exit report (PlayerExitReport.telemetry) and kept in
 * raid_exits.telemetry. One tracker per world shard; BattleRoom feeds it (input messages as they arrive,
 * the tick's drained events and vision flips after Match.step, disconnects) and Match.finishPlayer puts
 * the runtime's counters on its report (attachTelemetry, one call line).
 *
 *   inputs / msgs        INPUT samples and the messages they came in;
 *   inputSigmaMs / Span  σ of the arrival interval between INPUT messages (pauses over INPUT_GAP_MS left
 *                        out) and the time it covers — network jitter included: evidence only;
 *   presses / pressSigma σ of the interval between presses (trigger / roll / walk pressed, a new movement
 *                        direction) on the client's sample clock (seq × INPUT_DT_MS): no network jitter —
 *                        a timer-driven macro presses every N samples exactly (σ 0), a hand never does;
 *   aimDistinct          distinct aim directions of AIM_BUCKETS;
 *   reactions / median   first hit on a target after it came into the shooter's view, and the median delay;
 *   acc                  shots and hits per weapon, hits by range band (RANGE_BANDS_PX);
 *   activeMs             time with input (gaps over ACTIVE_GAP_MS are idle);
 *   dcAfterHit           disconnects within A10.DISCONNECT_AFTER_HIT_MS of taking damage;
 *   route                the first ROUTE_MAX distinct ROUTE_CELL_PX cells visited.
 * Cheap by design: a handful of map / array operations per event, a cell check per human per tick.
 */

import { INPUT_DT_MS, INTEGRITY, median, type ExitTelemetry, type PlayerExitReport, type TelemetryAccuracy } from "@extract/shared";
import type { Match } from "./match.js";
import type { MatchEvent, PlayerRuntime } from "./types.js";
import type { VisionChange } from "./vision.js";

const T = INTEGRITY.TELEMETRY;
const TWO_PI = Math.PI * 2;
/** Samples in INPUT_GAP_MS: a longer gap in the client's sample clock breaks the press chain. */
const GAP_SAMPLES = Math.floor(T.INPUT_GAP_MS / INPUT_DT_MS);
/** A stick past this is a direction (keys send ±1; a touch stick's small wobble is no press). */
const DIR_MIN = 0.5;
const FIRE = 1 << 4;
const ROLL = 1 << 5;
const WALK = 1 << 6;
const DIR_MASK = 0xf;

/** The press-relevant state of one sample: movement direction (2 bits a side) and the held buttons. */
export function inputState(s: { mx?: unknown; my?: unknown; fire?: unknown; roll?: unknown; walk?: unknown }): number {
  const side = (v: unknown) => (typeof v !== "number" ? 0 : v > DIR_MIN ? 1 : v < -DIR_MIN ? 2 : 0);
  return side(s.mx) | (side(s.my) << 2) | (s.fire === true ? FIRE : 0) | (s.roll === true ? ROLL : 0) | (s.walk === true ? WALK : 0);
}

/** A press between two states: a button went down, or the stick took a new (non-neutral) direction. */
export function isPress(prev: number, next: number): boolean {
  const down = next & ~prev & (FIRE | ROLL | WALK);
  const dir = next & DIR_MASK;
  return down !== 0 || (dir !== 0 && dir !== (prev & DIR_MASK));
}

interface Acc {
  inputs: number;
  msgs: number;
  lastMsgAt: number;
  /** Welford over the counted intervals. */
  n: number;
  mean: number;
  m2: number;
  spanMs: number;
  /** Press chain on the client's sample clock: last seq and state, the seq of the last press, Welford of the press intervals (ms). */
  lastSeq: number;
  lastState: number;
  pressSeq: number;
  presses: number;
  pn: number;
  pmean: number;
  pm2: number;
  pspanMs: number;
  activeMs: number;
  aim: Uint8Array;
  aimDistinct: number;
  reactions: number[];
  reactionsTotal: number;
  visibleSince: Map<number, number>;
  reacted: Set<number>;
  weapons: Map<string, TelemetryAccuracy>;
  lastWeapon: string;
  lastHitTakenAt: number;
  dcAfterHit: number;
  route: number[];
  routeSet: Set<number>;
  lastCell: number;
}

function fresh(): Acc {
  return {
    inputs: 0,
    msgs: 0,
    lastMsgAt: -1,
    n: 0,
    mean: 0,
    m2: 0,
    spanMs: 0,
    lastSeq: -1,
    lastState: 0,
    pressSeq: -1,
    presses: 0,
    pn: 0,
    pmean: 0,
    pm2: 0,
    pspanMs: 0,
    activeMs: 0,
    aim: new Uint8Array(T.AIM_BUCKETS),
    aimDistinct: 0,
    reactions: [],
    reactionsTotal: 0,
    visibleSince: new Map(),
    reacted: new Set(),
    weapons: new Map(),
    lastWeapon: "",
    lastHitTakenAt: -Infinity,
    dcAfterHit: 0,
    route: [],
    routeSet: new Set(),
    lastCell: -1,
  };
}

/** Aim bucket of an angle (radians, any range). */
export function aimBucket(aim: number): number {
  const a = ((aim % TWO_PI) + TWO_PI) % TWO_PI;
  return Math.min(T.AIM_BUCKETS - 1, Math.floor((a / TWO_PI) * T.AIM_BUCKETS));
}

/** Range band of a hit distance: 0 near, 1 mid, 2 far. */
export function rangeBand(px: number): 0 | 1 | 2 {
  return px < T.RANGE_BANDS_PX[0] ? 0 : px < T.RANGE_BANDS_PX[1] ? 1 : 2;
}

/** Route cell of a position (row × 4096 + col). */
export function routeCell(x: number, y: number): number {
  return Math.max(0, Math.floor(y / T.ROUTE_CELL_PX)) * 4096 + Math.max(0, Math.floor(x / T.ROUTE_CELL_PX));
}

export class TelemetryTracker {
  /** Human runtimes by roster index (an entry's runtime keeps its index for the shard's life). */
  private readonly acc = new Map<number, Acc>();

  constructor(private readonly m: Match) {}

  private of(rt: PlayerRuntime): Acc | null {
    if (rt.isNpc) return null;
    let a = this.acc.get(rt.rosterIndex);
    if (!a) this.acc.set(rt.rosterIndex, (a = fresh()));
    return a;
  }

  /** An INPUT message of `rt` arrived (`nowMs` a monotonic wall clock): its samples' aims and the arrival interval. */
  noteInput(rt: PlayerRuntime, samples: readonly unknown[], nowMs: number): void {
    const a = this.of(rt);
    if (!a) return;
    a.msgs++;
    // A pause on the wire (tab hidden, lag spike) breaks the press chain like a gap in the samples.
    if (a.lastMsgAt >= 0 && nowMs - a.lastMsgAt > T.INPUT_GAP_MS) a.pressSeq = -1;
    for (const s of samples) {
      const o = s as { aim?: unknown; seq?: unknown } | null;
      if (!o || typeof o !== "object") continue;
      this.notePress(a, o);
      const aim = o.aim;
      if (typeof aim !== "number" || !Number.isFinite(aim)) continue;
      a.inputs++;
      const b = aimBucket(aim);
      if (a.aim[b] === 0) {
        a.aim[b] = 1;
        a.aimDistinct++;
      }
    }
    if (a.lastMsgAt >= 0) {
      const dt = nowMs - a.lastMsgAt;
      if (dt >= 0 && dt <= T.ACTIVE_GAP_MS) a.activeMs += dt;
      if (dt >= 0 && dt <= T.INPUT_GAP_MS) {
        a.n++;
        const d = dt - a.mean;
        a.mean += d / a.n;
        a.m2 += d * (dt - a.mean);
        a.spanMs += dt;
      }
    }
    a.lastMsgAt = nowMs;
  }

  /** One sample on the client's clock: a press adds the interval since the previous press (in samples × INPUT_DT_MS). */
  private notePress(a: Acc, o: { seq?: unknown }): void {
    const seq = o.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= a.lastSeq) return;
    if (a.lastSeq >= 0 && seq - a.lastSeq > GAP_SAMPLES) a.pressSeq = -1;
    const state = inputState(o as Parameters<typeof inputState>[0]);
    if (a.lastSeq >= 0 && isPress(a.lastState, state)) {
      a.presses++;
      if (a.pressSeq >= 0 && seq - a.pressSeq <= GAP_SAMPLES) {
        const dt = (seq - a.pressSeq) * INPUT_DT_MS;
        a.pn++;
        const d = dt - a.pmean;
        a.pmean += d / a.pn;
        a.pm2 += d * (dt - a.pmean);
        a.pspanMs += dt;
      }
      a.pressSeq = seq;
    }
    a.lastSeq = seq;
    a.lastState = state;
  }

  /** The client of `rt` dropped: counts when it came right after taking damage (A-10). */
  noteDisconnect(rt: PlayerRuntime): void {
    const a = this.acc.get(rt.rosterIndex);
    if (a && rt.pub.alive && this.m.clock - a.lastHitTakenAt <= INTEGRITY.A10.DISCONNECT_AFTER_HIT_MS) a.dcAfterHit++;
  }

  /** After Match.step: the tick's drained events and the vision flips of the step. */
  tick(events: readonly MatchEvent[], flips: readonly VisionChange[]): void {
    const clock = this.m.clock;
    for (const f of flips) {
      const a = this.acc.get(f.viewer);
      if (!a) continue;
      if (f.on) {
        a.visibleSince.set(f.target, clock);
        a.reacted.delete(f.target);
      } else a.visibleSince.delete(f.target);
    }
    for (const ev of events) {
      if (ev.type === "shot") {
        const a = this.acc.get(ev.src);
        if (!a) continue;
        const w = String(ev.msg.w);
        a.lastWeapon = w;
        this.weapon(a, w).shots++;
      } else if (ev.type === "hit") {
        const tgt = this.acc.get(ev.target);
        if (tgt && ev.msg.d > 0) tgt.lastHitTakenAt = clock;
        const a = this.acc.get(ev.src);
        if (!a) continue;
        const w = ev.area ? "grenade" : a.lastWeapon || "unknown";
        const src = this.m.rosterRuntime(ev.src);
        const dst = this.m.rosterRuntime(ev.target);
        if (src && dst) this.weapon(a, w).hits[rangeBand(Math.hypot(src.pub.x - dst.pub.x, src.pub.y - dst.pub.y))]++;
        const since = a.visibleSince.get(ev.target);
        if (since !== undefined && !a.reacted.has(ev.target)) {
          a.reacted.add(ev.target);
          a.reactionsTotal++;
          if (a.reactions.length < T.REACTION_SAMPLES) a.reactions.push(Math.max(0, clock - since));
        }
      }
    }
    for (const [i, a] of this.acc) {
      if (a.route.length >= T.ROUTE_MAX) continue;
      const rt = this.m.rosterRuntime(i);
      if (!rt || !rt.pub.alive) continue;
      const c = routeCell(rt.pub.x, rt.pub.y);
      if (c === a.lastCell) continue;
      a.lastCell = c;
      if (a.routeSet.has(c)) continue;
      a.routeSet.add(c);
      a.route.push(c);
    }
  }

  private weapon(a: Acc, w: string): TelemetryAccuracy {
    let x = a.weapons.get(w);
    if (!x) {
      x = { w: w.slice(0, 32) || "unknown", shots: 0, hits: [0, 0, 0] };
      if (a.weapons.size < T.WEAPONS_MAX) a.weapons.set(w, x);
    }
    return x;
  }

  /** The runtime's counters (then forgotten: a runtime leaves the map once). */
  take(rt: PlayerRuntime): ExitTelemetry | null {
    const a = this.acc.get(rt.rosterIndex);
    if (!a) return null;
    this.acc.delete(rt.rosterIndex);
    const sigma = a.n > 1 ? Math.sqrt(a.m2 / (a.n - 1)) : 0;
    const pSigma = a.pn > 1 ? Math.sqrt(Math.max(0, a.pm2) / (a.pn - 1)) : 0;
    return {
      v: 1,
      inputs: a.inputs,
      msgs: a.msgs,
      inputSigmaMs: Math.round(sigma * 100) / 100,
      inputSpanMs: Math.round(a.spanMs),
      presses: a.presses,
      pressSigmaMs: Math.round(pSigma * 100) / 100,
      pressSpanMs: Math.round(a.pspanMs),
      aimDistinct: a.aimDistinct,
      reactions: a.reactionsTotal,
      reactionMedianMs: Math.round(median(a.reactions)),
      acc: [...a.weapons.values()].map((x) => ({ w: x.w, shots: x.shots, hits: [x.hits[0], x.hits[1], x.hits[2]] })),
      activeMs: Math.round(a.activeMs),
      dcAfterHit: a.dcAfterHit,
      route: [...a.route],
    };
  }
}

const trackers = new WeakMap<Match, TelemetryTracker>();

/** The shard's tracker (BattleRoom.onCreate). */
export function trackTelemetry(m: Match): TelemetryTracker {
  let t = trackers.get(m);
  if (!t) trackers.set(m, (t = new TelemetryTracker(m)));
  return t;
}

/** Match.finishPlayer: put the runtime's counters on its exit report (nothing for an untracked match or an NPC). */
export function attachTelemetry(m: Match, rt: PlayerRuntime, report: PlayerExitReport): void {
  const t = trackers.get(m)?.take(rt);
  if (t) report.telemetry = t;
}
