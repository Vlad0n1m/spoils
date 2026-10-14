/**
 * Rules book, guild base and membership (docs/GUILD_SEASON_RULES.md §4–§5): levels, gates, ration and
 * fuel, the shared storage, recruits, kick / disband delays, the home server. The base gives storage,
 * officers, cosmetic slots, the workshop and a daily ration — never points, multipliers, seats or
 * combat power (§4.1, §4.7). Upgrade, ration and storage logic is WP-12; this file holds the numbers
 * and the small pure helpers both the web and the lobby use.
 */
import { GUILD } from "./guild.js";
import { RESOURCE_KEYS, RESOURCE_NAME, type ResourceKey } from "./resource-events.js";
import { fmtThousands } from "./world-rules.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Gate of a level step (B-1): requirements on the base store, BP by resource. */
export interface BaseGate {
  /** Minimum BP of named resources. */
  min?: Partial<Readonly<Record<ResourceKey, number>>>;
  /** At least this BP over the sum of several resources. */
  sumOf?: ReadonlyArray<{ keys: readonly ResourceKey[]; bp: number }>;
  /** Every one of the 7 resources at least this BP. */
  each?: number;
  /** At least `count` different resources with ≥ `bp` each. */
  distinct?: { count: number; bp: number };
}

export interface BaseLevel {
  level: number;
  /** UI name. */
  name: string;
  /** BP the step to this level costs (× base_cost_scale) and the running total. */
  stepBp: number;
  totalBp: number;
  gate: BaseGate | null;
  officers: number;
  storageSlots: number;
  /** Oil spent per ration claimed, BP. */
  oilPerRationBp: number;
  /** What the level opens (UI keys). */
  unlocks: readonly string[];
}

const L = (b: BaseLevel): BaseLevel => b;

export const BASE = {
  /** BASE.LEVELS (GS §4.2). 1 500 and 3 000 — Vlad's numbers for the first levels (13.10). */
  LEVELS: [
    L({ level: 1, name: "Tent", stepBp: 0, totalBp: 0, gate: null, officers: 3, storageSlots: 20, oilPerRationBp: 0.25, unlocks: ["tag", "ration"] }),
    L({ level: 2, name: "Camp", stepBp: 1_500, totalBp: 1_500, gate: null, officers: 3, storageSlots: 30, oilPerRationBp: 0.25, unlocks: ["tag_color_slot"] }),
    L({ level: 3, name: "Outpost", stepBp: 1_500, totalBp: 3_000, gate: { distinct: { count: 2, bp: 300 } }, officers: 4, storageSlots: 40, oilPerRationBp: 0.25, unlocks: ["emblem_slot"] }),
    L({ level: 4, name: "Depot", stepBp: 3_000, totalBp: 6_000, gate: { min: { electronics: 600 } }, officers: 4, storageSlots: 55, oilPerRationBp: 0.5, unlocks: ["flag_slot", "workshop_1"] }),
    L({ level: 5, name: "Fort", stepBp: 5_000, totalBp: 11_000, gate: { min: { serum: 800 }, sumOf: [{ keys: ["water", "provisions"], bp: 1_500 }] }, officers: 5, storageSlots: 70, oilPerRationBp: 0.5, unlocks: ["extract_anim_slot"] }),
    L({ level: 6, name: "Stronghold", stepBp: 6_000, totalBp: 17_000, gate: { min: { gold: 1_200 }, each: 600 }, officers: 5, storageSlots: 85, oilPerRationBp: 0.75, unlocks: ["tag_frame_slot", "workshop_2"] }),
    L({ level: 7, name: "Citadel", stepBp: 7_000, totalBp: 24_000, gate: { each: 900 }, officers: 6, storageSlots: 100, oilPerRationBp: 0.75, unlocks: ["banner_slot"] }),
    L({ level: 8, name: "Bastion", stepBp: 10_000, totalBp: 34_000, gate: { each: 1_400 }, officers: 6, storageSlots: 120, oilPerRationBp: 1, unlocks: ["base_look_slot"] }),
  ] as readonly BaseLevel[],
  MAX_LEVEL: 8,
  /** economy_params.base_cost_scale: before S1 it moves both ways by econ-sim; after the start only down, publicly. */
  COST_SCALE_DEFAULT: 1,
  /** B-1: a gate on a resource not released (or released < 14 days ago) is replaced by the same BP of any released ones. */
  RELEASE_GRACE_DAYS: 14,
  /** B-3: an upgrade never takes oil below 7 days of rations. */
  UPGRADE_KEEP_OIL_DAYS: 7,
  /** B-4 ration: once per UTC day; tenure ≥ 24 h, account ≥ 72 h, level ≥ 5, a ≥ 8 min session in the last 24 h. */
  RATION: {
    TENURE_MS: 24 * HOUR,
    ACCOUNT_AGE_MS: 72 * HOUR,
    MIN_LEVEL: 5,
    SESSION_WITHIN_MS: 24 * HOUR,
    /** The same size on every level, ≤ 150 CR-eq: ammo of your gun for 90 CR at trader prices + 1 bandage. */
    CR_EQ_MAX: 150,
    AMMO_CR: 90,
    BANDAGES: 1,
    ASLEEP_LABEL: "Asleep — donate oil",
    REFUEL_LABEL: "Buy oil on the market to refuel",
  },
  /** B-6 storage: deposit with tenure ≥ 24 h; officers take without a limit, members ≤ 3 items a day; no bound items. */
  STORAGE: { DEPOSIT_TENURE_MS: 24 * HOUR, MEMBER_TAKE_PER_DAY: 3 },
  /** M-1: 20 seats (GUILD.MAX_MEMBERS) + 4 recruit seats; the base level never adds seats. */
  SEATS: GUILD.MAX_MEMBERS,
  RECRUIT_SLOTS: 4,
  /** M-2: a recruit joined below level 10; after 21 days without a seat — "Recruit term ended", out as kicked. */
  RECRUIT_BELOW_LEVEL: 10,
  RECRUIT_TERM_DAYS: 21,
  RECRUIT_CRON_UTC: "00:15",
  /** M-5: kicking a member with ≥ 2 % of the season points — leader only, runs after 24 h, any officer can cancel. */
  BIG_KICK_SHARE: 0.02,
  BIG_KICK_DELAY_MS: 24 * HOUR,
  /** After T−21 a top-10 guild's kick, leader transfer and disband run 24 h late, officers can cancel. */
  TOP10_ACTION_DELAY_MS: 24 * HOUR,
  /** M-6: disband with season points — leader only, 72 h, any officer cancels; impossible after the roster lock. */
  DISBAND_DELAY_MS: 72 * HOUR,
  /** M-7: tags of guilds with season points are held until Final + 90 days; prize winners' tags forever. */
  TAG_HOLD_AFTER_FINAL_DAYS: 90,
  /** §5.6 home server: change at most every 14 days, only to a server ≥ 7 days old with active_fill ≥ 30 % (or the only one); frozen from T−21. */
  HOME_SERVER: { CHANGE_EVERY_DAYS: 14, SERVER_MIN_AGE_DAYS: 7, MIN_ACTIVE_FILL: 0.3 },
  /** §4.2 calibration (econ-sim): BP a week by player profile — core ≈ 120, active+ ≈ 60, active ≈ 26, casual 0. */
  CARRY_PROFILES: { core: 120, activePlus: 60, active: 26, casual: 0 },
} as const;

/** Level row (1..8). */
export function baseLevel(level: number): BaseLevel {
  // A broken level (NaN from a bad row) reads as L1 instead of returning undefined.
  const l = Math.max(1, Math.min(BASE.MAX_LEVEL, Number.isFinite(level) ? Math.floor(level) : 1));
  return BASE.LEVELS[l - 1]!;
}

const nonNeg = (v: number): number => (Number.isFinite(v) ? Math.max(0, v) : 0);

/**
 * Oil a base needs for `days` of rations for `members` claimants at `level`, BP. Always a finite
 * number: B-3 compares the oil left after an upgrade with it, and a NaN reserve would let any
 * upgrade through (`left < NaN` is false).
 */
export function rationOilBp(level: number, members: number, days: number): number {
  return baseLevel(level).oilPerRationBp * nonNeg(members) * nonNeg(days);
}

/** Smallest BP of a store that satisfies a gate (B-1 says it never exceeds the step's BP). */
export function gateMinBp(gate: BaseGate | null): number {
  if (!gate) return 0;
  const need: Record<ResourceKey, number> = Object.fromEntries(RESOURCE_KEYS.map((k) => [k, gate.each ?? 0])) as Record<ResourceKey, number>;
  for (const [k, v] of Object.entries(gate.min ?? {})) need[k as ResourceKey] = Math.max(need[k as ResourceKey], v ?? 0);
  let extra = 0;
  for (const s of gate.sumOf ?? []) extra += Math.max(0, s.bp - s.keys.reduce((acc, k) => acc + need[k], 0));
  let distinct = 0;
  if (gate.distinct) {
    const have = RESOURCE_KEYS.filter((k) => need[k] >= gate.distinct!.bp).length;
    distinct = Math.max(0, gate.distinct.count - have) * gate.distinct.bp;
  }
  return Object.values(need).reduce((s, v) => s + v, 0) + extra + distinct;
}

/** Days since a resource was released, or null when it is not released yet. */
export function releasedDays(releasedAt: number | null | undefined, now: number): number | null {
  return releasedAt === null || releasedAt === undefined ? null : Math.floor((now - releasedAt) / DAY);
}

/** B-1: does a gate on `res` count as it is, or is it replaced by the same BP of any released resource? */
export function gateResourceLive(releasedAt: number | null | undefined, now: number): boolean {
  const d = releasedDays(releasedAt, now);
  return d !== null && d >= BASE.RELEASE_GRACE_DAYS;
}

/** B-1 label of a replaced gate: "Gold not released — any 1,200 BP" (`bp` — the gate's BP on that resource). */
export function gateReplacedLabel(res: ResourceKey, bp: number): string {
  return `${RESOURCE_NAME[res]} not released — any ${fmtThousands(bp)} BP`;
}

/** M-6 confirmation (GS §5.4) from BASE.DISBAND_DELAY_MS: "Disbanding is scheduled in 72 h. Any officer can cancel." */
export function disbandScheduledLabel(): string {
  return `Disbanding is scheduled in ${BASE.DISBAND_DELAY_MS / HOUR} h. Any officer can cancel.`;
}

/** Board row (GS §6.1, M-1): members of the BASE.SEATS seats and the verified ones: "Members 18/20 · ✓ 9". */
export function membersLabel(members: number, verified: number): string {
  return `Members ${fmtThousands(members)}/${BASE.SEATS} · ✓ ${fmtThousands(verified)}`;
}
