/**
 * Player analytics (migration 027): the pure math of /admin «Обзор», /admin/retention, /admin/funnel
 * (cohorts, curve, funnel, KPIs), the person mapping, platform detection, the throttle and the
 * backfill plan; then the writers and the admin queries against the isolated `extract_test` database
 * (see lib/inventory/test-db.ts; skipped with SKIP_DB_TESTS=1).
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/admin/player-metrics.test.ts
 */
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { planBackfill, reportBackfill, type BackfillSources } from "../analytics/backfill";
import { cleanVisit, detectPlatform, isBotUserAgent, parseVisitorId } from "../analytics/platform";
import { WriteThrottle } from "../analytics/throttle";
import { writeActivity, writeFunnel, writeMapJoin, writeRaidEnd, writeSession, writeVisit } from "../analytics/track";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import {
  addDays,
  buildCohortRows,
  buildFunnel,
  deltaOf,
  dnRetention,
  mondayOf,
  observable,
  overviewKpis,
  retentionCurve,
  type CohortInput,
  type PeriodAggregates,
} from "./cohorts";
import { resolvePersons } from "./person";
import { adminFunnel, adminOverview, adminRetention, parseKind, parseMode, parsePlatform } from "./player-metrics";

const DAY = 86_400_000;
const T0 = Date.parse("2026-10-01T10:00:00Z");

// --------------------------------------------------------------------------------------- dates

describe("UTC day keys", () => {
  test("addDays / mondayOf cross months and weeks", () => {
    assert.equal(addDays("2026-09-30", 1), "2026-10-01");
    assert.equal(addDays("2026-10-01", -1), "2026-09-30");
    assert.equal(mondayOf("2026-10-13"), "2026-10-12"); // Tuesday
    assert.equal(mondayOf("2026-10-12"), "2026-10-12"); // Monday
    assert.equal(mondayOf("2026-10-18"), "2026-10-12"); // Sunday
  });
});

// ------------------------------------------------------------------------------------- cohorts

describe("cohort table", () => {
  const input: CohortInput = {
    mode: "day",
    today: "2026-10-05",
    maxOffset: 3,
    cohorts: [
      { cohort: "2026-10-01", size: 10 },
      { cohort: "2026-10-04", size: 4 },
      { cohort: "2026-10-05", size: 0 },
    ],
    cells: [
      { cohort: "2026-10-01", offset: 0, n: 10 },
      { cohort: "2026-10-01", offset: 1, n: 4 },
      { cohort: "2026-10-01", offset: 3, n: 2 },
      { cohort: "2026-10-04", offset: 0, n: 4 },
      { cohort: "2026-10-04", offset: 1, n: 1 },
      { cohort: "2026-10-04", offset: 9, n: 99 }, // beyond maxOffset: ignored
    ],
  };

  test("rows newest first, shares, future cells null, empty cohorts dropped", () => {
    const rows = buildCohortRows(input);
    assert.deepEqual(
      rows.map((r) => r.cohort),
      ["2026-10-04", "2026-10-01"],
    );
    assert.deepEqual(rows[1]!.cells, [1, 0.4, 0, 0.2]);
    // 10-04 + 2 days = 10-06 > today
    assert.deepEqual(rows[0]!.cells, [1, 0.25, null, null]);
  });

  test("curve weights only the cohorts observable at each offset", () => {
    const c = retentionCurve(input);
    assert.deepEqual(
      c.map((p) => [p.offset, p.base, p.rate]),
      [
        [0, 14, 1],
        [1, 14, 5 / 14],
        [2, 10, 0],
        [3, 10, 0.2],
      ],
    );
  });

  test("week mode: an offset is observable once its week has started", () => {
    assert.equal(observable("week", "2026-10-05", 1, "2026-10-12"), true);
    assert.equal(observable("week", "2026-10-05", 2, "2026-10-12"), false);
    assert.equal(observable("day", "2026-10-05", 7, "2026-10-12"), true);
    assert.equal(observable("day", "2026-10-05", 8, "2026-10-12"), false);
  });

  test("Dn counts only cohorts whose day n is complete", () => {
    const people = [
      { firstDay: "2026-10-01", days: new Set(["2026-10-01", "2026-10-02"]) },
      { firstDay: "2026-10-01", days: new Set(["2026-10-01", "2026-10-08"]) },
      { firstDay: "2026-10-04", days: new Set(["2026-10-04", "2026-10-05"]) }, // 10-05 is "today": out
    ];
    assert.deepEqual(dnRetention(people, 1, "2026-10-04"), { cohort: 2, back: 1, rate: 0.5 });
    assert.deepEqual(dnRetention(people, 7, "2026-10-08"), { cohort: 2, back: 1, rate: 0.5 });
    assert.deepEqual(dnRetention(people, 30, "2026-10-08"), { cohort: 0, back: 0, rate: null });
  });
});

// -------------------------------------------------------------------------------------- funnel

describe("funnel", () => {
  const at = (d: number, h = 0) => T0 + d * DAY + h * 3_600_000;
  const rows = [
    // a web visitor who went all the way to a second raid
    { person: "a", platform: "web" as const, step: "landing_view" as const, at: at(0) },
    { person: "a", platform: "web" as const, step: "play_click" as const, at: at(0, 1) },
    { person: "a", platform: "web" as const, step: "session" as const, at: at(0, 1) },
    { person: "a", platform: "web" as const, step: "map_join" as const, at: at(0, 2) },
    { person: "a", platform: "web" as const, step: "second_raid" as const, at: at(3) }, // later: still counts
    // a landing bounce
    { person: "b", platform: "web" as const, step: "landing_view" as const, at: at(1) },
    // an iDos player: no landing steps
    { person: "c", platform: "idos" as const, step: "session" as const, at: at(1) },
    { person: "c", platform: "idos" as const, step: "map_join" as const, at: at(1) },
    // started before the period: out entirely
    { person: "d", platform: "web" as const, step: "landing_view" as const, at: at(-5) },
    { person: "d", platform: "web" as const, step: "session" as const, at: at(1) },
  ];

  test("people of the period, each step once, by platform, step conversion", () => {
    const f = buildFunnel(rows, T0 - 3_600_000, T0 + 2 * DAY);
    assert.equal(f.people, 3);
    const s = Object.fromEntries(f.steps.map((x) => [x.step, x]));
    assert.equal(s.landing_view!.total, 2);
    assert.equal(s.landing_view!.conv, null);
    assert.equal(s.play_click!.total, 1);
    assert.equal(s.play_click!.conv, 0.5);
    assert.equal(s.session!.total, 2); // exceeds play_click: iDos starts here
    assert.equal(s.session!.byPlatform.idos, 1);
    assert.equal(s.session!.byPlatform.web, 1);
    assert.equal(s.map_join!.conv, 1);
    assert.equal(s.second_raid!.total, 1);
    assert.equal(s.registered!.total, 0);
    assert.equal(s.returned_d1!.conv, null); // previous step empty
    assert.equal(s.map_join!.convByPlatform.apk, null);
  });
});

// ------------------------------------------------------------------------------------ overview

describe("overview KPIs", () => {
  const agg = (o: Partial<PeriodAggregates>): PeriodAggregates => ({
    dauSum: 0,
    days: 7,
    active: 0,
    activeAccounts: 0,
    wau: 0,
    mau: 0,
    newPeople: 0,
    newAccounts: 0,
    newGuests: 0,
    newGuestsConverted: 0,
    d1: { cohort: 0, back: 0 },
    d7: { cohort: 0, back: 0 },
    d30: { cohort: 0, back: 0 },
    raids: 0,
    exits: 0,
    onMapMs: 0,
    ...o,
  });

  test("averages, shares and empty bases", () => {
    const k = Object.fromEntries(
      overviewKpis(
        agg({ dauSum: 35, active: 20, activeAccounts: 5, d1: { cohort: 10, back: 3 }, raids: 70, exits: 50, onMapMs: 50 * 300_000, newGuests: 8, newGuestsConverted: 2 }),
        agg({ dauSum: 14 }),
        7,
      ).map((x) => [x.id, x]),
    );
    assert.equal(k.dau!.value, 5);
    assert.equal(k.dau!.prev, 2);
    assert.equal(k.accounts_share!.value, 0.25);
    assert.equal(k.d1!.value, 0.3);
    assert.equal(k.d7!.value, null);
    assert.equal(k.raids_per_dau!.value, 2);
    assert.equal(k.on_map_raid!.value, 300_000);
    assert.equal(k.on_map_day!.value, (50 * 300_000) / 35);
    assert.equal(k.conversion!.value, 0.25);
    assert.equal(k.conversion!.prev, null);
    assert.equal(deltaOf(5, 2), 1.5);
    assert.equal(deltaOf(5, 0), null);
    assert.equal(deltaOf(null, 2), null);
  });

  test("query params", () => {
    assert.equal(parseMode("week"), "week");
    assert.equal(parseMode("x"), "day");
    assert.equal(parsePlatform("seeker"), "seeker");
    assert.equal(parsePlatform("ios"), null);
    assert.equal(parseKind("guest"), "guest");
    assert.equal(parseKind(undefined), "all");
  });
});

// -------------------------------------------------------------------------------------- person

describe("person mapping (TS mirror of PERSON_MAP_CTES)", () => {
  test("merge chains, guest origins, cycles, unknown actors", () => {
    const of = resolvePersons([
      { id: "A", mergedInto: null, guestOrigin: "G1" },
      { id: "B", mergedInto: "A", guestOrigin: "G2" },
      { id: "C", mergedInto: "B", guestOrigin: null },
      { id: "X", mergedInto: "Y", guestOrigin: "G3" },
      { id: "Y", mergedInto: "X", guestOrigin: null },
    ]);
    assert.equal(of("a"), "a");
    assert.equal(of("C"), "a");
    assert.equal(of("G1"), "a");
    assert.equal(of("G2"), "a");
    assert.equal(of("G9"), "g9");
    assert.equal(of("X"), "x"); // a cycle stays itself
    assert.equal(of("G3"), "g3");
  });
});

// ------------------------------------------------------------------------------------ platform

describe("platform detection", () => {
  const chrome = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36";
  test("idos, seeker, apk, web", () => {
    assert.equal(detectPlatform({ userAgent: chrome, authorization: "Bearer abc" }), "idos");
    assert.equal(detectPlatform({ userAgent: chrome, origin: "https://8yechsd4.idos.games" }), "idos");
    assert.equal(detectPlatform({ userAgent: chrome, referer: "https://www.idosgames.com/game/x" }), "idos");
    assert.equal(detectPlatform({ userAgent: "Mozilla/5.0 (Linux; Android 15; Seeker Build/AP3A; wv) Chrome/129 Mobile Safari/537.36" }), "seeker");
    assert.equal(detectPlatform({ userAgent: chrome, hint: "seeker" }), "seeker");
    assert.equal(detectPlatform({ userAgent: `${chrome} Solana Mobile Web Shell` }), "apk");
    assert.equal(detectPlatform({ userAgent: chrome, hint: "apk" }), "apk");
    assert.equal(detectPlatform({ userAgent: chrome, hint: "web" }), "web");
    assert.equal(detectPlatform({ userAgent: chrome, hint: "bogus", origin: "https://spoils.gg" }), "web");
  });

  test("bots", () => {
    assert.equal(isBotUserAgent("Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"), true);
    assert.equal(isBotUserAgent("curl/8.4.0"), true);
    assert.equal(isBotUserAgent(""), true);
    assert.equal(isBotUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0"), true);
    assert.equal(isBotUserAgent("Mozilla/5.0 (Linux; Android 9; CUBOT X20) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36"), false);
    assert.equal(isBotUserAgent(chrome), false);
  });

  test("beacon body: own referrer dropped, path without query, caps", () => {
    const v = cleanVisit({ step: "landing_view", ref: "https://spoils.gg/news", path: "/?utm_source=x", utm_source: "x".repeat(100) }, ["spoils.gg"]);
    assert.equal(v.step, "landing_view");
    assert.equal(v.referrerHost, null);
    assert.equal(v.landingPath, "/");
    assert.equal(v.utmSource!.length, 64);
    const w = cleanVisit({ step: "hack", ref: "https://t.co/abc", path: "javascript:1" }, ["spoils.gg"]);
    assert.equal(w.step, null);
    assert.equal(w.referrerHost, "t.co");
    assert.equal(w.landingPath, null);
    assert.equal(parseVisitorId("not-a-uuid"), null);
  });

  test("throttle: once per window per key", () => {
    const t = new WriteThrottle(1000, 3);
    assert.equal(t.take("a", 0), true);
    assert.equal(t.take("a", 500), false);
    assert.equal(t.take("b", 500), true);
    assert.equal(t.take("a", 1000), true);
    for (const k of ["c", "d", "e"]) t.take(k, 1100);
    assert.ok(t.size <= 3);
  });
});

// ------------------------------------------------------------------------------------- backfill

describe("backfill plan", () => {
  const acc = "00000000-0000-4000-8000-0000000000a1";
  const guest = "00000000-0000-4000-8000-0000000000b1";
  const idos = "00000000-0000-4000-8000-0000000000c1";
  const admin = "00000000-0000-4000-8000-0000000000d1";
  const s: BackfillSources = {
    users: [
      { id: acc, mergedInto: null, guestOrigin: guest, createdAt: T0 + DAY, idos: false, seeker: false, staff: false },
      { id: idos, mergedInto: null, guestOrigin: null, createdAt: T0, idos: true, seeker: false, staff: false },
      { id: admin, mergedInto: null, guestOrigin: null, createdAt: T0, idos: false, seeker: false, staff: true },
    ],
    entries: [
      { userId: guest, guest: true, at: T0 },
      { userId: acc, guest: false, at: T0 + DAY + 60_000 },
      { userId: idos, guest: false, at: T0 + 1000 },
      { userId: idos, guest: false, at: T0 + 2000 },
      { userId: admin, guest: false, at: T0 + 1000 },
    ],
    exits: [
      { userId: guest, guest: true, at: T0 + 600_000, exit: "extract" },
      { userId: idos, guest: false, at: T0 + 1500, exit: "dead" },
    ],
    excluded: [],
  };
  const plan = planBackfill(s);

  test("activity per actor and day, origin once, sources", () => {
    const g = plan.activity.filter((a) => a.actorId === guest);
    assert.equal(g.length, 1);
    assert.equal(g[0]!.hits, 2);
    assert.equal(g[0]!.guest, true);
    assert.equal(g[0]!.source, "web");
    assert.equal(plan.origins.find((o) => o.actorId === idos)!.source, "idos");
    assert.equal(plan.origins.find((o) => o.actorId === acc)!.firstAt, T0 + DAY);
  });

  test("funnel steps: second_raid from the guest's entry, first extract, registered", () => {
    const steps = (id: string) => plan.funnel.filter((f) => f.subjectId === id).map((f) => f.step).sort();
    assert.deepEqual(steps(guest), ["first_extract", "first_raid_end", "map_join", "session"]);
    assert.deepEqual(steps(acc), ["map_join", "registered", "second_raid", "session"]);
    assert.deepEqual(steps(idos), ["first_raid_end", "map_join", "registered", "second_raid", "session"]);
  });

  test("report: persons, staff out, D1 from the guest → account", () => {
    const r = reportBackfill(s, plan, T0 + 10 * DAY);
    assert.equal(r.people, 2); // acc (+ its guest) and idos; the admin is out
    assert.equal(r.accounts, 2);
    assert.equal(r.byPlatform.web, 1);
    assert.equal(r.byPlatform.idos, 1);
    assert.deepEqual(r.d1, { cohort: 2, back: 1, rate: 0.5 });
    assert.equal(r.funnel.find((f) => f.step === "returned_d1")!.people, 1);
    assert.equal(r.funnel.find((f) => f.step === "second_raid")!.people, 2);
  });

  test("idempotent: the same plan twice", () => {
    assert.deepEqual(planBackfill(s), plan);
  });
});

// ----------------------------------------------------------------------------------------- DB

const skipDb = process.env.SKIP_DB_TESTS === "1";

describe("writers and admin queries (DB)", { skip: skipDb }, () => {
  const { db, pool } = openTestDb();
  before(() => lockTestDb(pool));
  after(() => closeTestDb(pool));
  beforeEach(async () => {
    await resetDb(db);
    await db.execute(sql`truncate table activity_days, visitors, player_origin, funnel_events, analytics_exclude`);
  });

  const now = new Date("2026-10-13T12:00:00Z");
  const clock = { now, worldNowMs: now.getTime() };
  const daysAgo = (n: number, h = 12) => new Date(Date.parse("2026-10-13T00:00:00Z") - n * DAY + h * 3_600_000);

  test("visitor → guest → account is one person through the whole funnel", async () => {
    const visitor = randomUUID();
    const guest = randomUUID();
    await writeVisit(db, { visitorId: visitor, platform: "web", now: daysAgo(3, 9), visit: { step: "landing_view", referrerHost: "t.co", utmSource: "x", utmMedium: null, utmCampaign: null, landingPath: "/" } });
    await writeVisit(db, { visitorId: visitor, platform: "web", now: daysAgo(3, 9), visit: { step: "play_click", referrerHost: null, utmSource: null, utmMedium: null, utmCampaign: null, landingPath: "/" } });
    await writeSession(db, { userId: guest, guest: true, platform: "web", visitorId: visitor, registered: false, now: daysAgo(3, 10) });
    await writeActivity(db, { userId: guest, guest: true, platform: "web", visitorId: visitor, now: daysAgo(3, 10) });
    await writeActivity(db, { userId: guest, guest: true, platform: "web", visitorId: visitor, now: daysAgo(3, 11) });
    await writeMapJoin(db, guest, "web", daysAgo(3, 11));
    await writeRaidEnd(db, guest, "extract", daysAgo(3, 11));
    const acc = await makeUser(db);
    await db.execute(sql`update users set guest_origin = ${guest}::uuid where id = ${acc}::uuid`);
    await writeSession(db, { userId: acc, guest: false, platform: "web", visitorId: visitor, registered: true, now: daysAgo(2) });
    await writeActivity(db, { userId: acc, guest: false, platform: "web", visitorId: visitor, now: daysAgo(2) });
    await writeMapJoin(db, acc, "web", daysAgo(2));
    // a second write the same day is one row, hits 2
    const a = await db.execute<{ hits: number }>(sql`select hits from activity_days where actor_id = ${guest}::uuid`);
    assert.equal(a.rows[0]!.hits, 2);
    const o = await db.execute<{ referrer_host: string; utm_source: string }>(sql`select referrer_host, utm_source from player_origin where actor_id = ${guest}::uuid`);
    assert.deepEqual(o.rows[0], { referrer_host: "t.co", utm_source: "x" });

    const f = await adminFunnel(db, { days: 7, includeInternal: false }, clock);
    assert.equal(f.people, 1);
    const s = Object.fromEntries(f.steps.map((x) => [x.step, x.total]));
    assert.deepEqual(s, {
      landing_view: 1,
      play_click: 1,
      session: 1,
      map_join: 1,
      first_raid_end: 1,
      first_extract: 1,
      second_raid: 1,
      registered: 1,
      returned_d1: 1,
    });

    const ov = await adminOverview(db, { days: 7, includeInternal: false }, clock);
    const k = Object.fromEntries(ov.kpis.map((x) => [x.id, x]));
    assert.equal(k.active!.value, 1);
    assert.equal(k.new!.value, 1);
    assert.equal(k.d1!.value, 1);
    assert.equal(k.conversion!.value, 1);
    assert.equal(ov.series.find((d) => d.day === "2026-10-10")!.dau, 1);
    assert.equal(ov.series.find((d) => d.day === "2026-10-11")!.accounts, 1);

    const rt = await adminRetention(db, { mode: "day", days: 7, platform: null, kind: "all", includeInternal: false }, clock);
    assert.equal(rt.rows.length, 1);
    assert.deepEqual(rt.rows[0]!.cells.slice(0, 4), [1, 1, 0, 0]);
    const rtIdos = await adminRetention(db, { mode: "week", days: 7, platform: "idos", kind: "all", includeInternal: false }, clock);
    assert.equal(rtIdos.rows.length, 0);
  });

  test("our own traffic is out by default and in with the switch", async () => {
    const admin = await makeUser(db);
    await db.execute(sql`update users set role = 'admin' where id = ${admin}::uuid`);
    const qa = randomUUID();
    await db.execute(sql`insert into analytics_exclude (actor_id, note) values (${qa}::uuid, 'qa')`);
    const player = randomUUID();
    for (const id of [admin, qa, player]) {
      await writeActivity(db, { userId: id, guest: id !== admin, platform: "apk", visitorId: null, now: daysAgo(1) });
      await writeFunnel(db, id, ["session"], "apk", daysAgo(1));
    }
    const out = await adminOverview(db, { days: 7, includeInternal: false }, clock);
    const inc = await adminOverview(db, { days: 7, includeInternal: true }, clock);
    assert.equal(out.kpis.find((x) => x.id === "active")!.value, 1);
    assert.equal(inc.kpis.find((x) => x.id === "active")!.value, 3);
    const f = await adminFunnel(db, { days: 7, includeInternal: false }, clock);
    assert.equal(f.steps.find((x) => x.step === "session")!.byPlatform.apk, 1);
  });
});
