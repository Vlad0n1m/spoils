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
 *   - GS §9.2–§9.3 (A, B, D from rows; F, K, L named) and the journal of §9.5 reproduced from rows.
 * Plus: an account merge never moves a frozen score (GS §5.7, M-8); the `season_top3` feed line (HW §11.1); a
 * week before the season's v1 engine closes without cuts (GS §0.3); no source reads the env fallback season.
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
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  STEPPE_BUDGET,
  XP,
  guildWeek,
  prizePoolLabel,
  rowCap,
  rulesCanonicalJson,
  seasonPhaseAt,
  seasonScore,
  seasonWeekBounds,
  seasonWeekNo,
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
import { seasonKey } from "../integrity/flags";
import { executeMerge } from "../account/merge";
import { awardSessionPoints, awardSummary } from "./award";
import { boardDto, guildCalcs, guildSeasonStanding, rankBoard, reviewWeekTop, seasonState } from "./board";
import { guildPrizeShares, prizeRights } from "./claims";
import { listSeasons, pickSeason, resetSeasonCache, seasonAt, weekBounds, weekDateOf, weekNoOf, type SeasonInfo } from "./config";
import { digestLine, digestOf, weekRows } from "./digest";
import { holdersAt } from "./holders";
import { holdPoints, lockSeasonWeeks, pointsPaused, releasePaused, releasePoints, setPointsPaused, voidPoints, voidTargets, writeCompensation } from "./marks";
import { lockRosterIfDue } from "./roster-lock";
import { seasonPublic } from "./season";
import { ensureUserWeek } from "./user-weeks";
import { startSeason } from "./start";
import { STEPPE_BOSS_HITS_MAX, steppeSummary, type SessionSummary } from "./session-summary";
import { feedSeasonName, postSeasonTop3, top3Moves, top3Text, type FeedPoster, type SeasonTop3Post } from "./top3-feed";
import { boardMe, codeRulesSha256, dailyStandings, digestsView, publicBoard, resetBoardMemo, rulesView } from "./views";
import { closeDueWeeks, closeWeek, engineFromWeek, snapshotBoardDaily } from "./week-close";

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

/** Many journal rows in one insert (scenario tests; season_user_weeks is not kept — the board does not read it). */
async function bulk(season: SeasonInfo, rows: ReadonlyArray<{ u: string; g: string; source: string; points: number; at: number }>): Promise<void> {
  if (rows.length === 0) return;
  await db.execute(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at) values ${sql.join(
      rows.map((r) => sql`(${season.pointsId}, ${r.g}::uuid, ${r.u}::uuid, ${r.source}, ${randomUUID()}, ${r.points}, ${r.points}, ${weekDateOf(season, r.at)}::date, ${new Date(r.at)})`),
      sql`, `,
    )}`);
}

/** A member who passes Z-1…Z-6 in `season`: pass before the start, level 10, the sessions and extracts, a wallet before T−14. */
async function eligibleIn(season: SeasonInfo, sessionsAt: number): Promise<string> {
  const u = await user(10);
  await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values (${season.id}, ${u}::uuid, ${new Date(season.startsAt! - DAY)})`);
  await db.execute(sql`update users set payout_dest = ${`sol:${u.replace(/-/g, "").slice(0, 32)}`}, payout_dest_at = ${new Date(season.endsAt! - 30 * DAY)} where id = ${u}::uuid`);
  for (let k = 0; k < SEASON_RULES.Z.MIN_SESSIONS; k++) {
    await db.execute(sql`insert into raid_exits (entry_id, match_id, user_id, exit, report, at, on_map_ms)
      values (${randomUUID()}::uuid, ${randomUUID()}::uuid, ${u}::uuid, ${k < SEASON_RULES.Z.MIN_EXTRACTS ? "extract" : "dead"}, '{}'::jsonb, ${new Date(sessionsAt + k * HOUR)}, ${XP.MIN_ONMAP_MS})`);
  }
  return u;
}

const MIGRATION_037 = readFileSync(new URL("../../../migrations/037_season_v1.sql", import.meta.url), "utf8");

/** Migration 037's journal trigger for one test (db:push creates no triggers): the merge's re-point goes through it. */
async function withJournalTrigger<T>(fn: () => Promise<T>): Promise<T> {
  const fnSql = MIGRATION_037.match(/create or replace function season_points_append_only\(\)[\s\S]*?\$f\$;/)![0];
  const trigger = MIGRATION_037.match(/create trigger season_points_append_only[\s\S]*?;/)![0];
  await db.execute(sql.raw(fnSql));
  await db.execute(sql.raw("drop trigger if exists season_points_append_only on season_points"));
  await db.execute(sql.raw(trigger));
  try {
    return await fn();
  } finally {
    await db.execute(sql.raw("drop trigger if exists season_points_append_only on season_points"));
    await db.execute(sql.raw("drop function if exists season_points_append_only()"));
  }
}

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

  test("a member who left before 038 (no span at all) keeps the points in the score, sits in the T−21 roster without a claim, no prize right (WP-12 decision 134)", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 90 * DAY; // ends in 10 days: T−21 was 11 days ago
    const season = await seasonRow("tgh", start, start + SEASON_RULES.LENGTH_DAYS * DAY);
    const [a, ghost, gone] = [await user(), await user(), await user()];
    const g = await guild("GHO", [a]);
    const pre = season.rosterLockAt! - 5 * DAY;
    await pt(season, a, g, "extract", 100, pre);
    // `ghost` scored for g and left before 038: no guild_members row, no history row.
    await pt(season, ghost, g, "extract", 40, pre);
    // `gone` left on the record (a span closed `left` before the lock): the points leave the score (M-4).
    await pt(season, gone, g, "extract", 25, pre);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${gone}::uuid, ${g}::uuid, ${new Date(NOW - 60 * DAY)}, ${new Date(pre + HOUR)}, 'left')`);
    const scoreAt = async (at: number) => (await rankBoard(db, season, { at })).ranked.find((r) => r.calc.guildId === g)?.calc.score ?? 0;
    assert.equal(await scoreAt(pre + 2 * HOUR), 140, "a ghost's rows stay, a recorded leave's go");
    let h = await holdersAt(db, season, pre + 2 * HOUR);
    assert.ok(h.ghosts.has(`${ghost}|${g}`) && !h.ghosts.has(`${gone}|${g}`));
    assert.ok(h.score.get(g)!.has(ghost) && !h.prize.get(g)!.has(ghost), "score holder, no prize right");
    // The roster at T−21 keeps the ghost as a score holder; the claims are the prize holders only.
    assert.equal((await lockRosterIfDue(db, new Date(NOW), season)).status, "done");
    const roster = await db.execute<{ user_id: string }>(sql`select user_id::text as user_id from season_rosters where guild_id = ${g}::uuid`);
    assert.deepEqual(roster.rows.map((x) => x.user_id).sort(), [a, ghost].sort());
    const claims = await db.execute<{ user_id: string }>(sql`select user_id::text as user_id from season_claims where season_id = 'tgh'`);
    assert.deepEqual(claims.rows.map((x) => x.user_id), [a]);
    assert.equal((await check(seasonClaimsCheck)).count, 0);
    h = await holdersAt(db, season, NOW);
    assert.equal(h.source, "roster");
    assert.ok(h.score.get(g)!.has(ghost) && !h.prize.get(g)!.has(ghost), "after the lock: in the score, still no right");
    assert.equal(await scoreAt(NOW), 140);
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
    assert.deepEqual(
      await voidPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: a, source: "pvp" }, flagId: fu, rule: "A-2" }),
      { ok: false, error: "flag_not_confirmed" },
      "a void needs a confirmed flag",
    );
    await db.execute(sql`update integrity_flags set status = 'confirmed' where id = ${fu}`);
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

  test("nobody can frame a rival: a victim-side flag takes only the killers' PvP rows from its victims (A-2); a whole guild's void needs A-14; a dismissed flag only releases", async () => {
    const season = await s1();
    const [k1, k2, lead, alt1, alt2, other] = [await user(), await user(), await user(), await user(), await user(), await user()];
    const K = await guild("KIL", [lead, k1, k2]);
    const V = await guild("VIC", [alt1, alt2]);
    const W = await guild("WWW", [other]);
    const m = randomUUID();
    const e1 = await entry(k1, m, { guild: K });
    const kills = [await kill(k1, alt1, m, e1, inWeek(3)), await kill(k1, alt2, m, e1, inWeek(3, MIN)), await kill(k2, other, m, e1, inWeek(3, 2 * MIN))];
    for (const [i, id] of kills.entries()) await pt(season, i < 2 ? k1 : k2, K, "pvp", 10, inWeek(3, i * MIN), { ref: `kill:${id}`, victimGuild: i < 2 ? V : W });
    await pt(season, k1, K, "extract", 500, inWeek(3));
    await pt(season, lead, K, "extract", 400, inWeek(3));
    const score = async () => (await rankBoard(db, season, { at: NOW })).ranked.find((r) => r.calc.guildId === K)?.calc.score ?? 0;
    assert.equal(await score(), 930);
    const flag = async (side: string, users: string[], status = "open", rule = "A-5", detector = "passive_victim") =>
      Number((await db.execute<{ id: number }>(sql`
        insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, user_ids, guild_id, status, evidence)
        values (${rule}, ${detector}, 'user', ${randomUUID()}, ${side}, 's:ts1', ${`{${users.join(",")}}`}::uuid[], ${K}::uuid, ${status}, '{}'::jsonb)
        returning id`)).rows[0]!.id);
    // The rival's alts died on purpose: a victim-side flag about them, with the killer guild K.
    const fv = await flag("victim", [alt1, alt2], "confirmed");
    const whole = { seasonId: season.pointsId, guildId: K };
    assert.deepEqual(await holdPoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fv, rule: "A-2" }), { ok: true, rows: 2, points: 20 }, "a hold of the guild narrows to the 2 PvP rows from the flagged victims");
    assert.equal(await score(), 910);
    assert.deepEqual(await releasePoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fv, rule: "A-2" }), { ok: true, rows: 2, points: 20 });
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: lead }, flagId: fv, rule: "A-2" }), { ok: false, error: "nothing_selected" }, "the leader's extract is out of reach");
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fv, rule: "A-2" }), { ok: true, rows: 2, points: 20 });
    assert.equal(await score(), 910, "only the killer rows from those victims are voided; K keeps its place");
    // Killer side, open: a hold of the whole guild is allowed (pending review), a void is not.
    const fk = await flag("killer", [k1], "open", "A-2", "pvp_matrix");
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fk, rule: "A-2" }), { ok: false, error: "flag_not_confirmed" });
    await db.execute(sql`update integrity_flags set status = 'confirmed' where id = ${fk}`);
    // Confirmed, but one member (not the leader or an officer) and no evidence from K's side: A-14 refuses the guild's void.
    const refused = await voidPoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fk, rule: "A-2" });
    assert.deepEqual(refused, { ok: false, error: "guild_sanction", missing: ["involvement", "evidence"] });
    // Its PvP from one victim guild is «only some of its PvP rows» (A-14), not a sanction against K: no A-14 needed.
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: { ...whole, victimGuildId: W }, flagId: fk, rule: "A-2" }), { ok: true, rows: 1, points: 10 });
    assert.equal(await score(), 900);
    // The killer's own rows (an account selection) are fine with the flag about him.
    assert.equal((await voidPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: k1, source: "pvp" }, flagId: fk, rule: "A-2" })).ok, true);
    // The leader confirmed too, and the reviewer saw agreed routes in a replay: A-14 holds, the guild's void goes through.
    await flag("killer", [lead], "confirmed", "A-2", "pvp_matrix");
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fk, rule: "A-2" }), { ok: false, error: "guild_sanction", missing: ["evidence"] });
    const ok = await voidPoints(db, SYSTEM_ACTOR, { selection: whole, flagId: fk, rule: "A-2", attested: ["replay_routes"] });
    assert.equal(ok.ok, true);
    assert.equal(await score(), 0);
    const a14 = await db.execute<{ v: { scope: string; a14: { evidence: string[] } | null } }>(sql`
      select new_value as v from admin_audit where action = 'season_void' order by id desc limit 1`);
    assert.deepEqual([a14.rows[0]!.v.scope, a14.rows[0]!.v.a14?.evidence], ["guild", ["replay_routes"]]);
    // A dismissed flag allows nothing but a release.
    const fd = await flag("killer", [k2], "dismissed", "A-2", "pvp_matrix");
    assert.deepEqual(await holdPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: k2 }, flagId: fd, rule: "A-2" }), { ok: false, error: "flag_dismissed" });
    assert.equal((await releasePoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: k2 }, flagId: fd, rule: "A-2" })).ok, true);
    assert.equal((await check(seasonCompensationsCheck)).count, 0);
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
      const r = await c.query("select user_id::text, orig_user_id::text, lock_user_id::text from season_points where id = $1", [id]);
      assert.deepEqual(r.rows[0], { user_id: b2, orig_user_id: a, lock_user_id: null }, "the merge keeps the earning account; before T−21 no lock key");
      await assert.rejects(c.query("update season_points set lock_user_id = $1 where id = $2", [a, id]), /append-only/, "only a re-point sets the lock key");
      await c.query("rollback to savepoint x"); // the row is a's again, never re-pointed
      // A season past its roster lock: the re-point keeps the account the T−21 roster names (GS §5.7, M-8).
      await c.query("update seasons set roster_lock_at = now() - interval '1 day' where id = 'ts1'");
      await c.query("update season_points set user_id = $1 where id = $2", [b2, id]);
      const locked = await c.query("select user_id::text, orig_user_id::text, lock_user_id::text from season_points where id = $1", [id]);
      assert.deepEqual(locked.rows[0], { user_id: b2, orig_user_id: a, lock_user_id: a });
      assert.match(file, new RegExp(`ends_at - interval '${SEASON_RULES.ROSTER_LOCK_DAYS} days'`), "the trigger's lock fallback is the book's ROSTER_LOCK_DAYS");
      // GS §0.3: one public line — the v1 week close cuts from the s0 week after the migration's.
      const eng = await c.query("select effective_week, new_value from season_rules_changelog where season_id = 's0' and param = 'engine'");
      assert.equal(eng.rows.length, 1, "written once over two runs");
      assert.equal(eng.rows[0].effective_week, Math.floor((Date.now() - Date.parse("2026-10-12T00:00:00Z")) / WEEK) + 2);
      assert.equal(eng.rows[0].new_value, "v1");
      await assert.rejects(
        c.query("insert into season_points (season_id, user_id, source, ref_id, raw_points, points, week, voids_id) values ('ts1', $1, 'extract', 'x', 10, 5, now(), $2)", [a, id]),
        /season_points_sign/,
      );
      await c.query("rollback to savepoint x");
      // Plan WP-11: the app role — the table's owner, as the web connects — has no UPDATE / DELETE on the journal, only
      // UPDATE of user_id (a merge). The test database runs as a superuser (privileges do not apply to it), so a
      // plain owner role gets the table and the migration is run again for it.
      await c.query("create role wp11_journal_owner nologin");
      await c.query("alter table season_points owner to wp11_journal_owner");
      await c.query(body);
      await c.query("grant select on seasons to wp11_journal_owner");
      await c.query("grant usage on schema public to wp11_journal_owner");
      const priv = await c.query(`select has_table_privilege('wp11_journal_owner', 'season_points', 'UPDATE') as upd,
        has_table_privilege('wp11_journal_owner', 'season_points', 'DELETE') as del,
        has_table_privilege('wp11_journal_owner', 'season_points', 'INSERT') as ins,
        has_column_privilege('wp11_journal_owner', 'season_points', 'user_id', 'UPDATE') as repoint,
        has_column_privilege('wp11_journal_owner', 'season_points', 'points', 'UPDATE') as points`);
      assert.deepEqual(priv.rows[0], { upd: false, del: false, ins: true, repoint: true, points: false });
      await c.query("set local role wp11_journal_owner");
      await c.query("savepoint y");
      await assert.rejects(c.query("update season_points set points = 0 where id = $1", [id]), /permission denied/);
      await c.query("rollback to savepoint y");
      await assert.rejects(c.query("delete from season_points where id = $1", [id]), /permission denied/);
      await c.query("rollback to savepoint y");
      await c.query("update season_points set user_id = $1 where id = $2", [b2, id]);
      const moved = await c.query("select user_id::text, orig_user_id::text from season_points where id = $1", [id]);
      assert.deepEqual(moved.rows[0], { user_id: b2, orig_user_id: a }, "the merge's re-point still works for the owner");
      await c.query("reset role");
    } finally {
      await c.query("rollback").catch(() => undefined);
      c.release();
    }
    const still = await db.execute<{ n: number }>(sql`select count(*)::int as n from seasons where id = 's0'`);
    assert.equal(still.rows[0]!.n, 0, "the rolled-back copy left nothing");
    void g;
  });
});

// ---------------------------------------------------------------------------- GS §9.3 control scenarios

describe("GS §9.3 control scenarios, reproduced from journal rows", () => {
  /** 20 accounts of one guild; `raws` — each account's extract points of the week, `verified` — accounts with a bonus every day. */
  async function crew(season: SeasonInfo, tag: string, week: number, raws: readonly number[], verified: number): Promise<{ g: string; users: string[] }> {
    const users: string[] = [];
    for (let k = 0; k < raws.length; k++) users.push(await user());
    const g = await guild(tag, users);
    const rows = raws.map((points, k) => ({ u: users[k]!, g, source: "extract", points, at: inWeek(week, k * MIN) }));
    const start = weekBounds(season, week).start;
    for (let k = 0; k < verified; k++) {
      for (let d = 0; d < SEASON_RULES.WEEK_DAYS; d++) rows.push({ u: users[k]!, g, source: "verified_daily", points: SEASON_RULES.VERIFIED_DAILY, at: start + d * DAY + HOUR });
    }
    await bulk(season, rows);
    return { g, users };
  }
  /** GS §9.1 profiles of [IW]: 8 core × 920, 10 active × 215, 2 casual × 50 = 9 610. */
  const IW_RAWS = [...Array<number>(8).fill(920), ...Array<number>(10).fill(215), ...Array<number>(2).fill(50)];

  test("A: [IW] without a single verified 9 610 → 8 483; B: 20 passive verified 1 900; D: two guilds 9 900 → 8 570 each behind [IW], one guild 19 100 → 11 330 and #1", async () => {
    const season = await s1();
    const week = async (no: number) => {
      const b = await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, inWeek(no)) });
      return b.ranked.map((r) => ({ tag: r.meta.tag, raw: r.week!.s, w: r.week!.w }));
    };
    // Week 3: [IW] with its verified (14 a day × 7 × 5 = 490) and the 20 core split over two guilds of 20 accounts
    // (460 each = 9 200, + 700 verified: 20 accounts × 7 × 5).
    const iw = await crew(season, "IW", 3, IW_RAWS, 14);
    await crew(season, "SPA", 3, Array<number>(20).fill(460), 20);
    await crew(season, "SPB", 3, Array<number>(20).fill(460), 20);
    const w3 = await week(3);
    assert.deepEqual(w3.map((x) => [x.raw, x.w]), [[10_100, 8_630], [9_900, 8_570], [9_900, 8_570]]);
    assert.equal(w3[0]!.tag, "IW", "D: the split gives #2 and #3, behind a stronger guild");
    // Week 4: the same 20 core in one guild of 40 accounts: 18 400 + 700 = 19 100 → 11 330, ahead of [IW].
    const iwRows = IW_RAWS.map((points, k) => ({ u: iw.users[k]!, g: iw.g, source: "extract", points, at: inWeek(4, k * MIN) }));
    for (let k = 0; k < 14; k++) for (let d = 0; d < SEASON_RULES.WEEK_DAYS; d++) iwRows.push({ u: iw.users[k]!, g: iw.g, source: "verified_daily", points: SEASON_RULES.VERIFIED_DAILY, at: weekBounds(season, 4).start + d * DAY + HOUR });
    await bulk(season, iwRows);
    await crew(season, "ONE", 4, Array<number>(40).fill(460), 20);
    assert.deepEqual((await week(4)).map((x) => [x.tag, x.raw, x.w]), [["ONE", 19_100, 11_330], ["IW", 10_100, 8_630]]);
    // Week 5: [IW] without a single verified — the pass does not decide the place (−1.7 %).
    await bulk(season, IW_RAWS.map((points, k) => ({ u: iw.users[k]!, g: iw.g, source: "extract", points, at: inWeek(5, k * MIN) })));
    assert.deepEqual((await week(5)).map((x) => [x.tag, x.raw, x.w]), [["IW", 9_610, 8_483]]);
    // Week 6: 20 passive verified (one 8-minute session a day, 60 raw a week) — 20 × 60 + 20 × 5 × 7 = 1 900.
    await crew(season, "PAS", 6, Array<number>(20).fill(60), 20);
    const w6 = await week(6);
    assert.deepEqual(w6.map((x) => [x.tag, x.raw, x.w]), [["PAS", 1_900, 1_900]]);
    assert.equal(Math.round((8_630 / w6[0]!.w) * 10) / 10, 4.5, "4.5 times less than [IW]");
  });

  test("F (parking): before T−21 the movers' points leave B and A counts only their new sessions; after T−21 the move gives A nothing and B loses nothing", async () => {
    const hist = (u: string, g: string, joined: number, ended: number, end: string) =>
      db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${u}::uuid, ${g}::uuid, ${new Date(joined)}, ${new Date(ended)}, ${end})`);
    const move = async (u: string, from: string, to: string, at: number) => {
      await db.execute(sql`delete from guild_members where user_id = ${u}::uuid`);
      await hist(u, from, NOW - 120 * DAY, at, "left");
      await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${u}::uuid, ${to}::uuid, 'member', ${new Date(at)})`);
    };
    const score = async (s: SeasonInfo, g: string) => (await rankBoard(db, s, { at: NOW })).ranked.find((r) => r.calc.guildId === g)?.calc.score ?? 0;
    // Before the lock (Season 1, T−21 in 9 days): two of B's core move to A in week 8.
    const season = await s1();
    const [b0, m1, m2, a0] = [await user(), await user(), await user(), await user()];
    const B = await guild("PKB", [b0, m1, m2]);
    const A = await guild("PKA", [a0]);
    for (const u of [b0, m1, m2]) await pt(season, u, B, "extract", 1_000, inWeek(7));
    await pt(season, a0, A, "extract", 500, inWeek(7));
    for (const m of [m1, m2]) {
      await move(m, B, A, weekBounds(season, 8).start + HOUR);
      await pt(season, m, A, "extract", 300, inWeek(8));
    }
    assert.equal(await score(season, B), 1_000, "their points leave B's score");
    assert.equal(await score(season, A), 500 + 2 * 300, "A counts only their new sessions");
    // After the lock (a season ending in 10 days): the move changes neither score.
    const start = Math.floor(NOW / DAY) * DAY - 90 * DAY;
    const late = await seasonRow("tsf", start, start + SEASON_RULES.LENGTH_DAYS * DAY);
    const [c0, n1, d0] = [await user(), await user(), await user()];
    const C = await guild("PKC", [c0, n1]);
    const D = await guild("PKD", [d0]);
    const pre = late.rosterLockAt! - 5 * DAY;
    await pt(late, c0, C, "extract", 1_000, pre);
    await pt(late, n1, C, "extract", 800, pre);
    await pt(late, d0, D, "extract", 400, pre);
    assert.equal((await lockRosterIfDue(db, new Date(NOW - 2 * HOUR), late)).status, "done");
    await move(n1, C, D, NOW - HOUR);
    await pt(late, n1, D, "extract", 300, NOW - 30 * MIN);
    assert.deepEqual([await score(late, C), await score(late, D)], [1_800, 400]);
    const wk = (await rankBoard(db, late, { at: NOW })).ranked.find((r) => r.calc.guildId === D)!.calc.weeks.get(weekDateOf(late, NOW - 30 * MIN))!;
    assert.equal(wk.notCounted.joined_after_lock, 300);
  });

  test("K: a top contributor paid to leave at T−5 changes nothing in [IW]'s score; the leaver's share is nobody's (it goes to the next pool)", async () => {
    const end = Math.floor(NOW / DAY) * DAY + 5 * DAY; // T−5
    const season = await seasonRow("tsk", end - SEASON_RULES.LENGTH_DAYS * DAY, end);
    const pre = season.rosterLockAt! - 5 * DAY;
    const [lead, top, m2, m3] = [await eligibleIn(season, pre), await eligibleIn(season, pre), await eligibleIn(season, pre), await eligibleIn(season, pre)];
    const IW = await guild("IWK", [lead, top, m2, m3]);
    for (const [u, n] of [[lead, 450], [top, 500], [m2, 450], [m3, 400]] as const) await pt(season, u, IW, "extract", n, pre);
    assert.equal((await lockRosterIfDue(db, new Date(NOW - 2 * HOUR), season)).status, "done");
    const scoreNow = async () => (await rankBoard(db, season, { at: NOW })).ranked.find((r) => r.calc.guildId === IW)!.calc.score;
    const before = await guildPrizeShares(db, season, IW, NOW - HOUR);
    assert.equal(await scoreNow(), 1_800);
    await db.execute(sql`delete from guild_members where user_id = ${top}::uuid`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${top}::uuid, ${IW}::uuid, ${new Date(NOW - 120 * DAY)}, ${new Date(NOW - 30 * MIN)}, 'left')`);
    assert.equal(await scoreNow(), 1_800, "M-4 after the lock: the score does not move");
    const after = await guildPrizeShares(db, season, IW, NOW);
    assert.equal(after.rights.get(top)?.ok ?? false, false, "the leaver lost the right");
    assert.equal(after.share.get(top) ?? 0, 0);
    for (const [u, n] of [[lead, 450], [m2, 450], [m3, 400]] as const) {
      assert.ok(Math.abs(after.share.get(u)! - n / 1_800) < 1e-6, `${n} of 1 800 (the leaver stays in the denominator)`);
      assert.ok(Math.abs(after.share.get(u)! - before.share.get(u)!) < 1e-6, "nobody gains the leaver's share");
    }
    const paid = [...after.share.values()].reduce((a, x) => a + x, 0);
    assert.ok(Math.abs(paid - (1 - 500 / 1_800)) < 1e-6, "the leaver's 500 of 1 800 is not paid out");
  });

  test("L: one person on two linked accounts past ACCOUNT_WEEK_MAX — the week close keeps one limit for the two (P-11)", async () => {
    const season = await s1();
    const [x1, x2, o] = [await user(), await user(), await user()];
    const G = await guild("LNK", [x1, x2, o]);
    const [lo, hi] = x1 < x2 ? [x1, x2] : [x2, x1];
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"handoff"}]'::jsonb)`);
    const max = SEASON_RULES.ACCOUNT_WEEK_MAX;
    const each = Math.floor((max * 5) / 6);
    await pt(season, x1, G, "extract", each, inWeek(4));
    await pt(season, x2, G, "extract", each, inWeek(4, HOUR));
    await pt(season, o, G, "extract", 1_000, inWeek(4));
    const r = await closeWeek(db, season, 4, new Date(NOW));
    assert.deepEqual([r.cuts, r.p11], [true, 2 * each - max]);
    const wk = (await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, inWeek(4)) })).ranked[0]!.week!;
    assert.equal(wk.s, max + 1_000);
    assert.equal(wk.notCounted["rule:P-11"], 2 * each - max);
    assert.equal((await check(seasonUserWeeksCheck)).count, 0);
  });
});

// ---------------------------------------------------------------------------- merges, the feed, the engine switch, env

describe("account merges never move a frozen score (GS §5.7, M-8)", () => {
  test("after T−21 (guilds outside the top 10) the re-pointed rows stay with the roster's account; before T−21 the moved membership keeps the guild's total", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 90 * DAY; // ends in 10 days: T−21 was 11 days ago
    const season = await seasonRow("tsm", start, start + SEASON_RULES.LENGTH_DAYS * DAY);
    const pre = season.rosterLockAt! - 5 * DAY;
    // Ten bigger guilds hold the top 10: the merge lock covers only their members (GS §5.7).
    for (let i = 0; i < SEASON_RULES.TOP_PLACES; i++) {
      const u = await user();
      await pt(season, u, await guild(`T${String(i).padStart(2, "0")}M`, [u]), "extract", 2_000, pre);
    }
    const [a1, s, b1, p] = [await user(), await user(), await user(), await user(10)]; // p: more XP — the primary
    const A = await guild("AAM", [a1, s]);
    const B = await guild("BBM", [b1, p]);
    await pt(season, a1, A, "extract", 200, pre);
    await pt(season, s, A, "extract", 300, pre);
    await pt(season, s, A, "verified_daily", 5, pre + HOUR);
    await pt(season, b1, B, "extract", 100, pre);
    await pt(season, p, B, "extract", 400, pre);
    assert.equal((await lockRosterIfDue(db, new Date(NOW - 2 * HOUR), season)).status, "done");
    const nick = (await db.execute<{ nickname: string }>(sql`select nickname from users where id = ${s}::uuid`)).rows[0]!.nickname;
    const state = async () => {
      const b = await rankBoard(db, season, { at: NOW });
      const st = await guildSeasonStanding(db, season, A, a1, NOW);
      return { scores: [A, B].map((g) => b.ranked.find((r) => r.calc.guildId === g)!.calc.score), s: st.members.find((m) => m.nickname === nick)?.points ?? 0 };
    };
    const before = await state();
    assert.deepEqual(before, { scores: [505, 500], s: 305 });
    const r = await withJournalTrigger(() => executeMerge(db, p, s, new Date(NOW), season));
    assert.deepEqual([r.primaryId, r.secondaryId], [p, s]);
    const rows = await db.execute<{ user_id: string; orig_user_id: string; lock_user_id: string }>(sql`
      select user_id::text, orig_user_id::text, lock_user_id::text from season_points where orig_user_id = ${s}::uuid`);
    assert.deepEqual(rows.rows.map((x) => [x.user_id, x.lock_user_id]), [[p, s], [p, s]], "shown under the primary, held by the roster's account");
    assert.deepEqual(await state(), before, "A keeps S's 305, B gains nothing, S's contribution stays");
    const wkA = (await rankBoard(db, season, { at: NOW })).ranked.find((x) => x.calc.guildId === A)!.calc.weeks.get(weekDateOf(season, pre))!;
    assert.deepEqual([wkA.notCounted.left, wkA.notCounted.joined_after_lock], [undefined, undefined]);
    assert.equal((await closeWeek(db, season, weekNoOf(season, pre), new Date(NOW))).status, "closed");
    assert.equal((await check(seasonRosterScoreCheck)).count, 0);

    // Before T−21 (Season 1): the secondary's membership moves to the primary, its rows count on as the primary's.
    const live = await s1();
    const [g1, s2, p2] = [await user(), await user(), await user(10)];
    const G = await guild("GMV", [g1, s2]);
    await pt(live, g1, G, "extract", 200, inWeek(3));
    await pt(live, s2, G, "extract", 300, inWeek(3));
    await withJournalTrigger(() => executeMerge(db, p2, s2, new Date(NOW), live));
    const moved = await db.execute<{ user_id: string; lock_user_id: string | null }>(sql`
      select user_id::text, lock_user_id::text from season_points where orig_user_id = ${s2}::uuid`);
    assert.deepEqual(moved.rows.map((x) => [x.user_id, x.lock_user_id]), [[p2, null]]);
    assert.equal((await rankBoard(db, live, { at: NOW })).ranked.find((x) => x.calc.guildId === G)!.calc.score, 500, "the guild's total does not change");
  });
});

describe("the world feed's season_top3 line (HW §11.1)", () => {
  test("once a day from the board snapshot: a guild that moved up into a prize place; not in the preseason", async () => {
    const season = await s1();
    const mk = async (tag: string, points: number) => {
      const u = await user();
      const g = await guild(tag, [u]);
      await pt(season, u, g, "extract", points, inWeek(9));
      return { u, g };
    };
    await mk("AAA", 900);
    await mk("BBB", 800);
    await mk("CCC", 700);
    const d = await mk("DDD", 600);
    const posted: SeasonTop3Post[] = [];
    const post: FeedPoster = async (_db, x) => {
      posted.push(x);
    };
    assert.ok((await snapshotBoardDaily(db, season, new Date(NOW - DAY))) > 0);
    const first = await postSeasonTop3(db, season, new Date(NOW - DAY), { post, world: "eu1" });
    assert.deepEqual(first.map((m) => [m.tag, m.place, m.from]), [["AAA", 1, null], ["BBB", 2, null], ["CCC", 3, null]], "the season's first snapshot");
    await pt(season, d.u, d.g, "extract", 250, NOW - 2 * HOUR);
    assert.ok((await snapshotBoardDaily(db, season, new Date(NOW))) > 0);
    assert.equal(await snapshotBoardDaily(db, season, new Date(NOW + HOUR)), 0, "a re-run of the day writes nothing (the cron posts only then)");
    posted.length = 0;
    const moves = await postSeasonTop3(db, season, new Date(NOW), { post, world: "eu1" });
    assert.deepEqual(moves.map((m) => [m.tag, m.place, m.from]), [["DDD", 2, 4]], "BBB and CCC moved down: no line");
    assert.deepEqual(posted, [{ kind: "season_top3", world: "eu1", fields: { place: 2, season: season.name }, guildId: d.g, tag: "DDD" }]);
    assert.equal(top3Text(moves[0]!, feedSeasonName("Season 1 — Founders")), "[DDD] moved to #2 in Season 1");
    assert.deepEqual(top3Moves(new Map([["x", 1]]), [{ guildId: "x", tag: "X", pos: 1 }]), [], "the same place: no line");
    assert.deepEqual(await postSeasonTop3(db, { ...season, preseason: true }, new Date(NOW), { post }), []);
  });
});

describe("GS §0.3: the v1 week close cuts from the season's engine week on", () => {
  test("a week before the `engine` changelog line closes as journaled (cache and digest, no P-11 / P-12 rows); from it on the cuts apply", async () => {
    const s0 = await seasonRow("s0", S1_START, null, "preseason");
    await db.execute(sql`
      insert into season_rules_changelog (season_id, version, effective_week, param, old_value, new_value, reason)
      values ('s0', '1.0-draft', 3, 'engine', '"v0"'::jsonb, '"v1"'::jsonb, 'v1')`);
    assert.deepEqual([await engineFromWeek(db, "s0"), await engineFromWeek(db, "ts1")], [3, 1]);
    const [x1, x2] = [await user(), await user()];
    const X = await guild("ENG", [x1, x2]);
    const [lo, hi] = x1 < x2 ? [x1, x2] : [x2, x1];
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"handoff"}]'::jsonb)`);
    for (const no of [2, 3]) {
      await pt(s0, x1, X, "verified_daily", 5, inWeek(no));
      await pt(s0, x2, X, "verified_daily", 5, inWeek(no, MIN));
    }
    const w2 = await closeWeek(db, s0, 2, new Date(NOW));
    const w3 = await closeWeek(db, s0, 3, new Date(NOW));
    assert.deepEqual([w2.status, w2.cuts, w2.p11, w2.guilds], ["closed", false, 0, 1], "WP-1's week: cache and digest only");
    assert.deepEqual([w3.status, w3.cuts, w3.p11], ["closed", true, 5]);
    const comp = await db.execute<{ week: string }>(sql`select to_char(week, 'YYYY-MM-DD') as week from season_points where voids_id is not null`);
    assert.deepEqual(comp.rows.map((x) => x.week), [weekDateOf(s0, inWeek(3))]);
  });
});

describe("the seasons table, never the env fallback", () => {
  test("no source outside a failed database read calls currentSeason() (cold process: env has no S1 dates)", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          if (name !== "node_modules") walk(path);
          continue;
        }
        if (!/\.tsx?$/.test(name) || /\.test\.tsx?$/.test(name) || path.endsWith(join("lib", "season", "config.ts"))) continue;
        for (const [k, line] of readFileSync(path, "utf8").split("\n").entries()) {
          if (/\bcurrentSeason\(/.test(line) && !/\.catch\(\(\) => currentSeason\(\)\)/.test(line)) bad.push(`${path.slice(root.length)}:${k + 1}`);
        }
      }
    };
    walk(root);
    assert.deepEqual(bad, [], "use `await seasonNow(db)`");
  });

  test("the pass sale reads the table: refused after the season's end even on a cold process", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 120 * DAY;
    await seasonRow("tso", start, start + SEASON_RULES.LENGTH_DAYS * DAY); // ended 20 days ago, no next row
    const { startPassPurchase } = await import("./pass");
    assert.deepEqual(await startPassPurchase(db, await user(), { now: () => new Date(NOW) }), { ok: false, code: "season_over" });
  });
});

// ---------------------------------------------------------------------------- third review: §9.3 C, E, I; the property through the engine

describe("GS §9.3 control scenarios C, E, I (journal rows and the engine)", () => {
  /** Two accounts of one person, linked as the review links them (account_links: a pair, never a component). */
  const link = (x: string, y: string) => {
    const [lo, hi] = x < y ? [x, y] : [y, x];
    return db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"dev_h"}]'::jsonb)`);
  };

  test("C: 10 core players on 20 accounts — the raid points stay 9 200 (an account is linear), the extra verified is +35 a week per account; linked at the review: one P-8 bonus a day and one prize per person (P-11, Z-7)", async () => {
    const season = await s1();
    const no = 4;
    const start = weekBounds(season, no).start;
    const V = SEASON_RULES.VERIFIED_DAILY;
    const days = SEASON_RULES.WEEK_DAYS;
    const one: string[] = [];
    for (let k = 0; k < 10; k++) one.push(await user());
    const two: string[] = [];
    for (let k = 0; k < 20; k++) two.push(await eligibleIn(season, inWeek(3)));
    const G1 = await guild("CON", one);
    const G2 = await guild("CTW", two);
    const rows: Array<{ u: string; g: string; source: string; points: number; at: number }> = [];
    for (const [k, u] of one.entries()) rows.push({ u, g: G1, source: "extract", points: 920, at: inWeek(no, k * MIN) });
    for (const [k, u] of two.entries()) rows.push({ u, g: G2, source: "extract", points: 460, at: inWeek(no, k * MIN) });
    for (let d = 0; d < days; d++) {
      for (const [k, u] of one.entries()) rows.push({ u, g: G1, source: "verified_daily", points: V, at: start + d * DAY + HOUR + k * MIN });
      for (const [k, u] of two.entries()) rows.push({ u, g: G2, source: "verified_daily", points: V, at: start + d * DAY + HOUR + k * MIN });
    }
    await bulk(season, rows);
    const week = async () => {
      const b = await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, start) });
      const of = (g: string) => b.ranked.find((r) => r.calc.guildId === g)!.week!;
      return { one: of(G1), two: of(G2) };
    };
    const before = await week();
    assert.deepEqual([before.one.bySource.extract, before.two.bySource.extract], [9_200, 9_200], "the same raid points on 10 or 20 accounts");
    assert.equal((before.two.bySource.verified_daily! - before.one.bySource.verified_daily!) / 10, V * days, "+35 a week for each extra account (its pass)");
    // The review links each person's two accounts: one P-8 bonus a day for the pair (P-11), the same S as one account each.
    for (let p = 0; p < 10; p++) await link(two[2 * p]!, two[2 * p + 1]!);
    const r = await closeWeek(db, season, no, new Date(NOW));
    assert.equal(r.p11, 10 * V * days);
    const after = await week();
    assert.equal(after.two.s, after.one.s);
    assert.equal(after.two.notCounted["rule:P-11"], 10 * V * days);
    // … and one prize per person (Z-7): ten rights, one in each pair.
    const rights = await prizeRights(db, season, [G2], NOW);
    assert.equal(two.filter((u) => rights.get(u)?.ok).length, 10);
    for (let p = 0; p < 10; p++) assert.equal([two[2 * p]!, two[2 * p + 1]!].filter((u) => rights.get(u)?.ok).length, 1, `pair ${p}`);
  });

  test("E: feeder guilds — an illegit guild, a victim without a stake, a second death a day give 0 (P-7); a feeder gives 1 000 PvP only with 10 000 non-PvP of its own (P-12a); PvP ends ≤ 20 % of S (P-12b)", async () => {
    const season = await s1();
    const P = SEASON_RULES.PVP;
    const full = SEASON_RULES.PVP_POINTS[1];
    // The engine at NOW: K's killers farm the alts of three feeder guilds.
    const [k1, k2] = [await user(), await user()];
    const K = await guild("FKR", [k1, k2]);
    const [legit, low, free] = [await user(), await user(), await user()];
    const FL = await guild("FDL", [legit]);
    const FW = await guild("FDW", [low]);
    const FF = await guild("FDF", [free]);
    await pt(season, legit, FL, "extract", P.LEGIT_MIN_POINTS, NOW - 2 * DAY);
    await pt(season, low, FW, "extract", P.LEGIT_MIN_POINTS - 1, NOW - 2 * DAY); // under 1 000 non-PvP in 7 days: not legit
    await pt(season, free, FF, "extract", P.LEGIT_MIN_POINTS, NOW - 2 * DAY);
    const m = randomUUID();
    await entry(legit, m, { guild: FL, status: "exited" });
    await entry(low, m, { guild: FW });
    await entry(free, m, { guild: FF, freeKit: true }); // no stake
    const e1 = await entry(k1, m, { guild: K, status: "exited" });
    const ks: SessionSummary["kills"] = [];
    for (const v of [legit, low, free]) ks.push({ killId: await kill(k1, v, m, e1), victimId: v, ranked: true, tier: 1 as TileTier, legNo: 1 });
    await db.transaction((tx) => awardSummary(tx, summary({ userId: k1, entryId: e1, matchId: m, entryGuildId: K, kills: ks }), season));
    // The same legit alt dies again the same day, to the other killer: one counted death a victim a day.
    const m2 = randomUUID();
    await entry(legit, m2, { guild: FL });
    const e2 = await entry(k2, m2, { guild: K, status: "exited" });
    const k2kill = await kill(k2, legit, m2, e2, NOW + MIN);
    await db.transaction((tx) =>
      awardSummary(tx, summary({ userId: k2, entryId: e2, matchId: m2, entryGuildId: K, exitAt: NOW + MIN, kills: [{ killId: k2kill, victimId: legit, ranked: true, tier: 1, legNo: 1 }] }), season),
    );
    const pvp = async (u: string) => (await rowsOf(u)).filter((r) => r.source === "pvp").map((r) => [r.points, r.reason]);
    assert.deepEqual(await pvp(k1), [[full, null], [0, "victim_guild"], [0, "victim_no_stake"]]);
    assert.deepEqual(await pvp(k2), [[0, "victim_daily"]]);
    // The week close (P-12) over a week of farming: K 4 000 non-PvP, 1 000 PvP from each of two feeders.
    const no = 5;
    const [rich, poor] = [await user(), await user()];
    const F1 = await guild("FE1", [rich]);
    const F2 = await guild("FE2", [poor]);
    const kn = await user();
    const KE = await guild("FKE", [kn]);
    await pt(season, kn, KE, "extract", 4_000, inWeek(no));
    await pt(season, rich, F1, "extract", 10_000, inWeek(no));
    await pt(season, poor, F2, "extract", 2_000, inWeek(no));
    for (let k = 0; k < 50; k++) {
      await pt(season, kn, KE, "pvp", 20, inWeek(no, k * MIN), { victimGuild: F1 });
      await pt(season, kn, KE, "pvp", 20, inWeek(no, k * MIN + 30_000), { victimGuild: F2 });
    }
    const r = await closeWeek(db, season, no, new Date(NOW));
    const wk = (await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, inWeek(no)) })).ranked.find((x) => x.calc.guildId === KE)!.week!;
    const fromVictim = await db.execute<{ v: string; s: number }>(sql`
      select p.victim_guild_id::text as v, sum(p.points + coalesce((select sum(c.points) from season_points c where c.voids_id = p.id), 0))::int as s
      from season_points p where p.guild_id = ${KE}::uuid and p.source = 'pvp' and p.voids_id is null group by 1`);
    const left = new Map(fromVictim.rows.map((x) => [x.v, Number(x.s)]));
    // (a) F2 has 2 000 of its own: it can give 200; (b) 1 000 + 200 over 25 % of 4 000 → 1 000.
    assert.equal(r.p12, 800 + 200);
    assert.deepEqual([wk.notCounted.pvp_victim_share, wk.notCounted.pvp_share, wk.notCounted["rule:P-12"]], [undefined, undefined, 1_000]);
    assert.equal(left.get(F1)! + left.get(F2)!, 1_000);
    assert.ok(left.get(F2)! <= 200, `F2 gave ${left.get(F2)}`);
    assert.equal(wk.bySource.pvp, 1_000);
    assert.equal(wk.s, 5_000);
    assert.ok(wk.bySource.pvp! <= 0.2 * wk.w, "PvP ≤ 20 % of W");
  });

  test("I: the leader kicks the top contributor before the final — the kicked member keeps the points and the prize right (M-5); the guild's score does not move", async () => {
    // The kick itself waits 24 h with an officer veto (WP-12, lib/guild/members.ts); here it has gone through.
    const end = Math.floor(NOW / DAY) * DAY + 5 * DAY; // T−5
    const season = await seasonRow("tsi", end - SEASON_RULES.LENGTH_DAYS * DAY, end);
    const pre = season.rosterLockAt! - 5 * DAY;
    const ms: string[] = [];
    for (let k = 0; k < 5; k++) ms.push(await eligibleIn(season, pre));
    const [lead, top] = [ms[0]!, ms[1]!];
    const G = await guild("IKK", ms);
    const pts = [320, 380, 320, 320, 260];
    for (const [k, u] of ms.entries()) await pt(season, u, G, "extract", pts[k]!, pre);
    assert.equal((await lockRosterIfDue(db, new Date(NOW - 2 * HOUR), season)).status, "done");
    const scoreNow = async () => (await rankBoard(db, season, { at: NOW })).ranked.find((r) => r.calc.guildId === G)!.calc.score;
    const before = await guildPrizeShares(db, season, G, NOW - HOUR);
    await db.execute(sql`delete from guild_members where user_id = ${top}::uuid`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end") values (${top}::uuid, ${G}::uuid, ${new Date(NOW - 120 * DAY)}, ${new Date(NOW - 30 * MIN)}, 'kicked')`);
    assert.equal(await scoreNow(), 1_600, "a kick never takes the points out");
    const after = await guildPrizeShares(db, season, G, NOW);
    assert.equal(after.rights.get(top)?.ok, true, "the kicked member keeps the right");
    assert.ok(Math.abs(after.share.get(top)! - 380 / 1_600) < 1e-6, `and the share: ${after.share.get(top)}`);
    for (const u of ms) assert.ok(Math.abs(after.share.get(u)! - before.share.get(u)!) < 1e-6, "nobody's share moves");
    void lead;
  });
});

describe("splitting one person over N accounts through the engine never raises the guild (property)", () => {
  test("random weeks of sessions (extract, depth, bosses, the verified bonus) on one account vs the same sessions over 2–4 detected accounts: S never higher, and equal", async () => {
    const season = await s1();
    const no = 6;
    const start = weekBounds(season, no).start;
    let seed = 20_261_015;
    const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
    const pass = (u: string) => db.execute(sql`insert into season_passes (season_id, user_id, created_at) values ('ts1', ${u}::uuid, ${new Date(S1_START - DAY)})`);
    const trials: Array<{ single: string; split: string; n: number; linkedBy: string }> = [];
    for (let t = 0; t < 6; t++) {
      const n = 2 + Math.floor(rnd() * 3);
      const solo = await user();
      const accounts: string[] = [];
      for (let k = 0; k < n; k++) accounts.push(await user());
      for (const u of [solo, ...accounts]) await pass(u);
      const G1 = await guild(`P1${t}`, [solo]);
      const G2 = await guild(`P2${t}`, accounts);
      // The accounts are one person's as the review sees it: a linked pair, or a confirmed crowd of 3+ (pairs are
      // never components, GS §8.2 — only a crowd makes three accounts one).
      if (n === 2) {
        const [lo, hi] = accounts[0]! < accounts[1]! ? [accounts[0]!, accounts[1]!] : [accounts[1]!, accounts[0]!];
        await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked, evidence) values (${lo}::uuid, ${hi}::uuid, 3, true, '[{"signal":"dev_h"}]'::jsonb)`);
      } else {
        await db.execute(sql`
          insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, user_ids, status, evidence)
          values ('A-1', 'link_crowd', 'group', ${`crowd:dev:${randomUUID()}`}, 'self', ${seasonKey(season.pointsId)}, ${`{${accounts.join(",")}}`}::uuid[], 'confirmed', '{}'::jsonb)`);
      }
      // The first trial is a heavy week (T4 boss runs) — past ACCOUNT_WEEK_MAX on one account.
      const heavy = t === 0;
      const sessions = heavy ? 24 : 8 + Math.floor(rnd() * 20);
      for (let k = 0; k < sessions; k++) {
        const at = start + Math.floor(rnd() * SEASON_RULES.WEEK_DAYS) * DAY + HOUR + k * 7 * MIN;
        const tier = heavy ? 4 : pick([1, 2, 3, 4] as const);
        const legs = [{ no: 1, tier: 1 as TileTier, ms: 6 * MIN }, ...(tier > 1 ? [{ no: 2, tier: tier as TileTier, ms: Math.floor(rnd() * 12) * MIN }] : [])];
        const hits = heavy ? SEASON_RULES.ROW_CAP.BOSS_KILLS_PER_EXIT : Math.floor(rnd() * 5);
        const bossHits = tier > 1 ? Array.from({ length: hits }, () => ({ tier: tier as TileTier, share: heavy ? 1 : pick([0.05, 0.4, 1, 1]), legNo: 2 })) : [];
        const base = { exitAt: at, enteredAt: at - HOUR, legs, lootValue: Math.floor(rnd() * 2_000), bossHits, matchId: randomUUID(), entryId: randomUUID() };
        await db.transaction((tx) => awardSummary(tx, summary({ ...base, userId: solo, entryGuildId: G1 }), season));
        await db.transaction((tx) => awardSummary(tx, summary({ ...base, entryId: randomUUID(), userId: pick(accounts), entryGuildId: G2 }), season));
      }
      trials.push({ single: G1, split: G2, n, linkedBy: n === 2 ? "pair" : "crowd" });
    }
    await closeWeek(db, season, no, new Date(NOW));
    const b = await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, start) });
    const s = (g: string) => b.ranked.find((r) => r.calc.guildId === g)?.week?.s ?? 0;
    let capped = 0;
    for (const t of trials) {
      assert.ok(s(t.split) <= s(t.single), `${t.n} accounts (${t.linkedBy}): ${s(t.split)} > ${s(t.single)}`);
      assert.equal(s(t.split), s(t.single), `${t.n} accounts (${t.linkedBy})`);
      if (s(t.single) === SEASON_RULES.ACCOUNT_WEEK_MAX) capped++;
    }
    assert.ok(trials.some((t) => t.n > 2), "a crowd of 3+ accounts is in the sample");
    assert.ok(capped > 0, "the weekly account limit is reached in the sample");
    assert.equal((await check(seasonUserWeeksCheck)).count, 0);
    assert.equal((await check(seasonCompensationsCheck)).count, 0);
  });
});

describe("the nightly invariants catch a broken journal (GS §8.10)", () => {
  test("each season check finds the state it guards against, planted directly", async () => {
    const season = await s1();
    const [a, b2, c] = [await user(), await user(), await user()];
    const G = await guild("INV", [a, b2]);
    const id = await pt(season, a, G, "extract", 40, inWeek(3));
    await pt(season, b2, G, "extract", 30, inWeek(3));
    for (const ch of [seasonUserWeeksCheck, seasonCompensationsCheck, seasonClaimsCheck, seasonGuildWeeksCheck]) assert.equal((await check(ch)).count, 0, ch.key);
    // P-11 counter drifts from the journal.
    await db.execute(sql`update season_user_weeks set counted = counted + 7 where user_id = ${a}::uuid`);
    const uw = await check(seasonUserWeeksCheck);
    assert.equal(uw.count, 1);
    assert.equal(uw.sample[0], `${season.pointsId}:${a}:${weekDateOf(season, inWeek(3))}`);
    // A compensation that takes more than its row had, and one of another account.
    const over = await db.execute<{ id: number }>(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, voids_id, rule)
      values (${season.pointsId}, ${G}::uuid, ${a}::uuid, 'extract', 'void:test:over', 0, -50, ${weekDateOf(season, inWeek(3))}::date, ${new Date(inWeek(3, HOUR))}, ${id}, 'A-2') returning id`);
    const wrong = await db.execute<{ id: number }>(sql`
      insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, voids_id, rule)
      values (${season.pointsId}, ${G}::uuid, ${c}::uuid, 'extract', 'void:test:wrong', 0, -1, ${weekDateOf(season, inWeek(3))}::date, ${new Date(inWeek(3, HOUR))}, ${id}, 'A-2') returning id`);
    const comp = await check(seasonCompensationsCheck);
    assert.deepEqual(new Set(comp.sample), new Set([String(id), String(wrong.rows[0]!.id)]), "the over-voided original and the foreign compensation");
    void over;
    // A claim outside the T−21 roster.
    await db.execute(sql`insert into season_claims (season_id, user_id, guild_id) values (${season.pointsId}, ${c}::uuid, ${G}::uuid)`);
    assert.deepEqual((await check(seasonClaimsCheck)).sample, [`${season.pointsId}:${c}`]);
    // A closed week's cache above the journal.
    await db.execute(sql`
      insert into season_guild_weeks (season_id, guild_id, week, points, bonus, raw, w, closed)
      values (${season.pointsId}, ${G}::uuid, ${weekDateOf(season, inWeek(2))}::date, 500, 0, 500, 500, true)`);
    assert.deepEqual((await check(seasonGuildWeeksCheck)).sample, [`${season.pointsId}:${G}:${weekDateOf(season, inWeek(2))}`]);
  });

  test("season_roster_score: a week cached after T−21 that does not equal the roster's rows is caught", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 90 * DAY; // T−21 was 11 days ago
    const season = await seasonRow("tsr", start, start + SEASON_RULES.LENGTH_DAYS * DAY);
    const [a, late] = [await user(), await user()];
    const G = await guild("RSC", [a]);
    const pre = season.rosterLockAt! - 3 * DAY;
    await pt(season, a, G, "extract", 300, pre);
    assert.equal((await lockRosterIfDue(db, new Date(season.rosterLockAt! + HOUR), season)).status, "done");
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${late}::uuid, ${G}::uuid, 'member', ${new Date(NOW - 2 * DAY)})`);
    const after = NOW - DAY;
    await pt(season, a, G, "extract", 100, after);
    await pt(season, late, G, "extract", 900, after); // joined after the lock: not the roster's
    const no = weekNoOf(season, after);
    assert.equal((await closeWeek(db, season, no, new Date(NOW))).status, "closed");
    assert.equal((await check(seasonRosterScoreCheck)).count, 0, "the close wrote the roster's 100");
    const wk = weekDateOf(season, after);
    // A cache that counted the late joiner (the bug this check is for).
    await db.execute(sql`update season_guild_weeks set points = 1_000 where guild_id = ${G}::uuid and week = ${wk}::date`);
    assert.deepEqual((await check(seasonRosterScoreCheck)).sample, [`${season.pointsId}:${G}:${wk}`]);
  });
});

describe("the board's other reads (GS §6.1, §6.6, §7.4, §8.7)", () => {
  test("the This week trend compares the week's place, Daily standings serve the snapshots, the header has the live pool, the row its public top 5", async () => {
    const season = await s1();
    const at = weekBounds(season, weekNoOf(season, NOW)).start + HOUR; // this week, before yesterday's snapshot
    const T1 = NOW + DAY; // the snapshot (the next day of the same week)
    const T2 = NOW + 2 * DAY; // the board read: its yesterday is T1's day
    const mk = async (tag: string, season0: number, week: number, names: number) => {
      const us: string[] = [];
      for (let k = 0; k < names; k++) us.push(await user());
      const g = await guild(tag, us);
      await pt(season, us[0]!, g, "extract", season0, inWeek(2));
      if (week > 0) for (const [k, u] of us.entries()) await pt(season, u, g, "extract", week - k, at);
      return { g, us };
    };
    const A = await mk("TRA", 3_000, 100, 6); // 1st of the season, 2nd of the week
    const B = await mk("TRB", 1_000, 700, 1); // 2nd of the season, 1st of the week (A's week is 100 + 99 + … + 95)
    await mk("TRC", 500, 0, 1);
    const yesterday = T1;
    assert.equal(weekNoOf(season, T1), weekNoOf(season, T2));
    assert.ok((await snapshotBoardDaily(db, season, new Date(yesterday))) > 0);
    // Today A takes the week.
    await pt(season, A.us[0]!, A.g, "extract", 500, T1 + HOUR);
    const week = await boardDto(db, season, { at: T2, scope: "week", week: "current" });
    const t = (d: typeof week, g: string) => d.rows.find((r) => r.guildId === g)!.trend;
    assert.deepEqual([t(week, A.g), t(week, B.g)], [1, -1], "the week's place: A 2nd → 1st");
    const seasonDto = await boardDto(db, season, { at: T2, scope: "season", week: "current" });
    assert.deepEqual([t(seasonDto, A.g), t(seasonDto, B.g)], [0, 0], "the season's place did not move");
    const prev = await boardDto(db, season, { at: T2, scope: "week", week: "prev" });
    assert.ok(prev.rows.every((r) => r.trend === null), "a closed week has no daily trend");
    // A snapshot of another week is no trend for this week's tab.
    const nextWeek = weekBounds(season, weekNoOf(season, NOW) + 1).start + HOUR;
    await snapshotBoardDaily(db, season, new Date(nextWeek - DAY));
    const nw = await boardDto(db, season, { at: nextWeek, scope: "week", week: "current" });
    assert.ok(nw.rows.every((r) => r.trend === null));
    // Daily standings: the latest day by default, any listed day on request.
    const daily = await dailyStandings(db, T2, null, season);
    assert.equal(daily.day, new Date(Math.floor((nextWeek - DAY) / DAY) * DAY).toISOString().slice(0, 10));
    const y = new Date(Math.floor(yesterday / DAY) * DAY).toISOString().slice(0, 10);
    const dy = await dailyStandings(db, T2, y, season);
    assert.deepEqual(dy.rows.map((r) => [r.tag, r.pos, r.weekPos]), [["TRA", 1, 2], ["TRB", 2, 1], ["TRC", 3, null]]);
    assert.ok(dy.days.includes(y));
    assert.equal((await dailyStandings(db, T2, "1999-01-01", season)).day, daily.day, "an unknown day falls back to the latest");
    // The public board's header and the public top 5 of a row (Σ c × W / S, positive, by points).
    const pub = await publicBoard(db, { scope: "season", week: "current", now: T2, season });
    assert.equal(pub.pool?.label, prizePoolLabel());
    assert.deepEqual(pub.pool?.places.map((p) => [p.place, p.bps, p.nft]), SEASON_RULES.PRIZE.POOL_BPS.map((bps, k) => [k + 1, bps, SEASON_RULES.PRIZE.NFT[k]]));
    assert.match(pub.pool!.total, /^\d+(\.\d+)?$/);
    const rowA = pub.rows.find((r) => r.guildId === A.g)!;
    assert.equal(rowA.topContributors.length, SEASON_RULES.BOARD.TOP_CONTRIBUTORS_PUBLIC);
    assert.deepEqual(rowA.topContributors.map((x) => x.points), [3_000 + 100 + 500, 99, 98, 97, 96]);
    const wkA = week.rows.find((r) => r.guildId === A.g)!;
    assert.deepEqual(wkA.topContributors.map((x) => x.points), [600, 99, 98, 97, 96], "the week tab: the week's contributors");
  });

  test("/board/me shares the board and the guild's split for API_MEMO_MS; the caller's own rows are always fresh", async () => {
    const season = await s1();
    const [a, b2] = [await user(), await user()];
    const G = await guild("MEM", [a, b2]);
    await pt(season, a, G, "extract", 300, inWeek(3));
    const first = await boardMe(db, a, NOW, season);
    assert.equal(first.guild?.row?.counted, 300);
    await pt(season, b2, G, "extract", 200, NOW - MIN);
    await pt(season, a, G, "extract", 50, NOW - MIN);
    const soon = await boardMe(db, a, NOW + 1_000, season);
    assert.equal(soon.guild?.row?.counted, 300, "the guild row comes from the memo");
    assert.equal(soon.rows.length, 2, "the caller's journal rows are read fresh");
    const other = await boardMe(db, b2, NOW + 2_000, season);
    assert.equal(other.guild?.row?.counted, 300, "another member of the guild shares it");
    const later = await boardMe(db, a, NOW + SEASON_RULES.BOARD.API_MEMO_MS, season);
    assert.equal(later.guild?.row?.counted, 550);
  });

  test("GS §8.7: the review's top 20 of a week is ranked before any admin hold or void — a voided guild keeps its place, nobody moves in", async () => {
    const season = await s1();
    const no = 4;
    const gs: Array<{ g: string; u: string }> = [];
    for (let k = 0; k < SEASON_RULES.REVIEW_MEDIAN_TOP + 2; k++) {
      const u = await user();
      const g = await guild(`R${String(k).padStart(2, "0")}`, [u]);
      await pt(season, u, g, "extract", 2_000 - k * 10, inWeek(no, k * MIN));
      gs.push({ g, u });
    }
    const top0 = await reviewWeekTop(db, season, weekDateOf(season, inWeek(no)), NOW);
    assert.equal(top0.length, SEASON_RULES.REVIEW_MEDIAN_TOP);
    // The 1st is voided (confirmed flag about its account), the 2nd held.
    const flag = async (u: string) =>
      Number((await db.execute<{ id: number }>(sql`
        insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, user_ids, status, evidence)
        values ('A-11', 'bot_stats', 'user', ${randomUUID()}, 'self', 's:ts1', ${`{${u}}`}::uuid[], 'confirmed', '{}'::jsonb) returning id`)).rows[0]!.id);
    assert.equal((await voidPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: gs[0]!.u }, flagId: await flag(gs[0]!.u), rule: "A-11" })).ok, true);
    assert.equal((await holdPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, userId: gs[1]!.u }, flagId: await flag(gs[1]!.u), rule: "A-11" })).ok, true);
    const board = await rankBoard(db, season, { at: NOW, scope: "week", weekDate: weekDateOf(season, inWeek(no)) });
    assert.ok(!board.ranked.some((r) => r.calc.guildId === gs[0]!.g || r.calc.guildId === gs[1]!.g), "the board drops them");
    const top = await reviewWeekTop(db, season, weekDateOf(season, inWeek(no)), NOW);
    assert.deepEqual(top.map((x) => x.guildId), top0.map((x) => x.guildId), "the review's reference set is the same");
    assert.deepEqual([top[0]!.guildId, top[0]!.w], [gs[0]!.g, 2_000]);
    assert.ok(!top.some((x) => x.guildId === gs[SEASON_RULES.REVIEW_MEDIAN_TOP]!.g), "the 21st does not move in");
    // The week close's rule cuts (P-11, P-12) still count: they are the rules, not a sanction.
    assert.ok(top.every((x) => x.bySource.extract === x.s));
  });
});

describe("one rules book: the web's week, phase and boss bound are the book's (GS §0 p. 2)", () => {
  test("weekNoOf / weekBounds / seasonState follow seasonWeekNo / seasonWeekBounds / seasonPhaseAt; the Steppe boss bound comes from rowCap", () => {
    const start = Date.UTC(2026, 10, 2);
    const end = start + SEASON_RULES.LENGTH_DAYS * DAY;
    const s: SeasonInfo = { id: "x", pointsId: "x", name: "X", startsAt: start, endsAt: end, preseason: false, rosterLockAt: end - SEASON_RULES.ROSTER_LOCK_DAYS * DAY, status: "live", rulesVersion: "", rulesSha256: null };
    for (let t = start; t < end; t += 13 * HOUR) {
      assert.equal(weekNoOf(s, t), seasonWeekNo(start, t));
      assert.deepEqual(weekBounds(s, weekNoOf(s, t)), seasonWeekBounds(start, weekNoOf(s, t)));
    }
    for (const t of [start - DAY, start + DAY, end + HOUR, end + 2 * DAY, end + 6 * DAY, end + 9 * DAY]) {
      const phase = seasonPhaseAt(start, t);
      assert.equal(seasonState(s, t), phase === "upcoming" ? "live" : phase === "final" ? "provisional" : phase, new Date(t).toISOString());
    }
    assert.equal(seasonState({ ...s, status: "final" }, end + 9 * DAY), "final", "final only by the admin's Final");
    const short = { ...s, endsAt: start + 30 * DAY };
    assert.equal(seasonState(short, short.endsAt + HOUR), "closing", "a row's own end");
    assert.equal(seasonState({ ...s, preseason: true, endsAt: null }, end + 9 * DAY), "live");
    // The Steppe adapter keeps boss hits up to the first count that trips P-10 — more change nothing.
    assert.ok(STEPPE_BOSS_HITS_MAX * SEASON_RULES.BOSS_POINTS[STEPPE_BUDGET.TIER] > rowCap("boss"));
    assert.ok((STEPPE_BOSS_HITS_MAX - 1) * SEASON_RULES.BOSS_POINTS[STEPPE_BUDGET.TIER] <= rowCap("boss"));
    const exit = { userId: "u", entryId: "e", matchId: "m", sessionGuildId: null, enteredAt: new Date(NOW - HOUR), exit: "extract" as const, onMapMs: 10 * MIN, lootCr: 0, rankedKills: [], now: new Date(NOW) };
    assert.equal(steppeSummary({ ...exit, bossKills: 100 }).bossHits.length, STEPPE_BOSS_HITS_MAX);
    assert.equal(steppeSummary({ ...exit, bossKills: 3 }).bossHits.length, 3);
  });
});

// ---------------------------------------------------------------------------- adversarial review (15.10)

describe("adversarial review: holds and voids, races, the polled reads", () => {
  const confirmedFlag = async (o: { guildId?: string | null; users?: string[] }) =>
    Number((await db.execute<{ id: number }>(sql`
      insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, user_ids, guild_id, status, evidence)
      values ('A-2', 'pvp_matrix', ${o.guildId ? "guild" : "user"}, ${randomUUID()}, 'killer', 's:ts1', ${`{${(o.users ?? []).join(",")}}`}::uuid[],
        ${o.guildId ?? null}::uuid, 'confirmed', '{}'::jsonb) returning id`)).rows[0]!.id);

  test("a void of a held row is not subtracted twice: the void goes with its row's mark (board, my rows, digest totals)", async () => {
    const season = await s1();
    const a = await user();
    const G = await guild("HVD", [a]);
    await pt(season, a, G, "extract", 100, inWeek(3));
    const held = await pt(season, a, G, "extract", 40, inWeek(3, HOUR));
    const f = await confirmedFlag({ users: [a] });
    const sel = { seasonId: season.pointsId, pointIds: [held] };
    const score = async () => (await rankBoard(db, season, { at: NOW })).ranked.find((r) => r.calc.guildId === G)?.calc.score ?? 0;
    assert.equal((await holdPoints(db, SYSTEM_ACTOR, { selection: sel, flagId: f, rule: "A-2" }, new Date(NOW))).ok, true);
    assert.equal(await score(), 100);
    // Hold, then void without a release — the usual review path.
    assert.deepEqual(await voidPoints(db, SYSTEM_ACTOR, { selection: sel, flagId: f, rule: "A-2" }, new Date(NOW + MIN)), { ok: true, rows: 1, points: 40 });
    assert.equal(await score(), 100, "the held row and its void both count nowhere (was 60: the void subtracted from S, the row not added)");
    const calc = (await guildCalcs(db, season, await holdersAt(db, season, NOW))).get(G)!.weeks.get(weekDateOf(season, inWeek(3)))!;
    assert.deepEqual([calc.s, calc.notCounted.held ?? 0, calc.notCounted["rule:A-2"] ?? 0], [100, 0, 0], "held net 0: 40 held, −40 of its void");
    const me = await boardMe(db, a, NOW, season);
    assert.deepEqual(me.rows.filter((r) => r.points !== 100).map((r) => [r.points, r.held]), [[-40, true], [40, true]], "the void shows held with its row");
    const st = await guildSeasonStanding(db, season, G, a, NOW);
    assert.equal(st.members.find((x) => x.you)!.points, 100);
    const rows = await weekRows(db, season.pointsId, weekDateOf(season, inWeek(3)));
    const { digestTotals } = await import("./digest");
    const t = digestTotals(rows)[G]!;
    assert.deepEqual([t.counted, t.held, t.voided], [100, 0, 0]);
    // Released: the row and its void count together — the void takes the 40 once.
    assert.equal((await releasePoints(db, SYSTEM_ACTOR, { selection: sel, flagId: f, rule: "A-2" }, new Date(NOW + 2 * MIN))).ok, true);
    assert.equal(await score(), 100);
    for (const ch of [seasonUserWeeksCheck, seasonCompensationsCheck]) assert.equal((await check(ch)).count, 0, ch.key);
  });

  test("the week close cuts a held row: nothing is lost while it is held, the cut applies once it is released", async () => {
    const season = await s1();
    const [ga, gb, v1] = [await user(), await user(), await user()];
    const G = await guild("HPC", [ga, gb]);
    const V = await guild("HPV", [v1]);
    const at = inWeek(5);
    await pt(season, ga, G, "extract", 600, at);
    for (let k = 0; k < 30; k++) await pt(season, gb, G, "pvp", 10, at + k * MIN, { victimGuild: V });
    await pt(season, v1, V, "extract", 1_000, at);
    const f = await confirmedFlag({ guildId: G });
    assert.equal((await holdPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, guildId: G, source: "pvp" }, flagId: f, rule: "A-2" }, new Date(NOW - HOUR))).ok, true);
    const r = await closeWeek(db, season, 5, new Date(NOW));
    assert.equal(r.p12, 200, "P-12a cuts the held PvP too (it counts once released)");
    const week = weekDateOf(season, at);
    const wk = async () => (await rankBoard(db, season, { at: NOW, scope: "week", weekDate: week })).ranked.find((x) => x.calc.guildId === G)!.week!;
    assert.equal((await wk()).s, 600, "held: the PvP and its cuts count nowhere (was 400: the cuts subtracted, the PvP not added)");
    const cache = await db.execute<{ s: number }>(sql`select (points + bonus)::int as s from season_guild_weeks where guild_id = ${G}::uuid and week = ${week}::date`);
    assert.equal(Number(cache.rows[0]!.s), 600);
    const dg = (await digestsView(db, NOW, season)).weeks.find((x) => x.weekNo === 5)!;
    assert.deepEqual(dg.voided.filter((x) => x.guildId === G), [], "a cut of a held row is held in the digest, not a void yet");
    assert.equal(((dg.totals as Record<string, { held: number; counted: number }>)[G]!).held, 300 - 200);
    assert.equal((await releasePoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, guildId: G, source: "pvp" }, flagId: f, rule: "A-2" }, new Date(NOW + HOUR))).ok, true);
    assert.equal((await wk()).s, 700, "released: 600 + 300 − 200");
    for (const ch of [seasonGuildWeeksCheck, seasonCompensationsCheck, seasonUserWeeksCheck]) assert.equal((await check(ch)).count, 0, ch.key);
  });

  test("season_guild_weeks_closed compares the cache with the journal as it stood at the close: a later void or hold is no alarm", async () => {
    const season = await s1();
    const a = await user();
    const G = await guild("LVC", [a]);
    await pt(season, a, G, "extract", 100, inWeek(4));
    const late = await pt(season, a, G, "extract", 40, inWeek(4, HOUR));
    const other = await pt(season, a, G, "extract", 25, inWeek(4, 2 * HOUR));
    await closeWeek(db, season, 4, new Date(NOW));
    assert.equal((await check(seasonGuildWeeksCheck)).count, 0);
    const f = await confirmedFlag({ users: [a] });
    assert.equal((await voidPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, pointIds: [late] }, flagId: f, rule: "A-2" }, new Date(NOW + HOUR))).ok, true);
    assert.equal((await holdPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, pointIds: [other] }, flagId: f, rule: "A-2" }, new Date(NOW + 2 * HOUR))).ok, true);
    assert.equal((await check(seasonGuildWeeksCheck)).count, 0, "the review's void and hold after the close (was: cache 165 > journal 100)");
    // A cache above the journal of its own close is still caught.
    await db.execute(sql`update season_guild_weeks set points = points + 1 where guild_id = ${G}::uuid`);
    assert.equal((await check(seasonGuildWeeksCheck)).count, 1);
  });

  test("P-7 PAIR_DAILY holds under concurrent exits: two killers of one guild on one victim guild take turns", async () => {
    const season = await s1();
    const P = SEASON_RULES.PVP;
    const [k1, k2] = [await user(), await user()];
    const K = await guild("KRC", [k1, k2]);
    const [v1, v2] = [await user(), await user()];
    const V = await guild("VRC", [v1, v2]);
    await pt(season, v1, V, "extract", P.LEGIT_MIN_POINTS, NOW - 2 * DAY);
    // The pair already has PAIR_DAILY − 1 counted kills today (other killers of K).
    for (let i = 0; i < P.PAIR_DAILY - 1; i++) {
      const filler = await user();
      await pt(season, filler, K, "pvp", SEASON_RULES.PVP_POINTS[1], NOW - (i + 1) * MIN, { victimGuild: V });
    }
    const m = randomUUID();
    for (const v of [v1, v2]) await entry(v, m, { guild: V, atMs: 0 });
    const run = async (k: string, v: string) => {
      const e = await entry(k, m, { guild: K, atMs: 0, status: "exited" });
      const id = await kill(k, v, m, e, NOW);
      return summary({ userId: k, entryId: e, matchId: m, entryGuildId: K, kills: [{ killId: id, victimId: v, ranked: true, tier: 1, legNo: 1 }] });
    };
    const [s1k, s2k] = [await run(k1, v1), await run(k2, v2)];
    let wrote!: () => void;
    const written = new Promise<void>((r) => (wrote = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t1 = db.transaction(async (tx) => {
      await awardSummary(tx, s1k, season);
      wrote();
      await gate;
    });
    await written;
    const t2 = db.transaction((tx) => awardSummary(tx, s2k, season));
    const raced = await Promise.race([t2.then(() => "done"), new Promise<string>((r) => setTimeout(() => r("waiting"), 400))]);
    release();
    await Promise.all([t1, t2]);
    assert.equal(raced, "waiting", "the second exit waits for the first one's pair count");
    const pair = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from season_points where source = 'pvp' and points > 0 and guild_id = ${K}::uuid and victim_guild_id = ${V}::uuid`);
    assert.equal(pair.rows[0]!.n, P.PAIR_DAILY, "never PAIR_DAILY + 1");
    const reasons = [...(await rowsOf(k1)), ...(await rowsOf(k2))].filter((r) => r.source === "pvp").map((r) => r.reason).sort();
    assert.deepEqual(reasons, [null, "pair_daily"].sort());
  });

  test("a void racing the week close's cut of the same row never takes more than the row had", async () => {
    const season = await s1();
    const a = await user();
    const G = await guild("RVW", [a]);
    const row = await pt(season, a, G, "pvp", 100, inWeek(2));
    const week = weekDateOf(season, inWeek(2));
    const f = await confirmedFlag({ users: [a] });
    let wrote!: () => void;
    const written = new Promise<void>((r) => (wrote = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A week close in progress: it holds the week and has cut 60 of the row, not committed yet.
    const close = db.transaction(async (tx) => {
      await lockSeasonWeeks(tx, [{ seasonId: season.pointsId, week }]);
      const [t] = await voidTargets(tx, sql`p.id = ${row}`);
      assert.equal(await writeCompensation(tx, t!, 60, { rule: "P-12", key: "P-12b", reason: "pvp_share", now: new Date(NOW) }), 60);
      wrote();
      await gate;
    });
    await written;
    const v = voidPoints(db, SYSTEM_ACTOR, { selection: { seasonId: season.pointsId, pointIds: [row] }, flagId: f, rule: "A-2" }, new Date(NOW + MIN));
    const raced = await Promise.race([v.then(() => "done"), new Promise<string>((r) => setTimeout(() => r("waiting"), 400))]);
    release();
    await close;
    assert.equal(raced, "waiting", "the void waits for the week");
    assert.deepEqual(await v, { ok: true, rows: 1, points: 40 }, "only what is left after the cut (was 100: Σ voids −160 on a 100 row)");
    const left = await db.execute<{ s: number }>(sql`select sum(points)::int as s from season_points where id = ${row} or voids_id = ${row}`);
    assert.equal(Number(left.rows[0]!.s), 0);
    for (const ch of [seasonCompensationsCheck, seasonUserWeeksCheck]) assert.equal((await check(ch)).count, 0, ch.key);
  });

  test("the P-11 counter is seeded from the account's own rows and, for a merged-away account, the rows re-pointed from it", async () => {
    const season = await s1();
    const [p, s] = [await user(), await user()];
    const week = weekDateOf(season, inWeek(3));
    await pt(season, p, null, "extract", 70, inWeek(3));
    const moved = await pt(season, s, null, "extract", 30, inWeek(3, MIN));
    await pt(season, s, null, "extract", 11, inWeek(4));
    // The merge's re-point (the trigger's columns written directly: db:push has no trigger) and its merged_into.
    await db.execute(sql`update season_points set user_id = ${p}::uuid, orig_user_id = ${s}::uuid where id = ${moved}`);
    await db.execute(sql`update users set merged_into = ${p}::uuid where id = ${s}::uuid`);
    await db.execute(sql`delete from season_user_weeks`);
    for (const u of [p, s]) await db.transaction((tx) => ensureUserWeek(tx, season.pointsId, u, week));
    const w = await db.execute<{ user_id: string; counted: number }>(sql`select user_id::text as user_id, counted from season_user_weeks order by counted`);
    assert.deepEqual(w.rows.map((x) => [x.user_id, Number(x.counted)]), [[s, 30], [p, 70]]);
    // The plan of a live account never scans the week for re-pointed rows (a one-time filter on merged_into).
    const plan = await db.execute<{ "QUERY PLAN": string }>(sql`explain select points from season_points
      where season_id = ${season.pointsId} and week = ${week}::date and orig_user_id = ${p}::uuid
        and exists (select 1 from users x where x.id = ${p}::uuid and x.merged_into is not null)`);
    assert.match(plan.rows.map((x) => x["QUERY PLAN"]).join("\n"), /One-Time Filter/);
  });

  test("the day's board snapshot is written once and whole: two cron runs at the same time, one writes", async () => {
    const season = await s1();
    const [a, b2] = [await user(), await user()];
    const A = await guild("SNA", [a]);
    const B = await guild("SNB", [b2]);
    await pt(season, a, A, "extract", 100, inWeek(10, -2 * DAY));
    await pt(season, b2, B, "extract", 50, inWeek(10, -2 * DAY));
    const runs = await Promise.all([snapshotBoardDaily(db, season, new Date(NOW)), snapshotBoardDaily(db, season, new Date(NOW))]);
    assert.deepEqual([...runs].sort(), [0, 2], "one run writes both rows, the other none (the feed lines go out once)");
    assert.equal(await snapshotBoardDaily(db, season, new Date(NOW + HOUR)), 0);
  });

  test("the lobby's polled reads share the memoized season board; without the memo the read is fresh", async () => {
    const season = await s1();
    const a = await user();
    const G = await guild("MEM", [a]);
    await pt(season, a, G, "extract", 100, inWeek(3));
    const first = await seasonPublic(db, a, NOW, season, { memo: true });
    assert.equal(first.leaderboard[0]!.points, 100);
    await pt(season, a, G, "extract", 50, inWeek(3, MIN));
    assert.equal((await seasonPublic(db, a, NOW + 1_000, season, { memo: true })).leaderboard[0]!.points, 100, "within BOARD.API_MEMO_MS: the memo");
    assert.equal((await seasonPublic(db, a, NOW + 1_000, season)).leaderboard[0]!.points, 150, "no memo: fresh");
    assert.equal((await seasonPublic(db, a, NOW + SEASON_RULES.BOARD.API_MEMO_MS, season, { memo: true })).leaderboard[0]!.points, 150, "expired: read again");
  });
});
