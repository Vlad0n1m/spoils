/**
 * Leaderboards and the season UI (WP-15, docs/HEX_WORLD_PLAN.md; docs/GUILD_SEASON_RULES.md §6, §7.1 Z-1, §7.6;
 * docs/HEX_WORLD.md §12.6) against the isolated test database (inventory/test-db.ts; schema from db:push). The plan's
 * tests and the package's own:
 *   - the board DTO's open maps: every `bySource` / `notCounted` key gets a line, a key this client does not know too;
 *   - the pass window always shows `Your prize share counts points from the day you get the pass.` (no T−28 cut-off);
 *   - /season/rules shows the sha256 that `node scripts/rules-digest.mjs` prints for «season»;
 *   - the players' season board (GS §6.2): counted points, compensations in, rows under review out, staff and guests
 *     unranked, `My guild`, ties share a rank;
 *   - GET /api/season/board/me: this week by source (raw and counted), the season total, the pass;
 *   - the public journals of /season: the world's open level and the events per server read their tables when they
 *     exist and answer `available: false` before (034 / 036 come with WP-7 / WP-10);
 *   - the season UI files wire what the specs ask (Guilds and Season tabs, the v1 board on /season, the
 *     Contribution tab, the Official Season Rules links);
 *   - B-7 (from WP-12): every board row, the daily standings and the players' board carry the guild's tag colour and
 *     frame (guildLooks, one read a page) and draw it with GuildTag; the day's snapshot puts its top 10 on record
 *     (guild_top10_marks, M-6);
 *   - the own guild row on the week tabs (board/me `weeks`), the journal rows' detail (GS §9.5: tier, leg, reference,
 *     victim guild, donation units × w), the /season/rules lines P-9 / P-10 and the terms' appeal contact;
 *   - the week digests' totals per guild on /season (GS §8.7), the P-4 points per unit by resource weight on
 *     /season/rules (GS §2.5), the members' contributions in board/me (`members`, one request for the Contribution
 *     tab), one poll schedule for every season view (the first read whatever the visibility), the board's column
 *     heads and the provisional table's appeal link;
 *   - WP-7's home server on the board rows (`Home EU-1`), an empty `Last week` in the season's first week (the public
 *     tab and the pinned own row), the header's line about that week's PvP, server names on the journals, the guild
 *     window's pool share from the split.
 * `period=map` → `day` is lib/world/world-api.test.ts; the UI numbers are lib/ui-numbers.test.ts.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_15_leaderboards \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/season/season-ui.test.ts
 */
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
delete process.env.SPOILS_PRESEASON;

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import {
  PRESEASON_NOTE,
  SEASON_RULES,
  ZERO_REASON_LABEL,
  ZERO_REASON_RULE,
  appealLimitLabel,
  appealWindowLabel,
  leftMembersPointsLabel,
  resourceW,
  slotDesigns,
  worldServerName,
  xpToNext,
} from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { listSeasons, resetSeasonCache, weekDateOf, type SeasonInfo } from "./config";
import { playersSeasonBoard, resetPlayersMemo } from "./players";
import { boardMe, dailyStandings, digestsView, publicBoard, resetBoardMemo } from "./views";
import { closeWeek, snapshotBoardDaily } from "./week-close";
import { donationUnitPoints, rulesPageData } from "./rules-page";
import { guildTotalLines } from "./digest";
import { seasonMe, seasonRulesDto } from "./season";
import { SEASON_CONTACT_EMAIL, officialRulesText, officialRulesView } from "./official-rules";
import { eventStatsByServer, tileOpenLog } from "./public-log";
import {
  journalDetail,
  journalReason,
  journalRefLabel,
  notCountedLabel,
  notCountedLines,
  ownRowOf,
  prizeMissingLine,
  sourceLabel,
  sourceLines,
  stateBanner,
  trendLabel,
  weekHeaderBits,
} from "../../components/season/board-text";
import { poolSpendPct, spendShareHeading, spendShareWord } from "./format";
import { passWindowNotes } from "../../components/season/pass-copy";

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
});
after(async () => {
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_guild_weeks, account_links, integrity_flags, user_sanctions, analytics_exclude, admin_audit restart identity cascade`);
  resetBoardMemo();
  resetPlayersMemo();
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const NOW = Math.floor(Date.now() / DAY) * DAY + 12 * HOUR; // today 12:00 UTC
const S1_START = Math.floor(NOW / DAY) * DAY - 3 * WEEK;

const src = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
/** The source without its comments (a doc comment may name what the code must not do). */
const code = (rel: string) => src(rel).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const xpFor = (level: number) => Array.from({ length: level - 1 }, (_, i) => xpToNext(i + 1)).reduce((a, b) => a + b, 0);

async function user(nickname: string, level = 10): Promise<string> {
  const id = await makeUser(db);
  await db.execute(sql`update users set nickname = ${nickname}, xp = ${xpFor(level)}, level = ${level} where id = ${id}::uuid`);
  return id;
}

async function guild(tag: string, members: readonly string[]): Promise<string> {
  const id = randomUUID();
  const founded = new Date(NOW - 60 * DAY);
  await db.execute(sql`insert into guilds (id, name, tag, created_by, created_at) values (${id}::uuid, ${`Guild ${tag}`}, ${tag}, ${members[0] ?? null}::uuid, ${founded})`);
  for (const [i, m] of members.entries()) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at) values (${m}::uuid, ${id}::uuid, ${i === 0 ? "leader" : "member"}, ${founded})`);
  }
  return id;
}

async function s1(): Promise<SeasonInfo> {
  await db.execute(sql`
    insert into seasons (id, name, starts_at, ends_at, rules_version, status)
    values ('ts1', 'Season T — Testers', ${new Date(S1_START)}, ${new Date(S1_START + SEASON_RULES.LENGTH_DAYS * DAY)}, '1.0-draft', 'live')`);
  resetSeasonCache();
  return (await listSeasons(db)).find((s) => s.pointsId === "ts1")!;
}

/** A journal row written directly (`voids` — a compensating row of that row). */
async function pt(
  season: SeasonInfo,
  u: string,
  g: string | null,
  source: string,
  points: number,
  at: number,
  o: { raw?: number; reason?: string | null; voids?: number; rule?: string } = {},
): Promise<number> {
  const r = await db.execute<{ id: number }>(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, zero_reason, voids_id, rule)
    values (${season.pointsId}, ${g}::uuid, ${u}::uuid, ${source}, ${randomUUID()}, ${o.raw ?? points}, ${points}, ${weekDateOf(season, at)}::date, ${new Date(at)},
      ${o.reason ?? null}, ${o.voids ?? null}, ${o.rule ?? null}) returning id`);
  return Number(r.rows[0]!.id);
}

const hold = (pointId: number) => db.execute(sql`insert into season_point_marks (point_id, kind, rule, at) values (${pointId}, 'hold', '§8.7', ${new Date(NOW - HOUR)})`);

// ------------------------------------------------------------------ the board's text (pure)

describe("board text: open maps (GS §6.8)", () => {
  test("every not-counted key gets a line: zero reasons, compensations, members who left, the knee — and unknown keys", () => {
    const lines = notCountedLines({ victim_daily: 10, "rule:P-12b": 40, left: 1_240, knee: 300, best_weeks: 70, held: 5, joined_after_lock: 9, brand_new_reason: 3, zero: 0, neg: -4 });
    const by = new Map(lines.map((l) => [l.key, l.label] as const));
    assert.equal(by.get("victim_daily"), ZERO_REASON_LABEL.victim_daily);
    assert.equal(by.get("rule:P-12b"), "Removed: rule P-12b");
    assert.equal(by.get("left"), leftMembersPointsLabel(1_240));
    assert.equal(by.get("knee"), "Above the weekly knee");
    assert.equal(by.get("best_weeks"), "Outside the best weeks");
    assert.equal(by.get("held"), "Under review");
    assert.equal(by.get("joined_after_lock"), "Joined after the roster lock");
    assert.equal(by.get("brand_new_reason"), "Not counted: brand new reason", "a key from a newer server still reads");
    assert.ok(!by.has("zero") && !by.has("neg"), "nothing and negatives are not lines");
    assert.deepEqual(lines.map((l) => l.points), [1_240, 300, 70, 40, 10, 9, 5, 3], "biggest first");
    assert.equal(lines.find((l) => l.key === "left")!.inLabel, true, "the left line carries its amount in its label");
    assert.equal(notCountedLabel("rule:", 1), "Removed: rule ?");
  });

  test("sources: known names, unknown keys keep their own", () => {
    assert.deepEqual(sourceLines({ extract: 30, verified_daily: 5, salvage_run: 7, boss: 0 }), [
      { key: "extract", label: "Extracts", points: 30 },
      { key: "salvage_run", label: "Salvage run", points: 7 },
      { key: "verified_daily", label: "Verified daily", points: 5 },
    ]);
    assert.equal(sourceLabel("pvp"), "PvP");
    assert.equal(sourceLabel(""), "Other");
  });

  test("trend, state, the prize line, a journal row's reason", () => {
    assert.equal(trendLabel(3), "▲3");
    assert.equal(trendLabel(-2), "▼2");
    assert.equal(trendLabel(0), "");
    assert.equal(trendLabel(null), "");
    assert.equal(stateBanner("live", null), null);
    assert.equal(stateBanner("closing", Date.UTC(2026, 9, 23)), "Final donations until Oct 23, 00:00 UTC");
    assert.equal(stateBanner("review", null), "Final standings under review");
    const checks = [
      { key: "pass", ok: true },
      { key: "sessions", ok: false },
      { key: "wallet", ok: false },
    ];
    assert.equal(prizeMissingLine({ eligible: false, spoils: false, checks, labels: ["✓ Season Pass", "✗ 7/10 raids", "✗ Link a wallet by Jan 8"] }), "Missing for the prize: 7/10 raids");
    assert.match(prizeMissingLine({ eligible: true, spoils: false, checks, labels: [] })!, /NFT is yours.*payout wallet/);
    assert.equal(prizeMissingLine({ eligible: false, spoils: false, checks: [], labels: [] }), null, "the preseason has no checklist");
    assert.equal(journalReason({ reasonLabel: null, rule: "P-12a", held: false, points: -40 }), "Removed: rule P-12a");
    assert.equal(journalReason({ reasonLabel: ZERO_REASON_LABEL.victim_daily, rule: null, held: false, points: 0 }), ZERO_REASON_LABEL.victim_daily);
    assert.equal(journalReason({ reasonLabel: null, rule: null, held: true, points: 30 }), "Under review");
  });

  test("the public board DTO keeps its open maps as plain objects every key of which the UI prints", async () => {
    const season = await s1();
    const [a, b] = [await user("Rook"), await user("Kite")];
    const g = await guild("IW", [a, b]);
    const x = await pt(season, a, g, "extract", 38, NOW - 2 * HOUR);
    await pt(season, a, g, "pvp", 0, NOW - 2 * HOUR, { raw: 10, reason: "victim_daily" });
    await pt(season, b, g, "pvp", 15, NOW - HOUR);
    await pt(season, b, g, "verified_daily", 5, NOW - HOUR);
    await pt(season, a, g, "extract", -8, NOW - 30 * MIN, { voids: x, rule: "P-11" });
    const c = await user("Moss");
    const g2 = await guild("DS", [c]);
    await pt(season, c, g2, "extract", 12, NOW - HOUR);
    await db.execute(sql`insert into guild_bases (guild_id, level) values (${g}::uuid, 3) on conflict (guild_id) do update set level = 3`);
    const dto = await publicBoard(db, { scope: "week", week: "current", now: NOW, season });
    const row = dto.rows.find((r) => r.guildId === g)!;
    assert.equal(row.baseLevel, 3, "Base Lv from guild_bases (WP-12)");
    assert.equal(dto.rows.find((r) => r.guildId === g2)!.baseLevel, 1, "a guild without its base row is L1");
    assert.deepEqual(row.bySource, { extract: 30, pvp: 15, verified_daily: 5 });
    assert.equal(row.notCounted.victim_daily, 10);
    assert.equal(row.notCounted["rule:P-11"], 8);
    for (const k of Object.keys(row.notCounted)) assert.ok(notCountedLines(row.notCounted).some((l) => l.key === k), k);
    assert.ok(row.pvpProvisional > 0, "PvP of an open week is provisional");
    assert.equal(dto.weekClosed, false);
  });
});

// ------------------------------------------------------------------ the pass window (Z-1)

describe("the season pass window (GS §1, §7.1 Z-1)", () => {
  test("always says the share counts from the day of the pass; the preseason plate joins it", () => {
    const line = "Your prize share counts points from the day you get the pass.";
    assert.equal(SEASON_RULES.PASS_SHARE_NOTE, line);
    assert.deepEqual(passWindowNotes({ preseason: false }), [line]);
    assert.deepEqual(passWindowNotes({ preseason: true }), [line, PRESEASON_NOTE]);
    for (const n of [...passWindowNotes({ preseason: true }), ...passWindowNotes({ preseason: false })]) {
      assert.doesNotMatch(n, /T−28|T-28|28 days/, "the T−28 cut-off (old Z-4) is gone");
    }
  });

  test("the window renders the notes unconditionally and links the Official Season Rules", () => {
    const s = src("../../components/menu/season-pass-dialog.tsx");
    const line = s.split("\n").find((l) => l.includes("passWindowNotes({"))!;
    assert.ok(line, "the dialog prints passWindowNotes");
    assert.doesNotMatch(line, /&&|\?/, "not behind a condition");
    assert.match(s, /<OfficialRulesLink \/>/);
    assert.doesNotMatch(code("../../components/menu/season-pass-dialog.tsx"), /<form/i, "no <form> in the client (iDos frame)");
    assert.match(src("../../components/menu/panels/season-tab.tsx"), /<SeasonPassDialog/, "the Season tab buys through the window");
    assert.match(src("../../components/menu/panels/guild-panel.tsx"), /<OfficialRulesLink \/>/, "the guild founding window links the rules");
  });
});

// ------------------------------------------------------------------ /season/rules

describe("/season/rules (GS §0 p. 3, §6.6, §7.6)", () => {
  test("shows the sha256 that rules-digest prints for the season", async () => {
    const data = await rulesPageData(db, NOW);
    assert.match(data.sha256, /^[0-9a-f]{64}$/);
    const script = new URL("../../../../../scripts/rules-digest.mjs", import.meta.url);
    const dist = new URL("../../../../../packages/shared/dist/index.js", import.meta.url);
    assert.ok(existsSync(dist), "packages/shared/dist is built (pnpm shared:build)");
    const out = JSON.parse(execFileSync(process.execPath, [script.pathname, "--json"], { encoding: "utf8" })) as { season: { version: string; sha256: string } };
    assert.equal(data.sha256, out.season.sha256);
    assert.equal(data.version, out.season.version);
    const page = src("../../app/season/rules/page.tsx");
    assert.match(page, /\{data\.sha256\}/, "the page prints that hash");
    assert.match(page, /id="official"/, "the Official Season Rules block is the link target");
  });

  test("the official terms carry their own hash; the season row's frozen hash and changelog come with them", async () => {
    const season = await s1();
    await db.execute(sql`update seasons set rules_sha256 = ${"0".repeat(64)} where id = ${season.id}`);
    await db.execute(sql`insert into season_rules_changelog (season_id, at, version, effective_week, param, old_value, new_value, reason)
      values (${season.id}, ${new Date(NOW - DAY)}, '1.0-draft', 2, 'KNEE_K', '8000'::jsonb, '9000'::jsonb, 'econ-sim')`);
    resetSeasonCache();
    const data = await rulesPageData(db, NOW);
    assert.equal(data.view?.season.rulesSha256, "0".repeat(64));
    assert.equal(data.view?.frozenMatches, false);
    assert.equal(data.view?.changelog[0]?.param, "KNEE_K");
    const o = officialRulesView();
    assert.match(o.sha256, /^[0-9a-f]{64}$/);
    assert.ok(o.sections.length > 0);
    for (const sec of o.sections) assert.ok(officialRulesText().includes(sec.title), sec.title);
    assert.equal(o.draft, true, "a draft until Vlad and the lawyer publish the text");
    // GS §7.6: «окно апелляции 72 ч и контакт» — the window from the book, the contact in the hashed text.
    assert.equal(o.contact.email, SEASON_CONTACT_EMAIL);
    assert.ok(o.contact.body.includes(appealWindowLabel()), "the appeal window comes from the rules book");
    assert.ok(officialRulesText().includes(SEASON_CONTACT_EMAIL), "the contact is part of the hashed text");
    const other = officialRulesView({ ...o, contact: { ...o.contact, email: "appeals@example.com" } });
    assert.notEqual(other.sha256, o.sha256, "changing the contact changes the hash");
    assert.match(src("../../app/season/rules/page.tsx"), /mailto:\$\{o\.contact\.email\}/, "the page prints the contact as a mail link");
  });

  test("lists every P-rule a zero reason cites (P-9 home server among them) and P-10 in full", () => {
    const page = src("../../app/season/rules/page.tsx");
    const cited = new Set(Object.values(ZERO_REASON_RULE).filter((r) => r.startsWith("P-")));
    for (const r of cited) assert.match(page, new RegExp(`rule: "${r}"`), `${r} has its line`);
    assert.match(page, /what: "Home server"/);
    for (const cap of [/rowCap\("extract"\)/, /rowCap\("boss"\)/, /rowCap\("pvp"\)/, /rowCap\("donate", 4\)/, /rowCap\("trophy", 4\)/]) assert.match(page, cap, String(cap));
    assert.match(page, /season points are paused/, "the pause → held");
  });
});

// ------------------------------------------------------------------ players' season board (GS §6.2)

describe("Leaderboards · Season: the players' counted season points (GS §6.2)", () => {
  test("compensations in, rows under review out, staff out, ties share a rank, My guild, guests unranked", async () => {
    const season = await s1();
    const [a, b, f, tie, held, admin, linked] = await Promise.all(["Ana", "Bo", "Fen", "Ty", "Hal", "Adm", "Alt"].map((n) => user(n)));
    await db.execute(sql`update users set role = 'admin' where id = ${admin}::uuid`);
    const [lo, hi] = [admin, linked].sort();
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked) values (${lo}::uuid, ${hi}::uuid, 10, true)`);
    const g = await guild("IW", [a, b]);
    await guild("DS", [tie, f]);
    const x = await pt(season, a, g, "extract", 100, NOW - 5 * HOUR);
    await pt(season, a, g, "boss", 50, NOW - 4 * HOUR);
    await pt(season, a, g, "extract", -20, NOW - 3 * HOUR, { voids: x, rule: "P-11" });
    await pt(season, b, g, "extract", 120, NOW - 6 * HOUR);
    await pt(season, tie, null, "extract", 120, NOW - 2 * HOUR); // a personal-only row counts for the player
    await pt(season, f, null, "extract", 80, NOW - 2 * HOUR, { reason: "level" });
    await hold(await pt(season, held, null, "extract", 300, NOW - HOUR));
    await pt(season, admin, null, "extract", 0, NOW - HOUR, { raw: 500, reason: "staff" });
    await pt(season, admin, null, "verified_daily", 500, NOW - HOUR); // even a counted row of staff is not ranked
    await pt(season, linked, null, "extract", 400, NOW - HOUR);
    await pt(season, b, g, "pvp", 0, NOW - HOUR, { raw: 10, reason: "victim_daily" });

    const all = await playersSeasonBoard(db, { me: b, scope: "all", now: NOW, season });
    assert.deepEqual(
      all.rows.map((r) => [r.rank, r.nickname, r.value, r.tag ?? null]),
      [
        [1, "Ana", 130, "IW"],
        [2, "Bo", 120, "IW"], // the earlier last row first among equals
        [2, "Ty", 120, "DS"],
        [4, "Fen", 80, "DS"],
      ],
    );
    assert.deepEqual(all.me, { rank: 2, value: 120 });
    assert.equal(all.ranked, true);
    assert.equal(all.guildTag, "IW");

    const mine = await playersSeasonBoard(db, { me: a, scope: "guild", now: NOW, season });
    assert.deepEqual(mine.rows.map((r) => [r.rank, r.nickname]), [[1, "Ana"], [2, "Bo"]]);
    assert.equal(mine.scope, "guild");

    const staff = await playersSeasonBoard(db, { me: linked, scope: "all", now: NOW, season });
    assert.equal(staff.ranked, false, "an account linked to staff is staff (§5.8)");
    assert.equal(staff.me, null);
    const guest = await playersSeasonBoard(db, { me: null, guest: true, scope: "all", now: NOW, season });
    assert.equal(guest.ranked, false);
    assert.equal(guest.me, null);
    const noGuild = await playersSeasonBoard(db, { me: held, scope: "guild", now: NOW, season });
    assert.deepEqual(noGuild.rows, [], "My guild without a guild is empty");
  });

  test("the list is memoized per process for BOARD.API_MEMO_MS", async () => {
    const season = await s1();
    const a = await user("Ana");
    await pt(season, a, null, "extract", 10, NOW - HOUR);
    assert.equal((await playersSeasonBoard(db, { me: a, scope: "all", now: NOW, season })).me?.value, 10);
    await pt(season, a, null, "extract", 5, NOW - HOUR);
    assert.equal((await playersSeasonBoard(db, { me: a, scope: "all", now: NOW + 1_000, season })).me?.value, 10, "still the memo");
    assert.equal((await playersSeasonBoard(db, { me: a, scope: "all", now: NOW + SEASON_RULES.BOARD.API_MEMO_MS, season })).me?.value, 15);
  });
});

// ------------------------------------------------------------------ the Contribution tab's data (GS §6.3)

describe("GET /api/season/board/me: the Contribution tab (GS §6.3, §9.5)", () => {
  test("this week by source (raw and counted), the season total and the pass", async () => {
    const season = await s1();
    const a = await user("Rook");
    const g = await guild("IW", [a]);
    await db.execute(sql`insert into season_passes (season_id, user_id, created_at) values (${season.id}, ${a}::uuid, ${new Date(S1_START + DAY)})`);
    await pt(season, a, g, "extract", 38, NOW - 3 * HOUR);
    await pt(season, a, g, "pvp", 15, NOW - 3 * HOUR);
    await pt(season, a, g, "pvp", 0, NOW - 3 * HOUR, { raw: 10, reason: "victim_daily" });
    await pt(season, a, g, "verified_daily", 5, NOW - 3 * HOUR);
    await hold(await pt(season, a, g, "extract", 20, NOW - 2 * HOUR));
    await pt(season, a, g, "extract", 40, NOW - 2 * WEEK); // an earlier week
    const me = await boardMe(db, a, NOW, season);
    assert.deepEqual(me.week.bySource, [
      { source: "extract", raw: 58, counted: 38 },
      { source: "pvp", raw: 25, counted: 15 },
      { source: "verified_daily", raw: 5, counted: 5 },
    ]);
    assert.equal(me.seasonCounted, 98, "the held row counts nothing, earlier weeks do");
    assert.equal(me.pass.has, true);
    assert.equal(me.pass.usdCents > 0, true);
    assert.ok(me.week.start <= NOW && NOW < me.week.end);
    const row = me.rows.find((r) => r.reason === "victim_daily")!;
    assert.equal(row.reasonLabel, ZERO_REASON_LABEL.victim_daily);
    assert.equal(me.rows.filter((r) => r.held).length, 1);
  });
});

// ------------------------------------------------------------------ public journals (GS §6.6, HW §4, §9.2)

describe("public journals of /season", () => {
  const tableExists = async (t: string) => (await db.execute(sql`select to_regclass(${t}) is not null as e`)).rows[0]?.e === true;

  test("the open world log reads world_tile_open when it exists (WP-7, migration 034)", async () => {
    const had = await tableExists("world_tile_open");
    if (!had) {
      assert.deepEqual(await tileOpenLog(db, NOW), { available: false, steps: [] });
      await db.execute(sql`create table world_tile_open (id bigserial primary key, world_id text not null, at timestamptz not null, level smallint not null,
        prev_level smallint, source text not null, reason text, p75 double precision, by uuid, created_at timestamptz not null default now())`);
    }
    try {
      await db.execute(sql`delete from world_tile_open`);
      await db.execute(sql`insert into world_tile_open (world_id, at, level, prev_level, source, reason) values
        ('eu1', ${new Date(NOW - DAY)}, 1, null, 'init', null), ('eu1', ${new Date(NOW - HOUR)}, 2, 1, 'daily', 'p75 120'),
        ('eu1', ${new Date(NOW + HOUR)}, 3, 2, 'rush', 'scheduled')`);
      const log = await tileOpenLog(db, NOW);
      assert.equal(log.available, true);
      assert.deepEqual(log.steps.map((s) => [s.server, s.prev, s.level, s.source]), [["eu1", 1, 2, "daily"], ["eu1", null, 1, "init"]], "newest first; a step not in force yet is not shown");
    } finally {
      if (!had) await db.execute(sql`drop table if exists world_tile_open`);
      else await db.execute(sql`delete from world_tile_open`);
    }
  });

  test("events per server read world_events and resource_units when they exist (WP-10, migration 036)", async () => {
    const season = await s1();
    const had = (await tableExists("world_events")) || (await tableExists("resource_units"));
    if (had) return; // WP-10's own tables: its tests own them.
    assert.deepEqual(await eventStatsByServer(db, season), { available: false, servers: [] });
    await db.execute(sql`create table world_events (id uuid primary key, world_id text not null, state text not null, contested boolean not null default false,
      minted integer not null default 0, starts_at timestamptz not null)`);
    await db.execute(sql`create table resource_units (id bigserial primary key, event_id uuid not null, state text not null)`);
    try {
      const [e1, e2, e3] = [randomUUID(), randomUUID(), randomUUID()];
      await db.execute(sql`insert into world_events (id, world_id, state, contested, minted, starts_at) values
        (${e1}::uuid, 'eu1', 'DONE', true, 4, ${new Date(NOW - DAY)}), (${e2}::uuid, 'eu1', 'VOID', false, 0, ${new Date(NOW - DAY)}),
        (${e3}::uuid, 'eu2', 'DONE', false, 2, ${new Date(NOW - HOUR)}), (${randomUUID()}::uuid, 'eu2', 'DONE', true, 9, ${new Date(S1_START - DAY)})`);
      await db.execute(sql`insert into resource_units (event_id, state) values
        (${e1}::uuid, 'in_stash'), (${e1}::uuid, 'donated'), (${e1}::uuid, 'destroyed'), (${e1}::uuid, 'in_raid'), (${e3}::uuid, 'listed')`);
      const st = await eventStatsByServer(db, season);
      assert.equal(st.available, true);
      assert.deepEqual(st.servers, [
        { server: "eu1", planned: 1, contested: 1, minted: 4, extractedShare: 0.5 },
        { server: "eu2", planned: 1, contested: 0, minted: 2, extractedShare: 0.5 },
      ]);
    } finally {
      await db.execute(sql`drop table if exists resource_units`);
      await db.execute(sql`drop table if exists world_events`);
    }
  });
});

// ------------------------------------------------------------------ the UI files wire what the specs ask

describe("season UI wiring (GS §6.1–§6.3, §7.6; HW §12.6)", () => {
  test("Leaderboards: Guilds (the v1 board) and Season (players) tabs; periods Today / This week / All time", () => {
    const panel = src("../../components/menu/panels/leaderboards-panel.tsx");
    assert.match(panel, /board === "guilds"\) return <GuildBoard variant="panel"/);
    assert.match(panel, /board === "season"\) return <PlayersSeasonBoard/);
    assert.match(panel, /day: "Today"/);
    assert.doesNotMatch(code("../../components/menu/panels/leaderboards-panel.tsx"), /This map/);
  });

  test("the board prints every open-map key through the shared text, and /season uses the same board", () => {
    const board = src("../../components/season/guild-board.tsx");
    assert.match(board, /sourceLines\(r\.bySource\)/);
    assert.match(board, /notCountedLines\(r\.notCounted\)/);
    assert.match(board, /\/api\/season\/board\?/);
    assert.match(board, /\/api\/season\/board\/me/);
    const live = src("../../app/season/season-live.tsx");
    assert.match(live, /<GuildBoard variant="page"/);
    assert.match(live, /<SeedNote \/>|SeedNote/, "the dev seed badge stays");
    assert.match(live, /<SeasonWhatIf /, "the What-if calculator stays");
    assert.match(live, /<DailyStandings \/>/);
    assert.match(src("../../app/season/page.tsx"), /<SeasonJournals /);
  });

  test("Guild · Contribution is registered in the panel and reads the v1 `You` data", () => {
    assert.match(src("../../components/menu/panels/guild-panel.tsx"), /tab === "contribution" \? \(\s*<GuildContributionTab/);
    const tab = src("../../components/menu/panels/guild-contribution-tab.tsx");
    assert.match(tab, /\/api\/season\/board\/me/);
    assert.match(tab, /checkLabels/);
    assert.match(tab, /shareLabel/);
    assert.match(tab, /account\.label/);
    assert.doesNotMatch(code("../../components/menu/panels/guild-contribution-tab.tsx"), /<form/i);
  });
});

// ------------------------------------------------------------------ B-7: the guild's look on the boards; M-6 marks

describe("B-7 on the season boards and M-6 marks of the daily snapshot (WP-12 → WP-15)", () => {
  const tagColor = slotDesigns("tag_color")[0]!;
  const tagFrame = slotDesigns("tag_frame").find((d) => d.style)!;
  const wear = async (g: string) => {
    await db.execute(sql`insert into guild_slots (guild_id, slot, design_id) values (${g}::uuid, 'tag_color', ${tagColor.id}), (${g}::uuid, 'tag_frame', ${tagFrame.id})`);
  };

  test("every board page carries the tag colour and frame: the board, the own row, the week rows, the daily standings, the players", async () => {
    const season = await s1();
    const [a, b] = [await user("Rook"), await user("Moss")];
    const g = await guild("IW", [a]);
    const g2 = await guild("DS", [b]);
    await wear(g);
    await pt(season, a, g, "extract", 40, NOW - HOUR);
    await pt(season, b, g2, "extract", 20, NOW - HOUR);
    const want = { tagColor: tagColor.hex, tagFrame: { hex: tagFrame.hex, style: tagFrame.style } };
    const plain = { tagColor: null, tagFrame: null };

    const board = await publicBoard(db, { scope: "season", week: "current", now: NOW, season });
    assert.deepEqual(board.rows.find((r) => r.guildId === g)!.look, want);
    assert.deepEqual(board.rows.find((r) => r.guildId === g2)!.look, plain, "a guild wearing nothing: the default chip");
    const week = await publicBoard(db, { scope: "week", week: "current", now: NOW, season });
    assert.deepEqual(week.rows.find((r) => r.guildId === g)!.look, want);

    const me = await boardMe(db, a, NOW, season, { weeks: true });
    assert.deepEqual(me.guild?.row?.look, want);
    assert.deepEqual(me.guild?.weekRows?.current?.look, want);

    assert.ok((await snapshotBoardDaily(db, season, new Date(NOW))) > 0);
    const daily = await dailyStandings(db, NOW, null, season);
    assert.deepEqual(daily.rows.find((r) => r.guildId === g)!.look, want);
    assert.deepEqual(daily.rows.find((r) => r.guildId === g2)!.look, plain);

    const players = await playersSeasonBoard(db, { me: a, scope: "all", now: NOW, season });
    assert.deepEqual(players.rows.find((r) => r.nickname === "Rook")!.look, want);
    assert.deepEqual(players.rows.find((r) => r.nickname === "Moss")!.look, plain);
  });

  test("the board, the daily standings and the players' board draw the tag with GuildTag (not a fixed lime chip)", () => {
    const board = code("../../components/season/guild-board.tsx");
    assert.match(board, /<GuildTag tag=\{r\.tag\} look=\{r\.look\}/);
    assert.doesNotMatch(board, /bg-zooa-lime px-1\.5 font-display text-sm tracking-wider text-black">\{r\.tag\}/);
    assert.match(code("../../components/season/daily-standings.tsx"), /<GuildTag tag=\{r\.tag\} look=\{r\.look\}/);
    assert.match(code("../../components/menu/panels/leaderboards-panel.tsx"), /<GuildTag tag=\{r\.tag\} look=\{r\.look\}/);
  });

  test("the day's snapshot puts its top places on record (guild_top10_marks); the preseason and after the end — none", async () => {
    const season = await s1();
    const ids: string[] = [];
    for (const [i, tag] of ["AA", "BB", "CC"].entries()) {
      const u = await user(`P${tag}`);
      const g = await guild(tag, [u]);
      ids.push(g);
      await pt(season, u, g, "extract", 50 - i * 10, NOW - 2 * DAY);
    }
    const marks = async () =>
      (await db.execute<{ guild_id: string; best_place: number }>(sql`select guild_id::text as guild_id, best_place from guild_top10_marks where season_id = ${season.pointsId} order by best_place`)).rows;
    assert.ok((await snapshotBoardDaily(db, { ...season, preseason: true }, new Date(NOW - DAY))) > 0);
    assert.deepEqual(await marks(), [], "the preseason has no top-10 consequences");
    assert.ok((await snapshotBoardDaily(db, season, new Date(NOW))) > 0);
    assert.deepEqual((await marks()).map((m) => [m.guild_id.toLowerCase(), Number(m.best_place)]), ids.map((g, i) => [g.toLowerCase(), i + 1]));
    await db.execute(sql`delete from guild_top10_marks`);
    assert.ok((await snapshotBoardDaily(db, season, new Date(season.endsAt! + HOUR))) >= 0);
    assert.deepEqual(await marks(), [], "after the end nothing more is recorded");
    assert.match(code("./week-close.ts"), /markTop10\(tx, season\.pointsId/);
  });
});

// ------------------------------------------------------------------ own row on the week tabs; the journal's detail

describe("board/me: the week rows of the own guild and the journal detail (GS §6.1, §9.5)", () => {
  test("`weeks` adds the guild's rows of this and last week's board; without it they are absent", async () => {
    const season = await s1();
    const a = await user("Rook");
    const g = await guild("IW", [a]);
    await pt(season, a, g, "extract", 30, NOW - HOUR);
    await pt(season, a, g, "extract", 12, NOW - WEEK);
    const plain = await boardMe(db, a, NOW, season);
    assert.equal(plain.guild?.weekRows, undefined, "not asked: no extra boards");
    resetBoardMemo();
    const me = await boardMe(db, a, NOW, season, { weeks: true });
    assert.equal(me.guild?.weekRows?.current?.guildId, g.toLowerCase());
    assert.equal(me.guild?.weekRows?.current?.counted, 30);
    assert.equal(me.guild?.weekRows?.prev?.counted, 12);
    assert.equal(ownRowOf(me.guild, "season"), me.guild!.row);
    assert.equal(ownRowOf(me.guild, "week"), me.guild!.weekRows!.current);
    assert.equal(ownRowOf(me.guild, "last"), me.guild!.weekRows!.prev);
    assert.equal(ownRowOf(plain.guild, "week"), null, "not loaded yet: no row");
    assert.equal(ownRowOf(null, "season"), null);
    const board = code("../../components/season/guild-board.tsx");
    assert.match(board, /[?&]weeks=1/, "the week tabs ask for the week rows");
    assert.match(board, /ownRowOf\(me, tab\)/, "the own row is pinned on every tab");
  });

  test("journal rows carry tier, leg, the reference, the PvP victim's guild and a donation's units × w", async () => {
    const season = await s1();
    const [a, v] = [await user("Rook"), await user("Kite")];
    const g = await guild("IW", [a]);
    const vg = await guild("DUST", [v]);
    const entry = randomUUID();
    const ins = async (source: string, ref: string, points: number, o: { tier?: number | null; leg?: number | null; victim?: string | null; voids?: number; rule?: string; at?: number } = {}) => {
      const r = await db.execute<{ id: number }>(sql`
        insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, tier, leg_no, victim_guild_id, voids_id, rule)
        values (${season.pointsId}, ${g}::uuid, ${a}::uuid, ${source}, ${ref}, ${Math.max(0, points)}, ${points}, ${weekDateOf(season, o.at ?? NOW - HOUR)}::date,
          ${new Date(o.at ?? NOW - HOUR)}, ${o.tier ?? null}, ${o.leg ?? null}, ${o.victim ?? null}::uuid, ${o.voids ?? null}, ${o.rule ?? null}) returning id`);
      return Number(r.rows[0]!.id);
    };
    const ex = await ins("extract", entry, 38, { tier: 3, leg: 2, at: NOW - 3 * HOUR });
    await ins("pvp", "kill:9f8e7d6c-0000-4000-8000-000000000001", 15, { tier: 3, leg: 2, victim: vg, at: NOW - 2 * HOUR });
    const don = await db.execute<{ id: number }>(sql`
      insert into guild_donations (guild_id, user_id, request_id, resource, units, bp) values (${g}::uuid, ${a}::uuid, 'r1', 'oil', 20, 20) returning id`);
    const event = randomUUID();
    await ins("donate", `${Number(don.rows[0]!.id)}:${event}`, 60, { tier: 3, at: NOW - 90 * MIN });
    await ins("extract", `void:${ex}:P-11`, -8, { voids: ex, rule: "P-11", at: NOW - MIN });
    const me = await boardMe(db, a, NOW, season);
    const by = new Map(me.rows.map((r) => [r.source + (r.rule ? `:${r.rule}` : ""), r] as const));
    const x = by.get("extract")!;
    assert.deepEqual([x.tier, x.leg, x.ref, x.victimTag, x.donate], [3, 2, entry, null, null]);
    const k = by.get("pvp")!;
    assert.equal(k.victimTag, "DUST");
    assert.equal(k.ref, "kill:9f8e7d6c-0000-4000-8000-000000000001");
    const d = by.get("donate")!;
    assert.deepEqual(d.donate, { resource: "oil", units: 20, w: resourceW("oil"), eventId: event });
    const c = by.get("extract:P-11")!;
    assert.deepEqual([c.ref, c.tier, c.leg], [entry, 3, 2], "a compensating row points at the row it voids");

    assert.deepEqual(journalDetail(x), ["T3", "Leg 2", `entry ${entry.slice(0, 8)}`]);
    assert.deepEqual(journalDetail(k), ["T3", "Leg 2", "vs [DUST]", "kill 9f8e7d6c"]);
    assert.deepEqual(journalDetail(d), ["T3", `20 Oil × w ${resourceW("oil")}`, `donation ${Number(don.rows[0]!.id)} · event ${event.slice(0, 8)}`]);
    assert.equal(journalRefLabel("verified_daily", `${season.pointsId}:2026-10-15:${a}`), "day 2026-10-15");
    assert.equal(journalRefLabel("salvage", "abcdefghijklmnop"), "abcdefghijkl…", "an unknown source keeps the reference's start");
    assert.match(code("../../components/menu/panels/guild-contribution-tab.tsx"), /journalDetail\(r\)/);
  });
});

// ------------------------------------------------------------------ /season: the pool block and the polls

describe("/season: the pool heading follows the split; the boards rest in a background tab", () => {
  test("the heading, the landing strip and the What-if calculator say and use what the split says", () => {
    assert.equal(spendShareHeading(50), "Half of every spend");
    assert.equal(spendShareHeading(40), "40% of every spend");
    assert.equal(spendShareWord(50), "Half");
    assert.equal(poolSpendPct(), 50, "DEFAULT_SPLITS: half to the pool today");
    assert.match(code("../../app/season/season-live.tsx"), /spendShareHeading\(poolPct\)/);
    assert.doesNotMatch(code("../../app/season/season-live.tsx"), /"Half of every spend"/);
    const whatIf = code("../../components/season/season-what-if.tsx");
    assert.match(whatIf, /\(bought \* poolPct\) \/ 100/, "the What-if adds the pool's share, not a typed half");
    assert.doesNotMatch(whatIf, /bought \/ 2|half of every spend|top 3 guilds/i);
    assert.match(code("../../components/season/season-landing.tsx"), /spendShareWord\(/);
  });

  test("the board and the page poll only while the browser tab is visible", () => {
    assert.match(code("../../components/season/guild-board.tsx"), /useVisiblePoll\(/, "the board: use-visible-poll.ts (its own test below)");
    const live = code("../../app/season/season-live.tsx");
    assert.match(live, /usePageVisible\(\)/);
    assert.match(live, /if \(!pageVisible\) return;/);
  });
});

// ------------------------------------------------------------------ third pass: digest totals, P-4 units, members, polls

describe("/season digests per guild (GS §8.7), the P-4 units of /season/rules (GS §2.5), Contribution in one request", () => {
  test("a closed week publishes every guild's totals — counted, voided, under review, by source — with its tag and look", async () => {
    const season = await s1();
    const [a, b, c] = [await user("Rook"), await user("Moss"), await user("Solo")];
    const g = await guild("IW", [a]);
    const g2 = await guild("DS", [b]);
    const tagColor = slotDesigns("tag_color")[0]!;
    await db.execute(sql`insert into guild_slots (guild_id, slot, design_id) values (${g}::uuid, 'tag_color', ${tagColor.id})`);
    const at = S1_START + DAY;
    await pt(season, a, g, "extract", 30, at);
    await pt(season, a, g, "boss", 20, at + HOUR);
    const cut = await pt(season, a, g, "extract", 12, at + 2 * HOUR);
    await pt(season, a, g, "extract", -12, at + 3 * HOUR, { raw: 0, voids: cut, rule: "P-7" });
    await hold(await pt(season, a, g, "boss", 10, at + 4 * HOUR));
    await pt(season, b, g2, "extract", 40, at);
    await pt(season, c, null, "extract", 5, at);
    const closed = await closeWeek(db, season, 1, new Date(NOW));
    assert.equal(closed.status, "closed");

    const w = (await digestsView(db, NOW, season)).weeks.find((x) => x.weekNo === 1)!;
    assert.deepEqual(
      w.guilds.map((x) => [x.tag, x.name, x.counted, x.voided, x.held, x.bySource]),
      [
        ["IW", "Guild IW", 50, 12, 10, { extract: 30, boss: 20 }],
        ["DS", "Guild DS", 40, 0, 0, { extract: 40 }],
        [null, null, 5, 0, 0, { extract: 5 }],
      ],
      "the most counted first; voids subtracted from counted; a held row only under review; players without a guild last",
    );
    assert.equal(w.guilds[0]!.guildId, g.toLowerCase());
    assert.equal(w.guilds[0]!.look?.tagColor, tagColor.hex, "B-7: the tag wears the guild's colour");
    assert.equal(w.guilds[2]!.guildId, null);
    assert.deepEqual(w.voided.map((v) => [v.tag, v.label]), [["IW", "−12 pts (rule P-7)"]], "a void names its guild");
    const journals = code("../../components/season/season-journals.tsx");
    assert.match(journals, /<WeekTotals guilds=\{w\.guilds\} \/>/, "/season prints the totals of every week");
    assert.match(journals, /sourceLines\(g\.bySource\)/, "by source through the board's open-map text");
    assert.match(journals, /<GuildTag tag=\{g\.tag\} look=\{g\.look\}/);
    assert.match(journals, /\/api\/season\/digests/, "guilds past the page's cut stay one link away");
  });

  test("published totals are read defensively: missing fields are 0, a malformed entry is skipped, unknown sources kept", () => {
    const lines = guildTotalLines({
      "": { counted: 4 },
      "9F2C0000-0000-4000-8000-000000000001": { counted: "7", voided: 2, held: null, bySource: { extract: 5, salvage: "2" } },
      broken: null,
      other: 3,
    });
    assert.deepEqual(lines, [
      { guildId: "9f2c0000-0000-4000-8000-000000000001", counted: 7, voided: 2, held: 0, bySource: { extract: 5, salvage: 2 } },
      { guildId: null, counted: 4, voided: 0, held: 0, bySource: {} },
    ]);
    assert.deepEqual(guildTotalLines(null), []);
  });

  test("/season/rules prints each resource's weight and points per unit, as the GS §2.5 table", () => {
    assert.deepEqual(
      donationUnitPoints().map((u) => [u.resources, u.w, u.points, u.fullLoad]),
      [
        [["Oil", "Water"], 1, 3, 90],
        [["Provisions", "Scrap"], 2, 6, 90],
        [["Electronics"], 3, 9, 90],
        [["Gold"], 4, 12, 84],
        [["Serum"], 5, 15, 90],
      ],
    );
    for (const r of ["oil", "water", "provisions", "scrap", "electronics", "gold", "serum"] as const) {
      const line = donationUnitPoints().find((u) => u.w === resourceW(r))!;
      assert.equal(line.points, resourceW(r) * SEASON_RULES.DONATE_PTS_PER_BP, r);
    }
    const page = code("../../app/season/rules/page.tsx");
    assert.match(page, /rule: "P-4",\s*what: "Points per unit"/);
    assert.match(page, /donationUnitPoints\(\)/);
    assert.match(page, /fullLoadText\(\)/);
    // The official terms say how long an appeal may be (appealLimitLabel — the book's BOARD.APPEAL_MAX_CHARS).
    assert.ok(officialRulesText().includes(appealLimitLabel().toLowerCase()));
  });

  test("board/me `members` lists the caller's guild like /api/season/me did, only when asked, memoized per guild", async () => {
    const season = await s1();
    const [a, b] = [await user("Rook"), await user("Kite")];
    const g = await guild("IW", [a, b]);
    await pt(season, a, g, "extract", 30, NOW - HOUR);
    await pt(season, b, g, "extract", 12, NOW - HOUR);
    const plain = await boardMe(db, a, NOW, season);
    assert.equal(plain.guild?.members, undefined, "not asked: no members' list");
    const me = await boardMe(db, a, NOW, season, { members: true });
    assert.deepEqual(
      me.guild?.members?.map((m) => [m.nickname, m.points, m.member, m.you]),
      [
        ["Rook", 30, true, true],
        ["Kite", 12, true, false],
      ],
    );
    assert.deepEqual(me.guild?.members, (await seasonMe(db, a, NOW, season)).guild?.members, "the same list as the legacy route");
    const theirs = await boardMe(db, b, NOW, season, { members: true });
    assert.deepEqual(theirs.guild?.members?.map((m) => [m.nickname, m.you]), [["Rook", false], ["Kite", true]], "`you` is per caller over the shared list");
    await pt(season, b, g, "extract", 50, NOW - MIN);
    assert.equal((await boardMe(db, a, NOW + 1_000, season, { members: true })).guild?.members?.[0]?.nickname, "Rook", "memoized for API_MEMO_MS");
    resetBoardMemo();
    assert.equal((await boardMe(db, a, NOW + 1_000, season, { members: true })).guild?.members?.[0]?.nickname, "Kite");
    const tab = code("../../components/menu/panels/guild-contribution-tab.tsx");
    assert.match(tab, /\/api\/season\/board\/me\?members=1/);
    assert.doesNotMatch(tab, /"\/api\/season\/me"/, "no second poll of the legacy route");
  });

  test("every season view reads once whatever the visibility, then polls only while the browser tab is visible", () => {
    const hook = code("../../components/season/use-visible-poll.ts");
    assert.match(hook, /new Poller\(/, "the lobby's tested schedule (poller.test.ts)");
    assert.match(hook, /p\.start\(\)/, "the first read, visible or not");
    assert.match(hook, /setActive\(enabled && visible\)/, "the interval only while the tab is visible");
    assert.match(code("../../components/season/guild-board.tsx"), /useVisiblePoll\(load, REFRESH_MS, active\)/);
    const panel = code("../../components/menu/panels/leaderboards-panel.tsx");
    assert.doesNotMatch(panel, /active=\{visible\}/, "the lobby's `visible` is the page's: it would hold back the first read");
    assert.equal(panel.match(/useVisiblePoll\(load, REFRESH_MS\)/g)?.length, 2, "Level / Kills / NPC and Season");
    assert.doesNotMatch(panel, /if \(!visible\) return;/);
    for (const f of ["guild-contribution-tab.tsx", "season-tab.tsx"]) assert.match(code(`../../components/menu/panels/${f}`), /useVisiblePoll\(load, REFRESH_MS\)/, f);
    assert.match(code("../../components/menu/panels/season-tab.tsx"), /href="\/season" target="_blank" rel="noreferrer"/, "the season page opens beside the game");
  });

  test("the board heads its columns and points a provisional table at the appeal contact; the pool share has one source", () => {
    const board = code("../../components/season/guild-board.tsx");
    assert.equal(board.match(/<ColumnHeads tab=\{tab\} \/>/g)?.length, 2, "both variants");
    assert.match(board, /tab === "season" \? seasonScoreColumnLabel\(\)/);
    assert.match(board, /data\.state === "provisional"/);
    assert.match(board, /\/season\/rules#official-contact/);
    assert.match(src("../../app/season/rules/page.tsx"), /id="official-contact"/);
    assert.equal(seasonRulesDto().poolSpendPct, poolSpendPct());
    assert.doesNotMatch(code("./season.ts"), /DEFAULT_SPLITS/);
  });
});

describe("Home on the board, no last week in week 1, server names (GS §6.1, §6.6; WP-7 → WP-15)", () => {
  test("a guild's home server shows as `Home EU-1` (guilds.home_server_id, worldServerName); none until it is set", async () => {
    const season = await s1();
    const [a, b] = [await user("Rook"), await user("Kite")];
    const [g1, g2] = [await guild("IW", [a]), await guild("DUST", [b])];
    await pt(season, a, g1, "extract", 30, NOW - HOUR);
    await pt(season, b, g2, "extract", 20, NOW - HOUR);
    await db.execute(sql`update guilds set home_server_id = 'eu1', home_set_at = ${new Date(NOW - DAY)} where id = ${g1}::uuid`);
    const dto = await publicBoard(db, { scope: "season", week: "current", now: NOW, season });
    const by = new Map(dto.rows.map((r) => [r.guildId, r.homeServer] as const));
    assert.equal(by.get(g1.toLowerCase()), "EU-1");
    assert.equal(by.get(g1.toLowerCase()), worldServerName("eu1"));
    assert.equal(by.get(g2.toLowerCase()), null, "no home server yet: no `Home`");
    const week = await publicBoard(db, { scope: "week", week: "current", now: NOW, season });
    assert.equal(week.rows.find((r) => r.guildId === g1.toLowerCase())?.homeServer, "EU-1", "the week tabs too");
    assert.match(code("../../components/season/guild-board.tsx"), /r\.homeServer && <> · Home \{r\.homeServer\}<\/>/);
  });

  test("week 1 has no last week: the `Last week` tab is empty and no own row is pinned there; week 2 shows week 1", async () => {
    const start = Math.floor(NOW / DAY) * DAY - 2 * DAY;
    await db.execute(sql`
      insert into seasons (id, name, starts_at, ends_at, rules_version, status)
      values ('tw1', 'Season W', ${new Date(start)}, ${new Date(start + SEASON_RULES.LENGTH_DAYS * DAY)}, '1.0-draft', 'live')`);
    resetSeasonCache();
    const season = (await listSeasons(db)).find((x) => x.pointsId === "tw1")!;
    const a = await user("Rook");
    const g = await guild("IW", [a]);
    await pt(season, a, g, "extract", 30, NOW - HOUR);

    const last = await publicBoard(db, { scope: "week", week: "prev", now: NOW, season });
    assert.equal(last.weekNo, 0, "no such week");
    assert.deepEqual(last.rows, [], "not week 1's live rows under `Last week`");
    assert.deepEqual(last.honor, []);
    const cur = await publicBoard(db, { scope: "week", week: "current", now: NOW, season });
    assert.equal(cur.weekNo, 1);
    assert.equal(cur.rows[0]?.counted, 30);
    assert.equal(last.state, cur.state, "the header's season state is the same");
    assert.ok(last.pool !== null, "and the pool");

    const me = await boardMe(db, a, NOW, season, { weeks: true });
    assert.equal(me.guild?.weekRows?.current?.counted, 30);
    assert.equal(me.guild?.weekRows?.prev, null, "no pinned row under `Last week` in week 1");
    assert.equal(ownRowOf(me.guild, "last"), null);

    resetBoardMemo();
    const later = NOW + 6 * DAY; // week 2
    const wk2 = await publicBoard(db, { scope: "week", week: "prev", now: later, season });
    assert.equal(wk2.weekNo, 1);
    assert.equal(wk2.rows[0]?.counted, 30, "week 2: `Last week` is week 1");
    assert.equal((await boardMe(db, a, later, season, { weeks: true })).guild?.weekRows?.prev?.counted, 30);
  });

  test("the header names the tab's week and says whose PvP is provisional; nothing for a week that does not exist", () => {
    assert.deepEqual(weekHeaderBits({ scope: "week", weekNo: 3, weekClosed: false }, "week"), {
      week: "Week 3",
      provisional: "PvP of this week is provisional until the week closes",
    });
    assert.deepEqual(weekHeaderBits({ scope: "week", weekNo: 2, weekClosed: false }, "last"), {
      week: "Week 2",
      provisional: "PvP of last week is provisional until the week is closed",
    });
    assert.deepEqual(weekHeaderBits({ scope: "week", weekNo: 2, weekClosed: true }, "last"), { week: "Week 2", provisional: null });
    assert.deepEqual(weekHeaderBits({ scope: "week", weekNo: 0, weekClosed: false }, "last"), { week: null, provisional: null });
    assert.deepEqual(weekHeaderBits({ scope: "season", weekNo: 4, weekClosed: false }, "season"), { week: null, provisional: null });
    const board = code("../../components/season/guild-board.tsx");
    assert.match(board, /weekHeaderBits\(data, tab\)/);
    assert.doesNotMatch(board, /PvP of this week/, "the text lives in board-text.ts");
  });

  test("the journals print server names, the guild window reads the pool share from the split, the snapshot names no clock", () => {
    const journals = code("../../components/season/season-journals.tsx");
    assert.match(journals, /worldServerName\(t\.server\)/, "open world by server");
    assert.match(journals, /worldServerName\(x\.server\)/, "events by server");
    assert.doesNotMatch(journals, /\{t\.server\}: level|>\{x\.server\}</, "never the raw id as text (keys may use it)");
    const panel = code("../../components/menu/panels/guild-panel.tsx");
    assert.match(panel, /spendShareWord\(poolSpendPct\(\)\)\.toLowerCase\(\)\} of it goes to the season prize pool/);
    assert.doesNotMatch(panel, /half of it goes/i);
    assert.equal(spendShareWord(poolSpendPct()).toLowerCase(), "half", "today's split: half of every spend");
    assert.doesNotMatch(code("../../components/season/daily-standings.tsx"), /past midnight|00:10/, "the cron's time is in deploy/cron/schedule.json");
  });
});

describe("review fixes: the season's prize column on the week tabs, the daily list's size", () => {
  test("`This week` prints each guild's season prize place, not its place in the week (GS §6.1, §7.2)", async () => {
    const season = await s1();
    const [a, b] = [await user("Rook"), await user("Kite")];
    const [ga, gb] = [await guild("IW", [a]), await guild("DUST", [b])];
    // IW leads the season (an old big week), DUST leads this week.
    await pt(season, a, ga, "extract", 100, S1_START + WEEK + DAY);
    await pt(season, a, ga, "extract", 30, NOW - HOUR);
    await pt(season, b, gb, "extract", 60, NOW - HOUR);

    const seasonTab = await publicBoard(db, { scope: "season", week: "current", now: NOW, season });
    assert.deepEqual(seasonTab.rows.map((r) => [r.guildId, r.pos, r.prizeRank]), [
      [ga.toLowerCase(), 1, 1],
      [gb.toLowerCase(), 2, 2],
    ]);
    const week = await publicBoard(db, { scope: "week", week: "current", now: NOW, season });
    assert.deepEqual(
      week.rows.map((r) => [r.guildId, r.pos, r.prizeRank]),
      [
        [gb.toLowerCase(), 1, 2],
        [ga.toLowerCase(), 2, 1],
      ],
      "the week's leader is still 2nd for the prize; the season's leader keeps 1st",
    );
    assert.ok(week.rows.every((r) => r.prizeEligible !== null), "eligible counts by the season's places");

    const me = await boardMe(db, b, NOW, season, { weeks: true });
    assert.equal(me.guild?.weekRows?.current?.pos, 1);
    assert.equal(me.guild?.weekRows?.current?.prizeRank, 2, "the pinned own row of a week tab too");
    assert.match(code("../../components/season/guild-board.tsx"), /tab === "season" && r\.prizeRank !== null/, "medals colour the season tab only");
  });

  test("board/me `journal: false` (the board, the Season tab): the guild block and the pass without the caller's journal", async () => {
    const season = await s1();
    const a = await user("Rook");
    const g = await guild("IW", [a]);
    await pt(season, a, g, "extract", 30, NOW - HOUR);
    const full = await boardMe(db, a, NOW, season, { weeks: true });
    const slim = await boardMe(db, a, NOW, season, { weeks: true, journal: false });
    assert.equal(full.journal, true);
    assert.equal(full.rows.length, 1);
    assert.equal(full.seasonCounted, 30);
    assert.deepEqual([slim.journal, slim.rows, slim.week.bySource, slim.seasonCounted], [false, [], [], 0], "nothing of the journal is read");
    assert.deepEqual(slim.guild?.row, full.guild?.row, "the guild row is the same");
    assert.deepEqual(slim.guild?.weekRows, full.guild?.weekRows);
    assert.deepEqual([slim.pass, slim.account, slim.weekNo], [full.pass, full.account, full.weekNo]);
    assert.match(code("../../components/season/guild-board.tsx"), /\/api\/season\/board\/me\?journal=0/, "the board polls the slim answer");
    assert.match(code("../../components/menu/panels/season-tab.tsx"), /\/api\/season\/board\/me\?journal=0/, "the Season tab too");
    assert.doesNotMatch(code("../../components/menu/panels/guild-contribution-tab.tsx"), /journal=0/, "Contribution prints the journal");
  });

  test("Daily standings list the snapshot's first BOARD.TOP guilds (phones render the list)", async () => {
    const season = await s1();
    const day = new Date(NOW - DAY).toISOString().slice(0, 10);
    const n = SEASON_RULES.BOARD.TOP + 5;
    for (let k = 1; k <= n; k++) {
      await db.execute(sql`
        insert into season_board_daily (season_id, day, guild_id, pos, score, week_counted, week, week_pos)
        values (${season.pointsId}, ${day}::date, ${randomUUID()}::uuid, ${k}, ${1_000 - k}, 0, null, null)`);
    }
    const dto = await dailyStandings(db, NOW, day, season);
    assert.equal(dto.rows.length, SEASON_RULES.BOARD.TOP);
    assert.deepEqual([dto.rows[0]!.pos, dto.rows.at(-1)!.pos], [1, SEASON_RULES.BOARD.TOP]);
    assert.match(code("../../components/season/daily-standings.tsx"), /if \(my !== seq\.current\) return;/, "a slow answer for an older pick never lands");
  });
});
