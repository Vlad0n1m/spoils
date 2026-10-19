/**
 * Gates of a hex tile room (WP-8; docs/HEX_WORLD.md §7.1–§7.3, §7.6 steps 1–6, §7.8, §8.5). Network-free: the hop
 * protocol's W calls go through a HopPort (world/hop.ts HopDriver; tests stub it), whose answers come back here.
 *
 *   - BattleState.gates: every GATE.PUBLISH_MS the state of each gate from the neighbour data of the host's last
 *     assignment (encodeGates; the stamp is the assignment's time, so a host that lost W goes stale on the clients);
 *   - the channel (C2S.GATE): local checks (the neighbour cache, the stake, the side's quota, the cooldown, the session's
 *     arrivals, combat), GATE.CHANNEL_MS in the half-circle GATE.R, visible and killable; leaving
 *     the zone, a shot, a heal, a reload break it; damage from a human resets it to 0; the reserve goes at
 *     HOP.RESERVE_AT_MS; the inventory is frozen; the extract channel and the gate channel exclude each other;
 *   - the freeze (`transit`): at the channel's end with a reserved seat the raider leaves the simulation and the
 *     rejoin maps — hidden, unhurt, no input — and A commits; 200 → the runtime is transferred (its uids resolve
 *     `transferred`, its index is parked, TRANSIT + close 4106); 409 / `aborted` → it stands at the gate again;
 *   - the arrival (B): Match.arriveHuman puts the snapshot at a free arrival point of the gate facing A, with the
 *     arrival shield (hidden, unhurt, no damage dealt) until the first action, GATE.SHIELD_READY_MS after C2S.READY,
 *     or GATE.SHIELD_MAX_MS; the first attack lands GATE.REVEAL_MS late; Gate watch shows the campers;
 *   - the personal flags (SelfState.gateFlags, gateReadyAt, shieldUntil, gateChannelAt / gateChannelSlot).
 */
import { randomUUID } from "node:crypto";
import {
  GATE,
  GATE_FLAG,
  GATE_STATE,
  HOP,
  NEWBIE,
  arrivalKey,
  drainGateOpen,
  encodeGates,
  gateKitCents,
  hexLayout,
  inHex,
  loadBucket,
  partyMates,
  sideSeatCap,
  worldTileMeta,
  type EdgeSlot,
  type GateDeny,
  type GateEntry,
  type GateEvMsg,
  type HopReserveRequest,
  type HopReserveResponse,
  type HopRoute,
  type InflightHop,
  type NeighbourState,
  type TileTier,
  type TransitMsg,
  type TransitSnapshot,
  type WorldMaintenancePhase,
} from "@extract/shared";
import type { Match } from "./match.js";
import type { PlayerRuntime } from "./types.js";
import { stakeCentsOfRuntime } from "./stake.js";

/** One gate of this room's map, with its destination from the layout and the world meta. */
export interface GateView {
  slot: EdgeSlot;
  to: string;
  x: number;
  y: number;
  r: number;
  arrivals: ReadonlyArray<{ x: number; y: number }>;
  tier: TileTier;
  /** The destination's ring in the layout (T1 ring 1 … the rim ring 3): the maintenance drain lets only inward gates open. */
  ring: number;
  /** The maintenance drain (`closing`) leaves this gate open: one ring inward, or T1 ↔ T1 (drainGateOpen, HW §15 step 3). */
  drainOpen: boolean;
  mapId: string;
  mapHash: string;
}

/** The running gate channel of a raider (PlayerRuntime.gate). */
export interface GateChannel {
  slot: EdgeSlot;
  to: string;
  hopId: string;
  /** Room clock of the channel's (re)start. */
  startedAt: number;
  mapHash: string;
  kitCents: number;
  reserve: "none" | "pending" | "ok";
  route: HopRoute | null;
}

/** A frozen raider (PlayerRuntime.transit): the hop is committed or being committed. */
export interface TransitHold {
  hopId: string;
  slot: EdgeSlot;
  /** Room clock of the freeze. */
  since: number;
  route: HopRoute;
  snapshot: TransitSnapshot;
  /** Wall ms (Match.now) of the first commit attempt, and whether any call got a clear answer since. */
  commitSince: number;
  answered: boolean;
}

/** The W side of the hop for room A (world/hop.ts HopDriver; tests stub it). Answers come back through GateSystem. */
export interface HopPort {
  reserve(req: HopReserveRequest): void;
  commit(hold: TransitHold): void;
  /** A hop given up before its commit (no answer, the channel broke, the reserve came back for a cancelled channel). */
  abort(hopId: string, entryId: string): void;
}

/** Wall ms of SelfState room-clock fields (uint32): 0 = none, so a value is never below 1. */
const clockField = (ms: number): number => Math.max(1, Math.min(0xffff_ffff, Math.floor(ms)));

/** Why a channel ends early (GATE §7.3). */
export type ChannelBreak = "moved" | "shot" | "heal" | "reload" | "dead" | "extract" | "denied" | "busy" | "shelter";

export class GateSystem {
  readonly views: GateView[];
  readonly enabled: boolean;
  /** The W side (set by the room's host; null in tests and without a web: no reserve goes out). */
  port: HopPort | null = null;
  /** Frozen raiders by hop id. */
  readonly transit = new Map<string, PlayerRuntime>();
  private neighbours = new Map<string, NeighbourState>();
  /** Wall ms (Match.now) of the neighbour data (the stamp of BattleState.gates); 0 = none yet. */
  private dataAt = 0;
  private maintenance: WorldMaintenancePhase = "none";
  private nextPublishAt = 0;
  /** Gate watch: when each human started standing near each gate (by roster index). */
  private readonly watch = new Map<number, { slot: EdgeSlot; since: number }>();

  constructor(private readonly m: Match) {
    const tile = m.map.tile;
    const gates = m.map.gates ?? [];
    this.enabled = !!m.tile && !!tile && gates.length > 0;
    let layout: ReturnType<typeof hexLayout> | null = null;
    try {
      layout = tile ? hexLayout(tile.layoutId) : null;
    } catch {
      layout = null;
    }
    const here = tile ? layout?.byKey.get(tile.key) : undefined;
    this.views = !this.enabled
      ? []
      : gates.map((g) => {
          const dest = layout?.byKey.get(g.to);
          const mapId = dest?.mapId ?? "";
          const tier = (dest?.tier ?? 1) as TileTier;
          const ring = dest?.ring ?? 1;
          return {
            slot: g.slot as EdgeSlot,
            to: g.to,
            x: g.x,
            y: g.y,
            r: g.r,
            arrivals: g.arrivals,
            tier,
            ring,
            // Without the layout row of this tile (never in a real room) the old rule: only toward T1.
            drainOpen: here ? drainGateOpen(here, { ring, tier }) : tier === 1,
            mapId,
            mapHash: worldTileMeta(mapId)?.hash ?? "",
          };
        });
  }

  view(slot: number): GateView | undefined {
    return this.views.find((v) => v.slot === slot);
  }

  /** The gate whose half-circle (inside the hexagon) holds (x, y). */
  gateAt(x: number, y: number): GateView | null {
    for (const v of this.views) {
      if ((x - v.x) ** 2 + (y - v.y) ** 2 <= v.r * v.r && inHex(x, y)) return v;
    }
    return null;
  }

  // ---------------------------------------------------------------- neighbours → BattleState.gates (HW §7.2)

  /** The host's assignment: the live state of the neighbours (one call per poll that landed). */
  setNeighbours(ns: readonly NeighbourState[], at: number, maintenance: WorldMaintenancePhase = "none"): void {
    this.neighbours = new Map(ns.map((n) => [n.key, n]));
    this.dataAt = at;
    this.maintenance = maintenance;
    this.nextPublishAt = 0;
  }

  /** Room clock ms of a wall time. */
  private roomMs(wall: number): number {
    return wall - this.m.state.startedAt;
  }

  /** The state of one gate now (HW §7.2 table): offline, sealed, drain, opening, closed_wipe, full, warn, open. */
  entryOf(v: GateView, now: number): GateEntry {
    const n = this.neighbours.get(v.to);
    const destWipeS = n ? Math.max(0, Math.floor(this.roomMs(n.wipeAt) / 1000)) : 0;
    const load = n ? loadBucket(n.held, n.cap) : 0;
    let st: GateEntry["st"] = GATE_STATE.OPEN;
    if (!n) st = GATE_STATE.OFFLINE;
    else if (n.sealed) st = GATE_STATE.SEALED;
    else if (this.maintenance === "closing" && !v.drainOpen) st = GATE_STATE.DRAIN;
    else if (!n.matchId) st = GATE_STATE.OPENING;
    else if (!n.alive) st = GATE_STATE.OFFLINE;
    else if (n.wipeAt - now <= GATE.CLOSE_MS) st = GATE_STATE.CLOSED_WIPE;
    else if (n.held >= n.cap) st = GATE_STATE.FULL;
    else if (n.wipeAt - now <= GATE.WARN_MS) st = GATE_STATE.WARN;
    return { slot: v.slot, st, destWipeS, load };
  }

  /** Rewrites BattleState.gates every GATE.PUBLISH_MS (the stamp: when the neighbour data arrived). */
  publish(): void {
    if (!this.enabled) return;
    const now = this.m.now();
    if (now < this.nextPublishAt) return;
    this.nextPublishAt = now + GATE.PUBLISH_MS;
    if (this.dataAt === 0) return;
    const stampS = Math.max(0, Math.floor(this.roomMs(this.dataAt) / 1000));
    const s = encodeGates(stampS, this.views.map((v) => this.entryOf(v, now)));
    if (this.m.state.gates !== s) this.m.state.gates = s;
  }

  /** The neighbour data is fresh (GATE.STALE_MS): stale gates refuse a channel (the server re-checks anyway). */
  private fresh(now: number): boolean {
    return this.dataAt > 0 && now - this.dataAt <= GATE.STALE_MS;
  }

  // ---------------------------------------------------------------- the channel (HW §7.3)

  /** C2S.GATE {slot, mapHash}: start the channel, or the refusal (also sent as `ev {t:"gate"}`). */
  start(rt: PlayerRuntime, slot: number, mapHash: unknown): GateDeny | null {
    if (!this.enabled || rt.isNpc || !rt.pub.alive || rt.transit || this.m.ended) return null;
    if (rt.gate) return null;
    const v = this.view(slot);
    if (!v) return null;
    const p = rt.pub;
    const s = rt.self;
    const deny = (d: GateDeny, extra: { have?: number; need?: number; waitMs?: number } = {}): GateDeny => {
      this.denyEv(rt, v.slot, d, extra);
      return d;
    };
    if (this.gateAt(p.x, p.y)?.slot !== v.slot) return null;
    if (this.m.isSheltered(rt)) return null;
    const now = this.m.now();
    const clock = this.m.clock;
    // The newcomer (HW §8.5).
    if (s.gateFlags & GATE_FLAG.FIRST_RAID) return deny("first_raid");
    if (typeof mapHash !== "string" || mapHash !== v.mapHash) return deny("update_required");
    if (!this.fresh(now)) return deny("busy");
    const e = this.entryOf(v, now);
    if (e.st === GATE_STATE.CLOSED_WIPE) return deny("too_late");
    if (e.st === GATE_STATE.FULL) return deny("tile_full");
    if (e.st !== GATE_STATE.OPEN && e.st !== GATE_STATE.WARN) return deny("busy");
    const n = this.neighbours.get(v.to)!;
    if (s.gateFlags & GATE_FLAG.NEWBIE && n.wipeAt - now < NEWBIE.GATE_MIN_LEFT_MS) return deny("newbie");
    // HW §7.6 step 1: the side's quota (the neighbour's seats by side, HW §7.4) and the session's arrivals into the
    // destination's cycle, from the host's cache — refused at once with the numbers, not after the reserve. W decides.
    if (v.tier !== 1 && rt.side && !rt.side.startsWith("u:")) {
      const cap = sideSeatCap(v.tier);
      const held = Math.max(0, Math.floor(n.sides?.[rt.side] ?? 0));
      if (held + 1 > cap) return deny("guild_limit", { have: held, need: cap });
    }
    const here = arrivalKey(v.to, n.cycle);
    if ((rt.arrivals ?? []).filter((k) => k === here).length >= GATE.MAX_ARRIVALS) return deny("arrivals_limit");
    if (s.gateReadyAt > clock) return deny("reserve_cooldown", { waitMs: s.gateReadyAt - clock });
    if (clock > this.m.state.durationMs - GATE.LAST_START_MS) return deny("too_late");
    if (clock - (rt.pvpAt ?? -Infinity) < GATE.COMBAT_LOCK_MS) return deny("in_combat");
    // The extract channel and the gate channel exclude each other (HW §7.3).
    if (s.extractStartedAt > 0) return deny("busy");
    const kit = stakeCentsOfRuntime(this.m, rt);
    const need = gateKitCents(v.tier);
    if (need > 0 && kit < need) return deny("kit_light", { have: kit, need });
    this.dropShield(rt, false);
    rt.gate = { slot: v.slot, to: v.to, hopId: randomUUID(), startedAt: clock, mapHash, kitCents: kit, reserve: "none", route: null };
    s.gateChannelAt = clockField(clock);
    s.gateChannelSlot = v.slot;
    return null;
  }

  /** The channel ends early; a reserve in flight or answered is aborted (HW §7.6 «Сбои»: no waiting for an answer). */
  cancel(rt: PlayerRuntime, why: ChannelBreak, deny?: GateDeny): void {
    const ch = rt.gate;
    if (!ch) return;
    rt.gate = null;
    rt.self.gateChannelAt = 0;
    rt.self.gateChannelSlot = -1;
    if (ch.reserve !== "none" && rt.entryId) this.port?.abort(ch.hopId, rt.entryId);
    if (deny) this.denyEv(rt, ch.slot, deny);
    void why;
  }

  /** An action of the raider (sim hooks): a shot, heal or reload breaks the channel; any action drops the shield. */
  onAction(rt: PlayerRuntime, kind: "shot" | "heal" | "reload" | "use"): void {
    if (!this.enabled || rt.isNpc) return;
    if (kind !== "use") this.cancel(rt, kind);
    this.dropShield(rt, false);
  }

  /** Damage between this human and another human (combat.ts): the channel restarts from 0 (HW §7.3). */
  onPvpDamage(rt: PlayerRuntime): void {
    const ch = rt.gate;
    if (!ch) return;
    // A new channel: the reserve of the old one (if any) is given back, a new hop id reserves again at RESERVE_AT_MS.
    if (ch.reserve !== "none" && rt.entryId) this.port?.abort(ch.hopId, rt.entryId);
    ch.hopId = randomUUID();
    ch.reserve = "none";
    ch.route = null;
    ch.startedAt = this.m.clock;
    rt.self.gateChannelAt = clockField(this.m.clock);
  }

  /** The inventory is frozen while the channel runs and while frozen in transit (HW §7.3). */
  inventoryFrozen(rt: PlayerRuntime): boolean {
    return !!rt.gate || !!rt.transit;
  }

  /** Once a tick (Match.step, after the inputs): channels, reserves, freezes; Gate watch; the gates string. */
  step(): void {
    if (!this.enabled) return;
    const clock = this.m.clock;
    for (const rt of this.m.allRuntimes()) {
      if (rt.isNpc) continue;
      if (rt.pub.alive && !rt.transit) this.trackWatch(rt);
      const ch = rt.gate;
      if (!ch) continue;
      if (!rt.pub.alive) {
        this.cancel(rt, "dead");
        continue;
      }
      if (this.m.isSheltered(rt)) {
        this.cancel(rt, "shelter");
        continue;
      }
      if (this.gateAt(rt.pub.x, rt.pub.y)?.slot !== ch.slot) {
        this.cancel(rt, "moved");
        continue;
      }
      if (rt.self.extractStartedAt > 0) {
        this.cancel(rt, "extract");
        continue;
      }
      const t = clock - ch.startedAt;
      if (ch.reserve === "none" && t >= HOP.RESERVE_AT_MS) {
        if (!this.port || !rt.entryId || !rt.userId) {
          this.cancel(rt, "busy", "busy");
          continue;
        }
        ch.reserve = "pending";
        this.port.reserve(this.reserveReq(rt, ch));
      }
      if (t < GATE.CHANNEL_MS) continue;
      if (ch.reserve === "ok" && ch.route) {
        this.freeze(rt, ch);
        continue;
      }
      // HOP.RESERVE_WAIT_MS in the gate (vulnerable), then «Gate busy — try again».
      if (t >= GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS) this.cancel(rt, "busy", "busy");
    }
    this.shields();
    this.publish();
  }

  private reserveReq(rt: PlayerRuntime, ch: GateChannel): HopReserveRequest {
    const v = this.view(ch.slot)!;
    let near = 0;
    if (rt.partyId) {
      for (const o of this.m.allRuntimes()) {
        if (o === rt || o.isNpc || !o.pub.alive || o.transit || !partyMates(rt.partyId, o.partyId)) continue;
        if ((o.pub.x - v.x) ** 2 + (o.pub.y - v.y) ** 2 <= HOP.PARTY_HOLD_PX ** 2) near++;
      }
    }
    return {
      hopId: ch.hopId,
      entryId: rt.entryId,
      userId: rt.userId!,
      legNo: rt.legNo ?? 0,
      fromMatch: this.m.state.matchId,
      toTile: ch.to,
      slot: ch.slot,
      ...(rt.partyId ? { partyId: rt.partyId, partyNear: near } : {}),
      kitCents: ch.kitCents,
      clientMapHash: ch.mapHash,
    };
  }

  /**
   * The reserve's answer (null: no answer — the channel waits HOP.RESERVE_WAIT_MS past its end, then gives up). False
   * when no channel of this room waits for that hop any more (it broke or restarted meanwhile): its cancel already sent
   * an abort, but those few attempts may all have been lost — a `reserved` answer then means W holds the seat and the
   * session's one open hop, and the caller aborts it again (HopDriver; plan §5 п. 564).
   */
  onReserveAnswer(hopId: string, res: HopReserveResponse | null): boolean {
    if (this.transit.has(hopId)) return true;
    const rt = this.channelOf(hopId);
    if (!rt) return false;
    const ch = rt.gate!;
    if (!res) return true;
    if (res.status === "denied") {
      ch.reserve = "none";
      rt.gate = null;
      rt.self.gateChannelAt = 0;
      rt.self.gateChannelSlot = -1;
      this.denyEv(rt, ch.slot, res.deny, { have: res.have, need: res.need, waitMs: res.waitMs });
      return true;
    }
    ch.reserve = "ok";
    const { status: _s, ...route } = res;
    void _s;
    ch.route = route;
    return true;
  }

  private channelOf(hopId: string): PlayerRuntime | undefined {
    for (const rt of this.m.allRuntimes()) if (rt.gate?.hopId === hopId) return rt;
    return undefined;
  }

  // ---------------------------------------------------------------- the freeze and its answers (HW §7.6 steps 4–6)

  private freeze(rt: PlayerRuntime, ch: GateChannel): void {
    const snapshot = this.m.hopSnapshot(rt, ch.hopId, ch.slot);
    const hold: TransitHold = { hopId: ch.hopId, slot: ch.slot, since: this.m.clock, route: ch.route!, snapshot, commitSince: this.m.now(), answered: false };
    rt.gate = null;
    rt.self.gateChannelAt = 0;
    rt.self.gateChannelSlot = -1;
    this.m.freezeForHop(rt, hold);
    this.transit.set(hold.hopId, rt);
    this.port?.commit(hold);
  }

  /** Is `userId` frozen in a gate of this room (admission answers `in_transit`)? */
  inTransit(userId: string): boolean {
    for (const rt of this.transit.values()) if (rt.userId === userId) return true;
    return false;
  }

  /** W committed (a commit's 200, an abort's stored answer, the end's transit): the raider goes to B. */
  onCommitted(hopId: string, msg: TransitMsg): void {
    const rt = this.transit.get(hopId);
    if (!rt) return;
    this.transit.delete(hopId);
    if (rt.transit) rt.transit.answered = true;
    this.m.transferOut(rt, msg);
  }

  /**
   * W committed the hop but closed it before room B placed the session (HopSettled: B ended or was voided first, or the
   * snapshot did not add up; plan §5 п. 570): what the raider carried was settled in B — the runtime leaves as on a
   * commit, never back at the gate, and the client is told its raid is over (no ticket).
   */
  onSettled(hopId: string): void {
    const rt = this.transit.get(hopId);
    if (!rt) return;
    this.transit.delete(hopId);
    if (rt.transit) rt.transit.answered = true;
    console.warn(`[gates ${this.m.state.matchId}] hop ${hopId}: W closed it before room B placed the session — settled there, no ticket`);
    this.m.transferOut(rt, null);
  }

  /** W refused the commit (409) or the abort landed (`aborted`): the raider stands at the gate again. */
  onCommitRefused(hopId: string): void {
    const rt = this.transit.get(hopId);
    if (!rt) return;
    this.transit.delete(hopId);
    if (this.m.ended) return;
    this.m.unfreezeFromHop(rt);
    this.denyEv(rt, rt.lastGateSlot ?? 0, "failed");
  }

  /** A's end (HW §7.6): the frozen sessions, with their MIA report and how long W did not answer. */
  inflight(): InflightHop[] {
    const out: InflightHop[] = [];
    const now = this.m.now();
    for (const [hopId, rt] of this.transit) {
      const h = rt.transit;
      if (!h || !rt.userId) continue;
      out.push({
        hopId,
        entryId: rt.entryId,
        userId: rt.userId,
        legNo: rt.legNo ?? 0,
        commitUnreachableMs: h.answered ? 0 : Math.max(0, now - h.commitSince),
        report: this.m.inflightReport(rt),
      });
    }
    return out;
  }

  // ---------------------------------------------------------------- the arrival shield and Gate watch (HW §7.1)

  /** Hidden by the arrival shield right now. */
  shielded(rt: PlayerRuntime): boolean {
    return rt.self.shieldUntil > this.m.clock;
  }

  /** C2S.READY: the client drew B — the shield ends GATE.SHIELD_READY_MS from now (never later than it would). */
  ready(rt: PlayerRuntime): void {
    if (!this.shielded(rt) || rt.readySeen) return;
    rt.readySeen = true;
    rt.self.shieldUntil = clockField(Math.min(rt.self.shieldUntil, this.m.clock + GATE.SHIELD_READY_MS));
  }

  /**
   * The first action ends the shield (movement does not). An attack (`attack`) lands GATE.REVEAL_MS late: from
   * invisibility nobody strikes first. Returns true when the action must wait (the caller does not act now).
   */
  dropShield(rt: PlayerRuntime, attack: boolean): boolean {
    if (!this.shielded(rt)) return false;
    rt.self.shieldUntil = clockField(this.m.clock);
    if (!attack) return false;
    rt.nextFireAt = Math.max(rt.nextFireAt, this.m.clock + GATE.REVEAL_MS);
    rt.nextThrowAt = Math.max(rt.nextThrowAt, this.m.clock + GATE.REVEAL_MS);
    return true;
  }

  /** Gate watch dots for every shielded newcomer (once a second is enough: a minimap dot). */
  private shields(): void {
    const clock = this.m.clock;
    if (clock < (this.nextWatchAt ?? 0)) return;
    this.nextWatchAt = clock + 1_000;
    for (const rt of this.m.allRuntimes()) {
      if (rt.isNpc || !rt.pub.alive || !this.shielded(rt) || rt.arrivedSlot === undefined || rt.arrivedSlot < 0) continue;
      const pts: number[] = [];
      for (const o of this.m.allRuntimes()) {
        if (o === rt || o.isNpc || !o.pub.alive || o.transit || partyMates(rt.partyId, o.partyId)) continue;
        const w = this.watch.get(o.rosterIndex);
        if (!w || w.slot !== rt.arrivedSlot || clock - w.since < GATE.WATCH_MS) continue;
        pts.push(Math.round(o.pub.x), Math.round(o.pub.y));
      }
      if (pts.length > 0) this.m.emit({ type: "gatewatch", to: rt.rosterIndex, pts });
    }
  }
  private nextWatchAt = 0;

  /** Who has been standing near which gate since when (a raider who came through that gate is no watcher of it). */
  private trackWatch(rt: PlayerRuntime): void {
    let near: GateView | null = null;
    for (const v of this.views) {
      if ((rt.pub.x - v.x) ** 2 + (rt.pub.y - v.y) ** 2 <= GATE.WATCH_PX ** 2) {
        near = v;
        break;
      }
    }
    if (!near || near.slot === rt.arrivedSlot) {
      this.watch.delete(rt.rosterIndex);
      return;
    }
    const w = this.watch.get(rt.rosterIndex);
    if (!w || w.slot !== near.slot) this.watch.set(rt.rosterIndex, { slot: near.slot, since: this.m.clock });
  }

  /**
   * The arrival point (HW §7.1): a party mate through the same gate within GATE.PARTY_JOIN_MS lands
   * GATE.PARTY_SPREAD_PX from the first; else a random free candidate (no human within GATE.ARRIVAL_FREE_PX), else
   * the candidate farthest from people.
   */
  arrivalPoint(v: GateView, partyId: string): { x: number; y: number } {
    const rng = this.m.rng;
    const clock = this.m.clock;
    if (partyId) {
      const first = this.partyArrivals.get(`${partyId}#${v.slot}`);
      if (first && clock - first.at <= GATE.PARTY_JOIN_MS) {
        const [lo, hi] = GATE.PARTY_SPREAD_PX;
        for (let i = 0; i < 12; i++) {
          const a = rng() * Math.PI * 2;
          const d = lo + rng() * (hi - lo);
          const x = first.x + Math.cos(a) * d;
          const y = first.y + Math.sin(a) * d;
          if (inHex(x, y) && this.m.standable(x, y)) return { x, y };
        }
        return { x: first.x, y: first.y };
      }
    }
    const humans = this.m.allRuntimes().filter((o) => !o.isNpc && o.pub.alive && !o.transit);
    const minD = (q: { x: number; y: number }) => {
      let best = Infinity;
      for (const o of humans) best = Math.min(best, Math.hypot(o.pub.x - q.x, o.pub.y - q.y));
      return best;
    };
    const cands = v.arrivals.length > 0 ? v.arrivals : [{ x: v.x, y: v.y }];
    const free = cands.filter((q) => minD(q) >= GATE.ARRIVAL_FREE_PX);
    let at: { x: number; y: number };
    if (free.length > 0) at = free[Math.floor(rng() * free.length)]!;
    else at = [...cands].sort((a, b) => minD(b) - minD(a))[0]!;
    if (partyId) this.partyArrivals.set(`${partyId}#${v.slot}`, { x: at.x, y: at.y, at: clock });
    return { x: at.x, y: at.y };
  }
  private readonly partyArrivals = new Map<string, { x: number; y: number; at: number }>();

  // ---------------------------------------------------------------- refusals

  private denyEv(rt: PlayerRuntime, slot: number, deny: GateDeny, extra: { have?: number; need?: number; waitMs?: number } = {}): void {
    rt.lastGateSlot = slot;
    if (rt.isNpc) return;
    const msg: GateEvMsg = { t: "gate", slot, deny };
    if (extra.have !== undefined) msg.have = extra.have;
    if (extra.need !== undefined) msg.need = extra.need;
    if (extra.waitMs !== undefined) msg.waitMs = Math.max(0, Math.round(extra.waitMs));
    this.m.emit({ type: "gate", to: rt.rosterIndex, msg });
  }
}

/** Hidden from everyone and untouchable now: the disconnect shelter, the freeze of a hop, the arrival shield. */
export function hiddenNow(m: Pick<Match, "clock">, rt: PlayerRuntime): boolean {
  return rt.shelterUntil >= 0 || !!rt.transit || rt.self.shieldUntil > m.clock;
}

/** HOP's TICKET_TTL_MS is checked by the host's admission; re-exported for the room. */
export const TRANSIT_TICKET_TTL_MS = HOP.TICKET_TTL_MS;
