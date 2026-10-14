/**
 * Season points engine v1 (WP-11, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §1–§3, §5.5, §6.8, §8.7,
 * §9) against the isolated test database (inventory/test-db.ts; schema from db:push — migration 037 itself is
 * run on a rolled-back copy). The plan's tests:
 *   - the board recomputed from the journal equals the cache the week close wrote;
 *   - splitting an account into N does not raise the points (property; linked accounts share one limit);
 *   - the knee and the best weeks; the PvP week cuts (P-12); unique places (P-15, reached_at);
 *   - a leave before T−21 recounts the score, after T−21 it does not, a kick never; the roster snapshot is
 *     written once over repeated runs;
 *   - linked accounts: one weekly limit and one P-8 bonus;
 *   - a stable digest hash;
 *   - GS §9.2–§9.3 and the journal of §9.5 reproduced from rows.
 * Plus: every row written with its zero reason (P-1 … P-10), staff and sanctions, the weekly account limit,
 * hold / release / void and the pause (§8.6–§8.7), the seasons table, the views, the invariants.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_11_season_engine \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/season/season-v1.test.ts
 */
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
delete process.env.SPOILS_PRESEASON;

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  XP,
  guildWeek,
  rulesCanonicalJson,
  seasonScore,
  sumPoints,
  unitPoints,
  weekCountedLabel,
  xpToNext,
  type DonatedUnit,
  type TileTier,
} from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { PoolClient } from "pg";
import { SYSTEM_ACTOR } from "../integrity/audit";
import {
  seasonClaimsCheck,
  seasonCompensationsCheck,
  seasonGuildWeeksCheck,
  seasonRosterScoreCheck,
  seasonUserWeeksCheck,
} from "../admin/invariants/season";
import { awardSessionPoints, awardSummary } from "./award";
import { boardDto, guildCalcs, rankBoard } from "./board";
import { prizeRights } from "./claims";
import { listSeasons, pickSeason, resetSeasonCache, seasonAt, weekBounds, weekDateOf, weekNoOf, type SeasonInfo } from "./config";
import { digestLine, digestOf, weekRows } from "./digest";
import { holdersAt } from "./holders";
import { holdPoints, pointsPaused, releasePaused, releasePoints, setPointsPaused, voidPoints } from "./marks";
import { lockRosterIfDue } from "./roster-lock";
import { startSeason } from "./start";
import type { SessionSummary } from "./session-summary";
import { boardMe, codeRulesSha256, digestsView, publicBoard, resetBoardMemo, rulesView } from "./views";
import { closeDueWeeks, closeWeek } from "./week-close";

const { db, pool } = openTestDb();
let createdHistory = false;
before(async () => {
  await lockTestDb(pool);
  const had = await db.execute(sql`select 1 from information_schema.tables where table_name = 'guild_member_history'`);
  if (had.rows.length === 0) {
    // WP-12's table (migration 038, MembershipSpan columns) until it is merged: kicks need the history.
    await db.execute(sql`create table guild_member_history (
      id bigserial primary key, user_id uuid not null, guild_id uuid not null, joined_at timestamptz not null,
      ended_at timestamptz, "end" text, reason text)`);
    createdHistory = true;
  }
});
after(async () => {
  if (createdHistory) await db.execute(sql`drop table if exists guild_member_history`);
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_guild_weeks, account_links, integrity_flags, user_sanctions, analytics_exclude, admin_audit restart identity cascade`);
  await db.execute(sql`delete from guild_member_history`);
  resetBoardMemo();
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const NOW = Math.floor(Date.now() / DAY) * DAY + 12 * HOUR; // today 12:00 UTC

/** Level 5 (P-1) / level 10 (Z-3) by XP. */
const xpFor = (level: number) => Array.from({ length: level - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);

async function user(level = 5, createdAt = new Date(NOW - 30 * DAY)): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set xp = ${xpFor(level)}, level = ${level}, created_at = ${createdAt} where id = ${id}::uuid`);
  return id;
}

/** A guild founded `founded` whose members joined then. */
async function guild(tag: string, members: readonly string[], founded = new Date(NOW - 60 * DAY)): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${founded})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${founded})`);
  }
  return id;
}

/** A season row (status live unless given); the process cache is dropped. */
async function seasonRow(id: string, startsAt: number, endsAt: number | null, status: "preseason" | "live" | "final" = "live", rosterLockAt: number | null = null): Promise<SeasonInfo> {
  await db.execute(sql`
    insert into seasons (id, name, starts_at, ends_at, rules_version, roster_lock_at, status)
    values (${id}, ${`Season ${id}`}, ${new Date(startsAt)}, ${endsAt === null ? null : new Date(endsAt)}, ${"1.0-draft"},
      ${rosterLockAt === null ? null : new Date(rosterLockAt)}, ${status})`);
  resetSeasonCache();
  return (await listSeasons(db)).find((s) => s.pointsId === id)!;
}

/** Season 1 for most tests: started 10 weeks before today (00:00 UTC), 100 days long (T−21 in 9 days). */
const S1_START = Math.floor(NOW / DAY) * DAY - 10 * WEEK;
const s1 = () => seasonRow("ts1", S1_START, S1_START + SEASON_RULES.LENGTH_DAYS * DAY);

/** A journal row written directly (board tests). Keeps season_user_weeks in step. */
async function pt(
  season: SeasonInfo,
  u: string,
  g: string | null,
  source: string,
  points: number,
  at: number,
  o: { raw?: number; reason?: string | null; victimGuild?: string | null; ref?: string } = {},
): Promise<number> {
  const week = weekDateOf(season, at);
  const raw = o.raw ?? points;
  const r = await db.execute<{ id: number }>(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, zero_reason, victim_guild_id)
    values (${season.pointsId}, ${g}::uuid, ${u}::uuid, ${source}, ${o.ref ?? randomUUID()}, ${raw}, ${points}, ${week}::date, ${new Date(at)},
      ${o.reason ?? null}, ${o.victimGuild ?? null}::uuid) returning id`);
  await db.execute(sql`
    insert into season_user_weeks (season_id, user_id, week, counted, raw) values (${season.pointsId}, ${u}::uuid, ${week}::date, ${points}, ${raw})
    on conflict (season_id, user_id, week) do update set counted = season_user_weeks.counted + excluded.counted, raw = season_user_weeks.raw + excluded.raw`);
  return Number(r.rows[0]!.id);
}

/** The middle of season week `no`. */
const inWeek = (no: number, plusMs = 0) => S1_START + (no - 1) * WEEK + 3 * DAY + plusMs;

async function rowsOf(u: string): Promise<Array<{ source: string; raw: number; points: number; reason: string | null; guild: string | null; rule: string | null; tier: number | null }>> {
  const r = await db.execute<{ source: string; raw_points: number; points: number; zero_reason: string | null; guild_id: string | null; rule: string | null; tier: number | null }>(sql`
    select source, raw_points, points, zero_reason, guild_id::text as guild_id, rule, tier from season_points where user_id = ${u}::uuid order by id`);
  return r.rows.map((x) => ({ source: x.source, raw: Number(x.raw_points), points: Number(x.points), reason: x.zero_reason, guild: x.guild_id, rule: x.rule, tier: x.tier === null ? null : Number(x.tier) }));
}

const check = async (c: { run: (tx: never) => Promise<{ count: number; sample: string[] }> }) => db.transaction((tx) => c.run(tx as never));

// ---------------------------------------------------------------------------- the session engine

let cycle = 880_000;
/** A raid entry row written directly (the award reads entries, not the world). */
async function entry(u: string, matchId: string, o: { guild?: string | null; atMs?: number; freeKit?: boolean; createdAt?: number; status?: string } = {}): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    insert into raid_entries (entry_id, match_id, cycle_id, user_id, free_kit, status, at_ms, guild_id, created_at)
    values (${id}::uuid, ${matchId}::uuid, ${cycle++}, ${u}::uuid, ${o.freeKit ?? false}, ${o.status ?? "active"}, ${o.atMs ?? 0}, ${o.guild ?? null}::uuid,
      ${new Date(o.createdAt ?? NOW - HOUR)})`);
  return id;
}
async function kill(killer: string, victim: string, matchId: string, entryId: string, at = NOW, ranked = true): Promise<number> {
  const r = await db.execute<{ id: number }>(sql`
    insert into pvp_kills (killer_id, victim_id, match_id, entry_id, ranked, at) values (${killer}::uuid, ${victim}::uuid, ${matchId}::uuid, ${entryId}::uuid, ${ranked}, ${new Date(at)}) returning id`);
  return Number(r.rows[0]!.id);
}

function summary(o: Partial<SessionSummary> & Pick<SessionSummary, "userId" | "entryId" | "matchId">): SessionSummary {
  const legs = o.legs ?? [{ no: 1, tier: 1 as TileTier, ms: 10 * MIN }];
  return {
    entryGuildId: null,
    enteredAt: NOW - HOUR,
    exitAt: NOW,
    exit: "extract",
    extracted: true,
    onMapMs: legs.reduce((n, l) => n + l.ms, 0),
    legs,
    lootValue: 0,
    lowStake: false,
    level: 5,
    bossHits: [],
    kills: [],
    ...o,
  };
}

describe("GS §9.5: the journal of one session, reproduced from its rows", () => {
  test("Rook: extract 38, PvP 15 and 0 (victim_daily), verified 5 — and the donation 60: raw 128, counted 118", async () => {
    const season = await s1();
    const [rook, kite, moss, other] = [await user(14), await user(5), await user(5), await user(5)];
    const iw = await guild("IW", [rook]);
    const dust = await guild("DUST", [kite, moss]);
    await guild("OTH", [other]);
    // [DUST] is a legit victim guild (P-7: ≥ LEGIT_MIN_POINTS non-PvP points over 7 days).
    await pt(season, kite, dust, "extract", SEASON_RULES.PVP.LEGIT_MIN_POINTS, NOW - 2 * DAY);
    await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('ts1', ${rook}::uuid, ${new Date(NOW - 5 * DAY)})`);
    const m = randomUUID();
    const e = await entry(rook, m, { guild: iw, atMs: 0 });
    await entry(kite, m, { guild: dust, atMs: 10 * MIN });
    await entry(moss, m, { guild: dust, atMs: 5 * MIN });
    // Moss already died a counted death today (to another guild).
    const mo = randomUUID();
    const prior = await kill(other, moss, mo, await entry(other, mo, { status: "exited" }), NOW - 2 * HOUR);
    await pt(season, other, null, "pvp", SEASON_RULES.PVP_POINTS[2], NOW - 2 * HOUR, { ref: `kill:${prior}` });
    const kKite = await kill(rook, kite, m, e);
    const kMoss = await kill(rook, moss, m, e);
    // Mill Creek (T1) → Ridgeback (T2) → Red Mesa (T3) → Ridgeback → Mill Creek: 31 min, loot 1 830.
    const s = summary({
      userId: rook,
      entryId: e,
      matchId: m,
      entryGuildId: iw,
      level: 14,
      legs: [
        { no: 1, tier: 1, ms: 4 * MIN },
        { no: 2, tier: 2, ms: 5 * MIN },
        { no: 3, tier: 3, ms: 12 * MIN },
        { no: 4, tier: 2, ms: 5 * MIN },
        { no: 5, tier: 1, ms: 5 * MIN },
      ],
      lootValue: 1_830,
      kills: [
        { killId: kKite, victimId: kite, ranked: true, tier: 3, legNo: 3 },
        { killId: kMoss, victimId: moss, ranked: true, tier: 2, legNo: 4 },
      ],
    });
    const out = await db.transaction((tx) => awardSummary(tx, s, season));
    assert.deepEqual(out, { extract: 38, pvp: 15, verified_daily: 5 });
    const rows = await rowsOf(rook);
    assert.deepEqual(
      rows.map((r) => [r.source, r.raw, r.points, r.reason, r.tier]),
      [
        ["extract", 38, 38, null, 3],
        ["pvp", 15, 15, null, 3],
        ["pvp", 10, 0, "victim_daily", 2],
        ["verified_daily", 5, 5, null, null],
      ],
    );
    assert.ok(rows.every((r) => r.guild === iw));
    // The donation row (P-4, written by WP-10's resource-score): 20 barrels × w 1 × 3 × 1.0 = 60.
    const unit: DonatedUnit = {
      w: 1, mg: iw, acq: ["mint"], extractedBy: rook, exitGuildId: iw, inGuildAtExit: true, mintedThisSeason: true,
      deadlineAt: NOW + DAY, homeServer: true, contested: true, clean: true,
    };
    const donate = sumPoints(Array.from({ length: 20 }, () => unitPoints(unit, { donorId: rook, guildId: iw, donorInGuild: true, donatedAt: NOW })));
    assert.deepEqual(donate, { raw: 60, points: 60 });
    const raw = rows.reduce((n, r) => n + r.raw, 0) + donate.raw;
    const counted = rows.reduce((n, r) => n + r.points, 0) + donate.points;
    assert.deepEqual([raw, counted], [128, 118]);
    // A replay of the same session writes nothing more (unique refs).
    assert.deepEqual(await db.transaction((tx) => awardSummary(tx, s, season)), {});
    assert.equal((await rowsOf(rook)).length, 4);
    assert.equal((await check(seasonUserWeeksCheck)).count, 0, "Σ rows = season_user_weeks.counted");
  });
});

describe("P-1 … P-10: every row is written, with its zero reason", () => {
  test("no guild / joined mid-raid / below level 5: personal rows (guild null); staff and a no_points sanction: 0", async () => {
    const season = await s1();
    const [solo, mid, low, staff, banned, lead] = [await user(), await user(), await user(3), await user(), await user(), await user()];
    const g = await guild("PEO", [lead, low, staff, banned]);
    await db.execute(sql`update users set role = 'admin' where id = ${staff}::uuid`);
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, season_id, reason, source) values (${banned}::uuid, 'no_points', 'season', 'ts1', 'bot', 'admin')`);
    const m = randomUUID();
    const run = async (u: string, entryGuild: string | null, level = 5) =>
      db.transaction((tx) => awardSummary(tx, summary({ userId: u, entryId: randomUUID(), matchId: m, entryGuildId: entryGuild, level, lootValue: 500 }), season));
    await run(solo, null);
    await guild("MID", [mid], new Date(NOW - 10 * MIN)); // joined after the entry (NOW − 1 h)
    await run(mid, null);
    await run(low, g, 3);
    await run(staff, g);
    await run(banned, g);
    const one = async (u: string) => (await rowsOf(u)).map((r) => [r.source, r.raw, r.points, r.reason, r.guild]);
    assert.deepEqual(await one(solo), [["extract", 10, 10, "no_guild", null]]);
    assert.deepEqual(await one(mid), [["extract", 10, 10, "no_guild", null]]);
    assert.deepEqual(await one(low), [["extract", 10, 10, "level", null]]);
    assert.deepEqual(await one(staff), [["extract", 10, 0, "staff", null]]);
    assert.deepEqual(await one(banned), [["extract", 10, 0, "sanctioned", null]]);
    // The sanction of another season says nothing about this one.
    await db.execute(sql`update user_sanctions set season_id = 'other'`);
    await run(banned, g);
    assert.deepEqual((await one(banned))[1], ["extract", 10, 10, null, g]);
  });

  test("left and rejoined the same guild mid-raid: guild_changed; free kit ×0.5; short raid; deaths: boss and PvP not_extracted", async () => {
    const season = await s1();
    const [a, b, c] = [await user(), await user(), await user()];
    const g = await guild("CHG", [a, b, c]);
    await db.execute(sql`update guild_members set joined_at = ${new Date(NOW - 10 * MIN)} where user_id = ${a}::uuid`);
    const m = randomUUID();
    await db.transaction((tx) => awardSummary(tx, summary({ userId: a, entryId: randomUUID(), matchId: m, entryGuildId: g }), season));
    assert.deepEqual((await rowsOf(a)).map((r) => [r.points, r.reason, r.guild]), [[SEASON_RULES.EXTRACT.BASE, "guild_changed", null]]);
    await db.transaction((tx) => awardSummary(tx, summary({ userId: b, entryId: randomUUID(), matchId: m, entryGuildId: g, lootValue: 900, lowStake: true }), season));
    assert.deepEqual((await rowsOf(b)).map((r) => [r.raw, r.points, r.reason]), [[14, 7, "low_stake"]]);
    await db.transaction((tx) =>
      awardSummary(tx, summary({ userId: b, entryId: randomUUID(), matchId: m, entryGuildId: g, legs: [{ no: 1, tier: 1, ms: SEASON_RULES.MIN_SESSION_MS - 1 }] }), season),
    );
    assert.deepEqual((await rowsOf(b))[1]!.reason, "short_session");
    const ec = await entry(c, m, { guild: g });
    const victim = await user();
    const k = await kill(c, victim, m, ec);
    await db.transaction((tx) =>
      awardSummary(
        tx,
        summary({
          userId: c, entryId: ec, matchId: m, entryGuildId: g, exit: "dead", extracted: false,
          bossHits: [{ tier: 2, share: 1, legNo: 1 }], kills: [{ killId: k, victimId: victim, ranked: true, tier: 1, legNo: 1 }],
        }),
        season,
      ),
    );
    assert.deepEqual((await rowsOf(c)).map((r) => [r.source, r.raw, r.points, r.reason]), [
      ["boss", SEASON_RULES.BOSS_POINTS[2], 0, "not_extracted"],
      ["pvp", SEASON_RULES.PVP_POINTS[1], 0, "not_extracted"],
    ], "no extract row for a death; boss and PvP rows say why");
  });

  test("P-6 boss share under 10 %, P-10: a row over its ceiling counts 0 (row_cap)", async () => {
    const season = await s1();
    const a = await user();
    const g = await guild("BOS", [a]);
    const m = randomUUID();
    await db.transaction((tx) =>
      awardSummary(tx, summary({ userId: a, entryId: randomUUID(), matchId: m, entryGuildId: g, bossHits: [{ tier: 3, share: 0.37, legNo: 1 }, { tier: 3, share: 0.37, legNo: 1 }] }), season),
    );
    await db.transaction((tx) => awardSummary(tx, summary({ userId: a, entryId: randomUUID(), matchId: m, entryGuildId: g, bossHits: [{ tier: 4, share: 0.05, legNo: 1 }] }), season));
    const many = Array.from({ length: SEASON_RULES.ROW_CAP.BOSS_KILLS_PER_EXIT + 1 }, () => ({ tier: 4 as TileTier, share: 1, legNo: 1 }));
    await db.transaction((tx) => awardSummary(tx, summary({ userId: a, entryId: randomUUID(), matchId: m, entryGuildId: g, bossHits: many }), season));
    const boss = (await rowsOf(a)).filter((r) => r.source === "boss").map((r) => [r.raw, r.points, r.reason]);
    // Two T3 hits of 37 %: 16.65 + 16.65 = 33 (rounded once on the row, P-10).
    assert.deepEqual(boss, [[33, 33, null], [3, 0, "boss_share"], [many.length * SEASON_RULES.BOSS_POINTS[4], 0, "row_cap"]]);
  });

  test("P-11: past ACCOUNT_WEEK_MAX a row keeps what fits (account_week_max); Σ rows = season_user_weeks.counted", async () => {
    const season = await s1();
    const a = await user();
    const g = await guild("CAP", [a]);
    await pt(season, a, g, "extract", SEASON_RULES.ACCOUNT_WEEK_MAX - 10, NOW - HOUR);
    const out = await db.transaction((tx) => awardSummary(tx, summary({ userId: a, entryId: randomUUID(), matchId: randomUUID(), entryGuildId: g, lootValue: 3_300 }), season));
    assert.equal(out.extract, 10);
    // 5 + depth 0 + loot min(25, 33) = 30, of which 10 fit.
    assert.deepEqual((await rowsOf(a)).at(-1), { source: "extract", raw: 30, points: 10, reason: "account_week_max", guild: g, rule: null, tier: 1 });
    const w = await db.execute<{ counted: number }>(sql`select counted from season_user_weeks where user_id = ${a}::uuid`);
    assert.equal(Number(w.rows[0]!.counted), SEASON_RULES.ACCOUNT_WEEK_MAX);
    assert.equal((await check(seasonUserWeeksCheck)).count, 0);
    // Rows journaled before the counter existed (the preseason before 037, an older web mid-deploy) seed it.
    const b2 = await user();
    await guild("SED", [b2]);
    await db.execute(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
      values ('ts1', null, ${b2}::uuid, 'extract', ${randomUUID()}, ${SEASON_RULES.ACCOUNT_WEEK_MAX}, ${SEASON_RULES.ACCOUNT_WEEK_MAX}, ${weekDateOf(season, NOW)}::date, ${new Date(NOW - HOUR)})`);
    const o2 = await db.transaction((tx) => awardSummary(tx, summary({ userId: b2, entryId: randomUUID(), matchId: randomUUID(), lootValue: 500 }), season));
    assert.deepEqual(o2, {}, "the old rows already fill the week");
    assert.equal((await check(seasonUserWeeksCheck)).count, 0);
  });

  test("nothing after the season's end (awardSessionPoints); the paused season marks every new row held", async () => {
    const ended = await seasonRow("tend", NOW - 20 * DAY, NOW - HOUR);
    const a = await user();
    const g = await guild("END", [a]);
    const m = randomUUID();
    const e = await entry(a, m, { guild: g });
    const out = await db.transaction((tx) =>
      awardSessionPoints(tx, { userId: a, entryId: e, matchId: m, sessionGuildId: g, enteredAt: new Date(NOW - HOUR), exit: "extract", onMapMs: 10 * MIN, lootCr: 0, bossKills: 0, rankedKills: [], level: 5, now: new Date(NOW) }),
    );
    assert.deepEqual(out, {});
    assert.equal((await rowsOf(a)).length, 0, "no row after the end");
    void ended;
    await db.execute(sql`delete from seasons`);
    const season = await s1();
    await setPointsPaused(db, SYSTEM_ACTOR, true, { seasonId: season.pointsId, reason: "bug in the boss share" });
    assert.equal(await pointsPaused(db), true);
    await db.transaction((tx) => awardSummary(tx, summary({ userId: a, entryId: randomUUID(), matchId: m, entryGuildId: g, exitAt: NOW + MIN }), season));
    const marks = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_point_marks where kind = 'hold'`);
    assert.equal(marks.rows[0]!.n, 1);
    const calcs = await guildCalcs(db, season, await holdersAt(db, season, NOW + 2 * MIN));
    assert.equal(calcs.get(g)!.weeks.get(weekDateOf(season, NOW))!.notCounted.held, SEASON_RULES.EXTRACT.BASE, "a held row counts nowhere");
    assert.equal(calcs.get(g)!.score, 0);
    const log = await db.execute<{ param: string; reason: string }>(sql`select param, reason from season_rules_changelog`);
    assert.deepEqual(log.rows.map((x) => [x.param, x.reason]), [["season_points_paused", "bug in the boss share"]], "the pause is a public changelog line");
  });
});

describe("P-7 and P-8 limits of the engine", () => {
  test("P-7: ≤ PAIR_DAILY counted kills a UTC day per guild pair (pair_daily) over several killers; an unranked or < 3 min victim — victim_unranked", async () => {
    const season = await s1();
    const P = SEASON_RULES.PVP;
    assert.ok(P.PAIR_DAILY <= 2 * P.KILLER_DAILY, "two killers reach the pair limit inside their own");
    const killers = [await user(), await user(), await user()];
    const K = await guild("KPA", killers);
    const victims: string[] = [];
    for (let i = 0; i < P.PAIR_DAILY + 3; i++) victims.push(await user());
    const V = await guild("VPA", victims);
    await pt(season, victims[0]!, V, "extract", P.LEGIT_MIN_POINTS, NOW - 2 * DAY);
    const m = randomUUID();
    const counted = victims.slice(0, P.PAIR_DAILY + 1);
    const [unranked, brief] = [victims[P.PAIR_DAILY + 1]!, victims[P.PAIR_DAILY + 2]!];
    for (const v of victims) await entry(v, m, { guild: V, atMs: v === brief ? 8 * MIN : 0 });
    // The first two killers take PAIR_DAILY victims of V between them, the third one more, an unranked one and a
    // victim on the map for 2 min (the killer's exit clock: entry at 0 + 10 min on the map).
    const plan = new Map<string, Array<{ v: string; ranked: boolean }>>(killers.map((k) => [k, []]));
    counted.forEach((v, i) => plan.get(i < P.PAIR_DAILY ? killers[i % 2]! : killers[2]!)!.push({ v, ranked: true }));
    plan.get(killers[2]!)!.push({ v: unranked, ranked: false }, { v: brief, ranked: true });
    for (const k of killers) {
      const e = await entry(k, m, { guild: K, atMs: 0, status: "exited" });
      const ks: SessionSummary["kills"] = [];
      for (const x of plan.get(k)!) ks.push({ killId: await kill(k, x.v, m, e, NOW, x.ranked), victimId: x.v, ranked: x.ranked, tier: 1 as TileTier, legNo: 1 });
      await db.transaction((tx) => awardSummary(tx, summary({ userId: k, entryId: e, matchId: m, entryGuildId: K, kills: ks }), season));
    }
    const pvp = async (u: string) => (await rowsOf(u)).filter((r) => r.source === "pvp").map((r) => [r.points, r.reason]);
    const full = SEASON_RULES.PVP_POINTS[1];
    assert.deepEqual([...(await pvp(killers[0]!)), ...(await pvp(killers[1]!))].filter(([p]) => p === full).length, P.PAIR_DAILY);
    assert.deepEqual(await pvp(killers[2]!), [[0, "pair_daily"], [0, "victim_unranked"], [0, "victim_unranked"]]);
    const pair = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from season_points where source = 'pvp' and points > 0 and guild_id = ${K}::uuid and victim_guild_id = ${V}::uuid`);
    assert.equal(pair.rows[0]!.n, P.PAIR_DAILY);
    // Another guild of the same killers' day is another pair: it still counts.
    const w = await user();
    const W = await guild("WPA", [w]);
    await pt(season, w, W, "extract", P.LEGIT_MIN_POINTS, NOW - 2 * DAY);
    const m2 = randomUUID();
    await entry(w, m2, { guild: W, atMs: 0 });
    const e2 = await entry(killers[2]!, m2, { guild: K, atMs: 0 });
    const k2 = await kill(killers[2]!, w, m2, e2);
    await db.transaction((tx) =>
      awardSummary(tx, summary({ userId: killers[2]!, entryId: e2, matchId: m2, entryGuildId: K, kills: [{ killId: k2, victimId: w, ranked: true, tier: 1, legNo: 1 }] }), season),
    );
    assert.deepEqual((await pvp(killers[2]!)).at(-1), [full, null]);
  });

  test("P-8: a pass bought after the entry — verified_no_pass; under 24 h in the guild — verified_tenure; else the bonus", async () => {
    const season = await s1();
    const [late, fresh, ok, lead] = [await user(), await user(), await user(), await user()];
    const g = await guild("VRF", [lead, late, ok]);
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${fresh}::uuid, ${g}::uuid, 'member', ${new Date(NOW - 10 * HOUR)})`);
    const pass = (u: string, at: number) => db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('ts1', ${u}::uuid, ${new Date(at)})`);
    await pass(late, NOW - 30 * MIN); // the entry was at NOW − 1 h
    await pass(fresh, NOW - 5 * DAY);
    await pass(ok, NOW - 5 * DAY);
    for (const u of [late, fresh, ok]) {
      await db.transaction((tx) => awardSummary(tx, summary({ userId: u, entryId: randomUUID(), matchId: randomUUID(), entryGuildId: g }), season));
    }
    const bonus = async (u: string) => (await rowsOf(u)).filter((r) => r.source === "verified_daily").map((r) => [r.raw, r.points, r.reason, r.guild]);
    const V = SEASON_RULES.VERIFIED_DAILY;
    assert.deepEqual(await bonus(late), [[V, 0, "verified_no_pass", g]]);
    assert.deepEqual(await bonus(fresh), [[V, 0, "verified_tenure", g]]);
    assert.deepEqual(await bonus(ok), [[V, V, null, g]]);
  });
});

// ---------------------------------------------------------------------------- the board

describe("the board: knee, best weeks, unique places (P-13 … P-15), GS §9.2–§9.3", () => {
  test("GS §9.2: [IW] S 10 100 → W 8 630, [DUST] 2 595; the week line; §9.3 A: 9 610 → 8 483", async () => {
    const season = await s1();
    const iwUsers = [await user(), await user(), await user(), await user()];
    const dustUsers = [await user(), await user()];
    const iw = await guild("IW", iwUsers);
    const dust = await guild("DUST", dustUsers);
    const at = inWeek(3);
    for (const [k, p] of [3_000, 3_000, 3_000, 610].entries()) await pt(season, iwUsers[k]!, iw, "extract", p, at);
    await pt(season, iwUsers[0]!, iw, "verified_daily", 490, at);
    await pt(season, dustUsers[0]!, dust, "extract", 2_470, at);
    await pt(season, dustUsers[1]!, dust, "verified_daily", 125, at);
    const dto = await boardDto(db, season, { at: weekBounds(season, 3).start + DAY, scope: "week", week: "current" });
    assert.deepEqual(dto.rows.map((r) => [r.tag, r.raw, r.counted]), [["IW", 10_100, 8_630], ["DUST", 2_595, 2_595]]);
    // The next week, [IW] and [DUST] wear last week's honour (GS §6.1).
    const next = await boardDto(db, season, { at: weekBounds(season, 4).start + DAY, scope: "season", week: "current" });
    assert.deepEqual(next.honor.map((h) => [h.tag, h.label]), [["IW", "Week 3 · #1"], ["DUST", "Week 3 · #2"]]);
    assert.equal(weekCountedLabel(dto.rows[0]!.counted, dto.rows[0]!.raw), "Counted 8,630 of raw 10,100 · above 8,000 counts at 30%");
    assert.equal(dto.rows[0]!.notCounted.knee, 10_100 - 8_630);
    assert.equal(guildWeek(9_610), 8_483, "§9.3 A: without a single verified");
  });

  test("P-14: the season score is the best 10 of the weeks' W; the board and the shared functions agree", async () => {
    const season = await s1();
    const u = [await user(), await user(), await user(), await user()];
    const g = await guild("BST", u);
    const weeks = [9_000, 500, 12_000, 300, 4_000, 8_000, 100, 7_000, 6_500, 2_000, 11_000];
    for (const [k, s] of weeks.entries()) {
      // Split over accounts (each ≤ ACCOUNT_WEEK_MAX): the guild week is the sum.
      let left = s;
      for (const acc of u) {
        const p = Math.min(left, SEASON_RULES.ACCOUNT_WEEK_MAX);
        if (p > 0) await pt(season, acc, g, "extract", p, inWeek(k + 1));
        left -= p;
      }
    }
    const b = await rankBoard(db, season, { at: NOW });
    const expected = seasonScore(weeks.map(guildWeek));
    assert.equal(b.ranked[0]!.calc.score, expected);
    const all = weeks.map(guildWeek).reduce((a, x) => a + x, 0);
    const dto = await boardDto(db, season, { at: NOW, scope: "season", week: "current" });
    assert.equal(dto.rows[0]!.counted, expected);
    assert.equal(dto.rows[0]!.notCounted.best_weeks, all - expected);
  });

  test("P-15: every place unique — the score, then who got there first, donation points, age, id", async () => {
    const season = await s1();
    const mk = async (tag: string, founded = new Date(NOW - 60 * DAY)) => {
      const u = await user();
      return { u, g: await guild(tag, [u], founded) };
    };
    const [a, b, c, d] = [await mk("AAA"), await mk("BBB"), await mk("CCC"), await mk("DDD", new Date(NOW - 90 * DAY))];
    await pt(season, a.u, a.g, "extract", 500, inWeek(2, HOUR)); // reached 500 later …
    await pt(season, b.u, b.g, "extract", 500, inWeek(2)); // … than B
    await pt(season, c.u, c.g, "extract", 400, inWeek(1));
    await pt(season, d.u, d.g, "extract", 400, inWeek(1));
    await pt(season, c.u, c.g, "donate", 100, inWeek(2, 2 * HOUR)); // C: 500 with donations, reached last
    const dto = await boardDto(db, season, { at: NOW, scope: "season", week: "current" });
    assert.deepEqual(dto.rows.map((r) => [r.pos, r.tag]), [[1, "BBB"], [2, "AAA"], [3, "CCC"], [4, "DDD"]]);
    assert.deepEqual(dto.rows.map((r) => r.tie), ["reached_at", "reached_at", "reached_at", null]);
    assert.equal(dto.rows[0]!.tieLabel, "Tied on points — ranked by who got there first");
    assert.equal(new Set(dto.rows.map((r) => r.pos)).size, dto.rows.length);
  });

  test("splitting one account into N never raises the guild: W depends on S only, linked accounts share one limit (property)", async () => {
    // Pure: any split of a week's S over accounts gives the same W; the season score follows.
    let seed = 7;
    const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    for (let t = 0; t < 200; t++) {
      const s = Math.floor(rnd() * 30_000);
      const n = 1 + Math.floor(rnd() * 6);
      const cuts = Array.from({ length: n - 1 }, () => Math.floor(rnd() * s)).sort((x, y) => x - y);
      const parts = [...cuts, s].map((v, k) => v - (k === 0 ? 0 : cuts[k - 1]!));
      assert.equal(guildWeek(parts.reduce((x, y) => x + y, 0)), guildWeek(s));
    }
    // DB: one person on two linked accounts cannot pass one ACCOUNT_WEEK_MAX (week close, P-11).
    const season = await s1();
    const [solo, altA, altB] = [await user(), await user(), await user()];
    const g1 = await guild("ONE", [solo]);
    const g2 = await guild("TWO", [altA, altB]);
    const lo = altA < altB ? altA : altB;
    const hi = altA < altB ? altB : altA;
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"dev_h"}]'::jsonb)`);
    const at = inWeek(4);
    for (let k = 0; k < 4; k++) {
      await pt(season, solo, g1, "extract", Math.min(SEASON_RULES.ACCOUNT_WEEK_MAX, 1_000), at + k * HOUR);
      await pt(season, altA, g2, "extract", 1_000, at + k * HOUR);
      await pt(season, altB, g2, "extract", 1_000, at + k * HOUR + MIN);
    }
    // Rows were written whole (the award caps one account; here the solo account itself is over too).
    await closeWeek(db, season, 4, new Date(NOW));
    const b = await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, at) });
    const s = (g: string) => b.ranked.find((r) => r.calc.guildId === g)!.week!.s;
    assert.equal(s(g2), SEASON_RULES.ACCOUNT_WEEK_MAX, "the linked pair: one limit");
    assert.ok(s(g2) <= SEASON_RULES.ACCOUNT_WEEK_MAX);
    assert.equal((await check(seasonUserWeeksCheck)).count, 0, "compensations keep season_user_weeks in step");
    assert.equal((await check(seasonCompensationsCheck)).count, 0);
  });
});

describe("week close: P-11 linked, P-12 PvP cuts, the cache, the digest", () => {
  test("linked accounts get one verified bonus a day; P-12 cuts PvP over 10 % of the victim guild and over 25 % of non-PvP", async () => {
    const season = await s1();
    const [ga, gb, h1, v1, x1, x2] = [await user(), await user(), await user(), await user(), await user(), await user()];
    const G = await guild("GGG", [ga, gb]);
    const H = await guild("HHH", [h1]);
    const V = await guild("VVV", [v1]);
    const X = await guild("XXX", [x1, x2]);
    const at = inWeek(5);
    // G: non-PvP 600, PvP from V 300 (V's own non-PvP 1 000 → 100 allowed). H: non-PvP 100, PvP from V 50 (→ share cut 25).
    await pt(season, ga, G, "extract", 600, at);
    for (let k = 0; k < 30; k++) await pt(season, gb, G, "pvp", 10, at + k * MIN, { victimGuild: V });
    await pt(season, h1, H, "extract", 100, at);
    for (let k = 0; k < 5; k++) await pt(season, h1, H, "pvp", 10, at + k * MIN, { victimGuild: V });
    await pt(season, v1, V, "extract", 1_000, at);
    // X: two linked accounts, both with a verified bonus the same day.
    const [lo, hi] = x1 < x2 ? [x1, x2] : [x2, x1];
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"handoff"}]'::jsonb)`);
    await pt(season, x1, X, "verified_daily", 5, at);
    await pt(season, x2, X, "verified_daily", 5, at + MIN);
    // GS §2.8: until the week close the PvP on the board is provisional.
    const before = await boardDto(db, season, { at: NOW, scope: "season", week: "current" });
    const rowG = (d: typeof before) => d.rows.find((x) => x.guildId === G)!;
    assert.deepEqual([rowG(before).pvpProvisional, rowG(before).bySource.pvp], [300, 300]);
    const r = await closeWeek(db, season, 5, new Date(NOW));
    assert.equal(r.status, "closed");
    const afterSeason = await boardDto(db, season, { at: NOW, scope: "season", week: "current" });
    assert.deepEqual([rowG(afterSeason).pvpProvisional, rowG(afterSeason).bySource.pvp], [0, 100], "closed: P-12 applied, nothing provisional");
    const wk5 = await boardDto(db, season, { at: weekBounds(season, 5).start + DAY, scope: "week", week: "current" });
    assert.deepEqual([wk5.weekNo, wk5.weekClosed, rowG(wk5).pvpProvisional], [5, true, 0]);
    const wk6 = await boardDto(db, season, { at: weekBounds(season, 6).start + DAY, scope: "week", week: "current" });
    assert.equal(wk6.weekClosed, false);
    assert.equal(r.p12, 200 + 25);
    assert.equal(r.p11, 5);
    const comp = await db.execute<{ guild_id: string; rule: string; reason: string; s: number }>(sql`
      select guild_id::text as guild_id, rule, zero_reason as reason, sum(points)::int as s from season_points
      where voids_id is not null group by 1, 2, 3 order by 1, 2, 3`);
    const by = new Map(comp.rows.map((x) => [`${x.guild_id}|${x.reason ?? ""}`, Number(x.s)]));
    assert.equal(by.get(`${G}|pvp_victim_share`), -200);
    assert.equal(by.get(`${H}|pvp_share`), -25);
    assert.equal(by.get(`${X}|`), -5);
    const b = await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, at) });
    const wk = (g: string) => b.ranked.find((x) => x.calc.guildId === g)!.week!;
    assert.deepEqual([wk(G).s, wk(H).s, wk(X).s], [700, 125, 5]);
    assert.equal(wk(G).notCounted["rule:P-12"], 200);
    // GS §8.7: the digest shows the voids per guild and rule, `−X pts (rule N)`.
    const dg = (await digestsView(db, NOW, season)).weeks.find((x) => x.weekNo === 5)!;
    assert.deepEqual(dg.voided.map((x) => [x.guildId, x.label]), [
      [G, "−200 pts (rule P-12)"],
      [H, "−25 pts (rule P-12)"],
      [X, "−5 pts (rule P-11)"],
    ]);
    // A second close of the week writes nothing.
    assert.equal((await closeWeek(db, season, 5, new Date(NOW))).status, "already");
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_points where voids_id is not null`);
    assert.equal(n.rows[0]!.n, 30 + 5 + 1, "prorated over every PvP row (6 or 7 of each 10 for G, 5 of each for H), one bonus");
  });

  test("the board recomputed from the journal equals the cache the close wrote; the digest is stable", async () => {
    const season = await s1();
    const [a, b2, c] = [await user(), await user(), await user()];
    const A = await guild("CAA", [a, b2]);
    const C = await guild("CCC", [c]);
    const at = inWeek(6);
    await pt(season, a, A, "extract", 5_000, at);
    await pt(season, b2, A, "extract", 4_500, at + HOUR);
    await pt(season, b2, A, "verified_daily", 5, at + 2 * HOUR);
    await pt(season, c, C, "boss", 45, at);
    await pt(season, c, null, "extract", 30, at, { reason: "no_guild" });
    const done = await closeDueWeeks(db, new Date(NOW));
    assert.deepEqual(done.map((x) => x.weekNo), Array.from({ length: 9 }, (_, k) => k + 1), "weeks 1…9 are due (week 10 closes 24 h 10 min after its end)");
    const week = weekDateOf(season, at);
    const cache = await db.execute<{ guild_id: string; points: number; bonus: number; raw: number; w: number; closed: boolean; reached_at: Date | null; digest: string | null }>(sql`
      select guild_id::text as guild_id, points, bonus, raw, w, closed, reached_at, digest from season_guild_weeks where week = ${week}::date order by guild_id`);
    const calcs = await guildCalcs(db, season, await holdersAt(db, season, NOW));
    for (const x of cache.rows) {
      const wk = calcs.get(x.guild_id)!.weeks.get(week)!;
      assert.deepEqual([Number(x.points) + Number(x.bonus), Number(x.bonus), Number(x.raw), Number(x.w), x.closed], [wk.s, wk.bonus, wk.raw, wk.w, true]);
      assert.equal(new Date(x.reached_at!).getTime(), wk.lastAt);
    }
    assert.equal(cache.rows.length, 2);
    assert.equal((await check(seasonGuildWeeksCheck)).count, 0);
    // The digest: one line per row in id order, the same hash whatever order they come in.
    const rows = await weekRows(db, season.pointsId, week);
    const h = createHash("sha256");
    for (const r of rows) h.update(`${digestLine(r)}\n`);
    const dg = await db.execute<{ sha256: string; row_count: number }>(sql`select sha256, row_count from season_week_digests where week = ${week}::date`);
    assert.equal(dg.rows[0]!.sha256, h.digest("hex"));
    assert.equal(digestOf([...rows].reverse()), dg.rows[0]!.sha256);
    assert.equal(Number(dg.rows[0]!.row_count), 5);
    assert.equal(digestLine({ id: 7, guildId: "ABC", source: "pvp", points: -3, state: "void" }), "7|abc|pvp|-3|void");
    assert.equal((await closeDueWeeks(db, new Date(NOW))).length, 0, "a re-run closes nothing");
    const v = await digestsView(db, NOW, season);
    assert.equal(v.weeks.length, 9);
  });
});

// ---------------------------------------------------------------------------- holders, roster lock, rights

describe("score holders (M-4, M-5, M-8) and the T−21 roster", () => {
  test("a leave before T−21 takes the points out, after T−21 not; a kick never — until the kicked member joins another guild before the lock", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 90 * DAY; // ends in 10 days: T−21 was 11 days ago
    const season = await seasonRow("tsl", start, start + SEASON_RULES.LENGTH_DAYS * DAY);
    assert.ok(season.rosterLockAt! < NOW);
    const [stay, leaver, kicked, late, mover] = [await user(), await user(), await user(), await user(), await user()];
    const g = await guild("HLD", [stay, leaver, kicked, mover]);
    const other = await guild("OTR", [await user()]);
    const pre = season.rosterLockAt! - 5 * DAY;
    for (const u of [stay, leaver, kicked, mover]) await pt(season, u, g, "extract", 100, pre);
    // Before the lock: mover is kicked and joins another guild; kicked is kicked and stays out.
    const hist = (u: string, gid: string, joined: number, ended: number | null, end: string | null) =>
      db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${u}::uuid, ${gid}::uuid, ${new Date(joined)}, ${ended === null ? null : new Date(ended)}, ${end})`);
    const founded = NOW - 60 * DAY;
    await db.execute(sql`delete from guild_members where user_id in (${kicked}::uuid, ${mover}::uuid)`);
    await hist(kicked, g, founded, pre + HOUR, "kicked");
    await hist(mover, g, founded, pre + HOUR, "kicked");
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${mover}::uuid, ${other}::uuid, 'member', ${new Date(pre + 2 * HOUR)})`);
    const scoreAt = async (at: number) => (await rankBoard(db, season, { at })).ranked.find((r) => r.calc.guildId === g)?.calc.score ?? 0;
    assert.equal(await scoreAt(pre + 3 * HOUR), 300, "stay + leaver + kicked (the mover joined another guild)");
    // The roster at T−21: the cron writes it once.
    const r1 = await lockRosterIfDue(db, new Date(NOW), season);
    const r2 = await lockRosterIfDue(db, new Date(NOW + HOUR), season);
    assert.deepEqual([r1.status, r2.status], ["done", "already"]);
    const roster = await db.execute<{ user_id: string; kind: string }>(sql`select user_id::text as user_id, kind from season_rosters where guild_id = ${g}::uuid order by user_id`);
    assert.deepEqual(roster.rows.map((x) => [x.user_id, x.kind]).sort(), [[kicked, "kicked"], [leaver, "member"], [stay, "member"]].sort());
    const claims = await db.execute<{ n: number }>(sql`select count(*)::int as n from season_claims where season_id = 'tsl'`);
    assert.equal(claims.rows[0]!.n, roster.rows.length + 2, "one claim per roster account (the other guild's leader and the mover too)");
    assert.equal((await check(seasonClaimsCheck)).count, 0);
    // After the lock: the leaver leaves — the points stay; a new member brings nothing.
    await db.execute(sql`delete from guild_members where user_id = ${leaver}::uuid`);
    await hist(leaver, g, founded, NOW - HOUR, "left");
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${late}::uuid, ${g}::uuid, 'member', ${new Date(NOW - HOUR)})`);
    await pt(season, late, g, "extract", 50, NOW - 30 * MIN);
    assert.equal(await scoreAt(NOW), 300);
    // The late joiner's row is not `left` (only leaves before the lock are, M-4): joined_after_lock (GS §5.5).
    const nc = (await rankBoard(db, season, { at: NOW })).ranked.find((r) => r.calc.guildId === g)!.calc.weeks.get(weekDateOf(season, NOW - 30 * MIN))!.notCounted;
    assert.deepEqual([nc.joined_after_lock, nc.left], [50, undefined]);
    // GS §8.10: a week closed after T−21 is cached from the roster's rows only (the mover's 100 are not in it).
    const closed = await closeWeek(db, season, weekNoOf(season, pre), new Date(NOW));
    assert.equal(closed.status, "closed");
    const cache = await db.execute<{ s: number }>(sql`select points + bonus as s from season_guild_weeks where guild_id = ${g}::uuid and week = ${weekDateOf(season, pre)}::date`);
    assert.equal(Number(cache.rows[0]!.s), 300);
    assert.equal((await check(seasonRosterScoreCheck)).count, 0);
    await db.execute(sql`update season_guild_weeks set points = points + 100 where guild_id = ${g}::uuid and week = ${weekDateOf(season, pre)}::date`);
    assert.equal((await check(seasonRosterScoreCheck)).count, 1, "a cache counting a non-roster member's rows is caught");
    const h = await holdersAt(db, season, NOW);
    assert.equal(h.source, "roster");
    assert.ok(!h.prize.get(g)!.has(leaver), "the leaver after the lock loses the prize right (M-4)");
    assert.ok(h.prize.get(g)!.has(kicked), "the kicked member keeps it (M-5)");
  });

  test("before T−21 a voluntary leave recounts the guild's past weeks (M-4); the board shows it as `left`", async () => {
    const season = await s1();
    const [a, b2] = [await user(), await user()];
    const g = await guild("LVB", [a, b2]);
    await pt(season, a, g, "extract", 300, inWeek(2));
    await pt(season, b2, g, "extract", 200, inWeek(2));
    assert.equal((await rankBoard(db, season, { at: NOW })).ranked[0]!.calc.score, 500);
    await db.execute(sql`delete from guild_members where user_id = ${b2}::uuid`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${b2}::uuid, ${g}::uuid, ${new Date(NOW - 60 * DAY)}, ${new Date(NOW)}, 'left')`);
    const b = await rankBoard(db, season, { at: NOW + MIN });
    assert.equal(b.ranked[0]!.calc.score, 300);
    assert.equal(b.ranked[0]!.calc.weeks.get(weekDateOf(season, inWeek(2)))!.notCounted.left, 200);
  });

  test("the prize right (Z-1 … Z-7): pass, roster, tenure, level, activity, no sanction; linked accounts — the larger P", async () => {
    const season = await s1();
    const [a, b2, c] = [await user(10), await user(10), await user(10)];
    const g = await guild("PRZ", [a, b2, c]);
    for (const u of [a, b2, c]) {
      await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('ts1', ${u}::uuid, ${new Date(S1_START - DAY)})`);
      for (let k = 0; k < SEASON_RULES.Z.MIN_SESSIONS; k++) {
        await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, at, on_map_ms)
          values (${randomUUID()}::uuid, ${randomUUID()}::uuid, ${u}::uuid, ${k < SEASON_RULES.Z.MIN_EXTRACTS ? "extract" : "dead"}, '{}'::jsonb, ${new Date(inWeek(3) + k * HOUR)}, ${XP.MIN_ONMAP_MS})`);
      }
    }
    await pt(season, a, g, "extract", 900, inWeek(2));
    await pt(season, b2, g, "extract", 300, inWeek(2));
    await pt(season, c, g, "extract", 100, inWeek(2));
    const [lo, hi] = a < b2 ? [a, b2] : [b2, a];
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"dev_h"}]'::jsonb)`);
    await db.execute(sql`insert into user_sanctions (user_id, kind, scope, season_id, reason, source) values (${c}::uuid, 'no_prize', 'season', 'ts1', 'x', 'admin')`);
    const rights = await prizeRights(db, season, [g], NOW);
    assert.deepEqual([rights.get(a)!.ok, rights.get(b2)!.ok, rights.get(c)!.ok], [true, false, false]);
    assert.equal(rights.get(b2)!.checks.find((x) => x.key === "one_prize")!.ok, false, "Z-7: a (larger P) holds it");
    assert.equal(rights.get(c)!.checks.find((x) => x.key === "sanctions")!.ok, false);
    assert.equal(rights.get(a)!.spoils, false, "no payout address yet (Z-6): the right, no SPOILS share");
    assert.equal(rights.get(a)!.p, 900_000, "P_u in milli-points: the whole week, below the knee");
    const me = await boardMe(db, a, NOW, season);
    assert.ok(me.guild && me.guild.eligible && me.guild.checkLabels.includes("✓ Season Pass"));
    assert.equal(me.account.label, `Weekly account limit 0/${SEASON_RULES.ACCOUNT_WEEK_MAX.toLocaleString("en-US")}`);
  });
});

describe("GET /api/season/board/me: the own row and the share (GS §6.1, §6.3, §7.3)", () => {
  test("the caller's guild row comes back also below the top BOARD.TOP", async () => {
    const season = await s1();
    const at = inWeek(9);
    await db.execute(sql.raw(`do $$ declare i int; uid uuid; gid uuid; begin
      for i in 1..${SEASON_RULES.BOARD.TOP} loop
        insert into users (email, password_hash, nickname, deposit_address) values ('bulk' || i || '@test.local', 'x', 'bulk' || i, 'dep-bulk' || i) returning id into uid;
        gid := gen_random_uuid();
        insert into guilds (id, name, tag, created_by, created_at) values (gid, 'Bulk ' || i, 'K' || lpad(i::text, 3, '0'), uid, now() - interval '60 days');
        insert into guild_members (user_id, guild_id, role, joined_at) values (uid, gid, 'leader', now() - interval '60 days');
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
          values ('ts1', gid, uid, 'extract', gen_random_uuid()::text, 100 + i, 100 + i, '${weekDateOf(season, at)}'::date, '${new Date(at).toISOString()}'::timestamptz);
      end loop; end $$`));
    const a = await user();
    const g = await guild("LOW", [a]);
    await pt(season, a, g, "extract", 10, at);
    const pub = await publicBoard(db, { scope: "season", week: "current", now: NOW, season });
    assert.equal(pub.rows.length, SEASON_RULES.BOARD.TOP);
    assert.ok(!pub.rows.some((x) => x.guildId === g));
    const me = await boardMe(db, a, NOW, season);
    assert.deepEqual([me.guild?.row?.guildId, me.guild?.row?.pos, me.guild?.row?.counted], [g, SEASON_RULES.BOARD.TOP + 1, 10]);
  });

  test("Your share is the book's prizeSplit: the per-person cap, leavers after T−21 in the denominator, Z-7 against a linked account of another prize guild", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 90 * DAY; // ends in 10 days: T−21 was 11 days ago, T−14 4 days ago
    const season = await seasonRow("tsp", start, start + SEASON_RULES.LENGTH_DAYS * DAY);
    const pre = season.rosterLockAt! - 5 * DAY;
    /** A member who passes Z-1…Z-6: pass, level 10, the season's sessions and extracts, a wallet before T−14. */
    const eligible = async () => {
      const u = await user(10);
      await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('tsp', ${u}::uuid, ${new Date(start - DAY)})`);
      await db.execute(sql`update users set payout_dest = ${`sol:${u.replace(/-/g, "").slice(0, 32)}`}, payout_dest_at = ${new Date(NOW - 20 * DAY)} where id = ${u}::uuid`);
      for (let k = 0; k < SEASON_RULES.Z.MIN_SESSIONS; k++) {
        await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, at, on_map_ms)
          values (${randomUUID()}::uuid, ${randomUUID()}::uuid, ${u}::uuid, ${k < SEASON_RULES.Z.MIN_EXTRACTS ? "extract" : "dead"}, '{}'::jsonb, ${new Date(pre + k * HOUR)}, ${XP.MIN_ONMAP_MS})`);
      }
      return u;
    };
    const [lead, y, a, b2, leaver, x] = [await eligible(), await eligible(), await eligible(), await eligible(), await eligible(), await eligible()];
    const G = await guild("SHR", [lead, y, a, b2, leaver]);
    const T = await guild("TOP", [x]);
    // Below the knee: W = S, P_u = points × 1 000.
    for (const [u, n] of [[lead, 600], [y, 200], [a, 100], [b2, 100], [leaver, 500]] as const) await pt(season, u, G, "extract", n, pre);
    await pt(season, x, T, "extract", 3_000, pre);
    const [lo, hi] = x < y ? [x, y] : [y, x];
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"dev_h"}]'::jsonb)`);
    assert.equal((await lockRosterIfDue(db, new Date(NOW - 2 * HOUR), season)).status, "done");
    // After the lock the leaver leaves: the points stay in the score, the right goes (M-4), the share stays in the denominator.
    await db.execute(sql`delete from guild_members where user_id = ${leaver}::uuid`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${leaver}::uuid, ${G}::uuid, ${new Date(NOW - 60 * DAY)}, ${new Date(NOW - HOUR)}, 'left')`);
    // Y alone in its guild would hold the right; X (place 1, larger P) holds it for the linked pair (Z-7).
    assert.equal((await prizeRights(db, season, [G], NOW)).get(y)!.ok, true, "resolved inside G only");
    const meY = await boardMe(db, y, NOW, season);
    assert.equal(meY.guild!.eligible, false);
    assert.equal(meY.guild!.checks.find((c) => c.key === "one_prize")!.ok, false);
    assert.equal(meY.guild!.share, 0);
    // Recipients lead, a, b2 (n = 3, cap max(25 %, 1/3)); Σ P = 800 + the leaver's 500.
    const meLead = await boardMe(db, lead, NOW, season);
    const meA = await boardMe(db, a, NOW, season);
    assert.equal(meLead.guild!.row!.pos, 2);
    assert.ok(Math.abs(meLead.guild!.share - 1 / 3) < 1e-6, `capped at 1/3, not 600/1 300 or 600/1 000: ${meLead.guild!.share}`);
    assert.ok(Math.abs(meA.guild!.share - 100 / 1_300) < 1e-6, `${meA.guild!.share}`);
    assert.equal(meA.guild!.shareLabel, "Your share: 7.7% of the guild prize (if the season ended now)");
    const meLeaver = await boardMe(db, leaver, NOW, season);
    assert.equal(meLeaver.guild, null, "no longer in a guild");
    // The public board counts the right the same way: 3 in G (Y lost it to X), 1 in T.
    const pub = await publicBoard(db, { scope: "season", week: "current", now: NOW, season });
    assert.deepEqual(pub.rows.map((r) => [r.tag, r.prizeRank, r.prizeEligible]), [["TOP", 1, 1], ["SHR", 2, 3]]);
  });
});

// ---------------------------------------------------------------------------- marks (§8.6–§8.7)

describe("hold, release, void (GS §8.6–§8.7)", () => {
  test("a guild's rows need a flag of that guild; an account's rows a flag about it; each write is audited", async () => {
    const season = await s1();
    const [a, b2] = [await user(), await user()];
    const g = await guild("MRK", [a]);
    const other = await guild("OTH", [b2]);
    await pt(season, a, g, "extract", 40, inWeek(3));
    await pt(season, a, g, "pvp", 20, inWeek(3));
    const flag = async (guildId: string | null, users: string[]) =>
      Number((await db.execute<{ id: number }>(sql`
        insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, user_ids, guild_id, evidence)
        values ('A-2', 'pvp_matrix', ${guildId ? "guild" : "user"}, ${randomUUID()}, 'killer', 's:ts1', ${`{${users.join(",")}}`}::uuid[], ${guildId}::uuid, '{}'::jsonb)
        returning id`)).rows[0]!.id);
    const fg = await flag(g, []);
    const fo = await flag(other, []);
    const fu = await flag(null, [a]);
    const sel = { seasonId: season.pointsId, guildId: g };
    assert.deepEqual(await holdPoints(db, SYSTEM_ACTOR, { selection: sel, flagId: null, rule: "A-2" }), { ok: false, error: "needs_flag" });
    assert.deepEqual(await holdPoints(db, SYSTEM_ACTOR, { selection: sel, flagId: fo, rule: "A-2" }), { ok: false, error: "flag_not_theirs" });
    assert.deepEqual(await holdPoints(db, SYSTEM_ACTOR, { selection: sel, flagId: fg, rule: "A-2" }), { ok: true, rows: 2, points: 60 });
    const score = async () => (await rankBoard(db, season, { at: NOW })).ranked.find((r) => r.calc.guildId === g)?.calc.score ?? 0;
    assert.equal(await score(), 0, "held rows count nowhere");
    assert.deepEqual(await releasePoints(db, SYSTEM_ACTOR, { selection: sel, flagId: fg, rule: "A-2" }), { ok: true, rows: 2, points: 60 });
    assert.equal(await score(), 60);
    const pvpOnly = { seasonId: season.pointsId, userId: a, source: "pvp" as const };
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: pvpOnly, flagId: fu, rule: "A-2" }), { ok: true, rows: 1, points: 20 });
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: pvpOnly, flagId: fu, rule: "A-2" }), { ok: true, rows: 0, points: 0 }, "nothing left to void");
    assert.equal(await score(), 40);
    const comp = await db.execute<{ points: number; rule: string; voids_id: number }>(sql`select points, rule, voids_id from season_points where voids_id is not null`);
    assert.deepEqual(comp.rows.map((x) => [Number(x.points), x.rule]), [[-20, "A-2"]]);
    assert.equal((await check(seasonUserWeeksCheck)).count, 0);
    assert.equal((await check(seasonCompensationsCheck)).count, 0);
    const audit = await db.execute<{ action: string }>(sql`select action from admin_audit order by id`);
    assert.deepEqual(audit.rows.map((x) => x.action), ["season_hold", "season_release", "season_void", "season_void"]);
  });

  test("the pause's holds are lifted publicly for the whole season after the resume; a flagged hold on top stays", async () => {
    const season = await s1();
    const [a, b2] = [await user(), await user()];
    const g = await guild("PAU", [a]);
    const h = await guild("PAV", [b2]);
    await setPointsPaused(db, SYSTEM_ACTOR, true, { seasonId: season.pointsId, reason: "boss share bug" });
    const run = (u: string, gid: string) =>
      db.transaction((tx) => awardSummary(tx, summary({ userId: u, entryId: randomUUID(), matchId: randomUUID(), entryGuildId: gid, lootValue: 500 }), season));
    await run(a, g);
    await run(a, g);
    await run(b2, h);
    const score = async (gid: string) => (await rankBoard(db, season, { at: NOW + MIN })).ranked.find((r) => r.calc.guildId === gid)?.calc.score ?? 0;
    assert.deepEqual([await score(g), await score(h)], [0, 0], "held by the pause: nowhere");
    // One of H's rows is held with a flag of H on top of the pause (Vlad looks at it before the release).
    const fh = Number((await db.execute<{ id: number }>(sql`
      insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, user_ids, guild_id, evidence)
      values ('A-2', 'pvp_matrix', 'guild', ${randomUUID()}, 'killer', 's:ts1', '{}'::uuid[], ${h}::uuid, '{}'::jsonb) returning id`)).rows[0]!.id);
    assert.equal((await holdPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, guildId: h }, flagId: fh, rule: "A-2" }, new Date(NOW + 2 * MIN))).ok, true);
    // Refused while the pause is on: new rows would keep being held.
    assert.deepEqual(await releasePaused(db, SYSTEM_ACTOR, { seasonId: season.pointsId, reason: "fixed" }, new Date(NOW + 3 * MIN)), { ok: false, error: "still_paused" });
    await setPointsPaused(db, SYSTEM_ACTOR, false, { seasonId: season.pointsId, reason: "fixed in 0.3.1" }, new Date(NOW + 4 * MIN));
    assert.equal(await score(g), 0, "the resume alone holds new rows no more, the old ones stay held");
    const per = SEASON_RULES.EXTRACT.BASE + 5;
    assert.deepEqual(await releasePaused(db, SYSTEM_ACTOR, { seasonId: season.pointsId, reason: "fixed in 0.3.1" }, new Date(NOW + 5 * MIN)), { ok: true, rows: 2, points: 2 * per });
    assert.equal(await score(g), 2 * per, "G's rows count again");
    assert.equal(await score(h), 0, "H's row held with a flag stays held");
    assert.deepEqual(await releasePaused(db, SYSTEM_ACTOR, { seasonId: season.pointsId, reason: "again" }, new Date(NOW + 6 * MIN)), { ok: false, error: "nothing_held" });
    assert.deepEqual(await releasePoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, guildId: h }, flagId: fh, rule: "A-2" }, new Date(NOW + 7 * MIN)), { ok: true, rows: 1, points: per });
    assert.equal(await score(h), per);
    const log = await db.execute<{ param: string; old_value: unknown; reason: string }>(sql`select param, old_value, reason from season_rules_changelog order by id`);
    assert.deepEqual(log.rows.map((x) => [x.param, x.reason]), [
      ["season_points_paused", "boss share bug"],
      ["season_points_paused", "fixed in 0.3.1"],
      ["season_points_paused_release", "fixed in 0.3.1"],
    ], "pause, resume and the release are public changelog lines");
    assert.deepEqual(log.rows[2]!.old_value, { held: 2, points: 2 * per });
    const audit = await db.execute<{ action: string }>(sql`select action from admin_audit order by id`);
    assert.deepEqual(audit.rows.map((x) => x.action), ["season_pause", "season_hold", "season_pause", "season_release_paused", "season_release"]);
  });
});

// ---------------------------------------------------------------------------- seasons, views, migration

describe("seasons (GS §1) and the views", () => {
  test("a point belongs to the season holding its time; Season 1 starts a fresh board, s0 stays; the preseason pass is Season 1's", async () => {
    const s0 = await seasonRow("s0", S1_START - 4 * WEEK, null, "preseason");
    assert.deepEqual([s0.pointsId, s0.id, s0.preseason], ["s0", "tseason", true]);
    const a = await user();
    const g = await guild("SSN", [a], new Date(S1_START - 6 * WEEK));
    await pt(s0, a, g, "extract", 70, S1_START - DAY);
    const s1row = await seasonRow("ts1", S1_START, S1_START + SEASON_RULES.LENGTH_DAYS * DAY);
    const rows = [s0, s1row];
    assert.equal(pickSeason(rows, S1_START - DAY)!.pointsId, "s0");
    assert.equal(pickSeason(rows, S1_START + DAY)!.pointsId, "ts1");
    assert.equal((await seasonAt(db, NOW)).pointsId, "ts1");
    assert.equal(s1row.id, "ts1", "a live season's pass is its own");
    assert.deepEqual((await rankBoard(db, s1row, { at: NOW })).ranked, []);
    assert.equal((await rankBoard(db, s0, { at: S1_START - HOUR })).ranked[0]!.calc.score, 70);
  });

  test("starting Season 1: changelog lines first, the preseason gets its end, the row is written once", async () => {
    await seasonRow("s0", S1_START - 4 * WEEK, null, "preseason");
    const r1 = await startSeason(db, { id: "ts1", name: "Season 1 — Founders", startsAt: S1_START, freeze: true }, new Date(NOW));
    const r2 = await startSeason(db, { id: "ts1", name: "Season 1 — Founders", startsAt: S1_START }, new Date(NOW));
    assert.deepEqual([r1.status, r1.closed, r2.status], ["started", ["s0"], "exists"]);
    const rows = await listSeasons(db);
    const s1row = rows.find((x) => x.pointsId === "ts1")!;
    assert.equal(s1row.endsAt, S1_START + SEASON_RULES.LENGTH_DAYS * DAY);
    assert.equal(s1row.rosterLockAt, s1row.endsAt! - SEASON_RULES.ROSTER_LOCK_DAYS * DAY);
    assert.equal(s1row.rulesSha256, codeRulesSha256(), "frozen: the running code's rules hash");
    assert.equal(rows.find((x) => x.pointsId === "s0")!.endsAt, S1_START);
    const log = await db.execute<{ season_id: string; param: string }>(sql`select season_id, param from season_rules_changelog order by id`);
    assert.deepEqual(log.rows.map((x) => [x.season_id, x.param]), [["s0", "ends_at"], ["ts1", "season_start"]]);
    await assert.rejects(startSeason(db, { id: "ts2", name: "x", startsAt: S1_START + HOUR }), /00:00 UTC/);
  });

  test("GET /api/season/board and /rules: open maps, places, the rules hash of the running code", async () => {
    const season = await s1();
    const a = await user();
    const g = await guild("API", [a]);
    await pt(season, a, g, "extract", 30, inWeek(11, -2 * DAY));
    await pt(season, a, g, "extract", 30, NOW - HOUR, { raw: 60, reason: "low_stake" });
    const dto = await publicBoard(db, { scope: "week", week: "current", now: NOW, season });
    assert.equal(dto.rows[0]!.guildId, g);
    assert.equal(dto.rows[0]!.notCounted.low_stake, 30);
    assert.equal(dto.rows[0]!.bySource.extract, 60);
    assert.equal(dto.state, "live");
    assert.equal(dto.rows[0]!.prizeRank, 1);
    assert.equal(dto.rows[0]!.prizeStatus, "No prize recipients", "nobody holds the right (no pass, level 5)");
    const again = await publicBoard(db, { scope: "week", week: "current", now: NOW + 1_000, season });
    assert.equal(again, dto, "memoized");
    const rules = await rulesView(db, NOW, season);
    assert.equal(rules.code.sha256, createHash("sha256").update(rulesCanonicalJson("season")).digest("hex"));
    assert.equal(rules.code.sha256, codeRulesSha256());
    assert.equal(rules.frozenMatches, null, "not frozen yet");
  });

  test("migration 037 extends and is idempotent; the journal is append-only (a merge may only re-point user_id)", async () => {
    const season = await s1();
    const a = await user();
    const b2 = await user();
    const g = await guild("MIG", [a]);
    const id = await pt(season, a, g, "extract", 25, NOW - HOUR);
    const file = readFileSync(new URL("../../../migrations/037_season_v1.sql", import.meta.url), "utf8");
    const body = file.replace(/^begin;$/gm, "").replace(/^commit;$/gm, "");
    assert.doesNotMatch(body, /^\s*(begin|commit)\s*;/im);
    const c: PoolClient = await pool.connect();
    try {
      await c.query("begin");
      await c.query(body);
      await c.query(body); // a re-run changes nothing
      const s0 = await c.query("select id, status from seasons where id = 's0'");
      assert.deepEqual(s0.rows, [{ id: "s0", status: "preseason" }]);
      await c.query("savepoint x");
      await assert.rejects(c.query("delete from season_points where id = $1", [id]), /append-only/);
      await c.query("rollback to savepoint x");
      await assert.rejects(c.query("update season_points set points = 0 where id = $1", [id]), /append-only/);
      await c.query("rollback to savepoint x");
      await c.query("update season_points set user_id = $1 where id = $2", [b2, id]);
      const r = await c.query("select user_id::text, orig_user_id::text from season_points where id = $1", [id]);
      assert.deepEqual(r.rows[0], { user_id: b2, orig_user_id: a }, "the merge keeps the earning account");
      await assert.rejects(
        c.query("insert into season_points (season_id, user_id, source, ref_id, raw_points, points, week, voids_id) values ('ts1', $1, 'extract', 'x', 10, 5, now(), $2)", [a, id]),
        /season_points_sign/,
      );
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
    const still = await db.execute<{ n: number }>(sql`select count(*)::int as n from seasons where id = 's0'`);
    assert.equal(still.rows[0]!.n, 0, "the rolled-back copy left nothing");
    void g;
  });
});
