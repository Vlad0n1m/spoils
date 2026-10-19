/**
 * WP-10 × WP-8 on W (docs/HEX_WORLD.md §7.6, §9.9, §9.4) against the package's own test database: a hop commit through
 * commitHop with a non-empty `res` — the units move A → B by seq, a unit whose mint post is still buffered is written in B,
 * a seq that is not in A is dropped from the hop (and from the stored snapshot B checks) — then the extract in B stashes
 * them with the extractor; and a player who left the session's guild reserves the next gate as a solo side.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_10_events \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/inventory/hop-resources.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "hop-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "hop-test-session-secret-0123456789";
process.env.WORLD_HOSTS_PER_SERVER = "1";

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  EVAC,
  NEWBIE,
  PROTOCOL_V,
  TILE,
  eventCapUnits,
  hexLayout,
  itemsHashOf,
  parseTileKey,
  planWindow,
  slotBetween,
  tileCycleNow,
  worldMetaFile,
  type EdgeSlot,
  type PlayerExitReport,
  type ResStack,
  type ShardOpenRequest,
  type TransitItem,
  type TransitSnapshot,
} from "@extract/shared";
import { addStack } from "./transition";
import { lockLoadout } from "./loadout";
import { applyExit } from "./raids";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "./test-db";
import { enterRaid, openTileRoom } from "./world";
import { arriveHop, commitHop, reserveHop } from "./hop";
import { hostAssignment } from "../world/assignment";
import { recordHeartbeat } from "../world/heartbeat";
import { extractGuildOf, mintResources } from "../world/resource-events";
import { resourceChecks } from "../admin/invariants/resources";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, chat_messages, chat_channel_settings restart identity cascade`);
});

const L = hexLayout();
const META = worldMetaFile("s1a")!;
const W = "eu1";
const HOST = "eu1-h1";
const MIN = 60_000;
/** As hop.test.ts: 33 min into the 45-min grid, so no fixture tile crosses a wipe. */
const NOW = (() => {
  const real = Date.now();
  const at = 33 * 60_000;
  return real - ((((real - at) % TILE.CYCLE_MS) + TILE.CYCLE_MS) % TILE.CYCLE_MS);
})();
const A = "1,0";
const B = "2,0";
const hashOf = (k: string) => META.tiles.find((m) => m.key === k)!.hash;
const slot = (from: string, to: string) => slotBetween(parseTileKey(from)!, parseTileKey(to)!) as EdgeSlot;

interface Room {
  key: string;
  matchId: string;
  cycle: number;
}

async function room(key: string): Promise<Room> {
  const t = L.byKey.get(key)!;
  const c = tileCycleNow(t.phase, NOW);
  const req: ShardOpenRequest = {
    matchId: randomUUID(), cycleId: c.cycle, shard: 0, roomId: `room-${key}`, mode: "live", mapId: t.mapId as ShardOpenRequest["mapId"], matchSeed: 7,
    startsAt: c.startsAt, entryClosesAt: c.lobbyCloseAt, endsAt: c.wipeAt, boss: null, nextBoss: null, serverId: HOST, instanceId: "inst-1",
    tile: { worldId: W, tileKey: key, tileCycle: c.cycle, layoutId: "s1a", mapHash: hashOf(key), siteKind: "oilfield", reopen: 0, reopenEmpty: false, protocolV: PROTOCOL_V, hostPath: "/h1" },
  };
  const r = await openTileRoom(db, req, new Date(NOW));
  assert.ok(r.ok, JSON.stringify(r));
  await db.execute(sql`update raids set ends_at = ${new Date(NOW + 30 * MIN)} where match_id = ${req.matchId}`);
  await recordHeartbeat(db, {
    serverId: HOST, instanceId: "inst-1", worldId: W, at: NOW,
    rooms: [{ matchId: req.matchId, tileKey: key, tileCycle: c.cycle, seatHolders: 0, humans: 0, bodies: 0, runtimesLeft: 400, stepP99: 3, bySide: {}, active: 0, asleep: false, evacLeft: EVAC.PAID_PER_CYCLE }],
  }, NOW);
  return { key, matchId: req.matchId, cycle: c.cycle };
}

interface Player {
  userId: string;
  nick: string;
  rifle: string;
  armor: string;
  bp: string;
  loadoutId: string;
}

async function player(): Promise<Player> {
  const nick = `p${randomUUID().slice(0, 8)}`;
  const userId = await makeUser(db, nick);
  const rifle = await makeItem(db, { def: "rifle", rarity: 1, ownerId: userId, lockRaids: 2 });
  const armor = await makeItem(db, { def: "armor_2", rarity: 1, dur: 90, ownerId: userId });
  const bp = await makeItem(db, { def: "backpack_1", rarity: 0, ownerId: userId });
  await db.transaction((tx) => addStack(tx, userId, "ammo_light", 100));
  const lock = await lockLoadout(db, userId, [
    { key: "w1", itemId: rifle, def: "rifle", qty: 1 },
    { key: "armor", itemId: armor, def: "armor_2", qty: 1 },
    { key: "bp", itemId: bp, def: "backpack_1", qty: 1 },
    { key: "p0", def: "ammo_light", qty: 60 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  for (let i = 0; i < NEWBIE.RAIDS; i++) {
    await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at)
      values (${randomUUID()}, ${randomUUID()}, ${userId}, 'extract', '{"firstRaid": 4}'::jsonb, ${10 * MIN}, ${new Date(NOW - 86_400_000)})`);
  }
  return { userId, nick, rifle, armor, bp, loadoutId: lock.ok ? lock.loadoutId : "" };
}

async function guildOf(p: Player, tag: string): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${p.userId}::uuid, ${new Date(NOW - 30 * 86_400_000)})`);
  await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${p.userId}::uuid, ${id}::uuid, 'leader', ${new Date(NOW - 30 * 86_400_000)})`);
  return id;
}

async function enter(p: Player, r: Room): Promise<string> {
  const entryId = randomUUID();
  const res = await enterRaid(db, { matchId: r.matchId, entryId, userId: p.userId, loadoutId: p.loadoutId, atMs: MIN, targets: 0, bossAlive: false }, new Date(NOW));
  assert.equal(res.status, "accepted", res.reason);
  return entryId;
}

function gear(p: Player): TransitItem[] {
  return [
    { key: "w1", uid: p.rifle, def: "rifle", qty: 1, rarity: 1, dur: 100, mag: 30, origin: "loadout" },
    { key: "armor", uid: p.armor, def: "armor_2", qty: 1, rarity: 1, dur: 40, origin: "loadout" },
    { key: "bp", uid: p.bp, def: "backpack_1", qty: 1, rarity: 0, dur: 100, origin: "loadout" },
    { key: "p0", def: "ammo_light", qty: 30, rarity: 0, dur: 0, origin: "store" },
  ];
}

function snap(p: Player, s: { hopId: string; entryId: string; legNo: number; from: Room; to: string; res?: ResStack[]; guildId?: string | null }): TransitSnapshot {
  const items = gear(p);
  const res = s.res ?? [];
  const tier = L.byKey.get(s.from.key)!.tier;
  const tierMs: [number, number, number, number] = [0, 0, 0, 0];
  tierMs[tier - 1] = 5 * MIN;
  return {
    v: 1, hopId: s.hopId, entryId: s.entryId, legNo: s.legNo, userId: p.userId, nickname: p.nick, guildId: s.guildId ?? null, level: 1, guest: false,
    loadoutId: p.loadoutId, fromTile: s.from.key, fromSlot: slot(s.from.key, s.to), sessionMs: 5 * MIN, hp: 80, items, res, creditedTiers: 1 << tier, gateFlags: 0,
    leg: {
      legNo: s.legNo, matchId: s.from.matchId, tileKey: s.from.key, tier, enteredAtMs: MIN, leftAtMs: 6 * MIN,
      stats: { shotsFired: 4, dmgDealt: 30, containersSearched: 3, corpsesSearched: 0, bossKills: 0, npcKills: 2, guardKills: 0 }, tierMs, victims: [], kills: [], bossHits: [],
    },
    itemsHash: itemsHashOf(items, res),
  };
}

async function reserve(p: Player, entryId: string, from: Room, to: string, legNo: number, now = NOW) {
  const hopId = randomUUID();
  const out = await reserveHop(db, { hopId, entryId, userId: p.userId, legNo, fromMatch: from.matchId, toTile: to, slot: slot(from.key, to), kitCents: 5_000, clientMapHash: hashOf(to) }, now);
  return { hopId, res: out.res };
}

/** The oil event of B's cycle (the planner's row, written directly). */
async function oilOf(r: Room): Promise<string> {
  const t = L.byKey.get(r.key)!;
  const c = tileCycleNow(t.phase, NOW);
  const w = planWindow("oil", c.startsAt, c.wipeAt);
  const id = randomUUID();
  await db.execute(sql`
    insert into world_events (id, world_id, tile_key, tile_cycle, tier, kind, state, starts_at, ends_at, cap, seed_hash)
    values (${id}::uuid, ${W}, ${r.key}, ${r.cycle}, ${t.tier}, 'oil', 'ACTIVE', ${new Date(w.startsAt)}, ${new Date(w.endsAt)}, ${eventCapUnits("oil", 2)}, ${"0".repeat(64)})`);
  return id;
}

const unitsIn = async (ev: string) =>
  (await db.execute<{ state: string; match_id: string | null; n: number }>(sql`
    select state, match_id::text as match_id, count(*)::int as n from resource_units where event_id = ${ev}::uuid group by state, match_id`)).rows.map((r) => [r.state, r.match_id, Number(r.n)]);

test("commitHop with `res`: the units move A → B by seq, a buffered one is written in B, a foreign seq is dropped from the stored snapshot; the extract stashes them", async () => {
  assert.ok((await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW)).ok);
  const a = await room(A);
  const b = await room(B);
  const p = await player();
  const e = await enter(p, a);
  // A → B with the gear (no resources yet).
  const h1 = await reserve(p, e, a, B, 0);
  assert.equal(h1.res.status, "reserved", JSON.stringify(h1.res));
  assert.equal((await commitHop(db, { hopId: h1.hopId, snapshot: snap(p, { hopId: h1.hopId, entryId: e, legNo: 0, from: a, to: B }) }, NOW + 3_000)).status, 200);
  assert.equal((await arriveHop(db, { hopId: h1.hopId, matchId: b.matchId, by: "client" }, NOW + 4_000)).res.status, "arrived");
  // B's oil event mints 1…10 to him; 11 and 12 are still in the host's post buffer (no row yet).
  const ev = await oilOf(b);
  await mintResources(db, { eventId: ev, matchId: b.matchId, atMs: 0, units: Array.from({ length: 10 }, (_, k) => ({ seq: k + 1, userId: p.userId, entryId: e, guildId: null })) }, NOW + 5_000);
  // Seq 50 belongs to another carrier in another room: not in B — dropped.
  const other = await room("3,-1");
  await mintResources(db, { eventId: ev, matchId: b.matchId, atMs: 0, units: [{ seq: 50, userId: p.userId, entryId: e, guildId: null }] }, NOW + 5_000);
  await db.execute(sql`update resource_units set match_id = ${other.matchId}::uuid where event_id = ${ev}::uuid and seq = 50`);
  const res: ResStack[] = [{ ev, seqs: [...Array.from({ length: 10 }, (_, k) => k + 1), 11, 12, 50], def: "res_oil", mu: p.userId, mg: null, acq: ["mint"] }];
  // B → A with them.
  const h2 = await reserve(p, e, b, A, 1, NOW + 10_000);
  assert.equal(h2.res.status, "reserved", JSON.stringify(h2.res));
  const s2 = snap(p, { hopId: h2.hopId, entryId: e, legNo: 1, from: b, to: A, res });
  const c2 = await commitHop(db, { hopId: h2.hopId, snapshot: s2 }, NOW + 13_000);
  assert.equal(c2.status, 200, JSON.stringify(c2.res));
  const byRoom = (rows: Array<Array<string | number | null>>) => [...rows].sort((x, y) => (String(x[1]) < String(y[1]) ? -1 : 1));
  assert.deepEqual(byRoom(await unitsIn(ev)), byRoom([["in_raid", a.matchId, 12], ["in_raid", other.matchId, 1]]), "10 moved, 2 written in A, seq 50 left where it was");
  // The stored snapshot (what A checks at the arrival) keeps only what moved.
  const ar = await arriveHop(db, { hopId: h2.hopId, matchId: a.matchId, by: "client" }, NOW + 14_000);
  assert.equal(ar.res.status, "arrived", JSON.stringify(ar.res));
  if (ar.res.status !== "arrived") return;
  assert.deepEqual(ar.res.snapshot.res.flatMap((r) => r.seqs).sort((x, y) => x - y), Array.from({ length: 12 }, (_, k) => k + 1));
  assert.equal(ar.res.snapshot.itemsHash, itemsHashOf(ar.res.snapshot.items, ar.res.snapshot.res));
  const dropped = await db.execute<{ n: number }>(sql`select count(*)::int as n from resource_units where event_id = ${ev}::uuid and seq = 50 and match_id = ${other.matchId}::uuid`);
  assert.equal(Number(dropped.rows[0]!.n), 1);
  // The extract in A stashes the 12 with the extractor.
  const report: PlayerExitReport = {
    matchId: a.matchId, userId: p.userId, exit: "extract", atMs: 20 * MIN, kills: 0, level: 1, extracted: [], lost: [], destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0, npcKills: 0, guardKills: 0 }, entryId: e, enteredAtMs: MIN, victims: [],
    resources: ar.res.snapshot.res,
  };
  await applyExit(db, { ...report, legNo: 2 } as PlayerExitReport, new Date(NOW + 20 * MIN));
  const out = await db.execute<{ n: number; by: string }>(sql`
    select count(*)::int as n, min(extracted_by::text) as by from resource_units where event_id = ${ev}::uuid and state = 'in_stash' and owner = ${p.userId}::uuid`);
  assert.deepEqual([Number(out.rows[0]!.n), out.rows[0]!.by], [12, p.userId]);
  for (const x of resourceChecks) assert.equal((await db.transaction((tx) => x.run(tx))).count, 0, x.key);
  // The resource half of transit_conservation: the hop's 12 seqs are its journal's 10 `hop` rows and 2 `mint_late` rows
  // under the hop id; a move left out of the journal is caught.
  const j = await db.execute<{ reason: string; n: number }>(sql`
    select reason, count(*)::int as n from resource_unit_events where ref_id = ${h2.hopId} group by reason order by reason`);
  assert.deepEqual(j.rows.map((r) => [r.reason, Number(r.n)]), [["hop", 10], ["mint_late", 2]]);
  await db.execute(sql`delete from resource_unit_events where ref_id = ${h2.hopId} and reason = 'hop' and seq = 3`);
  const hopCheck = resourceChecks.find((x) => x.key === "resource_hop_conservation")!;
  const bad = await db.transaction((tx) => hopCheck.run(tx));
  assert.equal(bad.count, 1);
  assert.deepEqual(bad.sample, [h2.hopId]);
});

test("a player who left the session's guild reserves the next gate as a solo side, and the assignment names his entry", async () => {
  assert.ok((await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW)).ok);
  const a = await room(A);
  await room(B);
  const p = await player();
  const g = await guildOf(p, "LFT");
  const e = await enter(p, a);
  const ent = await db.execute<{ guild_id: string | null }>(sql`select guild_id::text as guild_id from raid_entries where entry_id = ${e}::uuid`);
  assert.equal(ent.rows[0]!.guild_id, g, "the entry's guild snapshot");
  const before = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW);
  assert.ok(before.ok && !(before.body.guildLeft ?? []).includes(e));
  // He leaves the guild mid-session.
  await db.execute(sql`delete from guild_members where user_id = ${p.userId}::uuid`);
  const afterLeave = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW + 1_000);
  assert.ok(afterLeave.ok && afterLeave.body.guildLeft?.includes(e), "the host hears of it (makeSolo)");
  const h = await reserve(p, e, a, B, 0);
  assert.equal(h.res.status, "reserved", JSON.stringify(h.res));
  const side = await db.execute<{ side: string }>(sql`select side from raid_hops where hop_id = ${h.hopId}::uuid`);
  assert.equal(side.rows[0]!.side, `u:${p.userId}`);
  // Rejoining later: the assignment stops naming him (the host's makeSolo is for good), and his extract still carries no
  // guild — a new membership (W's extractGuildOf, P-4 p. 3 `guild_changed`).
  await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${p.userId}::uuid, ${g}::uuid, 'member', ${new Date(NOW + 2_000)})`);
  const again = await hostAssignment(db, { host: HOST, world: W, digest: META.worldDigest }, NOW + 3_000);
  assert.ok(again.ok && !(again.body.guildLeft ?? []).includes(e));
  assert.equal(await extractGuildOf(db, e, p.userId), null);
});
