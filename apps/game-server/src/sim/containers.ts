/**
 * Search targets (critique "How containers are modelled", inventory memo §2): static containers
 * (MapData.containers by index, never schema entities; state carries only containerState[i]) and
 * corpses (state.corpses, AOI-filtered). Both are take-only and searched Tarkov-style:
 *
 *   F → session { key, readyAt = clock + open delay } → once ready the searcher's StateView gets
 *   the `loot` entry (c<idx> / k<corpseId>) → items reveal one by one (revealMs each) into
 *   ContainerLoot.slots["<index>"], shared by every ready searcher and only ever increasing.
 *
 * Unrevealed items never leave the server (cheat-proof: nothing to read from client memory), and a
 * loot entry is only ever in the views of its current ready searchers. Two looters cooperate or
 * race: every op runs inside the room's single-threaded message loop, so the first take wins and
 * the loser gets INV_ERR "gone"; both UIs update from the next patch (no extra messages).
 *
 * Contents of static containers roll lazily on first open and are deterministic in
 * (matchSeed, idx) and the room's junk-bonus state, so an audit can re-roll:
 * - fungibles (junk / ammo / meds) from the shared CONTAINER_LOOT tables (rollContainerFungibles;
 *   a T1/T2 container's second roll is the junk bonus while the room has it, sim/mint.ts);
 * - uniques, loot v2 (world rooms, Match.mint): budget mints placed by sim/mint.ts (pool-place.ts),
 *   Worn field finds (rollFieldFinds) and a locked room's stash (its first container), all rolled in on
 *   first open; demo mode also mints from CHEST_TABLES (registered as "minted" when rolled), only in
 *   containers of tier >= CONTAINER.DEMO_UNIQUE_MIN_TIER; legacy roster mode (tests, harness): the
 *   containerLoot allocation, registered in the ledger at match start.
 * Legacy boss items (containerLoot "boss:<kind>") and marauder carrier items ("npc:<post>.<member>") are held
 * here until npc.ts hands them to the NPC.
 *
 * A session closes on SEARCH_CLOSE, distance > SEARCH.CANCEL_RANGE (checked every tick; 128 vs the
 * 96 px open range is the hysteresis), firing (combat.ts), roll start, death, extract, disconnect
 * and match end. Movement and damage do not close it (prediction stays untouched).
 */

import { onFungibleTaken } from "./found.js";
import {
  BACKPACK_SLOTS,
  CACHE,
  CHEST_TABLES,
  CONTAINER,
  CONTAINER_STATE,
  CR_FLOW,
  ContainerLoot,
  DROP,
  EVAC_FLARE_DEF,
  FIRST_RAID,
  XP,
  Corpse,
  ITEM_FLAG,
  PLAYER,
  SEARCH,
  SOLID,
  SOUND,
  SoundKind,
  WORLD,
  accepts,
  bossKindOfLootKey,
  containerLootKey,
  containerOpenMs,
  corpseLootKey,
  hasLineOfSight,
  isSlotKey,
  itemDef,
  leaveVault,
  lootRollToItem,
  mulberry32,
  parseNpcCarrierKey,
  pickWeighted,
  planPlace,
  revealMs,
  rollContainerFungibles,
  type BossKind,
  type ContainerSpot,
  type InvErrCode,
  type InvItem,
  type InvMoveMsg,
  type ItemLike,
  type Rarity,
  type SettledItem,
  type SlotKey,
} from "@extract/shared";
import { cancelReload } from "./actions.js";
import { applyPlan, fixActive, placeItem, syncPublic, takeOpToken } from "./bag.js";
import { dropSpot, spawnGroundItem } from "./inventory.js";
import { isTrackedUnique, makeItem, toInv, toPlain } from "./items.js";
import type { Match } from "./match.js";
import { emitSound } from "./sound.js";
import type { PlayerRuntime } from "./types.js";
import { corpseIdOf } from "./runtime-ids.js";
import { hash32 } from "./pool-place.js";
import { creditRaidXp } from "./xp.js";
import { fcOnSearched } from "./first-crossing.js";

/**
 * HW §10.11: a container of a T3/T4 tile (CR_FLOW.FLARE.FIND_TIERS) holds an evac flare with
 * CR_FLOW.FLARE.FIND_CHANCE — its own stream of the room's loot seed per container, so the roll does not
 * move any other draw. The flare is a stack (never tradable: it binds to whoever carries it out), outside the
 * tradable budget; a crash reopen rolls nothing (its containers are empty).
 */
export function rollsFlare(lootSeed: number, idx: number, tileTier: number): boolean {
  const F = CR_FLOW.FLARE;
  if (!(F.FIND_TIERS as readonly number[]).includes(tileTier)) return false;
  return mulberry32((lootSeed ^ hash32(`flare:${idx}`)) >>> 0)() < F.FIND_CHANCE;
}

/** Seed of the demo unique rolls of one container (independent of the fungible stream). */
function uniqueSeed(matchSeed: number, idx: number): number {
  return (Math.imul((matchSeed ^ 0x2545f491) >>> 0, 0x9e3779b1) ^ Math.imul(idx + 7, 0xc2b2ae35)) >>> 0;
}

/** Demo chest rarity of a container tier (legacy map: tier = v1 chest rarity + 1). */
export function demoChestRarity(spot: ContainerSpot): Rarity {
  return Math.max(0, Math.min(3, spot.tier - 1)) as Rarity;
}

/** One searchable thing (a static container once opened, or a corpse). Server-only. */
export interface SearchTarget {
  /** Loot map key: c<idx> / k<corpseId>. */
  key: string;
  /**
   * "drop" = a WORLD v6 supply crate (world-events.ts): a corpse-like target (Corpse "sd<n>").
   * "cache" = a hidden cache (objectives.ts, Corpse "hc<n>"): only its finders see / open it.
   * "personal" = a first-raid crate (first-raid.ts, Corpse "fr<rosterIndex>.<k>"): only its owner
   * (personalTo) sees / opens it.
   */
  kind: "container" | "corpse" | "drop" | "cache" | "personal";
  /** MapData.containers index; -1 for corpses. */
  idx: number;
  corpse: Corpse | null;
  /** Roster index of the dead player (corpses), -1 otherwise. */
  owner: number;
  /** Corpses: the dead human's userId (own-corpse lock, D11); null for NPCs and containers. */
  ownerUser: string | null;
  /** Corpses: the dead runtime was an NPC. */
  npcCorpse: boolean;
  /** Personal crates: roster index of the only human who sees / opens it; -1 for everything else. */
  personalTo: number;
  x: number;
  y: number;
  openMs: number;
  /**
   * Every item in slot order (index = loot slot key). Items at index >= loot.revealed are still
   * hidden and live only here; revealed ones live in loot.slots (the truth from then on).
   */
  items: ItemLike[];
  /** Plain copy of the contents at creation (ledger / conservation audits). */
  initial: ItemLike[];
  loot: ContainerLoot;
  /** Players with an open session on this target. */
  searchers: Set<PlayerRuntime>;
  /** Searchers whose open delay has passed (their view holds the loot entry). */
  ready: Set<PlayerRuntime>;
  /**
   * Searchers counted in RaidStats (searcherKey: the userId, so a re-entry of the same user does not
   * count the same target again). A search counts once its open delay has passed, not on the F press.
   */
  searchedBy: Set<string>;
  /** Truth of "fully revealed and nothing left" (the public flag waits for disclosure.ts). */
  emptied: boolean;
}

/** Body orientation of roster index i: a fixed golden-angle spread in [-π, π), never the death aim. */
export function corpseRot(i: number): number {
  const a = (i * 2.399963 + 0.7) % (2 * Math.PI);
  return Math.round((a - Math.PI) * 1000) / 1000;
}

export class ContainerSystem {
  /** Uniques waiting inside a container, by index: legacy roster allocations (match start) and budget mints (loot v2). */
  private readonly pool = new Map<number, ItemLike[]>();
  /** Loot v2: containers that got a budget mint this cycle (one per container per cycle). */
  readonly mintPlaced = new Set<number>();
  /** WORLD v6 (A6): corpses in death order = expiry order (constant CORPSE_EXPIRE_MS), consumed from `expHead`. */
  private readonly expQueue: SearchTarget[] = [];
  private expHead = 0;
  /** WORLD v6 hot zones: refilled containers (never mint targets again) and their pending contents. */
  readonly refilled = new Set<number>();
  private readonly refillItems = new Map<number, ItemLike[]>();
  /** Live-mode pool uniques allocated to a boss that has not taken them (yet / did not spawn). */
  private readonly bossPool = new Map<BossKind, ItemLike[]>();
  private readonly legacyBossPool: ItemLike[] = [];
  /** NPC MODEL v5: pool uniques allocated to a marauder carrier key "npc:<post>.<member>" not taken (yet / did not spawn). */
  private readonly carrierPool = new Map<string, ItemLike[]>();
  /** Opened containers and every corpse, by loot key. */
  readonly targets = new Map<string, SearchTarget>();
  /** Corpses in creation order (nearestOpenable's index space after the static containers). */
  private readonly corpseList: SearchTarget[] = [];
  /** Targets with at least one searcher (stepSearches iterates only these). */
  private readonly active = new Set<SearchTarget>();
  /**
   * The truth of every container's state. state.containerState is its public copy, updated only
   * once the players who changed it have left (disclosure.ts): a flip seen far away must not mark
   * a hidden player's live position.
   */
  private readonly truth: Uint8Array;
  /** Match clock when the truth of each container last turned EMPTIED (-1 = not emptied; late refill cooldown). */
  private readonly emptiedClock: Float64Array;

  constructor(private readonly m: Match) {
    const n = m.map.containers.length;
    this.truth = new Uint8Array(n).fill(CONTAINER_STATE.UNTOUCHED);
    this.emptiedClock = new Float64Array(n).fill(-1);
    for (let i = 0; i < n; i++) m.state.containerState.push(CONTAINER_STATE.UNTOUCHED);
  }

  /**
   * Hex world (HW §5.5): a crash reopen has every container open and empty from the start (public at
   * once: nobody's position is behind it).
   */
  emptyAll(): void {
    for (let i = 0; i < this.truth.length; i++) {
      this.truth[i] = CONTAINER_STATE.EMPTIED;
      this.emptiedClock[i] = 0;
      this.m.state.containerState[i] = CONTAINER_STATE.EMPTIED;
    }
  }

  /** HW §7.8: runtime index `i` goes to another runtime — the old bodies of it keep their loot but no longer belong to the index. */
  detachOwner(i: number): void {
    for (const t of this.corpseList) if (t.owner === i) t.owner = -1;
  }

  /** Real state of container `idx` (rules and scripted humans; clients see the deferred public copy). */
  stateOf(idx: number): number {
    return this.truth[idx] ?? CONTAINER_STATE.UNTOUCHED;
  }

  /** Match clock when container `idx` was emptied (truth), or -1 while it is not EMPTIED. */
  emptiedAt(idx: number): number {
    return this.truth[idx] === CONTAINER_STATE.EMPTIED ? (this.emptiedClock[idx] ?? -1) : -1;
  }

  private setState(idx: number, st: number, actors: Iterable<PlayerRuntime>): void {
    if (this.truth[idx] === st) return;
    this.truth[idx] = st;
    if (st === CONTAINER_STATE.EMPTIED) this.emptiedClock[idx] = this.m.clock;
    const spot = this.m.map.containers[idx]!;
    this.m.disclosure.defer(`c${idx}`, spot.x, spot.y, actors, () => {
      const v = this.truth[idx]!;
      if (this.m.state.containerState[idx] !== v) this.m.state.containerState[idx] = v;
    });
  }

  /**
   * Items of a legacy roster match's allocation (MatchOptions.containerLoot, from a pre-v2 web; loot v2
   * webs send none), registered in the ledger as "pool":
   * - "<idx>": a static container (rolled into it on first open);
   * - bossLootKey(kind) = "boss:<kind>": that boss's bag (boss.ts takes them at spawn; a boss that
   *   did not spawn leaves them here → leftOnMap, no wear);
   * - legacy "boss" (pre-v4 web): given to the first boss that spawns, else leftOnMap;
   * - npcCarrierKey(post, member) = "npc:<post>.<member>" (v5): one stowed unique on that marauder
   *   (npc.ts takes it at spawn; a carrier that did not spawn leaves it here → leftOnMap, no wear).
   * Unknown keys / indexes are ignored (never registered: the web's end sweep destroys them).
   */
  allocatePool(containerLoot: Readonly<Record<string, SettledItem[]>>): void {
    const toItems = (items: readonly SettledItem[]): ItemLike[] => {
      const out: ItemLike[] = [];
      for (const s of items) {
        if (!itemDef(s.def)) continue;
        const it = makeItem(s.def, { uid: s.uid, qty: s.qty, rarity: s.rarity, dur: s.dur, label: s.label, lvl: s.lvl });
        this.m.ledger.register(it, "pool");
        out.push(it);
      }
      return out;
    };
    for (const [key, items] of Object.entries(containerLoot)) {
      const kind = bossKindOfLootKey(key);
      if (kind) {
        this.bossPool.set(kind, [...(this.bossPool.get(kind) ?? []), ...toItems(items)]);
        continue;
      }
      if (key === "boss") {
        this.legacyBossPool.push(...toItems(items));
        continue;
      }
      if (parseNpcCarrierKey(key)) {
        this.carrierPool.set(key, [...(this.carrierPool.get(key) ?? []), ...toItems(items)]);
        continue;
      }
      const idx = Number(key);
      if (!/^\d+$/.test(key) || !Number.isInteger(idx) || idx < 0 || idx >= this.m.map.containers.length) continue;
      this.pool.set(idx, [...(this.pool.get(idx) ?? []), ...toItems(items)]);
    }
  }

  /** The pool items allocated to boss `kind` (removed from here: the boss carries them now). */
  takeBossPool(kind: BossKind): ItemLike[] {
    const out = this.bossPool.get(kind) ?? [];
    this.bossPool.delete(kind);
    return out;
  }

  /** The pool items allocated to marauder carrier `key` (removed from here: the NPC carries them now). */
  takeCarrierPool(key: string): ItemLike[] {
    const out = this.carrierPool.get(key) ?? [];
    this.carrierPool.delete(key);
    return out;
  }

  /** Carrier items an NPC could not take (over NPC_CARRIER.MAX_PER_NPC, not eligible): left on the map. */
  returnCarrierPool(key: string, items: ItemLike[]): void {
    this.carrierPool.set(key, [...(this.carrierPool.get(key) ?? []), ...items]);
  }

  /** Legacy "boss" key items (pre-v4 web), removed from here. */
  takeLegacyBossPool(): ItemLike[] {
    return this.legacyBossPool.splice(0);
  }

  /** Legacy items no boss took: they stay on the map (leftOnMap). */
  returnLegacyBossPool(items: ItemLike[]): void {
    this.legacyBossPool.push(...items);
  }

  /**
   * Loot v2 (pool-place.ts): may a budget mint go into container `idx` now? Untouched, never refilled,
   * no legacy allocation and no mint placed in it this cycle.
   */
  mintTargetOk(idx: number): boolean {
    const spot = this.m.map.containers[idx];
    return !!spot && !this.mintPlaced.has(idx) && !this.pool.has(idx) && !this.refilled.has(idx) &&
      this.stateOf(idx) === CONTAINER_STATE.UNTOUCHED && !this.targets.has(containerLootKey(idx));
  }

  /** Loot v2: put a budget mint into untouched container `idx` (rolled in on first open; registered once placed). */
  placeMinted(idx: number, it: ItemLike): void {
    this.pool.set(idx, [...(this.pool.get(idx) ?? []), it]);
    this.mintPlaced.add(idx);
  }

  /** Loot v2: take budget mint `uid` back out of untouched container `idx` (re-placement); the item or null. */
  withdrawMinted(idx: number, uid: string): ItemLike | null {
    if (this.stateOf(idx) !== CONTAINER_STATE.UNTOUCHED) return null;
    const list = this.pool.get(idx);
    const k = list?.findIndex((it) => it.uid === uid) ?? -1;
    if (!list || k < 0) return null;
    const [it] = list.splice(k, 1);
    if (list.length === 0) this.pool.delete(idx);
    this.mintPlaced.delete(idx);
    return it ?? null;
  }

  /**
   * Contents of container `idx` (called once, on first open). Demo uniques are minted here, so a
   * container nobody opens never creates items.
   */
  roll(idx: number): ItemLike[] {
    const m = this.m;
    const spot = m.map.containers[idx]!;
    const out: ItemLike[] = [];
    // WORLD v6 hot zone refill: exactly the rolled event fungibles (CR economy only, no uniques).
    const refill = this.refillItems.get(idx);
    if (refill) {
      this.refillItems.delete(idx);
      return refill;
    }
    if (m.mode === "demo") {
      const table = CHEST_TABLES[demoChestRarity(spot)];
      const rng = mulberry32(uniqueSeed(m.lootSeed, idx));
      // v4 zoning: demo uniques only in T3/T4 containers, like the live pool (draws unchanged).
      const uniquesHere = spot.tier >= CONTAINER.DEMO_UNIQUE_MIN_TIER;
      for (let i = 0; i < table.rolls; i++) {
        const r = lootRollToItem(pickWeighted(rng, table.loot));
        const d = itemDef(r.def)!;
        if (d.unique) {
          if (!uniquesHere) continue;
          const it = makeItem(r.def, { uid: m.newUid(), rarity: r.rarity });
          m.ledger.register(it, "minted");
          out.push(it);
        } else {
          out.push(makeItem(r.def, { qty: r.qty, rarity: r.rarity }));
        }
      }
    }
    // Loot v2 (Match.mint): Worn field finds outside the budget, deterministic in (lootSeed, idx), and
    // the locked room's stash in its first container, paid from the room's free budget.
    if (m.mint.enabled) {
      out.push(...m.mint.fieldFinds(idx, spot.tier));
      const lock = m.objectives.strongroomOf(idx);
      if (lock && lock.containers[0] === idx) out.push(...m.mint.stash(lock));
      // Hex world: an evac flare in T3/T4 tile containers (HW §10.11).
      if (m.tile && rollsFlare(m.lootSeed, idx, m.tile.tier)) out.push(makeItem(EVAC_FLARE_DEF, { qty: 1 }));
    }
    // Budget mints placed here (loot v2) and legacy roster allocations.
    out.push(...(this.pool.get(idx) ?? []));
    this.pool.delete(idx);
    const fung = rollContainerFungibles(m.lootSeed, idx, spot, { bonus: m.mint.bonusLeft() });
    m.mint.addBonus(fung.bonusCr);
    for (const f of fung.items) out.push(makeItem(f.def, { qty: f.qty, rarity: f.rarity }));
    // In-raid objectives: a key or clue note placed here this cycle, the strongroom rolls.
    out.push(...m.objectives.extraItems(idx));
    return out;
  }

  private createTarget(
    t: Omit<SearchTarget, "loot" | "searchers" | "ready" | "searchedBy" | "initial" | "emptied" | "ownerUser" | "npcCorpse" | "personalTo"> &
      Partial<Pick<SearchTarget, "ownerUser" | "npcCorpse" | "personalTo">>,
  ): SearchTarget {
    const loot = new ContainerLoot();
    // uint8 on the wire: a corpse holds ≤ 4 + 4 + 16 + 1 entries, a container a handful.
    loot.total = Math.min(255, t.items.length);
    if (t.items.length > 255) t.items.length = 255;
    const target: SearchTarget = {
      ownerUser: null,
      npcCorpse: false,
      personalTo: -1,
      ...t,
      initial: t.items.map(toPlain),
      loot,
      searchers: new Set(),
      ready: new Set(),
      searchedBy: new Set(),
      emptied: false,
    };
    this.targets.set(t.key, target);
    this.m.state.loot.set(t.key, loot);
    return target;
  }

  /** Static container `idx` as a search target, rolled on first use (state → OPENED). */
  private containerTarget(idx: number, opener: PlayerRuntime): SearchTarget | null {
    const key = containerLootKey(idx);
    const have = this.targets.get(key);
    if (have) return have;
    const spot = this.m.map.containers[idx];
    if (!spot) return null;
    const t = this.createTarget({
      key, kind: "container", idx, corpse: null, owner: -1, x: spot.x, y: spot.y,
      openMs: containerOpenMs(spot), items: this.roll(idx),
    });
    this.setState(idx, CONTAINER_STATE.OPENED, [opener]);
    // Lid creak: heard as a quantized sound; the opener's viewers also get the chest event.
    this.m.emit({ type: "chest", src: opener.rosterIndex, idx });
    emitSound(this.m, opener, SoundKind.loot, spot.x, spot.y);
    return t;
  }

  /**
   * The body of a player who just died, holding `items` in slot order. Synced to clients through
   * state.corpses (AOI-filtered); the contents only through the searchers' loot entry k<id>.
   */
  addCorpse(rt: PlayerRuntime, items: ItemLike[], killer: PlayerRuntime | null = null): SearchTarget {
    // A body killed mid-vault lies on the nearer side of the window, never inside it: interaction
    // line of sight (MOVE) cannot reach a point inside a window, so it would be unlootable.
    const p = rt.pub;
    const at = leaveVault(this.m.idx, p.x, p.y, PLAYER.RADIUS, rt.self.rollDx, rt.self.rollDy);
    const c = new Corpse();
    c.id = corpseIdOf(rt);
    c.x = at.x;
    c.y = at.y;
    c.label = rt.nickname;
    c.color = p.color;
    // Not the aim at death: that usually points at the (maybe hidden) killer. A fixed spread per body.
    c.rot = corpseRot(rt.rosterIndex);
    // WORLD v6 (A6): the body and what is left in it vanish CORPSE_EXPIRE_MS after the death.
    if (this.m.world) c.expiresAt = this.m.clock + WORLD.CORPSE_EXPIRE_MS;
    const t = this.createTarget({
      key: corpseLootKey(c.id), kind: "corpse", idx: -1, corpse: c, owner: rt.rosterIndex, x: at.x, y: at.y,
      openMs: SEARCH.OPEN_MS.corpse, items, ownerUser: rt.isNpc ? null : rt.userId, npcCorpse: rt.isNpc,
    });
    this.corpseList.push(t);
    if (this.m.world) this.expQueue.push(t);
    this.m.state.corpses.set(c.id, c);
    // Fog (security audit): a new body is shown at once only to the victim, to those who saw the
    // victim alive (last tick's vision rows) and to those who see the killer; every other AOI viewer
    // gets it once a human killer has left the spot (disclosure.ts, as with a dropped item), or
    // QUIET_MS after an NPC kill (NPCs keep to their posts, so waiting for them could take forever).
    // Otherwise a far client behind walls learned, in the death tick, that a hidden fight happened there.
    const seen: number[] = [];
    for (const v of this.m.allRuntimes()) if (!v.isNpc && v !== rt && this.m.vision.sees(v.rosterIndex, rt.rosterIndex)) seen.push(v.rosterIndex);
    this.m.aoi.restrict(c, "spawn", rt, seen);
    const by = killer && killer !== rt ? killer : null;
    if (by) this.m.aoi.restrict(c, "spawn", by);
    this.m.disclosure.defer(`s${t.key}`, at.x, at.y, by && !by.isNpc ? [rt, by] : [rt], () => this.m.aoi.unrestrict(c));
    return t;
  }

  /**
   * WORLD v6 supply crate (world-events.ts): a corpse-like search target "k<id>" with Corpse id
   * "sd<n>", public at once (everyone saw it land), never expiring before the wipe (what is left
   * inside is leftOnMap). Opening takes DROP.OPEN_MS; damage interrupts it (combat.ts).
   */
  addSupplyDrop(id: string, x: number, y: number, items: ItemLike[]): SearchTarget {
    const c = new Corpse();
    c.id = id;
    c.x = x;
    c.y = y;
    c.label = "Supply drop";
    c.color = 0;
    c.rot = 0;
    const t = this.createTarget({
      key: corpseLootKey(id), kind: "drop", idx: -1, corpse: c, owner: -1, x, y, openMs: DROP.OPEN_MS, items,
    });
    this.corpseList.push(t);
    this.m.state.corpses.set(id, c);
    return t;
  }

  /**
   * In-raid objectives: a hidden cache (Corpse "hc<n>", objectives.ts). Hidden from every view
   * (aoi.hide) until a human finds it; never expires before the wipe; no budget mints.
   */
  addHiddenCache(id: string, x: number, y: number, items: ItemLike[]): SearchTarget {
    const c = new Corpse();
    c.id = id;
    c.x = x;
    c.y = y;
    c.label = "Hidden cache";
    c.color = 0;
    c.rot = 0;
    const t = this.createTarget({
      key: corpseLootKey(id), kind: "cache", idx: -1, corpse: c, owner: -1, x, y, openMs: CACHE.OPEN_MS, items,
    });
    this.corpseList.push(t);
    this.m.state.corpses.set(id, c);
    this.m.aoi.hide(c);
    return t;
  }

  /**
   * First raid (first-raid.ts): a personal crate (Corpse "fr<rosterIndex>.<k>") of `owner`, holding
   * `items`. Hidden from every view but the owner's (aoi.hide + reveal), opened by the owner alone,
   * never expiring before the wipe (what is left inside is left on the map), no budget mints.
   */
  addPersonalCrate(id: string, x: number, y: number, items: ItemLike[], owner: PlayerRuntime, label: string): SearchTarget {
    const c = new Corpse();
    c.id = id;
    c.x = x;
    c.y = y;
    c.label = label;
    c.color = 0;
    c.rot = 0;
    const t = this.createTarget({
      key: corpseLootKey(id), kind: "personal", idx: -1, corpse: c, owner: -1, x, y, openMs: FIRST_RAID.OPEN_MS, items,
      personalTo: owner.rosterIndex,
    });
    this.corpseList.push(t);
    this.m.state.corpses.set(id, c);
    this.m.aoi.hide(c);
    this.m.aoi.reveal(c, owner.rosterIndex);
    return t;
  }

  /** May `rt` see / open target `t`? (Hidden caches: only their finders; personal crates: only their owner.) */
  visibleTo(rt: PlayerRuntime, t: SearchTarget): boolean {
    if (t.kind === "cache") return this.m.objectives.cacheKnown(t, rt);
    if (t.kind === "personal") return t.personalTo === rt.rosterIndex;
    return true;
  }

  /** Nobody has searched `t` yet and nothing is revealed. */
  untouchedTarget(t: SearchTarget): boolean {
    return !t.emptied && t.searchers.size === 0 && t.searchedBy.size === 0 && t.loot.revealed === 0;
  }

  /** Append an (already registered) item to an untouched target. */
  addToUntouched(t: SearchTarget, it: ItemLike): boolean {
    if (!this.untouchedTarget(t) || t.items.length >= 255) return false;
    t.items.push(it);
    t.initial.push(toPlain(it));
    t.loot.total = t.items.length;
    return true;
  }

  /**
   * WORLD v6 hot zone / late refill (world-events.ts): an EMPTIED container goes back to UNTOUCHED
   * holding exactly `items` (event fungibles). Its old search target is dropped (it held nothing:
   * emptied), the public state flips at once (a hot zone is public; a late refill happens only with
   * no human near), and it never becomes a mint target. Returns false when the container is not emptied.
   */
  refill(idx: number, items: ItemLike[]): boolean {
    const spot = this.m.map.containers[idx];
    if (!spot || this.stateOf(idx) !== CONTAINER_STATE.EMPTIED) return false;
    const key = containerLootKey(idx);
    const t = this.targets.get(key);
    if (t) {
      for (const rt of [...t.searchers]) closeSearch(this.m, rt, "refill");
      this.targets.delete(key);
      this.active.delete(t);
      this.m.state.loot.delete(key);
    }
    this.truth[idx] = CONTAINER_STATE.UNTOUCHED;
    this.emptiedClock[idx] = -1;
    if (this.m.state.containerState[idx] !== CONTAINER_STATE.UNTOUCHED) this.m.state.containerState[idx] = CONTAINER_STATE.UNTOUCHED;
    this.refilled.add(idx);
    this.refillItems.set(idx, items);
    return true;
  }

  /**
   * WORLD v6 (A6): remove every corpse whose time is up (expiry order = death order, so this only
   * looks at the head of the queue). Open searches close first (nothing is half-moved). Returns the
   * tracked uniques still inside (loot v2: destroyed, MatchEndReport.expired); fungibles just vanish.
   * `onGone` sees every item that vanishes (room keys free their stash reserve).
   */
  expireCorpses(clock: number, onGone?: (it: ItemLike) => void): ItemLike[] {
    const out: ItemLike[] = [];
    while (this.expHead < this.expQueue.length) {
      const t = this.expQueue[this.expHead]!;
      if (t.corpse!.expiresAt > clock) break;
      this.expHead++;
      for (const rt of [...t.searchers]) closeSearch(this.m, rt, "expired");
      for (const it of this.remaining(t)) {
        onGone?.(it);
        if (isTrackedUnique(it)) out.push(it);
      }
      this.targets.delete(t.key);
      this.active.delete(t);
      const k = this.corpseList.indexOf(t);
      if (k >= 0) this.corpseList.splice(k, 1);
      this.m.state.loot.delete(t.key);
      if (this.m.state.corpses.get(t.corpse!.id) === t.corpse) this.m.state.corpses.delete(t.corpse!.id);
    }
    if (this.expHead > 64 && this.expHead * 2 > this.expQueue.length) {
      this.expQueue.splice(0, this.expHead);
      this.expHead = 0;
    }
    return out;
  }

  corpseOf(rosterIndex: number): SearchTarget | undefined {
    return this.corpseList.find((t) => t.owner === rosterIndex);
  }

  corpses(): readonly SearchTarget[] {
    return this.corpseList;
  }

  /**
   * Nearest searchable thing within SEARCH.OPEN_RANGE and line of sight, or -1. Index space:
   * [0, containers.length) = static containers, then corpses in creation order. Emptied ones are
   * skipped; containers opened by others are still searchable (shared reveal).
   */
  nearestOpenable(rt: PlayerRuntime): number {
    const p = rt.pub;
    const m = this.m;
    let best = -1;
    let bestD = SEARCH.OPEN_RANGE * SEARCH.OPEN_RANGE;
    const consider = (i: number, x: number, y: number) => {
      const d = (x - p.x) ** 2 + (y - p.y) ** 2;
      if (d > bestD || !hasLineOfSight(m.idx, p.x, p.y, x, y, SOLID.MOVE)) return;
      best = i;
      bestD = d;
    };
    const n = m.map.containers.length;
    for (let i = 0; i < n; i++) {
      if (this.truth[i] === CONTAINER_STATE.EMPTIED) continue;
      const c = m.map.containers[i]!;
      // Cheap box reject before the distance / LOS work (≈400 containers on the Steppe).
      if (Math.abs(c.x - p.x) > SEARCH.OPEN_RANGE || Math.abs(c.y - p.y) > SEARCH.OPEN_RANGE) continue;
      consider(i, c.x, c.y);
    }
    this.corpseList.forEach((t, k) => {
      if (!t.emptied && !this.ownBody(rt, t) && this.visibleTo(rt, t)) consider(n + k, t.x, t.y);
    });
    return best;
  }

  /**
   * WORLD v6 (D11): the corpse of the searcher's own earlier entry (same user, another runtime).
   * Never searchable by that user (InvErr "own_body"); alts still can (vulture rule later).
   */
  ownBody(rt: PlayerRuntime, t: SearchTarget): boolean {
    return t.ownerUser !== null && t.ownerUser === rt.userId && t.owner !== rt.rosterIndex;
  }

  /** An own body (ownBody) within open range and line of sight: F answers "own_body" when nothing else is there. */
  ownBodyNear(rt: PlayerRuntime): boolean {
    const p = rt.pub;
    return this.corpseList.some((t) => !t.emptied && this.ownBody(rt, t) &&
      (t.x - p.x) ** 2 + (t.y - p.y) ** 2 <= SEARCH.OPEN_RANGE ** 2 && hasLineOfSight(this.m.idx, p.x, p.y, t.x, t.y, SOLID.MOVE));
  }

  /**
   * Open the target with loot key `key` (c<idx> / k<corpseId>) if it is openable from where the
   * player stands (same range / line-of-sight / not-emptied rules as nearestOpenable). Scripted
   * test / bench humans use this instead of the generic F, which would open whatever is nearest.
   * Returns true if opened.
   */
  openKey(rt: PlayerRuntime, key: string): boolean {
    const m = this.m;
    const nc = m.map.containers.length;
    let n = -1;
    let x = 0, y = 0;
    if (/^c\d+$/.test(key)) {
      const idx = Number(key.slice(1));
      const spot = m.map.containers[idx];
      if (!spot || this.stateOf(idx) === CONTAINER_STATE.EMPTIED) return false;
      n = idx;
      x = spot.x;
      y = spot.y;
    } else {
      const k = this.corpseList.findIndex((t) => t.key === key);
      const t = this.corpseList[k];
      if (!t || t.emptied || !this.visibleTo(rt, t)) return false;
      if (this.ownBody(rt, t)) {
        invErr(m, rt, "own_body", key);
        return false;
      }
      n = nc + k;
      x = t.x;
      y = t.y;
    }
    const p = rt.pub;
    if ((x - p.x) ** 2 + (y - p.y) ** 2 > SEARCH.OPEN_RANGE ** 2) return false;
    if (!hasLineOfSight(m.idx, p.x, p.y, x, y, SOLID.MOVE)) return false;
    this.open(rt, n);
    return true;
  }

  /** F on what nearestOpenable returned: start (or keep) a search session. */
  open(rt: PlayerRuntime, n: number): void {
    const nc = this.m.map.containers.length;
    // WP-8 (HW §7.1): an interaction ends the arrival shield.
    this.m.gates.onAction(rt, "use");
    // A safe that still needs cracking: the crack channel instead of a search (objectives.ts).
    if (n < nc && this.m.objectives.interceptOpen(rt, n)) return;
    const t = n < nc ? this.containerTarget(n, rt) : this.corpseList[n - nc];
    if (t) this.startSession(rt, t);
  }

  private startSession(rt: PlayerRuntime, t: SearchTarget): void {
    const m = this.m;
    // NPCs never open containers or search bodies (NPC MODEL v5).
    if (!rt.pub.alive || rt.isNpc) return;
    // F again on the target being searched is a no-op (the panel is already open).
    if (rt.search?.key === t.key) return;
    closeSearch(m, rt, "switch");
    const readyAt = m.clock + t.openMs;
    rt.search = { key: t.key, readyAt };
    rt.self.searching = t.key;
    rt.self.searchReadyAt = readyAt;
    t.searchers.add(rt);
    this.active.add(t);
    if (t.kind === "corpse" && this.ownBody(rt, t)) return;
    if (t.corpse && !t.corpse.opened) {
      const c = t.corpse;
      m.disclosure.defer(`o${t.key}`, t.x, t.y, [rt], () => {
        if (!c.opened) c.opened = true;
      });
    }
    emitSound(m, rt, SoundKind.search, rt.pub.x, rt.pub.y);
    rt.nextSearchSoundAt = m.clock + SOUND.SEARCH_REPEAT_MS;
    syncPublic(rt);
  }

  /** Remove `rt` from its session's target (closeSearch does the player side). */
  leave(rt: PlayerRuntime, key: string): void {
    const t = this.targets.get(key);
    if (!t) return;
    t.searchers.delete(rt);
    if (t.ready.delete(rt) && !rt.isNpc) this.m.emit({ type: "view", to: rt.rosterIndex, op: "remove", key });
    // Nobody past the delay any more: pause now (an inactive target is not stepped).
    if (t.ready.size === 0 && t.loot.nextRevealAt !== 0) t.loot.nextRevealAt = 0;
    if (t.searchers.size === 0) this.active.delete(t);
  }

  /** Per tick: cancel by range, open delays, reveals, search sounds. */
  step(): void {
    const m = this.m;
    const r2 = SEARCH.CANCEL_RANGE * SEARCH.CANCEL_RANGE;
    for (const t of [...this.active]) {
      for (const rt of [...t.searchers]) {
        const p = rt.pub;
        if (!p.alive || (p.x - t.x) ** 2 + (p.y - t.y) ** 2 > r2) {
          closeSearch(m, rt, p.alive ? "range" : "dead");
          continue;
        }
        if (!t.ready.has(rt) && m.clock >= rt.search!.readyAt) {
          t.ready.add(rt);
          if (!rt.isNpc) m.emit({ type: "view", to: rt.rosterIndex, op: "add", key: t.key });
          this.countSearch(rt, t);
        }
        if (m.clock >= rt.nextSearchSoundAt) {
          emitSound(m, rt, SoundKind.search, p.x, p.y);
          rt.nextSearchSoundAt = m.clock + SOUND.SEARCH_REPEAT_MS;
        }
      }
      this.reveal(t);
    }
  }

  /**
   * RaidStats (XP containers line): a target counts for a searcher once its open delay has passed
   * (an F tap cancelled at once is no search), and once per user per match (a re-entry does not
   * count the targets this user already searched). An own body never counts.
   */
  private countSearch(rt: PlayerRuntime, t: SearchTarget): void {
    if (rt.isNpc || (t.kind === "corpse" && this.ownBody(rt, t))) return;
    const who = rt.userId ?? `r${rt.rosterIndex}`;
    if (t.searchedBy.has(who)) return;
    t.searchedBy.add(who);
    // First raid: the starter crate, a marked crate or a body done (first-raid.ts).
    this.m.firstRaid.onSearched(rt, t);
    if (t.kind === "corpse") rt.stats.corpsesSearched++;
    else if (t.kind === "cache") this.m.objectives.onCacheOpened(rt);
    else {
      // A personal first-raid crate counts as a container (XP, the "Finish the tutorial" pass task).
      rt.stats.containersSearched++;
      // `First crossing` (WP-8, HW §8.5): a marked container of step 1.
      if (t.kind === "container") fcOnSearched(this.m, rt, t.idx);
      // WORLD v6 hot zone: a counted container inside the active hot POI pays × HOT.XP_MULT.
      const hot = t.kind === "container" && rt.stats.containersSearched <= XP.CONTAINER_MAX && this.m.worldEvents.hotAt(t.x, t.y) !== null;
      if (hot) rt.stats.hotContainers = (rt.stats.hotContainers ?? 0) + 1;
      creditRaidXp(this.m, rt, "containers", rt.stats.containersSearched, hot);
    }
  }

  /** Reveal loop of one target: runs while at least one searcher is past the open delay. */
  private reveal(t: SearchTarget): void {
    const loot = t.loot;
    const clock = this.m.clock;
    if (t.ready.size === 0) {
      // Paused (nobody past the delay): progress already made stays, the current item restarts.
      if (loot.nextRevealAt !== 0) loot.nextRevealAt = 0;
      return;
    }
    if (loot.revealed < loot.total && loot.nextRevealAt === 0) loot.nextRevealAt = clock + revealMs(t.items[loot.revealed]!);
    while (loot.revealed < loot.total && clock >= loot.nextRevealAt) {
      const i = loot.revealed;
      loot.slots.set(String(i), toInv(t.items[i]!));
      loot.revealed = i + 1;
      loot.nextRevealAt = i + 1 < loot.total ? loot.nextRevealAt + revealMs(t.items[i + 1]!) : 0;
    }
    this.checkEmptied(t);
  }

  /**
   * Fully revealed and nothing left: "emptied" (lid / body renders empty). The truth flips now; the
   * public flag once `actors` (default: the target's searchers) have left (disclosure.ts).
   */
  checkEmptied(t: SearchTarget, actors: Iterable<PlayerRuntime> = t.searchers): void {
    if (t.emptied || t.loot.revealed < t.loot.total) return;
    // BROKEN copies (death.ts) are on show only: a body holding nothing else is empty.
    for (const it of t.loot.slots.values()) if (!(it.flags & ITEM_FLAG.BROKEN)) return;
    t.emptied = true;
    const c = t.corpse;
    if (c) {
      this.m.disclosure.defer(`e${t.key}`, t.x, t.y, actors, () => {
        if (!c.empty) c.empty = true;
      });
    } else {
      this.setState(t.idx, CONTAINER_STATE.EMPTIED, actors);
    }
  }

  /**
   * Everything still inside a target: hidden items plus what is revealed and not taken. BROKEN
   * copies are left out (death.ts already reported them lost).
   */
  remaining(t: SearchTarget): ItemLike[] {
    const out: ItemLike[] = [];
    for (let i = 0; i < t.loot.total; i++) {
      if (i < t.loot.revealed) {
        const it = t.loot.slots.get(String(i));
        if (it && !(it.flags & ITEM_FLAG.BROKEN)) out.push(toPlain(it));
      } else if (!(t.items[i]!.flags & ITEM_FLAG.BROKEN)) {
        out.push(t.items[i]!);
      }
    }
    return out;
  }

  /**
   * Uniques still on the map inside containers and corpses (MatchEndReport.leftOnMap): unopened
   * budget mints and legacy allocations (containers, bosses and carriers that did not spawn) plus the
   * remaining contents of every target. Broken copies in a corpse are not included (they were
   * reported lost at death).
   */
  leftInside(): ItemLike[] {
    const out = [...this.pool.values(), ...this.bossPool.values(), ...this.carrierPool.values(), this.legacyBossPool].flat();
    for (const t of this.targets.values()) for (const it of this.remaining(t)) if (isTrackedUnique(it)) out.push(it);
    return out;
  }
}

// ---------------------------------------------------------------- session API (match / room / scripted humans)

/** Per-tick reveal loop of search sessions. Called by Match.step after inputs. */
export function stepSearches(m: Match): void {
  m.containers.step();
}

/** Close a player's search session, if any. Called on roll, fire, death, extract, leave, close. */
export function closeSearch(m: Match, rt: PlayerRuntime, reason: string): void {
  // Firing, rolling, dying, leaving … also break an unlock / crack channel (objectives.ts).
  (m.objectives as Match["objectives"] | undefined)?.onCloseSearch(rt, reason);
  const sess = rt.search;
  if (!sess) return;
  rt.search = null;
  m.containers.leave(rt, sess.key);
  if (rt.self.searching !== "") rt.self.searching = "";
  if (rt.self.searchReadyAt !== 0) rt.self.searchReadyAt = 0;
  syncPublic(rt);
}

/** The target of the player's current session (ready or not), if any. */
export function currentTarget(m: Match, rt: PlayerRuntime): SearchTarget | undefined {
  return rt.search ? m.containers.targets.get(rt.search.key) : undefined;
}

/** The highest occupied b-slot fits a backpack of `level`. */
function bagFitsLevel(s: { get(k: string): unknown }, level: number): boolean {
  const cap = BACKPACK_SLOTS[level] ?? 0;
  for (let i = cap; i < 16; i++) if (s.get(`b${i}`)) return false;
  return true;
}

interface TakeResult {
  code?: InvErrCode;
  placed: number;
}

/**
 * Move up to `qty` units of revealed slot `key` of target `t` into the player's inventory
 * (auto-place, or at `to`). Containers are take-only: an occupied `to` is a swap only in the sense
 * that the displaced item is auto-placed into storage, or dropped at the player's feet when there
 * is no room (FREE items just vanish).
 */
function takeSlot(m: Match, rt: PlayerRuntime, t: SearchTarget, key: string, qtyIn: number, to?: SlotKey): TakeResult {
  const src = t.loot.slots.get(key)!;
  let item = toPlain(src);
  let qty = qtyIn;
  // WP-10 (HW §9.9): a resource stack lands in the taker's own lot (pass / corpse_kill / corpse_free), within the load;
  // a convoy crate's units are minted to the taker within its side's quota.
  const res = m.resEvents.prepareTake(rt, item, { target: t });
  if (res) {
    if (res.max <= 0) return { code: "full", placed: 0 };
    item = res.item;
    qty = Math.min(qty, res.max);
  }
  const s = rt.self.slots;
  const active = rt.self.active;
  let placed = 0;
  let touched = false;
  const plan = planPlace(s, item, qty, to);
  if (plan.ok) {
    if (plan.steps.some((st) => st.key === "bp") && !bagFitsLevel(s, itemDef(item.def)?.bpLevel ?? 0)) return { code: "bp_not_empty", placed: 0 };
    applyPlan(rt, item, plan);
    placed = plan.placed;
    touched = plan.steps.some((st) => st.key === active);
  } else if (!res && plan.code === "full" && to && qty === item.qty && s.get(to)) {
    const d = itemDef(item.def)!;
    if (!accepts(to, d)) return { code: "bad_slot", placed: 0 };
    if (to === "bp" && !bagFitsLevel(s, d.bpLevel ?? 0)) return { code: "bp_not_empty", placed: 0 };
    const old = toPlain(s.get(to)!);
    const fresh = toInv(item);
    s.set(to, fresh);
    placed = item.qty;
    touched = to === active;
    if (!(old.flags & ITEM_FLAG.FREE)) {
      const r = placeItem(rt, old, old.qty);
      // A displaced guild ration that finds no room vanishes: it never goes on the ground (GS §4.4).
      if (r.placed < old.qty && !(old.flags & ITEM_FLAG.RATION)) {
        const at = dropSpot(m, rt.pub.x, rt.pub.y, Math.floor(m.rng() * 12));
        spawnGroundItem(m, { ...old, qty: old.qty - r.placed }, at.x, at.y, rt);
      }
    }
  } else {
    return { code: plan.code, placed: 0 };
  }
  res?.commit(placed);
  if (placed >= src.qty) t.loot.slots.delete(key);
  else src.qty -= placed;
  // Loot v2: the first human to take a created unique fixes its class and find record (sim/mint.ts).
  if (item.uid) m.mint.onPick(rt, item);
  // GS P-2: junk out of anything but a human body is this human's find (sim/found.ts).
  else onFungibleTaken(rt, item.def, placed, t.kind === "corpse" && !t.npcCorpse ? "human" : "game");
  fixActive(rt);
  if (touched || (rt.reloadKey !== "" && !s.get(rt.reloadKey))) cancelReload(rt);
  return { placed };
}

/** Common checks of a take: session, open delay. */
function sessionTarget(m: Match, rt: PlayerRuntime): SearchTarget | InvErrCode {
  const t = currentTarget(m, rt);
  if (!t) return "not_searching";
  if (!t.ready.has(rt) || m.clock < rt.search!.readyAt) return "not_ready";
  return t;
}

/**
 * INV_MOVE with from = "loot": take one revealed slot of the current session. Returns the error
 * code or null. The uid/def pair is the stale-click guard (the slot must still hold that item).
 */
export function takeFromLoot(m: Match, rt: PlayerRuntime, msg: InvMoveMsg): InvErrCode | null {
  const t = sessionTarget(m, rt);
  if (typeof t === "string") return t;
  const idx = /^\d{1,3}$/.test(msg.key) ? Number(msg.key) : -1;
  if (idx < 0 || idx >= t.loot.total) return "gone";
  const src = t.loot.slots.get(msg.key);
  if (!src) return idx >= t.loot.revealed ? "not_revealed" : "gone";
  if (src.uid !== msg.uid || src.def !== msg.def) return "gone";
  if (src.flags & ITEM_FLAG.BROKEN) return "broken";
  if (msg.to !== undefined && !isSlotKey(msg.to)) return "bad_slot";
  const qty = msg.qty ?? src.qty;
  if (!Number.isInteger(qty) || qty < 1 || qty > src.qty) return "bad_slot";
  const r = takeSlot(m, rt, t, msg.key, qty, msg.to);
  if (r.code) return r.code;
  afterTake(m, rt, t);
  return null;
}

/**
 * INV_TAKE_ALL: every revealed, takeable slot in index order with auto-place. Stacks may be taken
 * partially; whatever does not fit stays. Returns how many slots were (partly) taken and "full"
 * when something was left behind for lack of room.
 */
export function takeAll(m: Match, rt: PlayerRuntime): { code: InvErrCode | null; taken: number } {
  const t = sessionTarget(m, rt);
  if (typeof t === "string") return { code: t, taken: 0 };
  let taken = 0;
  let full = false;
  const keys = [...t.loot.slots.keys()].sort((a, b) => Number(a) - Number(b));
  for (const key of keys) {
    const it = t.loot.slots.get(key);
    if (!it || it.flags & ITEM_FLAG.BROKEN) continue;
    const want = it.qty;
    const r = takeSlot(m, rt, t, key, want);
    if (r.placed > 0) taken++;
    if (r.code || r.placed < want) full = true;
  }
  if (taken > 0) afterTake(m, rt, t);
  return { code: full ? "full" : null, taken };
}

function afterTake(m: Match, rt: PlayerRuntime, t: SearchTarget): void {
  syncPublic(rt);
  emitSound(m, rt, SoundKind.loot, rt.pub.x, rt.pub.y);
  m.containers.checkEmptied(t, [rt, ...t.searchers]);
  // First raid: the starter crate's rifle goes into the newcomer's hands (first-raid.ts onTaken).
  m.firstRaid.onTaken(rt, t);
}

// ---------------------------------------------------------------- room entry points

/** A living, acting human of a running match (the room's sessionId), else undefined. NPCs never loot. */
function actor(m: Match, sessionId: string): PlayerRuntime | undefined {
  if (m.ended) return undefined;
  const rt = m.runtime(sessionId);
  return rt?.pub.alive && !rt.isNpc ? rt : undefined;
}

function invErr(m: Match, rt: PlayerRuntime, code: InvErrCode, key?: string, taken?: number): InvErrCode {
  // As Match.invErr: one "rate" reply per second, however many ops a flood sends past the bucket.
  if (code === "rate") {
    if (m.clock - rt.rateErrAt < 1000) return code;
    rt.rateErrAt = m.clock;
  }
  if (!rt.isNpc) {
    const msg: { code: InvErrCode; key?: string; taken?: number } = { code };
    if (key !== undefined) msg.key = key;
    if (taken !== undefined) msg.taken = taken;
    m.emit({ type: "invErr", to: rt.rosterIndex, msg });
  }
  return code;
}

/** INV_MOVE from a search session (rate-limited; errors are answered with INV_ERR). */
export function invTakeOp(m: Match, sessionId: string, msg: InvMoveMsg): InvErrCode | null {
  const rt = actor(m, sessionId);
  if (!rt) return "dead";
  if (!takeOpToken(rt, m.clock)) return invErr(m, rt, "rate");
  const code = takeFromLoot(m, rt, msg);
  return code ? invErr(m, rt, code, msg.key) : null;
}

/** INV_TAKE_ALL (one rate token for the whole batch). */
export function invTakeAllOp(m: Match, sessionId: string): InvErrCode | null {
  const rt = actor(m, sessionId);
  if (!rt) return "dead";
  if (!takeOpToken(rt, m.clock)) return invErr(m, rt, "rate");
  const r = takeAll(m, rt);
  return r.code ? invErr(m, rt, r.code, undefined, r.taken) : null;
}

/** Items of a corpse / container slot map as plain copies (tests, scripted humans). */
export function lootItems(t: SearchTarget): Array<{ key: string; item: ItemLike }> {
  return [...t.loot.slots.entries()]
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([key, it]: [string, InvItem]) => ({ key, item: toPlain(it) }));
}
