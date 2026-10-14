import { test } from "node:test";
import assert from "node:assert/strict";
import * as shared from "./index.js";
import { PRESEASON_NOTE, SEASON, seasonDay, seasonWeek } from "./season.js";
import { SEASON_RULES, TIE_STEP_LABEL, ZERO_REASONS, ZERO_REASON_LABEL, ZERO_REASON_RULE, extractPoints, preseasonBannerLabel, tieLabel } from "./season-rules.js";

test("season: weeks turn on Monday 00:00 UTC (the preseason s0 starts on a Monday), days at 00:00 UTC", () => {
  assert.equal(seasonWeek(Date.UTC(2026, 9, 12, 0, 0, 0)), "2026-10-12");
  assert.equal(seasonWeek(Date.UTC(2026, 9, 18, 23, 59, 59)), "2026-10-12");
  assert.equal(seasonWeek(Date.UTC(2026, 9, 19)), "2026-10-19");
  assert.equal(seasonDay(Date.UTC(2026, 9, 14, 23, 59)), "2026-10-14");
});

test("season: the pass price is Vlad's number; the board size is the rules book's", () => {
  assert.equal(SEASON.PASS_USD_CENTS, 500);
  assert.equal(SEASON.LEADERBOARD_SIZE, SEASON_RULES.BOARD.TOP);
});

test("season: the preseason note is GS §1's text, built by the rules book", () => {
  assert.equal(
    PRESEASON_NOTE,
    "Preseason — points reset when the hex world launches; Season 1 runs 100 days from launch. Your pass stays valid for Season 1.",
  );
  assert.equal(PRESEASON_NOTE, preseasonBannerLabel("Season 1"));
});

test("season (WP-11): the v0 copies are gone — one number, one place (the rules book)", () => {
  const root = shared as unknown as Record<string, unknown>;
  for (const name of [
    "SEASON_KNEE_RATE_BPS", "preseasonWeekScore", "isBonusSource", "sessionGuild", "exitBossPoints", "verifiedDailySkip",
    "pvpKillSkip", "seasonBoardCompare", "seasonTieStep", "SEASON_POINT_SOURCES",
  ]) {
    assert.equal(root[name], undefined, `${name} must not be exported any more`);
  }
  for (const key of [
    "VERIFIED_DAILY_MAX", "VERIFIED_MIN_TENURE_MS", "PVP_KILLER_DAILY_MAX", "PVP_VICTIM_DAILY_MAX", "PVP_VICTIM_GUILD_MIN_AGE_MS",
    "KNEE_K", "KNEE_RATE", "PRESEASON_ID", "EXTRACT_POINTS", "BOSS_POINTS", "PVP_POINTS", "VERIFIED_DAILY_POINTS",
  ]) {
    assert.ok(!(key in SEASON), `SEASON.${key} must not exist (SEASON_RULES holds it)`);
  }
  // Deprecated aliases for the WP-1 / WP-15 UI files WP-11 does not edit (plan §0.3, decision 187): they read the
  // book, they are not copies. WP-15 drops them with its rewrite of those files.
  assert.equal(SEASON.S1_LENGTH_DAYS, SEASON_RULES.LENGTH_DAYS);
  const labels = root.SEASON_TIE_LABEL as Record<string, string>;
  assert.deepEqual(Object.keys(labels).sort(), Object.keys(TIE_STEP_LABEL).sort());
  for (const step of Object.keys(TIE_STEP_LABEL) as Array<keyof typeof TIE_STEP_LABEL>) assert.equal(labels[step], tieLabel(step));
  // The package root's extractPoints is the rules book's (v1), the WP-2 alias the same function.
  assert.equal(shared.extractPoints, extractPoints);
  assert.equal(shared.extractPointsV1, extractPoints);
});

test("season P-15: the tie hint is built from TIE_STEP_LABEL (the v0 texts are unchanged)", () => {
  assert.equal(tieLabel("founded"), "Tied on points — ranked by guild age");
  assert.equal(tieLabel("guild_id"), "Tied on points — ranked by guild id");
  for (const step of Object.keys(TIE_STEP_LABEL) as Array<keyof typeof TIE_STEP_LABEL>) {
    assert.equal(tieLabel(step), `Tied on points — ranked by ${TIE_STEP_LABEL[step]}`);
  }
});

test("season (WP-11): the zero reasons of the engine have a label and a rule (P-10 row cap, §8.4 sanction)", () => {
  for (const r of ZERO_REASONS) {
    assert.ok(ZERO_REASON_LABEL[r].length > 0, r);
    assert.ok(ZERO_REASON_RULE[r].length > 0, r);
  }
  assert.equal(ZERO_REASON_RULE.row_cap, "P-10");
  assert.equal(ZERO_REASON_RULE.sanctioned, "§8.4");
  assert.equal(ZERO_REASON_RULE.account_week_max, "P-11");
});
