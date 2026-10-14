/**
 * First raid on the game server (rules, ids and copy: @extract/shared first-raid.ts). An entry admitted
 * with JoinTicket.tutorial (the web signs it for a player's first raid ever) runs the quest chain:
 *
 *   spawn     solo: a quiet entry spot near an extract it may use, with a lone low-class marauder in
 *             reach when one has it (spawn.ts pickFirstRaidSpawn); a party drop keeps its drop spot.
 *   crate     a personal starter crate FIRST_RAID.CRATE_AHEAD_PX in front of the raider, toward the map
 *             centre, in line of sight and in the open when it fits (not under a tree crown or a bush;
 *             the marked crates too) (a blue rifle, light ammo, FREE bandages). Done once its search
 *             is open (the open delay passed: containers.ts countSearch). The rifle, once taken into a
 *             weapon slot while the hands hold the free pistol, goes into the hands (onTaken): the
 *             newcomer fights the marauder with it without knowing the weapon keys.
 *   marauder  a target the server picks (the nearest lone low-class marauder within LONE_LOW_REACH_PX,
 *             else the cheapest living one: distance + CROWD_COST_PX per other living NPC within
 *             CROWD_PX + TIER_COST_PX per post tier above 1), kept until it dies, then picked again. Its
 *             position goes out every REFRESH_MS (fog of war hides NPCs from the client), with its
 *             players key (the client pins the marker on it while it draws it).
 *             Done on any NPC kill credited to the raider (death.ts); no marauder left alive on the map
 *             skips this step and the next.
 *   body      the body of that kill. Done once the raider opened a body (its open delay passed, whatever
 *             is taken from it); skipped once that body is emptied by someone else or gone. Its light
 *             rounds fit: the starter crate's stack is short of a full one by a low-class body's rounds
 *             and its bandages merge into the free kit's (FIRST_RAID.STARTER_AMMO / STARTER_BANDAGES).
 *   crates    two personal crates placed when the step starts, MARKED_AT_PX from the raider toward the
 *             nearest allowed extract (within MARKED_MIN_PX–MARKED_MAX_PX, clear of NPCs and of each
 *             other, walkable and reachable from the raider). The first one placed always holds the basic
 *             backpack. Done once every placed one is searched (in any order); none fits: skipped.
 *   extract   the nearest allowed open extract. This raider's extracts are armed from the entry
 *             (SelfState.extractArmAt = the admission clock): the minimum stay is waived for them alone.
 *
 * Personal crates are corpse-like search targets ("fr<rosterIndex>.<k>", ContainerSystem.addPersonalCrate):
 * only the owner sees and opens them, so they are never empty and never fought over. Their uniques are
 * minted outside the room's loot v2 budget (ledger "first_raid", Match.mintFirstRaid) and belong to the raider
 * they were minted for: only that raider's extract lists them (PlayerExitReport.firstRaidFound, created
 * BOUND by the web); dropped and extracted by anyone else they are never created, so a throwaway guest
 * cannot feed rares to another account. The stacks are ordinary, but for the starter crate's FREE
 * bandages (never extracted, like the free kit's). What is left inside at the wipe is left on the map,
 * like any container.
 *
 * The raider gets the chain through SelfState.quest (owner-only, encodeQuest), written only when it
 * changes: at once on progress (a search, a kill), else at most once per REFRESH_MS (a moving target,
 * the nearest extract). Nothing runs without a first raider on the map. No player-like bots: the target
 * is an ordinary map NPC.
 */

import {
  FIRST_RAID,
  ITEM_FLAG,
  PLAYER,
  QUEST_STEPS,
  SOLID,
  TREE_CANOPY_MULT,
  circleIsFree,
  encodeQuest,
  firstRaidCrateId,
  hasLineOfSight,
  markedCrateLoot,
  nearestWalkCell,
  starterCrateLoot,
  walkCellOf,
  type ExitType,
  type Extract,
  type FirstRaidLoot,
  type ItemLike,
  type QuestMark,
  type QuestStep,
} from "@extract/shared";
import { switchSlot } from "./actions.js";
import type { SearchTarget } from "./containers.js";
import { extractIsOpen } from "./extraction.js";
import { makeItem } from "./items.js";
import type { Match } from "./match.js";
import { npcPoints } from "./spawn.js";
import type { PlayerRuntime } from "./types.js";

/** How many of `living` stand within FIRST_RAID.CROWD_PX of `n` (itself not counted). */
function crowdOf(n: PlayerRuntime, living: readonly PlayerRuntime[]): number {
  const r2 = FIRST_RAID.CROWD_PX ** 2;
  let crowd = 0;
  for (const o of living) if (o !== n && (o.pub.x - n.pub.x) ** 2 + (o.pub.y - n.pub.y) ** 2 < r2) crowd++;
  return crowd;
}

/** Crate spot search: angle step around the preferred bearing, and steps each way (all the way round). */
const ANGLE_STEP = 0.3;
const ANGLE_STEPS = 21;
/** A crate keeps this far from map containers (no crate standing in another). */
const CONTAINER_GAP_PX = 64;

/** One first raider's chain (server-only). */
export interface QuestRun {
  rt: PlayerRuntime;
  step: QuestStep;
  /** The starter crate (null when nothing fit in front of the spawn: the step is skipped). */
  starter: SearchTarget | null;
  /** The starter crate's gun went into the hands (or was found in a weapon slot already): onTaken is done. */
  gunInHand: boolean;
  /** Targets this raider searched (open delay passed): personal crates, bodies. */
  searched: Set<SearchTarget>;
  /** The raider searched a body (any: the "body" step teaches looting bodies). */
  searchedBody: boolean;
  /** The latest NPC this raider killed (its body is the "body" mark). */
  kill: PlayerRuntime | null;
  /** The marauder the "marauder" step leads to. */
  target: PlayerRuntime | null;
  body: SearchTarget | null;
  marked: SearchTarget[];
  /** The marked crates were placed (or nothing fit). */
  markedTried: boolean;
  /** Match clock of the next refresh. */
  nextAt: number;
}

export class FirstRaid {
  private readonly runs = new Map<PlayerRuntime, QuestRun>();
  /** Uid → the raider a personal crate's unique was minted for (kept after the raider left). */
  private readonly owners = new Map<string, PlayerRuntime>();

  constructor(private readonly m: Match) {}

  /** The chain of `rt` while it is on the map (tests, logs). */
  runOf(rt: PlayerRuntime): Readonly<QuestRun> | undefined {
    return this.runs.get(rt);
  }

  /** The raider a personal crate's unique `uid` was minted for (Match.finishPlayer), else undefined. */
  ownerOf(uid: string): PlayerRuntime | undefined {
    return this.owners.get(uid);
  }

  /**
   * Match.addHuman: first raider `rt` just landed. Its extracts arm now (the minimum stay is waived for
   * this raider only), the starter crate goes in front of it and the chain starts.
   */
  start(rt: PlayerRuntime): void {
    const m = this.m;
    rt.self.extractArmAt = m.clock;
    const run: QuestRun = {
      rt, step: "crate", starter: null, gunInHand: false, searched: new Set(), searchedBody: false, kill: null, target: null, body: null,
      marked: [], markedTried: false, nextAt: m.clock + FIRST_RAID.REFRESH_MS,
    };
    const spot = this.starterSpot(rt.pub.x, rt.pub.y);
    if (spot) {
      run.starter = m.containers.addPersonalCrate(firstRaidCrateId(rt.rosterIndex, 0), spot.x, spot.y, this.items(starterCrateLoot(), rt), rt, "Starter crate");
    } else {
      console.warn(`[first-raid ${m.state.matchId}] no room for a starter crate at ${Math.round(rt.pub.x)},${Math.round(rt.pub.y)}`);
    }
    this.runs.set(rt, run);
    this.update(run);
  }

  /** Match.step: refresh every chain once per REFRESH_MS (a moving target, the nearest extract). */
  step(): void {
    if (this.runs.size === 0) return;
    const clock = this.m.clock;
    for (const run of this.runs.values()) {
      if (clock < run.nextAt) continue;
      run.nextAt = clock + FIRST_RAID.REFRESH_MS;
      this.update(run);
    }
  }

  /** ContainerSystem.countSearch: `rt` searched `t` (its open delay passed). */
  onSearched(rt: PlayerRuntime, t: SearchTarget): void {
    const run = this.runs.get(rt);
    if (!run) return;
    run.searched.add(t);
    if (t.kind === "corpse") run.searchedBody = true;
    this.update(run);
  }

  /**
   * containers.ts afterTake: `rt` took from `t`. The first time the starter crate's gun sits in a
   * weapon slot, it goes into the hands when they hold the free pistol (or nothing).
   */
  onTaken(rt: PlayerRuntime, t: SearchTarget): void {
    const run = this.runs.get(rt);
    if (!run || run.gunInHand || t !== run.starter) return;
    const uid = t.items[0]?.uid;
    const s = rt.self.slots;
    const key = (["w1", "w2"] as const).find((k) => uid && s.get(k)?.uid === uid);
    if (!key) return;
    run.gunInHand = true;
    const held = s.get(rt.self.active);
    if (key !== rt.self.active && (!held || held.flags & ITEM_FLAG.FREE)) switchSlot(rt, key, this.m);
  }

  /** death.ts (after the body exists): `killer` was credited with the death of NPC `victim`. */
  onNpcKill(killer: PlayerRuntime, victim: PlayerRuntime): void {
    const run = this.runs.get(killer);
    if (!run) return;
    run.kill = victim;
    this.update(run);
  }

  /**
   * Match.finishPlayer: the raider left the map. The chain ends; returns the QUEST_STEPS index of the
   * step it was on (PlayerExitReport.firstRaid), undefined for anyone not on the chain.
   */
  onLeave(rt: PlayerRuntime, exit: ExitType): number | undefined {
    const run = this.runs.get(rt);
    if (!run) return undefined;
    this.runs.delete(rt);
    const at = QUEST_STEPS.indexOf(run.step);
    if (exit === "extract") {
      run.step = "done";
      this.write(run);
    }
    return at;
  }

  private update(run: QuestRun): void {
    this.advance(run);
    this.write(run);
  }

  /** Pass every step whose condition holds (module comment), in order. */
  private advance(run: QuestRun): void {
    const m = this.m;
    for (let guard = 0; guard < QUEST_STEPS.length; guard++) {
      switch (run.step) {
        case "crate":
          if (run.starter && !run.searched.has(run.starter)) return;
          run.step = "marauder";
          break;
        case "marauder":
          if (run.kill) {
            run.body = m.containers.corpseOf(run.kill.rosterIndex) ?? null;
            run.target = null;
            run.step = "body";
            break;
          }
          if (run.target?.pub.alive) return;
          run.target = this.pickTarget(run.rt);
          if (run.target) return;
          // No marauder left alive on the map: nothing to take down, no body to search.
          run.step = "crates";
          break;
        case "body": {
          const b = run.body;
          if (!run.searchedBody && b && !b.emptied && m.containers.targets.get(b.key) === b) return;
          run.step = "crates";
          break;
        }
        case "crates":
          if (!run.markedTried) {
            run.markedTried = true;
            run.marked = this.placeMarked(run.rt);
          }
          if (run.marked.some((t) => !run.searched.has(t))) return;
          run.step = "extract";
          break;
        default:
          return;
      }
    }
  }

  /** SelfState.quest of `run` (written only when it changed). */
  private write(run: QuestRun): void {
    const s = encodeQuest({ step: run.step, marks: this.marks(run) });
    if (run.rt.self.quest !== s) run.rt.self.quest = s;
  }

  /** The marks of the current step: exact for crates, bodies and extracts, rounded for a moving marauder. */
  private marks(run: QuestRun): QuestMark[] {
    const at = (p: { x: number; y: number }, done = false): QuestMark => ({ x: Math.round(p.x), y: Math.round(p.y), done });
    switch (run.step) {
      case "crate":
        return run.starter ? [at(run.starter)] : [];
      case "marauder": {
        const t = run.target;
        if (!t) return [];
        const q = FIRST_RAID.POS_QUANT_PX;
        // Its players key too: a client that draws it pins the marker on its sprite (QuestMark.id).
        return [{ x: Math.round(t.pub.x / q) * q, y: Math.round(t.pub.y / q) * q, done: false, id: t.id }];
      }
      case "body":
        return run.body ? [at(run.body)] : [];
      case "crates":
        return run.marked.map((t) => at(t, run.searched.has(t)));
      case "extract": {
        const e = this.nearestExtract(run.rt);
        return e ? [at(e)] : [];
      }
      default:
        return [];
    }
  }

  /**
   * The marauder the chain leads to (module comment), or null when none is alive: the nearest lone
   * low-class one in reach (a pistol or a shotgun, 50 HP: the fight a newcomer with a blue rifle wins),
   * else the cheapest by distance, company and tier.
   */
  private pickTarget(rt: PlayerRuntime): PlayerRuntime | null {
    return this.loneLowNear(rt.pub.x, rt.pub.y) ?? this.cheapestMarauder(rt);
  }

  /**
   * The nearest lone low-class marauder (no other living NPC within CROWD_PX) within
   * LONE_LOW_REACH_PX of (x, y), or null. spawn.ts pickFirstRaidSpawn prefers entry spots that have
   * one: from the rest (E2E 12.10: the north-east corner, the low posts 380+ m off) the chain led a
   * newcomer to a mid-class SMG marauder next to a rifle pair.
   */
  loneLowNear(x: number, y: number): PlayerRuntime | null {
    const living = this.livingNpcs();
    let lone: PlayerRuntime | null = null;
    let loneD: number = FIRST_RAID.LONE_LOW_REACH_PX;
    for (const sq of this.m.npcs.squads) {
      if (sq.type !== "marauder" || sq.retired) continue;
      for (const n of sq.members) {
        if (!n.pub.alive || this.m.npcs.info(n)?.cls !== "low") continue;
        const d = Math.hypot(n.pub.x - x, n.pub.y - y);
        if (d <= loneD && crowdOf(n, living) === 0) {
          loneD = d;
          lone = n;
        }
      }
    }
    return lone;
  }

  /** The cheapest living marauder for `rt`: distance + CROWD_COST_PX per neighbour + TIER_COST_PX per post tier above 1. */
  private cheapestMarauder(rt: PlayerRuntime): PlayerRuntime | null {
    const living = this.livingNpcs();
    let best: PlayerRuntime | null = null;
    let bestCost = Infinity;
    for (const sq of this.m.npcs.squads) {
      if (sq.type !== "marauder" || sq.retired) continue;
      const tierCost = Math.max(0, (sq.post?.tier ?? 1) - 1) * FIRST_RAID.TIER_COST_PX;
      for (const n of sq.members) {
        if (!n.pub.alive) continue;
        const cost = Math.hypot(n.pub.x - rt.pub.x, n.pub.y - rt.pub.y) + crowdOf(n, living) * FIRST_RAID.CROWD_COST_PX + tierCost;
        if (cost < bestCost) {
          bestCost = cost;
          best = n;
        }
      }
    }
    return best;
  }

  /** Every living NPC: company for a marauder (guards and bosses too). */
  private livingNpcs(): PlayerRuntime[] {
    const out: PlayerRuntime[] = [];
    for (const sq of this.m.npcs.squads) {
      if (sq.retired) continue;
      for (const n of sq.members) if (n.pub.alive) out.push(n);
    }
    return out;
  }

  /** The nearest extract `rt` may use that is open now (else the nearest it may use at all), or null. */
  private nearestExtract(rt: PlayerRuntime): Extract | null {
    const m = this.m;
    const p = rt.pub;
    let best: Extract | null = null;
    let bestD = Infinity;
    let any: Extract | null = null;
    let anyD = Infinity;
    for (const e of m.state.extracts.values()) {
      // Its side's extracts only (extractMask); the arm is the entry clock for a first raider anyway.
      const bit = m.extractBit.get(e.id);
      if (bit !== undefined && (rt.self.extractMask & (1 << bit)) === 0) continue;
      const d = (e.x - p.x) ** 2 + (e.y - p.y) ** 2;
      if (d < anyD) {
        anyD = d;
        any = e;
      }
      if (extractIsOpen(e, m.clock) && d < bestD) {
        bestD = d;
        best = e;
      }
    }
    return best ?? any;
  }

  /** Minted uniques (ledger "first_raid", owned by `owner`) then the fungible stacks of a crate's loot. */
  private items(loot: FirstRaidLoot, owner: PlayerRuntime): ItemLike[] {
    const uniques = loot.uniques.map((u) => {
      const it = this.m.mintFirstRaid(u);
      this.owners.set(it.uid, owner);
      return it;
    });
    return [...uniques, ...loot.fungibles.map((f) => makeItem(f.def, { qty: f.qty, flags: f.free ? ITEM_FLAG.FREE : 0 }))];
  }

  // ---------------------------------------------------------------- crate spots

  /** In front of the spawn (toward the map centre), CRATE_AHEAD_PX away, in line of sight of the spawn. */
  private starterSpot(x: number, y: number): { x: number; y: number } | null {
    const m = this.m;
    const a = Math.atan2(m.map.height / 2 - y, m.map.width / 2 - x);
    const d = FIRST_RAID.CRATE_AHEAD_PX;
    const near = PLAYER.RADIUS + FIRST_RAID.CRATE_RADIUS + 24;
    return this.findSpotInView({ x, y }, a, [d, d - 30, d + 30, d - 50, d + 60], this.compAt(x, y), (cx, cy) =>
      Math.hypot(cx - x, cy - y) >= near && hasLineOfSight(m.idx, x, y, cx, cy, SOLID.MOVE));
  }

  /**
   * The marked crates of `rt` (module comment): toward the nearest allowed extract (else the map
   * centre), the first one placed holds the backpack.
   */
  private placeMarked(rt: PlayerRuntime): SearchTarget[] {
    const m = this.m;
    const p = { x: rt.pub.x, y: rt.pub.y };
    const goal = this.nearestExtract(rt) ?? { x: m.map.width / 2, y: m.map.height / 2 };
    const base = Math.hypot(goal.x - p.x, goal.y - p.y) < 1 ? 0 : Math.atan2(goal.y - p.y, goal.x - p.x);
    const comp = this.compAt(p.x, p.y);
    const npcs = npcPoints(m);
    const clear2 = FIRST_RAID.MARKED_NPC_CLEAR_PX ** 2;
    const out: SearchTarget[] = [];
    const taken: Array<{ x: number; y: number }> = [];
    FIRST_RAID.MARKED_AT_PX.forEach((want, i) => {
      const spot = this.findSpotInView(p, base + (i === 0 ? -0.35 : 0.35), [want, want - 150, want + 150, want - 300, want + 250], comp, (x, y) => {
        const d = Math.hypot(x - p.x, y - p.y);
        if (d < FIRST_RAID.MARKED_MIN_PX || d > FIRST_RAID.MARKED_MAX_PX) return false;
        if (taken.some((q) => Math.hypot(q.x - x, q.y - y) < FIRST_RAID.MARKED_GAP_PX)) return false;
        return npcs.every((q) => (q.x - x) ** 2 + (q.y - y) ** 2 >= clear2);
      });
      if (!spot) return;
      taken.push(spot);
      const k = (out.length + 1) as 1 | 2;
      out.push(m.containers.addPersonalCrate(firstRaidCrateId(rt.rosterIndex, k), spot.x, spot.y, this.items(markedCrateLoot(k), rt), rt, "Marked crate"));
    });
    if (out.length === 0) console.warn(`[first-raid ${m.state.matchId}] no room for marked crates near ${Math.round(p.x)},${Math.round(p.y)}`);
    return out;
  }

  /**
   * findSpot, preferring a spot in the open: a crate under a tree crown or a bush is drawn under the
   * leaves (the canopy fades only over map containers), so the newcomer would see a red ring on a tree.
   * Only when no open spot fits does it take one under the canopy.
   */
  private findSpotInView(
    from: { x: number; y: number },
    angle: number,
    dists: readonly number[],
    comp: number,
    ok: (x: number, y: number) => boolean,
  ): { x: number; y: number } | null {
    return this.findSpot(from, angle, dists, comp, (x, y) => ok(x, y) && !this.underCanopy(x, y)) ?? this.findSpot(from, angle, dists, comp, ok);
  }

  /** A crate at (x, y) would be (partly) under a tree crown (TREE_CANOPY_MULT × the trunk) or a bush. */
  private underCanopy(x: number, y: number): boolean {
    const r = FIRST_RAID.CRATE_RADIUS;
    const map = this.m.map;
    for (const c of map.circles) {
      if (c.k !== "tree") continue;
      const reach = c.r * TREE_CANOPY_MULT + r;
      if ((c.x - x) ** 2 + (c.y - y) ** 2 < reach * reach) return true;
    }
    for (const b of map.bushes) {
      const reach = b.r + r;
      if ((b.x - x) ** 2 + (b.y - y) ** 2 < reach * reach) return true;
    }
    return false;
  }

  /**
   * The first free crate spot around `from`: every distance at the bearing `angle`, then at ± k · ANGLE_STEP
   * around it (all the way round), that crateSpotOk and `ok` accept. Rounded to whole px.
   */
  private findSpot(
    from: { x: number; y: number },
    angle: number,
    dists: readonly number[],
    comp: number,
    ok: (x: number, y: number) => boolean,
  ): { x: number; y: number } | null {
    for (let j = 0; j <= ANGLE_STEPS; j++) {
      const a = angle + (j % 2 === 1 ? 1 : -1) * Math.ceil(j / 2) * ANGLE_STEP;
      for (const d of dists) {
        const x = Math.round(from.x + Math.cos(a) * d);
        const y = Math.round(from.y + Math.sin(a) * d);
        if (this.crateSpotOk(x, y, comp) && ok(x, y)) return { x, y };
      }
    }
    return null;
  }

  /**
   * A crate may stand at (x, y): on the map, a free walk cell of walk component `comp` (reachable from
   * the raider; -1 = any), FIRST_RAID.CRATE_RADIUS clear of every solid, outside every locked room and
   * CONTAINER_GAP_PX from every map container.
   */
  private crateSpotOk(x: number, y: number, comp: number): boolean {
    const m = this.m;
    const r = FIRST_RAID.CRATE_RADIUS;
    const margin = r + 32;
    if (x < margin || y < margin || x > m.map.width - margin || y > m.map.height - margin) return false;
    const g = m.mapRt.walk;
    const cell = walkCellOf(g, x, y);
    if (g.blocked[cell]) return false;
    if (comp >= 0 && this.compOf(cell) !== comp) return false;
    if (!circleIsFree(m.idx, x, y, r)) return false;
    for (const l of m.objectives.locks) {
      const q = l.room;
      if (x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h) return false;
    }
    const gap2 = CONTAINER_GAP_PX ** 2;
    for (const c of m.map.containers) if ((c.x - x) ** 2 + (c.y - y) ** 2 < gap2) return false;
    return true;
  }

  /** Walk component at (x, y) (its nearest free walk cell), -1 when unknown. */
  private compAt(x: number, y: number): number {
    const cell = nearestWalkCell(this.m.mapRt.walk, x, y, 96);
    return cell < 0 ? -1 : this.compOf(cell);
  }

  private compOf(cell: number): number {
    const rg = this.m.mapRt.regions;
    const r = rg.region[cell] ?? -1;
    return r < 0 ? -1 : (rg.comp[r] ?? -1);
  }
}
