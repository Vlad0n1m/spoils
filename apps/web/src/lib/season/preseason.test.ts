/**
 * WP-1 preseason points fixes (docs/HEX_WORLD_PLAN.md §1, docs/GUILD_SEASON_RULES.md) against the
 * isolated test database (inventory/test-db.ts; needs migration 032 — `raid_entries.guild_id`).
 * The gaps of the «guild-season» code map (plan WP-1 «Готово, когда») are named per describe:
 *   - P-1  the session's guild is the snapshot taken at raid entry (joined / left / rejoined /
 *          disbanded mid-raid) — gap 8;
 *   - P-2  loot points only for uniques the game minted in this raid — gear handed over between
 *          guildmates (a loadout item) gives 0 — gap 4;
 *   - P-6, P-7  boss and PvP points only when the killer extracts — gap 5;
 *   - P-8  verified daily only for an 8-min raid, with the pass at entry, 24 h tenure, ≤ 20 a guild
 *          — gaps 1 (the uncapped bonus is bounded) and 2;
 *   - P-7  PvP: ≤ 10 counted kills a killer a day, one counted death a victim a day (a kill zeroed
 *          by the weekly cap is not counted), the victim's session guild founded ≥ 72 h ago — the
 *          session the kill ended, not a later re-entry of the same shard — gap 3;
 *   - P-15 every board place is unique at equal points, with the tie step;
 *   - §1   preseason points are season `s0`, apart from the pass; SPOILS_PRESEASON=0 resets the board;
 *          migration 032 re-tags the points on record and backfills active entries once;
 *   - the retry-grants cron (retryGrants) grants a stuck season pass once, also from overlapping
 *     runs — gap 10.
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
  SEASON,
  SEASON_TIE_LABEL,
  WORLD,
  XP,
  seasonBoardCompare,
  seasonDay,
  seasonWeek,
  xpToNext,
  type EntryRequest,
  type EntryResponse,
  type PlayerExitReport,
  type SettledItem,
  type ShardOpenRequest,
} from "@extract/shared";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { applyExit } from "../inventory/raids";
import { enterRaid, openShard } from "../inventory/world";
import { lockLoadout } from "../inventory/loadout";
import { fromRaidDur, itemRefValueCr } from "../economy/value";
import type { payLegs } from "../idos/store-pay";
import { payIntentWithIdos, retryGrants } from "../spoils-pay/ledger";
import { currentSeason, preseasonOn } from "./config";
import { startPassPurchase } from "./pass";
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
const PRE = SEASON.PRESEASON_ID;
const DAY = 86_400_000;
const HOUR = 3_600_000;
const OLD = new Date(Date.now() - 4 * DAY);

/** A guild founded `foundedAt` (default 4 days ago) whose members joined then. */
async function guild(tag: string, members: readonly string[], foundedAt: Date = OLD): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${foundedAt})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${foundedAt})`);
  }
  return id;
}
const join = (userId: string, guildId: string, at: Date = new Date()) =>
  db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${userId}::uuid, ${guildId}::uuid, 'member', ${at})`);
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
async function rows(userId: string): Promise<Row[]> {
  const r = await db.execute<Row>(sql`select season_id, user_id, guild_id, source, ref_id, raw_points, points from season_points where user_id = ${userId}::uuid order by id`);
  return r.rows.map((x) => ({ ...x, user_id: String(x.user_id), guild_id: String(x.guild_id), raw_points: Number(x.raw_points), points: Number(x.points) }));
}
const BOSS = (n: number) => ({ stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: n } });
const ofSource = async (userId: string, source: string) => (await rows(userId)).filter((r) => r.source === source);
const entryGuild = async (entryId: string) =>
  (await db.execute<{ guild_id: string | null }>(sql`select guild_id from raid_entries where entry_id = ${entryId}::uuid`)).rows[0]?.guild_id ?? null;

// ---------------------------------------------------------------------------- P-1

describe("P-1: the guild snapshot at raid entry (gap 8)", () => {
  test("the entry stores the guild; the exit scores for it while the player stays", async () => {
    const a = await makeUser(db);
    const g = await guild("SNP", [a]);
    const { e } = await enter(await shard(), a);
    assert.equal(await entryGuild(e.entryId), g);
    await applyExit(db, exitOf(e, 9));
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.guild_id, r.points]), [["extract", g, SEASON.EXTRACT_POINTS]]);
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
    assert.deepEqual((await rows(k2)).map((r) => [r.source, r.points]), [["boss", SEASON.BOSS_POINTS], ["pvp", SEASON.PVP_POINTS]]);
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
    assert.deepEqual((await ofSource(a, "extract")).map((r) => r.points), [SEASON.EXTRACT_POINTS], "no loot points for handed-over gear");

    // A rifle the game minted in this raid (alpha find) is raid-found: its reference value counts.
    const minted = randomUUID();
    const find: SettledItem = { uid: minted, def: "rifle", qty: 1, rarity: 2, dur: gun.dur };
    const value = itemRefValueCr({ def: "rifle", rarity: 2, dur: fromRaidDur("rifle", gun.dur) });
    const want = SEASON.EXTRACT_POINTS + Math.min(SEASON.LOOT_MAX_POINTS, Math.floor(value / SEASON.LOOT_CR_PER_POINT));
    assert.ok(want > SEASON.EXTRACT_POINTS, "the test rifle is worth loot points");
    await raid(a, 9, { extracted: [find], alphaFound: [minted] });
    assert.deepEqual((await ofSource(a, "extract")).map((r) => r.points), [SEASON.EXTRACT_POINTS, want]);
    // A's own stash rifle (now in A's loadout) extracted again: 0 loot points.
    const relock = await lockLoadout(db, a, [{ key: "w1", itemId: rifle, def: "rifle", qty: 1 }]);
    assert.ok(relock.ok);
    const er = await enter(await shard(), a, relock.ok ? relock.loadoutId : "");
    const g2 = er.r.snapshot!.entries.find((x) => x.uid === rifle)!;
    await applyExit(db, exitOf(er.e, 9, { extracted: [{ uid: rifle, def: "rifle", qty: 1, rarity: 2, dur: g2.dur }] }));
    assert.equal((await ofSource(a, "extract")).at(-1)!.points, SEASON.EXTRACT_POINTS);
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
    assert.deepEqual((await ofSource(ok, "verified_daily")).map((r) => r.points), [SEASON.VERIFIED_DAILY_POINTS]);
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
    for (let i = 0; i < SEASON.VERIFIED_DAILY_MAX; i++) {
      const u = await makeUser(db);
      await db.execute(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values (${PRE}, ${g}::uuid, ${u}::uuid, 'verified_daily', ${`fill:${i}`}, 5, 5, current_date, now())`);
    }
    await raid(v, 9);
    assert.equal((await ofSource(v, "verified_daily")).length, 0);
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
    for (let i = 0; i < SEASON.PVP_KILLER_DAILY_MAX + 2; i++) vs.push(await rankable());
    await guild("VGA", vs);
    await kills(k, vs);
    const counted = await ofSource(k, "pvp");
    assert.equal(counted.length, SEASON.PVP_KILLER_DAILY_MAX, "killer_daily");
    assert.ok(counted.every((r) => r.points === SEASON.PVP_POINTS && r.ref_id.startsWith("kill:")));
    // Another killer the same day: vs[0] already counted today; vs[11] did not (the first killer was capped).
    await kills(k2, [vs[0]!, vs.at(-1)!]);
    assert.equal((await ofSource(k2, "pvp")).length, 1, "victim_daily");
    // The first killer stays capped today.
    const fresh = await rankable();
    await guild("VGB", [fresh]);
    await kills(k, [fresh]);
    assert.equal((await ofSource(k, "pvp")).length, SEASON.PVP_KILLER_DAILY_MAX);
  });

  test("the victim's session guild: another guild founded ≥ 72 h ago; the snapshot, not the live guild", async () => {
    const [k, mate] = [await makeUser(db), await rankable()];
    await guild("OWN", [k, mate]);
    const young = await rankable();
    await guild("YNG", [young], new Date(Date.now() - SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS + HOUR));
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
    const nick = async (u: string) => (await db.execute<{ nickname: string }>(sql`select nickname from users where id = ${u}::uuid`)).rows[0]!.nickname;
    const m = await shard();
    const { e } = await enter(m, k);
    const v1 = (await enter(m, v)).e;
    // v dies to k (its death settles), switches to ALT and re-enters the same shard before k extracts.
    await applyExit(db, exitOf(v1, 2, { exit: "dead", killedBy: await nick(k), killedByRole: 0 }));
    await leave(v);
    await join(v, other);
    const v2 = (await enter(m, v)).e;
    assert.equal(await entryGuild(v2.entryId), other);
    // w died there too, its report naming no `k` (an older server, a renamed killer): a death in k's
    // session still decides w's guild (WGD, old enough) — it counts.
    await guild("WGD", [w]);
    const w1 = (await enter(m, w)).e;
    await applyExit(db, exitOf(w1, 2, { exit: "dead", killedBy: "SomeoneElse", killedByRole: 0 }));
    await applyExit(db, exitOf(e, 9, { victims: [v, w] }));
    const pvp = await ofSource(k, "pvp");
    assert.equal(pvp.length, 1, "only w counts: v's killed session was in the killer's own guild");
    const kill = await db.execute<{ victim_id: string }>(sql`select victim_id from pvp_kills where 'kill:' || id::text = ${pvp[0]!.ref_id}`);
    assert.equal(String(kill.rows[0]!.victim_id), w);
  });

  test("a kill zeroed by the killer guild's weekly cap is not a counted death: another guild still scores the victim", async () => {
    const [capped, other] = [await makeUser(db), await makeUser(db)];
    const gc = await guild("CPD", [capped]);
    await guild("OTH", [other]);
    const v = await rankable();
    await guild("VCP", [v]);
    await db.execute(sql`
      insert into season_guild_weeks (season_id, guild_id, week, points)
      values (${PRE}, ${gc}::uuid, ${seasonWeek(Date.now())}, ${SEASON.WEEKLY_GUILD_CAP})`);
    await kills(capped, [v]);
    assert.deepEqual((await ofSource(capped, "pvp")).map((r) => [r.raw_points, r.points]), [[SEASON.PVP_POINTS, 0]], "written, capped to 0");
    await kills(other, [v]);
    assert.deepEqual((await ofSource(other, "pvp")).map((r) => r.points), [SEASON.PVP_POINTS], "the victim's day was not spent");
    // The counted death is now spent: a third guild gets nothing for the same victim today.
    const third = await makeUser(db);
    await guild("THR", [third]);
    await kills(third, [v]);
    assert.equal((await ofSource(third, "pvp")).length, 0);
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
    const week = new Date().toISOString().slice(0, 10);
    for (const [g, p] of [[top, 100], [older, 50], [twinA, 50], [twinB, 50]] as const) {
      await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values (${PRE}, ${g}::uuid, ${week}, ${p})`);
    }
    const board = await seasonLeaderboard(db, currentSeason(), users[3]!);
    assert.deepEqual(board.rows.map((r) => r.rank), [1, 2, 3, 4]);
    const twins = [twinA, twinB].sort();
    const tagOf = new Map([[top, "TOP"], [older, "OLD"], [twinA, "TWA"], [twinB, "TWB"]]);
    assert.deepEqual(board.rows.map((r) => r.tag), ["TOP", "OLD", tagOf.get(twins[0]!), tagOf.get(twins[1]!)]);
    assert.deepEqual(board.rows.map((r) => r.tie), [null, "founded", "guild_id", "guild_id"]);
    assert.equal(board.mine?.rank, board.rows.find((r) => r.tag === "TWB")!.rank);
    // The SQL order is the shared comparator's.
    const keys = [
      { points: 100, foundedAt: OLD.getTime(), guildId: top, tag: "TOP" },
      { points: 50, foundedAt: Date.now() - 3 * DAY, guildId: older, tag: "OLD" },
      { points: 50, foundedAt: sameDay.getTime(), guildId: twinA, tag: "TWA" },
      { points: 50, foundedAt: sameDay.getTime(), guildId: twinB, tag: "TWB" },
    ].reverse();
    assert.deepEqual(keys.sort(seasonBoardCompare).map((k) => k.tag), board.rows.map((r) => r.tag));
    assert.match(SEASON_TIE_LABEL.guild_id, /^Tied on points/);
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
      assert.deepEqual((await seasonPublic(db, a, Date.now())).leaderboard.map((r) => [r.tag, r.points]), [["PRS", SEASON.BOSS_POINTS]]);
    } finally {
      delete process.env.SPOILS_PRESEASON;
    }
  });

  test("migration 032: backfills active entries and re-tags the points on record to s0, once", async () => {
    const [a, b, c] = [await makeUser(db), await makeUser(db), await makeUser(db)];
    const g = await guild("MIG", [a, c]);
    const m = await shard();
    const ea = (await enter(m, a)).e; // active, in MIG
    const eb = (await enter(m, b)).e; // active, no guild
    const ec = (await enter(m, c)).e;
    await db.execute(sql`update raid_entries set status = 'exited' where entry_id = ${ec.entryId}::uuid`);
    // The database as it was before 032: no column, points journaled under the season id.
    await db.execute(sql`alter table raid_entries drop column guild_id`);
    const day = "2026-10-13";
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at) values
        (${SID}, ${g}::uuid, ${a}::uuid, 'extract', ${randomUUID()}, 9, 9, '2026-10-12', now()),
        (${SID}, ${g}::uuid, ${a}::uuid, 'verified_daily', ${`${SID}:${day}:${a}`}, 5, 5, '2026-10-12', now())`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values (${SID}, ${g}::uuid, '2026-10-12', 9, 5)`);
    const file = readFileSync(new URL("../../../migrations/032_preseason.sql", import.meta.url), "utf8");
    await pool.query(file);
    const entries = await db.execute<{ entry_id: string; guild_id: string | null }>(sql`select entry_id, guild_id from raid_entries where match_id = ${m}::uuid`);
    const by = new Map(entries.rows.map((r) => [String(r.entry_id), r.guild_id ? String(r.guild_id) : null]));
    assert.deepEqual([by.get(ea.entryId), by.get(eb.entryId), by.get(ec.entryId)], [g, null, null], "active guild members only");
    const pts = await db.execute<{ season_id: string; source: string; ref_id: string }>(sql`select season_id, source, ref_id from season_points order by id`);
    assert.deepEqual(pts.rows.map((r) => r.season_id), [PRE, PRE]);
    assert.equal(pts.rows.find((r) => r.source === "verified_daily")!.ref_id, `${PRE}:${day}:${a}`);
    const wk = await db.execute<{ season_id: string }>(sql`select season_id from season_guild_weeks`);
    assert.deepEqual(wk.rows.map((r) => r.season_id), [PRE]);
    // Re-run after the release (and after the launch, with Season 1 rows): nothing moves.
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values (${SID}, ${g}::uuid, ${a}::uuid, 'boss', ${randomUUID()}, 30, 30, '2026-10-19', now())`);
    await db.execute(sql`update raid_entries set guild_id = null where entry_id = ${ea.entryId}::uuid`);
    await pool.query(file);
    const again = await db.execute<{ season_id: string; source: string }>(sql`select season_id, source from season_points order by id`);
    assert.deepEqual(again.rows.map((r) => [r.source, r.season_id]), [["extract", PRE], ["verified_daily", PRE], ["boss", SID]]);
    assert.equal(await entryGuild(ea.entryId), null, "the backfill runs only with the column's creation");
    // The column is back as the schema has it: entries write it again.
    const { e } = await enter(await shard(), c);
    assert.equal(await entryGuild(e.entryId), g);
  });

  test("migration 032: rows of two season ids for one guild-week and one member-day merge instead of clashing", async () => {
    const a = await makeUser(db);
    const g = await guild("TWO", [a]);
    await db.execute(sql`alter table raid_entries drop column guild_id`);
    const [day, week, other] = ["2026-10-13", "2026-10-12", "s9"];
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at) values
        (${SID}, ${g}::uuid, ${a}::uuid, 'verified_daily', ${`${SID}:${day}:${a}`}, 5, 5, ${week}, now()),
        (${other}, ${g}::uuid, ${a}::uuid, 'verified_daily', ${`${other}:${day}:${a}`}, 5, 5, ${week}, now()),
        (${other}, ${g}::uuid, ${a}::uuid, 'extract', ${randomUUID()}, 9, 9, ${week}, now())`);
    await db.execute(sql`
      insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values
        (${SID}, ${g}::uuid, ${week}, 0, 5), (${other}, ${g}::uuid, ${week}, 9, 5)`);
    const file = readFileSync(new URL("../../../migrations/032_preseason.sql", import.meta.url), "utf8");
    await pool.query(file);
    await pool.query(file);
    const pts = await db.execute<{ season_id: string; ref_id: string; source: string }>(sql`select season_id, ref_id, source from season_points order by id`);
    assert.deepEqual(pts.rows.map((r) => r.season_id), [PRE, PRE, PRE]);
    assert.deepEqual(pts.rows.filter((r) => r.source === "verified_daily").map((r) => r.ref_id), [`${PRE}:${day}:${a}`, `${other}:${day}:${a}`]);
    const wk = await db.execute<{ season_id: string; points: number; bonus: number }>(sql`select season_id, points, bonus from season_guild_weeks`);
    assert.deepEqual(wk.rows.map((r) => [r.season_id, Number(r.points), Number(r.bonus)]), [[PRE, 9, 10]]);
  });

  test("the manual preseason sweep moves points the old web wrote under the season id into s0, merging week totals", async () => {
    const a = await makeUser(db);
    const g = await guild("SWP", [a]);
    await raid(a, 9); // the new web: s0
    const week = seasonWeek(Date.now());
    // The old web in the minute between psql 032 and the deploy: a row and a week total under SID.
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values (${SID}, ${g}::uuid, ${a}::uuid, 'boss', ${randomUUID()}, 30, 30, ${week}, now())`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values (${SID}, ${g}::uuid, ${week}, 30, 0)`);
    const before = (await seasonPublic(db, null, Date.now())).leaderboard[0]!.points;
    const sweep = readFileSync(new URL("../../../scripts/preseason-sweep.sql", import.meta.url), "utf8");
    const run = (season: string) => pool.query(sweep.replaceAll(":'season'", `'${season}'`));
    await run(SID);
    await run(SID);
    await run(PRE); // a wrong argument changes nothing
    const wk = await db.execute<{ season_id: string; points: number }>(sql`select season_id, points from season_guild_weeks where guild_id = ${g}::uuid`);
    assert.deepEqual(wk.rows.map((r) => [r.season_id, Number(r.points)]), [[PRE, before + 30]]);
    const ids = await db.execute<{ season_id: string }>(sql`select distinct season_id from season_points`);
    assert.deepEqual(ids.rows.map((r) => r.season_id), [PRE]);
    assert.equal((await seasonPublic(db, null, Date.now())).leaderboard[0]!.points, before + 30);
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
    const r = await startPassPurchase(db, u, { price });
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
      const r = await startPassPurchase(db, userId, { price });
      assert.ok(r.ok);
      if (r.ok) await payIntentWithIdos(db, userId, player, r.intent.id, { pay: paid, handlers: failing });
    };
    const [x, y] = [await makeUser(db), u];
    await pay(x);
    await pay(y);
    // One slot a run, the handler still failing: each run tries the other intent.
    const seen: string[] = [];
    const spy = { season_pass: async (_tx: unknown, it: { userId: string }) => { seen.push(it.userId); throw new Error("still down"); } };
    await retryGrants(db, { handlers: spy }, 1);
    await retryGrants(db, { handlers: spy }, 1);
    assert.deepEqual(new Set(seen), new Set([x, y]));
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
      const r = await startPassPurchase(db, u, { price });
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
