/**
 * Rules book, guild base and membership (docs/GUILD_SEASON_RULES.md §4–§5): levels, gates, ration and
 * fuel, the shared storage, recruits, kick / disband delays, the home server. The base gives storage,
 * officers, cosmetic slots, the workshop and a daily ration — never points, multipliers, seats or
 * combat power (§4.1, §4.7). This file holds the numbers and every deciding function of WP-12 (the
 * web's lib/guild feeds them rows): the B-1 gates with their replacement, the upgrade's spend plan (B-3),
 * the ration (B-4, B-5), the storage (B-6), seats and recruits (M-1, M-2), the kick / disband delays
 * (M-5, M-6), tag holds (M-7), tenure (§5.5) and every label with a rule number.
 */
import { CONSUMABLES_CR, XP } from "./economy.js";
import { GUILD } from "./guild.js";
import { rationDefOf } from "./item-defs.js";
import type { AmmoType } from "./items.js";
import { RES_EVENTS, RES_EVENT_KINDS, RESOURCE_KEYS, RESOURCE_NAME, type ResourceKey } from "./resource-events.js";
import { SEASON_RULES, type MembershipSpan } from "./season-rules.js";
import { SHOP_GUARD } from "./tile-loot.js";
import { fmtThousands } from "./world-rules.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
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
  /** The admin editor's sanity bounds of base_cost_scale (a typo guard, not a calibration: econ-sim sets the value). */
  COST_SCALE_EDIT_RANGE: [0.1, 10] as readonly [number, number],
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
    /** The kits (one per ammo type — "your gun's ammo"); every level offers all of them in S1. */
    AMMO: ["light", "shell", "heavy", "bolt"] as readonly AmmoType[],
    /** "A ≥ 8 min session" — the counted session of the season rules (XP.MIN_ONMAP_MS). */
    SESSION_MIN_MS: XP.MIN_ONMAP_MS,
    ASLEEP_LABEL: "Asleep — donate oil",
    REFUEL_LABEL: "Buy oil on the market to refuel",
  },
  /**
   * B-6 storage: deposit with tenure ≥ 24 h; officers take without a limit, members ≤ 3 items a day; no
   * bound items. One slot = one unique or one stack of a def up to its stack size.
   */
  STORAGE: { DEPOSIT_TENURE_MS: 24 * HOUR, MEMBER_TAKE_PER_DAY: 3 },
  /** UI names of what a level opens (BaseLevel.unlocks). */
  UNLOCK_LABEL: {
    tag: "Guild tag",
    ration: "Daily ration",
    tag_color_slot: "Tag color slot",
    emblem_slot: "Emblem slot",
    flag_slot: "Flag slot",
    workshop_1: "Workshop I",
    extract_anim_slot: "Extract animation slot",
    tag_frame_slot: "Tag frame slot",
    workshop_2: "Workshop II",
    banner_slot: "Banner slot",
    base_look_slot: "Base look slot",
  } as Readonly<Record<string, string>>,
  /** B-7: the BaseLevel.unlocks key that opens each cosmetic slot (one design worn per slot; the designs: guild-designs.ts). */
  SLOT_UNLOCK: {
    tag_color: "tag_color_slot",
    emblem: "emblem_slot",
    flag: "flag_slot",
    extract_anim: "extract_anim_slot",
    tag_frame: "tag_frame_slot",
    banner: "banner_slot",
    base_look: "base_look_slot",
  },
  /**
   * The workshop (GS §4.6): a character skin printed for a member from the base store's BP plus a SPOILS print
   * fee (50/50, Vlad's price — guild-designs.ts). UNLOCK: the BaseLevel.unlocks keys of Workshop I (L4) and II
   * (L6); a workshop prints the skins of its tier and below. PRINT_BP by tier, × base_cost_scale (rounded up):
   * the plan's default until WP-18 calibrates it (~1 day of a core guild's carry for tier 1, §4.2).
   */
  WORKSHOP: { UNLOCK: ["workshop_1", "workshop_2"], PRINT_BP: [250, 500] },
  /** M-1: 20 seats (GUILD.MAX_MEMBERS) + 4 recruit seats; the base level never adds seats. */
  SEATS: GUILD.MAX_MEMBERS,
  RECRUIT_SLOTS: 4,
  /** M-2: a recruit joined below level 10; after 21 days without a seat — "Recruit term ended", out as kicked. */
  RECRUIT_BELOW_LEVEL: 10,
  RECRUIT_TERM_DAYS: 21,
  RECRUIT_CRON_UTC: "00:15",
  /** M-2: the chat line and the leave reason when the term ends. */
  RECRUIT_TERM_ENDED_LABEL: "Recruit term ended",
  /** M-5: kicking a member with ≥ 2 % of the season points — leader only, runs after 24 h, any officer can cancel. */
  BIG_KICK_SHARE: 0.02,
  BIG_KICK_DELAY_MS: 24 * HOUR,
  /** After T−21 a top-10 guild's kick, leader transfer and disband run 24 h late, officers can cancel. */
  TOP10_ACTION_DELAY_MS: 24 * HOUR,
  /** M-6: disband with season points — leader only, 72 h, any officer cancels; impossible after the roster lock. */
  DISBAND_DELAY_MS: 72 * HOUR,
  /** M-6: the refusal after the roster lock (and for a guild ever placed in the top 10, until Final). */
  DISBAND_LOCKED_LABEL: "Disband is locked until the season is final.",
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

// ---------------------------------------------------------------- BP arithmetic

/** BP are kept to hundredths (a ration burns 0.25 BP of oil): every sum and plan rounds here. */
export function roundBp(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

/** A base store: BP by resource (missing = 0). */
export type BaseStore = Readonly<Partial<Record<ResourceKey, number>>>;

const have = (store: BaseStore, r: ResourceKey): number => nonNeg(store[r] ?? 0);

/** Σ BP of a store. */
export function storeTotalBp(store: BaseStore): number {
  return roundBp(RESOURCE_KEYS.reduce((s, r) => s + have(store, r), 0));
}

/**
 * B-3 price of the step to level `to` (2..8): stepBp × economy_params.base_cost_scale, rounded up.
 * A non-finite or negative scale reads as BASE.COST_SCALE_DEFAULT.
 */
export function stepCostBp(to: number, scale: number = BASE.COST_SCALE_DEFAULT): number {
  return Math.ceil(baseLevel(to).stepBp * costScale(scale));
}

function costScale(scale: number): number {
  return Number.isFinite(scale) && scale > 0 ? scale : BASE.COST_SCALE_DEFAULT;
}

// ---------------------------------------------------------------- B-1 release of resources

/** Release time by resource (absent = not released). */
export type ReleasedAt = Readonly<Partial<Record<ResourceKey, number>>>;

const isResource = (k: unknown): k is ResourceKey => typeof k === "string" && (RESOURCE_KEYS as readonly string[]).includes(k);

/** The release schedule (RES_EVENTS.PHASE_FROM_DAY from the season start): when each resource comes out. */
export function scheduledReleaseAt(seasonStartsAt: number | null): ReleasedAt {
  if (seasonStartsAt === null || !Number.isFinite(seasonStartsAt)) return {};
  const out: Partial<Record<ResourceKey, number>> = {};
  for (const k of RES_EVENT_KINDS) {
    const d = RES_EVENTS.KINDS[k];
    out[d.resource] = seasonStartsAt + (RES_EVENTS.PHASE_FROM_DAY[d.phase] - 1) * DAY;
  }
  return out;
}

/**
 * economy_params.released_resources → the release time of each resource (B-1, HW §9.1, plan §5 p. 75).
 * The param is W's live switch (a public changelog line on every edit, GS §8.7):
 * - absent / null — the schedule (scheduledReleaseAt of the season start);
 * - an object `{ "<resource>": <ISO time | ms> }` — exactly those resources, released at those times
 *   (a phase held back or opened early);
 * - a list `["oil", …]` — those resources, at their scheduled time (or long ago without a season start).
 * Unknown keys and unreadable times are ignored.
 */
export function releasedResourcesAt(param: unknown, seasonStartsAt: number | null): ReleasedAt {
  if (param === null || param === undefined) return scheduledReleaseAt(seasonStartsAt);
  const out: Partial<Record<ResourceKey, number>> = {};
  if (Array.isArray(param)) {
    const sched = scheduledReleaseAt(seasonStartsAt);
    for (const k of param) if (isResource(k)) out[k] = sched[k] ?? 0;
    return out;
  }
  if (typeof param === "object") {
    for (const [k, v] of Object.entries(param as Record<string, unknown>)) {
      if (!isResource(k)) continue;
      const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN;
      if (Number.isFinite(t)) out[k] = t;
    }
  }
  return out;
}

/**
 * A released_resources value as an admin types it (B-1, GS §8.7: every edit is public): null (the
 * schedule), a list of resources, or `{ resource: ISO time | ms }`. Strict, unlike releasedResourcesAt
 * (which ignores what it cannot read): an unknown resource or an unreadable time refuses the edit.
 * Returns the value to store (times as ISO strings) or null when it is refused.
 */
export function parseReleasedParam(raw: unknown): { value: null | ResourceKey[] | Partial<Record<ResourceKey, string>> } | null {
  if (raw === null) return { value: null };
  if (Array.isArray(raw)) {
    if (!raw.every(isResource)) return null;
    return { value: RESOURCE_KEYS.filter((k) => raw.includes(k)) };
  }
  if (typeof raw !== "object") return null;
  const out: Partial<Record<ResourceKey, string>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isResource(k)) return null;
    const t = typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : Number.NaN;
    if (!Number.isFinite(t)) return null;
    out[k] = new Date(t).toISOString();
  }
  return { value: out };
}

/** The resources whose release time differs between two readings (absent = not released), in book order. */
export function releaseChanges(before: ReleasedAt, after: ReleasedAt): Array<{ resource: ResourceKey; from: number | null; to: number | null }> {
  const out: Array<{ resource: ResourceKey; from: number | null; to: number | null }> = [];
  for (const r of RESOURCE_KEYS) {
    const a = before[r] ?? null;
    const b = after[r] ?? null;
    if (a !== b) out.push({ resource: r, from: a, to: b });
  }
  return out;
}

/**
 * B-3 / §4.2: base_cost_scale moves both ways before the season starts and only down from the start
 * (publicly); a value outside BASE.COST_SCALE_EDIT_RANGE is a typo. null = allowed, else why not.
 */
export function costScaleChangeDeny(i: { from: number; to: number; seasonStartsAt: number | null; now: number }): "range" | "only_down" | null {
  const [lo, hi] = BASE.COST_SCALE_EDIT_RANGE;
  if (!Number.isFinite(i.to) || i.to < lo || i.to > hi) return "range";
  const started = i.seasonStartsAt !== null && i.now >= i.seasonStartsAt;
  return started && i.to > i.from ? "only_down" : null;
}

/** Resources released by `now` (the list resEventEnabled reads, HW §9.1). */
export function releasedList(at: ReleasedAt, now: number): ResourceKey[] {
  return RESOURCE_KEYS.filter((r) => at[r] !== undefined && at[r]! <= now);
}

// ---------------------------------------------------------------- B-1 gates

/**
 * One row of a gate as the Base tab shows it and the upgrade checks it:
 * - `min` — one live resource ≥ bp; `sum` — live resources together ≥ bp; `distinct` — ≥ count live
 *   resources with ≥ bp each (`have` counts them);
 * - `any` — B-1 replacement: the same BP of any released resources (`replaced` names the resource,
 *   null for the part of a `distinct` gate that has too few live resources; `count` then says how many).
 * All `any` rows share one pool (the released BP above what the live rows hold), so their `ok` is the same.
 */
export interface GateRow {
  kind: "min" | "sum" | "distinct" | "any";
  keys: ResourceKey[];
  bp: number;
  count?: number;
  replaced?: ResourceKey | null;
  have: number;
  ok: boolean;
}

export interface GateCheck {
  ok: boolean;
  rows: GateRow[];
}

/**
 * B-1 check of the gate of the step to level `to` against a store: a requirement on a resource that is
 * not live (gateResourceLive: released ≥ RELEASE_GRACE_DAYS ago) becomes the same BP of any released
 * resource. Gate BP scale with base_cost_scale (rounded down), so a gate never exceeds its step's price
 * at any scale. Pure.
 */
export function gateCheck(to: number, store: BaseStore, released: ReleasedAt, now: number, scale: number = BASE.COST_SCALE_DEFAULT): GateCheck {
  const gate = baseLevel(to).gate;
  const k = costScale(scale);
  const sc = (bp: number): number => Math.floor(bp * k);
  const live = (r: ResourceKey): boolean => gateResourceLive(released[r] ?? null, now);
  const rows: GateRow[] = [];
  if (!gate) return { ok: true, rows };
  const need = new Map<ResourceKey, number>();
  for (const r of RESOURCE_KEYS) if (gate.each) need.set(r, gate.each);
  for (const [r, v] of Object.entries(gate.min ?? {})) need.set(r as ResourceKey, Math.max(need.get(r as ResourceKey) ?? 0, v ?? 0));
  // BP the live rows hold back from the shared pool of the `any` rows.
  const held = new Map<ResourceKey, number>();
  const hold = (r: ResourceKey, bp: number) => held.set(r, (held.get(r) ?? 0) + bp);
  const anyRows: GateRow[] = [];
  for (const r of RESOURCE_KEYS) {
    const v = need.get(r);
    if (!v) continue;
    const bp = sc(v);
    if (live(r)) {
      rows.push({ kind: "min", keys: [r], bp, have: have(store, r), ok: have(store, r) >= bp });
      hold(r, Math.min(have(store, r), bp));
    } else anyRows.push({ kind: "any", keys: [], bp, replaced: r, have: 0, ok: false });
  }
  for (const s of gate.sumOf ?? []) {
    const bp = sc(s.bp);
    if (s.keys.every(live)) {
      const h = roundBp(s.keys.reduce((acc, r) => acc + have(store, r), 0));
      rows.push({ kind: "sum", keys: [...s.keys], bp, have: h, ok: h >= bp });
      let left = bp;
      for (const r of [...s.keys].sort((a, b) => have(store, b) - have(store, a))) {
        const free = Math.max(0, have(store, r) - (held.get(r) ?? 0));
        const take = Math.min(free, left);
        hold(r, take);
        left -= take;
      }
    } else anyRows.push({ kind: "any", keys: [], bp, replaced: s.keys.find((r) => !live(r)) ?? null, have: 0, ok: false });
  }
  if (gate.distinct) {
    const { count, bp: per } = gate.distinct;
    const bp = sc(per);
    const liveKeys = RESOURCE_KEYS.filter(live);
    const n = Math.min(count, liveKeys.length);
    if (n > 0) {
      const enough = liveKeys.filter((r) => have(store, r) - (held.get(r) ?? 0) >= bp).sort((a, b) => have(store, b) - have(store, a));
      rows.push({ kind: "distinct", keys: liveKeys, bp, count: n, have: enough.length, ok: enough.length >= n });
      for (const r of enough.slice(0, n)) hold(r, bp);
    }
    if (count > n) anyRows.push({ kind: "any", keys: [], bp: (count - n) * bp, count: count - n, replaced: null, have: 0, ok: false });
  }
  if (anyRows.length > 0) {
    const pool = roundBp(releasedList(released, now).reduce((acc, r) => acc + Math.max(0, have(store, r) - (held.get(r) ?? 0)), 0));
    const want = anyRows.reduce((acc, x) => acc + x.bp, 0);
    for (const x of anyRows) rows.push({ ...x, keys: releasedList(released, now), have: pool, ok: pool >= want });
  }
  return { ok: rows.every((x) => x.ok), rows };
}

/** Label of a gate row: "Electronics ≥ 600 BP", "Water + Provisions ≥ 1,500 BP", "2 resources ≥ 300 BP each", "Gold not released — any 1,200 BP". */
export function gateRowLabel(row: GateRow): string {
  switch (row.kind) {
    case "min":
      return `${RESOURCE_NAME[row.keys[0]!]} ≥ ${fmtThousands(row.bp)} BP`;
    case "sum":
      return `${row.keys.map((r) => RESOURCE_NAME[r]).join(" + ")} ≥ ${fmtThousands(row.bp)} BP`;
    case "distinct":
      return `${fmtThousands(row.count ?? 0)} resources ≥ ${fmtThousands(row.bp)} BP each`;
    case "any":
      return row.replaced
        ? gateReplacedLabel(row.replaced, row.bp)
        : `${fmtThousands(row.count ?? 0)} more resources not released — any ${fmtThousands(row.bp)} BP`;
  }
}

// ---------------------------------------------------------------- B-3 upgrade

export type UpgradeDeny = "max_level" | "gate" | "bp" | "oil_reserve";

export type UpgradePlan =
  | { ok: true; to: number; costBp: number; spend: Partial<Record<ResourceKey, number>>; gate: GateCheck; keepOilBp: number }
  | { ok: false; code: UpgradeDeny; to: number; costBp: number; gate: GateCheck; keepOilBp: number };

/**
 * B-3: the step from `level` to level + 1 — its price (× scale), the B-1 gate, and which BP of the store
 * it spends: the gate's resources first (each live requirement, then the replaced BP), the rest from the
 * fullest resources, oil last; oil never goes below 7 days of rations at the new level for `claimants`
 * (BASE.UPGRADE_KEEP_OIL_DAYS). Spending BP takes no points (they were written at the donation). Pure.
 */
export function upgradePlan(i: {
  level: number;
  store: BaseStore;
  released: ReleasedAt;
  now: number;
  scale?: number;
  claimants: number;
}): UpgradePlan {
  const level = baseLevel(i.level).level;
  const to = Math.min(BASE.MAX_LEVEL, level + 1);
  const costBp = level >= BASE.MAX_LEVEL ? 0 : stepCostBp(to, i.scale);
  const gate = gateCheck(to, i.store, i.released, i.now, i.scale);
  const keepOilBp = roundBp(rationOilBp(to, i.claimants, BASE.UPGRADE_KEEP_OIL_DAYS));
  const base = { to, costBp, gate, keepOilBp };
  if (level >= BASE.MAX_LEVEL) return { ok: false, code: "max_level", ...base };
  if (!gate.ok) return { ok: false, code: "gate", ...base };
  if (storeTotalBp(i.store) < costBp) return { ok: false, code: "bp", ...base };
  const spend = new Map<ResourceKey, number>();
  const spent = (r: ResourceKey) => spend.get(r) ?? 0;
  const free = (r: ResourceKey) => Math.max(0, have(i.store, r) - spent(r) - (r === "oil" ? keepOilBp : 0));
  let left = costBp;
  const take = (r: ResourceKey, bp: number): number => {
    const n = roundBp(Math.min(free(r), bp, left));
    if (n > 0) {
      spend.set(r, roundBp(spent(r) + n));
      left = roundBp(left - n);
    }
    return n;
  };
  // Fullest first, oil last (it is the fuel).
  const order = (keys: readonly ResourceKey[]) => [...keys].sort((a, b) => Number(a === "oil") - Number(b === "oil") || free(b) - free(a));
  let short = false;
  for (const row of gate.rows) {
    if (row.kind === "min") {
      const r = row.keys[0]!;
      const want = roundBp(Math.max(0, row.bp - spent(r)));
      short = take(r, want) < want || short;
    } else if (row.kind === "sum") {
      let want = Math.max(0, row.bp - row.keys.reduce((s, r) => s + spent(r), 0));
      for (const r of order(row.keys)) want -= take(r, want);
      short = want > 0 || short;
    } else if (row.kind === "distinct") {
      const picks = order(row.keys).filter((r) => free(r) + spent(r) >= row.bp).slice(0, row.count ?? 0);
      for (const r of picks) take(r, Math.max(0, row.bp - spent(r)));
      short = picks.length < (row.count ?? 0) || short;
    }
  }
  const anyWant = gate.rows.filter((r) => r.kind === "any").reduce((s, r) => s + r.bp, 0);
  let any = anyWant;
  for (const r of order(releasedList(i.released, i.now))) any -= take(r, any);
  short = any > 0 || short;
  for (const r of order(RESOURCE_KEYS)) take(r, left);
  if (short || left > 0) return { ok: false, code: "oil_reserve", ...base };
  return { ok: true, ...base, spend: Object.fromEntries(spend) as Partial<Record<ResourceKey, number>> };
}

/** "Lv 3 · Outpost". */
export function baseLevelLabel(level: number): string {
  const l = baseLevel(level);
  return `Lv ${l.level} · ${l.name}`;
}

/** "Upgrade to Lv 4 · Depot — 3,000 BP". */
export function upgradeCostLabel(to: number, costBp: number): string {
  return `Upgrade to ${baseLevelLabel(to)} — ${fmtThousands(costBp)} BP`;
}

/** "1,200 BP" (whole BP, hundredths dropped). */
export function bpLabel(bp: number): string {
  return `${fmtThousands(Math.floor(nonNeg(bp)))} BP`;
}

/** Why an upgrade is refused (UpgradeDeny), for the Base tab. */
export function upgradeDenyLabel(code: UpgradeDeny): string {
  switch (code) {
    case "max_level":
      return `The base is at its top level (${baseLevelLabel(BASE.MAX_LEVEL)})`;
    case "gate":
      return "The gate is not met yet";
    case "bp":
      return "Not enough BP in the base store";
    case "oil_reserve":
      return `Keep ${BASE.UPGRADE_KEEP_OIL_DAYS} days of ration oil — donate more first`;
  }
}

/** Unlock names of a level ("Tag color slot"). */
export function unlockLabels(level: number): string[] {
  return baseLevel(level).unlocks.map((u) => BASE.UNLOCK_LABEL[u] ?? u);
}

/** Every cosmetic slot or access open at `level` (B-7), in level order. */
export function openUnlocks(level: number): string[] {
  const l = baseLevel(level).level;
  return BASE.LEVELS.filter((x) => x.level <= l).flatMap((x) => [...x.unlocks]);
}

// ---------------------------------------------------------------- B-4 / B-5 ration and fuel

/** A claimed ration's stash stacks: ammo for BASE.RATION.AMMO_CR at trader prices + BANDAGES bandages. */
export function rationKit(ammo: AmmoType): Array<{ def: string; qty: number }> {
  const a = CONSUMABLES_CR[`ammo_${ammo}`];
  return [
    { def: rationDefOf(`ammo_${ammo}`), qty: Math.floor((BASE.RATION.AMMO_CR * a.qty) / a.cr) },
    { def: rationDefOf("bandage"), qty: BASE.RATION.BANDAGES },
  ];
}

/** CR-eq of a kit at trader prices (≤ BASE.RATION.CR_EQ_MAX). */
export function rationCrEq(kit: ReadonlyArray<{ def: string; qty: number }>): number {
  let cr = 0;
  for (const k of kit) {
    const base = k.def.replace(/^ration_/, "") as keyof typeof CONSUMABLES_CR;
    const c = CONSUMABLES_CR[base];
    if (c) cr += (c.cr * k.qty) / c.qty;
  }
  return cr;
}

/** B-5: the base sleeps when its oil cannot pay one ration at its level. */
export function baseAsleep(oilBp: number, level: number): boolean {
  return nonNeg(oilBp) + 1e-9 < baseLevel(level).oilPerRationBp;
}

/** Rations the base's oil still pays at its level. */
export function rationsOfOil(oilBp: number, level: number): number {
  return Math.floor((nonNeg(oilBp) + 1e-9) / baseLevel(level).oilPerRationBp);
}

/** Base tab status: "Powered · 41 rations of oil" or "Asleep — donate oil". */
export function poweredLabel(oilBp: number, level: number): string {
  const n = rationsOfOil(oilBp, level);
  return n > 0 ? `Powered · ${fmtThousands(n)} ration${n === 1 ? "" : "s"} of oil` : BASE.RATION.ASLEEP_LABEL;
}

export type RationDeny = "asleep" | "claimed" | "tenure" | "account_age" | "level" | "no_session";

/**
 * B-4: can a member claim today's ration? All at once: the base is not asleep, none claimed this UTC
 * day, tenure ≥ 24 h, account ≥ 72 h, level ≥ 5, a counted session (≥ 8 min) in the last 24 h. null = yes.
 */
export function rationDecision(i: {
  asleep: boolean;
  claimedToday: boolean;
  tenureMs: number;
  accountAgeMs: number;
  level: number;
  recentSession: boolean;
}): RationDeny | null {
  if (i.claimedToday) return "claimed";
  if (i.asleep) return "asleep";
  if (!(i.tenureMs >= BASE.RATION.TENURE_MS)) return "tenure";
  if (!(i.accountAgeMs >= BASE.RATION.ACCOUNT_AGE_MS)) return "account_age";
  if (!(i.level >= BASE.RATION.MIN_LEVEL)) return "level";
  if (!i.recentSession) return "no_session";
  return null;
}

/** Why there is no ration (RationDeny), for the Base tab. */
export function rationDenyLabel(code: RationDeny): string {
  switch (code) {
    case "asleep":
      return BASE.RATION.ASLEEP_LABEL;
    case "claimed":
      return "Today's ration is claimed — the next one after midnight UTC";
    case "tenure":
      return `Rations after ${BASE.RATION.TENURE_MS / HOUR} h in the guild`;
    case "account_age":
      return `Rations for accounts older than ${BASE.RATION.ACCOUNT_AGE_MS / HOUR} h`;
    case "level":
      return `Rations from level ${BASE.RATION.MIN_LEVEL}`;
    case "no_session":
      return `Play a raid of ${BASE.RATION.SESSION_MIN_MS / MIN} min first (last ${BASE.RATION.SESSION_WITHIN_MS / HOUR} h)`;
  }
}

/** "60 Light ammo (ration) + 1 Bandage (ration)" — the kit's stacks with their names from `nameOf`. */
export function rationKitLabel(kit: ReadonlyArray<{ def: string; qty: number }>, nameOf: (def: string) => string): string {
  return kit.map((k) => `${fmtThousands(k.qty)} ${nameOf(k.def)}`).join(" + ");
}

// ---------------------------------------------------------------- B-6 storage

/** Slots `qty` of a def take in the storage: a unique 1, a stack ceil(qty / stack). */
export function storageSlotsFor(stack: number, unique: boolean, qty: number): number {
  if (unique) return 1;
  return Math.ceil(nonNeg(qty) / Math.max(1, Math.floor(stack)));
}

export type StorageDeny = "tenure" | "bound" | "full" | "take_limit" | "not_officer_take";

/** B-6 deposit: tenure ≥ 24 h, never a bound item or a ration, within the level's slots. null = yes. */
export function storageDepositDecision(i: { tenureMs: number; bound: boolean; usedSlots: number; addSlots: number; level: number }): StorageDeny | null {
  if (i.bound) return "bound";
  if (!(i.tenureMs >= BASE.STORAGE.DEPOSIT_TENURE_MS)) return "tenure";
  if (i.usedSlots + i.addSlots > baseLevel(i.level).storageSlots) return "full";
  return null;
}

/** B-6 take: officers (and the leader) without a limit, members ≤ MEMBER_TAKE_PER_DAY items a UTC day. null = yes. */
export function storageTakeDecision(i: { officer: boolean; takenToday: number }): StorageDeny | null {
  if (i.officer) return null;
  return i.takenToday >= BASE.STORAGE.MEMBER_TAKE_PER_DAY ? "take_limit" : null;
}

/** "Storage 12/40". */
export function storageSlotsLabel(used: number, level: number): string {
  return `Storage ${fmtThousands(used)}/${fmtThousands(baseLevel(level).storageSlots)}`;
}

/** Member's take allowance: "2/3 taken today". */
export function storageTakenLabel(taken: number): string {
  return `${fmtThousands(Math.min(taken, BASE.STORAGE.MEMBER_TAKE_PER_DAY))}/${BASE.STORAGE.MEMBER_TAKE_PER_DAY} taken today`;
}

/** Why a storage move is refused (StorageDeny). */
export function storageDenyLabel(code: StorageDeny): string {
  switch (code) {
    case "tenure":
      return `Deposits after ${BASE.STORAGE.DEPOSIT_TENURE_MS / HOUR} h in the guild`;
    case "bound":
      return "Bound items and rations stay with their owner";
    case "full":
      return "The guild storage is full — upgrade the base for more slots";
    case "take_limit":
      return `Members take up to ${BASE.STORAGE.MEMBER_TAKE_PER_DAY} items a day`;
    case "not_officer_take":
      return "Only officers take more today";
  }
}

// ---------------------------------------------------------------- M-1, M-2 seats and recruits

export type SeatKind = "main" | "recruit";

/**
 * M-1/M-2: where a joining player sits — a free main seat (BASE.SEATS), else a recruit seat
 * (BASE.RECRUIT_SLOTS) when they are below BASE.RECRUIT_BELOW_LEVEL; null = the guild is full for them.
 */
export function seatFor(i: { main: number; recruits: number; level: number }): SeatKind | null {
  if (i.main < BASE.SEATS) return "main";
  if (i.level < BASE.RECRUIT_BELOW_LEVEL && i.recruits < BASE.RECRUIT_SLOTS) return "recruit";
  return null;
}

/** M-2: when a recruit's term ends (BASE.RECRUIT_TERM_DAYS without a main seat). */
export function recruitTermEndsAt(recruitSince: number): number {
  return recruitSince + BASE.RECRUIT_TERM_DAYS * DAY;
}

/** "Recruit · 12 days left" / "Recruit · last day". */
export function recruitLabel(recruitSince: number, now: number): string {
  const days = Math.ceil((recruitTermEndsAt(recruitSince) - now) / DAY);
  return days > 1 ? `Recruit · ${days} days left` : "Recruit · last day";
}

// ---------------------------------------------------------------- M-4…M-6 delays, M-7 tag holds

/** M-5: a member with ≥ BASE.BIG_KICK_SHARE of the guild's season points (the leader kicks them, 24 h late). */
export function bigKick(memberPoints: number, guildPoints: number): boolean {
  return guildPoints > 0 && nonNeg(memberPoints) / guildPoints >= BASE.BIG_KICK_SHARE;
}

export type PendingKind = "kick" | "transfer" | "disband";

/**
 * How long a guild action waits for an officer's veto (0 = runs at once): a big kick 24 h (M-5); after
 * the roster lock a top-10 guild's kick and leader transfer 24 h (BASE.TOP10_ACTION_DELAY_MS); a disband
 * of a guild with season points 72 h (M-6).
 */
export function pendingDelayMs(i: { kind: PendingKind; bigKick?: boolean; top10Locked?: boolean; seasonPoints?: boolean }): number {
  switch (i.kind) {
    case "kick":
      return Math.max(i.bigKick ? BASE.BIG_KICK_DELAY_MS : 0, i.top10Locked ? BASE.TOP10_ACTION_DELAY_MS : 0);
    case "transfer":
      return i.top10Locked ? BASE.TOP10_ACTION_DELAY_MS : 0;
    case "disband":
      return Math.max(i.seasonPoints ? BASE.DISBAND_DELAY_MS : 0, i.top10Locked ? BASE.TOP10_ACTION_DELAY_MS : 0);
  }
}

/** A pending action as the guild tab lists it: "Kick of Rook pending — any officer can cancel". */
export function pendingActionLabel(kind: PendingKind, nickname: string): string {
  switch (kind) {
    case "kick":
      return `Kick of ${nickname} pending — any officer can cancel`;
    case "transfer":
      return `Leadership to ${nickname} pending — any officer can cancel`;
    case "disband":
      return "Disband pending — any officer can cancel";
  }
}

/** Big kick confirmation (M-5): "Rook holds 2% or more of the season points: the kick runs in 24 h. Any officer can cancel." */
export function bigKickLabel(nickname: string): string {
  return `${nickname} holds ${Math.round(BASE.BIG_KICK_SHARE * 100)}% or more of the season points: the kick runs in ${BASE.BIG_KICK_DELAY_MS / HOUR} h. Any officer can cancel.`;
}

/** Top-10 delay note (after T−21): "Top-10 guild after the roster lock: this runs in 24 h. Any officer can cancel." */
export function top10DelayLabel(): string {
  return `Top-${SEASON_RULES.TOP_PLACES} guild after the roster lock: this runs in ${BASE.TOP10_ACTION_DELAY_MS / HOUR} h. Any officer can cancel.`;
}

/** M-7: a guild with season points keeps its tag until Final + BASE.TAG_HOLD_AFTER_FINAL_DAYS (Final = T + FINAL_DAYS). */
export function seasonTagHoldUntil(seasonEndsAt: number): number {
  return seasonEndsAt + (SEASON_RULES.FINAL_DAYS + BASE.TAG_HOLD_AFTER_FINAL_DAYS) * DAY;
}

// ---------------------------------------------------------------- §5.5 tenure

/**
 * Tenure in guild g over [from, to] (§5.5): the sum of its membership spans — a kick and a return do
 * not reset it. Overlapping spans (a merged account) count once.
 */
export function tenureMs(spans: readonly MembershipSpan[], guildId: string, from: number, to: number): number {
  const parts = spans
    .filter((s) => s.guildId === guildId)
    .map((s) => [Math.max(from, s.joinedAt), Math.min(to, s.endedAt ?? to)] as const)
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of parts) {
    const start = Math.max(a, end);
    if (b > start) total += b - start;
    end = Math.max(end, b);
  }
  return total;
}

// ---------------------------------------------------------------- guild texts with a rule number (guild-panel.tsx)

/** Create box: the order holds the name and tag while the SPOILS intent lives (SHOP_GUARD.INTENT.TTL_MS). */
export function createHoldLabel(): string {
  return `The name and tag are held for you for ${SHOP_GUARD.INTENT.TTL_MS / MIN} minutes while you pay.`;
}

/** Leave button hint (GUILD.LEAVE_COOLDOWN_MS): "You can join another guild 12 hours after leaving". */
export function leaveCooldownLabel(): string {
  return `You can join another guild ${GUILD.LEAVE_COOLDOWN_MS / HOUR} hours after leaving`;
}

/** Invite box hint (GUILD.INVITE_TTL_MS): "invites last 24 h". */
export function inviteTtlLabel(): string {
  return `invites last ${GUILD.INVITE_TTL_MS / HOUR} h`;
}

/**
 * Disband hint (GUILD.TAG_HOLD_MS, M-7; B-6 — the storage goes back to its depositors, web lib/guild/disband.ts):
 * "Everyone leaves; the storage goes back to whoever put each item in; the tag is held for 7 days; the founding price
 * is not refunded".
 */
export function disbandNoteLabel(): string {
  return `Everyone leaves; the storage goes back to whoever put each item in; the tag is held for ${GUILD.TAG_HOLD_MS / DAY} days; the founding price is not refunded`;
}

/** M-7 note next to it: "A guild with season points keeps its tag until 90 days after the season is final". */
export function seasonTagHoldLabel(): string {
  return `A guild with season points keeps its tag until ${BASE.TAG_HOLD_AFTER_FINAL_DAYS} days after the season is final`;
}

/**
 * M-6 for the last member out (GS §5.4): leaving would disband the guild, so a guild with season points
 * keeps the disband rules — "You are the last member of a guild with season points: disband it instead
 * (it runs in 72 h)." and, once disbanding is locked, "You are the last member. Disband is locked until
 * the season is final."
 */
export function lastMemberLabel(locked: boolean): string {
  return locked
    ? `You are the last member. ${BASE.DISBAND_LOCKED_LABEL}`
    : `You are the last member of a guild with season points: disband it instead (it runs in ${BASE.DISBAND_DELAY_MS / HOUR} h).`;
}

/** Members line of the guild tab with the recruit seats: "Members 18/20 · Recruits 2/4". */
export function seatsLabel(main: number, recruits: number): string {
  return `Members ${fmtThousands(main)}/${BASE.SEATS} · Recruits ${fmtThousands(recruits)}/${BASE.RECRUIT_SLOTS}`;
}

/** The public guild page when only recruit seats are left (M-2): "Main seats are full: raiders below level 10 join as recruits." */
export function recruitSeatsOpenLabel(): string {
  return `Main seats are full: raiders below level ${BASE.RECRUIT_BELOW_LEVEL} join as recruits.`;
}

/** Officer cap of the base level (BaseLevel.officers): "Officers 3/4". */
export function officersLabel(officers: number, level: number): string {
  return `Officers ${fmtThousands(officers)}/${fmtThousands(baseLevel(level).officers)}`;
}

// ---------------------------------------------------------------- B-7 cosmetic slots and the workshop

/** A cosmetic slot of the guild (GS §4.6, B-7): one design worn in each slot its base level opened. */
export type GuildSlot = keyof typeof BASE.SLOT_UNLOCK;

/** The slots in level order. */
export function guildSlots(): GuildSlot[] {
  return (Object.keys(BASE.SLOT_UNLOCK) as GuildSlot[]).sort((a, b) => slotLevel(a) - slotLevel(b));
}

export function isGuildSlot(v: unknown): v is GuildSlot {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(BASE.SLOT_UNLOCK, v);
}

/** The base level that opens `slot` (the first level whose unlocks name it). */
export function slotLevel(slot: GuildSlot): number {
  return BASE.LEVELS.find((l) => l.unlocks.includes(BASE.SLOT_UNLOCK[slot]))?.level ?? BASE.MAX_LEVEL;
}

/** The slot is open at base level `level` (levels never fall, so an open slot stays open). */
export function slotOpen(slot: GuildSlot, level: number): boolean {
  return baseLevel(level).level >= slotLevel(slot);
}

/** "Opens at Lv 4 · Depot". */
export function slotOpensLabel(slot: GuildSlot): string {
  return `Opens at ${baseLevelLabel(slotLevel(slot))}`;
}

/** The workshop tier open at `level`: 0 (none), 1 (Workshop I) or 2 (Workshop II). */
export function workshopTier(level: number): 0 | 1 | 2 {
  const open = openUnlocks(level);
  return open.includes(BASE.WORKSHOP.UNLOCK[1]) ? 2 : open.includes(BASE.WORKSHOP.UNLOCK[0]) ? 1 : 0;
}

/** The base level of a workshop tier. */
export function workshopLevel(tier: 1 | 2): number {
  return BASE.LEVELS.find((l) => l.unlocks.includes(BASE.WORKSHOP.UNLOCK[tier - 1]!))?.level ?? BASE.MAX_LEVEL;
}

/** BP a print of a `tier` skin takes from the base store (× base_cost_scale, rounded up). */
export function printBp(tier: 1 | 2, scale: number = BASE.COST_SCALE_DEFAULT): number {
  return Math.ceil(BASE.WORKSHOP.PRINT_BP[tier - 1]! * costScale(scale));
}

export type PrintDeny = "workshop" | "fee" | "owned" | "bp" | "oil_reserve";

/**
 * The BP of the base store a print spends (GS §4.6): the fullest resources first, oil last and never below
 * `keepOilBp` (a week of rations, as an upgrade, B-3). Pure; "bp" when the store is short, "oil_reserve" when
 * only the oil reserve would cover it.
 */
export function printPlan(i: { store: BaseStore; bp: number; keepOilBp: number }): { ok: true; spend: Partial<Record<ResourceKey, number>> } | { ok: false; code: "bp" | "oil_reserve" } {
  const bp = roundBp(nonNeg(i.bp));
  if (storeTotalBp(i.store) < bp) return { ok: false, code: "bp" };
  const free = (r: ResourceKey) => Math.max(0, have(i.store, r) - (r === "oil" ? nonNeg(i.keepOilBp) : 0));
  const order = [...RESOURCE_KEYS].sort((a, b) => Number(a === "oil") - Number(b === "oil") || free(b) - free(a));
  const spend: Partial<Record<ResourceKey, number>> = {};
  let left = bp;
  for (const r of order) {
    const n = roundBp(Math.min(free(r), left));
    if (n <= 0) continue;
    spend[r] = n;
    left = roundBp(left - n);
  }
  return left > 0 ? { ok: false, code: "oil_reserve" } : { ok: true, spend };
}

/** "Workshop I" / "Workshop II", or where it opens: "Workshop opens at Lv 4 · Depot". */
export function workshopLabel(tier: 0 | 1 | 2): string {
  if (tier === 0) return `Workshop opens at ${baseLevelLabel(workshopLevel(1))}`;
  return BASE.UNLOCK_LABEL[BASE.WORKSHOP.UNLOCK[tier - 1]!] ?? "Workshop";
}

/** What a print takes: "250 BP from the base store + the print fee in SPOILS". */
export function printCostLabel(tier: 1 | 2, scale: number = BASE.COST_SCALE_DEFAULT): string {
  return `${fmtThousands(printBp(tier, scale))} BP from the base store + the print fee in SPOILS`;
}

/** Why a print of a `skinTier` skin is refused (PrintDeny), for the Base tab. */
export function printDenyLabel(code: PrintDeny, skinTier: 1 | 2 = 1): string {
  switch (code) {
    case "workshop":
      return `This skin needs ${workshopLabel(skinTier)} (${baseLevelLabel(workshopLevel(skinTier))})`;
    case "fee":
      return "The print fee is not set yet";
    case "owned":
      return "They already have this skin";
    case "bp":
      return "Not enough BP in the base store";
    case "oil_reserve":
      return `Keep ${BASE.UPGRADE_KEEP_OIL_DAYS} days of ration oil — donate more first`;
  }
}
