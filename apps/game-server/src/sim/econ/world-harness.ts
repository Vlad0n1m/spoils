/**
 * Loot-yield harness, WORLD v6 world mode (spec §8.4, addendum A2): one 45-minute shard-cycle of the
 * persistent world on the real sim core (Match world mode: cycle clock, addHuman, the room's loot v2
 * budget — credits, placement, airdrops, the boss bag, field finds (sim/mint.ts) — event boss with the
 * HP reset, marauder respawns, A6 ground / corpse expiry, the wipe)
 * with scripted humans (human.ts) dropping in and out. There are no player-bots: every runtime is a
 * scripted human or an NPC the match spawns itself.
 *
 *   T=apps/game-server/node_modules/.bin/tsx; B=apps/game-server/src/sim/econ/loot-yield.bench.ts
 *   nice -n 10 $T $B --world [--cycles 4] [--users 36] [--seed0 1] [--boss foreman,commander,warden,foreman]
 *        [--enter-at 0,10,20,30] [--probe-strats full,poi] [--taggers 3] [--mint-mult 1] [--tag T] [--out DIR]
 *
 * At most 4 shard-cycles per run (addendum A2: the owner's laptop). The wall clock is injected and
 * advanced in lockstep with the server ticks, so a 45-minute cycle runs as fast as the CPU allows.
 *
 * Arrivals: `users` distinct users make a first entry, 35 % uniformly in minutes 0:20–5:00 and the rest
 * in 5:00–35:00 (entry closes at 35:00); after a death 40 % and after an extract 20 % come back 1–3 min
 * later (≤ WORLD.MAX_ENTRIES_PER_CYCLE entries, only while entry is open) — after a death on the free kit
 * (the kit stayed in the body; `--fresh-kit` gives every re-entry a fresh kit). A full map (WORLD.CAPACITY
 * humans on it) turns the arrival away as `world_full`. Probes (`--enter-at`) are fixed-strategy
 * entries at fixed minutes for the late-joiner curve; taggers (`--taggers`) are free-kit "tags"
 * entries in minutes 25–33 that only search other humans' bodies (tag CR per late free-kit entry).
 *
 * Loot v2 (WP-3): the web releases nothing; the room mints from its own budget. The web side the
 * harness mirrors (mint-mirror.ts MdBook, KEEP IN SYNC with apps/web lib/economy/daily.ts mintMd) is the
 * regulator's M/D: RV of budget mints extracted / RV of tradable rows destroyed.
 *
 * Per entry the record carries the entry minute, the exit, CR (junk, D22 tag CR, consumables found /
 * used / net), finds extracted by class, kills by NPC role (respawned marauders apart) and the XP of the
 * exit (xpForExit, no daily state: grindToday 0, no first-extract bonus). Per shard: the budget account
 * (B, spent, minted, legendary, overflow), M/D, the boss event (attempts, reached, killed, HP resets,
 * bag), respawns, A6 expiry and how the surviving uniques of dead humans ended (looted by another human
 * / expired / left).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTAINER_STATE,
  DOG_TAG,
  ITEM_FLAG,
  NPC_ROLE,
  SERVER_TICK_MS,
  INCOME_TARGETS,
  STAKE,
  STEPPE_BUDGET,
  WORLD,
  cycleEnvSeed,
  worldCycleOf,
  dogTagCr,
  itemDef,
  junkSellCr,
  mulberry32,
  uniqueTierScore,
  xpForExit,
  type BossKind,
  type LoadoutSnapshot,
  type MintSummary,
  type PlayerExitReport,
  type XpLine,
} from "@extract/shared";
import { Match } from "../match.js";
import type { PlayerRuntime } from "../types.js";
import { DEFAULT_STANCE, HumanAgent, consumableUnitCr, type PvpStance, type Strategy } from "./human.js";
import {
  ZERO_CONS,
  addConsumable,
  round2,
  starterLoadout,
  stat,
  withUidPrefix,
  isBoundUid,
  type Consumables,
  type Kit,
  type Stat,
} from "./loot-yield.bench.js";
import { MdBook, fromRaidDur, rvValue } from "./mint-mirror.js";

/** Hard cap of shard-cycles per run (addendum A2). */
export const WORLD_MAX_CYCLES = 4;

export interface WorldShardOptions {
  seed: number;
  /** Cycle number (default 2000 + seed; the wall clock starts at its cycle start). */
  cycleId?: number;
  /** The event boss of this cycle (bossEventOf on the real schedule; the harness may force one). */
  bossEvent: BossKind | null;
  /** In-raid objectives (locked rooms, cracking, caches); default on like a real world map. */
  objectives?: boolean;
  /** Distinct users making a first entry over the entry window (default 36). */
  users?: number;
  /** Share of first entries in minutes 0:20–5:00 (default 0.35). */
  earlyShare?: number;
  /** Re-entry chance after a death / an extract (defaults 0.4 / 0.2). */
  reenterDead?: number;
  reenterExtract?: number;
  /** Strategy / kit mix of the background users. */
  mix?: ReadonlyArray<{ key: Strategy; w: number }>;
  kitMix?: ReadonlyArray<{ key: Kit; w: number }>;
  /** Share of non-rat, non-full humans that hunt other humans (default 0.25). */
  huntShare?: number;
  /** Fixed-strategy entries at fixed minutes (late-joiner curve). */
  probes?: ReadonlyArray<{ atMin: number; strategy: Strategy; kit: Kit }>;
  /** Free-kit "tags" entries, uniform in [fromMin, toMin]. */
  taggers?: { n: number; fromMin: number; toMin: number };
  /** The regulator's mint_mult for the room (raids/open; default 1). */
  mintMult?: number;
  /**
   * Every re-entry brings a fresh copy of the user's kit (the harness before 14.10). Default off: a user who died
   * comes back on the free kit — their kit is in their body (broken, looted or left) and a real player has no
   * second one in the stash this cycle — while one who extracted comes back with the kit they carried out.
   * With fresh kits each death re-buys a tradable kit, so D per hour (and the cycle's M/D) runs ~3.5× the
   * §10.13 norm (HW §10.17).
   */
  freshKitOnReentry?: boolean;
  /** Progress lines (default none). */
  log?: (line: string) => void;
}

export interface WorldEntryRecord {
  seed: number;
  cycle: number;
  entryId: string;
  userId: string;
  /** 1 = the user's first entry this cycle. */
  n: number;
  strategy: Strategy;
  stance: PvpStance;
  kit: Kit;
  role: "background" | "probe" | "tagger";
  enterMin: number;
  /** Probe minute (probes only), else -1. */
  probeMin: number;
  exit: string;
  /** boss | guard | marauder | human | env ("" = not killed). */
  killedBy: string;
  onMapMin: number;
  /** Humans on the map when this entry was admitted (itself excluded). */
  humansAtEntry: number;
  /** Match.mintTargetCount() at admission. */
  targetsAtEntry: number;
  /** Static containers already opened (not untouched) at admission, of the map's total. */
  openedAtEntry: number;
  /** Boss strategy on a boss map: admitted while the event boss was alive (one attempt). */
  attempt: boolean;
  riskUnits: number;
  maxTier: number;
  /** Junk CR (dog tags excluded) at autosell 1, before / after the free-kit × FREE_KIT.AUTOSELL_MULT. */
  junkCr: number;
  junkPaidCr: number;
  /** Dog tags extracted and their CR under D22 (full only for the killer, else × NON_KILLER_MULT). */
  tags: number;
  tagCr: number;
  /** Consumables (CR-eq, non-FREE): found / used by the agent, extracted − brought. */
  consFoundCr: number;
  consUsedCr: number;
  consNetCr: number;
  /** junkPaidCr + tagCr + consNetCr. */
  crTotal: number;
  /** Containers opened (agent) and the server count that pays XP (open delay passed, once per user). */
  containers: number;
  containersXp: number;
  corpsesSearched: number;
  kills: { human: number; boss: number; guard: number; marauder: number; respawned: number };
  /** Loot v2 finds this entry extracted: budget mints by class, Worn field finds. */
  mint: { tradable: number; worn: number; field: number };
  /** Uniques extracted that were not this entry's own, by origin. */
  gained: { mint: number; field: number; corpse: number; other: number; top: number };
  /** Boss strategy: reached the event boss's spot / killed it. */
  hunt: { reached: boolean; killed: boolean };
  xp: number;
  xpLines: XpLine[];
  leaveReason: string;
}

export interface WorldShardResult {
  seed: number;
  cycle: number;
  bossEvent: BossKind | null;
  wallMs: number;
  entries: number;
  users: number;
  /** Arrivals turned away: map full / the user's entry cap. */
  worldFull: number;
  entryLimit: number;
  maxHumans: number;
  exits: Record<string, number>;
  /** The room's budget account at the wipe and the regulator's M / D of this room. */
  mint: MintSummary & {
    credits: number;
    /** RV cents of budget mints extracted (M) and of tradable rows destroyed (D); md = M / D. */
    mRv: number;
    dRv: number;
    md: number | null;
    extracted: { tradable: number; worn: number; field: number };
    destroyedRows: number;
    /** Fate of every budget mint (last life). */
    fate: Record<string, number>;
  };
  boss: {
    kind: BossKind | null;
    attempts: number;
    reached: number;
    killedAtMin: number;
    /** human | npc | "" (alive at the wipe). */
    killedBy: string;
    resets: number;
    /** Budget uniques found in the event boss's body (its bag). */
    bag: number;
    bagFate: Record<string, number>;
  };
  respawn: { squads: number; npcs: number; killedByHumans: number; consumablesCr: number };
  expiry: {
    /** A6: uniques that vanished with bodies / ground drops (loot v2: destroyed): count, top tier, RV cents × dur. */
    expired: number;
    expiredTop: number;
    expiredRv: number;
  };
  /** Uniques that survived on dead humans' bodies, by final fate. */
  corpseUniques: Record<string, number>;
  /** Human deaths on the map. */
  humanDeaths: number;
  /** Map age once a minute: static containers opened (any) / emptied, T3+T4 opened, of `containers`. */
  mapAge: Array<{ min: number; opened: number; emptied: number; t34Opened: number; humans: number }>;
  containers: number;
  t34Containers: number;
}

interface User {
  id: string;
  strategy: Strategy;
  kit: Kit;
  stance: PvpStance;
  level: number;
  entries: number;
}

interface Live {
  rec: WorldEntryRecord;
  user: User;
  rt: PlayerRuntime;
  agent: HumanAgent;
  ownUids: Set<string>;
  brought: Consumables;
}

const MIN = 60_000;
const bucketOf = (min: number) => String(Math.max(0, Math.min(30, Math.floor(min / 5) * 5)));

function drawMix<T extends string>(mix: ReadonlyArray<{ key: T; w: number }>, rng: () => number): T {
  const total = mix.reduce((a, e) => a + e.w, 0);
  let roll = rng() * total;
  for (const e of mix) {
    roll -= e.w;
    if (roll <= 0) return e.key;
  }
  return mix[mix.length - 1]!.key;
}

/** One shard-cycle of the world with scripted humans dropping in (see the header). */
export function runWorldShard(o: WorldShardOptions): { result: WorldShardResult; entries: WorldEntryRecord[] } {
  const t0 = performance.now();
  const cycle = o.cycleId ?? 2000 + o.seed;
  // The map opens at the previous cycle's entry close (clock 0) and wipes MAP_MS later.
  const startAt = worldCycleOf(cycle).startAt;
  const entryCloseMs = WORLD.MAP_MS - WORLD.ENTRY_CLOSE_MS;
  const rng = mulberry32((o.seed * 0x9e3779b1) >>> 0);
  const matchSeed = Math.floor(rng() * 2 ** 32) >>> 0;
  const lootSeed = Math.floor(rng() * 2 ** 32) >>> 0;
  const wall = { t: startAt };
  let uidSeq = 0;
  const m = new Match({
    roster: [],
    rng: mulberry32((matchSeed ^ 0x2026) >>> 0),
    mapSeed: matchSeed,
    lootSeed,
    mapId: "steppe",
    mode: "live",
    newUid: () => `w${o.seed}-${uidSeq++}`,
    now: () => wall.t,
    envSeed: cycleEnvSeed(cycle),
    world: { cycleId: cycle, shard: 0, cycleStartsAt: startAt, entryCloseMs, bossEvent: o.bossEvent },
    objectives: o.objectives ?? true,
    mint: true,
  });
  m.configureLoot({ mintMult: o.mintMult ?? 1, legendaryToken: null });

  // ---- the regulator's M / D (mint-mirror.ts): bench loadout items are tradable rows unless bound.
  const loadoutUids = new Set<string>();
  const md = new MdBook((uid) => loadoutUids.has(uid) && !isBoundUid(uid));

  // ---- users and arrivals
  const mix = o.mix ?? [{ key: "rat", w: 0.3 }, { key: "poi", w: 0.4 }, { key: "boss", w: o.bossEvent ? 0.15 : 0 }, { key: "full", w: 0.15 }];
  const kitMix = o.kitMix ?? [{ key: "starter", w: 3 }, { key: "free", w: 1 }, { key: "hunter", w: 1 }];
  const usable = mix.filter((e) => e.w > 0);
  const arng = mulberry32((o.seed ^ 0x10bb7) >>> 0);
  const users: User[] = [];
  const newUser = (strategy: Strategy, kit: Kit, stance?: PvpStance): User => {
    const u: User = {
      id: `ws${o.seed}-u${users.length}`, strategy, kit, stance: stance ?? DEFAULT_STANCE[strategy],
      level: kit === "hunter" ? 5 : kit === "starter" ? 3 : 1 /* "pistol": a new kit buyer */, entries: 0,
    };
    users.push(u);
    return u;
  };
  type Arrival = { at: number; user: User; role: WorldEntryRecord["role"]; probeMin: number };
  const queue: Arrival[] = [];
  const open = 0;
  const nUsers = o.users ?? 36;
  for (let i = 0; i < nUsers; i++) {
    const strategy = drawMix(usable, arng);
    const kit = strategy === "npcfarm" ? "free" : drawMix(kitMix, arng);
    const hunts = strategy !== "rat" && strategy !== "full" && arng() < (o.huntShare ?? 0.25);
    const early = arng() < (o.earlyShare ?? 0.35);
    const at = early ? open + arng() * (5 * MIN - open) : 5 * MIN + arng() * (entryCloseMs - 5 * MIN - 1000);
    queue.push({ at, user: newUser(strategy, kit, hunts ? "hunt" : undefined), role: "background", probeMin: -1 });
  }
  for (const p of o.probes ?? []) {
    queue.push({ at: Math.max(open, Math.min(entryCloseMs - 1000, p.atMin * MIN)), user: newUser(p.strategy, p.kit), role: "probe", probeMin: p.atMin });
  }
  if (o.taggers) {
    for (let i = 0; i < o.taggers.n; i++) {
      const at = (o.taggers.fromMin + arng() * (o.taggers.toMin - o.taggers.fromMin)) * MIN;
      queue.push({ at: Math.min(entryCloseMs - 1000, at), user: newUser("tags", "free"), role: "tagger", probeMin: -1 });
    }
  }
  const sortQueue = () => queue.sort((a, b) => a.at - b.at);
  sortQueue();

  // ---- bookkeeping
  const lives: Live[] = [];
  const byRoster = new Map<number, Live>();
  const records: WorldEntryRecord[] = [];
  const res: WorldShardResult = {
    seed: o.seed, cycle, bossEvent: o.bossEvent, wallMs: 0, entries: 0, users: 0, worldFull: 0, entryLimit: 0, maxHumans: 0, exits: {},
    mint: {
      budget: 0, spent: 0, minted: 0, legendary: 0, credits: 0, mRv: 0, dRv: 0, md: null,
      extracted: { tradable: 0, worn: 0, field: 0 }, destroyedRows: 0, fate: {},
    },
    boss: { kind: o.bossEvent, attempts: 0, reached: 0, killedAtMin: -1, killedBy: "", resets: 0, bag: 0, bagFate: {} },
    respawn: { squads: 0, npcs: 0, killedByHumans: 0, consumablesCr: 0 },
    expiry: { expired: 0, expiredTop: 0, expiredRv: 0 },
    corpseUniques: {}, humanDeaths: 0, mapAge: [],
    containers: m.map.containers.length, t34Containers: m.map.containers.filter((c) => c.tier >= 3).length,
  };
  /** uid → fate of its last life ("extracted:<entryId>", "broken", "mia", "destroyed", "left", "expired"). */
  const fate = new Map<string, string>();
  const corpseUids = new Set<string>();
  const seenCorpses = new Set<string>();
  const respawned = new Set<PlayerRuntime>();
  const seenSquads = new Set<object>();
  let bossPrevHp = -1;
  const bagUids = new Set<string>();
  const usedUsers = new Set<string>();

  const mapAgeNow = () => {
    let opened = 0, emptied = 0, t34Opened = 0;
    m.map.containers.forEach((c, i) => {
      const st = m.containers.stateOf(i);
      if (st === CONTAINER_STATE.UNTOUCHED) return;
      opened++;
      if (st === CONTAINER_STATE.EMPTIED) emptied++;
      if (c.tier >= 3) t34Opened++;
    });
    return { opened, emptied, t34Opened };
  };

  const admit = (a: Arrival): void => {
    const u = a.user;
    if (m.ended || m.clock >= entryCloseMs) return;
    const cur = m.currentOf(u.id);
    if (cur?.pub.alive) return;
    if (u.entries >= WORLD.MAX_ENTRIES_PER_CYCLE) {
      res.entryLimit++;
      return;
    }
    if (m.humansOnMap() >= WORLD.CAPACITY || m.allRuntimes().length >= WORLD.MAX_RUNTIMES_PER_SHARD - WORLD.RUNTIME_HEADROOM) {
      res.worldFull++;
      return;
    }
    u.entries++;
    const entryId = `${u.id}-e${u.entries}`;
    const snapshot: LoadoutSnapshot | null = u.kit === "free" ? null : withUidPrefix(starterLoadout(u.id, u.kit), `${entryId}:`);
    if (snapshot) snapshot.level = u.level;
    // Stake items (HW §10.2: unbound, durability ≥ STAKE.MIN_DUR) — the record's riskUnits / maxTier.
    const risky = (snapshot?.entries ?? []).filter((e) => e.uid && !isBoundUid(e.uid) && fromRaidDur(e.def, e.dur) >= STAKE.MIN_DUR * 100);
    const risk = risky.length;
    const entryTier = risky.reduce((t, e) => Math.max(t, uniqueTierScore(e.def, e.rarity)), 0);
    for (const e of snapshot?.entries ?? []) if (e.uid) loadoutUids.add(e.uid);
    const humansAtEntry = m.humansOnMap();
    const targets = m.mintTargetCount();
    const age = mapAgeNow();
    const rt = m.addHuman({
      entryId, userId: u.id, nickname: u.id.toUpperCase(), loadoutId: snapshot?.loadoutId ?? "", guest: false, level: u.level, snapshot,
    });
    m.attachHuman(u.id, `s-${entryId}`);
    const agent = new HumanAgent(m, rt, {
      strategy: u.strategy,
      rng: mulberry32((o.seed ^ 0x4a3a ^ Math.imul(rt.rosterIndex, 0x2c1b3c6d)) >>> 0),
      bossTarget: u.strategy === "boss" ? (o.bossEvent ?? "nearest") : undefined,
      stance: u.stance,
    });
    const brought = ZERO_CONS();
    for (const e of snapshot?.entries ?? []) if (!e.uid) addConsumable(brought, e.def, e.qty);
    const rec: WorldEntryRecord = {
      seed: o.seed, cycle, entryId, userId: u.id, n: u.entries, strategy: u.strategy, stance: agent.stance, kit: u.kit, role: a.role,
      enterMin: round2(m.clock / MIN), probeMin: a.probeMin, exit: "", killedBy: "", onMapMin: 0, humansAtEntry, targetsAtEntry: targets,
      openedAtEntry: age.opened, attempt: u.strategy === "boss" && !!o.bossEvent && m.bossAlive(),
      riskUnits: risk, maxTier: entryTier, junkCr: 0, junkPaidCr: 0, tags: 0, tagCr: 0, consFoundCr: 0, consUsedCr: 0, consNetCr: 0, crTotal: 0,
      containers: 0, containersXp: 0, corpsesSearched: 0, kills: { human: 0, boss: 0, guard: 0, marauder: 0, respawned: 0 },
      mint: { tradable: 0, worn: 0, field: 0 }, gained: { mint: 0, field: 0, corpse: 0, other: 0, top: 0 },
      hunt: { reached: false, killed: false }, xp: 0, xpLines: [], leaveReason: "",
    };
    const live: Live = { rec, user: u, rt, agent, ownUids: new Set((snapshot?.entries ?? []).map((e) => e.uid).filter(Boolean)), brought };
    lives.push(live);
    byRoster.set(rt.rosterIndex, live);
    records.push(rec);
    usedUsers.add(u.id);
    res.entries++;
    if (rec.attempt) res.boss.attempts++;
    o.log?.(`  [${(m.clock / MIN).toFixed(1)}m] enter ${entryId} ${u.strategy}/${u.kit} humans ${humansAtEntry} targets ${targets} budget ${m.mint.budget().toFixed(2)}`);
  };

  const finalize = (l: Live, rep: PlayerExitReport): void => {
    const r = l.rec;
    if (r.exit) return;
    const u = l.user;
    r.exit = rep.exit;
    r.onMapMin = round2((rep.atMs - (rep.enteredAtMs ?? 0)) / MIN);
    res.exits[rep.exit] = (res.exits[rep.exit] ?? 0) + 1;
    const tagsOut = rep.extracted.filter((s) => s.def === "junk_dogtag");
    const junkOut = rep.extracted.filter((s) => s.def !== "junk_dogtag");
    r.junkCr = junkSellCr(junkOut, 1).total;
    r.junkPaidCr = Math.floor(r.junkCr * (u.kit === "free" ? 0.5 : 1));
    r.tags = tagsOut.reduce((a, s) => a + s.qty, 0);
    r.tagCr = Math.floor(tagsOut.reduce((a, s) => a + dogTagCr(s.lvl ?? 0) * s.qty * (s.by === u.id ? 1 : DOG_TAG.NON_KILLER_MULT), 0));
    const out = ZERO_CONS();
    for (const s of rep.extracted) if (!itemDef(s.def)?.unique) addConsumable(out, s.def, s.qty);
    r.consFoundCr = Math.round(l.agent.log.consFoundCr);
    r.consUsedCr = Math.round(l.agent.log.consUsedCr);
    r.consNetCr = Math.round(out.cr - l.brought.cr);
    r.crTotal = r.junkPaidCr + r.tagCr + r.consNetCr;
    r.containers = l.agent.log.searched.length;
    r.containersXp = rep.stats.containersSearched;
    r.corpsesSearched = l.agent.log.corpsesSearched;
    r.leaveReason = l.agent.log.leaveReason;
    r.hunt.reached = l.agent.log.boss.reachedAt >= 0;
    r.hunt.killed = rep.stats.bossKills > 0;
    if (r.hunt.reached && o.bossEvent && u.strategy === "boss") res.boss.reached++;
    md.onExit(rep);
    const finds = new Map((rep.finds ?? []).map((f) => [f.uid, f] as const));
    for (const f of finds.values()) {
      if (f.src === "field") r.mint.field++;
      else if (f.cls === "tradable") r.mint.tradable++;
      else r.mint.worn++;
    }
    for (const s of rep.extracted) {
      if (!itemDef(s.def)?.unique) continue;
      fate.set(s.uid, `extracted:${r.entryId}`);
      if (l.ownUids.has(s.uid)) continue;
      const src = l.agent.log.uniqueSource.get(s.uid);
      const f = finds.get(s.uid);
      if (uniqueTierScore(s.def, s.rarity) === 2) r.gained.top++;
      if (f?.src === "mint") r.gained.mint++;
      else if (f?.src === "field") r.gained.field++;
      else if (src === "human_body") r.gained.corpse++;
      else r.gained.other++;
    }
    for (const s of rep.lost) fate.set(s.uid, rep.exit === "mia" ? "mia" : rep.exit === "dead" ? "broken" : rep.exit);
    for (const s of rep.destroyed ?? []) fate.set(s.uid, "destroyed");
    const npcKills = rep.stats.npcKills ?? 0;
    const guards = rep.stats.guardKills ?? 0;
    const xp = xpForExit({
      exit: rep.exit, onMapMs: rep.atMs - (rep.enteredAtMs ?? 0), haulCr: r.junkPaidCr, containers: rep.stats.containersSearched, hotContainers: rep.stats.hotContainers ?? 0, objectives: rep.stats.objectives ?? 0,
      marauders: npcKills - guards, guards, bosses: rep.stats.bossKills, rankedPvp: rep.victims?.length ?? 0, grindToday: 0, firstExtractToday: false,
    });
    r.xp = xp.total;
    r.xpLines = xp.lines;
    // A death costs the kit: the user's next entry is on the free kit (o.freshKitOnReentry restores the old harness).
    if (rep.exit === "dead" && !o.freshKitOnReentry) u.kit = "free";
    // A re-entry (D5) while entry is open.
    const p = rep.exit === "dead" ? (o.reenterDead ?? 0.4) : rep.exit === "extract" ? (o.reenterExtract ?? 0.2) : 0;
    if (r.role === "background" && u.entries < WORLD.MAX_ENTRIES_PER_CYCLE && arng() < p) {
      const at = m.clock + MIN + arng() * 2 * MIN;
      if (at < entryCloseMs) {
        queue.push({ at, user: u, role: "background", probeMin: -1 });
        sortQueue();
      }
    }
  };

  // ---- the cycle
  while (!m.ended) {
    while (queue.length && queue[0]!.at <= m.clock) admit(queue.shift()!);
    for (const l of lives) if (l.rt.pub.alive) l.agent.update(SERVER_TICK_MS);
    wall.t += SERVER_TICK_MS;
    m.step(SERVER_TICK_MS);
    for (const ev of m.drainEvents()) {
      if (ev.type === "snd") {
        const l = byRoster.get(ev.to);
        if (l?.rt.pub.alive) l.agent.hear(ev.msg);
      } else if (ev.type === "kill") {
        const killer = ev.src >= 0 ? m.rosterRuntime(ev.src) : undefined;
        const victim = m.runtime(ev.msg.victimId) ?? m.allRuntimes().find((x) => x.id === ev.msg.victimId);
        const kl = killer ? byRoster.get(killer.rosterIndex) : undefined;
        const vRole = victim?.pub.role ?? NPC_ROLE.NONE;
        if (kl && victim) {
          if (vRole === NPC_ROLE.NONE) kl.rec.kills.human++;
          else if (vRole === NPC_ROLE.BOSS) kl.rec.kills.boss++;
          else if (vRole === NPC_ROLE.GUARD) kl.rec.kills.guard++;
          else kl.rec.kills.marauder++;
          if (respawned.has(victim)) {
            kl.rec.kills.respawned++;
            res.respawn.killedByHumans++;
          }
        }
        const vl = victim ? byRoster.get(victim.rosterIndex) : undefined;
        if (vl) {
          vl.rec.killedBy = !killer ? "env" : killer.isNpc ? (killer.pub.role === NPC_ROLE.BOSS ? "boss" : killer.pub.role === NPC_ROLE.GUARD ? "guard" : "marauder") : "human";
          res.humanDeaths++;
        }
        if (victim && victim === m.eventBoss()) {
          res.boss.killedAtMin = round2(m.clock / MIN);
          res.boss.killedBy = kl ? "human" : "npc";
          // Its bag (loot v2): the budget uniques in its body.
          for (const it of m.containers.corpseOf(victim.rosterIndex)?.items ?? []) if (it.uid && m.mint.info.has(it.uid)) bagUids.add(it.uid);
          res.boss.bag = bagUids.size;
        }
      } else if (ev.type === "exit") {
        const rt = m.entryById(ev.report.entryId ?? "");
        const l = rt ? byRoster.get(rt.rosterIndex) : undefined;
        if (l) finalize(l, ev.report);
      }
    }
    // Boss HP reset (D14).
    const boss = m.eventBoss();
    if (boss?.pub.alive) {
      if (bossPrevHp >= 0 && bossPrevHp < boss.pub.maxHp && boss.pub.hp >= boss.pub.maxHp) res.boss.resets++;
      bossPrevHp = boss.pub.hp;
    }
    if (m.clock % MIN < SERVER_TICK_MS) res.mapAge.push({ min: Math.round(m.clock / MIN), ...mapAgeNow(), humans: m.humansOnMap() });
    // Once a second: respawned squads (D15), new human bodies (their surviving uniques).
    if (m.clock % 1000 < SERVER_TICK_MS) {
      for (const sq of m.npcs.squads) {
        if (sq.gen < 1 || seenSquads.has(sq)) continue;
        seenSquads.add(sq);
        res.respawn.squads++;
        for (const rt of sq.members) {
          respawned.add(rt);
          res.respawn.npcs++;
          for (const it of rt.self.slots.values()) if (!(it.flags & ITEM_FLAG.FREE)) res.respawn.consumablesCr += consumableUnitCr(it.def) * it.qty;
        }
      }
      for (const t of m.containers.corpses()) {
        if (seenCorpses.has(t.key)) continue;
        seenCorpses.add(t.key);
        if (t.npcCorpse) continue;
        for (const it of t.initial) if (it.uid && itemDef(it.def)?.unique && !(it.flags & (ITEM_FLAG.FREE | ITEM_FLAG.BROKEN))) corpseUids.add(it.uid);
      }
    }
    res.maxHumans = Math.max(res.maxHumans, m.humansOnMap());
  }
  // MIA exits come out of the wipe; anything not finalized by an exit event is finalized here.
  for (const l of lives) if (!l.rec.exit && l.rt.exitReport) finalize(l, l.rt.exitReport);
  const end = m.report!;
  for (const s of end.leftOnMap) fate.set(s.uid, "left");
  for (const s of end.expired ?? []) fate.set(s.uid, "expired");
  md.onEnd(end);
  // The budget account and M / D.
  const kindOf = (f: string) => (f.startsWith("extracted:") ? "extracted" : f);
  for (const [uid, info] of m.mint.info) {
    if (info.src !== "mint") continue;
    const f = kindOf(fate.get(uid) ?? "never_picked");
    res.mint.fate[f] = (res.mint.fate[f] ?? 0) + 1;
    if (bagUids.has(uid)) res.boss.bagFate[f] = (res.boss.bagFate[f] ?? 0) + 1;
  }
  Object.assign(res.mint, m.mint.summary(), {
    credits: m.mint.creditedCount(), mRv: md.minted, dRv: md.destroyed, md: md.md(),
    extracted: { tradable: md.n.tradable, worn: md.n.worn, field: md.n.field }, destroyedRows: md.n.destroyed,
  });
  // A6 expiry.
  for (const s of end.expired ?? []) {
    res.expiry.expired++;
    if (uniqueTierScore(s.def, s.rarity) === 2) res.expiry.expiredTop++;
    res.expiry.expiredRv += Math.round(rvValue({ def: s.def, rarity: s.rarity, dur: fromRaidDur(s.def, s.dur) }));
  }
  for (const uid of corpseUids) {
    const f = fate.get(uid) ?? "unknown";
    const k = f.startsWith("extracted:") ? "looted" : f;
    res.corpseUniques[k] = (res.corpseUniques[k] ?? 0) + 1;
  }
  res.respawn.consumablesCr = Math.round(res.respawn.consumablesCr);
  res.users = usedUsers.size;
  res.wallMs = Math.round(performance.now() - t0);
  // WORLD v6 map events (world-events.ts): what the drops, hot zones and late refills added to this cycle.
  const we = m.worldEvents;
  console.log(
    `[world] seed ${o.seed} events: drops ${we.drops.map((d) => `${d.plan.n}@${Math.round(d.plan.landAt / 60_000)}m ${d.zone?.name ?? "-"}${d.target ? ` searched ${d.target.searchedBy.size} uniques ${d.target.initial.filter((it) => it.uid).length}` : ""}`).join(", ") || "-"} · ` +
      `hot ${we.hots.map((h) => `${h.plan.n}@${Math.round(h.plan.startAt / 60_000)}m ${h.zone?.name ?? "-"} refilled ${h.refilled.length}`).join(", ") || "-"} · ` +
      `late refills ${we.rolled.lateRefills} (junk ${we.rolled.lateJunkCr} CR) · ` +
      `rolled junk ${we.rolled.junkCr} CR in ${we.rolled.items} stacks (budget left ${we.budget.left})`,
  );
  // In-raid objectives (objectives.ts): what keys, strongroom rolls and caches added, what left the map.
  const ob = m.objectives;
  let keysOut = 0, keysCr = 0;
  for (const r of m.exitReports) {
    for (const it of r.extracted) {
      const d = itemDef(it.def);
      if (d?.opens) {
        keysOut += it.qty;
        keysCr += (d.value ?? 0) * it.qty;
      }
    }
  }
  console.log(
    `[world] seed ${o.seed} objectives: keys ${ob.rolled.keys} (extracted ${keysOut} = ${keysCr} CR) · notes ${ob.rolled.notes} · ` +
      `caches ${ob.rolled.caches} (opened ${ob.rolled.cachesOpened}) · strongroom rolls ${ob.rolled.strongroom} · unlocks ${ob.rolled.unlocks} · ` +
      `cracks ${ob.rolled.cracks} · rolled junk ${ob.rolled.junkCr} CR (budget left ${ob.budget.left})`,
  );
  return { result: res, entries: records };
}

// ---------------------------------------------------------------- summary

export interface WorldSummary {
  cycles: number;
  entries: number;
  /** Late-joiner curve: entries by entry-minute bucket (background + probes; taggers apart). */
  byMinute: Record<string, { n: number; junk: Stat; crTotal: Stat; xp: Stat; extractRate: number; humansAtEntry: number; targets: number }>;
  /** Probes only, per strategy and probe minute: junk CR (paid) per entry. */
  probes: Record<string, Record<string, Stat>>;
  byStrategy: Record<string, { n: number; junk: Stat; crTotal: Stat; consFound: Stat; consUsed: Stat; consFoundMinusUsed: Stat; containers: Stat; xp: Stat; extractRate: number }>;
  taggers: { n: number; tagCr: Stat; tags: Stat; crTotal: Stat };
  freeLate: { n: number; tagCr: Stat };
  /**
   * Loot v2: budget account over the cycles and the regulator's M / D (RV cents). perHour: M and D per
   * player-hour on the map and deaths per player-hour, next to INCOME_TARGETS.PER_HOUR of the room's tier
   * (§10.13 tradableOutUsd / kitLossUsd): scripted humans die far more often than the norm and every
   * re-entry brings a fresh tradable kit, so D per hour (and M / D of a cycle) is not the regulator's
   * measure — scripts/econ/econ-sim.mjs is (HW §10.17).
   */
  mint: {
    budget: number; spent: number; minted: number; legendary: number; overflow: number; credits: number; mRv: number; dRv: number; md: number | null;
    extracted: { tradable: number; worn: number; field: number }; fate: Record<string, number>;
    perHour: { hours: number; mCents: number; dCents: number; deaths: number; targetTradableOutCents: readonly [number, number]; targetKitLossCents: number };
  };
  boss: { events: number; killed: number; attempts: number; reached: number; perAttempt: number; perEvent: number; resets: number; bag: number; bagFate: Record<string, number> };
  respawn: { squads: number; npcs: number; killedByHumans: number; consumablesCr: number };
  expiry: { expired: number; expiredTop: number; expiredRv: number; perCycle: number };
  corpseUniques: Record<string, number>;
  mia: number;
  worldFull: number;
  medianHumansAtEntry: number;
  xpPerEntry: Stat;
}

export function summarizeWorld(results: readonly WorldShardResult[], entries: readonly WorldEntryRecord[]): WorldSummary {
  const add = (a: Record<string, number>, b: Record<string, number>) => {
    for (const [k, v] of Object.entries(b)) a[k] = (a[k] ?? 0) + v;
    return a;
  };
  const curve = entries.filter((e) => e.role !== "tagger");
  const byMinute: WorldSummary["byMinute"] = {};
  for (const b of ["0", "5", "10", "15", "20", "25", "30"]) {
    const es = curve.filter((e) => bucketOf(e.enterMin) === b);
    if (!es.length) continue;
    byMinute[b] = {
      n: es.length, junk: stat(es.map((e) => e.junkPaidCr)), crTotal: stat(es.map((e) => e.crTotal)), xp: stat(es.map((e) => e.xp)),
      extractRate: round2(es.filter((e) => e.exit === "extract").length / es.length),
      humansAtEntry: stat(es.map((e) => e.humansAtEntry)).median, targets: stat(es.map((e) => e.targetsAtEntry)).median,
    };
  }
  const probes: WorldSummary["probes"] = {};
  for (const e of entries) {
    if (e.role !== "probe") continue;
    ((probes[`${e.strategy}:${e.kit}`] ??= {})[String(e.probeMin)] ??= stat([]));
  }
  for (const [k, byMin] of Object.entries(probes)) {
    for (const min of Object.keys(byMin)) {
      byMin[min] = stat(entries.filter((e) => e.role === "probe" && `${e.strategy}:${e.kit}` === k && String(e.probeMin) === min).map((e) => e.junkPaidCr));
    }
  }
  const byStrategy: WorldSummary["byStrategy"] = {};
  for (const k of [...new Set(entries.map((e) => `${e.strategy}:${e.kit}`))].sort()) {
    const es = entries.filter((e) => `${e.strategy}:${e.kit}` === k);
    byStrategy[k] = {
      n: es.length, junk: stat(es.map((e) => e.junkPaidCr)), crTotal: stat(es.map((e) => e.crTotal)),
      consFound: stat(es.map((e) => e.consFoundCr)), consUsed: stat(es.map((e) => e.consUsedCr)), consFoundMinusUsed: stat(es.map((e) => e.consFoundCr - e.consUsedCr)),
      containers: stat(es.map((e) => e.containers)), xp: stat(es.map((e) => e.xp)), extractRate: round2(es.filter((e) => e.exit === "extract").length / es.length),
    };
  }
  const tg = entries.filter((e) => e.role === "tagger");
  const freeLate = entries.filter((e) => e.kit === "free" && e.enterMin >= 25);
  const target = INCOME_TARGETS.PER_HOUR[STEPPE_BUDGET.TIER];
  const mint: WorldSummary["mint"] = {
    budget: 0, spent: 0, minted: 0, legendary: 0, overflow: 0, credits: 0, mRv: 0, dRv: 0, md: null,
    extracted: { tradable: 0, worn: 0, field: 0 }, fate: {},
    perHour: {
      hours: 0, mCents: 0, dCents: 0, deaths: 0,
      targetTradableOutCents: [target.tradableOutUsd[0] * 100, target.tradableOutUsd[1] * 100], targetKitLossCents: target.kitLossUsd * 100,
    },
  };
  for (const r of results) {
    mint.budget = round2(mint.budget + r.mint.budget);
    mint.spent += r.mint.spent;
    mint.minted += r.mint.minted;
    mint.legendary += r.mint.legendary;
    mint.overflow += r.mint.overflow ? 1 : 0;
    mint.credits += r.mint.credits;
    mint.mRv += r.mint.mRv;
    mint.dRv += r.mint.dRv;
    mint.extracted.tradable += r.mint.extracted.tradable;
    mint.extracted.worn += r.mint.extracted.worn;
    mint.extracted.field += r.mint.extracted.field;
    add(mint.fate, r.mint.fate);
  }
  mint.md = mint.dRv > 0 ? Math.round((mint.mRv / mint.dRv) * 1000) / 1000 : null;
  const hours = entries.reduce((a, e) => a + e.onMapMin, 0) / 60;
  if (hours > 0) {
    mint.perHour.hours = round2(hours);
    mint.perHour.mCents = Math.round(mint.mRv / hours);
    mint.perHour.dCents = Math.round(mint.dRv / hours);
    mint.perHour.deaths = round2(entries.filter((e) => e.exit === "dead").length / hours);
  }
  const events = results.filter((r) => r.bossEvent);
  const attempts = events.reduce((n, r) => n + r.boss.attempts, 0);
  const killedByHuman = events.filter((r) => r.boss.killedBy === "human").length;
  const bossKillsByAttempt = entries.filter((e) => e.attempt && e.hunt.killed).length;
  return {
    cycles: results.length,
    entries: entries.length,
    byMinute,
    probes,
    byStrategy,
    taggers: { n: tg.length, tagCr: stat(tg.map((e) => e.tagCr)), tags: stat(tg.map((e) => e.tags)), crTotal: stat(tg.map((e) => e.crTotal)) },
    freeLate: { n: freeLate.length, tagCr: stat(freeLate.map((e) => e.tagCr)) },
    mint,
    boss: {
      events: events.length, killed: killedByHuman, attempts, reached: events.reduce((n, r) => n + r.boss.reached, 0),
      perAttempt: round2(attempts ? bossKillsByAttempt / attempts : 0), perEvent: round2(events.length ? killedByHuman / events.length : 0),
      resets: events.reduce((n, r) => n + r.boss.resets, 0), bag: events.reduce((n, r) => n + r.boss.bag, 0),
      bagFate: events.reduce((a, r) => add(a, r.boss.bagFate), {} as Record<string, number>),
    },
    respawn: results.reduce((a, r) => ({ squads: a.squads + r.respawn.squads, npcs: a.npcs + r.respawn.npcs, killedByHumans: a.killedByHumans + r.respawn.killedByHumans, consumablesCr: a.consumablesCr + r.respawn.consumablesCr }), { squads: 0, npcs: 0, killedByHumans: 0, consumablesCr: 0 }),
    expiry: {
      ...results.reduce((a, r) => ({ expired: a.expired + r.expiry.expired, expiredTop: a.expiredTop + r.expiry.expiredTop, expiredRv: a.expiredRv + r.expiry.expiredRv }), { expired: 0, expiredTop: 0, expiredRv: 0 }),
      perCycle: round2(results.reduce((n, r) => n + r.expiry.expired, 0) / Math.max(1, results.length)),
    },
    corpseUniques: results.reduce((a, r) => add(a, r.corpseUniques), {} as Record<string, number>),
    mia: round2(entries.filter((e) => e.exit === "mia").length / Math.max(1, entries.length)),
    worldFull: results.reduce((n, r) => n + r.worldFull, 0),
    medianHumansAtEntry: stat(entries.map((e) => e.humansAtEntry)).median,
    xpPerEntry: stat(entries.map((e) => e.xp)),
  };
}

export function worldMarkdown(s: WorldSummary, results: readonly WorldShardResult[], note: string): string {
  const L: string[] = [`# World harness — ${s.cycles} shard-cycles, ${s.entries} entries`, "", note, ""];
  L.push("## Late-joiner curve (background + probes)", "", "| entry min | entries | junk CR paid (mean / median) | CR total (mean) | XP (mean) | extracted | humans at entry | mint targets |", "|---|---:|---|---:|---:|---:|---:|---:|");
  for (const [b, v] of Object.entries(s.byMinute)) {
    L.push(`| ${b}–${Number(b) + 5} | ${v.n} | ${v.junk.mean} / ${v.junk.median} | ${v.crTotal.mean} | ${v.xp.mean} | ${Math.round(v.extractRate * 100)}% | ${v.humansAtEntry} | ${v.targets} |`);
  }
  L.push("", "**Probes (junk CR paid, mean / n by probe minute):** " + Object.entries(s.probes).map(([k, by]) => `${k}: ${Object.entries(by).map(([mn, st]) => `${mn}m ${st.mean}`).join(", ")}`).join(" · "));
  L.push("", "## By strategy", "", "| strategy:kit | entries | junk paid | CR total | cons found / used / f−u | containers | XP | extracted |", "|---|---:|---:|---:|---|---:|---:|---:|");
  for (const [k, v] of Object.entries(s.byStrategy)) {
    L.push(`| ${k} | ${v.n} | ${v.junk.mean} | ${v.crTotal.mean} | ${v.consFound.mean} / ${v.consUsed.mean} / ${v.consFoundMinusUsed.mean} | ${v.containers.mean} | ${v.xp.mean} | ${Math.round(v.extractRate * 100)}% |`);
  }
  L.push(
    "",
    `**Tag tour (free-kit late taggers):** ${s.taggers.n} entries, tag CR median ${s.taggers.tagCr.median} (mean ${s.taggers.tagCr.mean}, p90 ${s.taggers.tagCr.p90}), tags median ${s.taggers.tags.median}; every free-kit entry after minute 25: ${s.freeLate.n}, tag CR median ${s.freeLate.tagCr.median}.`,
    "",
    `**Loot v2 budget:** B ${s.mint.budget} slots over ${s.mint.credits} credited arrivals, spent ${s.mint.spent}, minted ${s.mint.minted} (legendary ${s.mint.legendary}, rooms at the hard cap ${s.mint.overflow}); fates ${JSON.stringify(s.mint.fate)}; extracted tradable ${s.mint.extracted.tradable} / worn ${s.mint.extracted.worn}, field finds ${s.mint.extracted.field}. **M/D ${s.mint.md ?? "n/a"}** (M ${s.mint.mRv} ¢, D ${s.mint.dRv} ¢; target REGULATOR.TARGET 0.8–0.95). ` +
      `Per player-hour (${s.mint.perHour.hours} h): M ${s.mint.perHour.mCents} ¢ (§10.13 tradable out ${s.mint.perHour.targetTradableOutCents.join("–")} ¢), ` +
      `D ${s.mint.perHour.dCents} ¢ (§10.13 kit loss ${s.mint.perHour.targetKitLossCents} ¢), deaths ${s.mint.perHour.deaths} — the cycle's M/D is not the regulator's measure: econ-sim.mjs (HW §10.17).`,
    "",
    `**Boss events:** ${s.boss.events}, killed by humans ${s.boss.killed} (${Math.round(s.boss.perEvent * 100)}% per event); attempts ${s.boss.attempts}, reached ${s.boss.reached}, per-attempt kill ${Math.round(s.boss.perAttempt * 100)}%; HP resets ${s.boss.resets}; bag uniques ${s.boss.bag} → ${JSON.stringify(s.boss.bagFate)}.`,
    "",
    `**Respawns:** squads ${s.respawn.squads}, NPCs ${s.respawn.npcs}, killed by humans ${s.respawn.killedByHumans}, consumables in their bags ${s.respawn.consumablesCr} CR-eq.`,
    "",
    `**A6 expiry (destroyed):** ${s.expiry.expired} uniques (${s.expiry.perCycle} per cycle, top ${s.expiry.expiredTop}, RV ${s.expiry.expiredRv} ¢). Surviving uniques on dead humans: ${JSON.stringify(s.corpseUniques)}.`,
    "",
    `**Entries:** MIA ${Math.round(s.mia * 100)}%, map full ${s.worldFull} arrivals, median humans at entry ${s.medianHumansAtEntry}, XP per entry mean ${s.xpPerEntry.mean} / median ${s.xpPerEntry.median}.`,
    "",
    "## Shards",
    "",
    "| seed | boss | entries | users | full | max humans | exits | B / minted → fates | M/D | boss killed (min) / resets / bag | respawn sq / killed | expired | wall s |",
    "|---:|---|---:|---:|---:|---:|---|---|---:|---|---|---:|---:|",
  );
  for (const r of results) {
    L.push(`| ${r.seed} | ${r.bossEvent ?? "-"} | ${r.entries} | ${r.users} | ${r.worldFull} | ${r.maxHumans} | ${JSON.stringify(r.exits)} | ${r.mint.budget} / ${r.mint.minted} → ${JSON.stringify(r.mint.fate)} | ${r.mint.md ?? "-"} | ${r.boss.killedBy || "alive"} (${r.boss.killedAtMin}) / ${r.boss.resets} / ${r.boss.bag} | ${r.respawn.squads} / ${r.respawn.killedByHumans} | ${r.expiry.expired} | ${round2(r.wallMs / 1000)} |`);
  }
  return L.join("\n") + "\n";
}

/** CLI body of `loot-yield.bench.ts --world` (see the header). */
export function worldCli(arg: (name: string) => string | undefined, out: string, tag: string, stale: string[]): void {
  const num = (n: string): number | undefined => (arg(n) !== undefined ? Number(arg(n)) : undefined);
  const want = Math.max(1, Math.floor(num("cycles") ?? WORLD_MAX_CYCLES));
  const cycles = Math.min(WORLD_MAX_CYCLES, want);
  if (want > WORLD_MAX_CYCLES) console.warn(`[world] --cycles ${want}: at most ${WORLD_MAX_CYCLES} shard-cycles per run (addendum A2); running ${cycles}`);
  const seed0 = num("seed0") ?? 1;
  const bossList = (arg("boss") ?? "foreman,commander,warden,foreman").split(",").map((x) => x.trim());
  const enterAt = (arg("enter-at") ?? "0,10,20,30").split(",").filter(Boolean).map(Number);
  const probeStrats = (arg("probe-strats") ?? "full,poi").split(",").filter(Boolean) as Strategy[];
  const taggers = num("taggers") ?? 3;
  const users = num("users") ?? 36;
  const mintMult = num("mint-mult");
  // --kit-mix pistol:3,free:2,starter:1,hunter:1 (background users) and --probe-kit (default starter).
  const kitMix = arg("kit-mix")
    ?.split(",")
    .filter(Boolean)
    .map((x) => {
      const [key, w] = x.split(":");
      if (!["starter", "free", "hunter", "pistol"].includes(key!)) throw new Error(`--kit-mix: unknown kit ${key}`);
      return { key: key as Kit, w: Number(w ?? 1) };
    });
  const probeKit = (arg("probe-kit") ?? "starter") as Kit;
  // --no-objectives: the same cycles without locked rooms / cracking / caches (A/B of their CR effect).
  const objectives = !process.argv.includes("--no-objectives");
  // --fresh-kit: every re-entry brings a fresh copy of the kit (the pre-14.10 harness; D per hour runs high).
  const freshKitOnReentry = process.argv.includes("--fresh-kit");
  const results: WorldShardResult[] = [];
  const entries: WorldEntryRecord[] = [];
  for (let i = 0; i < cycles; i++) {
    const seed = seed0 + i;
    const b = bossList[i % bossList.length]!;
    const bossEvent = b === "none" || b === "" ? null : (b as BossKind);
    const probes = enterAt.flatMap((atMin) => probeStrats.map((strategy) => ({ atMin, strategy, kit: probeKit })));
    const r = runWorldShard({ seed, bossEvent, users, probes, kitMix, taggers: { n: taggers, fromMin: 25, toMin: 33 }, mintMult, objectives, freshKitOnReentry });
    results.push(r.result);
    entries.push(...r.entries);
    const x = r.result;
    console.log(
      `[world] seed ${seed} boss ${bossEvent ?? "-"}: ${x.entries} entries (${x.users} users, map full ${x.worldFull}, max ${x.maxHumans} on map), exits ${JSON.stringify(x.exits)}, ` +
        `budget ${x.mint.budget} minted ${x.mint.minted} → ${JSON.stringify(x.mint.fate)}, M/D ${x.mint.md ?? "-"}, boss ${x.boss.killedBy || "alive"} @${x.boss.killedAtMin}m resets ${x.boss.resets} bag ${x.boss.bag}, ` +
        `respawn ${x.respawn.squads}/${x.respawn.killedByHumans}, expired ${x.expiry.expired} — ${round2(x.wallMs / 1000)} s`,
    );
  }
  const s = summarizeWorld(results, entries);
  const note =
    `WORLD v6 harness (spec §8.4): ${cycles} shard-cycles on the real sim (Match world mode, 45 min, wipe), ${users} users per cycle ` +
    `(35 % arriving in minutes 0–5, re-entry 40 % after death / 20 % after extract), probes ${probeStrats.join("+")} ${probeKit} at ${enterAt.join("/")} min, kits ${kitMix ? kitMix.map((k) => `${k.key}:${k.w}`).join(",") : "starter:3,free:1,hunter:1"}, ` +
    `${taggers} free-kit taggers in minutes 25–33, boss events ${bossList.slice(0, cycles).join(", ")} (forced: one per cycle), loot v2 budget (Steppe room, mint_mult ${mintMult ?? 1}). ` +
    `CR at autosell 1; free-kit junk × 0.5; tags under D22. XP per entry without daily state (no cap, no first-extract bonus).` +
    (objectives ? "" : " In-raid objectives OFF (--no-objectives).") +
    (freshKitOnReentry ? " Fresh kit on every re-entry (--fresh-kit)." : " A death costs the kit: re-entries after a death are on the free kit.") +
    (stale.length ? ` WARNING: shared sources newer than the dist: ${stale.slice(0, 3).join(", ")}.` : "");
  mkdirSync(out, { recursive: true });
  const base = join(out, `yield-world${tag ? "-" + tag : ""}`);
  writeFileSync(`${base}.json`, JSON.stringify({ v: 6, mode: "world", summary: s, shards: results, note, entries }, null, 1));
  writeFileSync(`${base}.md`, worldMarkdown(s, results, note));
  console.log(`wrote ${base}.json / .md`);
  console.log(worldMarkdown(s, results, note).split("\n## Shards")[0]);
}
