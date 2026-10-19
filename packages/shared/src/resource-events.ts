/**
 * Rules book, resource events (docs/HEX_WORLD.md §9): the catalogue, the planner numbers, the load
 * rule and the pump (king-of-the-hill) round core. Events run only on T2–T4. A resource unit is
 * worth its weight w in BP on every tier — no grades (Vlad 14.10); an event's cap is TIER_CAP units
 * of its resource (Vlad's override: 200 / 300 / 400 barrels, crates, bars… on T2 / T3 / T4), so a full
 * event is worth TIER_CAP × w BP (RES_EVENTS.CAP_MODE "units").
 *
 * The planner, the host runner and the resource_units ledger are WP-10; this file holds their
 * numbers and the pure functions both sides share (kothRound, loadSpeedMult, caps, object splits).
 */
import { BREAK_CHANCE_ON_DEATH, WORLD } from "./constants.js";
import { NPC_TILE, SERVER, fmtCountdown, fmtMonthDay, fmtThousands, type Biome, type DeepTier, type SiteKind, type TileTier } from "./world-rules.js";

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

/**
 * How TIER_CAP turns into an event's cap in units (HW §9.1 «Кап — в штуках»; plan §5 p. 816):
 *   - "units" (Vlad's override, in force): TIER_CAP units of every kind — 200 / 300 / 400 barrels, canisters, crates,
 *             bundles, bars, cases on T2 / T3 / T4 — each worth its w BP (no grades; the weights are kept): a T2 convoy
 *             is 200 crates = 400 BP, a T4 Serum Lab 400 cases = 2 000 BP;
 *   - "bp"    (the docs' first reading, kept for the econ-sim): floor(TIER_CAP / w) units — a full event of any kind is
 *             worth TIER_CAP BP (the convoy 100 / 150 crates, gold 75 / 100 bars, serum 80 cases).
 * Oil and water are the same in both. One constant: the planner writes the cap into the plan, the host bounds a plan by
 * eventCapMax, the object splits, the planner budgets (hourBudgetFloorBp) and the row caps follow the cap they get.
 */
export type ResCapMode = "bp" | "units";

export const RES_EVENTS = {
  /** Value of a full event by tile tier, BP (Vlad 14.10: the oil cap is 200 / 300 / 400 barrels). */
  TIER_CAP: { 2: 200, 3: 300, 4: 400 } as Readonly<Record<DeepTier, number>>,
  /** TIER_CAP → units (ResCapMode): "units" — Vlad's override (event caps in units by tier, weights kept). */
  CAP_MODE: "units" as ResCapMode,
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

/**
 * Event objects (HW §9.6, plan §5 p. 822): NPC runtimes without a brain that the client draws as their own sprite seen
 * from above instead of a body — the convoy's truck and the vault's drill. The host names them `nick`; the client picks
 * the look by that name on an NPC (Player.role ≠ 0; no schema field): `sprite` is /sprites/<sprite>.png (loaded on
 * first sight), `px` its width in world px (the truck along its heading, Player.aim). Bullets meet them at `hitR`
 * (a body's PLAYER.RADIUS is 24), so shots at the drawn truck land; they still move and block as a body.
 */
export const EVENT_OBJECT = {
  truck: { nick: "Supply truck", sprite: "evt_truck", px: 184, hitR: 56 },
  drill: { nick: "Drill", sprite: "evt_drill", px: 104, hitR: 40 },
} as const;
export type EventObjectKind = keyof typeof EVENT_OBJECT;

/** The event object an NPC's nickname names, else null. */
export function eventObjectOfNick(nick: string): EventObjectKind | null {
  for (const k of Object.keys(EVENT_OBJECT) as EventObjectKind[]) if (EVENT_OBJECT[k].nick === nick) return k;
  return null;
}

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

/**
 * Event cap in units on a tier the event runs on, else 0: TIER_CAP ("units", the default — Vlad's override) or
 * floor(TIER_CAP / w) ("bp", kept for econ-sim), by RES_EVENTS.CAP_MODE unless `mode` says otherwise.
 */
export function eventCapUnits(kind: ResEventKind, tier: TileTier, mode: ResCapMode = RES_EVENTS.CAP_MODE): number {
  const d = RES_EVENTS.KINDS[kind];
  if (tier === 1 || !d.tiers.includes(tier)) return 0;
  return mode === "units" ? RES_EVENTS.TIER_CAP[tier] : Math.floor(RES_EVENTS.TIER_CAP[tier] / d.w);
}

/** The most units a plan of `kind` on `tier` may carry under either cap reading (the host's bound of plan.cap). */
export function eventCapMax(kind: ResEventKind, tier: TileTier): number {
  return Math.max(eventCapUnits(kind, tier, "bp"), eventCapUnits(kind, tier, "units"));
}

/** BP a full event of `kind` on `tier` is worth under the cap reading (cap × w). */
export function eventValueBp(kind: ResEventKind, tier: TileTier, mode: ResCapMode = RES_EVENTS.CAP_MODE): number {
  return eventCapUnits(kind, tier, mode) * RES_EVENTS.KINDS[kind].w;
}

/** The most BP any event on `tier` is worth (the donation row bound without a kind, P-10): TIER_CAP × the tier's largest w in "units" mode, TIER_CAP in "bp" mode. */
export function tierEventBpMax(tier: TileTier, mode: ResCapMode = RES_EVENTS.CAP_MODE): number {
  if (tier === 1) return 0;
  return Math.max(0, ...RES_EVENT_KINDS.map((k) => eventValueBp(k, tier, mode)));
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
  /**
   * Σ BP (cap × w) of events starting in any sliding hour ≤ clamp(8 × H, floor, 4 000) × density; the floor is
   * hourBudgetFloorBp — the dearest T2 event, so an empty server still gets any T2 kind (400 BP in "units": the
   * convoy and the scrap yard, 200 crates × 2 BP).
   */
  HOUR_BUDGET: { PER_H: 8, MAX: 4_000, WINDOW_MS: HOUR },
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
  /**
   * W voids an event not DONE this long after its end (its summary lost past the host's buffer, or its room never
   * opened): VOID, scored as uncontested (HEX_WORLD_PLAN §5). Longer than HOST_BUFFER_MS.
   */
  STUCK_AFTER_MS: 15 * MIN,
  /**
   * HW §9.12 «Планировщик лежит»: an alert when a server in prime time — at least MIN_H humans in active sessions — has
   * open T2–T4 tiles and no plan written (any kind, void ones too) for QUIET_MS. The resource-score job checks it (not
   * the planner: it must fire when the planner is down), at most once an hour (its run in the hour's first EVERY_MS).
   */
  QUEUE_ALERT: { MIN_H: 20, QUIET_MS: 90 * MIN, EVERY_MS: 5 * MIN },
} as const;

const clampN = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Concurrent resource events a server may run (H — humans in active sessions, Gd — guilds with ≥ 2 raiding). */
export function maxLiveEvents(h: number, gd: number): number {
  const m = RES_PLAN.MAX_LIVE;
  const byH = clampN(1 + Math.floor(Math.max(0, h) / m.PER_H), m.MIN, m.MAX);
  return Math.min(byH, Math.max(1, Math.floor(Math.max(0, gd))));
}

/**
 * The hour budget's floor (HW §9.2 «нижняя граница пропускает один ивент T2»): the BP of the dearest event a T2 tile can
 * run — TIER_CAP[2] in "bp" mode (200), 200 × the largest w on T2 in "units" mode (400: the convoy, the scrap yard).
 * With it the quietest server still runs every T2 kind; T3 and T4 events above it wait for people (8 BP per human).
 */
export function hourBudgetFloorBp(mode: ResCapMode = RES_EVENTS.CAP_MODE): number {
  return Math.max(...RES_EVENT_KINDS.map((k) => eventValueBp(k, 2, mode)));
}

/** BP of event caps allowed to start in any sliding hour. */
export function hourBudgetBp(h: number, density: number = RES_PLAN.DENSITY.DEFAULT, mode: ResCapMode = RES_EVENTS.CAP_MODE): number {
  const b = RES_PLAN.HOUR_BUDGET;
  const d = clampN(Number.isFinite(density) ? density : RES_PLAN.DENSITY.DEFAULT, RES_PLAN.DENSITY.MIN, RES_PLAN.DENSITY.MAX);
  return clampN(b.PER_H * Math.max(0, h), hourBudgetFloorBp(mode), b.MAX) * d;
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
  /**
   * After 20 s of contest, every 10 s: holder positions through fog to everyone within the zone + 800 px (EventsMsg.spot,
   * no HP); the client keeps each mark MARK_MS.
   */
  SPOTLIGHT: { AFTER_MS: 20_000, EVERY_MS: 10_000, RADIUS_PX: 800, MARK_MS: 3_000, MAX_PTS: 24 },
  /** The pump is heard this far while RUNNING (a world sound at the pump every NOISE_EVERY_MS: SoundKind.extract, variant PUMP_SOUND_VARIANT). */
  NOISE_PX: 3_000,
  NOISE_EVERY_MS: 2_500,
  PUMP_SOUND_VARIANT: 1,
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
   * and takes 50 % progress; a grenade takes 50 % of the time LEFT; PER_WRECK / LAST_WRECK — 8 / 12 / 16 units a
   * wreck, the last 12 / 18 / 24 — are the "bp" cap's split, eventObjectUnits scales them by the plan's cap (in
   * "units": 16 / 24 / 32, the last 24 / 36 / 48); a blast-class sound every 3 s; NPC 4 / 6 / 8 + 2 per wave.
   */
  SCRAP: {
    WRECKS: 12, WAVE_SIZE: 4, WAVE_AT_MS: [0, 4 * MIN, 8 * MIN], CHANNEL_MS: 12_000, DAMAGE_LOSS: 0.5, GRENADE_CUT: 0.5,
    PER_WRECK: { 2: 8, 3: 12, 4: 16 }, LAST_WRECK: { 2: 12, 3: 18, 4: 24 }, SOUND_EVERY_MS: 3_000,
    NPC: { 2: 4, 3: 6, 4: 8 }, NPC_PER_WAVE: 2,
  },
  /**
   * Satellite Crash: falls at 7:00; 5 terminals within 1 500 px; scanner within 1 200 px, Signal 0–5 (crashSignal, a
   * personal notice every SIGNAL_EVERY_MS, the terminals are drawn only within SHOW_PX); hack 60 s, damage −20 %.
   */
  CRASH: { TERMINALS: 5, RADIUS_PX: 1_500, SCANNER_PX: 1_200, SIGNAL_MAX: 5, SIGNAL_EVERY_MS: 1_000, SHOW_PX: 520, HACK_MS: 60_000, DAMAGE_LOSS: 0.2 },
  /**
   * Bank Heist: the drill is planted in 5 s (a channel at the vault door), then drills alone for 180 s; its HP 400 — a
   * broken drill loses the opening in progress and must be planted again; each opening puts a fifth of the cap into the
   * vault's container (searched like a crate, SEARCH_MS) and raises an alarm wave of 4; 5 openings; guard 6 / 8.
   */
  VAULT: { PLANT_MS: 5_000, DRILL_MS: 180_000, DRILL_HP: 400, OPENINGS: 5, ALARM_WAVE: 4, GUARD: { 3: 6, 4: 8 }, SEARCH_MS: 4_000 },
  /**
   * Serum Lab: Chemist HP 1 200, guard 8, wave 6, wakes at 15:00; damage share ≥ 3 % HP; cases = the
   * event cap. Its HP resets like every event boss's (RES_PLAN.BOSS_RESET_MS without hits).
   */
  LAB: { HP: 1_200, GUARD: 8, WAVE: 6, WAKE_MS: 15 * MIN, MIN_DMG_SHARE: 0.03 },
  /** Airdrops on an event tile: ≤ 1, ≥ 3 000 px from the yard, never in [start − 2 min; start + 5 min]. */
  EVENT_TILE_AIRDROP: { MAX: 1, SITE_CLEAR_PX: 3_000, QUIET_BEFORE_MS: 2 * MIN, QUIET_AFTER_MS: 5 * MIN },
  /**
   * An object's channel (a wreck, a terminal, the drill; WP-10): F within REACH_PX starts it, moving MOVE_TOL_PX from
   * where it started breaks it; an awake garrison NPC within GUARD_PX of the pump keeps it GUARDED (the garrison
   * stands on the yard's posts 760–900 px out, map/hex/site.ts).
   */
  OBJECT: { REACH_PX: 140, MOVE_TOL_PX: 64 },
  PUMP_GUARD_PX: 1_000,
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
 * round; the lab splits by damage): the object amounts always add up to the cap (HW §9.6) — the plan's
 * `capUnits` (default: the tier's cap under RES_EVENTS.CAP_MODE).
 */
export function eventObjectUnits(kind: ResEventKind, tier: DeepTier, capUnits: number = eventCapUnits(kind, tier)): number[] {
  const cap = Math.max(0, Math.floor(Number.isFinite(capUnits) ? capUnits : 0));
  if (cap === 0 || eventCapUnits(kind, tier, "bp") === 0) return [];
  const m = RES_MECH;
  switch (kind) {
    case "convoy":
      return splitEven(cap, m.CONVOY.CRATES);
    case "scrap": {
      // PER_WRECK is the "bp" cap's split (8 × 11 + 12 = 100 on T2); another cap scales it, the last wreck the rest.
      const per = Math.floor((cap * m.SCRAP.PER_WRECK[tier]) / eventCapUnits(kind, tier, "bp"));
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

// ================================================================ WP-10: plans, stacks, the ledger, reports

/** The kinds the planner writes (HW §9.2, §9.10): a resource event or an event boss. */
export type WorldEventKind = ResEventKind | BossEventKind;
export const BOSS_EVENT_KINDS: readonly BossEventKind[] = ["warden", "foreman", "commander"];

export function isResEventKind(k: unknown): k is ResEventKind {
  return typeof k === "string" && (RES_EVENT_KINDS as readonly string[]).includes(k);
}
export function isBossEventKind(k: unknown): k is BossEventKind {
  return typeof k === "string" && (BOSS_EVENT_KINDS as readonly string[]).includes(k);
}
export function isWorldEventKind(k: unknown): k is WorldEventKind {
  return isResEventKind(k) || isBossEventKind(k);
}

/**
 * One planned event as W hands it to a host (WorldAssignment.plans, the raids/open answer's `plan`): the
 * world_events row of a tile cycle. Times are W's world clock (the room clock is `startsAt − cycle start`).
 */
export interface WorldEventPlan {
  /** world_events.id. */
  id: string;
  worldId: string;
  tileKey: string;
  cycle: number;
  tier: DeepTier;
  kind: WorldEventKind;
  /** A resource event: cycle start + its startMs … + its endMs; an event boss: the cycle start … its wipe. */
  startsAt: number;
  endsAt: number;
  /** Units of a resource event (eventCapUnits), 0 for a boss. */
  cap: number;
  /** sha256 of the plan's draw (committed with the plan; the draw is revealed after DONE). */
  seedHash: string;
  /** W's verdict: run it, or never (void / skipped: the room cancels what it waits with, HW §9.12). */
  state: "planned" | "void";
}

/** The yard set a plan switches on (BattleState.siteKind): a resource event's site, else idle. */
export function planSiteKind(kind: WorldEventKind | null | undefined): SiteKind {
  return isResEventKind(kind) ? RES_EVENTS.KINDS[kind].site : "idle";
}

/** A plan's window on W's clock for a tile cycle starting at `cycleStartsAt` (bosses: the cycle start … `cycleEndsAt`). */
export function planWindow(kind: WorldEventKind, cycleStartsAt: number, cycleEndsAt: number): { startsAt: number; endsAt: number } {
  if (isResEventKind(kind)) {
    const d = RES_EVENTS.KINDS[kind];
    return { startsAt: cycleStartsAt + d.startMs, endsAt: cycleStartsAt + d.endMs };
  }
  return { startsAt: cycleStartsAt, endsAt: cycleEndsAt };
}

/** BP a plan takes from the planner budgets (its cap × w: TIER_CAP × w in "units" mode, TIER_CAP in "bp" mode; a boss takes none). */
export function planBp(kind: WorldEventKind, tier: DeepTier, mode: ResCapMode = RES_EVENTS.CAP_MODE, cap?: number): number {
  if (!isResEventKind(kind)) return 0;
  const units = cap !== undefined && Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : eventCapUnits(kind, tier, mode);
  return units * RES_EVENTS.KINDS[kind].w;
}

/**
 * Should the room run a plan it got at `receivedAt` (W clock)? A resource plan later than
 * startsAt − SKIP_IF_LATER_THAN_MS is skipped (W voids it, nothing shows on the map); a boss plan must be
 * there when the room is created (the boss stands with the room).
 */
export function planTooLate(plan: Pick<WorldEventPlan, "startsAt">, receivedAt: number): boolean {
  return receivedAt > plan.startsAt - RES_PLAN.SKIP_IF_LATER_THAN_MS;
}

// ---------------------------------------------------------------- §9.2 the planner's decision (pure)

/** Uniform draws of one plan from its secret r (HMAC bytes): boss, event, kind. */
export interface PlanDraw {
  boss: number;
  event: number;
  kind: number;
}

const PLAN_DRAW_BYTES = 12;

/** Draws from the first PLAN_DRAW_BYTES bytes of r (big-endian uint32 / 2^32 each). */
export function planDrawOf(r: Uint8Array): PlanDraw {
  const u = (i: number) => (((r[i]! << 24) | (r[i + 1]! << 16) | (r[i + 2]! << 8) | r[i + 3]!) >>> 0) / 2 ** 32;
  if (r.length < PLAN_DRAW_BYTES) throw new Error("plan draw: r is too short");
  return { boss: u(0), event: u(4), kind: u(8) };
}

/** An event already planned on the server (any state but void), as the planner weighs it. */
export interface PlannedEvent {
  tileKey: string;
  kind: WorldEventKind;
  startsAt: number;
  endsAt: number;
  tier: DeepTier;
  /** Its cap in units (world_events.cap): the budgets count cap × w; absent — the tier's cap under the mode. */
  cap?: number;
}

export interface PlanInput {
  /** W clock of the decision (the minute job). */
  now: number;
  tile: { key: string; tier: DeepTier; biome: Biome; cycle: number; cycleStartsAt: number; cycleEndsAt: number };
  /** H — humans with an active session on the server; Gd — guilds with ≥ 2 in raids. */
  h: number;
  gd: number;
  /** economy_params.event_density (0…2). */
  density: number;
  /** Resources released at the cycle start (resEventEnabled). */
  released: readonly ResourceKey[];
  /** The server's plans that are not void (windows around this one and the UTC day of its start). */
  existing: readonly PlannedEvent[];
  /** Start of the last event of each kind on the server (KIND_WEIGHT), and of the last oil (OIL_GUARANTEE). */
  lastByKind: Readonly<Partial<Record<ResEventKind, number>>>;
  /** TIER_CAP → units (default RES_EVENTS.CAP_MODE). */
  capMode?: ResCapMode;
}

export type PlanSkip = "no_event" | "no_kind" | "max_live" | "hour_budget" | "day_budget";

export interface PlanDecision {
  kind: WorldEventKind | null;
  /** Why there is no event (null when there is one). */
  skip: PlanSkip | null;
  /** The planner's inputs for summary.plan (HW §9.2: H, Gd, the budgets). */
  inputs: { h: number; gd: number; density: number; maxLive: number; hourBudgetBp: number; dayBudgetBp: number; oilGuarantee: boolean };
}

const UTC_DAY = 24 * HOUR;

/** Σ BP of the existing events starting in any sliding hour that holds `start`, with a new one of `bp` (the largest window). */
export function hourWindowBp(existing: ReadonlyArray<{ startsAt: number; bp: number }>, start: number, bp: number): number {
  const W = RES_PLAN.HOUR_BUDGET.WINDOW_MS;
  const near = existing.filter((e) => e.startsAt > start - W && e.startsAt < start + W);
  let best = bp + near.filter((e) => e.startsAt >= start && e.startsAt < start + W).reduce((s, e) => s + e.bp, 0);
  for (const a of near) {
    if (a.startsAt > start) continue;
    const sum = bp + near.filter((e) => e.startsAt >= a.startsAt && e.startsAt < a.startsAt + W).reduce((s, e) => s + e.bp, 0);
    best = Math.max(best, sum);
  }
  return best;
}

/**
 * The plan of one tile cycle (HW §9.2): the boss roll first (a boss — no resource event), then the event
 * roll (EVENT_P × density; OIL_GUARANTEE plants oil without it), the kind by KIND_WEIGHT among the kinds of
 * the tier that are released and not already running elsewhere (one at a time, oil two), within MAX_LIVE,
 * the sliding hour budget and the UTC day budget. Deterministic in its input and draw.
 */
export function decidePlan(i: PlanInput, d: PlanDraw): PlanDecision {
  const t = i.tile;
  const density = clampN(Number.isFinite(i.density) ? i.density : RES_PLAN.DENSITY.DEFAULT, RES_PLAN.DENSITY.MIN, RES_PLAN.DENSITY.MAX);
  const live = maxLiveEvents(i.h, i.gd);
  const mode = i.capMode ?? RES_EVENTS.CAP_MODE;
  const hourBp = hourBudgetBp(i.h, density, mode);
  const g = RES_PLAN.OIL_GUARANTEE;
  const lastOil = i.lastByKind.oil;
  const oilGuarantee = i.gd >= g.MIN_GD && i.h >= g.MIN_H && (lastOil === undefined || i.now - lastOil >= g.NO_OIL_MS);
  const inputs = { h: i.h, gd: i.gd, density, maxLive: live, hourBudgetBp: hourBp, dayBudgetBp: RES_PLAN.DAY_BUDGET_BP, oilGuarantee };
  const out = (kind: WorldEventKind | null, skip: PlanSkip | null): PlanDecision => ({ kind, skip, inputs });
  if (d.boss < RES_PLAN.BOSS_P[t.tier]) return out(RES_PLAN.BOSS_KIND[t.tier], null);
  const rolled = d.event < RES_PLAN.EVENT_P[t.tier] * density;
  const res = i.existing.filter((e) => isResEventKind(e.kind));
  const overlaps = (kind: ResEventKind) => {
    const w = planWindow(kind, t.cycleStartsAt, t.cycleEndsAt);
    return res.filter((e) => e.tileKey !== t.key && e.startsAt < w.endsAt && e.endsAt > w.startsAt);
  };
  const free = (kind: ResEventKind) => overlaps(kind).filter((e) => e.kind === kind).length < (kind === "oil" ? RES_PLAN.MAX_SAME_OIL : RES_PLAN.MAX_SAME_KIND);
  const kinds = RES_EVENT_KINDS.filter((k) => RES_EVENTS.KINDS[k].tiers.includes(t.tier) && resEventEnabled(k, i.released) && free(k));
  let kind: ResEventKind | null = null;
  if (oilGuarantee && kinds.includes("oil")) kind = "oil";
  else if (!rolled) return out(null, "no_event");
  else if (kinds.length === 0) return out(null, "no_kind");
  else {
    const w = kinds.map((k) => {
      const last = i.lastByKind[k];
      const hours = last === undefined ? Infinity : (i.now - last) / HOUR;
      return kindWeight(hours, RES_EVENTS.KINDS[k].nativeBiomes.includes(t.biome));
    });
    const sum = w.reduce((s, x) => s + x, 0);
    let roll = d.kind * sum;
    kind = kinds[kinds.length - 1]!;
    for (let k = 0; k < kinds.length; k++) {
      roll -= w[k]!;
      if (roll < 0) {
        kind = kinds[k]!;
        break;
      }
    }
  }
  const win = planWindow(kind, t.cycleStartsAt, t.cycleEndsAt);
  if (overlaps(kind).length >= live) return out(null, "max_live");
  const bp = planBp(kind, t.tier, mode);
  const withBp = res.filter((e) => e.tileKey !== t.key).map((e) => ({ startsAt: e.startsAt, bp: planBp(e.kind, e.tier, mode, e.cap) }));
  if (hourWindowBp(withBp, win.startsAt, bp) > hourBp) return out(null, "hour_budget");
  const day0 = Math.floor(win.startsAt / UTC_DAY) * UTC_DAY;
  const dayBp = withBp.filter((e) => e.startsAt >= day0 && e.startsAt < day0 + UTC_DAY).reduce((s, e) => s + e.bp, 0);
  if (dayBp + bp > RES_PLAN.DAY_BUDGET_BP) return out(null, "day_budget");
  return out(kind, null);
}

// ---------------------------------------------------------------- §9.8–§9.9 resource stacks in a raid

/**
 * Provenance of a resource stack (HW §9.9): the event, who it was minted to and that holder's guild by session
 * snapshot (`mg` null — no guild), how it reached its carrier (`acq`, from the mint on) and, after a corpse_kill
 * step, the kill (`tk` killer, `tv` victim, `tg` killer's guild, `kid` the kill — the victim's entry id). Stacks
 * merge only with the same provenance (canMerge reads the room-local key in InvItem.ref).
 */
export interface ResProv {
  ev: string;
  def: string;
  mu: string;
  mg: string | null;
  acq: ResAcq[];
  /** Some step was a pick-up from the ground (A-8 ground_pickup). */
  ground?: boolean;
  tk?: string;
  tv?: string;
  tg?: string | null;
  kid?: string;
}

/** A stack with its units (seq of each unit in its event): the hop snapshot and the exit report carry these. */
export interface ResStack extends ResProv {
  seqs: number[];
}

/** Canonical key of a provenance (the room interns it to a short ref). */
export function resProvKey(p: ResProv): string {
  return [p.ev, p.def, p.mu, p.mg ?? "", p.acq.join(">"), p.ground ? "g" : "", p.tk ?? "", p.tv ?? "", p.tg ?? "", p.kid ?? ""].join("|");
}

/** Where a taker got a stack from (HW §9.9 acq): the ground (a drop) or a body. */
export interface ResTake {
  from: "ground" | "corpse";
  /** Taker: user and guild by session snapshot (side for the kill check). */
  takerUser: string;
  takerGuild: string | null;
  takerSide: string;
  /** The previous carrier (the dropper, the dead): user and guild by session snapshot. */
  prevUser: string;
  prevGuild: string | null;
  /** A body: who killed it (user, guild, side), and the kill id (the victim's entry); none — killed by an NPC / no killer. */
  killer?: { user: string; guild: string | null; side: string; kid: string } | null;
}

/**
 * The provenance after a take (HW §9.9): the same user taking his own drop back changes nothing; from a member of the
 * same guild — `pass`; from a body the taker's side killed — `corpse_kill` (with the kill); a drop of another side's
 * living player — `ground_gift`; a body killed by anyone else — `corpse_free`.
 */
export function provAfterTake(p: ResProv, t: ResTake): ResProv {
  if (t.takerUser === t.prevUser) return p;
  const ground = p.ground || t.from === "ground";
  const sameGuild = t.takerGuild !== null && t.takerGuild === t.prevGuild;
  if (sameGuild) return { ...p, acq: [...p.acq, "pass"], ground };
  if (t.from === "corpse" && t.killer && t.killer.side === t.takerSide && t.killer.user !== t.prevUser) {
    return { ...p, acq: [...p.acq, "corpse_kill"], ground, tk: t.killer.user, tv: t.prevUser, tg: t.killer.guild, kid: t.killer.kid };
  }
  return { ...p, acq: [...p.acq, t.from === "ground" ? "ground_gift" : "corpse_free"], ground };
}

/** Load of what a player carries (resource stacks only: other items weigh nothing, HW §9.8). */
export function carriedLoad(items: Iterable<{ def: string; qty: number }>): number {
  let load = 0;
  for (const it of items) {
    if (!it.def.startsWith("res_")) continue;
    const r = it.def.slice(4) as ResourceKey;
    if (!(RESOURCE_KEYS as readonly string[]).includes(r)) continue;
    load += resourceLoad(resourceW(r), it.qty);
  }
  return load;
}

/** The resource of a def id ("res_oil" → "oil"), or null. */
export function resourceOfDef(def: string): ResourceKey | null {
  if (!def.startsWith("res_")) return null;
  const r = def.slice(4);
  return (RESOURCE_KEYS as readonly string[]).includes(r) ? (r as ResourceKey) : null;
}

/** The room-clock window of a resource event of `kind`. */
export function eventWindowMs(kind: ResEventKind): { startMs: number; endMs: number } {
  const d = RES_EVENTS.KINDS[kind];
  return { startMs: d.startMs, endMs: d.endMs };
}

// ---------------------------------------------------------------- host → W: mint, summary, state

/** POST /api/world/resource-mint: units an event granted (a round, a crate, a terminal…), each by seq. */
export interface ResourceMintRequest {
  eventId: string;
  matchId: string;
  /** Room clock of the grant. */
  atMs: number;
  units: Array<{ seq: number; userId: string; entryId: string; guildId: string | null }>;
}
export interface ResourceMintResponse {
  status: "ok" | "unknown_event";
  /** Seqs written now (a repeat writes none). */
  written: number;
}

/** PvP damage between two sides of the event (aggregated by shooter side, target side and whether the shooter can contest). */
export interface EventHit {
  from: string | null;
  to: string | null;
  dmg: number;
  fromCanContest: boolean;
}

/** One side of the event (guild id for a guild side, `u:<userId>` solo, `p:<party>` a party without a guild). */
export interface EventSide {
  side: string;
  guildId: string | null;
  units: number;
  /** Distinct holders (userIds). */
  holders: string[];
  /** Room clock: the quota was reached / the first unit / the last time a holder of the side stood in the zone. */
  quotaAtMs: number | null;
  firstUnitAtMs: number | null;
  lastInZoneAtMs: number | null;
}

/** Two sides of the event (A-3 coexist, A-15 sparring). */
export interface EventPair {
  a: string;
  b: string;
  /** Both in the yard + zone at the same time. */
  togetherMs: number;
  dmgBetween: number;
  firstHitAtMs: number | null;
  lastHitAtMs: number | null;
  deathsBetween: number;
  /** A party of both sides held the zone together. */
  mixedSquadHeld: boolean;
}

/** One pump / valve round (A-4 afk_hold): its holders with their shots and movement this round. */
export interface EventRound {
  n: number;
  atMs: number;
  ctl: number;
  side: string | null;
  granted: number;
  holders: Array<{ u: string; side: string; presenceMs: number; shots: number; movedPx: number }>;
}

/** POST /api/world/event-summary at DONE (HW §9.11): the EventLedger of the room. */
export interface EventSummaryRequest {
  eventId: string;
  matchId: string;
  end: "DEPLETED" | "EXPIRED";
  startedAtMs: number;
  endedAtMs: number;
  minted: number;
  sides: EventSide[];
  hits: EventHit[];
  pairs: EventPair[];
  rounds: EventRound[];
  /** Serum Lab: the damage of each player to the Chemist's last life (bps of its HP). */
  bossDmg?: Array<{ u: string; side: string; bps: number }>;
}
export interface EventSummaryResponse {
  status: "done" | "already" | "unknown_event";
}

/** POST /api/world/event (kind res_state): the room skipped a plan (late) or started it; W voids a skipped one. */
export interface ResStateReport {
  kind: "res_state";
  eventId: string;
  matchId: string;
  state: "skipped" | "active";
}

// ---------------------------------------------------------------- ev messages (personal, protocol EventsMsg.res)

/**
 * Personal resource notices: `res` — units granted (`+2 Oil barrels`); `res_full` — a round found no room for the
 * unit (`Bag full — no barrel` / `Too heavy`); `res_quota` — the side's quota is reached (`Pump quota reached for
 * [ABC]`); `res_ch` — an event channel (a wreck, a terminal, a crate, a drill) started (`at` = its end) or stopped
 * (`at` 0).
 */
export type ResEvMsg =
  | { t: "res"; def: string; qty: number }
  | { t: "res_full"; why: "full" | "heavy"; kind: ResEventKind }
  | { t: "res_quota"; kind: ResEventKind; tag: string }
  | { t: "res_ch"; obj: number; at: number }
  /** Satellite Crash scanner (HW §9.6): the Signal of the nearest unhacked terminal within SCANNER_PX, −1 out of range. */
  | { t: "res_sig"; s: number };

/** The scanner's Signal 0…SIGNAL_MAX at `dPx` from an unhacked terminal; null beyond RES_MECH.CRASH.SCANNER_PX. */
export function crashSignal(dPx: number): number | null {
  const c = RES_MECH.CRASH;
  if (!Number.isFinite(dPx) || dPx > c.SCANNER_PX) return null;
  return Math.max(0, Math.min(c.SIGNAL_MAX, Math.round(c.SIGNAL_MAX * (1 - Math.max(0, dPx) / c.SCANNER_PX))));
}

/** The scanner pill: "Signal 3/5". */
export function signalLabel(s: number): string {
  return `Signal ${Math.max(0, Math.min(RES_MECH.CRASH.SIGNAL_MAX, Math.round(s)))}/${RES_MECH.CRASH.SIGNAL_MAX}`;
}

/**
 * The vault pill (HW §9.6): drilling — "Drill 42% · HP 80% · 2/5 open"; otherwise "Vault 2/5 open · plant the drill"
 * (all open: "Vault open").
 */
export function vaultLabel(i: { openings: number; drilling: boolean; progressPct: number; hpPct: number }): string {
  const of = RES_MECH.VAULT.OPENINGS;
  const o = Math.max(0, Math.min(of, Math.floor(i.openings)));
  const pct = (x: number) => Math.max(0, Math.min(100, Math.round(Number.isFinite(x) ? x : 0)));
  if (o >= of) return "Vault open";
  if (i.drilling) return `Drill ${pct(i.progressPct)}% · HP ${pct(i.hpPct)}% · ${o}/${of} open`;
  return `Vault ${o}/${of} open · plant the drill`;
}

/** Toast of a round without room (HW §9.5): "Bag full — no barrel" / "Too heavy". */
export function resFullLabel(kind: ResEventKind, why: "full" | "heavy"): string {
  if (why === "heavy") return "Too heavy";
  const u = RES_EVENTS.KINDS[kind].unitName.split(" ").pop()!.toLowerCase();
  return `Bag full — no ${u}`;
}

/** "Held by [TAG]" (HW §9.5: the holding side's tag is shown to the whole tile). */
export function heldByLabel(tag: string): string {
  return `Held by [${tag}]`;
}

// ---------------------------------------------------------------- WorldEvent.aux (kind-specific, public)

/**
 * WorldEvent.aux of a resource event: `;`-joined `k=v` pairs — `q` the tags whose quota is reached (`,`), `v` the
 * valves' holders (`,`, "" free) and `vc` their capture progress 0..100, `t` the convoy truck's HP % and `s` 1 when it
 * stopped, `o` the event objects' units left (`,`: wrecks, crates, terminals, openings), `b` the boss HP %, `d` / `dp`
 * the vault drill's HP % and the opening's progress %.
 */
export interface EventAux {
  q?: string[];
  v?: string[];
  vc?: number[];
  t?: number;
  s?: boolean;
  o?: number[];
  b?: number;
  /** Bank Heist: the drill's HP % (absent — no drill standing) and the running opening's progress %. */
  d?: number;
  dp?: number;
}

const AUX_SAFE = /[;=,]/g;

export function encodeEventAux(a: EventAux): string {
  const parts: string[] = [];
  const list = (xs: readonly string[]) => xs.map((x) => x.replace(AUX_SAFE, "")).join(",");
  if (a.q && a.q.length) parts.push(`q=${list(a.q)}`);
  if (a.v) parts.push(`v=${list(a.v)}`);
  if (a.vc) parts.push(`vc=${a.vc.map((n) => Math.round(n)).join(",")}`);
  if (a.t !== undefined) parts.push(`t=${Math.round(a.t)}`);
  if (a.s) parts.push("s=1");
  if (a.o) parts.push(`o=${a.o.map((n) => Math.round(n)).join(",")}`);
  if (a.b !== undefined) parts.push(`b=${Math.round(a.b)}`);
  if (a.d !== undefined) parts.push(`d=${Math.round(a.d)}`);
  if (a.dp !== undefined) parts.push(`dp=${Math.round(a.dp)}`);
  return parts.join(";");
}

export function decodeEventAux(s: string): EventAux {
  const out: EventAux = {};
  if (!s) return out;
  for (const part of s.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    const nums = () => (v === "" ? [] : v.split(",").map(Number).filter((n) => Number.isFinite(n)));
    if (k === "q") out.q = v === "" ? [] : v.split(",");
    else if (k === "v") out.v = v.split(",");
    else if (k === "vc") out.vc = nums();
    else if (k === "t" && Number.isFinite(Number(v))) out.t = Number(v);
    else if (k === "s") out.s = v === "1";
    else if (k === "o") out.o = nums();
    else if (k === "b" && Number.isFinite(Number(v))) out.b = Number(v);
    else if (k === "d" && Number.isFinite(Number(v))) out.d = Number(v);
    else if (k === "dp" && Number.isFinite(Number(v))) out.dp = Number(v);
  }
  return out;
}

// ---------------------------------------------------------------- HUD labels of the other events (HW §9.6)

/** Water Station status: "Valves 2/3 · [ABC]" while a side holds two, else "Valves 1/3". */
export function valvesLabel(holders: readonly string[], tag: string | null): string {
  const n = holders.filter((h) => h !== "").length;
  const of = RES_MECH.WATER.VALVES;
  return tag ? `Valves ${n}/${of} · [${tag}]` : `Valves ${n}/${of}`;
}

/** Convoy status: "Convoy · truck 64%" while it drives, "Convoy stopped — search the crates" after. */
export function convoyLabel(hpPct: number, stopped: boolean): string {
  return stopped ? "Convoy stopped — search the crates" : `Convoy · truck ${Math.max(0, Math.min(100, Math.round(hpPct)))}%`;
}

/** An event with objects: "<Event> 142/300" (units given out of the cap). */
export function eventCountLabel(kind: ResEventKind, minted: number, cap: number): string {
  return `${eventTextName(kind)} ${fmtThousands(Math.max(0, minted))}/${fmtThousands(Math.max(0, cap))}`;
}

/** The window of a donation (GS P-4 p. 4): "Counts for points" / "Base only". */
export const DONATE_COUNTS_LABEL = "Counts for points";
export const DONATE_BASE_ONLY_LABEL = "Base only";

/** BattleState.wev key of the room's resource event (one per tile cycle). */
export const RES_WEV_KEY = "e";

/** The resource event of a WorldEvent.kind code (3–9), or null. */
export function resEventOfWevKind(code: number): ResEventKind | null {
  return RES_EVENT_KINDS.find((k) => RES_EVENTS.KINDS[k].wevKind === code) ?? null;
}

/** The unit word of the feed (HW §11.1 `event_done`: "[ABC] took the most barrels on Red Mesa"). */
export function unitsWord(kind: ResEventKind): string {
  return `${RES_EVENTS.KINDS[kind].unitName.split(" ").pop()!.toLowerCase()}s`;
}

/** The toast line of a running resource event (HW §9.5): "Pump yard · barrels up for grabs". */
export function resActiveToastLabel(kind: ResEventKind, zone: string): string {
  return `${zone || RES_EVENTS.KINDS[kind].name} · ${unitsWord(kind)} up for grabs`;
}

/** The Base tab's donation line (GS P-4 p. 4): "Pending: 90 pts · donate by Jan 8"; null when nothing would score. */
export function donatePendingLabel(points: number, deadlineAt: number | null): string | null {
  const p = Math.floor(Number.isFinite(points) ? points : 0);
  if (p <= 0 || deadlineAt === null || !Number.isFinite(deadlineAt)) return null;
  return `Pending: ${fmtThousands(p)} pts · donate by ${fmtMonthDay(deadlineAt)}`;
}

/** The donate window's note (GS B-2, P-4 p. 1–6): which donated units score and which only build the base. */
export function donateRulesLabel(): string {
  return `The base gets the BP at once. ${DONATE_COUNTS_LABEL}: carried out by you, minted to your guild, on its home server, in time. ${DONATE_BASE_ONLY_LABEL}: anything else (the market, the storage, someone else's, late).`;
}

/** The answer of a donation (GS B-2, P-4): "Donated 12 · 36 BP to the base · +90 pts" or "… · points when the event ends". */
export function donateDoneLabel(units: number, bp: number, scoredUnits: number, points: number): string {
  const n = (x: number) => fmtThousands(Math.max(0, Math.floor(Number.isFinite(x) ? x : 0)));
  const head = `Donated ${n(units)} · ${n(bp)} BP to the base`;
  if (points > 0) return `${head} · +${n(points)} pts`;
  if (scoredUnits > 0) return `${head} · points when the event ends`;
  return head;
}

/** The donate window's row: "12 count for points · 3 base only" (GS P-4: which units of the stash score). */
export function donateSplitLabel(counted: number, baseOnly: number): string {
  const parts: string[] = [];
  if (counted > 0) parts.push(`${fmtThousands(counted)} ${DONATE_COUNTS_LABEL.toLowerCase()}`);
  if (baseOnly > 0) parts.push(`${fmtThousands(baseOnly)} ${DONATE_BASE_ONLY_LABEL.toLowerCase()}`);
  return parts.join(" · ");
}

/**
 * The stash's Resources row (HW §9.8): "24 Oil barrels · 24 BP", with " · 10 on the market" while some are listed.
 * The raid result's line uses the same words (resourcesLine).
 */
export function stashResourceLabel(r: ResourceKey, units: number, bp: number, listed = 0): string {
  const n = (x: number) => Math.max(0, Math.floor(Number.isFinite(x) ? x : 0));
  const head = `${unitsText(eventOfResource(r), n(units))} · ${fmtThousands(n(bp))} BP`;
  return n(listed) > 0 ? `${head} · ${fmtThousands(n(listed))} on the market` : head;
}

/**
 * The stash row's deadline note (GS P-4 p. 4; resource_stash_v.deadline_at): "12 yours to donate by Oct 23" — the units the
 * owner carried out himself for his guild and the nearest donate deadline of them; null when none, or the deadline passed
 * (they still build the base: the Donate window says which count).
 */
export function stashDonateByLabel(own: number, donateBy: number | null, now: number): string | null {
  const n = Math.max(0, Math.floor(Number.isFinite(own) ? own : 0));
  if (n === 0 || donateBy === null || !Number.isFinite(donateBy) || donateBy < now) return null;
  return `${fmtThousands(n)} yours to donate by ${fmtMonthDay(donateBy)}`;
}

/**
 * The raid result's resources line (HW §9.8: resources never autosell, they go to the stash's Resources section):
 * "24 Oil barrels · 2 Scrap bundles · 28 BP"; null without any. `items` — the extract's lines (SettledItem-like).
 */
export function resourcesLine(items: ReadonlyArray<{ def: string; qty: number }>): string | null {
  const by = new Map<ResourceKey, number>();
  for (const it of items) {
    const r = resourceOfDef(it.def);
    if (r && it.qty > 0) by.set(r, (by.get(r) ?? 0) + Math.floor(it.qty));
  }
  if (by.size === 0) return null;
  const parts = RESOURCE_KEYS.filter((r) => by.has(r)).map((r) => unitsText(eventOfResource(r), by.get(r)!));
  const bp = RESOURCE_KEYS.reduce((s, r) => s + (by.get(r) ?? 0) * resourceW(r), 0);
  return `${parts.join(" · ")} · ${fmtThousands(bp)} BP`;
}

/** The market's rule of a resource lot (HW §9.8, RES_MARKET): "A lot holds 5–100 units of one resource." */
export function resourceLotRuleLabel(): string {
  return `A lot holds ${RES_MARKET.LOT_MIN}–${RES_MARKET.LOT_MAX} units of one resource.`;
}

/** The sell window's title: "Sell Oil". */
export function sellResourceTitle(r: ResourceKey): string {
  return `Sell ${RESOURCE_NAME[r]}`;
}

/** A resource lot of the market (HW §9.8): "30 Oil barrels · 30 BP". */
export function resourceLotLabel(r: ResourceKey, units: number, bp: number): string {
  return stashResourceLabel(r, units, bp);
}

/** The F hint at an open event object (HW §9.6), null for the kinds without one. */
export function eventObjectHint(kind: ResEventKind): string | null {
  switch (kind) {
    case "scrap":
      return "F — strip the wreck";
    case "crash":
      return "F — hack the terminal";
    case "vault":
      return "F — plant the drill";
    default:
      return null;
  }
}
