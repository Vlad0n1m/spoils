/**
 * Resource events of a hex tile room (WP-10; docs/HEX_WORLD.md §9; rules: @extract/shared resource-events.ts). W plans
 * (lib/world/event-planner.ts), the host runs the plan it gets (world/event-runner.ts → `apply`); this module runs one
 * event per room and keeps the room's resource book (sim/res-book.ts):
 *
 *   PLANNED → ANNOUNCED (from the cycle start: the pill `OIL PUMP · m:ss`, the yard's garrison stands) → ACTIVE (from the
 *   kind's start) → DEPLETED (the cap is given out) | EXPIRED (its window ends) → DONE (the summary goes to W:
 *   POST /api/world/event-summary). VOID is W's (a crash, a plan voided before it ran).
 *
 * Kinds (HW §9.5–§9.6):
 *   - oil   (the pump, king of the hill): kothCtl / kothRound of the rules book — holders in OIL.ZONE_R, the side's
 *           quota, ≤ perRoundUnits(cap) a round, ≤ PER_HOLDER a holder, CONTEST_MIN, GUARDED by the awake garrison,
 *           a reinforcement at REINFORCE_AT of the cap;
 *   - water (3 valves): a side captures a valve in WATER.CAPTURE_MS without strangers; two of three run rounds like the
 *           pump for its holders at its valves;
 *   - convoy: a truck (an NPC without a brain) drives the yard's convoyPath at CONVOY.SPEED_PX_S with its escort; at
 *           HP 0 it stops and spills CONVOY.CRATES crates (search CONVOY.SEARCH_MS, damage interrupts) whose units are
 *           minted to whoever takes them, within the side quota; it reaches the end — EXPIRED;
 *   - scrap / crash (phase 2): objects with a channel at them (F) — wrecks (SCRAP: three waves of four, +2 NPCs a wave,
 *           12 s, damage −50 % progress, a grenade −50 % of the time left), terminals (CRASH: 60 s, damage −20 %; the
 *           scanner's Signal 0–5 within SCANNER_PX of an unhacked one, a personal notice) — each object gives its share
 *           of the cap (eventObjectUnits of the plan's cap) to its raider within the quota;
 *   - vault (phase 3): the drill is planted at the vault door in PLANT_MS (a channel), then drills alone — an event
 *           object with DRILL_HP that anyone may break (the opening in progress is lost, plant it again); each
 *           DRILL_MS an opening puts a fifth of the cap into a vault box (searched like a crate, its units minted to the
 *           taker within the quota) and raises an alarm wave of ALARM_WAVE;
 *   - lab   (phase 3): the Chemist (RES_MECH.LAB) wakes at its start; on its death the cases are split by side damage
 *           (splitByWeight with the side quota as the cap) and inside a side by damage; a case that does not fit falls
 *           at the feet.
 * The pump also makes noise while RUNNING (a world sound heard OIL.NOISE_PX away) and, after OIL.SPOTLIGHT.AFTER_MS of a
 * contest, shows its holders through the fog every EVERY_MS to everyone within the zone + RADIUS_PX (EventsMsg.spot).
 * Its reinforcement comes from the hex edge nearest the yard (not from a gate); the water's single wave of WATER.WAVE
 * comes from the yard's rim when a side first holds two valves. A player who left his guild mid-session is a solo side
 * from W's next assignment on (makeSolo, HW §9.4).
 * Every grant mints seqs (1…cap, in order) and posts them (POST /api/world/resource-mint, buffered by the host while W
 * is away, HW §9.12). The EventLedger keeps what W needs at DONE (HW §9.11): rounds and holders, PvP damage between
 * sides in the yard + CONTEST_ZONE_EXTRA_PX, time together, deaths between sides, quotas.
 */
import {
  DROP,
  KOTH_CTL,
  LOAD,
  NPC_ROLE,
  NPC_TILE,
  OIL,
  PLAYER,
  RES_EVENTS,
  RES_MECH,
  RES_PLAN,
  RES_WEV_KEY,
  SoundKind,
  WEV_STATE,
  WorldEvent,
  baseSoundRadius,
  canContest,
  crashSignal,
  edgeToXY,
  encodeEventAux,
  EVENT_OBJECT,
  eventCapMax,
  eventCapUnits,
  eventObjectUnits,
  hexNearestEdge,
  inHex,
  isBossEventKind,
  isResEventKind,
  itemDef,
  kothAdvance,
  kothCtl,
  kothRound,
  npcClassOfTier,
  perRoundUnits,
  planSiteKind,
  planTooLate,
  provAfterTake,
  resDefId,
  resourceW,
  sideQuotaUnits,
  splitByWeight,
  splitEven,
  unitsForLoad,
  type DeepTier,
  type EventHit,
  type EventPair,
  type EventRound,
  type EventSide,
  type EventSummaryRequest,
  type ItemLike,
  type KothCtl,
  type KothHolder,
  type NpcClass,
  type NpcPost,
  type ResEvMsg,
  type ResEventKind,
  type ResEventState,
  type ResProv,
  type ResStack,
  type ResStateReport,
  type ResourceMintRequest,
  type WorldEventPlan,
} from "@extract/shared";
import { placeItem, syncPublic } from "./bag.js";
import { hiddenNow } from "./gates.js";
import { dropSpot, spawnGroundItem, type GroundRt } from "./inventory.js";
import { cloneItem, makeItem } from "./items.js";
import type { Match } from "./match.js";
import { ResBook, isResRef, mergeStacks, stackOf, type ResCarrier } from "./res-book.js";
import { emitSound } from "./sound.js";
import { stakeCentsOfRuntime } from "./stake.js";
import type { PlayerRuntime } from "./types.js";
import type { SearchTarget } from "./containers.js";

/** Host → W calls of the event (the directory wires them; tests read `sent`). Fire-and-forget: the host buffers. */
export interface ResPorts {
  mint(req: ResourceMintRequest): void;
  summary(req: EventSummaryRequest): void;
  state(req: ResStateReport): void;
}

/** What `apply` did with a plan. */
export type ApplyResult = "applied" | "same" | "skipped" | "ignored";

interface HolderSt {
  /** Unbroken time in the zone (OIL.SIDE_HYST_MS). */
  inZoneMs: number;
  /** Presence collected in RUNNING this round (OIL.PRESENCE_MS). */
  presenceMs: number;
  units: number;
  shots0: number;
  movedPx: number;
  lastX: number;
  lastY: number;
}

/** A human that may hold: alive, connected, not sheltered, not frozen in a gate, not shielded (HW §9.5). */
function canHold(m: Match, rt: PlayerRuntime): boolean {
  return !rt.isNpc && rt.pub.alive && rt.connected && !rt.hopped && !hiddenNow(m, rt);
}

/** The session's side (HW §9.4): the entry's side, else its guild, else the user. */
export function sideOf(rt: PlayerRuntime): string {
  return rt.side || rt.guildId || `u:${rt.userId ?? rt.rosterIndex}`;
}

/** Tag of a side for the pills (the guild tag of a holder, a solo raider's nickname). */
function tagOf(rt: PlayerRuntime): string {
  return rt.pub.guild || rt.nickname;
}

/** Of the event's resource. */
export function isResourceItem(it: Pick<ItemLike, "def">): boolean {
  return itemDef(it.def)?.cat === "resource";
}

const UNMINTED = "~";
/** A stack in an event object that is not minted yet (a convoy crate): its ref names the object. */
export function isUnminted(it: Pick<ItemLike, "ref">): boolean {
  return (it.ref ?? "").startsWith(UNMINTED);
}

// ---------------------------------------------------------------- the ledger (HW §9.11)

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const MAX_ROUNDS = 200;

export class EventLedger {
  readonly sides = new Map<string, EventSide & { holderSet: Set<string> }>();
  readonly hits = new Map<string, EventHit>();
  readonly pairs = new Map<string, EventPair>();
  readonly rounds: EventRound[] = [];

  side(side: string, guildId: string | null): EventSide & { holderSet: Set<string> } {
    let s = this.sides.get(side);
    if (!s) {
      s = { side, guildId, units: 0, holders: [], holderSet: new Set(), quotaAtMs: null, firstUnitAtMs: null, lastInZoneAtMs: null };
      this.sides.set(side, s);
    }
    return s;
  }

  pair(a: string, b: string): EventPair {
    const k = pairKey(a, b);
    let p = this.pairs.get(k);
    if (!p) {
      const [x, y] = a < b ? [a, b] : [b, a];
      p = { a: x, b: y, togetherMs: 0, dmgBetween: 0, firstHitAtMs: null, lastHitAtMs: null, deathsBetween: 0, mixedSquadHeld: false };
      this.pairs.set(k, p);
    }
    return p;
  }

  hit(from: string, to: string, dmg: number, fromCanContest: boolean, at: number): void {
    const k = `${from}>${to}>${fromCanContest ? 1 : 0}`;
    const h = this.hits.get(k) ?? { from, to, dmg: 0, fromCanContest };
    h.dmg += dmg;
    this.hits.set(k, h);
    const p = this.pair(from, to);
    p.dmgBetween += dmg;
    p.firstHitAtMs ??= at;
    p.lastHitAtMs = at;
  }

  round(r: EventRound): void {
    if (this.rounds.length < MAX_ROUNDS) this.rounds.push(r);
  }

  summary(): Pick<EventSummaryRequest, "sides" | "hits" | "pairs" | "rounds"> {
    return {
      sides: [...this.sides.values()].map(({ holderSet, ...s }) => ({ ...s, holders: [...holderSet].slice(0, 256) })),
      hits: [...this.hits.values()].map((h) => ({ ...h, dmg: Math.round(h.dmg * 100) / 100 })),
      pairs: [...this.pairs.values()].map((p) => ({ ...p, togetherMs: Math.round(p.togetherMs), dmgBetween: Math.round(p.dmgBetween * 100) / 100 })),
      rounds: this.rounds,
    };
  }
}

// ---------------------------------------------------------------- kind runtimes

interface Valve {
  x: number;
  y: number;
  owner: string | null;
  ownerTag: string;
  capSide: string | null;
  capMs: number;
  npcs: PlayerRuntime[];
}

interface EventObject {
  /** wreck / terminal / opening index. */
  i: number;
  x: number;
  y: number;
  /** Units the object still gives (its share of the cap). */
  left: number;
  /** Open from this room clock (scrap waves; others at the start). */
  openAt: number;
  /** The channel running at it. */
  ch: { rt: PlayerRuntime; at: number; endAt: number; x: number; y: number; nextSoundAt: number } | null;
  /** Vault: the openings done so far. */
  done: number;
}

interface ConvoyRt {
  path: Array<{ x: number; y: number }>;
  leg: number;
  truck: PlayerRuntime | null;
  stopped: boolean;
}

interface LabRt {
  boss: PlayerRuntime | null;
  dmg: Map<PlayerRuntime, number>;
  lastHitAt: number;
  split: boolean;
}

/** The Bank Heist (HW §9.6): the door, the plant channel, the drill (an event object), the openings and their boxes. */
interface VaultRt {
  door: { x: number; y: number };
  plant: { rt: PlayerRuntime; endAt: number; x: number; y: number } | null;
  /** The drill runtime (one per room: a broken one stands up again at the next plant). */
  drill: PlayerRuntime | null;
  /** Room clock the running opening started (the drill drilling), else −1. */
  drillFrom: number;
  openings: number;
}

/** A searchable box of unminted units (a convoy crate, a vault box): its units are minted to the taker. */
interface UnmintedBox {
  t: SearchTarget;
  units: number;
}

/** An awake garrison NPC this close to the pump keeps it GUARDED (its posts ring the pump at 760–900 px). */
export const GARRISON_GUARD_PX = RES_MECH.PUMP_GUARD_PX;
/** The longest step the event's timers take at once (a sleeping room ticks rarely). */
const STEP_MAX_MS = 1_000;
/** Reinforcement spots on the hex edge: this far in, between these fractions of the edge's half-length from its middle (its gate). */
const EDGE_INSET_PX = 360;
const EDGE_U_FROM = 0.45;
const EDGE_U_TO = 0.8;
/** Channel distance (stand at the object) and the move that breaks it. */
const CHANNEL_PX = RES_MECH.OBJECT.REACH_PX;
const CHANNEL_MOVE_TOL_PX = RES_MECH.OBJECT.MOVE_TOL_PX;
/** The convoy truck's armor (RES_MECH.CONVOY.ARMOR_LEVEL) and its plates. */
const TRUCK_ARMOR_DUR = 100_000;

export class ResourceEvents {
  readonly book = new ResBook();
  plan: WorldEventPlan | null = null;
  kind: ResEventKind | null = null;
  state: ResEventState | null = null;
  tier: DeepTier = 2;
  cap = 0;
  def = "";
  w = 1;
  startMs = 0;
  endMs = 0;
  center: { x: number; y: number } | null = null;
  ev: WorldEvent | null = null;
  minted = 0;
  private nextSeq = 1;
  readonly sideUnits = new Map<string, number>();
  readonly quotaTags: string[] = [];
  private readonly quotaSides = new Set<string>();
  readonly ledger = new EventLedger();
  ports: ResPorts | null = null;
  /** What went to W (also with ports: tests and the logs read it). */
  readonly sent = { mints: [] as ResourceMintRequest[], summaries: [] as EventSummaryRequest[], states: [] as ResStateReport[] };
  /** Units that expired on the ground or with a body (MatchEndReport.resExpired). */
  readonly expired: Array<{ ev: string; seqs: number[] }> = [];
  private readonly holders = new Map<PlayerRuntime, HolderSt>();
  private prog = 0;
  private rr = -1;
  private roundN = 0;
  private ctl: KothCtl = KOTH_CTL.IDLE;
  private holderTag = "";
  private readonly npcs: PlayerRuntime[] = [];
  private eventSpawned = 0;
  private reinforced = false;
  private valves: Valve[] = [];
  private objects: EventObject[] = [];
  private convoy: ConvoyRt | null = null;
  private lab: LabRt | null = null;
  private vault: VaultRt | null = null;
  /** Convoy crates and vault boxes: searchable unminted units (minted to the taker within the quota). */
  private readonly boxes: UnmintedBox[] = [];
  /** OIL.SPOTLIGHT: the contest's unbroken time and the next spotlight; OIL.NOISE_PX: the next pump noise. */
  private contestMs = 0;
  private nextSpotAt = 0;
  private nextNoiseAt = 0;
  /** Water: the single wave came. Scrap: the wreck waves whose NPCs came. Crash: the next scanner pass, its last Signal by runtime. */
  private waterWave = false;
  private scrapWaves = 0;
  private nextSignalAt = 0;
  private readonly signals = new Map<PlayerRuntime, number>();
  /** Corpse loot key → the kill (corpse_kill takes). */
  private readonly kills = new Map<string, { user: string; guild: string | null; side: string; kid: string } | null>();
  private lastAux = "";
  private lastClock = -1;

  constructor(private readonly m: Match) {}

  /** Match.close: an event that has not reached DONE by the room's end is summed up now (EXPIRED). */
  closeAtEnd(): void {
    if (this.state === "ACTIVE") this.finish("EXPIRED");
    else if (this.state === "PLANNED" || this.state === "ANNOUNCED") {
      this.state = "DONE";
      if (this.ev) this.ev.state = WEV_STATE.DONE;
    }
  }

  // ---------------------------------------------------------------- plans

  /**
   * A plan of this room's cycle (world/event-runner.ts, every assignment and the raids/open answer). A resource plan
   * runs once: the same id again changes nothing (a `void` one stops it before it starts); a plan the room got later
   * than startsAt − RES_PLAN.SKIP_IF_LATER_THAN_MS, or whose yard set is not the room's, is `skipped` (the runner tells
   * W, which voids it). An event boss stands with the room (Match world.bossEvent): its plan is acknowledged only.
   */
  apply(plan: WorldEventPlan, receivedAt: number): ApplyResult {
    const m = this.m;
    const tile = m.tile;
    if (!tile || !m.world || tile.reopenEmpty) return "ignored";
    if (plan.tileKey !== tile.key || plan.cycle !== m.world.cycleId) return "ignored";
    if (this.plan) {
      if (this.plan.id !== plan.id) return "ignored";
      if (plan.state === "void" && (this.state === "PLANNED" || this.state === "ANNOUNCED")) this.voidEvent();
      return "same";
    }
    if (plan.state === "void") return "ignored";
    if (isBossEventKind(plan.kind)) return m.world.bossEvent === plan.kind ? "applied" : "skipped";
    if (!isResEventKind(plan.kind)) return "ignored";
    if (planSiteKind(plan.kind) !== tile.siteKind || planTooLate(plan, receivedAt)) return "skipped";
    const kind = plan.kind;
    const tier = tile.tier as DeepTier;
    // The plan's cap is W's (RES_EVENTS.CAP_MODE when it was planned); the host bounds it by either reading's cap.
    const cap = Math.min(Math.max(0, Math.floor(plan.cap)), eventCapMax(kind, tier));
    if (cap <= 0) return "skipped";
    this.plan = plan;
    this.kind = kind;
    this.tier = tier;
    this.cap = cap;
    const res = RES_EVENTS.KINDS[kind].resource;
    this.def = resDefId(res);
    this.w = resourceW(res);
    this.startMs = plan.startsAt - m.world.cycleStartsAt;
    this.endMs = plan.endsAt - m.world.cycleStartsAt;
    this.center = this.anchor(kind === "oil" ? "pump" : kind === "water" ? "valve" : kind === "convoy" ? "start" : kind === "scrap" ? "wreck" : kind === "crash" ? "crash" : kind === "vault" ? "vault" : "boss");
    this.state = "PLANNED";
    // HW §9.10: the tile's airdrops keep away from the event (≤ 1, not near its start, not near the yard).
    m.worldEvents.limitForEvent(this.startMs);
    return "applied";
  }

  /** W voided the plan before it started (HW §9.12): nothing more of it. */
  private voidEvent(): void {
    this.state = "VOID";
    if (this.ev) this.ev.state = WEV_STATE.DONE;
  }

  /** The anchors of the room's yard set of a kind. */
  private anchors(k: string): Array<{ x: number; y: number }> {
    const site = this.m.map.site;
    if (!site || !this.kind) return [];
    const set = site.sets.find((s) => s.kind === RES_EVENTS.KINDS[this.kind!].site);
    return (set?.anchors ?? []).filter((a) => a.k === k).map((a) => ({ x: a.x, y: a.y }));
  }

  private anchor(k: string): { x: number; y: number } | null {
    const a = this.anchors(k);
    if (a.length === 0) {
      const site = this.m.map.site;
      return site ? { x: site.rect.x + site.rect.w / 2, y: site.rect.y + site.rect.h / 2 } : null;
    }
    if (k === "valve" || k === "wreck" || k === "terminal") {
      return { x: a.reduce((s, p) => s + p.x, 0) / a.length, y: a.reduce((s, p) => s + p.y, 0) / a.length };
    }
    return a[0]!;
  }

  /** The event is running (its NPCs, its channels, its rounds). */
  get active(): boolean {
    return this.state === "ACTIVE";
  }

  // ---------------------------------------------------------------- per tick

  /**
   * After the world events in Match.step and in a sleeping room's step (world mode): the time since the last call on the
   * room clock (≤ STEP_MAX_MS). Cheap without a plan.
   */
  step(): void {
    const m = this.m;
    const clock = m.clock;
    const dtMs = this.lastClock < 0 ? 0 : Math.max(0, Math.min(STEP_MAX_MS, clock - this.lastClock));
    this.lastClock = clock;
    if (!this.plan || !this.kind || this.state === null || this.state === "DONE" || this.state === "VOID") return;
    if (this.state === "PLANNED" && clock >= 0) this.announce();
    if (this.state === "ANNOUNCED" && clock >= this.startMs) this.start();
    if (this.state !== "ACTIVE") {
      this.publish();
      return;
    }
    switch (this.kind) {
      case "oil":
        this.stepPump(dtMs);
        break;
      case "water":
        this.stepWater(dtMs);
        break;
      case "convoy":
        this.stepConvoy(dtMs);
        break;
      case "scrap":
      case "crash":
        this.stepObjects(dtMs);
        break;
      case "vault":
        this.stepVault();
        break;
      case "lab":
        this.stepLab();
        break;
    }
    this.stepLedger(dtMs);
    if (this.minted >= this.cap) this.finish("DEPLETED");
    else if (clock >= this.endMs || (this.kind === "convoy" && this.convoyExpired())) this.finish("EXPIRED");
    this.publish();
  }

  /** From the cycle start: the public event (the pill counts down to the start) and the yard's garrison. */
  private announce(): void {
    const m = this.m;
    const kind = this.kind!;
    const d = RES_EVENTS.KINDS[kind];
    const ev = new WorldEvent();
    ev.kind = d.wevKind;
    ev.state = WEV_STATE.ANNOUNCED;
    ev.x = Math.round(this.center?.x ?? m.map.width / 2);
    ev.y = Math.round(this.center?.y ?? m.map.height / 2);
    ev.r = kind === "oil" ? OIL.ZONE_R : kind === "water" ? RES_MECH.WATER.VALVE_R : 0;
    ev.at = this.startMs;
    ev.until = this.endMs;
    ev.zone = d.name;
    ev.cap = this.cap;
    this.ev = ev;
    m.state.wev.set(RES_WEV_KEY, ev);
    this.state = "ANNOUNCED";
    this.spawnGarrison();
  }

  private start(): void {
    const m = this.m;
    this.state = "ACTIVE";
    if (this.ev) this.ev.state = WEV_STATE.ACTIVE;
    if (this.kind === "convoy") this.startConvoy();
    if (this.kind === "lab") this.startLab();
    if (this.kind === "scrap" || this.kind === "crash") this.startObjects();
    if (this.kind === "vault") this.startVault();
    this.post("state", { kind: "res_state", eventId: this.plan!.id, matchId: m.state.matchId, state: "active" });
  }

  private finish(end: "DEPLETED" | "EXPIRED"): void {
    const m = this.m;
    this.state = "DONE";
    if (this.ev) {
      this.ev.state = WEV_STATE.DONE;
      this.ev.ctl = KOTH_CTL.IDLE;
    }
    for (const o of this.objects) if (o.ch) this.breakChannel(o, false);
    if (this.vault) {
      if (this.vault.plant) this.say(this.vault.plant.rt, { t: "res_ch", obj: 0, at: 0 });
      this.vault.plant = null;
      this.retireDrill();
    }
    const sum: EventSummaryRequest = {
      eventId: this.plan!.id,
      matchId: m.state.matchId,
      end,
      startedAtMs: Math.max(0, Math.round(this.startMs)),
      endedAtMs: Math.max(0, Math.round(m.clock)),
      minted: this.minted,
      ...this.ledger.summary(),
    };
    if (this.lab && this.lab.dmg.size > 0) sum.bossDmg = this.labShares().map((x) => ({ u: x.rt.userId ?? "", side: sideOf(x.rt), bps: Math.round(x.share * 10_000) })).filter((x) => x.u);
    this.post("summary", sum);
  }

  private post(kind: "mint", req: ResourceMintRequest): void;
  private post(kind: "summary", req: EventSummaryRequest): void;
  private post(kind: "state", req: ResStateReport): void;
  private post(kind: "mint" | "summary" | "state", req: ResourceMintRequest | EventSummaryRequest | ResStateReport): void {
    if (kind === "mint") {
      this.sent.mints.push(req as ResourceMintRequest);
      this.ports?.mint(req as ResourceMintRequest);
    } else if (kind === "summary") {
      this.sent.summaries.push(req as EventSummaryRequest);
      this.ports?.summary(req as EventSummaryRequest);
    } else {
      this.sent.states.push(req as ResStateReport);
      this.ports?.state(req as ResStateReport);
    }
  }

  /** The public WorldEvent (written only when a field changes). */
  private publish(): void {
    const ev = this.ev;
    if (!ev) return;
    const set = <K extends keyof WorldEvent>(k: K, v: WorldEvent[K]) => {
      if (ev[k] !== v) ev[k] = v;
    };
    set("minted", Math.min(0xffff, this.minted));
    set("ctl", this.ctl);
    set("prog", Math.max(0, Math.min(255, Math.round((this.progressFrac()) * 255))));
    set("holder", this.holderTag);
    const aux = this.auxNow();
    if (aux !== this.lastAux) {
      this.lastAux = aux;
      ev.aux = aux;
    }
    if (this.kind === "convoy" && this.convoy?.truck && this.convoy.truck.pub.alive) {
      set("x", Math.round(this.convoy.truck.pub.x));
      set("y", Math.round(this.convoy.truck.pub.y));
    }
  }

  private progressFrac(): number {
    if (this.kind === "oil" || this.kind === "water") return this.prog / OIL.ROUND_MS;
    return 0;
  }

  private auxNow(): string {
    const q = this.quotaTags.length ? this.quotaTags : undefined;
    switch (this.kind) {
      case "water":
        return encodeEventAux({ q, v: this.valves.map((v) => v.ownerTag), vc: this.valves.map((v) => (v.capMs / RES_MECH.WATER.CAPTURE_MS) * 100) });
      case "convoy": {
        const c = this.convoy;
        const t = c?.truck;
        return encodeEventAux({ q, t: t ? (t.pub.hp / Math.max(1, t.pub.maxHp)) * 100 : 0, s: !!c?.stopped, o: this.boxes.length ? this.boxes.map((b) => b.units) : undefined });
      }
      case "scrap":
      case "crash":
        return encodeEventAux({ q, o: this.objects.map((o) => (this.m.clock >= o.openAt ? o.left : -1)) });
      case "vault": {
        const v = this.vault;
        const d = v?.drill && v.drill.pub.alive ? v.drill : null;
        return encodeEventAux({
          q,
          o: [v?.openings ?? 0, ...this.boxes.map((b) => b.units)],
          ...(d ? { d: (d.pub.hp / Math.max(1, d.pub.maxHp)) * 100, dp: v!.drillFrom >= 0 ? (Math.min(1, (this.m.clock - v!.drillFrom) / RES_MECH.VAULT.DRILL_MS)) * 100 : 0 } : {}),
        });
      }
      case "lab": {
        const b = this.lab?.boss;
        return encodeEventAux({ q, b: b ? (b.pub.hp / Math.max(1, b.pub.maxHp)) * 100 : 0 });
      }
      default:
        return encodeEventAux({ q });
    }
  }

  // ---------------------------------------------------------------- NPCs of the event

  /** Spawns allowed now for the event (HW §6.5, §9.7): npcCap, spawnBudget, the human reserve, the kind's npcMax. */
  private npcRoom(n: number): number {
    const m = this.m;
    const t = NPC_TILE.TIERS[this.tier];
    let alive = 0;
    for (const rt of m.allRuntimes()) if (rt.isNpc && rt.pub.alive) alive++;
    const kindMax = Math.min(RES_EVENTS.EVENT_NPC_MAX, RES_EVENTS.KINDS[this.kind!].npcMax) - this.eventSpawned;
    const room = Math.max(0, Math.min(n, t.npcCap - alive, t.spawnBudget - m.npcs.squadSpawns, m.runtimesLeft() - t.humanReserve, kindMax));
    if (room < n) console.warn(`[match ${m.state.matchId}] npc_budget_clip: ${this.kind} wanted ${n} NPCs, spawns ${room}`);
    return room;
  }

  /** `n` marauders of class `cls` at points (one squad member each, holding), counted as the event's. */
  private spawnAt(points: ReadonlyArray<{ x: number; y: number }>, n: number, cls: NpcClass, alertAt?: { x: number; y: number }): PlayerRuntime[] {
    const k = this.npcRoom(n);
    const out: PlayerRuntime[] = [];
    for (let i = 0; i < k; i++) {
      const p = points[i % Math.max(1, points.length)] ?? this.center ?? { x: this.m.map.width / 2, y: this.m.map.height / 2 };
      const post: NpcPost = { id: 20_000 + this.eventSpawned, zone: null, tier: this.tier, kind: "site", x: p.x, y: p.y, patrol: [], size: [1, 1], chance: 1, cls };
      const sq = this.m.npcs.spawnEventSquad(post, 1, alertAt);
      this.eventSpawned += 1;
      out.push(...sq.members);
    }
    this.npcs.push(...out);
    return out;
  }

  private spawnGarrison(): void {
    const kind = this.kind!;
    const t = this.tier;
    const cls = npcClassOfTier(t + 1);
    const pts = this.anchors("npc");
    switch (kind) {
      case "oil": {
        const g = OIL.GARRISON[t];
        this.spawnAt(pts, g.n, g.cls as NpcClass);
        break;
      }
      case "water": {
        const per = RES_MECH.WATER.NPC_PER_VALVE[t as 2 | 3] ?? 2;
        this.valves = this.anchors("valve").slice(0, RES_MECH.WATER.VALVES).map((v) => ({ ...v, owner: null, ownerTag: "", capSide: null, capMs: 0, npcs: [] }));
        for (const v of this.valves) v.npcs = this.spawnAt(ring(v, per, 120), per, cls);
        break;
      }
      case "scrap":
        this.spawnAt(pts, RES_MECH.SCRAP.NPC[t], cls);
        break;
      case "crash":
        this.spawnAt(pts, Math.min(pts.length, RES_EVENTS.KINDS.crash.npcMax), cls);
        break;
      case "vault":
        this.spawnAt(pts, RES_MECH.VAULT.GUARD[t as 3 | 4] ?? 6, cls);
        break;
      case "lab":
        this.spawnAt(pts, RES_MECH.LAB.GUARD, "top");
        break;
      case "convoy":
        break;
    }
  }

  /** An awake NPC of the event within `r` of (x, y). */
  private guardedAt(x: number, y: number, r: number, npcs: readonly PlayerRuntime[] = this.npcs): boolean {
    const r2 = r * r;
    return npcs.some((n) => n.pub.alive && !n.dormant && (n.pub.x - x) ** 2 + (n.pub.y - y) ** 2 <= r2);
  }

  // ---------------------------------------------------------------- holders, rounds and grants

  private holderSt(rt: PlayerRuntime): HolderSt {
    let st = this.holders.get(rt);
    if (!st) {
      st = { inZoneMs: 0, presenceMs: 0, units: 0, shots0: rt.stats.shotsFired, movedPx: 0, lastX: rt.pub.x, lastY: rt.pub.y };
      this.holders.set(rt, st);
    }
    return st;
  }

  /** Units of the event's resource `rt` can take now: a free slot / stack room (the lot `ref`) and the load. */
  private fitOf(rt: PlayerRuntime, ref: string, want: number): { n: number; why: "full" | "heavy" | null } {
    const byLoad = unitsForLoad(this.w, LOAD.MAX - rt.self.load);
    const probe = makeItem(this.def, { qty: want, ref });
    const slots = rt.self.slots;
    let bySlots = 0;
    {
      const d = itemDef(this.def)!;
      // planPlace without applying: count stack room of the lot and empty storage slots.
      const keys = [...Array.from({ length: 4 }, (_, i) => `p${i}`), ...Array.from({ length: 20 }, (_, i) => `b${i}`)];
      const bag = slots.get("bp") ? (itemDef(slots.get("bp")!.def)?.bpLevel ?? 0) : 0;
      const cap = [0, 6, 10, 16, 20][bag] ?? 0;
      for (const k of keys) {
        if (k.startsWith("b") && Number(k.slice(1)) >= cap) continue;
        const cur = slots.get(k);
        if (!cur) bySlots += d.stack;
        else if (cur.def === probe.def && (cur.ref ?? "") === ref && !(cur.flags & 3)) bySlots += Math.max(0, d.stack - cur.qty);
        if (bySlots >= want) break;
      }
    }
    const n = Math.max(0, Math.min(want, byLoad, bySlots));
    return { n, why: n >= want ? null : byLoad < bySlots ? "heavy" : "full" };
  }

  /** The mint lot of `rt` for this event (mu = rt, mg = its guild by session snapshot, acq [mint]). */
  private mintRef(rt: PlayerRuntime): string {
    const prov: ResProv = { ev: this.plan!.id, def: this.def, mu: rt.userId ?? "", mg: rt.guildId ?? null, acq: ["mint"] };
    return this.book.ref(prov, this.carrierOf(rt));
  }

  private carrierOf(rt: PlayerRuntime): ResCarrier {
    return { user: rt.userId ?? `r${rt.rosterIndex}`, guild: rt.guildId ?? null, side: sideOf(rt) };
  }

  /** Mints `n` units to `rt` (into its slots; what does not fit falls at its feet). Returns the units minted. */
  private grant(rt: PlayerRuntime, n: number): number {
    const m = this.m;
    const k = Math.min(n, this.cap - this.minted);
    if (k <= 0 || !rt.userId) return 0;
    const ref = this.mintRef(rt);
    const seqs = Array.from({ length: k }, () => this.nextSeq++);
    this.minted += k;
    this.book.add(ref, seqs);
    const item = makeItem(this.def, { qty: k, ref });
    const placed = placeItem(rt, item, k).placed;
    if (placed < k) {
      const at = dropSpot(m, rt.pub.x, rt.pub.y, Math.floor(m.rng() * 12));
      spawnGroundItem(m, { ...item, qty: k - placed }, at.x, at.y, rt);
    }
    syncPublic(rt);
    const side = sideOf(rt);
    this.sideUnits.set(side, (this.sideUnits.get(side) ?? 0) + k);
    const ls = this.ledger.side(side, rt.guildId ?? null);
    ls.units += k;
    ls.holderSet.add(rt.userId);
    ls.firstUnitAtMs ??= Math.round(m.clock);
    this.holderSt(rt).units += k;
    this.post("mint", { eventId: this.plan!.id, matchId: m.state.matchId, atMs: Math.max(0, Math.round(m.clock)), units: seqs.map((seq) => ({ seq, userId: rt.userId!, entryId: rt.entryId, guildId: rt.guildId ?? null })) });
    this.say(rt, { t: "res", def: this.def, qty: k });
    this.checkQuota(side, rt);
    return k;
  }

  /** The side's quota (SIDE_QUOTA): reached → no more grants for it, the pill names it. */
  private quotaLeft(side: string): number {
    return Math.max(0, sideQuotaUnits(this.cap) - (this.sideUnits.get(side) ?? 0));
  }

  private checkQuota(side: string, rt: PlayerRuntime): void {
    if (this.quotaLeft(side) > 0 || this.quotaSides.has(side)) return;
    this.quotaSides.add(side);
    const tag = tagOf(rt);
    this.quotaTags.push(tag);
    this.ledger.side(side, rt.guildId ?? null).quotaAtMs = Math.round(this.m.clock);
    for (const h of this.m.allRuntimes()) if (!h.isNpc && h.pub.alive && sideOf(h) === side) this.say(h, { t: "res_quota", kind: this.kind!, tag });
  }

  private say(rt: PlayerRuntime, msg: ResEvMsg): void {
    if (!rt.isNpc) this.m.emit({ type: "res", to: rt.rosterIndex, msg });
  }

  /**
   * One tick of a KOTH zone (the pump, a water side's valves): the holders' times, the control state, the progress
   * and, at a round's end, kothRound's grants. `inZone(rt)` — the holder stands in the zone this tick.
   */
  private stepKoth(dtMs: number, inZone: (rt: PlayerRuntime) => boolean, guarded: boolean, onlySide: string | null): void {
    const m = this.m;
    const nowMs = m.now();
    const list: Array<{ rt: PlayerRuntime; st: HolderSt }> = [];
    for (const rt of m.allRuntimes()) {
      if (rt.isNpc) continue;
      const st = this.holders.get(rt);
      const zone = canHold(m, rt) && inZone(rt) && (onlySide === null || sideOf(rt) === onlySide);
      if (!zone) {
        if (st) st.inZoneMs = 0;
        continue;
      }
      const s = this.holderSt(rt);
      s.inZoneMs += dtMs;
      s.movedPx += Math.hypot(rt.pub.x - s.lastX, rt.pub.y - s.lastY);
      s.lastX = rt.pub.x;
      s.lastY = rt.pub.y;
      list.push({ rt, st: s });
      this.ledger.side(sideOf(rt), rt.guildId ?? null).lastInZoneAtMs = Math.round(m.clock);
    }
    const holders = (fit: boolean): KothHolder[] =>
      list.map(({ rt, st }) => ({
        id: rt.rosterIndex,
        side: sideOf(rt),
        inZoneMs: st.inZoneMs,
        presenceMs: st.presenceMs,
        inputAgoMs: Math.max(0, nowMs - (rt.lastInputAt ?? nowMs)),
        staked: canContest(rt.level, stakeCentsOfRuntime(m, rt)),
        units: st.units,
        fit: fit ? this.fitOf(rt, this.mintRef(rt), OIL.PER_HOLDER).n : 0,
      }));
    const view = kothCtl(holders(false), guarded);
    this.ctl = view.ctl;
    if (view.ctl === KOTH_CTL.RUNNING) {
      const side = view.sides[0]!;
      for (const { rt, st } of list) if (sideOf(rt) === side) st.presenceMs += dtMs;
      const tagRt = list.find((x) => sideOf(x.rt) === side)?.rt;
      this.holderTag = tagRt ? tagOf(tagRt) : "";
      // A party of two sides holding together (A-3 mixed squad).
      for (const { rt } of list) {
        if (!rt.partyId) continue;
        for (const o of m.allRuntimes()) {
          if (o !== rt && !o.isNpc && o.partyId === rt.partyId && sideOf(o) !== sideOf(rt)) this.ledger.pair(sideOf(rt), sideOf(o)).mixedSquadHeld = true;
        }
      }
    } else if (view.ctl !== KOTH_CTL.CONTESTED) {
      this.holderTag = "";
    }
    const adv = kothAdvance(this.prog, dtMs, view.ctl);
    this.prog = adv.prog;
    for (let r = 0; r < adv.rounds; r++) this.roundEnd(list, holders(true), guarded);
  }

  private roundEnd(list: Array<{ rt: PlayerRuntime; st: HolderSt }>, holders: KothHolder[], guarded: boolean): void {
    const m = this.m;
    const res = kothRound({ holders, guarded, cap: this.cap, minted: this.minted, sideMinted: Object.fromEntries(this.sideUnits), rrFrom: this.rr });
    this.rr = res.rrNext;
    let granted = 0;
    for (const g of res.grants) {
      const rt = m.rosterRuntime(g.id);
      if (rt) granted += this.grant(rt, g.units);
    }
    if (res.lost && res.side) {
      for (const { rt } of list) {
        if (sideOf(rt) !== res.side) continue;
        const f = this.fitOf(rt, this.mintRef(rt), 1);
        if (f.n < 1 && f.why) this.say(rt, { t: "res_full", why: f.why, kind: this.kind! });
      }
    }
    this.ledger.round({
      n: this.roundN++,
      atMs: Math.round(m.clock),
      ctl: res.ctl,
      side: res.side,
      granted,
      holders: list.filter(({ rt }) => !!rt.userId).map(({ rt, st }) => ({ u: rt.userId!, side: sideOf(rt), presenceMs: Math.round(st.presenceMs), shots: Math.max(0, rt.stats.shotsFired - st.shots0), movedPx: Math.round(st.movedPx) })),
    });
    for (const { rt, st } of list) {
      st.presenceMs = 0;
      st.shots0 = rt.stats.shotsFired;
      st.movedPx = 0;
    }
    for (const st of this.holders.values()) st.presenceMs = 0;
    // OIL.REINFORCE: at REINFORCE_AT of the cap given out, the reinforcement comes from the hex edge nearest the yard
    // (HW §9.5 «от края гекса (не от ворот)»: hexEdgePoints, away from its gate), alerted toward the pump.
    if (this.kind === "oil" && !this.reinforced && this.minted >= this.cap * OIL.REINFORCE_AT) {
      this.reinforced = true;
      const n = OIL.REINFORCE[this.tier];
      this.spawnAt(this.hexEdgePoints(n), n, OIL.GARRISON[this.tier].cls as NpcClass, this.center ?? undefined);
    }
  }

  /**
   * `n` free spots just inside the hex edge nearest the yard (HW §9.5): along that edge on both sides of its middle — the
   * gate of an edge with a neighbour — between EDGE_U_FROM and EDGE_U_TO of the edge's half-length, EDGE_INSET_PX in.
   */
  hexEdgePoints(n: number): Array<{ x: number; y: number }> {
    const m = this.m;
    const c = this.center ?? { x: m.map.width / 2, y: m.map.height / 2 };
    if (!m.map.shape) return this.anchors("wave");
    const slot = hexNearestEdge(c.x, c.y);
    const R = m.map.shape.r;
    const out: Array<{ x: number; y: number }> = [];
    const k = Math.max(1, n);
    for (let i = 0; i < k; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      const step = Math.floor(i / 2) / Math.max(1, Math.ceil(k / 2) - 1);
      const u = side * Math.round((R / 2) * (EDGE_U_FROM + (EDGE_U_TO - EDGE_U_FROM) * Math.min(1, step)));
      const p = edgeToXY(slot, u, EDGE_INSET_PX);
      const at = dropSpot(m, p.x, p.y, i);
      out.push(inHex(at.x, at.y) ? at : p);
    }
    return out;
  }

  private stepPump(dtMs: number): void {
    const m = this.m;
    const c = this.center;
    if (!c) return;
    const r2 = OIL.ZONE_R * OIL.ZONE_R;
    // GUARDED (HW §9.5): the garrison stands on the yard's posts 760–900 px from the pump (map/hex/site.ts), so an
    // awake one within GARRISON_GUARD_PX of it holds the pump — clear the guards first.
    const guarded = this.guardedAt(c.x, c.y, GARRISON_GUARD_PX);
    const inZone = (rt: PlayerRuntime) => (rt.pub.x - c.x) ** 2 + (rt.pub.y - c.y) ** 2 <= r2;
    this.stepKoth(dtMs, inZone, guarded, null);
    // OIL.NOISE_PX: the running pump is heard far (a world sound: a sector and a band, never a position).
    if (this.ctl === KOTH_CTL.RUNNING && m.clock >= this.nextNoiseAt) {
      this.nextNoiseAt = m.clock + OIL.NOISE_EVERY_MS;
      emitSound(m, null, SoundKind.extract, c.x, c.y, OIL.PUMP_SOUND_VARIANT, { rangeMult: OIL.NOISE_PX / baseSoundRadius(SoundKind.extract) });
    }
    // OIL.SPOTLIGHT: after AFTER_MS of an unbroken contest, every EVERY_MS — the holders through the fog.
    if (this.ctl === KOTH_CTL.CONTESTED) {
      this.contestMs += dtMs;
      if (this.contestMs >= OIL.SPOTLIGHT.AFTER_MS && m.clock >= this.nextSpotAt) {
        this.nextSpotAt = m.clock + OIL.SPOTLIGHT.EVERY_MS;
        this.spotlight(c, inZone);
      }
    } else {
      this.contestMs = 0;
      this.nextSpotAt = 0;
    }
  }

  /** The contested pump's holders (positions only) to every human within ZONE_R + SPOTLIGHT.RADIUS_PX of it. */
  private spotlight(c: { x: number; y: number }, inZone: (rt: PlayerRuntime) => boolean): void {
    const m = this.m;
    const holders = m.allRuntimes().filter((rt) => !rt.isNpc && canHold(m, rt) && inZone(rt));
    if (holders.length === 0) return;
    const reach = OIL.ZONE_R + OIL.SPOTLIGHT.RADIUS_PX;
    for (const to of m.allRuntimes()) {
      if (to.isNpc || !to.pub.alive || to.hopped || (to.pub.x - c.x) ** 2 + (to.pub.y - c.y) ** 2 > reach * reach) continue;
      const pts: number[] = [];
      for (const h of holders) {
        if (h === to || pts.length >= 2 * OIL.SPOTLIGHT.MAX_PTS) continue;
        pts.push(Math.round(h.pub.x), Math.round(h.pub.y));
      }
      if (pts.length > 0) m.emit({ type: "spotlight", to: to.rosterIndex, pts });
    }
  }

  // ---------------------------------------------------------------- water (HW §9.6)

  private stepWater(dtMs: number): void {
    const m = this.m;
    const W = RES_MECH.WATER;
    const r2 = W.VALVE_R * W.VALVE_R;
    const nowMs = m.now();
    for (const v of this.valves) {
      const here = m.allRuntimes().filter((rt) => canHold(m, rt) && (rt.pub.x - v.x) ** 2 + (rt.pub.y - v.y) ** 2 <= r2 && nowMs - (rt.lastInputAt ?? nowMs) <= OIL.INPUT_MS);
      // CONTEST_MIN: when a staked holder stands here, only staked holders count.
      const staked = here.filter((rt) => canContest(rt.level, stakeCentsOfRuntime(m, rt)));
      const pool = staked.length > 0 ? staked : here;
      const sides = [...new Set(pool.map(sideOf))];
      if (this.guardedAt(v.x, v.y, W.VALVE_R, v.npcs) || sides.length !== 1) {
        v.capSide = null;
        v.capMs = 0;
        continue;
      }
      const side = sides[0]!;
      if (side === v.owner) {
        v.capSide = null;
        v.capMs = 0;
        continue;
      }
      if (v.capSide !== side) {
        v.capSide = side;
        v.capMs = 0;
      }
      v.capMs += dtMs;
      if (v.capMs >= W.CAPTURE_MS) {
        v.owner = side;
        v.ownerTag = tagOf(pool.find((rt) => sideOf(rt) === side)!);
        v.capSide = null;
        v.capMs = 0;
      }
    }
    // A side holding HOLD_FOR_ROUNDS valves runs rounds for its holders at its valves.
    const count = new Map<string, number>();
    for (const v of this.valves) if (v.owner) count.set(v.owner, (count.get(v.owner) ?? 0) + 1);
    const major = [...count.entries()].find(([, n]) => n >= W.HOLD_FOR_ROUNDS)?.[0] ?? null;
    if (!major) {
      this.ctl = this.valves.some((v) => v.capSide !== null) ? KOTH_CTL.CONTESTED : KOTH_CTL.IDLE;
      this.holderTag = "";
      for (const st of this.holders.values()) st.inZoneMs = 0;
      return;
    }
    const mine = this.valves.filter((v) => v.owner === major);
    // RES_MECH.WATER.WAVE (HW §9.6 «одна волна из 4»): once, when a side first holds two valves — from the yard's rim
    // (the waterworks set's `wave` points), alerted toward the side's valves.
    if (!this.waterWave) {
      this.waterWave = true;
      const at = { x: mine.reduce((a, v) => a + v.x, 0) / mine.length, y: mine.reduce((a, v) => a + v.y, 0) / mine.length };
      this.spawnAt(this.anchors("wave"), W.WAVE, npcClassOfTier(this.tier + 1), at);
    }
    this.stepKoth(dtMs, (rt) => mine.some((v) => (rt.pub.x - v.x) ** 2 + (rt.pub.y - v.y) ** 2 <= r2), false, major);
  }

  // ---------------------------------------------------------------- convoy (HW §9.6)

  private startConvoy(): void {
    const m = this.m;
    const C = RES_MECH.CONVOY;
    const site = m.map.site;
    const flat = site?.convoyPath ?? [];
    const path: Array<{ x: number; y: number }> = [];
    for (let i = 0; i + 1 < flat.length; i += 2) path.push({ x: flat[i]!, y: flat[i + 1]! });
    if (path.length < 2) {
      this.convoy = { path, leg: 0, truck: null, stopped: true };
      return;
    }
    const start = path[0]!;
    const truck = m.addNpc({ nickname: EVENT_OBJECT.truck.nick, x: start.x, y: start.y });
    truck.pub.role = NPC_ROLE.MARAUDER;
    const hp = C.HP[this.tier as 2 | 3] ?? C.HP[2];
    truck.pub.hp = hp;
    truck.pub.maxHp = hp;
    truck.self.slots.set("armor", toInvItem(makeItem(`armor_${C.ARMOR_LEVEL}`, { flags: 1, dur: TRUCK_ARMOR_DUR })));
    // An event object: its HP 0 stops the convoy — no kill credit, no body (death.ts).
    truck.eventObject = true;
    truck.hitR = EVENT_OBJECT.truck.hitR;
    syncPublic(truck);
    this.npcs.push(truck);
    this.convoy = { path, leg: 1, truck, stopped: false };
    // The escort: a squad patrolling the route ahead (every ~1 000 px of it).
    const route = path.filter((_, i) => i % 6 === 0);
    const n = this.npcRoom(C.ESCORT[this.tier as 2 | 3] ?? C.ESCORT[2]);
    if (n > 0) {
      const post: NpcPost = { id: 20_000 + this.eventSpawned, zone: null, tier: this.tier, kind: "site", x: start.x, y: start.y, patrol: route.slice(1), size: [n, n], chance: 1, cls: npcClassOfTier(this.tier + 1) };
      const sq = m.npcs.spawnEventSquad(post, n);
      this.eventSpawned += n;
      this.npcs.push(...sq.members);
    }
  }

  private stepConvoy(dtMs: number): void {
    const c = this.convoy;
    if (!c || c.stopped || !c.truck) return;
    const t = c.truck;
    if (!t.pub.alive) {
      this.stopConvoy(t.pub.x, t.pub.y);
      return;
    }
    let step = (RES_MECH.CONVOY.SPEED_PX_S * dtMs) / 1000;
    while (step > 0 && c.leg < c.path.length) {
      const to = c.path[c.leg]!;
      const dx = to.x - t.pub.x;
      const dy = to.y - t.pub.y;
      const d = Math.hypot(dx, dy);
      if (d <= step) {
        t.pub.x = to.x;
        t.pub.y = to.y;
        step -= d;
        c.leg++;
      } else {
        t.pub.x += (dx / d) * step;
        t.pub.y += (dy / d) * step;
        t.pub.aim = Math.atan2(dy, dx);
        step = 0;
      }
    }
    t.movedAt = this.m.clock;
  }

  private convoyExpired(): boolean {
    const c = this.convoy;
    return !!c && !c.stopped && !!c.truck && c.truck.pub.alive && c.leg >= c.path.length;
  }

  /** The truck is down: the crates spill around it (their units are minted on the take). */
  private stopConvoy(x: number, y: number): void {
    const m = this.m;
    const c = this.convoy!;
    c.stopped = true;
    eventObjectUnits("convoy", this.tier, this.cap).forEach((n, i) => {
      const at = dropSpot(m, x, y, i * 2 + 1);
      this.addBox(`cv${i + 1}`, `${UNMINTED}c${i}`, at, n, RES_MECH.CONVOY.SEARCH_MS, "Supply crate");
    });
    emitSound(m, null, SoundKind.explosion, x, y, DROP.SOUND_VARIANT, { rangeMult: DROP.SOUND_RANGE_MULT });
  }

  /** A searchable box of `n` unminted units (`ref` names it): a convoy crate, a vault box. */
  private addBox(id: string, ref: string, at: { x: number; y: number }, n: number, openMs: number, label: string): void {
    const item = makeItem(this.def, { qty: n, ref });
    const t = this.m.containers.addSupplyDrop(id, at.x, at.y, splitStacks(item));
    t.openMs = openMs;
    if (t.corpse) t.corpse.label = label;
    this.boxes.push({ t, units: n });
  }

  // ---------------------------------------------------------------- scrap, crash, vault (HW §9.6)

  private startObjects(): void {
    const kind = this.kind!;
    const shares = eventObjectUnits(kind, this.tier, this.cap);
    const pts = kind === "scrap" ? this.anchors("wreck") : this.anchors("terminal");
    const S = RES_MECH.SCRAP;
    this.objects = shares.map((left, i) => {
      const p = pts[i % Math.max(1, pts.length)] ?? this.center ?? { x: 0, y: 0 };
      const wave = kind === "scrap" ? Math.floor(i / S.WAVE_SIZE) : 0;
      return { i, x: p.x, y: p.y, left, openAt: this.startMs + (kind === "scrap" ? (S.WAVE_AT_MS[wave] ?? 0) : 0), ch: null, done: 0 };
    });
  }

  /** The channel length of an object of the kind. */
  private channelMs(): number {
    switch (this.kind) {
      case "scrap":
        return RES_MECH.SCRAP.CHANNEL_MS;
      case "crash":
        return RES_MECH.CRASH.HACK_MS;
      default:
        return 0;
    }
  }

  /** F near an open event object: its channel starts (Match.interact asks first). True when handled. */
  interact(rt: PlayerRuntime): boolean {
    const m = this.m;
    if (this.state !== "ACTIVE" || rt.isNpc || !rt.pub.alive) return false;
    if (this.kind === "vault") return this.interactVault(rt);
    if (this.objects.length === 0) return false;
    const r2 = CHANNEL_PX * CHANNEL_PX;
    const o = this.objects.find((x) => x.left > 0 && m.clock >= x.openAt && (rt.pub.x - x.x) ** 2 + (rt.pub.y - x.y) ** 2 <= r2);
    if (!o) return false;
    if (o.ch) return o.ch.rt === rt;
    const side = sideOf(rt);
    if (this.quotaLeft(side) <= 0) {
      this.say(rt, { t: "res_quota", kind: this.kind!, tag: tagOf(rt) });
      return true;
    }
    // CONTEST_MIN: a raider without a stake never blocks a staked side by standing there (HW §9.6).
    const at = m.clock;
    const len = this.channelMs();
    o.ch = { rt, at, endAt: at + len, x: rt.pub.x, y: rt.pub.y, nextSoundAt: at + RES_MECH.SCRAP.SOUND_EVERY_MS };
    this.say(rt, { t: "res_ch", obj: o.i, at: o.ch.endAt });
    return true;
  }

  private breakChannel(o: EventObject, keepLoss: boolean, loss = 0): void {
    const ch = o.ch;
    if (!ch) return;
    if (keepLoss && loss > 0) {
      // Damage takes `loss` of the progress: the next channel at it starts that far ahead (scrap 50 %, crash 20 %).
      const done = this.m.clock - ch.at;
      const kept = Math.max(0, done * (1 - loss));
      (o as EventObject & { carry?: number }).carry = kept;
    }
    o.ch = null;
    this.say(ch.rt, { t: "res_ch", obj: o.i, at: 0 });
  }

  private stepObjects(_dtMs: number): void {
    const m = this.m;
    if (this.kind === "scrap") this.scrapWaveNpcs();
    if (this.kind === "crash") this.scanner();
    for (const o of this.objects) {
      const ch = o.ch;
      if (!ch) continue;
      const rt = ch.rt;
      if (!rt.pub.alive || !canHold(m, rt) || Math.hypot(rt.pub.x - ch.x, rt.pub.y - ch.y) > CHANNEL_MOVE_TOL_PX) {
        this.breakChannel(o, false);
        continue;
      }
      const carry = (o as EventObject & { carry?: number }).carry ?? 0;
      if (carry > 0) {
        ch.endAt -= carry;
        (o as EventObject & { carry?: number }).carry = 0;
      }
      if (this.kind === "scrap" && m.clock >= ch.nextSoundAt) {
        ch.nextSoundAt = m.clock + RES_MECH.SCRAP.SOUND_EVERY_MS;
        emitSound(m, rt, SoundKind.explosion, o.x, o.y, DROP.SOUND_VARIANT);
      }
      if (m.clock < ch.endAt) continue;
      o.ch = null;
      const give = Math.min(o.left, this.quotaLeft(sideOf(rt)));
      o.left -= this.objectGrant(rt, give);
    }
  }

  /** SCRAP.NPC_PER_WAVE (HW §9.6 «плюс по 2 на волну»): each wave of wrecks opening brings its NPCs to its wrecks. */
  private scrapWaveNpcs(): void {
    const S = RES_MECH.SCRAP;
    const clock = this.m.clock;
    while (this.scrapWaves < S.WAVE_AT_MS.length && clock >= this.startMs + S.WAVE_AT_MS[this.scrapWaves]!) {
      const w = this.scrapWaves++;
      const wrecks = this.objects.filter((o) => Math.floor(o.i / S.WAVE_SIZE) === w);
      const pts = wrecks.flatMap((o) => ring(o, 2, 220));
      this.spawnAt(pts.length ? pts : this.anchors("npc"), S.NPC_PER_WAVE, npcClassOfTier(this.tier + 1));
    }
  }

  /**
   * The Satellite Crash scanner (HW §9.6): every SIGNAL_EVERY_MS each human hears the Signal (crashSignal) of the
   * nearest unhacked terminal within SCANNER_PX — a personal notice, sent only when it changes (−1: none in range).
   */
  private scanner(): void {
    const m = this.m;
    if (m.clock < this.nextSignalAt) return;
    this.nextSignalAt = m.clock + RES_MECH.CRASH.SIGNAL_EVERY_MS;
    const open = this.objects.filter((o) => o.left > 0 && m.clock >= o.openAt);
    for (const rt of m.allRuntimes()) {
      if (rt.isNpc || !rt.pub.alive || rt.hopped) continue;
      let best = Infinity;
      for (const o of open) best = Math.min(best, Math.hypot(rt.pub.x - o.x, rt.pub.y - o.y));
      const sig = crashSignal(best) ?? -1;
      if ((this.signals.get(rt) ?? -1) === sig) continue;
      this.signals.set(rt, sig);
      this.say(rt, { t: "res_sig", s: sig });
    }
  }

  // ---------------------------------------------------------------- Bank Heist (HW §9.6)

  private startVault(): void {
    const door = this.anchors("drill")[0] ?? this.center ?? { x: this.m.map.width / 2, y: this.m.map.height / 2 };
    this.vault = { door: { x: door.x, y: door.y }, plant: null, drill: null, drillFrom: -1, openings: 0 };
  }

  /** F at the vault door: the PLANT_MS channel (no drill standing, openings left). */
  private interactVault(rt: PlayerRuntime): boolean {
    const v = this.vault;
    if (!v || v.openings >= RES_MECH.VAULT.OPENINGS) return false;
    const r2 = CHANNEL_PX * CHANNEL_PX;
    if ((rt.pub.x - v.door.x) ** 2 + (rt.pub.y - v.door.y) ** 2 > r2) return false;
    if (v.plant) return v.plant.rt === rt;
    if (v.drill?.pub.alive) return true;
    const endAt = this.m.clock + RES_MECH.VAULT.PLANT_MS;
    v.plant = { rt, endAt, x: rt.pub.x, y: rt.pub.y };
    this.say(rt, { t: "res_ch", obj: 0, at: endAt });
    return true;
  }

  private stepVault(): void {
    const m = this.m;
    const v = this.vault;
    if (!v) return;
    const V = RES_MECH.VAULT;
    const pl = v.plant;
    if (pl) {
      const rt = pl.rt;
      if (!rt.pub.alive || !canHold(m, rt) || Math.hypot(rt.pub.x - pl.x, rt.pub.y - pl.y) > CHANNEL_MOVE_TOL_PX) {
        v.plant = null;
        this.say(rt, { t: "res_ch", obj: 0, at: 0 });
      } else if (m.clock >= pl.endAt) {
        v.plant = null;
        this.say(rt, { t: "res_ch", obj: 0, at: 0 });
        this.standDrill();
      }
    }
    const d = v.drill;
    if (!d || !d.pub.alive || v.drillFrom < 0) return;
    if (m.clock < v.drillFrom + V.DRILL_MS) return;
    // An opening: a fifth of the cap into a vault box at the door, the alarm wave; the drill goes on with the next.
    const share = eventObjectUnits("vault", this.tier, this.cap)[v.openings] ?? 0;
    v.openings++;
    const at = dropSpot(m, v.door.x, v.door.y, v.openings * 3);
    if (share > 0) this.addBox(`vb${v.openings}`, `${UNMINTED}v${v.openings}`, at, share, V.SEARCH_MS, "Vault box");
    this.spawnAt(this.anchors("wave"), V.ALARM_WAVE, npcClassOfTier(this.tier + 1), v.door);
    emitSound(m, null, SoundKind.extract, v.door.x, v.door.y, 0);
    if (v.openings >= V.OPENINGS) this.retireDrill();
    else v.drillFrom = m.clock;
  }

  /** The drill stands at the door with DRILL_HP (an event object, one runtime per room) and starts an opening. */
  private standDrill(): void {
    const m = this.m;
    const v = this.vault!;
    const V = RES_MECH.VAULT;
    let d = v.drill;
    if (!d) {
      if (m.runtimesLeft() <= NPC_TILE.TIERS[this.tier].humanReserve) return;
      d = m.addNpc({ nickname: EVENT_OBJECT.drill.nick, x: v.door.x, y: v.door.y });
      d.pub.role = NPC_ROLE.MARAUDER;
      d.eventObject = true;
      d.hitR = EVENT_OBJECT.drill.hitR;
      v.drill = d;
    }
    d.pub.x = d.prevX = v.door.x;
    d.pub.y = d.prevY = v.door.y;
    d.pub.hp = V.DRILL_HP;
    d.pub.maxHp = V.DRILL_HP;
    d.pub.alive = true;
    syncPublic(d);
    v.drillFrom = m.clock;
  }

  /** The drill leaves the map (all openings done, the event over) without a body. */
  private retireDrill(): void {
    const d = this.vault?.drill;
    if (d?.pub.alive) {
      d.pub.alive = false;
      d.pub.hp = 0;
      syncPublic(d);
    }
    if (this.vault) this.vault.drillFrom = -1;
  }

  /** death.ts: an event object went down (the truck: the convoy stops at its next step; the drill: the opening is lost). */
  onObjectDown(rt: PlayerRuntime, _by: PlayerRuntime | null): void {
    const v = this.vault;
    if (v && rt === v.drill) v.drillFrom = -1;
  }

  /** An object's units to its raider within the quota; what does not fit falls at the feet. Returns the units given. */
  private objectGrant(rt: PlayerRuntime, n: number): number {
    const k = Math.min(n, this.quotaLeft(sideOf(rt)), this.cap - this.minted);
    return k > 0 ? this.grant(rt, k) : 0;
  }

  // ---------------------------------------------------------------- Serum Lab (HW §9.6)

  private startLab(): void {
    const m = this.m;
    const L = RES_MECH.LAB;
    const at = this.anchor("boss") ?? this.center ?? { x: m.map.width / 2, y: m.map.height / 2 };
    if (this.npcRoom(1) < 1) return;
    const boss = m.addNpc({ nickname: "Chemist", x: at.x, y: at.y });
    this.eventSpawned++;
    boss.pub.role = NPC_ROLE.BOSS;
    boss.pub.hp = L.HP;
    boss.pub.maxHp = L.HP;
    boss.self.slots.set("w1", toInvItem(makeItem("rifle", { flags: 1, rarity: 2 })));
    syncPublic(boss);
    this.npcs.push(boss);
    this.lab = { boss, dmg: new Map(), lastHitAt: m.clock, split: false };
    this.spawnAt(this.anchors("wave"), L.WAVE, "top", at);
  }

  private stepLab(): void {
    const lab = this.lab;
    const m = this.m;
    if (!lab?.boss) return;
    const b = lab.boss;
    if (!b.pub.alive) {
      if (!lab.split) this.splitCases();
      return;
    }
    // RES_PLAN.BOSS_RESET_MS without hits: the HP is full again and the damage book starts over.
    if (b.pub.hp < b.pub.maxHp && m.clock - lab.lastHitAt >= RES_PLAN.BOSS_RESET_MS) {
      b.pub.hp = b.pub.maxHp;
      lab.dmg.clear();
    }
  }

  private labShares(): Array<{ rt: PlayerRuntime; share: number }> {
    const lab = this.lab!;
    const total = [...lab.dmg.values()].reduce((s, d) => s + d, 0);
    if (!(total > 0)) return [];
    return [...lab.dmg.entries()].map(([rt, d]) => ({ rt, share: d / total }));
  }

  /**
   * The Chemist died: the cases by side damage (≥ MIN_DMG_SHARE), each side ≤ its quota; inside a side by damage. Only
   * damagers still in the room and alive take cases: one who died, extracted or hopped away has no hands here (a grant
   * into a gone runtime's slots would burn its units as MIA at the room's end and take them from the sides still
   * fighting) — his share goes to the rest by weight.
   */
  private splitCases(): void {
    const lab = this.lab!;
    lab.split = true;
    const L = RES_MECH.LAB;
    const here = (rt: PlayerRuntime) => !rt.isNpc && rt.pub.alive && !rt.hopped && !rt.exitReport;
    const shares = this.labShares().filter((x) => x.share >= L.MIN_DMG_SHARE && !!x.rt.userId && here(x.rt));
    const bySide: Record<string, number> = {};
    for (const s of shares) bySide[sideOf(s.rt)] = (bySide[sideOf(s.rt)] ?? 0) + s.share;
    const { alloc } = splitByWeight(this.cap - this.minted, bySide, sideQuotaUnits(this.cap));
    for (const [side, n] of Object.entries(alloc)) {
      if (n <= 0) continue;
      const mates = shares.filter((s) => sideOf(s.rt) === side);
      const inner = splitByWeight(n, Object.fromEntries(mates.map((s) => [String(s.rt.rosterIndex), s.share])));
      for (const s of mates) {
        const k = inner.alloc[String(s.rt.rosterIndex)] ?? 0;
        if (k > 0) this.grant(s.rt, k);
      }
    }
  }

  // ---------------------------------------------------------------- the ledger's area (HW §9.11)

  /** The contest area: the zone + CONTEST_ZONE_EXTRA_PX (the convoy: around the truck and its crates). */
  private inArea(x: number, y: number): boolean {
    const extra = OIL.CONTEST_ZONE_EXTRA_PX;
    if (this.kind === "convoy") {
      const c = this.convoy;
      const pts = [...(c?.truck && c.truck.pub.alive ? [c.truck.pub] : []), ...this.boxes.map((b) => ({ x: b.t.x, y: b.t.y }))];
      return pts.some((p) => (p.x - x) ** 2 + (p.y - y) ** 2 <= extra * extra);
    }
    const c = this.center;
    if (!c) return false;
    const yard = this.m.map.site?.rect;
    if (yard && x >= yard.x - extra && x <= yard.x + yard.w + extra && y >= yard.y - extra && y <= yard.y + yard.h + extra) return true;
    const r = (this.kind === "oil" ? OIL.ZONE_R : 0) + extra;
    return (c.x - x) ** 2 + (c.y - y) ** 2 <= r * r;
  }

  private stepLedger(dtMs: number): void {
    const m = this.m;
    const present = new Map<string, string | null>();
    for (const rt of m.allRuntimes()) {
      if (!canHold(m, rt) || !this.inArea(rt.pub.x, rt.pub.y)) continue;
      present.set(sideOf(rt), rt.guildId ?? null);
    }
    const sides = [...present.keys()].sort();
    for (const s of sides) this.ledger.side(s, present.get(s) ?? null);
    for (let i = 0; i < sides.length; i++) for (let j = i + 1; j < sides.length; j++) this.ledger.pair(sides[i]!, sides[j]!).togetherMs += dtMs;
  }

  /** combat.ts: `target` lost `dmg` HP to `attacker`. PvP between sides in the area, the channels, the truck, the Chemist. */
  onHit(target: PlayerRuntime, attacker: PlayerRuntime | null, dmg: number): void {
    if (this.state !== "ACTIVE" || !(dmg > 0)) return;
    const m = this.m;
    for (const o of this.objects) {
      if (o.ch?.rt === target) this.breakChannel(o, true, this.kind === "crash" ? RES_MECH.CRASH.DAMAGE_LOSS : RES_MECH.SCRAP.DAMAGE_LOSS);
    }
    // Damage breaks the drill's plant channel (HW §9.6: «урон прерывает» every event channel).
    if (this.vault?.plant?.rt === target) {
      this.vault.plant = null;
      this.say(target, { t: "res_ch", obj: 0, at: 0 });
    }
    if (this.lab?.boss === target && attacker && !attacker.isNpc) {
      this.lab.dmg.set(attacker, (this.lab.dmg.get(attacker) ?? 0) + dmg);
      this.lab.lastHitAt = m.clock;
    }
    if (!attacker || attacker === target || attacker.isNpc || target.isNpc) return;
    const from = sideOf(attacker);
    const to = sideOf(target);
    if (from === to || !this.inArea(attacker.pub.x, attacker.pub.y) || !this.inArea(target.pub.x, target.pub.y)) return;
    this.ledger.hit(from, to, dmg, canContest(attacker.level, stakeCentsOfRuntime(m, attacker)), Math.round(m.clock));
  }

  /** death.ts: a human of one side killed one of another in the area (A-15 deaths between them). */
  onKill(victim: PlayerRuntime, killer: PlayerRuntime | null): void {
    if (this.state !== "ACTIVE" || !killer || killer.isNpc || victim.isNpc) return;
    const a = sideOf(killer);
    const b = sideOf(victim);
    if (a !== b && this.inArea(victim.pub.x, victim.pub.y)) this.ledger.pair(a, b).deathsBetween++;
  }

  /** A grenade blew at (x, y): a scrap channel within reach loses half of its time left (HW §9.6). */
  onBlast(x: number, y: number): void {
    if (this.kind !== "scrap" || this.state !== "ACTIVE") return;
    for (const o of this.objects) {
      if (!o.ch || (o.x - x) ** 2 + (o.y - y) ** 2 > (CHANNEL_PX * 2) ** 2) continue;
      const left = Math.max(0, o.ch.endAt - this.m.clock);
      o.ch.endAt = this.m.clock + left * (1 - RES_MECH.SCRAP.GRENADE_CUT);
    }
  }

  /** A convoy crate's or a vault box's damage interrupt (combat.ts: as a supply drop). */
  isEventCrateKey(key: string): boolean {
    return /^k(?:cv|vb)\d+$/.test(key);
  }

  // ---------------------------------------------------------------- the book's hooks

  /** death.ts: the kill of a body (its loot key), for the corpse_kill takes. */
  onCorpse(t: SearchTarget, victim: PlayerRuntime, killer: PlayerRuntime | null): void {
    if (victim.isNpc) return;
    this.kills.set(t.key, killer && !killer.isNpc && killer !== victim && killer.userId
      ? { user: killer.userId, guild: killer.guildId ?? null, side: sideOf(killer), kid: victim.entryId || victim.userId || "" }
      : null);
    this.onKill(victim, killer);
  }

  /**
   * Before a take of a resource stack from the ground or a body (inventory.ts pickupGround, containers.ts takeSlot):
   * the stack as it lands in `rt`'s slots (its new lot, provAfterTake), how many units may go (the load, the quota of an
   * unminted crate) and the commit after the placement. Null — not a resource.
   */
  prepareTake(rt: PlayerRuntime, it: ItemLike, from: { ground: GroundRt } | { target: SearchTarget }): { item: ItemLike; max: number; commit(placed: number): void } | null {
    if (!isResourceItem(it) || rt.isNpc) return null;
    const def = itemDef(it.def)!;
    const byLoad = unitsForLoad(def.w ?? 1, LOAD.MAX - rt.self.load);
    if (isUnminted(it)) {
      // A convoy crate: its units are minted to the taker (HW §9.6: the quota is checked on every grant).
      if (!this.plan || this.state !== "ACTIVE") return { item: it, max: 0, commit: () => undefined };
      const side = sideOf(rt);
      const max = Math.max(0, Math.min(it.qty, byLoad, this.quotaLeft(side), this.cap - this.minted));
      if (this.quotaLeft(side) <= 0) this.say(rt, { t: "res_quota", kind: this.kind!, tag: tagOf(rt) });
      const ref = this.mintRef(rt);
      return {
        item: { ...it, ref },
        max,
        commit: (placed) => {
          if (placed <= 0) return;
          const seqs = Array.from({ length: placed }, () => this.nextSeq++);
          this.minted += placed;
          this.book.add(ref, seqs);
          this.sideUnits.set(side, (this.sideUnits.get(side) ?? 0) + placed);
          const ls = this.ledger.side(side, rt.guildId ?? null);
          ls.units += placed;
          if (rt.userId) ls.holderSet.add(rt.userId);
          ls.firstUnitAtMs ??= Math.round(this.m.clock);
          const box = this.boxes.find((b) => "target" in from && b.t === from.target);
          if (box) box.units = Math.max(0, box.units - placed);
          if (rt.userId) {
            this.post("mint", { eventId: this.plan!.id, matchId: this.m.state.matchId, atMs: Math.max(0, Math.round(this.m.clock)), units: seqs.map((seq) => ({ seq, userId: rt.userId!, entryId: rt.entryId, guildId: rt.guildId ?? null })) });
          }
          this.say(rt, { t: "res", def: it.def, qty: placed });
          this.checkQuota(side, rt);
        },
      };
    }
    const lot = this.book.lot(it.ref);
    if (!lot || !rt.userId) return { item: it, max: 0, commit: () => undefined };
    const carrier = this.carrierOf(rt);
    const kill = "target" in from ? (this.kills.get(from.target.key) ?? null) : null;
    const prov = provAfterTake(lot.prov, {
      from: "ground" in from ? "ground" : "corpse",
      takerUser: carrier.user,
      takerGuild: carrier.guild,
      takerSide: carrier.side,
      prevUser: lot.carrier.user,
      prevGuild: lot.carrier.guild,
      killer: kill,
    });
    const ref = this.book.ref(prov, carrier);
    return {
      item: { ...it, ref },
      max: Math.max(0, Math.min(it.qty, byLoad)),
      commit: (placed) => {
        if (placed > 0) this.book.move(lot.ref, ref, placed);
      },
    };
  }

  /** death.ts: each unit of a dying human's stacks breaks with LOAD.BREAK_CHANCE; the rest stays in the body. */
  breakOnDeath(rt: PlayerRuntime, items: ItemLike[]): void {
    const m = this.m;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]!;
      if (!isResourceItem(it) || !isResRef(it.ref)) continue;
      let broken = 0;
      for (let k = 0; k < it.qty; k++) if (m.rng() < LOAD.BREAK_CHANCE) broken++;
      if (broken === 0) continue;
      const seqs = this.book.takeStart(it.ref!, broken);
      const lot = this.book.lot(it.ref)!;
      (rt.resBroken ??= []).push({ ev: lot.prov.ev, seqs });
      if (broken >= it.qty) items.splice(i, 1);
      else items[i] = { ...it, qty: it.qty - broken };
    }
  }

  /** The stacks of `items` (an extract) out of the room: their seqs from the start of their lots, merged. */
  takeOut(items: readonly ItemLike[]): ResStack[] {
    const out: ResStack[] = [];
    for (const it of items) {
      if (!isResourceItem(it) || !isResRef(it.ref)) continue;
      const lot = this.book.lot(it.ref)!;
      out.push(stackOf(lot, this.book.takeStart(it.ref!, it.qty)));
    }
    return mergeStacks(out);
  }

  /** The hop snapshot's stacks of `items` (peeked: the transfer takes the same seqs, takeOut). */
  peekOut(items: readonly ItemLike[]): ResStack[] {
    const need = new Map<string, number>();
    for (const it of items) if (isResourceItem(it) && isResRef(it.ref)) need.set(it.ref!, (need.get(it.ref!) ?? 0) + it.qty);
    const out: ResStack[] = [];
    for (const [ref, q] of need) out.push(stackOf(this.book.lot(ref)!, this.book.peekStart(ref, q)));
    return mergeStacks(out);
  }

  /** Room B: the arriving session's stacks into its slots (its own lots; what does not fit falls at its feet). */
  arrive(rt: PlayerRuntime, res: readonly ResStack[]): void {
    const m = this.m;
    for (const s of res) {
      if (!itemDef(s.def) || s.seqs.length === 0) continue;
      const prov: ResProv = { ev: s.ev, def: s.def, mu: s.mu, mg: s.mg, acq: [...s.acq], ...(s.ground ? { ground: true } : {}), ...(s.tk ? { tk: s.tk } : {}), ...(s.tv ? { tv: s.tv } : {}), ...(s.tg !== undefined ? { tg: s.tg } : {}), ...(s.kid ? { kid: s.kid } : {}) };
      const ref = this.book.ref(prov, this.carrierOf(rt));
      this.book.add(ref, s.seqs);
      const item = makeItem(s.def, { qty: s.seqs.length, ref });
      const placed = placeItem(rt, item, item.qty).placed;
      if (placed < item.qty) spawnGroundItem(m, { ...item, qty: item.qty - placed }, rt.pub.x, rt.pub.y, rt);
    }
    syncPublic(rt);
  }

  /** A stack that vanished (ground / body expiry): its seqs leave the book, reported at the end (resExpired). */
  onExpired(it: ItemLike): void {
    if (!isResourceItem(it) || !isResRef(it.ref)) return;
    const lot = this.book.lot(it.ref)!;
    const seqs = this.book.takeEnd(it.ref!, it.qty);
    if (seqs.length) this.expired.push({ ev: lot.prov.ev, seqs });
  }
}

/** Points around (x, y) for `n` NPCs. */
function ring(p: { x: number; y: number }, n: number, r: number): Array<{ x: number; y: number }> {
  return Array.from({ length: Math.max(1, n) }, (_, k) => ({ x: p.x + Math.cos((k * 2 * Math.PI) / n) * r, y: p.y + Math.sin((k * 2 * Math.PI) / n) * r }));
}

/** A stack of more than the def's stack size as several stacks (a crate's slots). */
function splitStacks(it: ItemLike): ItemLike[] {
  const d = itemDef(it.def)!;
  const out: ItemLike[] = [];
  let left = it.qty;
  while (left > 0) {
    const q = Math.min(d.stack, left);
    out.push({ ...it, qty: q });
    left -= q;
  }
  return out;
}

const toInvItem = (it: ItemLike) => cloneItem(it);

/** Units the pump gives a side per round on a tier (the HUD's "next barrel" pacing). */
export function pumpPace(tier: DeepTier): number {
  return perRoundUnits(eventCapUnits("oil", tier));
}

/** A holder's eligibility for tests (canHold) and the player radius used by the zone checks. */
export const RES_TEST = { canHold, PLAYER_R: PLAYER.RADIUS };
