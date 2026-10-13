import { test } from "node:test";
import assert from "node:assert/strict";
import { XP } from "./economy.js";
import { SEASON, capPoints, cappedSource, extractPoints, seasonDay, seasonWeek } from "./season.js";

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

test("season: weekly cap credits only the room left", () => {
  assert.equal(capPoints(30, 0, 100), 30);
  assert.equal(capPoints(30, 90, 100), 10);
  assert.equal(capPoints(30, 100, 100), 0);
  assert.equal(capPoints(30, 150, 100), 0);
  assert.equal(capPoints(-5, 0, 100), 0);
  assert.equal(capPoints(10, 0), 10);
  assert.ok(cappedSource("extract") && cappedSource("boss") && cappedSource("pvp"));
  assert.equal(cappedSource("verified_daily"), false);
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
