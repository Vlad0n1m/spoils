/**
 * Loot-yield harness smoke (NPC MODEL v5, loot v2): the M / D book mirrors the web's regulator rule,
 * one short raid of the scripted rat runs on the real Steppe sim (humans + NPCs, no player-bots), a
 * two-human lobby gives one record per human, and the NPC threat micro-bench runs a trial.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { rvCents, type MatchEndReport, type PlayerExitReport } from "@extract/shared";
import { STRATEGIES } from "./human.js";
import { lobbyHumans, parseMix, runLobbyRaid, runYieldRaid, summarize, summaryMarkdown, lobbyMarkdown } from "./loot-yield.bench.js";
import { MdBook, fromRaidDur, rvValue, toRaidDur } from "./mint-mirror.js";
import { runThreatTrial } from "./npc-threat.bench.js";

const settled = (uid: string, def: string, rarity: number, dur = 100) => ({ uid, def, qty: 1, rarity, dur });

test("mint mirror: M = RV of budget mints extracted; D = RV of tradable rows destroyed; worn finds and bound gear never in D", () => {
  const md = new MdBook((uid) => uid.startsWith("own-") && !uid.includes("bound-"));
  const exit = (o: Partial<PlayerExitReport>): PlayerExitReport => ({
    matchId: "m", userId: "u", exit: "extract", atMs: 1, kills: 0, level: 1, extracted: [], lost: [], destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 }, ...o,
  });
  md.onExit(exit({
    extracted: [settled("t1", "rifle", 2), settled("w1", "smg", 1), settled("f1", "pistol", 0, 50)],
    finds: [
      { uid: "t1", src: "mint", cls: "tradable", tier: 2, by: "u", atMs: 1 },
      { uid: "w1", src: "mint", cls: "worn", tier: 2, by: "x", atMs: 1 },
      { uid: "f1", src: "field", cls: "worn", tier: 2, by: "u", atMs: 1 },
    ],
  }));
  assert.equal(md.minted, rvCents("rifle", 2) + rvCents("smg", 1), "both classes of budget mints count in M; field finds do not");
  assert.deepEqual(md.n, { tradable: 1, worn: 1, field: 1, destroyed: 0 });
  // A death: a tradable loadout row breaks; a bound one does not count.
  md.onExit(exit({ exit: "dead", lost: [settled("own-rifle", "rifle", 0), settled("own-bound-bp", "backpack_1", 0)] }));
  assert.equal(md.destroyed, rvCents("rifle", 0));
  // The wipe: the tradable find t1 left on the map again (re-entered and died there) → D; an unknown uid → not a row.
  const end = { leftOnMap: [settled("t1", "rifle", 2), settled("mint-never-extracted", "sniper", 3)], expired: [settled("own-armor", "armor_2", 1)] } as unknown as MatchEndReport;
  md.onEnd(end);
  assert.equal(md.destroyed, rvCents("rifle", 0) + rvCents("rifle", 2) + rvCents("armor_2", 1));
  assert.equal(md.md(), Math.round((md.minted / md.destroyed) * 1000) / 1000);
  assert.equal(new MdBook(() => false).md(), null, "no destruction: no ratio");
  // value.ts conversions and the RV value at durability.
  assert.equal(fromRaidDur("armor_2", toRaidDur("armor_2", 60)), 60);
  assert.equal(rvValue({ def: "rifle", rarity: 2, dur: 50 }), rvCents("rifle", 2) / 2);
});

test("loot-yield: one rat raid on the live Steppe sim (no player-bots) gives a well-formed record", () => {
  const r = runYieldRaid({ strategy: "rat", seed: 3 });
  assert.ok(["extract", "dead", "timeout"].includes(r.exit));
  assert.equal(r.survived, r.exit === "extract");
  assert.ok(r.minutes > 0 && r.minutes <= 30);
  assert.equal(r.riskUnits, 3);
  assert.deepEqual(r.lobby, { humans: 1, idx: 0, members: ["rat:starter"] });
  assert.equal(r.pvp.kills, 0);
  assert.ok(["", "boss", "guard", "marauder", "env"].includes(r.killedBy));
  assert.ok(r.npcs > 0 && r.npc.spawned.marauder > 0, "the match spawns its own NPCs");
  // Loot v2: no lost pool, no per-match release (the record has no pool section any more).
  assert.equal((r as unknown as Record<string, unknown>).pool, undefined);
  // A rat never opens a POI container.
  assert.deepEqual(Object.keys(r.containers.byZone).filter((z) => z !== "wild"), []);
  for (const u of r.gained) assert.ok(["field", "mint"].includes(u.origin), u.origin);
  assert.ok(r.haul.junkCr >= 0 && Number.isFinite(r.crTotal));
  const s = summarize([r]);
  assert.equal(s.raids, 1);
  assert.equal(s.metrics["junk CR extracted"]!.mean, r.haul.junkCr);
  assert.match(summaryMarkdown(s, [r]), /\| junk CR extracted \|/);
});

test("loot-yield lobby: two scripted humans share one raid, one record each, own uids kept apart", () => {
  const { records, lobby } = runLobbyRaid({
    seed: 5,
    humans: [{ strategy: "rat", kit: "starter" }, { strategy: "rat", kit: "free" }],
  });
  assert.equal(records.length, 2);
  assert.equal(lobby.humans, 2);
  assert.deepEqual(lobby.members, ["rat:starter", "rat:free"]);
  assert.equal(lobby.fieldFinds, records.reduce((n, r) => n + r.gained.filter((u) => u.origin === "field").length, 0));
  assert.deepEqual(records.map((r) => r.lobby.idx), [0, 1]);
  assert.equal(records[1]!.riskUnits, 0);
  assert.equal(records[0]!.matchSeed, records[1]!.matchSeed);
  assert.equal(lobby.extracted, records.filter((r) => r.survived).length);
  // Two humans never spawn on the same spot (humans-only spawn rule).
  assert.notDeepEqual(records[0]!.spawn, records[1]!.spawn);
  assert.match(lobbyMarkdown([lobby]), /Lobby raids \(1 raids, 2 scripted humans\)/);
  // The lobby draw is deterministic in the seed.
  const mix = parseMix("rat:2,poi:3,boss:1", STRATEGIES, "mix");
  const kits = parseMix("starter:3,free:1,hunter:1", ["starter", "free", "hunter"] as const, "kit-mix");
  assert.deepEqual(lobbyHumans(9, 6, mix, kits, 0.5), lobbyHumans(9, 6, mix, kits, 0.5));
  assert.equal(lobbyHumans(9, 6, mix, kits, 0.5).length, 6);
});

test("npc threat micro-bench: a marauder sees the human and never fires at an unseen target", () => {
  const t = runThreatTrial({ cls: "mid", seed: 1, windowMs: 8000 });
  assert.ok(t.placed);
  assert.ok(t.seenAfterMs >= 0, "the NPC saw the human");
  assert.equal(t.shotsUnseen, 0);
  assert.ok(t.shotHits <= t.shots && t.hits >= t.shotHits);
});

test("world harness summary (WORLD v6, §8.4; loot v2): late-joiner buckets, the budget and M / D, boss attempts and the 4-cycle cap", async () => {
  const { summarizeWorld, WORLD_MAX_CYCLES } = await import("./world-harness.js");
  assert.equal(WORLD_MAX_CYCLES, 4);
  const entry = (o: Record<string, unknown>) => ({
    seed: 1, cycle: 2001, entryId: "e", userId: "u", n: 1, strategy: "poi", stance: "defend", kit: "starter", role: "background",
    enterMin: 1, probeMin: -1, exit: "extract", killedBy: "", onMapMin: 9, humansAtEntry: 3, targetsAtEntry: 70, openedAtEntry: 0, attempt: false,
    riskUnits: 3, maxTier: 0, junkCr: 400, junkPaidCr: 400, tags: 0, tagCr: 0, consFoundCr: 50, consUsedCr: 80, consNetCr: -30, crTotal: 370,
    containers: 10, containersXp: 10, corpsesSearched: 0, kills: { human: 0, boss: 0, guard: 0, marauder: 0, respawned: 0 },
    mint: { tradable: 0, worn: 0, field: 0 }, gained: { mint: 0, field: 0, corpse: 0, other: 0, top: 0 },
    hunt: { reached: false, killed: false }, xp: 200, xpLines: [], leaveReason: "time", ...o,
  });
  const entries = [
    entry({ enterMin: 1, junkPaidCr: 600 }),
    entry({ enterMin: 26, junkPaidCr: 60, role: "probe", probeMin: 25 }),
    entry({ enterMin: 30, strategy: "tags", kit: "free", role: "tagger", tagCr: 50, tags: 1 }),
    entry({ enterMin: 2, strategy: "boss", attempt: true, hunt: { reached: true, killed: true } }),
    entry({ enterMin: 3, strategy: "boss", attempt: true, exit: "mia" }),
  ];
  const shard = {
    seed: 1, cycle: 2001, bossEvent: "foreman", wallMs: 1, entries: 5, users: 5, worldFull: 0, entryLimit: 0, maxHumans: 4, exits: {},
    mint: {
      budget: 9.4, spent: 8, minted: 4, legendary: 0, credits: 12, mRv: 900, dRv: 1000, md: 0.9,
      extracted: { tradable: 2, worn: 1, field: 3 }, destroyedRows: 4, fate: { extracted: 3, left: 1 },
    },
    boss: { kind: "foreman", attempts: 2, reached: 1, killedAtMin: 9, killedBy: "human", resets: 1, bag: 2, bagFate: { extracted: 2 } },
    respawn: { squads: 2, npcs: 5, killedByHumans: 1, consumablesCr: 40 },
    expiry: { expired: 2, expiredTop: 0, expiredRv: 300 },
    corpseUniques: { looted: 3, expired: 2 }, humanDeaths: 1, mapAge: [], containers: 380, t34Containers: 93,
  } as const;
  const s = summarizeWorld([shard as never], entries as never);
  assert.deepEqual(Object.keys(s.byMinute), ["0", "25"], "taggers stay out of the late-joiner curve");
  assert.equal(s.byMinute["0"]!.n, 3);
  assert.equal(s.byMinute["25"]!.junk.mean, 60);
  assert.equal(s.taggers.n, 1);
  assert.equal(s.taggers.tagCr.median, 50);
  assert.equal(s.mint.minted, 4);
  assert.equal(s.mint.md, 0.9, "M / D over the cycles");
  assert.deepEqual(s.mint.extracted, { tradable: 2, worn: 1, field: 3 });
  assert.equal(s.boss.perAttempt, 0.5, "one kill in two attempts made while the boss lived");
  assert.equal(s.boss.perEvent, 1);
  assert.equal(s.expiry.expired, 2);
  assert.equal(s.mia, 0.2);
});
