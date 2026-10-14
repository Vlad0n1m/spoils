/**
 * Loot v2: the room's one tradable budget (docs/HEX_WORLD.md §10.5–§10.8, §10.16; HEX_WORLD_PLAN WP-3).
 * On the Steppe one shard-cycle is one budget room of STEPPE_BUDGET (stake against STAKE.FULL[TIER]);
 * the hex tiles (WP-7) pass their tile's BUDGET parameters. Every tradable unique the game creates —
 * budget mints in containers and on carriers, airdrop uniques, locked-room stashes, the event boss's
 * bag — is paid from this budget; Worn field finds are outside it and always bound. Nothing comes
 * from a pool, nothing is released by the web.
 *
 *   B = min(CAP, max(0, min(BASE, q − 1)) + Σ PER_ARRIVAL · s_i · taper_i) · mint_mult   (budgetSlots)
 *
 * - Credited arrival: a session alive on the map BUDGET.CREDIT_AFTER_MS after its admission, once per
 *   user per room; s = stake share of the smaller of the two readings (admission and credit). q counts
 *   the credits with s ≥ STAKE.TRADABLE_MIN. The taper is BUDGET.TAPER at the credit's time.
 * - Reserves first: the living event boss's bag, then every announced airdrop (in landing order) reserve
 *   their price as the budget grows (planDrop rolls the drop's uniques at its announcement); a locked
 *   room's stash takes what is free at its first open (HW §10.17). Too dear → the rarity steps down
 *   (fitSlots); not one slot → a Worn weapon (field find) instead.
 * - Placement takes only what is free after the reserves, from credits older than PLACE_AFTER_MS,
 *   into untouched containers (never behind a still-locked gate) / carriers by TARGET_WEIGHT
 *   (pool-place.ts), ≥ PLACE_CLEAR_PX from living humans, retrying every RETRY_MS. Type, rarity,
 *   durability from mintRng(lootSeed, n). A container mint left unopened for REPLACE_AFTER_MS moves
 *   to a new target by the same rule (no human within PLACE_CLEAR_PX of either container).
 * - Legendary only with the room's legendary token from raids/open, at most LEGENDARY_PER_T4_ROOM.
 * - HARD_CAP_PER_ROOM budget mints at most (mint_overflow logged once, then nothing more).
 * - mintClass is fixed at the first human pick-up (onPick): "tradable" when the picker's stake share
 *   here is ≥ STAKE.TRADABLE_MIN, else "worn". Field finds are "worn" from the start. The class rides
 *   in PlayerExitReport.finds; the web binds "worn" and everything past DAILY_TRADABLE_SOFT_CAP.
 * Slots not placed before the wipe are never created. The account goes to the web in
 * MatchEndReport.mint (nightly mint_conservation).
 */

import {
  BUDGET,
  CONTAINER_STATE,
  CR_FLOW,
  LOOT_SOURCES,
  STAKE,
  armorMaxPoints,
  armorPoints,
  budgetSlots,
  fitSlots,
  itemDef,
  mintClassFor,
  mintRng,
  mintTableTier,
  mulberry32,
  rollAirdropUniques,
  rollBossBag,
  rollFieldFinds,
  rollMint,
  rollStashUniques,
  rvCents,
  slotPrice,
  stakeShare,
  type BossKind,
  type BudgetParams,
  type ExitFind,
  type ItemLike,
  type LockedRoom,
  type LootUnique,
  type MintClass,
  type MintSummary,
  type Rarity,
  type Rng,
  type TileTier,
} from "@extract/shared";
import { makeItem } from "./items.js";
import type { Match } from "./match.js";
import { hash32, mintCandidates, pickTarget, placeInto, placeRng, type MintTarget } from "./pool-place.js";
import { stakeCentsOfRuntime } from "./stake.js";
import type { PlayerRuntime } from "./types.js";

/** The find record of a created unique (ledger origin "mint" or "field"). */
export interface MintInfo {
  src: "mint" | "field";
  /** The room's tier (found_tier; the Steppe: STEPPE_BUDGET.TIER). */
  tier: number;
  /** Budget slots charged (0 for a field find). */
  slots: number;
  /** Placed by the budget into a container or onto a carrier (not a reserve). */
  placed: boolean;
  /** Fixed at the first human pick-up; field finds are "worn" from the start. */
  cls?: MintClass;
  by?: string;
  entry?: string;
  atMs?: number;
}

/** An independent stream per label of this room (the loot seed is secret: never in BattleState). */
function rngFor(seed: number, label: string): Rng {
  return mulberry32((seed ^ hash32(label)) >>> 0);
}

interface Arrival {
  rt: PlayerRuntime;
  at: number;
  stake0: number;
  done: boolean;
}

interface Credit {
  stakeCents: number;
  atMs: number;
  placeAt: number;
}

/** A budget mint waiting in an untouched container (re-placement, BUDGET.REPLACE_AFTER_MS). */
interface Placed {
  idx: number;
  since: number;
  moves: number;
}

/** An announced airdrop's uniques and the slots they hold back (HW §10.5 "запланированный аирдроп"). */
interface DropReserve {
  landAt: number;
  items: LootUnique[];
  price: number;
  reserved: number;
}

interface BossBag {
  kind: BossKind;
  items: LootUnique[];
  price: number;
  reserved: number;
}

export class MintSystem {
  readonly info = new Map<string, MintInfo>();
  readonly credits: Credit[] = [];
  /** The regulator's multiplier for this room's tier (raids/open). */
  mintMult = 1;
  /** raids/open: this room may mint one legendary. */
  legendaryToken: string | null = null;
  /** Slots charged (budget mints and the reserves that turned into items). */
  spent = 0;
  /** Budget mints created (placed ones and reserves that became items; ≤ BUDGET.HARD_CAP_PER_ROOM). */
  minted = 0;
  legendary = 0;
  overflow = false;
  /** Junk CR of the T1/T2 bonus rolls this cycle (CR_FLOW.JUNK_BONUS_CR). */
  bonusCr = 0;
  private readonly arrivals: Arrival[] = [];
  private readonly creditedUsers = new Set<string>();
  private n = 0;
  private nextTryAt = 0;
  private bag: BossBag | null = null;
  private bagDone = false;
  /** Announced airdrops not landed yet, by drop number. */
  private readonly drops = new Map<number, DropReserve>();
  /** Container mints not opened yet, by uid. */
  private readonly waiting = new Map<string, Placed>();
  /** Re-placements done (tests, logs). */
  moved = 0;

  constructor(
    private readonly m: Match,
    readonly enabled: boolean,
    readonly params: BudgetParams,
  ) {}

  /** raids/open answered: the regulator's mint_mult and the legendary token (null = none). */
  configure(o: { mintMult?: number; legendaryToken?: string | null }): void {
    if (typeof o.mintMult === "number" && Number.isFinite(o.mintMult) && o.mintMult >= 0) this.mintMult = o.mintMult;
    if (o.legendaryToken !== undefined) this.legendaryToken = o.legendaryToken || null;
  }

  private get tier(): TileTier {
    return this.params.tier;
  }

  /** Map clock of the wipe (world rooms), for the taper. */
  private wipeAt(): number | undefined {
    return this.m.world?.durationMs;
  }

  /** B in slots (fractional). */
  budget(): number {
    return budgetSlots(this.params, this.credits, this.mintMult, this.wipeAt());
  }

  /** Whole slots no item and no reserve holds yet. */
  free(): number {
    return Math.max(0, Math.floor(this.budget() + 1e-9) - this.spent - this.reserved());
  }

  /** Slots the reserves hold back now: the boss bag and the announced airdrops. */
  reserved(): number {
    let r = this.bag?.reserved ?? 0;
    for (const d of this.drops.values()) r += d.reserved;
    return r;
  }

  /** May the next legendary draw stay legendary? */
  legendaryAllowed(): boolean {
    return !!this.legendaryToken && this.legendary < BUDGET.LEGENDARY_PER_T4_ROOM;
  }

  // ---------------------------------------------------------------- arrivals and the stake

  /** addHuman: the session's stake at admission. */
  onArrival(rt: PlayerRuntime): void {
    if (!this.enabled || rt.isNpc) return;
    this.arrivals.push({ rt, at: this.m.clock, stake0: stakeCentsOfRuntime(this.m, rt), done: false });
  }

  /** s of `rt` here: the smaller of its admission stake and its stake now, over STAKE.FULL[tier]. */
  stakeShareOf(rt: PlayerRuntime): number {
    let stake = stakeCentsOfRuntime(this.m, rt);
    for (let i = this.arrivals.length - 1; i >= 0; i--) {
      const a = this.arrivals[i]!;
      if (a.rt === rt) {
        stake = Math.min(stake, a.stake0);
        break;
      }
    }
    return stakeShare(stake, this.tier);
  }

  // ---------------------------------------------------------------- per world tick

  /** Once a second from Match.worldTick: credits, the boss reserve, placement. */
  tick(): void {
    if (!this.enabled) return;
    const clock = this.m.clock;
    for (const a of this.arrivals) {
      if (a.done || clock - a.at < BUDGET.CREDIT_AFTER_MS) continue;
      a.done = true;
      const rt = a.rt;
      if (!rt.pub.alive || !rt.userId) continue;
      if (this.creditedUsers.has(rt.userId)) continue;
      this.creditedUsers.add(rt.userId);
      const stakeCents = Math.min(a.stake0, stakeCentsOfRuntime(this.m, rt));
      this.credits.push({ stakeCents, atMs: clock, placeAt: clock + BUDGET.PLACE_AFTER_MS });
    }
    this.reserveBag();
    this.reserveDrops();
    this.replace();
    this.place();
  }

  /**
   * Mints whose container nobody opened for REPLACE_AFTER_MS move to a new target by the placement
   * rule (unseen: a container shows its contents only when opened). A container with a living human
   * within PLACE_CLEAR_PX keeps its mint; no target → the mint stays and is tried again later.
   */
  private replace(): void {
    if (this.waiting.size === 0) return;
    const clock = this.m.clock;
    const clear2 = BUDGET.PLACE_CLEAR_PX * BUDGET.PLACE_CLEAR_PX;
    let humans: Array<{ x: number; y: number }> | null = null;
    let cands: MintTarget[] | null = null;
    for (const [uid, p] of this.waiting) {
      if (this.m.containers.stateOf(p.idx) !== CONTAINER_STATE.UNTOUCHED) {
        this.waiting.delete(uid);
        continue;
      }
      if (clock - p.since < BUDGET.REPLACE_AFTER_MS) continue;
      const spot = this.m.map.containers[p.idx]!;
      humans ??= this.m.allRuntimes().filter((rt) => !rt.isNpc && rt.pub.alive).map((rt) => rt.pub);
      if (humans.some((h) => (h.x - spot.x) ** 2 + (h.y - spot.y) ** 2 < clear2)) continue;
      p.since = clock;
      cands ??= mintCandidates(this.m, BUDGET.PLACE_CLEAR_PX).filter((c) => c.container >= 0);
      const t = pickTarget(cands.filter((c) => c.container !== p.idx), rngFor(this.m.lootSeed, `move:${uid}:${p.moves}`));
      if (!t) continue;
      const it = this.m.containers.withdrawMinted(p.idx, uid);
      if (!it) {
        this.waiting.delete(uid);
        continue;
      }
      this.m.containers.placeMinted(t.container, it);
      cands = cands.filter((c) => c.container !== t.container);
      p.idx = t.container;
      p.moves++;
      this.moved++;
    }
  }

  /** The living event boss's bag reserves its price first (HW §10.5 "сначала резервы"). */
  private reserveBag(): void {
    const boss = this.m.eventBoss();
    if (!boss?.pub.alive || this.bagDone) {
      if (this.bag) this.bag.reserved = 0;
      return;
    }
    const kind = this.m.npcs.info(boss)?.kind;
    if (!kind) return;
    if (!this.bag) {
      if (this.budget() < 1) return;
      const items = rollBossBag(rngFor(this.m.lootSeed, `bag:${kind}`), kind, this.legendaryAllowed());
      this.bag = { kind, items, price: items.reduce((s, u) => s + slotPrice(rvCents(u.def, u.rarity), this.tier), 0), reserved: 0 };
    }
    const room = Math.max(0, Math.floor(this.budget() + 1e-9) - this.spent);
    this.bag.reserved = Math.min(this.bag.price, room);
  }

  /** Announced airdrops reserve what the bag left, the earliest landing first. */
  private reserveDrops(): void {
    if (this.drops.size === 0) return;
    let room = Math.max(0, Math.floor(this.budget() + 1e-9) - this.spent - (this.bag?.reserved ?? 0));
    for (const d of [...this.drops.values()].sort((a, b) => a.landAt - b.landAt)) {
      d.reserved = Math.min(d.price, room);
      room -= d.reserved;
    }
  }

  /**
   * world-events announceDrop: drop `n` lands at `landAt`; its uniques (LOOT_SOURCES.AIRDROPS of the room's
   * tier) are rolled now from the room's own stream and reserve their price from here on.
   */
  planDrop(n: number, landAt: number): void {
    if (!this.enabled || this.drops.has(n)) return;
    const items = rollAirdropUniques(rngFor(this.m.lootSeed, `drop:${n}`), this.tier, this.legendaryAllowed());
    const price = items.reduce((s, u) => s + slotPrice(rvCents(u.def, u.rarity), this.tier), 0);
    this.drops.set(n, { landAt, items, price, reserved: 0 });
    this.reserveDrops();
  }

  /** Placement of what is free after the reserves, from credits past PLACE_AFTER_MS. */
  private place(): void {
    const clock = this.m.clock;
    if (this.overflow || clock < this.nextTryAt || this.credits.length === 0) return;
    const ready = this.credits.filter((c) => c.placeAt <= clock);
    if (ready.length === 0) return;
    const placeable = Math.min(this.budget(), budgetSlots(this.params, ready, this.mintMult, this.wipeAt()));
    let free = Math.floor(placeable + 1e-9) - this.spent - this.reserved();
    while (free >= 1) {
      if (this.capped()) return;
      const t = pickTarget(mintCandidates(this.m, BUDGET.PLACE_CLEAR_PX), placeRng(this.m, this.n));
      if (!t) {
        this.nextTryAt = clock + BUDGET.RETRY_MS;
        return;
      }
      const roll = rollMint(mintRng(this.m.lootSeed, this.n), mintTableTier(t.tier), this.legendaryAllowed());
      const u = fitSlots(roll, free, this.tier);
      if (!u) return;
      const price = slotPrice(rvCents(u.def, u.rarity), this.tier);
      const it = this.item(u);
      if (!placeInto(this.m, t, it)) {
        this.nextTryAt = clock + BUDGET.RETRY_MS;
        return;
      }
      this.n++;
      this.register(it, u, { src: "mint", tier: this.tier, slots: price, placed: true });
      if (t.container >= 0) this.waiting.set(it.uid, { idx: t.container, since: clock, moves: 0 });
      free -= price;
    }
  }

  // ---------------------------------------------------------------- creation

  /** HARD_CAP_PER_ROOM reached: log mint_overflow once; nothing more is minted this cycle. */
  private capped(): boolean {
    if (this.minted < BUDGET.HARD_CAP_PER_ROOM) return false;
    if (!this.overflow) console.warn(`[mint] ${this.m.state.matchId}: mint_overflow at ${this.minted} budget mints (BUDGET.HARD_CAP_PER_ROOM)`);
    this.overflow = true;
    return true;
  }

  /** A fresh item for `u` (armor durability as absorb points, everything else in %). */
  private item(u: LootUnique): ItemLike {
    const d = itemDef(u.def)!;
    const pct = u.dur ?? 100;
    const dur = d.cat === "armor" ? armorPoints(armorMaxPoints(d), pct) : pct;
    return makeItem(u.def, { uid: this.m.newUid(), rarity: u.rarity, dur });
  }

  /** Register a created unique in the ledger and the find book; counts budget mints and legendaries. */
  private register(it: ItemLike, u: LootUnique, info: MintInfo): ItemLike {
    this.m.ledger.register(it, info.src === "field" ? "field" : "mint");
    this.info.set(it.uid, info);
    if (info.src === "mint") {
      this.spent += info.slots;
      this.minted++;
      if (u.rarity >= 3 && itemDef(u.def)?.cat === "weapon") this.legendary++;
    }
    return it;
  }

  /** A Worn field find (outside the budget, always bound): `u` at its durability. */
  field(u: LootUnique): ItemLike {
    const it = this.item(u);
    return this.register(it, u, { src: "field", tier: this.tier, slots: 0, placed: false, cls: "worn" });
  }

  /**
   * Uniques bought from `free` slots in order: each stepped down to fit (fitSlots); a weapon that does
   * not fit even one slot becomes a Worn field find at the field durability, other gear is dropped.
   */
  private bundle(us: readonly LootUnique[], free: number, rng: Rng): ItemLike[] {
    const out: ItemLike[] = [];
    let left = free;
    for (const u0 of us) {
      const u = this.capped() ? null : fitSlots(u0, left, this.tier);
      if (u) {
        const price = slotPrice(rvCents(u.def, u.rarity), this.tier);
        out.push(this.register(this.item(u), u, { src: "mint", tier: this.tier, slots: price, placed: false }));
        left -= price;
      } else if (itemDef(u0.def)?.cat === "weapon") {
        const [lo, hi] = LOOT_SOURCES.FIELD_FINDS.DUR;
        const dur = lo + Math.floor(rng() * (hi - lo + 1));
        out.push(this.field({ def: u0.def, rarity: Math.min(u0.rarity, 2) as Rarity, dur }));
      }
    }
    return out;
  }

  /** Field finds of static container `idx` (on first open; outside the budget). */
  fieldFinds(idx: number, tier: number): ItemLike[] {
    if (!this.enabled) return [];
    return rollFieldFinds(this.m.lootSeed, idx, tier).map((u) => this.field(u));
  }

  /**
   * The airdrop uniques of landing crate `n`: the ones planDrop rolled at its announcement, from its
   * reserve and what else is free (a drop never announced rolls now from `rng`, from the free budget).
   */
  airdrop(n: number, rng: Rng): ItemLike[] {
    if (!this.enabled) return [];
    const d = this.drops.get(n);
    const items = d?.items ?? rollAirdropUniques(rng, this.tier, this.legendaryAllowed());
    const avail = (d?.reserved ?? 0) + this.free();
    this.drops.delete(n);
    return this.bundle(items, avail, d ? rngFor(this.m.lootSeed, `dropworn:${n}`) : rng);
  }

  /** The stash of locked room `lock` (on the first open of its first container), from the free budget. */
  stash(lock: LockedRoom): ItemLike[] {
    if (!this.enabled) return [];
    const rng = rngFor(this.m.lootSeed, `stash:${lock.id}`);
    return this.bundle(rollStashUniques(rng, lock.tier, this.legendaryAllowed() && lock.tier >= 4), this.free(), rng);
  }

  /** The event boss died: its bag, from the reserve (and what else is free), into the corpse. */
  onBossDeath(rt: PlayerRuntime): ItemLike[] {
    if (!this.enabled || this.bagDone || rt !== this.m.eventBoss()) return [];
    this.bagDone = true;
    const kind = this.m.npcs.info(rt)?.kind;
    if (!kind) return [];
    const rng = rngFor(this.m.lootSeed, `bag:${kind}`);
    const items = this.bag?.items ?? rollBossBag(rng, kind, this.legendaryAllowed());
    const avail = (this.bag?.reserved ?? 0) + this.free();
    if (this.bag) this.bag.reserved = 0;
    this.bag = null;
    return this.bundle(items, avail, rngFor(this.m.lootSeed, `bagworn:${kind}`));
  }

  // ---------------------------------------------------------------- the find book

  /** Was `uid` placed by this room's budget (a container or a carrier)? */
  placedOn(uid: string): boolean {
    return this.info.get(uid)?.placed === true;
  }

  /** A human took `it` (container, corpse, crate, ground): the first one fixes its class and find record. */
  onPick(rt: PlayerRuntime, it: ItemLike): void {
    if (rt.isNpc || !it.uid) return;
    const info = this.info.get(it.uid);
    if (!info || info.by !== undefined) return;
    info.cls ??= mintClassFor(this.stakeShareOf(rt));
    info.by = rt.userId ?? "";
    info.entry = rt.entryId || undefined;
    info.atMs = this.m.clock;
  }

  /** PlayerExitReport.finds of the uniques `rt` extracts. */
  finds(rt: PlayerRuntime, extracted: readonly ItemLike[]): ExitFind[] {
    const out: ExitFind[] = [];
    for (const it of extracted) {
      const info = it.uid ? this.info.get(it.uid) : undefined;
      if (!info) continue;
      // Extracted without a recorded pick-up cannot happen (an extract carries only what a human
      // holds); were it to, the extractor is the finder, at the class of its own stake.
      if (info.by === undefined) this.onPick(rt, it);
      const f: ExitFind = { uid: it.uid, src: info.src, cls: info.cls ?? "worn", tier: info.tier, by: info.by ?? rt.userId ?? "", atMs: info.atMs ?? this.m.clock };
      if (info.entry) f.entry = info.entry;
      out.push(f);
    }
    return out;
  }

  // ---------------------------------------------------------------- junk bonus (CR_FLOW.JUNK_BONUS_CR)

  /** Does a T1/T2 container still get its bonus roll? Off-budget rooms (legacy, tests): always. */
  bonusLeft(): boolean {
    if (!this.enabled) return true;
    const cap = (CR_FLOW.JUNK_BONUS_CR as Readonly<Record<number, number>>)[this.tier] ?? 0;
    return this.bonusCr < cap;
  }

  addBonus(cr: number): void {
    if (cr > 0) this.bonusCr += cr;
  }

  // ---------------------------------------------------------------- report

  /** MatchEndReport.mint. */
  summary(): MintSummary {
    const s: MintSummary = { budget: Math.round(this.budget() * 1000) / 1000, spent: this.spent, minted: this.minted, legendary: this.legendary };
    if (this.overflow) s.overflow = true;
    return s;
  }

  /** Arrivals credited so far (tests, logs). */
  creditedCount(): number {
    return this.credits.length;
  }

  /** s at or above STAKE.TRADABLE_MIN (tests). */
  static tradable(s: number): boolean {
    return s >= STAKE.TRADABLE_MIN;
  }
}
