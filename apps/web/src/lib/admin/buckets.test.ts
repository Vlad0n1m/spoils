/**
 * Pure helpers of /admin/gameplay, /admin/players, /admin/feedback and the period switch (no DB).
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/admin/buckets.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  NPC_KILL_BUCKETS,
  ON_MAP_BUCKETS,
  bucketize,
  calendarWeeks,
  extractRateByLevel,
  heatGrid,
  killerGroup,
  levelBand,
  shortWallet,
  tallySurvey,
} from "./buckets";
import { spoilsReason } from "./economy";
import { fillDays, parsePeriod, periodQuery } from "./period";
import { parsePlayerQuery } from "./players";

describe("bucketize", () => {
  test("on-map time lands in the right bucket, edges go up", () => {
    const out = bucketize(ON_MAP_BUCKETS, [
      { v: 0, n: 1 },
      { v: 29_999, n: 1 },
      { v: 30_000, n: 2 },
      { v: 119_999, n: 1 },
      { v: 120_000, n: 1 },
      { v: 3_600_000, n: 4 },
      { v: -5, n: 1 },
    ]);
    assert.deepEqual(
      out.map((b) => b.value),
      [3, 2, 1, 1, 0, 0, 4],
    );
    assert.equal(out[0]!.label, "< 30 с");
  });

  test("NPC kill buckets", () => {
    const out = bucketize(NPC_KILL_BUCKETS, [
      { v: 0, n: 5 },
      { v: 1, n: 1 },
      { v: 4, n: 2 },
      { v: 10, n: 1 },
      { v: 11, n: 3 },
    ]);
    assert.deepEqual(
      out.map((b) => b.value),
      [5, 1, 0, 2, 1, 3],
    );
  });
});

describe("heatGrid", () => {
  test("isodow 1..7 × hour 0..23, out-of-range rows dropped, repeats summed", () => {
    const g = heatGrid([
      { dow: 1, hour: 0, n: 2 },
      { dow: 1, hour: 0, n: 3 },
      { dow: 7, hour: 23, n: 1 },
      { dow: 0, hour: 5, n: 9 },
      { dow: 3, hour: 24, n: 9 },
    ]);
    assert.equal(g.length, 7);
    assert.ok(g.every((r) => r.length === 24));
    assert.equal(g[0]![0], 5);
    assert.equal(g[6]![23], 1);
    assert.equal(
      g.flat().reduce((a, b) => a + b, 0),
      6,
    );
  });
});

describe("killers and levels", () => {
  test("killerGroup from NPC_ROLE", () => {
    assert.equal(killerGroup("3", "Marauder"), "marauder");
    assert.equal(killerGroup(1, "Warden"), "boss");
    assert.equal(killerGroup(2, "Guard"), "guard");
    assert.equal(killerGroup("0", "hngh"), "human");
    assert.equal(killerGroup(null, null), "unknown");
    assert.equal(killerGroup(0, ""), "unknown");
    assert.equal(killerGroup(9, "x"), "unknown");
  });

  test("levelBand and extract rate by level", () => {
    assert.equal(levelBand(0), "гость (0)");
    assert.equal(levelBand(3), "3");
    assert.equal(levelBand(5), "4–5");
    assert.equal(levelBand(20), "15+");
    const rows = extractRateByLevel([
      { level: 1, exit: "extract", n: 1 },
      { level: 1, exit: "dead", n: 3 },
      { level: 0, exit: "mia", n: 2 },
      { level: 7, exit: "timeout", n: 1 },
    ]);
    assert.deepEqual(
      rows.map((r) => r.band),
      ["гость (0)", "1", "6–9"],
    );
    assert.equal(rows[1]!.rate, 0.25);
    assert.equal(rows[2]!.mia, 1);
  });
});

describe("players helpers", () => {
  test("shortWallet hides the middle", () => {
    assert.equal(shortWallet("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"), "7xKX…gAsU");
    assert.equal(shortWallet(null), null);
  });

  test("calendarWeeks: Monday-based columns, cells outside the range are null", () => {
    // 2026-10-07 is a Wednesday, 2026-10-13 a Tuesday.
    const w = calendarWeeks("2026-10-07", "2026-10-13", new Map([["2026-10-08", 3]]));
    assert.equal(w.length, 2);
    assert.equal(w[0]![0], null); // Mon 05.10
    assert.equal(w[0]![1], null); // Tue 06.10
    assert.deepEqual(w[0]![2], { day: "2026-10-07", n: 0 });
    assert.deepEqual(w[0]![3], { day: "2026-10-08", n: 3 });
    assert.deepEqual(w[1]![1], { day: "2026-10-13", n: 0 });
    assert.equal(w[1]![2], null);
    assert.deepEqual(calendarWeeks("2026-10-13", "2026-10-01", new Map()), []);
  });

  test("parsePlayerQuery falls back to the defaults", () => {
    assert.deepEqual(parsePlayerQuery({ q: "  Bob ", kind: "nope", sort: "level", page: "-2" }), {
      q: "Bob",
      kind: "all",
      sort: "level",
      page: 1,
      internal: false,
    });
    assert.equal(parsePlayerQuery(new URLSearchParams("kind=guests&page=3&internal=1")).page, 3);
  });
});

describe("period", () => {
  test("parsePeriod: 7 by default, UTC days, today last", () => {
    const now = Date.parse("2026-10-13T17:00:00Z");
    const p = parsePeriod({ days: "30", internal: "1" }, now);
    assert.equal(p.days, 30);
    assert.equal(p.internal, true);
    assert.equal(p.dayKeys.length, 30);
    assert.equal(p.dayKeys.at(-1), "2026-10-13");
    assert.equal(p.dayKeys[0], "2026-09-14");
    assert.equal(p.sinceMs, Date.parse("2026-09-14T00:00:00Z"));
    const d = parsePeriod({ days: "12" }, now);
    assert.equal(d.days, 7);
    assert.equal(d.internal, false);
  });

  test("periodQuery and fillDays", () => {
    assert.equal(periodQuery(7, false), "");
    assert.equal(periodQuery(90, true), "?days=90&internal=1");
    assert.deepEqual(fillDays(["a", "b", "c"], [{ day: "c", v: 2 }, { day: "a", v: 1 }, { day: "c", v: 1 }, { day: "z", v: 9 }]), [1, 0, 3]);
  });
});

describe("feedback and economy helpers", () => {
  test("tallySurvey counts known choices, free text as answered", () => {
    const qs = [
      { id: "fun", text: "Fun?", choices: ["1", "2"] },
      { id: "note", text: "Note", choices: [] },
    ];
    const t = tallySurvey(qs, [{ fun: "1", note: "hi" }, { fun: "2" }, { fun: "9", note: " " }, {}]);
    assert.deepEqual(t[0]!.choices, [
      { choice: "1", n: 1 },
      { choice: "2", n: 1 },
    ]);
    assert.equal(t[0]!.answered, 2);
    assert.equal(t[1]!.answered, 1);
  });

  test("spoilsReason", () => {
    assert.equal(spoilsReason(2, "2026-10-10:2:u"), "daily:2");
    assert.equal(spoilsReason(0, "social:social_x_follow:u"), "social:social_x_follow");
  });
});
