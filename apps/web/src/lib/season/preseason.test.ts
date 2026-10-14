/**
 * WP-1 preseason points fixes (docs/HEX_WORLD_PLAN.md §1, docs/GUILD_SEASON_RULES.md) against the
 * isolated test database (inventory/test-db.ts; needs migration 032 — `raid_entries.guild_id`).
 * The gaps of the «guild-season» code map (docs/code-maps/guild-season.md §5; plan WP-1 «Готово,
 * когда») are named per describe:
 *   - P-1  the session's guild is the snapshot taken at raid entry (joined / left / rejoined /
 *          disbanded mid-raid) — gap 8;
 *   - P-2  loot points only for uniques the game minted in this raid — gear handed over between
 *          guildmates (a loadout item) gives 0 — gap 4;
 *   - P-6, P-7  boss and PvP points only when the killer extracts — gap 5;
 *   - P-8  verified daily only for an 8-min raid, with the pass at entry, 24 h tenure, ≤ 20 a guild
 *          (also with exits settling at once) — gaps 1 (the uncapped bonus is bounded) and 2; the
 *          weekly knee itself (gap 1: no hard cap) is in season.test.ts and shared season.test.ts;
 *   - P-7  PvP: ≤ 10 counted kills a killer a day, one counted death a victim a day (also with two
 *          killers settling at once; a zero row is not counted), by the UTC day of the kill, not of
 *          the killer's exit; the victim's session guild founded ≥ 72 h ago — the session the kill
 *          ended, not a later re-entry of the same shard — gap 3;
 *   - P-15 every board place is unique at equal points, with the tie step;
 *   - §1   preseason points are season `s0`, apart from the pass; SPOILS_PRESEASON=0 resets the board;
 *          migration 032 only adds the snapshot column and fills it for entries in flight (on a
 *          rolled-back transaction: the test never leaves the schema changed); the preseason sweep
 *          moves the old web's points into s0 and never a Season 1 row; one verified bonus a day
 *          across the two ids;
 *   - the retry-grants cron (retryGrants) grants a stuck season pass once, also from overlapping
 *     runs — gap 10.
 * WP-11 runs these on the v1 engine (lib/season/award.ts, board.ts): every row is now written, also with 0 and
 * its zero_reason, so the helpers read the counted guild rows (points > 0, a guild); guild members are level 5
 * (P-1 `level`), entries are not on the free kit (P-3 `low_stake`), every guild is a legit P-7 victim (`legit`:
 * ≥ PVP.LEGIT_MIN_POINTS non-PvP points over 7 days) and victims stay ≥ PVP.VICTIM_MIN_SESSION_MS on the map;
 * the board reads the journal, and the lock-order tests follow v1's locks (the account's week rows, the
 * guild-day advisory lock of P-8) — the guild week rows are a cache now.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/season/preseason.test.ts
 */
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
delete process.env.SPOILS_PRESEASON;
process.env.GAME_SERVER_HMAC_SECRET ??= "season-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "season-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import {
  PRESEASON_NOTE,
  SEASON_RULES,
  STEPPE_BUDGET,
  WORLD,
  XP,
  compareGuilds,
  itemDef,
  seasonDay,
  tieLabel,
  seasonWeek,
  xpToNext,
  type EntryRequest,
  type EntryResponse,
  type PlayerExitReport,
  type SettledItem,
  type ShardOpenRequest,
} from "@extract/shared";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { Tx } from "../inventory/db";
import type { PoolClient } from "pg";
import { applyExit } from "../inventory/raids";
import { seasonScoredItemsCheck } from "../admin/invariants/season";
import { enterRaid, openShard } from "../inventory/world";
import { lockLoadout } from "../inventory/loadout";
import { fromRaidDur, itemRvValue } from "../economy/value";
import { PARAM, setParam } from "../economy/params";
import type { payLegs } from "../idos/store-pay";
import { payIntentWithIdos, retryGrants } from "../spoils-pay/ledger";
import { PRESEASON_ID, currentSeason, preseasonOn } from "./config";
import { startPassPurchase } from "./pass";
import { awardSessionPoints } from "./award";
import { seasonLeaderboard } from "./points";
import { seasonMe, seasonPublic } from "./season";
import { hasPass } from "./verified";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_guild_weeks, spoils_season_pool restart identity cascade`);
});

const SID = "tseason";
/** Points of the preseason are journaled as season `s0` (GS §1); the pass stays on SID. */
const PRE = PRESEASON_ID;
/** The rules book's numbers of the Steppe session (session-summary.ts: one T1 leg, bosses of the room's tier). */
const R = SEASON_RULES;
const EXTRACT = R.EXTRACT.BASE;
const BOSS_PTS = R.BOSS_POINTS[STEPPE_BUDGET.TIER];
const PVP_PTS = R.PVP_POINTS[1];
const DAY = 86_400_000;
const HOUR = 3_600_000;
const OLD = new Date(Date.now() - 4 * DAY);

/** Level 5: a member whose rows count for the guild (P-1 `level`). */
const level5 = (userId: string) => db.execute(sql`update users set xp = greatest(xp, ${XP_L5}), level = greatest(level, ${XP.PVP_VICTIM_MIN_LEVEL}) where id = ${userId}::uuid`);
/**
 * P-7: the guild is a legit victim guild — ≥ PVP.LEGIT_MIN_POINTS counted non-PvP points over the 7 days before
 * `at` — through one row of a season of its own (`legit`, never on these boards; the helpers skip it).
 */
const LEGIT = "legit";
async function legit(guildId: string, userId: string, at: Date = new Date(Date.now() - HOUR)): Promise<void> {
  await db.execute(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values (${LEGIT}, ${guildId}::uuid, ${userId}::uuid, 'extract', ${randomUUID()}, ${R.PVP.LEGIT_MIN_POINTS}, ${R.PVP.LEGIT_MIN_POINTS}, ${seasonWeek(at.getTime())}, ${at})`);
}
/** A guild founded `foundedAt` (default 4 days ago) whose members (level 5) joined then; a legit P-7 victim guild. */
async function guild(tag: string, members: readonly string[], foundedAt: Date = OLD): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${foundedAt})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${foundedAt})`);
    await level5(m);
  }
  if (members[0]) await legit(id, members[0]);
  return id;
}
const join = async (userId: string, guildId: string, at: Date = new Date()) => {
  await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${userId}::uuid, ${guildId}::uuid, 'member', ${at})`);
  await level5(userId);
};
const leave = (userId: string) => db.execute(sql`delete from guild_members where user_id = ${userId}::uuid`);
const givePass = (userId: string, at: Date = OLD) => db.execute(sql`insert into season_passes (season_id, user_id, created_at) values (${SID}, ${userId}::uuid, ${at})`);

/** Level 5 and an account older than 72 h: a ranked PvP victim. */
const XP_L5 = Array.from({ length: XP.PVP_VICTIM_MIN_LEVEL - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);
async function rankable(): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set xp = ${XP_L5}, created_at = ${new Date(Date.now() - XP.PVP_VICTIM_MIN_AGE_MS - HOUR)} where id = ${id}::uuid`);
  return id;
}

let cycleSeq = 640_400;
async function shard(): Promise<string> {
  const cycleId = cycleSeq++;
  const startsAt = cycleId * WORLD.CYCLE_MS;
  const req: ShardOpenRequest = {
    matchId: randomUUID(),
    cycleId,
    shard: 0,
    roomId: "room-preseason",
    mode: "live",
    mapId: "steppe",
    matchSeed: 7,
    startsAt,
    entryClosesAt: startsAt + WORLD.CYCLE_MS - WORLD.ENTRY_CLOSE_MS,
    endsAt: startsAt + WORLD.CYCLE_MS,
    boss: null,
    nextBoss: null,
    serverId: "eu-1",
    instanceId: "inst-1",
  };
  await openShard(db, req);
  return req.matchId;
}

async function enter(matchId: string, userId: string, loadoutId = ""): Promise<{ e: EntryRequest; r: EntryResponse }> {
  const e: EntryRequest = { matchId, entryId: randomUUID(), userId, loadoutId, atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  // Not the free kit (P-3 low_stake, P-7 victim_no_stake): these tests are about the other rules.
  await db.execute(sql`update raid_entries set free_kit = false where entry_id = ${e.entryId}::uuid`);
  return { e, r };
}

function exitOf(e: EntryRequest, onMapMin: number, over: Partial<PlayerExitReport> = {}): PlayerExitReport {
  return {
    matchId: e.matchId,
    userId: e.userId,
    entryId: e.entryId,
    exit: "extract",
    enteredAtMs: e.atMs,
    atMs: e.atMs + onMapMin * 60_000,
    kills: 0,
    level: 1,
    extracted: [],
    lost: [],
    destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
    ...over,
  };
}

/** Enter a fresh shard and leave it after `onMapMin` minutes. */
async function raid(userId: string, onMapMin: number, over: Partial<PlayerExitReport> = {}) {
  const { e } = await enter(await shard(), userId);
  return applyExit(db, exitOf(e, onMapMin, over));
}

type Row = { season_id: string; user_id: string; guild_id: string; source: string; ref_id: string; raw_points: number; points: number };
/** The counted guild rows of a player (v1 also writes 0 rows with their zero_reason and personal rows: not these). */
async function rows(userId: string): Promise<Row[]> {
  const r = await db.execute<Row>(sql`
    select season_id, user_id, guild_id, source, ref_id, raw_points, points from season_points
    where user_id = ${userId}::uuid and points > 0 and guild_id is not null and season_id <> ${LEGIT} order by id`);
  return r.rows.map((x) => ({ ...x, user_id: String(x.user_id), guild_id: String(x.guild_id), raw_points: Number(x.raw_points), points: Number(x.points) }));
}
const BOSS = (n: number) => ({ stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: n } });
const ofSource = async (userId: string, source: string) => (await rows(userId)).filter((r) => r.source === source);
const entryGuild = async (entryId: string) =>
  (await db.execute<{ guild_id: string | null }>(sql`select guild_id from raid_entries where entry_id = ${entryId}::uuid`)).rows[0]?.guild_id ?? null;
/** `fn` on one connection inside a transaction that is always rolled back (DDL included). */
async function rolledBack(fn: (q: PoolClient) => Promise<void>): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await fn(c);
  } finally {
    await c.query("rollback").catch(() => undefined);
    c.release();
  }
}
const nick = async (u: string) => (await db.execute<{ nickname: string }>(sql`select nickname from users where id = ${u}::uuid`)).rows[0]!.nickname;
const entryTime = async (entryId: string) =>
  new Date((await db.execute<{ created_at: Date | string }>(sql`select created_at from raid_entries where entry_id = ${entryId}::uuid`)).rows[0]!.created_at);

/**
 * A slow exit: `award` runs in a transaction that stays open, holding its locks, until `release()`.
 * `ready` resolves once `award` returned (and rejects if it threw, so a test fails instead of hanging).
 */
function heldExit<T>(award: (tx: Tx) => Promise<T>): { ready: Promise<void>; release: () => void; done: Promise<T> } {
  let credited!: () => void;
  const creditedP = new Promise<void>((r) => (credited = r));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const done = db.transaction(async (tx) => {
    const out = await award(tx);
    credited();
    await held;
    return out;
  });
  return { ready: Promise.race([creditedP, done.then(() => undefined)]), release, done };
}
/** True when `p` is still pending after `ms` (it waits on a lock). */
const stillPending = (p: Promise<unknown>, ms = 400) =>
  Promise.race([p.then(() => false, () => false), new Promise<boolean>((r) => setTimeout(() => r(true), ms))]);

// ---------------------------------------------------------------------------- P-1

describe("P-1: the guild snapshot at raid entry (gap 8)", () => {
  test("the entry stores the guild; the exit scores for it while the player stays", async () => {
    const a = await makeUser(db);
    const g = await guild("SNP", [a]);
    const { e } = await enter(await shard(), a);
    assert.equal(await entryGuild(e.entryId), g);
    await applyExit(db, exitOf(e, 9));
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.guild_id, r.points]), [["extract", g, EXTRACT]]);
  });

  test("joined a guild mid-raid: nothing for the new guild (no guild at entry)", async () => {
    const [lead, a] = [await makeUser(db), await makeUser(db)];
    const g = await guild("JNR", [lead]);
    const { e } = await enter(await shard(), a);
    assert.equal(await entryGuild(e.entryId), null);
    await join(a, g);
    await applyExit(db, exitOf(e, 9));
    assert.equal((await rows(a)).length, 0);
    // The next raid, entered as a member, scores.
    await raid(a, 9);
    assert.deepEqual((await rows(a)).map((r) => r.guild_id), [g]);
  });

  test("left mid-raid (and joined another), or the guild was disbanded: nothing for either guild", async () => {
    const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const g1 = await guild("LFT", [a, b]);
    const g2 = await guild("NXT", [c]);
    const m = await shard();
    const ea = (await enter(m, a)).e;
    const eb = (await enter(m, b)).e;
    await leave(a);
    await join(a, g2);
    await db.execute(sql`update guilds set disbanded_at = now() where id = ${g1}::uuid`);
    await applyExit(db, exitOf(ea, 9, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } }));
    await applyExit(db, exitOf(eb, 9));
    assert.equal((await rows(a)).length, 0);
    assert.equal((await rows(b)).length, 0);
  });

  test("left and rejoined the SAME guild mid-raid: nothing (a new membership after the entry)", async () => {
    const [lead, a] = [await makeUser(db), await makeUser(db)];
    const g = await guild("RJN", [lead, a]);
    await givePass(a);
    const { e } = await enter(await shard(), a);
    assert.equal(await entryGuild(e.entryId), g);
    await leave(a);
    await join(a, g);
    // An extract with a boss after 9 min: extract, boss and verified would all score without the rejoin.
    await applyExit(db, exitOf(e, 9, BOSS(1)));
    assert.equal((await rows(a)).length, 0, "guild_changed");
    // The next raid in the new membership scores (raid points need no tenure).
    await raid(a, 9, BOSS(1));
    assert.deepEqual((await rows(a)).map((r) => r.source).sort(), ["boss", "extract"]);
  });

  test("an entry the pre-WP-1 web admitted (no snapshot, its response names the tag) scores for that guild at the exit", async () => {
    // The old web keeps admitting entries between `psql 032` and the deploy (and during a rollback); one
    // that settles before preseason-sweep.sql fills its snapshot must not lose the raid's points.
    const [a, b, c, d, lead] = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = await guild("OLD", [lead, a, b, c]);
    const other = await guild("OTR", [await makeUser(db)]);
    const m = await shard();
    const ea = (await enter(m, a)).e; // stays in OLD → OLD
    const eb = (await enter(m, b)).e; // leaves OLD for OTR mid-raid → nothing
    const ec = (await enter(m, c)).e; // leaves and rejoins OLD mid-raid → nothing (a new membership)
    const ed = (await enter(m, d)).e; // no guild at entry, joins OLD mid-raid → nothing
    // What the old web wrote: no snapshot; the response carries the tag only when the player had a guild.
    await db.execute(sql`update raid_entries set guild_id = null where match_id = ${m}::uuid`);
    const tagOf = async (entryId: string) =>
      (await db.execute<{ tag: string | null }>(sql`select response->>'guild' as tag from raid_entries where entry_id = ${entryId}::uuid`)).rows[0]?.tag ?? null;
    assert.deepEqual([await tagOf(ea.entryId), await tagOf(eb.entryId), await tagOf(ec.entryId), await tagOf(ed.entryId)], ["OLD", "OLD", "OLD", null]);
    await leave(b);
    await join(b, other);
    await leave(c);
    await join(c, g);
    await join(d, g);
    for (const e of [ea, eb, ec, ed]) await applyExit(db, exitOf(e, 9));
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.guild_id]), [["extract", g]]);
    assert.deepEqual([(await rows(b)).length, (await rows(c)).length, (await rows(d)).length], [0, 0, 0]);
  });
});

// ---------------------------------------------------------------------------- P-6, P-7: killer extracts

describe("P-6, P-7: boss and PvP points only when the killer extracts (gap 5)", () => {
  test("a killer who dies or goes MIA after the kills scores nothing and spends no victim's day", async () => {
    const [k, k2] = [await makeUser(db), await makeUser(db)];
    await guild("DKA", [k]);
    await guild("DKB", [k2]);
    const v = await rankable();
    await guild("DKV", [v]);
    for (const exit of ["dead", "mia"] as const) {
      const m = await shard();
      await enter(m, v);
      const { e } = await enter(m, k);
      await applyExit(db, exitOf(e, 9, { exit, victims: [v], ...BOSS(1) }));
      await db.execute(sql`update raid_entries set status = 'exited' where match_id = ${m}::uuid`);
    }
    assert.deepEqual((await rows(k)).filter((r) => r.source === "boss" || r.source === "pvp"), []);
    const ranked = await db.execute<{ n: number }>(sql`select count(*)::int as n from pvp_kills where killer_id = ${k}::uuid and ranked`);
    assert.ok(ranked.rows[0]!.n >= 1, "the kill itself is still ranked (PvP XP)");
    // The victim's one counted death a day is still free: another guild's extracting killer scores it.
    const m = await shard();
    await enter(m, v);
    const { e } = await enter(m, k2);
    await applyExit(db, exitOf(e, 3, { victims: [v], ...BOSS(1) }));
    assert.deepEqual((await rows(k2)).map((r) => [r.source, r.points]), [["boss", BOSS_PTS], ["pvp", PVP_PTS]]);
  });
});

// ---------------------------------------------------------------------------- P-2

describe("P-2: loot points only for raid-found uniques (gap 4)", () => {
  test("a guildmate's loadout gear extracted by another member gives 0 loot points; a minted find counts", async () => {
    const [a, b] = [await makeUser(db), await makeUser(db)];
    await guild("GER", [a, b]);
    const rifle = await makeItem(db, { def: "rifle", rarity: 2, ownerId: b });
    const lock = await lockLoadout(db, b, [{ key: "w1", itemId: rifle, def: "rifle", qty: 1 }]);
    assert.ok(lock.ok, JSON.stringify(lock));
    const m = await shard();
    const eb = await enter(m, b, lock.ok ? lock.loadoutId : "");
    const gun = eb.r.snapshot!.entries.find((x) => x.uid === rifle)!;
    const ea = (await enter(m, a)).e;
    // B hands the rifle over in the raid; A extracts it (it moves to A's stash, as before).
    const handed: SettledItem = { uid: rifle, def: "rifle", qty: 1, rarity: 2, dur: gun.dur };
    await applyExit(db, exitOf(ea, 9, { extracted: [handed] }));
    const own = await db.execute<{ owner_id: string; state: string }>(sql`select owner_id, state from items where id = ${rifle}::uuid`);
    assert.deepEqual([String(own.rows[0]!.owner_id), own.rows[0]!.state], [a, "in_stash"]);
    assert.deepEqual((await ofSource(a, "extract")).map((r) => r.points), [EXTRACT], "no loot points for handed-over gear");

    // A rifle the game minted in this raid and A picked up first (loot v2 find) is raid-found: RV × durability counts.
    const minted = randomUUID();
    const find: SettledItem = { uid: minted, def: "rifle", qty: 1, rarity: 2, dur: gun.dur };
    const value = itemRvValue({ def: "rifle", rarity: 2, dur: fromRaidDur("rifle", gun.dur) });
    const want = EXTRACT + Math.min(R.EXTRACT.LOOT_MAX, Math.floor(value / R.LOOT_PER_POINT));
    assert.ok(want > EXTRACT, "the test rifle is worth loot points");
    const ef = (await enter(await shard(), a)).e;
    const mint = (uid: string, by: string, entry: string) => ({ uid, src: "mint" as const, cls: "tradable" as const, tier: 2 as const, by, entry, atMs: 1 });
    await applyExit(db, exitOf(ef, 9, { extracted: [find], finds: [mint(minted, a, ef.entryId)] }));
    assert.deepEqual((await ofSource(a, "extract")).map((r) => r.points), [EXTRACT, want]);
    const row = await db.execute<{ found_by: string; found_entry_id: string; scored_at: Date | null; origin: string }>(
      sql`select found_by, found_entry_id, scored_at, origin from items where id = ${minted}::uuid`,
    );
    assert.deepEqual([String(row.rows[0]!.found_by), String(row.rows[0]!.found_entry_id), row.rows[0]!.origin], [a, ef.entryId, "mint"]);
    assert.ok(row.rows[0]!.scored_at, "scored once: scored_at is set");
    // GS §8.10: every uid with scored_at is in exactly one extract row (its session's).
    const scoredCheck = () => db.transaction((tx) => seasonScoredItemsCheck.run(tx as never));
    assert.equal((await scoredCheck()).count, 0);
    // A find B picked up first, extracted by A (handed over in the raid): created for A, 0 loot points.
    const byB = randomUUID();
    const eh = (await enter(await shard(), a)).e;
    await applyExit(db, exitOf(eh, 9, { extracted: [{ ...find, uid: byB }], finds: [mint(byB, b, randomUUID())] }));
    assert.equal((await ofSource(a, "extract")).at(-1)!.points, EXTRACT, "found by someone else");
    const hb = await db.execute<{ owner_id: string; scored_at: Date | null }>(sql`select owner_id, scored_at from items where id = ${byB}::uuid`);
    assert.deepEqual([String(hb.rows[0]!.owner_id), hb.rows[0]!.scored_at], [a, null]);
    const stray = await makeItem(db, { def: "rifle", rarity: 2, ownerId: a });
    await db.execute(sql`update items set scored_at = now() where id = ${stray}::uuid`);
    assert.equal((await scoredCheck()).count, 1, "an item marked scored without an extract row of its session is caught");
    await db.execute(sql`update items set scored_at = null where id = ${stray}::uuid`);
    // A's own stash rifle (now in A's loadout) extracted again: 0 loot points.
    const relock = await lockLoadout(db, a, [{ key: "w1", itemId: rifle, def: "rifle", qty: 1 }]);
    assert.ok(relock.ok);
    const er = await enter(await shard(), a, relock.ok ? relock.loadoutId : "");
    const g2 = er.r.snapshot!.entries.find((x) => x.uid === rifle)!;
    await applyExit(db, exitOf(er.e, 9, { extracted: [{ uid: rifle, def: "rifle", qty: 1, rarity: 2, dur: g2.dur }] }));
    assert.equal((await ofSource(a, "extract")).at(-1)!.points, EXTRACT);
  });

  test("P-3 V: found junk counts at its base price (ITEM_DEFS.value) — autosell_mult and the free kit's ×0.5 sale do not touch it; the free kit is low_stake ×0.5 once", async () => {
    const a = await makeUser(db);
    await guild("JNK", [a]);
    // A low autosell multiplier: the CR the player gets halves, the season's V does not.
    await setParam(db, PARAM.AUTOSELL_MULT, 0.5);
    const gpu = itemDef("junk_gpu")!.value!;
    const wires = itemDef("junk_wires")!.value!;
    const extracted: SettledItem[] = [
      { uid: "", def: "junk_gpu", qty: 1, rarity: 0, dur: 0, foundQty: 1 },
      { uid: "", def: "junk_wires", qty: 5, rarity: 0, dur: 0, foundQty: 4 },
      { uid: "", def: "junk_bolts", qty: 3, rarity: 0, dur: 0, foundQty: 0 },
    ];
    const v = gpu + 4 * wires;
    const raw = Math.min(R.EXTRACT.MAX, EXTRACT + R.DEPTH[1] + Math.min(R.EXTRACT.LOOT_MAX, Math.floor(v / R.LOOT_PER_POINT)));
    const autosellRaw = EXTRACT + R.DEPTH[1] + Math.floor(Math.floor(v * 0.5) / R.LOOT_PER_POINT);
    assert.ok(raw > autosellRaw, "the test haul tells the base price from the autosell CR");
    await raid(a, 9, { extracted });
    const ex = async () =>
      (await db.execute<{ raw_points: number; points: number; zero_reason: string | null }>(sql`
        select raw_points, points, zero_reason from season_points where user_id = ${a}::uuid and source = 'extract' and season_id <> ${LEGIT} order by id`)).rows.map(
        (r) => [Number(r.raw_points), Number(r.points), r.zero_reason],
      );
    assert.deepEqual(await ex(), [[raw, raw, null]]);
    const cr = await db.execute<{ paid: number }>(sql`select coalesce(sum(delta), 0)::int as paid from credit_ledger where user_id = ${a}::uuid and reason = 'autosell'`);
    assert.equal(Number(cr.rows[0]!.paid), Math.floor(gpu * 0.5) + Math.floor(5 * wires * 0.5) + Math.floor(3 * itemDef("junk_bolts")!.value! * 0.5), "the player is paid the autosell CR of every line");
    // The free kit: the sale is ×FREE_KIT.AUTOSELL_MULT again, the season row is ×LOW_STAKE_MULT once on the same V.
    const { e } = await enter(await shard(), a);
    await db.execute(sql`update raid_entries set free_kit = true where entry_id = ${e.entryId}::uuid`);
    await applyExit(db, exitOf(e, 9, { extracted }));
    assert.deepEqual((await ex())[1], [raw, Math.floor(raw * R.LOW_STAKE_MULT), "low_stake"]);
  });
});

// ---------------------------------------------------------------------------- P-8

describe("P-8: verified daily (gaps 1, 2)", () => {
  test("only for a raid of 8+ min (any outcome)", async () => {
    const [short, ok] = [await makeUser(db), await makeUser(db)];
    await guild("VDS", [short, ok]);
    await givePass(short);
    await givePass(ok);
    await raid(short, 7.9, { exit: "dead" });
    await raid(short, 3);
    assert.equal((await ofSource(short, "verified_daily")).length, 0, "a short raid gives no verified bonus");
    await raid(ok, XP.MIN_ONMAP_MS / 60_000, { exit: "dead" });
    assert.deepEqual((await ofSource(ok, "verified_daily")).map((r) => r.points), [R.VERIFIED_DAILY]);
  });

  test("the pass must be held at entry; 24 h in the guild at entry", async () => {
    const [lead, late, fresh, vet] = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = await guild("VDT", [lead, late]);
    // Bought mid-raid.
    const { e } = await enter(await shard(), late);
    await givePass(late, new Date(Date.now() + 60_000));
    await applyExit(db, exitOf(e, 9));
    assert.equal((await ofSource(late, "verified_daily")).length, 0);
    // Joined 23 h ago / 25 h ago.
    await join(fresh, g, new Date(Date.now() - 23 * HOUR));
    await join(vet, g, new Date(Date.now() - 25 * HOUR));
    await givePass(fresh);
    await givePass(vet);
    await raid(fresh, 9);
    await raid(vet, 9);
    assert.equal((await ofSource(fresh, "verified_daily")).length, 0);
    assert.equal((await ofSource(vet, "verified_daily")).length, 1);
  });

  test("at most 20 verified bonuses a guild a day", async () => {
    const v = await makeUser(db);
    const g = await guild("VDM", [v]);
    await givePass(v);
    for (let i = 0; i < R.VERIFIED_DAILY_MAX; i++) {
      const u = await makeUser(db);
      await db.execute(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values (${PRE}, ${g}::uuid, ${u}::uuid, 'verified_daily', ${`fill:${i}`}, 5, 5, current_date, now())`);
    }
    await raid(v, 9);
    assert.equal((await ofSource(v, "verified_daily")).length, 0);
  });

  test("the guild's last bonus of the day goes to one of two exits settling at the same moment (the guild-day lock)", async () => {
    const [a1, a2] = [await makeUser(db), await makeUser(db)];
    const g = await guild("VDC", [a1, a2]);
    await givePass(a1);
    await givePass(a2);
    for (let i = 0; i < R.VERIFIED_DAILY_MAX - 1; i++) {
      const u = await makeUser(db);
      await db.execute(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values (${PRE}, ${g}::uuid, ${u}::uuid, 'verified_daily', ${`fill:${i}`}, 5, 5, ${seasonWeek(Date.now())}, now())`);
    }
    const m = await shard();
    await enter(m, a1);
    const e2 = (await enter(m, a2)).e;
    // a1's exit (a 9-min death: only the bonus) pauses inside its award — after it took the guild's P-8 day lock
    // (award.ts: an advisory lock on season:guild:day — no hot row per guild) and wrote the day's 20th bonus …
    const week = seasonWeek(Date.now());
    const day = seasonDay(Date.now());
    const first = heldExit(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${727_102}, hashtext(${`${PRE}:${g.toLowerCase()}:${day}`}))`);
      await tx.execute(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values (${PRE}, ${g}::uuid, ${a1}::uuid, 'verified_daily', ${`${PRE}:${day}:${a1}`}, 5, 5, ${week}, now())`);
    });
    await first.ready;
    // … while a2's 9-min death settles: it must wait for the guild's day count.
    const second = applyExit(db, exitOf(e2, 9, { exit: "dead" }));
    const waited = await stillPending(second);
    first.release();
    await Promise.all([first.done, second]);
    assert.equal(waited, true, "a2's exit waits on the guild's day lock");
    assert.equal((await ofSource(a1, "verified_daily")).length, 1);
    assert.equal((await ofSource(a2, "verified_daily")).length, 0, "verified_guild_max");
    const zero = await db.execute<{ reason: string }>(sql`select zero_reason as reason from season_points where user_id = ${a2}::uuid and source = 'verified_daily'`);
    assert.deepEqual(zero.rows.map((r) => r.reason), ["verified_guild_max"], "the zero row says why");
    const today = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from season_points where guild_id = ${g}::uuid and source = 'verified_daily' and points > 0`);
    assert.equal(today.rows[0]!.n, R.VERIFIED_DAILY_MAX);
  });
});

// ---------------------------------------------------------------------------- P-7

describe("P-7: PvP day limits and the victim's guild (gap 3)", () => {
  /** `victims` (each entered into the killer's shard) killed in one exit of `killer`, who extracts; they die there. */
  async function kills(killer: string, victims: readonly string[]) {
    const m = await shard();
    for (const v of victims) await enter(m, v);
    const { e } = await enter(m, killer);
    await applyExit(db, exitOf(e, 3, { victims: [...victims] }));
    await db.execute(sql`update raid_entries set status = 'exited' where match_id = ${m}::uuid`);
  }

  test("≤ 10 counted kills a killer a day; one counted death a victim a day, from any killer", async () => {
    const [k, k2] = [await makeUser(db), await makeUser(db)];
    await guild("KGA", [k]);
    await guild("KGB", [k2]);
    const vs = [];
    for (let i = 0; i < R.PVP.KILLER_DAILY + 2; i++) vs.push(await rankable());
    await guild("VGA", vs);
    await kills(k, vs);
    const counted = await ofSource(k, "pvp");
    assert.equal(counted.length, R.PVP.KILLER_DAILY, "killer_daily");
    assert.ok(counted.every((r) => r.points === PVP_PTS && r.ref_id.startsWith("kill:")));
    // Another killer the same day: vs[0] already counted today; vs[11] did not (the first killer was capped).
    await kills(k2, [vs[0]!, vs.at(-1)!]);
    assert.equal((await ofSource(k2, "pvp")).length, 1, "victim_daily");
    // The first killer stays capped today.
    const fresh = await rankable();
    await guild("VGB", [fresh]);
    await kills(k, [fresh]);
    assert.equal((await ofSource(k, "pvp")).length, R.PVP.KILLER_DAILY);
  });

  test("the victim's session guild: another guild founded ≥ 72 h ago; the snapshot, not the live guild", async () => {
    const [k, mate] = [await makeUser(db), await rankable()];
    await guild("OWN", [k, mate]);
    const young = await rankable();
    await guild("YNG", [young], new Date(Date.now() - R.PVP.VICTIM_GUILD_MIN_AGE_MS + HOUR));
    const [joiner, leaver] = [await rankable(), await rankable()];
    const vg = await guild("VIC", [leaver]);
    // joiner enters without a guild and joins mid-raid; leaver enters in VIC and leaves mid-raid.
    const m = await shard();
    for (const v of [mate, young, joiner, leaver]) await enter(m, v);
    await join(joiner, vg);
    await leave(leaver);
    const { e } = await enter(m, k);
    await applyExit(db, exitOf(e, 3, { victims: [mate, young, joiner, leaver] }));
    const pvp = await ofSource(k, "pvp");
    assert.equal(pvp.length, 1, "only the leaver (VIC at entry) counts");
    const kill = await db.execute<{ victim_id: string }>(sql`select victim_id from pvp_kills where 'kill:' || id::text = ${pvp[0]!.ref_id}`);
    assert.equal(String(kill.rows[0]!.victim_id), leaver);
  });

  test("the victim's guild is the one of the session the kill ended, not a later re-entry of the same shard", async () => {
    const k = await makeUser(db);
    const [v, w] = [await rankable(), await rankable()];
    await guild("KIL", [k, v]); // v dies to its own guildmate: never a season kill
    const other = await guild("ALT", [await makeUser(db)]); // an old guild
    const m = await shard();
    const { e } = await enter(m, k);
    const v1 = (await enter(m, v)).e;
    // v dies to k (its death settles), switches to ALT and re-enters the same shard before k extracts.
    await applyExit(db, exitOf(v1, 3, { exit: "dead", killedBy: await nick(k), killedByRole: 0 }));
    await leave(v);
    await join(v, other);
    const v2 = (await enter(m, v)).e;
    assert.equal(await entryGuild(v2.entryId), other);
    // w died there too, its report naming no `k` (an older server, a renamed killer): a death in k's
    // session still decides w's guild (WGD, old enough) — it counts.
    await guild("WGD", [w]);
    const w1 = (await enter(m, w)).e;
    await applyExit(db, exitOf(w1, 3, { exit: "dead", killedBy: "SomeoneElse", killedByRole: 0 }));
    await applyExit(db, exitOf(e, 9, { victims: [v, w] }));
    const pvp = await ofSource(k, "pvp");
    assert.equal(pvp.length, 1, "only w counts: v's killed session was in the killer's own guild");
    const kill = await db.execute<{ victim_id: string }>(sql`select victim_id from pvp_kills where 'kill:' || id::text = ${pvp[0]!.ref_id}`);
    assert.equal(String(kill.rows[0]!.victim_id), w);
  });

  test("a kill whose row a later limit zeroes is not a counted death: another guild still scores the victim", async () => {
    const [first, other] = [await makeUser(db), await makeUser(db)];
    await guild("CPD", [first]);
    await guild("OTH", [other]);
    const v = await rankable();
    await guild("VCP", [v]);
    await kills(first, [v]);
    // S1's account_week_max writes such a row with 0 points (the preseason has no cap and writes none).
    await db.execute(sql`update season_points set points = 0 where user_id = ${first}::uuid and source = 'pvp'`);
    await kills(other, [v]);
    assert.deepEqual((await ofSource(other, "pvp")).map((r) => r.points), [PVP_PTS], "the victim's day was not spent");
    // The counted death is now spent: a third guild gets nothing for the same victim today.
    const third = await makeUser(db);
    await guild("THR", [third]);
    await kills(third, [v]);
    assert.equal((await ofSource(third, "pvp")).length, 0);
  });

  test("the day limits count by the UTC day of the kill, not of the killer's exit (a kill settled after midnight)", async () => {
    const [k1, k2] = [await makeUser(db), await makeUser(db)];
    await guild("KDA", [k1]);
    await guild("KDB", [k2]);
    const v = await rankable();
    await guild("KDV", [v]);
    // k1 kills v in the first shard; v's death settles at once (`died`), k1 stays on the map.
    const m1 = await shard();
    const e1 = (await enter(m1, k1)).e;
    const v1 = (await enter(m1, v)).e;
    const died = new Date();
    await applyExit(db, exitOf(v1, 3, { exit: "dead", killedBy: await nick(k1), killedByRole: 0 }), died);
    // v re-enters another shard the same day and dies to k2, who extracts at once: v's counted death of the day.
    const m2 = await shard();
    const e2 = (await enter(m2, k2)).e;
    const v2 = (await enter(m2, v)).e;
    const died2 = new Date();
    await applyExit(db, exitOf(v2, 3, { exit: "dead", killedBy: await nick(k2), killedByRole: 0 }), died2);
    await applyExit(db, exitOf(e2, 9, { victims: [v] }), new Date(died2.getTime() + 1_000));
    const k2Row = await db.execute<{ at: Date | string; week: string }>(sql`select at, week::text as week from season_points where user_id = ${k2}::uuid and source = 'pvp'`);
    assert.equal(k2Row.rows.length, 1);
    assert.equal(new Date(k2Row.rows[0]!.at).getTime(), died2.getTime(), "the row's time is the kill (v's death), not the exit");
    assert.equal(k2Row.rows[0]!.week, seasonWeek(died2.getTime()));
    // k1 extracts a day later (past midnight UTC): the kill happened on v's counted day — victim_daily.
    await applyExit(db, exitOf(e1, 9, { victims: [v] }), new Date(died.getTime() + DAY));
    assert.equal((await ofSource(k1, "pvp")).length, 0, "counted by the kill's day, not the exit's");
  });

  test("two killers of one victim settling at the same moment: one counted death (the victim's advisory lock)", async () => {
    const [k1, k2] = [await makeUser(db), await makeUser(db)];
    const g1 = await guild("PLA", [k1]);
    await guild("PLB", [k2]);
    const v = await rankable();
    await guild("PLV", [v]);
    // v dies to k1 in one shard, re-enters another and dies to k2 there; both killers extract at once.
    const m1 = await shard();
    const e1 = (await enter(m1, k1)).e;
    const v1 = (await enter(m1, v)).e;
    await applyExit(db, exitOf(v1, 3, { exit: "dead", killedBy: await nick(k1), killedByRole: 0 }));
    const m2 = await shard();
    const e2 = (await enter(m2, k2)).e;
    await enter(m2, v);
    // k1's exit holds its transaction open after crediting the kill (as a slow exit would) …
    const kill = await db.execute<{ id: number }>(sql`
      insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at)
      values (${k1}::uuid, ${v}::uuid, ${m1}::uuid, ${e1.entryId}::uuid, true, now()) returning id`);
    const enteredAt = await entryTime(e1.entryId);
    const first = heldExit((tx) =>
      awardSessionPoints(tx, {
        level: XP.PVP_VICTIM_MIN_LEVEL,
        userId: k1,
        entryId: e1.entryId,
        matchId: m1,
        sessionGuildId: g1,
        enteredAt,
        exit: "extract",
        onMapMs: 3 * 60_000,
        lootCr: 0,
        bossKills: 0,
        rankedKills: [{ killId: Number(kill.rows[0]!.id), victimId: v }],
        now: new Date(),
      }),
    );
    await first.ready;
    // … while k2's exit (the real path) settles: it must wait for k1's verdict on v's day.
    const second = applyExit(db, exitOf(e2, 9, { victims: [v] }));
    const waited = await stillPending(second);
    first.release();
    const [a] = await Promise.all([first.done, second]);
    assert.equal(waited, true, "k2's exit waits on the victim's lock");
    assert.equal(a.pvp, PVP_PTS);
    assert.equal((await ofSource(k2, "pvp")).length, 0, "victim_daily: one counted death");
    const counted = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from season_points p join pvp_kills k on p.ref_id = 'kill:' || k.id::text
      where p.source = 'pvp' and p.points > 0 and k.victim_id = ${v}::uuid`);
    assert.equal(counted.rows[0]!.n, 1);
  });

  test("a kill before Monday 00:00 UTC settled after it: the exit locks the killer's week rows in week order (no deadlock)", async () => {
    // Last week's Monday, always in the past; both guilds are older than the P-7 72 h at the exit.
    const monday = Date.parse(`${seasonWeek(Date.now())}T00:00:00Z`) - 7 * DAY;
    const founded = new Date(monday - 10 * DAY);
    const k = await makeUser(db);
    const g = await guild("WKO", [k], founded);
    const v = await rankable();
    const vg = await guild("WKV", [v], founded);
    const killAt = new Date(monday - 60_000); // Sunday 23:59 UTC: the week before
    const exitAt = new Date(monday + 10 * 60_000); // settled in the new week
    await legit(vg, v, new Date(killAt.getTime() - HOUR)); // the victim guild was legit at the kill
    const [wPrev, wNow] = [seasonWeek(killAt.getTime()), seasonWeek(exitAt.getTime())];
    assert.ok(wPrev < wNow);
    const m = await shard();
    const at = (min: number) => new Date(monday + min * 60_000);
    const ek: EntryRequest = { matchId: m, entryId: randomUUID(), userId: k, loadoutId: "", atMs: 60_000, targets: 30, bossAlive: true };
    const ev: EntryRequest = { ...ek, entryId: randomUUID(), userId: v };
    assert.equal((await enterRaid(db, ek, at(-20))).status, "accepted");
    assert.equal((await enterRaid(db, ev, at(-15))).status, "accepted");
    await db.execute(sql`update raid_entries set free_kit = false where match_id = ${m}::uuid`);
    await applyExit(db, exitOf(ev, 3, { exit: "dead", killedBy: await nick(k), killedByRole: 0 }), killAt);
    const kill = await db.execute<{ id: number }>(sql`
      insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at)
      values (${k}::uuid, ${v}::uuid, ${m}::uuid, ${ek.entryId}::uuid, true, ${exitAt}) returning id`);
    // v1 locks the account's week rows (P-11, season_user_weeks) — never a hot row per guild.
    await db.execute(sql`insert into season_user_weeks (season_id, user_id, week) values (${PRE}, ${k}::uuid, ${wPrev}), (${PRE}, ${k}::uuid, ${wNow})`);
    const lockRow = (week: string, nowait = "") => `select 1 from season_user_weeks where season_id = '${PRE}' and user_id = '${k}' and week = '${week}' for update ${nowait}`;
    // Another session of the killer's account holds last week's row (say a late kill of that week) …
    const holder = await pool.connect();
    const probe = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query(lockRow(wPrev));
      // … while this exit (extract points this week, the kill last week) settles.
      const exit = db.transaction((tx) =>
        awardSessionPoints(tx, {
          userId: k,
          entryId: ek.entryId,
          matchId: m,
          sessionGuildId: g,
          enteredAt: at(-20),
          exit: "extract",
          onMapMs: 10 * 60_000,
          lootCr: 0,
          bossKills: 0,
          rankedKills: [{ killId: Number(kill.rows[0]!.id), victimId: v }],
          level: XP.PVP_VICTIM_MIN_LEVEL,
          now: exitAt,
        }),
      );
      assert.equal(await stillPending(exit), true, "waits on last week's row");
      // It waits before taking this week's row: another session can still lock it, so the two never hold the
      // rows in opposite order.
      await probe.query("begin");
      await probe.query(lockRow(wNow, "nowait"));
      await probe.query("rollback");
      await holder.query("rollback");
      const out = await exit;
      assert.deepEqual([out.extract, out.pvp], [EXTRACT, PVP_PTS]);
    } finally {
      await probe.query("rollback").catch(() => undefined);
      await holder.query("rollback").catch(() => undefined);
      probe.release();
      holder.release();
    }
    const weeks = await db.execute<{ source: string; week: string }>(sql`
      select source, week::text as week from season_points where user_id = ${k}::uuid and season_id = ${PRE} order by source`);
    assert.deepEqual(weeks.rows.map((r) => [r.source, r.week]), [["extract", wNow], ["pvp", wPrev]]);
  });
});

// ---------------------------------------------------------------------------- P-15

describe("P-15: unique places", () => {
  test("equal points: founding date, then guild id; every rank once; the tie step is named", async () => {
    const users = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const sameDay = new Date(Date.now() - 2 * DAY);
    const top = await guild("TOP", [users[0]!]);
    const older = await guild("OLD", [users[1]!], new Date(Date.now() - 3 * DAY));
    const twinA = await guild("TWA", [users[2]!], sameDay);
    const twinB = await guild("TWB", [users[3]!], sameDay);
    // v1 reads the journal: one row each, all at the same instant (reached_at and donations tie too).
    const at = new Date(Date.now() - HOUR);
    for (const [k, [g, p]] of ([[top, 100], [older, 50], [twinA, 50], [twinB, 50]] as const).entries()) {
      await db.execute(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values (${PRE}, ${g}::uuid, ${users[k]!}::uuid, 'extract', ${randomUUID()}, ${p}, ${p}, ${seasonWeek(at.getTime())}, ${at})`);
    }
    const board = await seasonLeaderboard(db, currentSeason(), users[3]!);
    assert.deepEqual(board.rows.map((r) => r.rank), [1, 2, 3, 4]);
    const twins = [twinA, twinB].sort();
    const tagOf = new Map([[top, "TOP"], [older, "OLD"], [twinA, "TWA"], [twinB, "TWB"]]);
    assert.deepEqual(board.rows.map((r) => r.tag), ["TOP", "OLD", tagOf.get(twins[0]!), tagOf.get(twins[1]!)]);
    assert.deepEqual(board.rows.map((r) => r.tie), [null, "founded", "guild_id", "guild_id"]);
    assert.equal(board.mine?.rank, board.rows.find((r) => r.tag === "TWB")!.rank);
    // The board's order is the rules book's comparator (compareGuilds).
    const keys = [
      { score: 100, reachedAt: at.getTime(), donatePoints: 0, foundedAt: OLD.getTime(), guildId: top, tag: "TOP" },
      { score: 50, reachedAt: at.getTime(), donatePoints: 0, foundedAt: Date.now() - 3 * DAY, guildId: older, tag: "OLD" },
      { score: 50, reachedAt: at.getTime(), donatePoints: 0, foundedAt: sameDay.getTime(), guildId: twinA, tag: "TWA" },
      { score: 50, reachedAt: at.getTime(), donatePoints: 0, foundedAt: sameDay.getTime(), guildId: twinB, tag: "TWB" },
    ].reverse();
    assert.deepEqual(keys.sort(compareGuilds).map((k) => k.tag), board.rows.map((r) => r.tag));
    assert.match(tieLabel("guild_id"), /^Tied on points/);
    assert.equal(board.rows[2]!.tieLabel, tieLabel("guild_id"));
  });
});

// ---------------------------------------------------------------------------- §1: s0

describe("GS §1: preseason points are season s0", () => {
  test("points go to s0 while the pass stays on the season id; SPOILS_PRESEASON=0 starts a fresh board", async () => {
    const a = await makeUser(db);
    const g = await guild("PRS", [a]);
    await givePass(a);
    assert.deepEqual([currentSeason().id, currentSeason().pointsId], [SID, PRE]);
    await raid(a, 9, BOSS(1));
    assert.deepEqual([...new Set((await rows(a)).map((r) => r.season_id))], [PRE]);
    const vd = (await ofSource(a, "verified_daily"))[0]!;
    assert.equal(vd.ref_id, `${PRE}:${seasonDay(Date.now())}:${a}`);
    const pre = await seasonPublic(db, a, Date.now());
    assert.deepEqual(pre.leaderboard.map((r) => [r.tag, r.verified]), [["PRS", 1]], "the board reads s0, verified by the SID pass");
    const preMe = await seasonMe(db, a, Date.now());
    assert.equal(preMe.pass.has, true);
    assert.ok(preMe.myPoints > 0);
    // The hex world launches: SPOILS_PRESEASON=0. The s0 rows stay in the journal; the board is fresh.
    process.env.SPOILS_PRESEASON = "0";
    try {
      const s1 = currentSeason();
      assert.deepEqual([s1.id, s1.pointsId, s1.preseason], [SID, SID, false]);
      assert.deepEqual((await seasonPublic(db, a, Date.now())).leaderboard, []);
      assert.equal((await seasonMe(db, a, Date.now())).myPoints, 0);
      assert.equal((await seasonMe(db, a, Date.now())).pass.has, true, "the preseason pass is valid for Season 1");
      await raid(a, 3, BOSS(1));
      const after = await rows(a);
      assert.deepEqual(after.filter((r) => r.season_id === SID).map((r) => [r.source, r.guild_id]), [["boss", g]]);
      assert.equal(after.filter((r) => r.season_id === PRE).length, 3, "s0 kept: extract, boss, verified");
      assert.deepEqual((await seasonPublic(db, a, Date.now())).leaderboard.map((r) => [r.tag, r.points]), [["PRS", BOSS_PTS]]);
    } finally {
      delete process.env.SPOILS_PRESEASON;
    }
  });

  test("migration 032 only extends: the snapshot column and its fill for entries in flight, idempotent (on a rolled-back copy)", async () => {
    const [a, b, c, d, lead] = [await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = await guild("MIG", [lead, a, c]);
    const m = await shard();
    const ea = (await enter(m, a)).e; // active, in MIG since before the entry → MIG
    const eb = (await enter(m, b)).e; // active, no guild → none
    const ec = (await enter(m, c)).e; // exited → never touched
    await db.execute(sql`update raid_entries set status = 'exited' where entry_id = ${ec.entryId}::uuid`);
    const ed = (await enter(m, d)).e; // active, joined MIG mid-raid → none (P-1)
    await join(d, g);
    const el = (await enter(m, lead)).e; // active, snapshot already written → kept as is
    const file = readFileSync(new URL("../../../migrations/032_preseason.sql", import.meta.url), "utf8");
    // The database as it was before 032 — on one connection, in a transaction that is always rolled
    // back: the dropped column cannot outlive the test (an assertion, a crash, a killed process).
    await rolledBack(async (q) => {
      await q.query("alter table raid_entries drop column guild_id");
      await q.query("drop index pvp_kills_victim_idx; drop index season_points_verified_day_idx");
      const other = randomUUID();
      // Every transaction of the file runs inside this one (a `commit` left in would end it for real).
      const body = file.replace(/^begin;$/gm, "").replace(/^commit;$/gm, "");
      assert.doesNotMatch(body, /^\s*(begin|commit)\s*;/im);
      await q.query(body);
      // The two read paths of GS P-7 / P-8 get their indexes back, with the names the schema has.
      const idx = await q.query<{ indexname: string; indexdef: string }>(
        "select indexname, indexdef from pg_indexes where indexname in ('pvp_kills_victim_idx', 'season_points_verified_day_idx') order by indexname",
      );
      assert.deepEqual(
        idx.rows.map((r) => r.indexname),
        ["pvp_kills_victim_idx", "season_points_verified_day_idx"],
      );
      assert.match(idx.rows[1]!.indexdef, /\(season_id, guild_id, at\) WHERE \(source = 'verified_daily'::text\)/);
      await q.query("update raid_entries set guild_id = $1 where entry_id = $2", [other, el.entryId]);
      await q.query(body); // a re-run (before or after the deploy) changes nothing
      const r = await q.query<{ entry_id: string; guild_id: string | null }>("select entry_id, guild_id from raid_entries where match_id = $1", [m]);
      const by = new Map(r.rows.map((x) => [String(x.entry_id), x.guild_id ? String(x.guild_id) : null]));
      assert.deepEqual(
        [by.get(ea.entryId), by.get(eb.entryId), by.get(ec.entryId), by.get(ed.entryId), by.get(el.entryId)],
        [g, null, null, null, other],
        "active members of a guild joined before the entry only; a written snapshot is never changed",
      );
    });
    // Nothing of it survived; the real file on the migrated database is a no-op.
    assert.equal(await entryGuild(ea.entryId), g);
    assert.equal(await entryGuild(ed.entryId), null);
    await pool.query(file);
    assert.deepEqual([await entryGuild(ea.entryId), await entryGuild(eb.entryId), await entryGuild(ed.entryId), await entryGuild(el.entryId)], [g, null, null, g]);
  });

  test("the preseason sweep moves the old web's points into s0 — never a Season 1 row — and recounts the weeks; idempotent", async () => {
    const [a, b] = [await makeUser(db), await makeUser(db)];
    const g = await guild("SWP", [a, b]);
    const week = seasonWeek(Date.now());
    const sweep = readFileSync(new URL("../../../scripts/preseason-sweep.sql", import.meta.url), "utf8");
    const run = (season: string) => pool.query(sweep.replaceAll(":'season'", `'${season}'`));
    const day = seasonDay(Date.now());
    // Before WP-1: the old web journaled under the season id (with its week row) — today's verified bonus too.
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at) values
        (${SID}, ${g}::uuid, ${a}::uuid, 'boss', ${randomUUID()}, 30, 30, ${week}, now()),
        (${SID}, ${g}::uuid, ${a}::uuid, 'verified_daily', ${`${SID}:${day}:${a}`}, 5, 5, ${week}, now())`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values (${SID}, ${g}::uuid, ${week}, 30, 5)`);
    // Right after the deploy, before any s0 row: nothing moves (run it again later).
    await run(SID);
    assert.deepEqual((await db.execute<{ s: string }>(sql`select distinct season_id as s from season_points where season_id <> ${LEGIT}`)).rows.map((r) => r.s), [SID]);
    // The new web: s0 rows. a already had today's bonus under the old id — not again under s0.
    await givePass(a);
    await raid(a, 9);
    assert.equal((await ofSource(a, "verified_daily")).length, 1, "one verified bonus a day across the two ids");
    await raid(b, 9);
    await run(SID);
    await run(SID);
    await run(PRE); // a wrong argument changes nothing
    const ids = await db.execute<{ season_id: string; n: number }>(sql`select season_id, count(*)::int as n from season_points where season_id <> ${LEGIT} and points > 0 group by season_id`);
    assert.deepEqual(ids.rows.map((r) => [r.season_id, r.n]), [[PRE, 4]]);
    const wk = await db.execute<{ season_id: string; points: number; bonus: number }>(sql`select season_id, points, bonus from season_guild_weeks where guild_id = ${g}::uuid`);
    assert.deepEqual(wk.rows.map((r) => [r.season_id, Number(r.points), Number(r.bonus)]), [[PRE, 30 + 2 * EXTRACT, 5]]);
    assert.equal((await seasonPublic(db, null, Date.now())).leaderboard[0]!.points, 30 + 2 * EXTRACT + 5);
    // The hex world launches (SPOILS_PRESEASON=0): Season 1 rows come after the last s0 row — a sweep never moves them.
    process.env.SPOILS_PRESEASON = "0";
    try {
      await raid(b, 9);
      await run(SID);
      const s1 = await db.execute<{ season_id: string; n: number }>(sql`select season_id, count(*)::int as n from season_points where season_id <> ${LEGIT} and points > 0 group by season_id order by season_id`);
      assert.deepEqual(s1.rows.map((r) => [r.season_id, r.n]), [[PRE, 4], [SID, 1]]); // ("s0" < "tseason")
      assert.deepEqual((await seasonPublic(db, null, Date.now())).leaderboard.map((r) => r.points), [EXTRACT]);
    } finally {
      delete process.env.SPOILS_PRESEASON;
    }
  });

  test("the sweep waits for an exit that holds its entry row and then writes points — no deadlock", async () => {
    const a = await makeUser(db);
    const g = await guild("SDL", [a]);
    const { e } = await enter(await shard(), a);
    await db.execute(sql`update raid_entries set guild_id = null where entry_id = ${e.entryId}::uuid`); // admitted by the old web
    const sweep = readFileSync(new URL("../../../scripts/preseason-sweep.sql", import.meta.url), "utf8").replaceAll(":'season'", `'${SID}'`);
    const exit = await pool.connect();
    try {
      // applyExit's order: the entry row first (`for update`) …
      await exit.query("begin");
      await exit.query("select 1 from raid_entries where entry_id = $1 for update", [e.entryId]);
      const run = pool.query(sweep);
      assert.equal(await stillPending(run), true, "the sweep's snapshot fill waits for the exit's entry row");
      // … then the points. A sweep holding the point tables here would deadlock with it (one of the two aborted).
      await exit.query(
        "insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week) values ($1, $2, $3, 'extract', $4, 5, 5, $5)",
        [PRE, g, a, e.entryId, seasonWeek(Date.now())],
      );
      await exit.query("update raid_entries set status = 'exited' where entry_id = $1", [e.entryId]);
      await exit.query("commit");
      await run;
    } finally {
      await exit.query("rollback").catch(() => undefined);
      exit.release();
    }
    assert.equal((await ofSource(a, "extract")).length, 1);
  });
});

// ---------------------------------------------------------------------------- banner, cron

describe("preseason banner and the retry-grants cron (gap 10)", () => {
  test("the season DTOs carry the preseason flag (SPOILS_PRESEASON, on by default)", async () => {
    assert.equal(preseasonOn({}), true);
    assert.equal(preseasonOn({ SPOILS_PRESEASON: "1" }), true);
    assert.equal(preseasonOn({ SPOILS_PRESEASON: "0" }), false);
    assert.equal(preseasonOn({ SPOILS_PRESEASON: " OFF " }), false);
    assert.equal(currentSeason().preseason, true);
    const pub = await seasonPublic(db, null, Date.now());
    assert.equal(pub.season.preseason, true);
    const u = await makeUser(db);
    assert.equal((await seasonMe(db, u, Date.now())).season.preseason, true);
    assert.equal((await seasonPublic(db, null, Date.now(), { ...currentSeason(), preseason: false })).season.preseason, false);
    assert.match(PRESEASON_NOTE, /^Preseason — points reset when the hex world launches/);
  });

  test("retryGrants grants a paid-but-stuck season pass exactly once; reruns change nothing", async () => {
    const u = await makeUser(db);
    const price = async () => ({ usd: 0.00001, at: Date.now() });
    const paid = (async (_p, _orderId, legs) => {
      const total = legs.reduce((a, l) => a + l.spoils, 0);
      return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
    }) as typeof payLegs;
    const r = await startPassPurchase(db, u, { price, samples: null });
    assert.ok(r.ok);
    if (!r.ok) return;
    const failing = { season_pass: async () => { throw new Error("deploy in progress"); } };
    const first = await payIntentWithIdos(db, u, { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) }, r.intent.id, { pay: paid, handlers: failing });
    assert.equal(first.status, "paid");
    assert.equal(await hasPass(db, u, SID), false);
    // The cron run (default handlers) grants it; the next runs find nothing.
    assert.equal(await retryGrants(db), 1);
    assert.equal(await retryGrants(db), 0);
    assert.equal(await retryGrants(db), 0);
    assert.equal(await hasPass(db, u, SID), true);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_passes where user_id = ${u}::uuid`);
    assert.equal(n.rows[0]!.n, 1);
    const st = await db.execute<{ status: string }>(sql`select status from spoils_intents where id = ${r.intent.id}::uuid`);
    assert.equal(st.rows[0]!.status, "granted");
  });

  test("retryGrants tries the least recently tried first: a permanently failing intent does not starve others", async () => {
    const u = await makeUser(db);
    const price = async () => ({ usd: 0.00001, at: Date.now() });
    const paid = (async (_p, _orderId, legs) => {
      const total = legs.reduce((a, l) => a + l.spoils, 0);
      return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
    }) as typeof payLegs;
    const player = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
    const failing = { season_pass: async () => { throw new Error("down"); } };
    const pay = async (userId: string) => {
      const r = await startPassPurchase(db, userId, { price, samples: null });
      assert.ok(r.ok);
      if (r.ok) await payIntentWithIdos(db, userId, player, r.intent.id, { pay: paid, handlers: failing });
    };
    const [x, y] = [await makeUser(db), u];
    await pay(x);
    await pay(y);
    // One slot a run, the handler still failing: each run tries the other intent.
    const seen: string[] = [];
    const spy = { season_pass: async (_tx: unknown, it: { userId: string }) => { seen.push(it.userId); throw new Error("still down"); } };
    // Each run a minute later (the cron's spacing): a failed attempt's updated_at never ties with the
    // other intent's last attempt at millisecond resolution (a tie falls back to paid_at and made this flaky).
    const later = (min: number) => () => new Date(Date.now() + min * 60_000);
    await retryGrants(db, { handlers: spy, now: later(1) }, 1);
    await retryGrants(db, { handlers: spy, now: later(2) }, 1);
    assert.equal(seen.length, 2);
    assert.deepEqual(new Set(seen), new Set([x, y]), "the second run tries the intent the first one did not");
  });

  test("overlapping retryGrants runs grant a stuck pass once", async () => {
    const price = async () => ({ usd: 0.00001, at: Date.now() });
    const paid = (async (_p, _orderId, legs) => {
      const total = legs.reduce((a, l) => a + l.spoils, 0);
      return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
    }) as typeof payLegs;
    const player = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
    const failing = { season_pass: async () => { throw new Error("down"); } };
    const users = [await makeUser(db), await makeUser(db), await makeUser(db)];
    for (const u of users) {
      const r = await startPassPurchase(db, u, { price, samples: null });
      assert.ok(r.ok);
      if (r.ok) await payIntentWithIdos(db, u, player, r.intent.id, { pay: paid, handlers: failing });
    }
    // Four cron calls at once (a slow run overlapping the next tick, two schedulers).
    const granted = await Promise.all([retryGrants(db), retryGrants(db), retryGrants(db), retryGrants(db)]);
    assert.equal(granted.reduce((a, b) => a + b, 0), users.length, "each intent granted by exactly one run");
    const n = await db.execute<{ n: number; users: number }>(sql`select count(*)::int as n, count(distinct user_id)::int as users from season_passes`);
    assert.deepEqual([n.rows[0]!.n, n.rows[0]!.users], [users.length, users.length]);
    const st = await db.execute<{ status: string }>(sql`select distinct status from spoils_intents where reason = 'season_pass'`);
    assert.deepEqual(st.rows.map((r) => r.status), ["granted"]);
    assert.equal(await retryGrants(db), 0);
  });
});
