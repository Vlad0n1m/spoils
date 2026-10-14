/**
 * A guild ration through raid settlement (WP-12, docs/GUILD_SEASON_RULES.md §4.4) against the package's test
 * database: a loadout that carries `ration_*` stacks (claimed from the base, bound to the owner) goes into a
 * live shard and comes back the way the game server reports it — at an extract the ration rows of the report
 * (`ration_*`, sim/items.ts toSettled) land in stash_stacks as `ration_*` again, never as bought ammo; a void
 * (the entry never materialized, raids/end) refunds the loadout's ration entries as `ration_*`. The settlement
 * itself (lib/inventory/raids.ts applyExit, loadout.ts releaseLoadout) adds stacks by the reported def, so the
 * ration def is what keeps it bound after the raid.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_12_guild_base \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/guild/ration-raid.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "ration-raid-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SESSION_SECRET ??= "ration-raid-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { WORLD, type EntryRequest, type MatchEndReport, type PlayerExitReport, type ShardOpenRequest } from "@extract/shared";
import { lockLoadout } from "../inventory/loadout";
import { applyEnd, applyExit } from "../inventory/raids";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { addStack } from "../inventory/transition";
import { enterRaid, openShard } from "../inventory/world";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(() => resetDb(db));

const CYCLE = 640_200;

function shard(): ShardOpenRequest {
  const startsAt = CYCLE * WORLD.CYCLE_MS;
  return {
    matchId: randomUUID(),
    cycleId: CYCLE,
    shard: 0,
    roomId: "room-ration",
    mode: "live",
    mapId: "steppe",
    matchSeed: 11,
    startsAt,
    entryClosesAt: startsAt + WORLD.CYCLE_MS - WORLD.ENTRY_CLOSE_MS,
    endsAt: startsAt + WORLD.CYCLE_MS,
    boss: null,
    nextBoss: null,
    serverId: "eu-1",
    instanceId: "inst-ration",
  };
}

const stack = async (userId: string, def: string) =>
  Number((await db.execute<{ qty: number }>(sql`select qty from stash_stacks where user_id = ${userId}::uuid and def_id = ${def}`)).rows[0]?.qty ?? 0);

/**
 * A player with 60 rounds of light-ammo ration, a ration bandage and 40 bought light rounds in the stash,
 * who locks a loadout of the whole ration and 30 bought rounds and enters a live shard.
 */
async function rationRaid(): Promise<{ userId: string; s: ShardOpenRequest; e: EntryRequest }> {
  const userId = (await makeUser(db)).toLowerCase();
  await db.transaction(async (tx) => {
    await addStack(tx, userId, "ration_ammo_light", 60);
    await addStack(tx, userId, "ration_bandage", 1);
    await addStack(tx, userId, "ammo_light", 40);
  });
  const lock = await lockLoadout(db, userId, [
    { key: "p0", def: "ration_ammo_light", qty: 60 },
    { key: "p1", def: "ammo_light", qty: 30 },
    { key: "p2", def: "ration_bandage", qty: 1 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  assert.equal(await stack(userId, "ration_ammo_light"), 0, "the ration left the stash with the loadout");
  const s = shard();
  await openShard(db, s);
  const e: EntryRequest = { matchId: s.matchId, entryId: randomUUID(), userId, loadoutId: lock.ok ? lock.loadoutId : "", atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  return { userId, s, e };
}

describe("a guild ration through raid settlement (GS §4.4)", () => {
  test("extracted: the report's ration_* rows land in the stash as ration_*, the bought ammo as bought ammo", async () => {
    const { userId, e } = await rationRaid();
    const report: PlayerExitReport = {
      matchId: e.matchId,
      userId,
      entryId: e.entryId,
      enteredAtMs: e.atMs,
      exit: "extract",
      atMs: e.atMs + 12 * 60_000,
      kills: 0,
      level: 1,
      // The game server reports what is left: the ration was spent first (sim/bag.ts consumeUnits).
      extracted: [
        { uid: "", def: "ration_ammo_light", qty: 25, rarity: 0, dur: 100 },
        { uid: "", def: "ammo_light", qty: 30, rarity: 0, dur: 100 },
        { uid: "", def: "ration_bandage", qty: 1, rarity: 0, dur: 100 },
      ],
      lost: [],
      destroyed: [],
      stats: { shotsFired: 35, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
    };
    const r = await applyExit(db, report);
    assert.equal(r.status, "applied", JSON.stringify(r));
    assert.equal(await stack(userId, "ration_ammo_light"), 25, "back as a ration (bound), not as bought ammo");
    assert.equal(await stack(userId, "ration_bandage"), 1);
    assert.equal(await stack(userId, "ammo_light"), 10 + 30, "the 10 bought rounds left behind + the 30 carried out");
  });

  test("voided (the entry never materialized): the loadout's ration entries are refunded as ration_*", async () => {
    const { userId, s } = await rationRaid();
    const end: MatchEndReport = {
      matchId: s.matchId,
      mapId: "steppe",
      matchSeed: 11,
      startedAt: Date.now() - 1_800_000,
      endedAt: Date.now(),
      participants: [],
      leftOnMap: [],
      minted: [],
      cycleId: CYCLE,
      shard: 0,
      // The server lists no entry of this player: it is voided first, its gear back.
      entries: [],
    };
    const r = await applyEnd(db, end);
    assert.deepEqual(r.voidedEntries.length, 1, JSON.stringify(r));
    assert.equal(await stack(userId, "ration_ammo_light"), 60, "the whole ration back, still a ration");
    assert.equal(await stack(userId, "ration_bandage"), 1);
    assert.equal(await stack(userId, "ammo_light"), 40, "the bought rounds back as bought rounds");
  });
});
