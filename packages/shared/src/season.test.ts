import { test } from "node:test";
import assert from "node:assert/strict";
import { XP } from "./economy.js";
import {
  PRESEASON_NOTE,
  SEASON,
  SEASON_KNEE_RATE_BPS,
  SEASON_TIE_LABEL,
  exitBossPoints,
  isBonusSource,
  extractPoints,
  preseasonWeekScore,
  pvpKillSkip,
  seasonBoardCompare,
  seasonDay,
  seasonTieStep,
  seasonWeek,
  sessionGuild,
  verifiedDailySkip,
  type SeasonBoardKey,
} from "./season.js";

test("season: extract points need a qualifying extract, loot points are capped", () => {
  const ok = XP.MIN_ONMAP_MS;
  assert.equal(extractPoints("extract", ok, 0), SEASON.EXTRACT_POINTS);
  assert.equal(extractPoints("extract", ok, 450), SEASON.EXTRACT_POINTS + 4);
  assert.equal(extractPoints("extract", ok, 1e9), SEASON.EXTRACT_POINTS + SEASON.LOOT_MAX_POINTS);
  assert.equal(extractPoints("extract", ok - 1, 5_000), 0);
  assert.equal(extractPoints("dead", ok * 2, 5_000), 0);
  assert.equal(extractPoints("mia", ok * 2, 5_000), 0);
  assert.equal(extractPoints("extract", Number.NaN, 5_000), 0);
  assert.equal(extractPoints("extract", ok, -50), SEASON.EXTRACT_POINTS);
});

test("season P-13: the guild week counts in full up to the knee, the rest at the knee rate (gap 1)", () => {
  const K = SEASON.KNEE_K;
  // Plan §5 decision 39 (Vlad): K = 8,000, rate 0.3 — the same numbers as season-rules.ts.
  assert.deepEqual([K, SEASON.KNEE_RATE, SEASON_KNEE_RATE_BPS], [8_000, 0.3, 3_000]);
  assert.equal(preseasonWeekScore(0), 0);
  assert.equal(preseasonWeekScore(K - 1), K - 1);
  assert.equal(preseasonWeekScore(K), K);
  assert.equal(preseasonWeekScore(K + 10), K + 3);
  assert.equal(preseasonWeekScore(K + 3), K, "rounded down");
  assert.equal(preseasonWeekScore(2 * K), K + Math.floor(K * SEASON.KNEE_RATE));
  assert.equal(preseasonWeekScore(-5), 0);
  assert.equal(preseasonWeekScore(Number.NaN), 0);
  // No hard cap: every point past the knee still moves the guild (no tie at a limit) …
  for (let s = K; s < K + 40; s += 4) assert.ok(preseasonWeekScore(s + 4) > preseasonWeekScore(s), `S = ${s}`);
  // … and the knee is monotone and never above S.
  for (let s = 0; s < 3 * K; s += 997) {
    assert.ok(preseasonWeekScore(s + 1) >= preseasonWeekScore(s));
    assert.ok(preseasonWeekScore(s) <= s);
  }
  assert.equal(isBonusSource("verified_daily"), true);
  assert.ok(!isBonusSource("extract") && !isBonusSource("boss") && !isBonusSource("pvp"));
});

test("season: weeks turn on Monday 00:00 UTC, days at 00:00 UTC", () => {
  assert.equal(seasonWeek(Date.UTC(2026, 9, 12, 0, 0, 0)), "2026-10-12");
  assert.equal(seasonWeek(Date.UTC(2026, 9, 18, 23, 59, 59)), "2026-10-12");
  assert.equal(seasonWeek(Date.UTC(2026, 9, 19)), "2026-10-19");
  assert.equal(seasonDay(Date.UTC(2026, 9, 14, 23, 59)), "2026-10-14");
});

test("season: prices are Vlad's numbers", () => {
  assert.equal(SEASON.PASS_USD_CENTS, 500);
  assert.equal(SEASON.VERIFIED_DAILY_POINTS, 5);
});

test("season P-1: the session guild is the entry snapshot, kept only while the player stays in that membership", () => {
  const g = "6b4f6f1e-0000-4000-8000-000000000001";
  const enteredAt = Date.UTC(2026, 9, 14, 12);
  const member = { guildId: g, joinedAt: enteredAt - 1 };
  assert.deepEqual(sessionGuild(g, member, enteredAt), { guildId: g, skip: null });
  assert.deepEqual(sessionGuild(g, { ...member, guildId: g.toUpperCase() }, enteredAt), { guildId: g, skip: null });
  assert.deepEqual(sessionGuild(g, { ...member, joinedAt: enteredAt }, enteredAt), { guildId: g, skip: null }, "joined at the entry instant");
  // Joined mid-raid: no snapshot.
  assert.deepEqual(sessionGuild(null, member, enteredAt), { guildId: null, skip: "no_guild" });
  assert.deepEqual(sessionGuild(null, null, enteredAt), { guildId: null, skip: "no_guild" });
  // Left (or disbanded) mid-raid, or moved to another guild.
  assert.deepEqual(sessionGuild(g, null, enteredAt), { guildId: null, skip: "guild_changed" });
  assert.deepEqual(sessionGuild(g, { ...member, guildId: "6b4f6f1e-0000-4000-8000-000000000002" }, enteredAt), { guildId: null, skip: "guild_changed" });
  // Left and rejoined the SAME guild mid-raid: a new membership after the entry.
  assert.deepEqual(sessionGuild(g, { ...member, joinedAt: enteredAt + 1 }, enteredAt), { guildId: null, skip: "guild_changed" });
});

test("season P-6: boss points only when the killer extracts", () => {
  assert.deepEqual(exitBossPoints("extract", 2), { points: 2 * SEASON.BOSS_POINTS, skip: null });
  assert.deepEqual(exitBossPoints("extract", 0), { points: 0, skip: null });
  for (const exit of ["dead", "mia", "timeout"] as const) assert.deepEqual(exitBossPoints(exit, 1), { points: 0, skip: "not_extracted" });
  assert.deepEqual(exitBossPoints("dead", 0), { points: 0, skip: null }, "no boss, no reason");
  assert.equal(exitBossPoints("extract", 99).points, 16 * SEASON.BOSS_POINTS, "a malformed report is bounded");
  assert.equal(exitBossPoints("extract", Number.NaN).points, 0);
});

test("season P-8: verified daily needs an 8-min raid, the pass at entry and 24 h tenure", () => {
  const enteredAt = Date.UTC(2026, 9, 14, 12);
  const ok = { onMapMs: XP.MIN_ONMAP_MS, enteredAt, passAt: enteredAt - 1, joinedAt: enteredAt - SEASON.VERIFIED_MIN_TENURE_MS, guildToday: 0 };
  assert.equal(verifiedDailySkip(ok), null);
  assert.equal(verifiedDailySkip({ ...ok, passAt: enteredAt }), null, "pass granted at the entry instant counts");
  assert.equal(verifiedDailySkip({ ...ok, onMapMs: XP.MIN_ONMAP_MS - 1 }), "short_session");
  assert.equal(verifiedDailySkip({ ...ok, onMapMs: Number.NaN }), "short_session");
  assert.equal(verifiedDailySkip({ ...ok, passAt: null }), "verified_no_pass");
  assert.equal(verifiedDailySkip({ ...ok, passAt: enteredAt + 1 }), "verified_no_pass", "pass bought mid-raid");
  assert.equal(verifiedDailySkip({ ...ok, joinedAt: enteredAt - SEASON.VERIFIED_MIN_TENURE_MS + 1 }), "verified_tenure");
  assert.equal(verifiedDailySkip({ ...ok, guildToday: SEASON.VERIFIED_DAILY_MAX - 1 }), null);
  assert.equal(verifiedDailySkip({ ...ok, guildToday: SEASON.VERIFIED_DAILY_MAX }), "verified_guild_max");
});

test("season P-7: PvP counts on the killer's extract, once per victim a day, 10 a killer a day, victim guild ≥ 72 h and not ours", () => {
  const now = Date.UTC(2026, 9, 14, 12);
  const old = now - SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS;
  const ok = { killerExtracted: true, killerGuildId: "a", victimGuildId: "b", victimGuildFoundedAt: old, victimToday: 0, killerToday: 0, now };
  assert.equal(pvpKillSkip(ok), null);
  assert.equal(pvpKillSkip({ ...ok, killerExtracted: false }), "not_extracted");
  assert.equal(pvpKillSkip({ ...ok, killerExtracted: false, victimGuildId: null }), "not_extracted", "checked first, as in GS P-7");
  assert.equal(pvpKillSkip({ ...ok, victimGuildId: null }), "victim_guild");
  assert.equal(pvpKillSkip({ ...ok, victimGuildId: "A" }), "victim_guild", "own guild");
  assert.equal(pvpKillSkip({ ...ok, victimGuildFoundedAt: old + 1 }), "victim_guild", "guild younger than 72 h");
  assert.equal(pvpKillSkip({ ...ok, victimGuildFoundedAt: null }), "victim_guild", "guild gone");
  assert.equal(pvpKillSkip({ ...ok, victimToday: SEASON.PVP_VICTIM_DAILY_MAX }), "victim_daily");
  assert.equal(pvpKillSkip({ ...ok, killerToday: SEASON.PVP_KILLER_DAILY_MAX - 1 }), null);
  assert.equal(pvpKillSkip({ ...ok, killerToday: SEASON.PVP_KILLER_DAILY_MAX }), "killer_daily");
  assert.equal(SEASON.PVP_KILLER_DAILY_MAX, 10);
  assert.equal(SEASON.PVP_VICTIM_DAILY_MAX, 1);
});

test("season P-15: the board order is strict and total; ties explain their step", () => {
  const k = (points: number, foundedAt: number, guildId: string): SeasonBoardKey => ({ points, foundedAt, guildId });
  const rows = [k(50, 3, "c"), k(90, 9, "z"), k(50, 1, "b"), k(50, 1, "a"), k(0, 0, "y")];
  const sorted = [...rows].sort(seasonBoardCompare).map((r) => r.guildId);
  assert.deepEqual(sorted, ["z", "a", "b", "c", "y"]);
  // Strict: only a guild compares equal to itself; antisymmetric.
  for (const a of rows) {
    for (const b of rows) {
      const ab = seasonBoardCompare(a, b);
      assert.equal(ab === 0, a === b);
      assert.equal(Math.sign(ab) + Math.sign(seasonBoardCompare(b, a)), 0);
    }
  }
  assert.equal(seasonTieStep(rows[0]!, rows[1]!), null);
  assert.equal(seasonTieStep(rows[0]!, rows[2]!), "founded");
  assert.equal(seasonTieStep(rows[2]!, rows[3]!), "guild_id");
  // The labels are WP-2's (season-rules.ts TIE_STEP_LABEL) after "Tied on points — ranked by ".
  assert.deepEqual(SEASON_TIE_LABEL, { founded: "Tied on points — ranked by guild age", guild_id: "Tied on points — ranked by guild id" });
});

test("season §1: preseason points are season s0; v0 limits equal the rules book's numbers", () => {
  assert.equal(SEASON.PRESEASON_ID, "s0");
  // The same values as season-rules.ts SEASON_RULES (WP-2) until WP-11 removes these copies.
  assert.equal(SEASON.VERIFIED_DAILY_MAX, 20);
  assert.equal(SEASON.VERIFIED_MIN_TENURE_MS, 24 * 3600_000);
  assert.equal(SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS, 72 * 3600_000);
  assert.equal(SEASON.S1_LENGTH_DAYS, 100);
});

test("season: the preseason note is GS §1's text", () => {
  assert.equal(
    PRESEASON_NOTE,
    "Preseason — points reset when the hex world launches; Season 1 runs 100 days from launch. Your pass stays valid for Season 1.",
  );
});

test("season v0 copies equal WP-2's rules book (one number, one value until WP-11 moves the callers)", async () => {
  const { SEASON_RULES, TIE_STEP_LABEL, guildWeek, preseasonBannerLabel } = await import("./season-rules.js");
  assert.equal(SEASON.VERIFIED_DAILY_MAX, SEASON_RULES.VERIFIED_DAILY_MAX);
  assert.equal(SEASON.VERIFIED_MIN_TENURE_MS, SEASON_RULES.VERIFIED_TENURE_MS);
  assert.equal(SEASON.PVP_KILLER_DAILY_MAX, SEASON_RULES.PVP.KILLER_DAILY);
  assert.equal(SEASON.PVP_VICTIM_DAILY_MAX, SEASON_RULES.PVP.VICTIM_DAILY);
  assert.equal(SEASON.PVP_VICTIM_GUILD_MIN_AGE_MS, SEASON_RULES.PVP.VICTIM_GUILD_MIN_AGE_MS);
  assert.equal(SEASON.S1_LENGTH_DAYS, SEASON_RULES.LENGTH_DAYS);
  assert.equal(SEASON.KNEE_K, SEASON_RULES.KNEE_K);
  assert.equal(SEASON.KNEE_RATE, SEASON_RULES.KNEE_RATE);
  for (let s = 0; s < 3 * SEASON.KNEE_K; s += 113) assert.equal(preseasonWeekScore(s), guildWeek(s), `S = ${s}`);
  for (const step of ["founded", "guild_id"] as const) {
    assert.equal(SEASON_TIE_LABEL[step], `Tied on points — ranked by ${TIE_STEP_LABEL[step]}`);
  }
  assert.equal(PRESEASON_NOTE, preseasonBannerLabel("Season 1"));
});
