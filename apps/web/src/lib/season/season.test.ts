/**
 * Season points (lib/season) against the isolated `extract_test` database (see inventory/test-db.ts; needs
 * migration 030): every points source through applyExit (extract + loot value, bosses, ranked kills of other
 * guilds' players with the PvP anti-farm rules), the week's knee (GS P-13), points to the session's guild
 * (leaving keeps the contribution), the leaderboard and the account merge. Pivot 21.10: no season pass, no
 * verified bonus, no prize pool — an old pass row gives nothing. The WP-1 preseason rules in detail:
 * preseason.test.ts.
 * WP-11: on the v1 engine (lib/season/award.ts, board.ts) — the helpers read the counted guild rows (v1 also
 * writes 0 rows and personal rows), members are level 5 (P-1), entries carry own gear (not the free kit, P-3),
 * guilds are legit P-7 victims; the board reads the journal over the score holders (a leave before T−21 takes
 * the leaver's points out, M-4). The engine itself in detail: season-v1.test.ts.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/season/season.test.ts
 * No network: the iDos payer and the price are fakes.
 */
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
// Season 1 proper: points under the season id itself (the preseason `s0` split: preseason.test.ts).
process.env.SPOILS_PRESEASON = "0";
process.env.GAME_SERVER_HMAC_SECRET ??= "season-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "season-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { SEASON_RULES, STEPPE_BUDGET, WORLD, XP, guildWeek, seasonWeek, xpToNext, type EntryRequest, type PlayerExitReport, type ShardOpenRequest } from "@extract/shared";
import { executeMerge } from "../account/merge";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { applyExit } from "../inventory/raids";
import { enterRaid, openShard } from "../inventory/world";
import { getGuildState, publicGuild, searchGuilds } from "../guild/guild";
import { currentSeason } from "./config";
import { awardSessionPoints } from "./award";
import { guildSeasonStanding, seasonLeaderboard } from "./points";
import type { SteppeExit } from "./session-summary";
import { seasonMe, seasonPublic } from "./season";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_guild_weeks, spoils_season_pool restart identity cascade`);
});

const SID = "tseason";
const R = SEASON_RULES;
const EXTRACT = R.EXTRACT.BASE;
const BOSS_PTS = R.BOSS_POINTS[STEPPE_BUDGET.TIER];
const PVP_PTS = R.PVP_POINTS[1];

/**
 * A guild with `leader` and `members` (plain rows; the founding itself is guild.test.ts's business),
 * founded and joined 4 days ago: old enough for the PvP victim guild rule (72 h). Each membership has its open span in guild_member_history (WP-12), as since 038: a
 * member without any span is one who left before 038, whose points stay in the score (holders.ts ghosts).
 */
const OLD = new Date(Date.now() - 4 * 86_400_000);
async function guild(tag: string, leader: string, ...members: string[]): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${leader}::uuid, ${OLD})`);
  await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${leader}::uuid, ${id}::uuid, 'leader', ${OLD})`);
  for (const m of members) await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, 'member', ${OLD})`);
  for (const m of [leader, ...members]) await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at) values (${m}::uuid, ${id}::uuid, ${OLD})`);
  // P-1: members of level 5 score for the guild; P-7: the guild is a legit victim guild (a row of its own season).
  for (const m of [leader, ...members]) await db.execute(sql`update users set xp = greatest(xp, ${XP_L5}), level = greatest(level, 5) where id = ${m}::uuid`);
  await db.execute(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values ('legit', ${id}::uuid, ${leader}::uuid, 'extract', ${randomUUID()}, ${R.PVP.LEGIT_MIN_POINTS}, ${R.PVP.LEGIT_MIN_POINTS}, ${seasonWeek(Date.now())}, ${new Date(Date.now() - 3_600_000)})`);
  return id;
}
/** A season pass row from before the 21.10 pivot (the table stays; the pass gives nothing any more). */
const givePass = (userId: string) => db.execute(sql`insert into season_passes (season_id, user_id, created_at) values (${SID}, ${userId}::uuid, ${OLD})`);

/** XP of level 5 (a ranked PvP victim needs it) and an account older than 72 h. */
const XP_L5 = Array.from({ length: XP.PVP_VICTIM_MIN_LEVEL - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);
async function rankable(): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set xp = ${XP_L5}, created_at = ${new Date(Date.now() - XP.PVP_VICTIM_MIN_AGE_MS - 3_600_000)} where id = ${id}::uuid`);
  return id;
}

const W_CYCLE = 640_200;
function shardReq(): ShardOpenRequest {
  const startsAt = W_CYCLE * WORLD.CYCLE_MS;
  return {
    matchId: randomUUID(),
    cycleId: W_CYCLE,
    shard: 0,
    roomId: "room-season",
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
}

/** One raid of `userId` ending with `over` after `onMapMin` minutes on the map (free kit). `present`: users already in that shard. */
async function raid(userId: string, onMapMin: number, over: Partial<PlayerExitReport> = {}, present: readonly string[] = []) {
  const s = shardReq();
  await openShard(db, s);
  for (const p of present) {
    const pe = await enterRaid(db, { matchId: s.matchId, entryId: randomUUID(), userId: p, loadoutId: "", atMs: 60_000, targets: 30, bossAlive: true });
    assert.equal(pe.status, "accepted", pe.reason);
  }
  const e: EntryRequest = { matchId: s.matchId, entryId: randomUUID(), userId, loadoutId: "", atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  // Own gear, not the free kit (P-3 low_stake; P-7 victim_no_stake for those present).
  await db.execute(sql`update raid_entries set free_kit = false where match_id = ${s.matchId}::uuid`);
  const report: PlayerExitReport = {
    matchId: s.matchId,
    userId,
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
  const out = await applyExit(db, report);
  // The others in the shard died there (their entries end, so they can enter the next raid).
  for (const p of present) await db.execute(sql`update raid_entries set status = 'exited' where user_id = ${p}::uuid and match_id = ${s.matchId}::uuid`);
  return { report, out };
}

type Row = { user_id: string; guild_id: string; source: string; raw_points: number; points: number };
/** Counted guild rows (v1 also writes 0 rows with their zero_reason and personal rows: not these). */
async function rows(userId?: string): Promise<Row[]> {
  const counted = sql`points > 0 and guild_id is not null and season_id <> 'legit'`;
  const r = await db.execute<Row>(
    userId
      ? sql`select user_id, guild_id, source, raw_points, points from season_points where user_id = ${userId}::uuid and ${counted} order by id`
      : sql`select user_id, guild_id, source, raw_points, points from season_points where ${counted} order by id`,
  );
  return r.rows.map((x) => ({ ...x, user_id: String(x.user_id), guild_id: String(x.guild_id), raw_points: Number(x.raw_points), points: Number(x.points) }));
}
const bySource = (rs: Row[], src: string) => rs.filter((r) => r.source === src).reduce((a, r) => a + r.points, 0);

/** A direct awardSessionPoints input: a dead-on-entry session of `userId` (level 5) in guild `guildId` (no points of its own). */
function direct(userId: string, guildId: string): SteppeExit {
  const now = new Date();
  return { userId, entryId: randomUUID(), matchId: randomUUID(), sessionGuildId: guildId, enteredAt: now, exit: "dead", onMapMs: 0, lootCr: 0, bossKills: 0, rankedKills: [], level: 5, now };
}

// ---------------------------------------------------------------------------- pass

// ---------------------------------------------------------------------------- points

describe("season points", () => {
  test("extract: flat + loot value (capped per raid), only when the extract qualifies; no guild → nothing", async () => {
    const a = await makeUser(db);
    const g = await guild("EXT", a);
    const { out } = await raid(a, 12, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] });
    const haul = out.sold.reduce((s, l) => s + l.cr, 0);
    assert.ok(haul > 0);
    const want = EXTRACT + Math.min(R.EXTRACT.LOOT_MAX, Math.floor(haul / R.LOOT_PER_POINT));
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.points, r.guild_id]), [["extract", want, g]]);
    // Too short on the map, or dead: no extract points.
    await raid(a, 3);
    await raid(a, 12, { exit: "dead" });
    assert.equal((await rows(a)).length, 1);
    // A player without a guild earns nothing.
    const solo = await makeUser(db);
    await raid(solo, 12, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] });
    assert.equal((await rows(solo)).length, 0);
  });

  test("extract (GS P-2): junk the extractor did not find here (foundQty) adds no loot value; a partly found stack counts its found units", async () => {
    const a = await makeUser(db);
    const g = await guild("FND", a);
    const gpu = { uid: "", def: "junk_gpu", qty: 2, rarity: 3, dur: 0 };
    // Taken from a body / another raider's drop: sold as usual, but only the flat extract points.
    const { out } = await raid(a, 12, { extracted: [{ ...gpu, foundQty: 0 }] });
    assert.ok(out.sold.reduce((x, l) => x + l.cr, 0) > 0, "the junk still sells");
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.points, r.guild_id]), [["extract", EXTRACT, g]]);
    // One of two found: half the line's CR is loot value.
    const b = await makeUser(db);
    await guild("FNE", b);
    const { out: o2 } = await raid(b, 12, { extracted: [{ ...gpu, foundQty: 1 }] });
    const half = Math.floor(o2.sold.reduce((x, l) => x + l.cr, 0) / 2);
    const want = EXTRACT + Math.min(R.EXTRACT.LOOT_MAX, Math.floor(half / R.LOOT_PER_POINT));
    assert.deepEqual((await rows(b)).map((r) => [r.source, r.points]), [["extract", want]]);
  });

  test("boss kills pay per boss on an extract (any time on the map); dying with the kill pays nothing; an exit replay pays nothing twice", async () => {
    const a = await makeUser(db);
    await guild("BOS", a);
    const { report } = await raid(a, 3, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 2 } });
    assert.equal(bySource(await rows(a), "boss"), 2 * BOSS_PTS);
    assert.equal((await applyExit(db, report)).status, "duplicate");
    assert.equal(bySource(await rows(a), "boss"), 2 * BOSS_PTS);
    // GS P-6: the killer died (or went MIA) after the kill — no boss row at all.
    for (const exit of ["dead", "mia"] as const) await raid(a, 12, { exit, stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } });
    assert.equal((await rows(a)).filter((r) => r.source === "boss").length, 1);
  });

  test("PvP: ranked kills of another guild's players only (level, account age, pair rule), one per victim a day", async () => {
    const k = await makeUser(db);
    const mate = await rankable();
    await guild("KIL", k, mate);
    const [enemy, enemy2] = [await rankable(), await rankable()];
    const lowEnemy = await makeUser(db); // level 1, fresh: never ranked
    await guild("ENE", enemy, enemy2, lowEnemy);
    const loner = await rankable(); // ranked, but in no guild
    const inShard = [enemy, enemy2, mate, loner, lowEnemy];
    await raid(k, 3, { victims: [enemy, enemy, enemy, enemy2, mate, loner, lowEnemy] }, inShard);
    // enemy ×3 → 2 ranked (pair rule) but one counted death a day (GS P-7); enemy2 counts; mate (own
    // guild), loner (no guild), lowEnemy (not ranked) pay nothing. One row per counted kill.
    assert.deepEqual((await rows(k)).filter((r) => r.source === "pvp").map((r) => r.points), [PVP_PTS, PVP_PTS]);
    // The same day: both victims are spent.
    await raid(k, 3, { victims: [enemy2] }, [enemy2]);
    assert.equal(bySource(await rows(k), "pvp"), 2 * PVP_PTS);
  });

  test("pivot 21.10: no verified bonus — an old season pass row gives no points; no pass, no verified marks in guild views", async () => {
    const [v, n] = [await makeUser(db, "Vee"), await makeUser(db, "Enn")];
    const g = await guild("DAY", v, n);
    await givePass(v);
    await raid(v, 9, { exit: "dead" });
    await raid(n, 9, { exit: "dead" });
    const tomorrow = new Date(Date.now() + 86_400_000);
    await db.transaction((tx) =>
      awardSessionPoints(tx, { ...direct(v, g), exit: "dead", onMapMs: XP.MIN_ONMAP_MS, enteredAt: new Date(tomorrow.getTime() - XP.MIN_ONMAP_MS), now: tomorrow }),
    );
    assert.equal((await rows(v)).length, 0);
    assert.equal((await db.execute(sql`select 1 from season_points where source = 'verified_daily'`)).rows.length, 0);
    const st = await getGuildState(db, v, Date.now());
    assert.ok(!("verified" in st));
    assert.ok(st.guild!.members.every((m) => !("verified" in m)));
    assert.ok(!("verified" in (await searchGuilds(db, "DAY"))[0]!));
    const pub = (await publicGuild(db, "DAY"))!;
    assert.equal(pub.membersLabel, "Members 2/20");
    assert.ok(!("pass" in (await seasonMe(db, v, Date.now()))));
    assert.ok(!("pool" in (await seasonPublic(db, null, Date.now()))));
  });

  test("the week's knee (GS P-13, gaps 1 and 6): no hard cap, past K points count at the knee rate, members share it", async () => {
    const [a, b] = [await makeUser(db, "Ada"), await makeUser(db, "Bo")];
    const g = await guild("KNE", a, b);
    const week = seasonWeek(Date.now());
    const K = R.KNEE_K;
    // The week so far: b raided K − 10 points (the journal row and the week row agree).
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values (${SID}, ${g}::uuid, ${b}::uuid, 'extract', ${randomUUID()}, ${K - 10}, ${K - 10}, ${week}, now())`);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points) values (${SID}, ${g}::uuid, ${week}, ${K - 10})`);
    const boss1 = { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } };
    await raid(a, 3, boss1);
    await raid(a, 3, boss1);
    // Every row is written whole: no row is cut by a cap any more.
    assert.deepEqual((await rows(a)).map((r) => [r.source, r.raw_points, r.points]), [
      ["boss", BOSS_PTS, BOSS_PTS],
      ["boss", BOSS_PTS, BOSS_PTS],
    ]);
    const S = K - 10 + 2 * BOSS_PTS;
    // v1: the board reads the journal; season_guild_weeks is the cache the week close writes (none yet).
    const w = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_guild_weeks where guild_id = ${g}::uuid and week = ${week}`);
    assert.equal(w.rows[0]!.n, 1, "only the row this test wrote itself");
    // The board counts the week through the knee: K in full, the rest at KNEE_RATE.
    const W = guildWeek(S);
    assert.equal(W, K + Math.floor((S - K) * R.KNEE_RATE));
    assert.ok(W > K && W < S);
    const board = await seasonLeaderboard(db, currentSeason(), a);
    assert.deepEqual(board.rows.map((r) => [r.tag, r.points]), [["KNE", W]]);
    // Members share the counted week by their points (c × W / S, rounded down), whoever raided first.
    const st = await guildSeasonStanding(db, currentSeason(), g, a, Date.now());
    const share = (c: number) => Math.floor((c * W) / S);
    assert.equal(st.points, W);
    assert.deepEqual(st.members.map((m) => [m.nickname, m.points]), [["Bo", share(K - 10)], ["Ada", share(2 * BOSS_PTS)]]);
    assert.ok(st.members.reduce((x, m) => x + m.points, 0) <= W);
    const me = await seasonMe(db, a, Date.now());
    assert.deepEqual(me.guild?.week && [me.guild.week.points, me.guild.week.counted, me.guild.week.knee], [S, W, K]);
    assert.equal(me.myPoints, share(2 * BOSS_PTS));
    assert.deepEqual([(await seasonPublic(db, null, Date.now())).rules.weekKnee, (await seasonPublic(db, null, Date.now())).rules.weekKneePct], [K, 30]);
    // A new week starts below the knee again: full value.
    const next = new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000 + 1_000);
    await db.transaction((tx) => awardSessionPoints(tx, { ...direct(a, g), exit: "extract", bossKills: 1, now: next }));
    assert.equal((await seasonLeaderboard(db, currentSeason(), null)).rows[0]!.points, W + BOSS_PTS);
  });

  test("points go to the session's guild; a leave before the roster lock takes them out of its score (M-4); leaderboard", async () => {
    const [a, b, c] = [await makeUser(db, "Ann"), await makeUser(db, "Ben"), await makeUser(db, "Cid")];
    const g1 = await guild("ONE", a, b);
    const g2 = await guild("TWO", c);
    const boss = (n: number) => ({ stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: n } });
    await raid(a, 3, boss(1));
    await raid(b, 3, boss(2));
    await raid(c, 3, boss(1));
    const before = await guildSeasonStanding(db, currentSeason(), g1, a, Date.now());
    assert.equal(before.points, 3 * BOSS_PTS);
    // Ben leaves ONE and joins TWO between raids: his ONE rows stay in the journal (and his personal record) but
    // leave ONE's score — the score is the points of those who stay (GS §0 p. 6, M-4); TWO gets his new raids only.
    const moved = new Date();
    await db.execute(sql`update guild_member_history set ended_at = ${moved}, "end" = 'left' where user_id = ${b}::uuid and ended_at is null`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at) values (${b}::uuid, ${g2}::uuid, ${moved})`);
    await db.execute(sql`update guild_members set guild_id = ${g2}::uuid, joined_at = ${moved} where user_id = ${b}::uuid`);
    await raid(b, 3, boss(1));
    const s1 = await guildSeasonStanding(db, currentSeason(), g1, a, Date.now());
    assert.equal(s1.points, BOSS_PTS);
    assert.deepEqual(s1.members.map((m) => [m.nickname, m.points, m.member]), [["Ann", 30, true]]);
    const s2 = await guildSeasonStanding(db, currentSeason(), g2, b, Date.now());
    assert.deepEqual(s2.members.map((m) => [m.nickname, m.points, m.member, m.you]), [["Ben", 30, true, true], ["Cid", 30, true, false]]);
    assert.deepEqual((await rows(b)).map((r) => [r.source, r.points]), [["boss", 2 * BOSS_PTS], ["boss", BOSS_PTS]], "Ben's rows are all on record");
    const board = await seasonLeaderboard(db, currentSeason(), c);
    assert.deepEqual(board.rows.map((r) => [r.rank, r.tag, r.points]), [[1, "TWO", 60], [2, "ONE", 30]]);
    assert.deepEqual([board.mine?.tag, board.mine?.rank], ["TWO", 1]);
    const me = await seasonMe(db, b, Date.now());
    assert.deepEqual([me.guild?.tag, me.guild?.rank, me.myPoints, me.guild?.week.knee], ["TWO", 1, 30, R.KNEE_K]);
    // A disbanded guild leaves the board; a guild with no points is only the caller's own row.
    await db.execute(sql`update guilds set disbanded_at = now() where id = ${g2}::uuid`);
    await guild("NEW", await makeUser(db));
    assert.deepEqual((await seasonLeaderboard(db, currentSeason(), null)).rows.map((r) => r.tag), ["ONE"]);
  });

  test("no points after the season's end", async () => {
    const a = await makeUser(db);
    const g = await guild("END", a);
    // An exit that scores every source but PvP while the season runs: a qualifying extract with loot and
    // boss kills. Only the season-end check can turn it into {}.
    const now = new Date();
    const exit = (): SteppeExit => ({
      ...direct(a, g),
      enteredAt: new Date(now.getTime() - XP.MIN_ONMAP_MS),
      exit: "extract",
      onMapMs: XP.MIN_ONMAP_MS,
      lootCr: 10 * R.LOOT_PER_POINT,
      bossKills: 3,
      now,
    });
    // The season of this database: the env fallback (no `seasons` row) — its end from SPOILS_SEASON_END.
    process.env.SPOILS_SEASON_END = new Date(now.getTime() - 1).toISOString();
    try {
      assert.deepEqual(await db.transaction((tx) => awardSessionPoints(tx, exit())), {});
      assert.equal((await rows(a)).length, 0);
      // The same exit before the end scores both.
      process.env.SPOILS_SEASON_END = new Date(now.getTime() + 60_000).toISOString();
      const got = await db.transaction((tx) => awardSessionPoints(tx, exit()));
      assert.deepEqual(Object.keys(got).sort(), ["boss", "extract"]);
      assert.ok(Object.values(got).every((n) => (n ?? 0) > 0), JSON.stringify(got));
    } finally {
      delete process.env.SPOILS_SEASON_END;
    }
  });

  test("account merge carries the season points (and an old pass row)", async () => {
    const p = await makeUser(db, "Prim");
    const s = await makeUser(db, "Seco");
    await db.execute(sql`update users set xp = 100 where id = ${p}::uuid`);
    await guild("MRG", s);
    await givePass(s);
    await raid(s, 3, { stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 1 } });
    await db.execute(sql`update users set xp = 1000000 where id = ${p}::uuid`); // the primary: more XP
    const r = await executeMerge(db, p, s);
    assert.equal(r.primaryId, p);
    const passOf = async (u: string) => (await db.execute(sql`select 1 from season_passes where season_id = ${SID} and user_id = ${u}::uuid`)).rows.length > 0;
    assert.equal(await passOf(p), true);
    assert.equal(await passOf(s), false);
    assert.equal((await rows(s)).length, 0);
    assert.deepEqual((await rows(p)).map((x) => x.source).sort(), ["boss"]);
    assert.equal((await seasonMe(db, p, Date.now())).myPoints, BOSS_PTS);
  });
});

