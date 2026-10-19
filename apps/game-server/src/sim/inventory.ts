/**
 * Loose ground items (critique "Ground items"): GroundItem {id, def, x, y, qty, rarity} in state,
 * the full item (uid, mag, dur, flags, dog tag fields) in a server runtime map. Pickups query a
 * UniformGrid instead of scanning every item (autoPickup over all items was 50% of a tick on the
 * big map). Ammo and meds are picked up by walking over them; everything else needs F.
 */

import { onFungibleDropped, onFungibleTaken } from "./found.js";
import {
  GroundItem,
  ITEM_FLAG,
  PLAYER,
  SOLID,
  UniformGrid,
  WORLD,
  armorIsUpgrade,
  bpLevelOf,
  circleIsFree,
  hasLineOfSight,
  itemDef,
  leaveVault,
  type ItemLike,
} from "@extract/shared";
import { placeItem, syncPublic } from "./bag.js";
import { cloneItem, isTrackedUnique, toPlain } from "./items.js";
import type { Match } from "./match.js";
import type { PlayerRuntime } from "./types.js";

export interface GroundRt {
  /** Numeric grid id. */
  n: number;
  schema: GroundItem;
  item: ItemLike;
  /** dropKey of the human whose action put it there ("" = world spawn / NPC). */
  by: string;
}

/**
 * Separate ground items one user's actions may have on a map at once (security audit: thousands of
 * single-round drops overflowed every client's state patch and grew the tick cost without bound).
 * INV_DROP past it is refused ("ground_full") unless the drop merges into one of the user's piles.
 */
export const GROUND_DROPS_PER_USER = 40;
/** A fungible drop merges into the dropper's own pile of the same stack this close (and in sight). */
export const GROUND_MERGE_PX = 160;

/** Whose drops count together: the user (all their entries on this map), else the runtime. */
export function dropKey(rt: PlayerRuntime): string {
  return rt.userId ?? `r${rt.rosterIndex}`;
}

/** Same fungible stack (everything but qty equal, no uid). */
function sameStack(a: ItemLike, b: ItemLike): boolean {
  return (
    a.def === b.def && !a.uid && !b.uid && a.rarity === b.rarity && a.dur === b.dur && (a.mag ?? 0) === (b.mag ?? 0) &&
    a.flags === b.flags && (a.label ?? "") === (b.label ?? "") && (a.lvl ?? 0) === (b.lvl ?? 0) && (a.ref ?? "") === (b.ref ?? "")
  );
}

/** Ground bookkeeping owned by the Match (one per match). */
export class GroundStore {
  readonly byId = new Map<string, GroundRt>();
  private readonly byN = new Map<number, GroundRt>();
  readonly grid: UniformGrid;
  private seq = 0;
  private readonly scratch: number[] = [];
  /**
   * WORLD v6 (A6): player-dropped items in drop order = expiry order (constant GROUND_EXPIRE_MS).
   * Consumed from `expHead`; entries already picked up are skipped (no per-tick scan of all items).
   */
  private readonly expQueue: GroundRt[] = [];
  private expHead = 0;
  /** Live ground items per dropKey (GroundRt.by). */
  private readonly dropCount = new Map<string, number>();

  constructor(width: number, height: number) {
    this.grid = new UniformGrid(width, height, 256);
  }

  /**
   * `actor` = the player whose action put it there (drop, swap overflow): only the actor and those
   * who see them get it in their view until disclosure.ts publishes it (aoi.ts restriction).
   */
  add(m: Match, item: ItemLike, x: number, y: number, actor?: PlayerRuntime): GroundItem {
    const n = this.seq++;
    const g = new GroundItem();
    g.id = `g${n.toString(36)}`;
    g.def = item.def;
    g.x = x;
    g.y = y;
    g.qty = item.qty;
    g.rarity = item.rarity;
    const by = actor && !actor.isNpc ? dropKey(actor) : "";
    const rt: GroundRt = { n, schema: g, item: toPlain(item), by };
    // GS P-2: found junk a human puts on the ground stops being their find until they take it back.
    if (actor && !actor.isNpc && !item.uid) onFungibleDropped(actor, item.def, item.qty);
    if (by) this.dropCount.set(by, (this.dropCount.get(by) ?? 0) + 1);
    // WORLD v6 (A6): what a player drops / spills vanishes GROUND_EXPIRE_MS after it hit the ground
    // (a pick-up and re-drop is a new ground item with a new timer). Map floor loot never expires.
    if (m.world && actor) {
      g.expiresAt = m.clock + WORLD.GROUND_EXPIRE_MS;
      this.expQueue.push(rt);
    }
    this.byId.set(g.id, rt);
    this.byN.set(n, rt);
    this.grid.set(n, x, y);
    m.state.items.set(g.id, g);
    if (actor) {
      m.aoi.restrict(g, "spawn", actor);
      m.disclosure.defer(`g${g.id}`, x, y, [actor], () => m.aoi.unrestrict(g));
    }
    return g;
  }

  /**
   * Gone from the server's truth at once. Taken by `actor`: the schema entity stays in state for
   * viewers who do not see the actor (a ghost) until disclosure.ts publishes the pickup.
   */
  remove(m: Match, id: string, actor?: PlayerRuntime): void {
    const rt = this.byId.get(id);
    if (!rt) return;
    this.byId.delete(id);
    this.byN.delete(rt.n);
    this.grid.delete(rt.n);
    if (rt.by) {
      const left = (this.dropCount.get(rt.by) ?? 1) - 1;
      if (left > 0) this.dropCount.set(rt.by, left);
      else this.dropCount.delete(rt.by);
    }
    const g = rt.schema;
    // A drop nobody else was shown yet (only the dropper's viewers hold it): just delete it.
    if (!actor || m.aoi.restrictedAs(g) === "spawn") {
      m.aoi.unrestrict(g);
      m.state.items.delete(id);
      return;
    }
    m.aoi.restrict(g, "ghost", actor);
    m.disclosure.defer(`g${id}`, g.x, g.y, [actor], () => {
      m.aoi.unrestrict(g);
      if (m.state.items.get(id) === g) m.state.items.delete(id);
    });
  }

  /** New quantity in the truth at once; the public field once `actor` left (disclosure.ts). */
  setQty(m: Match, rt: GroundRt, qty: number, actor?: PlayerRuntime): void {
    rt.item.qty = qty;
    const g = rt.schema;
    const publish = () => {
      if (g.qty !== rt.item.qty) g.qty = rt.item.qty;
    };
    if (actor) m.disclosure.defer(`q${g.id}`, g.x, g.y, [actor], publish);
    else publish();
  }

  /** Live ground items put there by `rt`'s user (GROUND_DROPS_PER_USER). */
  dropsOf(rt: PlayerRuntime): number {
    return this.dropCount.get(dropKey(rt)) ?? 0;
  }

  /** Items whose centre is within `r` of (x, y). */
  near(x: number, y: number, r: number): GroundRt[] {
    const out: GroundRt[] = [];
    const r2 = r * r;
    for (const n of this.grid.queryCircle(x, y, r, this.scratch)) {
      const g = this.byN.get(n);
      if (g && (g.schema.x - x) ** 2 + (g.schema.y - y) ** 2 <= r2) out.push(g);
    }
    return out;
  }

  all(): IterableIterator<GroundRt> {
    return this.byId.values();
  }

  /**
   * WORLD v6 (A6): remove every player-dropped item whose time is up. Returns the tracked uniques
   * among them (→ treasury, MatchEndReport.expired); fungibles are destroyed.
   */
  expire(m: Match, clock: number, onGone?: (it: ItemLike) => void): ItemLike[] {
    const out: ItemLike[] = [];
    while (this.expHead < this.expQueue.length) {
      const rt = this.expQueue[this.expHead]!;
      if (rt.schema.expiresAt > clock) break;
      this.expHead++;
      if (this.byId.get(rt.schema.id) !== rt) continue; // picked up meanwhile
      onGone?.(rt.item);
      if (isTrackedUnique(rt.item)) out.push(rt.item);
      this.remove(m, rt.schema.id);
    }
    if (this.expHead > 256 && this.expHead * 2 > this.expQueue.length) {
      this.expQueue.splice(0, this.expHead);
      this.expHead = 0;
    }
    return out;
  }
}

/**
 * A pile of `rt`'s own on the ground that `qty` units of the fungible `item` can join: same stack,
 * within GROUND_MERGE_PX and in sight, and still at most one full stack afterwards (so picking it up
 * works exactly like picking up a stack). Null for uniques. The pile keeps its expiry timer.
 */
export function findDropPile(m: Match, rt: PlayerRuntime, item: ItemLike, qty: number): GroundRt | null {
  const d = itemDef(item.def);
  if (!d || d.unique || item.uid || !(qty > 0)) return null;
  const key = dropKey(rt);
  const p = rt.pub;
  for (const g of m.ground.near(p.x, p.y, GROUND_MERGE_PX)) {
    if (g.by !== key || !sameStack(g.item, item) || g.item.qty + qty > d.stack) continue;
    if (!hasLineOfSight(m.idx, p.x, p.y, g.schema.x, g.schema.y, SOLID.MOVE)) continue;
    return g;
  }
  return null;
}

/**
 * Add `qty` to a pile from findDropPile. A pile still shown only to those who see the dropper
 * (restricted "spawn") changes for them at once; a public one only once the dropper left (disclosure.ts).
 */
export function mergeIntoPile(m: Match, g: GroundRt, qty: number, actor: PlayerRuntime): void {
  onFungibleDropped(actor, g.item.def, qty);
  m.ground.setQty(m, g, g.item.qty + qty, m.aoi.restrictedAs(g.schema) === "spawn" ? undefined : actor);
}

/** `actor` = the player who put it there (see GroundStore.add); none for world spawns. */
export function spawnGroundItem(m: Match, item: ItemLike, x: number, y: number, actor?: PlayerRuntime): GroundItem {
  return m.ground.add(m, item, x, y, actor);
}

/**
 * Position for the n-th item scattered around (x, y): a golden-angle spiral, skipping spots inside
 * solids so loot never ends up unreachable inside a crate or wall, and spots behind a wall so loot
 * from a container or body indoors never lands outside the building (or vice versa). A drop from a
 * player mid-vault (inside a window) starts from the window's nearer face instead: no line of sight
 * leaves a window rect, so every spot would fail.
 */
export function dropSpot(m: Match, x0: number, y0: number, n: number): { x: number; y: number } {
  const { x, y } = leaveVault(m.idx, x0, y0, PLAYER.RADIUS, 0, 0);
  const B = WORLD.BORDER + 16;
  for (let attempt = 0; attempt < 16; attempt++) {
    const k = n + attempt * 3;
    const a = k * 2.399963 + 0.7;
    const r = 34 + 13 * Math.sqrt(k);
    const px = x + Math.cos(a) * r;
    const py = y + Math.sin(a) * r;
    if (px < B || py < B || px > m.map.width - B || py > m.map.height - B) continue;
    if (circleIsFree(m.idx, px, py, 12) && hasLineOfSight(m.idx, x, y, px, py, SOLID.MOVE)) return { x: px, y: py };
  }
  return { x, y };
}

/** Picked up by walking over it (no F): ammo, meds and hand grenades. The harness bots read it too. */
export function autoPicked(def: string): boolean {
  const c = itemDef(def)?.cat;
  // Weapons v2: hand grenades are consumables like meds (stack 2, no uid).
  return c === "ammo" || c === "med" || c === "throwable";
}

/**
 * Ammo, meds and (Weapons v2) hand grenades are picked up by walking over them, through the slot engine (merge into stacks,
 * then empty slots); whatever does not fit stays on the ground with the reduced quantity.
 */
export function autoPickup(m: Match, rt: PlayerRuntime): void {
  // NPCs never pick anything up (NPC MODEL v5): their ammo is a FREE reserve. WP-8: a frozen inventory picks nothing.
  if (rt.isNpc || m.gates.inventoryFrozen(rt)) return;
  const p = rt.pub;
  for (const g of m.ground.near(p.x, p.y, PLAYER.AUTO_PICKUP_RADIUS)) {
    if (!autoPicked(g.item.def)) continue;
    const { placed } = placeItem(rt, g.item, g.item.qty);
    if (placed <= 0) continue;
    // A pickup ends the arrival shield (HW §7.1).
    m.gates.onAction(rt, "use");
    if (placed >= g.item.qty) m.ground.remove(m, g.schema.id, rt);
    else m.ground.setQty(m, g, g.item.qty - placed, rt);
  }
}

/** Nearest ground item within reach and line of sight (F), or null. */
export function nearestGroundItem(m: Match, rt: PlayerRuntime): GroundRt | null {
  const p = rt.pub;
  let best: GroundRt | null = null;
  let bestD = Infinity;
  for (const g of m.ground.near(p.x, p.y, PLAYER.INTERACT_RADIUS)) {
    const d = (g.schema.x - p.x) ** 2 + (g.schema.y - p.y) ** 2;
    if (d >= bestD || !hasLineOfSight(m.idx, p.x, p.y, g.schema.x, g.schema.y, SOLID.MOVE)) continue;
    best = g;
    bestD = d;
  }
  return best;
}

/**
 * F on a loose item. Weapons go to an empty weapon slot or replace the FREE pistol; with both
 * slots holding real weapons the new one goes into the active hand and the old one into storage
 * (or onto the ground when storage is full). Armor / backpacks are equipped when better (the old
 * one goes to storage or the ground), otherwise stored. Everything else is auto-placed.
 */
export function pickupGround(m: Match, rt: PlayerRuntime, g: GroundRt): boolean {
  const it = g.item;
  if (m.gates.inventoryFrozen(rt)) return false;
  m.gates.onAction(rt, "use");
  if (!pickupGroundItem(m, rt, g)) return false;
  // Loot v2: the first human to take a created unique fixes its class and find record (sim/mint.ts).
  if (it.uid) m.mint.onPick(rt, it);
  return true;
}

function pickupGroundItem(m: Match, rt: PlayerRuntime, g: GroundRt): boolean {
  if (rt.isNpc) return false;
  const it = g.item;
  const d = itemDef(it.def);
  if (!d) return false;
  const s = rt.self.slots;
  const at = { x: g.schema.x, y: g.schema.y };

  /** Put `old` into storage; the ground at the pickup spot when it does not fit. */
  const stash = (old: ItemLike) => {
    if (placeItem(rt, old).placed < old.qty) spawnGroundItem(m, old, at.x, at.y, rt);
  };

  if (d.cat === "weapon" && s.get("w1") && s.get("w2")) {
    const free = (["w1", "w2"] as const).find((k) => s.get(k)!.flags & ITEM_FLAG.FREE);
    if (!free) {
      const key = rt.self.active;
      const old = toPlain(s.get(key)!);
      m.ground.remove(m, g.schema.id, rt);
      s.set(key, cloneItem(it));
      if (rt.reloadKey === key) rt.self.reloadUntil = 0;
      stash(old);
      syncPublic(rt);
      return true;
    }
  }
  if (d.cat === "armor" && s.get("armor")) {
    const worn = s.get("armor")!;
    const wornLevel = itemDef(worn.def)?.armorLevel ?? 0;
    if (armorIsUpgrade({ armor: wornLevel, armorDur: worn.dur }, d.armorLevel ?? 0, it.dur)) {
      const old = toPlain(worn);
      m.ground.remove(m, g.schema.id, rt);
      s.set("armor", cloneItem(it));
      stash(old);
      syncPublic(rt);
      return true;
    }
  }
  if (d.cat === "backpack" && s.get("bp") && (d.bpLevel ?? 0) > bpLevelOf(s)) {
    // Bigger pack: the bag contents belong to the player and keep their b-slots.
    const old = toPlain(s.get("bp")!);
    m.ground.remove(m, g.schema.id, rt);
    s.set("bp", cloneItem(it));
    stash(old);
    syncPublic(rt);
    return true;
  }
  // WP-10 (HW §9.9): a resource stack lands in the taker's own lot (pass / ground_gift …), within the load.
  const res = m.resEvents.prepareTake(rt, it, { ground: g });
  if (res) {
    if (res.max <= 0) return false;
    const r = placeItem(rt, res.item, res.max);
    if (r.placed <= 0) return false;
    res.commit(r.placed);
    if (r.placed >= it.qty) m.ground.remove(m, g.schema.id, rt);
    else m.ground.setQty(m, g, it.qty - r.placed, rt);
    syncPublic(rt);
    return true;
  }
  const { placed } = placeItem(rt, it, it.qty);
  if (placed <= 0) return false;
  // GS P-2 (sim/found.ts): the map's own floor is a find; another human's drop is not; one's own drop comes back.
  onFungibleTaken(rt, it.def, placed, g.by === "" ? "game" : g.by === dropKey(rt) ? "own" : "human");
  if (placed >= it.qty) m.ground.remove(m, g.schema.id, rt);
  else m.ground.setQty(m, g, it.qty - placed, rt);
  syncPublic(rt);
  return true;
}

/** Tracked uniques lying on the ground (MatchEndReport.leftOnMap). */
export function groundUniques(m: Match): ItemLike[] {
  const out: ItemLike[] = [];
  for (const g of m.ground.all()) if (isTrackedUnique(g.item)) out.push(g.item);
  return out;
}
