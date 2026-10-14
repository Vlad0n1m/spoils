/**
 * Rules book, resource events (docs/HEX_WORLD.md §9): the catalogue, the planner numbers, the load
 * rule and the pump (king-of-the-hill) round core. Events run only on T2–T4. A resource unit is
 * worth its weight w in BP on every tier — no grades (Vlad 14.10); an event's cap in units is
 * floor(TIER_CAP / w), so a full event of any kind is worth TIER_CAP BP (oil: 200 / 300 / 400 barrels).
 *
 * The planner, the host runner and the resource_units ledger are WP-10; this file holds their
 * numbers and the pure functions both sides share (kothRound, loadSpeedMult, caps, object splits).
 */
import { BREAK_CHANCE_ON_DEATH, WORLD } from "./constants.js";
import { NPC_TILE, SERVER, fmtCountdown, fmtThousands, type Biome, type DeepTier, type SiteKind, type TileTier } from "./world-rules.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Event kinds (catalogue order = WorldEvent.kind 3..9, after the airdrop 1 and hot zone 2). */
export type ResEventKind = "oil" | "water" | "convoy" | "scrap" | "crash" | "vault" | "lab";
export const RES_EVENT_KINDS: readonly ResEventKind[] = ["oil", "water", "convoy", "scrap", "crash", "vault", "lab"];
/** Resources (one per event kind); item def id `res_<key>`. */
export type ResourceKey = "oil" | "water" | "provisions" | "scrap" | "electronics" | "gold" | "serum";
export const RESOURCE_KEYS: readonly ResourceKey[] = ["oil", "water", "provisions", "scrap", "electronics", "gold", "serum"];
/** UI name of a resource (base gates, the donate window): "Gold". */
export const RESOURCE_NAME: Readonly<Record<ResourceKey, string>> = {
  oil: "Oil", water: "Water", provisions: "Provisions", scrap: "Scrap", electronics: "Electronics", gold: "Gold", serum: "Serum",
};

export interface ResEventDef {
  kind: ResEventKind;
  /** UI name of the event. */
  name: string;
  resource: ResourceKey;
  /** UI name of one unit. */
  unitName: string;
  /** Tiers the event can run on. */
  tiers: readonly DeepTier[];
  /** BP per unit on every tier (w). */
  w: number;
  /** Units per inventory slot. */
  stack: number;
  /** Event window on the room clock: start (from the cycle start) and the latest end. */
  startMs: number;
  endMs: number;
  /** NPCs the event may spawn (≤ RES_EVENTS.EVENT_NPC_MAX). */
  npcMax: number;
  /** Release phase (RES_EVENTS.PHASE_FROM_DAY). */
  phase: 1 | 2 | 3;
  /** Yard building set (BattleState.siteKind). */
  site: SiteKind;
  /** WorldEvent.kind code. */
  wevKind: number;
  /** Biomes "native" to the kind: × 2 in RES_PLAN.KIND_WEIGHT (default of WP-2, HW §9.2). */
  nativeBiomes: readonly Biome[];
}

const ev = (d: ResEventDef): ResEventDef => d;

export const RES_EVENTS = {
  /** Value of a full event by tile tier, BP (Vlad 14.10: the oil cap is 200 / 300 / 400 barrels). */
  TIER_CAP: { 2: 200, 3: 300, 4: 400 } as Readonly<Record<DeepTier, number>>,
  /** Load of one unit = LOAD_PER_W × w. */
  LOAD_PER_W: 2,
  /** One side gets at most floor(cap × SIDE_QUOTA) units of an event. */
  SIDE_QUOTA: 0.5,
  /** Release: phase 1 at the season start, phase 2 from day 15, phase 3 from day 36 (day 1 = launch day). */
  PHASE_FROM_DAY: { 1: 1, 2: 15, 3: 36 } as Readonly<Record<1 | 2 | 3, number>>,
  /** Runtimes one event may spawn. */
  EVENT_NPC_MAX: 30,
  /** Every event ends by this room-clock time: ≥ 12 min stay to carry the resource out before gates close. */
  LATEST_END_MS: 33 * MIN,
  KINDS: {
    oil: ev({ kind: "oil", name: "Oil Pump", resource: "oil", unitName: "Oil barrel", tiers: [2, 3, 4], w: 1, stack: 10, startMs: 5 * MIN, endMs: 25 * MIN, npcMax: 20, phase: 1, site: "oilfield", wevKind: 3, nativeBiomes: ["badlands", "steppe"] }),
    water: ev({ kind: "water", name: "Water Station", resource: "water", unitName: "Water canister", tiers: [2, 3], w: 1, stack: 10, startMs: 8 * MIN, endMs: 26 * MIN, npcMax: 13, phase: 1, site: "waterworks", wevKind: 4, nativeBiomes: ["forest"] }),
    convoy: ev({ kind: "convoy", name: "Supply Convoy", resource: "provisions", unitName: "Provisions crate", tiers: [2, 3], w: 2, stack: 5, startMs: 10 * MIN, endMs: 18 * MIN, npcMax: 7, phase: 1, site: "convoy", wevKind: 5, nativeBiomes: ["steppe"] }),
    scrap: ev({ kind: "scrap", name: "Scrap Yard", resource: "scrap", unitName: "Scrap bundle", tiers: [2, 3, 4], w: 2, stack: 5, startMs: 6 * MIN, endMs: 26 * MIN, npcMax: 14, phase: 2, site: "scrapyard", wevKind: 6, nativeBiomes: ["industrial", "badlands"] }),
    crash: ev({ kind: "crash", name: "Satellite Crash", resource: "electronics", unitName: "Electronics crate", tiers: [3, 4], w: 3, stack: 4, startMs: 7 * MIN, endMs: 27 * MIN, npcMax: 12, phase: 2, site: "crash", wevKind: 7, nativeBiomes: ["forest"] }),
    vault: ev({ kind: "vault", name: "Bank Heist", resource: "gold", unitName: "Gold bar", tiers: [3, 4], w: 4, stack: 3, startMs: 12 * MIN, endMs: 32 * MIN, npcMax: 28, phase: 3, site: "vault", wevKind: 8, nativeBiomes: ["industrial"] }),
    lab: ev({ kind: "lab", name: "Serum Lab", resource: "serum", unitName: "Serum case", tiers: [4], w: 5, stack: 2, startMs: 15 * MIN, endMs: 33 * MIN, npcMax: 15, phase: 3, site: "lab", wevKind: 9, nativeBiomes: ["industrial"] }),
  } as Readonly<Record<ResEventKind, ResEventDef>>,
} as const;

/** Item def id of a resource ("res_oil" …). */
export function resDefId(r: ResourceKey): string {
  return `res_${r}`;
}

/** Event kind that yields resource `r`. */
export function eventOfResource(r: ResourceKey): ResEventKind {
  return RES_EVENT_KINDS.find((k) => RES_EVENTS.KINDS[k].resource === r)!;
}

/** Weight w (BP per unit) of a resource. */
export function resourceW(r: ResourceKey): number {
  return RES_EVENTS.KINDS[eventOfResource(r)].w;
}

/** Event cap in units: floor(TIER_CAP / w) on a tier the event runs on, else 0. */
export function eventCapUnits(kind: ResEventKind, tier: TileTier): number {
  const d = RES_EVENTS.KINDS[kind];
  if (tier === 1 || !d.tiers.includes(tier)) return 0;
  return Math.floor(RES_EVENTS.TIER_CAP[tier] / d.w);
}

/** Units one side may take from an event of `cap` units. */
export function sideQuotaUnits(cap: number): number {
  return Math.floor(Math.max(0, cap) * RES_EVENTS.SIDE_QUOTA);
}

/** Release phase in force `at` for a season started at `seasonStartsAt` (1 before the start). */
export function releasedPhase(seasonStartsAt: number, at: number): 1 | 2 | 3 {
  const day = Math.floor((at - seasonStartsAt) / (24 * HOUR)) + 1;
  return day >= RES_EVENTS.PHASE_FROM_DAY[3] ? 3 : day >= RES_EVENTS.PHASE_FROM_DAY[2] ? 2 : 1;
}

/**
 * Resources the release schedule opens by `at` (RES_EVENTS.PHASE_FROM_DAY): the default of
 * economy_params.released_resources. The live list is that param (W can hold a phase back or open
 * it early, with a public changelog line) — not a constant, so no new shell build is needed.
 */
export function scheduledResources(seasonStartsAt: number, at: number): ResourceKey[] {
  const phase = releasedPhase(seasonStartsAt, at);
  return RES_EVENT_KINDS.filter((k) => RES_EVENTS.KINDS[k].phase <= phase).map((k) => RES_EVENTS.KINDS[k].resource);
}

/**
 * HW §9.1 release flag: the client ships all 7 kinds and runs a kind only when its resource is in
 * `released` (economy_params.released_resources, sent with the world state); the planner plans it
 * under the same check.
 */
export function resEventEnabled(kind: ResEventKind, released: readonly ResourceKey[]): boolean {
  return released.includes(RES_EVENTS.KINDS[kind].resource);
}

// ---------------------------------------------------------------- §9.2 planner

export type BossEventKind = "warden" | "foreman" | "commander";

export const RES_PLAN = {
  /** The plan is written in [T0 − 20 min; T0 − 5 min) of the tile cycle, else the cycle has no event. */
  LEAD_MS: 20 * MIN,
  LATE_MS: 5 * MIN,
  /** Event boss per tier, rolled first; a boss means no resource event. Bosses: Warden T2, Foreman T3, Commander T4. */
  BOSS_P: { 2: 1 / 6, 3: 1 / 3, 4: 1 / 2 } as Readonly<Record<DeepTier, number>>,
  BOSS_KIND: { 2: "warden", 3: "foreman", 4: "commander" } as Readonly<Record<DeepTier, BossEventKind>>,
  /** An event boss's HP (Warden, Foreman, Commander, the lab's Chemist) resets after this long without hits. */
  BOSS_RESET_MS: 180_000,
  /** Resource event chance by tier × event_density. */
  EVENT_P: { 2: 0.3, 3: 0.45, 4: 0.6 } as Readonly<Record<DeepTier, number>>,
  /** economy_params.event_density: 0…2, default 1. */
  DENSITY: { MIN: 0, MAX: 2, DEFAULT: 1 },
  /** MAX_LIVE = min(clamp(1 + floor(H / 50), 1, 6), max(1, Gd)). */
  MAX_LIVE: { PER_H: 50, MIN: 1, MAX: 6 },
  /** Σ TIER_CAP of events starting in any sliding hour ≤ clamp(8 × H, 200, 4 000) × density. */
  HOUR_BUDGET: { PER_H: 8, MIN: 200, MAX: 4_000, WINDOW_MS: HOUR },
  /** Event cap BP per server per UTC day. */
  DAY_BUDGET_BP: 40_000,
  /** No oil for 90 min, Gd ≥ 2 and H ≥ 60 → oil is planned (within MAX_LIVE and budgets). */
  OIL_GUARANTEE: { NO_OIL_MS: 90 * MIN, MIN_GD: 2, MIN_H: 60 },
  /** KIND_WEIGHT = (1 + min(9, h) / 3) × (2 if the biome is native), h — hours since the kind last ran on the server. */
  KIND_WEIGHT: { MAX_HOURS: 9, HOURS_DIV: 3, NATIVE_MULT: 2 },
  /** One kind runs on at most one tile at a time, oil on two. */
  MAX_SAME_KIND: 1,
  MAX_SAME_OIL: 2,
  /** A plan reaching the room later than startsAt − this is skipped (and voided by W). */
  SKIP_IF_LATER_THAN_MS: 60_000,
  /** Cron world-event-plan: every minute, 20 s timeout. */
  CRON_EVERY_MS: MIN,
  CRON_TIMEOUT_MS: 20_000,
  /** Host buffers resource posts while the web is down, at most this long. */
  HOST_BUFFER_MS: 10 * MIN,
} as const;

const clampN = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Concurrent resource events a server may run (H — humans in active sessions, Gd — guilds with ≥ 2 raiding). */
export function maxLiveEvents(h: number, gd: number): number {
  const m = RES_PLAN.MAX_LIVE;
  const byH = clampN(1 + Math.floor(Math.max(0, h) / m.PER_H), m.MIN, m.MAX);
  return Math.min(byH, Math.max(1, Math.floor(Math.max(0, gd))));
}

/** BP of event caps allowed to start in any sliding hour. */
export function hourBudgetBp(h: number, density: number = RES_PLAN.DENSITY.DEFAULT): number {
  const b = RES_PLAN.HOUR_BUDGET;
  const d = clampN(Number.isFinite(density) ? density : RES_PLAN.DENSITY.DEFAULT, RES_PLAN.DENSITY.MIN, RES_PLAN.DENSITY.MAX);
  return clampN(b.PER_H * Math.max(0, h), b.MIN, b.MAX) * d;
}

/** Planner weight of a kind: hours since it last ran on the server and whether the tile's biome is native. */
export function kindWeight(hoursSince: number, native: boolean): number {
  const k = RES_PLAN.KIND_WEIGHT;
  const h = Math.min(k.MAX_HOURS, Math.max(0, Number.isFinite(hoursSince) ? hoursSince : k.MAX_HOURS));
  return (1 + h / k.HOURS_DIV) * (native ? k.NATIVE_MULT : 1);
}

// ---------------------------------------------------------------- §9.8 resource as an item

export const LOAD = {
  /** Full load. */
  MAX: 60,
  /** Speed × (1 − 0.005 × load): −30 % at full load. */
  SPEED_PER_UNIT: 0.005,
  /** No roll above this load. */
  NO_ROLL_ABOVE: 40,
  /** On death each unit breaks with this chance (Vlad's "20 % of items"). */
  BREAK_CHANCE: BREAK_CHANCE_ON_DEATH,
  /** On the ground a unit is destroyed after this. */
  GROUND_EXPIRE_MS: WORLD.GROUND_EXPIRE_MS,
} as const;

/** Load of `qty` units of a resource of weight w. */
export function resourceLoad(w: number, qty: number): number {
  return RES_EVENTS.LOAD_PER_W * Math.max(0, w) * Math.max(0, Math.floor(qty));
}

/** Movement multiplier of a load (client prediction and server: one function). */
export function loadSpeedMult(load: number): number {
  const l = clampN(Number.isFinite(load) ? load : 0, 0, LOAD.MAX);
  return Math.round((1 - LOAD.SPEED_PER_UNIT * l) * 1e6) / 1e6;
}

/** Can a player with this load roll? */
export function loadAllowsRoll(load: number): boolean {
  return !(load > LOAD.NO_ROLL_ABOVE);
}

/** Units of a resource that fit into a free load (the full load is 30 BP of any resource; gold 28). */
export function unitsForLoad(w: number, freeLoad: number): number {
  const per = RES_EVENTS.LOAD_PER_W * w;
  return per > 0 ? Math.max(0, Math.floor(Math.max(0, freeLoad) / per)) : 0;
}

/** Load pill (HW §9.5) from LOAD and loadSpeedMult: "Load 36/60 · −18% speed" ("Load 0/60" without a slowdown). */
export function loadLabel(load: number): string {
  const l = clampN(Number.isFinite(load) ? Math.floor(load) : 0, 0, LOAD.MAX);
  const slow = Math.round((1 - loadSpeedMult(l)) * 100);
  return slow > 0 ? `Load ${l}/${LOAD.MAX} · −${slow}% speed` : `Load ${l}/${LOAD.MAX}`;
}

/** P2P market lots of resources: 5–100 units of one def. */
export const RES_MARKET = { LOT_MIN: 5, LOT_MAX: 100 } as const;

/** How a unit reached its carrier (HW §9.9). */
export type ResAcq = "mint" | "pass" | "corpse_kill" | "ground_gift" | "corpse_free";
export const RES_ACQ: readonly ResAcq[] = ["mint", "pass", "corpse_kill", "ground_gift", "corpse_free"];
/** resource_units.state. */
export type ResUnitState = "in_raid" | "in_stash" | "listed" | "guild_store" | "donated" | "destroyed" | "void";
export const RES_UNIT_STATES: readonly ResUnitState[] = ["in_raid", "in_stash", "listed", "guild_store", "donated", "destroyed", "void"];
/** world_events.state. */
export type ResEventState = "PLANNED" | "ANNOUNCED" | "ACTIVE" | "DEPLETED" | "EXPIRED" | "VOID" | "DONE";
export const RES_EVENT_STATES: readonly ResEventState[] = ["PLANNED", "ANNOUNCED", "ACTIVE", "DEPLETED", "EXPIRED", "VOID", "DONE"];

// ---------------------------------------------------------------- §9.5 the oil pump

/** WorldEvent.ctl codes. */
export const KOTH_CTL = { IDLE: 0, RUNNING: 1, CONTESTED: 2, GUARDED: 3 } as const;
export type KothCtl = (typeof KOTH_CTL)[keyof typeof KOTH_CTL];

export const OIL = {
  /** Zone around the derrick (body centre inside). */
  ZONE_R: 560,
  /** Garrison by tier: 6 mid / 10 high / 14 top; at 50 % of the cap granted a reinforcement of 3 / 4 / 6 from the hex edge. */
  GARRISON: { 2: { n: 6, cls: "mid" }, 3: { n: 10, cls: "high" }, 4: { n: 14, cls: "top" } },
  REINFORCE_AT: 0.5,
  REINFORCE: { 2: 3, 3: 4, 4: 6 } as Readonly<Record<DeepTier, number>>,
  ROUND_MS: 30_000,
  /** Presence in RUNNING that earns a unit in the round (exits and returns add up). */
  PRESENCE_MS: 15_000,
  /** Units per round to the side ≤ cap / 25 (oil 8 / 12 / 16), ≤ 2 to a holder. */
  PER_ROUND_DIV: 25,
  PER_HOLDER: 2,
  /** A holder sent input (move, aim, shot) within this. */
  INPUT_MS: 20_000,
  /** A side is present when one of its holders has been in the zone this long without a break. */
  SIDE_HYST_MS: 2_000,
  /** After 20 s of contest, every 10 s: holder positions through fog to everyone within the zone + 800 px. */
  SPOTLIGHT: { AFTER_MS: 20_000, EVERY_MS: 10_000, RADIUS_PX: 800 },
  /** The pump is heard this far while RUNNING. */
  NOISE_PX: 3_000,
  /** Only a holder of level ≥ 5 with a stake ≥ SERVER.ACTIVE stake creates a contest. */
  CONTEST_MIN: { LEVEL: SERVER.ACTIVE.MIN_LEVEL, STAKE_CENTS: SERVER.ACTIVE.MIN_STAKE_CENTS },
  /** PvP damage within the yard + 800 px counts for "contested" (GUILD_SEASON_RULES P-4 p. 5). */
  CONTEST_ZONE_EXTRA_PX: 800,
} as const;

/** Does a holder pass OIL.CONTEST_MIN? */
export function canContest(level: number, stakeCents: number): boolean {
  return level >= OIL.CONTEST_MIN.LEVEL && stakeCents >= OIL.CONTEST_MIN.STAKE_CENTS;
}

/** Units a side may get per round from an event of `cap` units: floor(cap / 25), at least 1. */
export function perRoundUnits(cap: number): number {
  return Math.max(1, Math.floor(Math.max(0, cap) / OIL.PER_ROUND_DIV));
}

/** A human standing in the pump zone (the sim filters: alive, connected, not in disconnect cover, not shielded). */
export interface KothHolder {
  /** Runtime index (round-robin order). */
  id: number;
  /** Side key (guild by session snapshot; §9.4). */
  side: string;
  /** Unbroken time in the zone, ms (OIL.SIDE_HYST_MS: side presence for ctl only, not the grant). */
  inZoneMs: number;
  /** Presence collected in RUNNING this round, ms (OIL.PRESENCE_MS); exits and returns add up. */
  presenceMs: number;
  /** Ms since the holder's last input (OIL.INPUT_MS). */
  inputAgoMs: number;
  /** Passes OIL.CONTEST_MIN (canContest). */
  staked: boolean;
  /** Units of this event already granted to the holder. */
  units: number;
  /** Units the holder can take right now (free slot or stack room, and load); the sim computes it. */
  fit: number;
}

export interface KothView {
  ctl: KothCtl;
  /** Present sides, sorted. */
  sides: string[];
  /** Ids of the holders that count for ctl (OIL.SIDE_HYST_MS in the zone, input within OIL.INPUT_MS). */
  counted: number[];
  /** A counted holder passes OIL.CONTEST_MIN: ctl and grants go by staked holders only. */
  stakedOnly: boolean;
}

/**
 * Pump control state (HW §9.5): GUARDED while an awake garrison NPC is in the zone; otherwise the
 * sides present among the counted holders. A holder counts after OIL.SIDE_HYST_MS in the zone with
 * input within OIL.INPUT_MS; if any counted holder passes OIL.CONTEST_MIN, only those count — so a
 * holder without a stake never stops a staked side's pump.
 */
export function kothCtl(holders: readonly KothHolder[], guarded: boolean): KothView {
  const live = holders.filter((h) => h.inZoneMs >= OIL.SIDE_HYST_MS && h.inputAgoMs <= OIL.INPUT_MS);
  const staked = live.filter((h) => h.staked);
  const pool = staked.length > 0 ? staked : live;
  const sides = [...new Set(pool.map((h) => h.side))].sort();
  const ctl: KothCtl = guarded
    ? KOTH_CTL.GUARDED
    : sides.length === 0
      ? KOTH_CTL.IDLE
      : sides.length === 1
        ? KOTH_CTL.RUNNING
        : KOTH_CTL.CONTESTED;
  return { ctl, sides, counted: pool.map((h) => h.id).sort((a, b) => a - b), stakedOnly: staked.length > 0 };
}

/** Pump progress: grows only in RUNNING; a round every OIL.ROUND_MS; other states freeze it. */
export function kothAdvance(prog: number, dtMs: number, ctl: KothCtl): { prog: number; rounds: number } {
  if (ctl !== KOTH_CTL.RUNNING || !(dtMs > 0)) return { prog, rounds: 0 };
  const p = prog + dtMs;
  const rounds = Math.floor(p / OIL.ROUND_MS);
  return { prog: p - rounds * OIL.ROUND_MS, rounds };
}

export interface KothRoundInput {
  holders: readonly KothHolder[];
  guarded: boolean;
  /** Event cap in units. */
  cap: number;
  /** Units the event has granted so far. */
  minted: number;
  /** Units granted so far, by side. */
  sideMinted: Readonly<Record<string, number>>;
  /** Round-robin pointer: the runtime index served last (−1 at the start). */
  rrFrom: number;
}

export interface KothRoundResult {
  ctl: KothCtl;
  /** The side the round belongs to (RUNNING), else null. */
  side: string | null;
  grants: Array<{ id: number; units: number }>;
  /** Units granted this round. */
  granted: number;
  /** The running side has its quota: no more rounds for it (it may still contest). */
  quotaReached: boolean;
  /** RUNNING but nobody could take a unit: the round is lost, the cap is not spent. */
  lost: boolean;
  rrNext: number;
}

/**
 * One pump round at its end tick (HW §9.5). Candidates: holders of the running side in the zone at
 * the tick with input within OIL.INPUT_MS (staked ones only when kothCtl counts by stake), presence
 * ≥ PRESENCE_MS and room for a unit. OIL.SIDE_HYST_MS decides only whether a side is present for
 * ctl: presence adds up across exits and returns, so a holder back in the zone for under 2 s still
 * gets the unit earned this round. The side gets ≤ perRoundUnits(cap), ≤ its quota and
 * ≤ what is left of the cap; a holder ≤ OIL.PER_HOLDER. Order: fewer units this event → more
 * presence → round robin by runtime index after `rrFrom`; a second unit only after every candidate
 * got the first.
 */
export function kothRound(i: KothRoundInput): KothRoundResult {
  const view = kothCtl(i.holders, i.guarded);
  const out: KothRoundResult = { ctl: view.ctl, side: null, grants: [], granted: 0, quotaReached: false, lost: false, rrNext: i.rrFrom };
  if (view.ctl !== KOTH_CTL.RUNNING) return out;
  const side = view.sides[0]!;
  out.side = side;
  const quota = sideQuotaUnits(i.cap);
  const sideHas = Math.max(0, i.sideMinted[side] ?? 0);
  if (sideHas >= quota) {
    out.quotaReached = true;
    return out;
  }
  let left = Math.min(perRoundUnits(i.cap), quota - sideHas, Math.max(0, i.cap - Math.max(0, i.minted)));
  if (left <= 0) return out;
  const ring = NPC_TILE.RUNTIMES;
  const rr = (id: number): number => (((id - i.rrFrom - 1) % ring) + ring) % ring;
  const cands = i.holders
    .filter((h) => h.side === side && h.inputAgoMs <= OIL.INPUT_MS && (!view.stakedOnly || h.staked) && h.presenceMs >= OIL.PRESENCE_MS && h.fit >= 1)
    .sort((a, b) => a.units - b.units || b.presenceMs - a.presenceMs || rr(a.id) - rr(b.id));
  if (cands.length === 0) {
    out.lost = true;
    return out;
  }
  const got = new Map<number, number>();
  for (let pass = 1; pass <= OIL.PER_HOLDER && left > 0; pass++) {
    for (const h of cands) {
      if (left <= 0) break;
      if (h.fit < pass) continue;
      got.set(h.id, (got.get(h.id) ?? 0) + 1);
      left--;
      if (pass === 1) out.rrNext = h.id;
    }
  }
  out.grants = cands.filter((h) => got.has(h.id)).map((h) => ({ id: h.id, units: got.get(h.id)! }));
  out.granted = out.grants.reduce((s, g) => s + g.units, 0);
  out.quotaReached = sideHas + out.granted >= quota;
  return out;
}

// ---------------------------------------------------------------- §9.5 HUD texts

/** Event name in running text: "Oil pump" (the catalogue name is "Oil Pump"). */
export function eventTextName(kind: ResEventKind): string {
  const n = RES_EVENTS.KINDS[kind].name;
  return n.charAt(0) + n.slice(1).toLowerCase();
}

/** Units with their name: "1 Oil barrel", "2 Oil barrels", "1,200 Scrap bundles". */
export function unitsText(kind: ResEventKind, n: number): string {
  const u = RES_EVENTS.KINDS[kind].unitName;
  return `${fmtThousands(n)} ${Math.trunc(n) === 1 ? u : `${u}s`}`;
}

/** Grant toast: "+2 Oil barrels". */
export function unitsToastLabel(kind: ResEventKind, n: number): string {
  return `+${unitsText(kind, n)}`;
}

/** Announce pill: "OIL PUMP · 2:10" (time to the event start). */
export function eventPillLabel(kind: ResEventKind, startsInMs: number): string {
  return `${RES_EVENTS.KINDS[kind].name.toUpperCase()} · ${fmtCountdown(startsInMs)}`;
}

/**
 * Pump status (HW §9.5): "Pump dry" once the cap is granted; "Guarded — clear the guards";
 * "Contested — pump stopped"; running with the next round "Oil pump: running · next barrel 0:12";
 * otherwise the count "Pump 142/300".
 */
export function pumpLabel(i: { ctl: KothCtl; minted: number; cap: number; nextRoundMs?: number }): string {
  if (i.cap > 0 && i.minted >= i.cap) return "Pump dry";
  if (i.ctl === KOTH_CTL.GUARDED) return "Guarded — clear the guards";
  if (i.ctl === KOTH_CTL.CONTESTED) return "Contested — pump stopped";
  if (i.ctl === KOTH_CTL.RUNNING && i.nextRoundMs !== undefined) {
    return `Oil pump: running · next barrel ${fmtCountdown(i.nextRoundMs)}`;
  }
  return `Pump ${fmtThousands(Math.max(0, i.minted))}/${fmtThousands(Math.max(0, i.cap))}`;
}

/** Side quota pill (HW §9.5, §9.6): "Pump quota reached for [ABC]" on the pump, "Quota reached for [ABC]" elsewhere. */
export function quotaReachedLabel(kind: ResEventKind, tag: string): string {
  return `${kind === "oil" ? "Pump quota" : "Quota"} reached for [${tag}]`;
}

// ---------------------------------------------------------------- §9.6 other events

export const RES_MECH = {
  /** Water Station: 3 valves ~1 200 px apart, r 200; capture 8 s without strangers; 2 of 3 run rounds like the pump. */
  WATER: { VALVES: 3, SPACING_PX: 1_200, VALVE_R: 200, CAPTURE_MS: 8_000, HOLD_FOR_ROUNDS: 2, NPC_PER_VALVE: { 2: 2, 3: 3 }, WAVE: 4 },
  /** Supply Convoy: truck HP 2 000 / 3 000 (armor as Lv3), escort 4 / 6, ~8 min at 120 px/s; 8 crates; search 6 s. */
  CONVOY: { HP: { 2: 2_000, 3: 3_000 }, ARMOR_LEVEL: 3, ESCORT: { 2: 4, 3: 6 }, DRIVE_MS: 8 * MIN, SPEED_PX_S: 120, CRATES: 8, SEARCH_MS: 6_000 },
  /**
   * Scrap Yard: 12 wrecks in waves of 4 (start, +4 min, +8 min); strip channel 12 s; damage interrupts
   * and takes 50 % progress; a grenade takes 50 % of the time LEFT; 8 / 12 / 16 units a wreck, the last
   * 12 / 18 / 24; a blast-class sound every 3 s; NPC 4 / 6 / 8 + 2 per wave.
   */
  SCRAP: {
    WRECKS: 12, WAVE_SIZE: 4, WAVE_AT_MS: [0, 4 * MIN, 8 * MIN], CHANNEL_MS: 12_000, DAMAGE_LOSS: 0.5, GRENADE_CUT: 0.5,
    PER_WRECK: { 2: 8, 3: 12, 4: 16 }, LAST_WRECK: { 2: 12, 3: 18, 4: 24 }, SOUND_EVERY_MS: 3_000,
    NPC: { 2: 4, 3: 6, 4: 8 }, NPC_PER_WAVE: 2,
  },
  /** Satellite Crash: falls at 7:00; 5 terminals within 1 500 px; scanner within 1 200 px, Signal 0–5; hack 60 s, damage −20 %. */
  CRASH: { TERMINALS: 5, RADIUS_PX: 1_500, SCANNER_PX: 1_200, SIGNAL_MAX: 5, HACK_MS: 60_000, DAMAGE_LOSS: 0.2 },
  /** Bank Heist: drill set 5 s, drills 180 s, drill HP 400; 5 openings, each an alarm wave of 4; guard 6 / 8. */
  VAULT: { PLANT_MS: 5_000, DRILL_MS: 180_000, DRILL_HP: 400, OPENINGS: 5, ALARM_WAVE: 4, GUARD: { 3: 6, 4: 8 } },
  /**
   * Serum Lab: Chemist HP 1 200, guard 8, wave 6, wakes at 15:00; damage share ≥ 3 % HP; cases = the
   * event cap. Its HP resets like every event boss's (RES_PLAN.BOSS_RESET_MS without hits).
   */
  LAB: { HP: 1_200, GUARD: 8, WAVE: 6, WAKE_MS: 15 * MIN, MIN_DMG_SHARE: 0.03 },
  /** Airdrops on an event tile: ≤ 1, ≥ 3 000 px from the yard, never in [start − 2 min; start + 5 min]. */
  EVENT_TILE_AIRDROP: { MAX: 1, SITE_CLEAR_PX: 3_000, QUIET_BEFORE_MS: 2 * MIN, QUIET_AFTER_MS: 5 * MIN },
} as const;

/** `total` split over `parts` as evenly as possible, larger parts first (27, 27, 27, 26, 26). */
export function splitEven(total: number, parts: number): number[] {
  const n = Math.max(0, Math.floor(parts));
  if (n === 0) return [];
  const t = Math.max(0, Math.floor(total));
  const base = Math.floor(t / n);
  const extra = t - base * n;
  return Array.from({ length: n }, (_, k) => base + (k < extra ? 1 : 0));
}

/**
 * Units per event object (wrecks, crates, terminals, openings; the pump and the valves grant per
 * round; the lab splits by damage): the object amounts always add up to the cap (HW §9.6).
 */
export function eventObjectUnits(kind: ResEventKind, tier: DeepTier): number[] {
  const cap = eventCapUnits(kind, tier);
  if (cap === 0) return [];
  const m = RES_MECH;
  switch (kind) {
    case "convoy":
      return splitEven(cap, m.CONVOY.CRATES);
    case "scrap": {
      const per: number = m.SCRAP.PER_WRECK[tier];
      const out: number[] = Array.from({ length: m.SCRAP.WRECKS - 1 }, () => per);
      out.push(cap - per * (m.SCRAP.WRECKS - 1));
      return out;
    }
    case "crash":
      return splitEven(cap, m.CRASH.TERMINALS);
    case "vault":
      return splitEven(cap, m.VAULT.OPENINGS);
    default:
      return [cap];
  }
}

/**
 * Largest-remainder split of `total` by `weights`, with a per-key cap: a key over its cap keeps the
 * cap and the excess goes to the others by their weights; with nobody left, it burns (Chemist cases
 * by side damage with SIDE_QUOTA as the cap, HW §9.6). Deterministic: ties by key.
 */
export function splitByWeight(
  total: number,
  weights: Readonly<Record<string, number>>,
  cap: number = Infinity,
): { alloc: Record<string, number>; burned: number } {
  const alloc: Record<string, number> = {};
  let left = Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  // A non-finite weight (Infinity / NaN from a bad damage sum) would turn every share into NaN, and a
  // negative cap would hand out negative units: both are read as "no claim" / "no room".
  const lim = Number.isNaN(cap) ? 0 : Math.max(0, Math.floor(cap));
  let open = Object.keys(weights).filter((k) => Number.isFinite(weights[k]) && weights[k]! > 0).sort();
  for (const k of Object.keys(weights)) alloc[k] = 0;
  while (left > 0 && open.length > 0) {
    const sum = open.reduce((s, k) => s + weights[k]!, 0);
    const exact = open.map((k) => ({ k, x: (left * weights[k]!) / sum }));
    const give = new Map(exact.map((e) => [e.k, Math.floor(e.x)]));
    let rest = left - [...give.values()].reduce((s, v) => s + v, 0);
    for (const e of [...exact].sort((a, b) => b.x - Math.floor(b.x) - (a.x - Math.floor(a.x)) || (a.k < b.k ? -1 : 1))) {
      if (rest <= 0) break;
      give.set(e.k, give.get(e.k)! + 1);
      rest--;
    }
    let spill = 0;
    const next: string[] = [];
    for (const k of open) {
      const room = lim - alloc[k]!;
      const g = give.get(k)!;
      if (g >= room) {
        alloc[k] = alloc[k]! + room;
        spill += g - room;
      } else {
        alloc[k] = alloc[k]! + g;
        next.push(k);
      }
    }
    left = spill;
    if (next.length === open.length) break;
    open = next;
  }
  return { alloc, burned: left };
}
