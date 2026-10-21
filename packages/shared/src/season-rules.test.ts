import { test } from "node:test";
import assert from "node:assert/strict";
import { XP } from "./economy.js";
import { mulberry32 } from "./rng.js";
import { LOAD, RES_EVENT_KINDS, canContest, unitsForLoad } from "./resource-events.js";
import {
  SEASON_RULES,
  type ContestGuild,
  type ContestHit,
  contestDamage,
  contestedFor,
  qualifiedRival,
  ZERO_REASON_LABEL,
  ZERO_REASON_RULE,
  accountWeekCredit,
  bossPoints,
  compareGuilds,
  deepestTier,
  donateDeadline,
  extractPoints,
  guildWeek,
  isScoreHolder,
  lootValueOf,
  p1Reason,
  prorate,
  pvpCounts,
  pvpVictimStakeMin,
  pvpWeekCuts,
  rowCap,
  scoreHolders,
  seasonEndsAt,
  seasonPhaseAt,
  seasonSchedule,
  seasonScore,
  seasonWeekBounds,
  seasonWeekNo,
  sisterGuilds,
  sisterRemoved,
  sumPoints,
  tieStep,
  trophyDailyCredit,
  unitPoints,
  zeroReasonLabel,
  type DonatedUnit,
  type GuildStanding,
  type MembershipSpan,
  type PvpKillInput,
} from "./season-rules.js";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const START = Date.UTC(2026, 10, 2);

// ---------------------------------------------------------------- the GS §9 example, reproduced

test("GS §9.2: a week of [IW] and [DUST] — S, the knee and W", () => {
  const iwMembers = 8 * 920 + 10 * 215 + 2 * 50;
  const iwVerified = 14 * 7 * SEASON_RULES.VERIFIED_DAILY;
  assert.equal(iwMembers, 9_610);
  assert.equal(iwVerified, 490);
  const iwS = iwMembers + iwVerified;
  assert.equal(iwS, 10_100);
  assert.equal(guildWeek(iwS), 8_630);
  const dustS = 2 * 440 + 6 * 215 + 6 * 50 + 5 * 5 * SEASON_RULES.VERIFIED_DAILY;
  assert.equal(dustS, 2_595);
  assert.equal(guildWeek(dustS), 2_595);
  // P-12 check of [IW]: PvP 1 370 of non-PvP 8 730 (spread over victim guilds) — no cut.
  const cuts = pvpWeekCuts({
    nonPvp: 8_730,
    byVictim: [
      { victimGuildId: "DUST", pvp: 250, victimNonPvp: 2_500 },
      { victimGuildId: "G2", pvp: 600, victimNonPvp: 9_000 },
      { victimGuildId: "G3", pvp: 520, victimNonPvp: 8_000 },
    ],
  });
  assert.deepEqual(cuts.victimCuts, []);
  assert.equal(cuts.shareCut, 0);
  assert.equal(cuts.pvpAfter, 1_370);
  // A season of ten such weeks: ~86 000.
  assert.equal(seasonScore(Array.from({ length: 15 }, (_, k) => (k < 10 ? 8_630 : 1_000))), 86_300);
});

test("GS §9.3: control scenarios A, B, D", () => {
  assert.equal(guildWeek(9_610), 8_483); // A: no verified
  assert.equal(guildWeek(20 * 60 + 20 * 5 * 7), 1_900); // B: 20 passive verified
  assert.equal(guildWeek(9_200 + 700), 8_570); // D: split in two
  assert.equal(guildWeek(18_400 + 700), 11_330); // D: one guild
});

const own = (o: Partial<DonatedUnit> = {}): DonatedUnit => ({
  w: 1, mg: "IW", acq: ["mint"], extractedBy: "rook", exitGuildId: "IW", inGuildAtExit: true, mintedThisSeason: true,
  deadlineAt: START + 8 * DAY, homeServer: true, contested: true, clean: true, ...o,
});
const ctxIW = { donorId: "rook", guildId: "IW", donorInGuild: true, donatedAt: START + 5 * DAY };

test("GS §9.4: oil on T3 — donations 360 / 270 / 36, uncontested 225 instead of 450", () => {
  const iw = Array.from({ length: 120 }, () => unitPoints(own(), ctxIW));
  assert.deepEqual(sumPoints(iw), { raw: 360, points: 360 });
  const ctxDust = { donorId: "kite", guildId: "DUST", donorInGuild: true, donatedAt: START + 5 * DAY };
  const dustOwn = Array.from({ length: 90 }, () => unitPoints(own({ mg: "DUST", extractedBy: "kite", exitGuildId: "DUST" }), ctxDust));
  assert.equal(sumPoints(dustOwn).points, 270);
  // 24 barrels taken off an [IW] porter killed by [DUST]: trophies at 50 %, no contest multiplier.
  const trophies = Array.from({ length: 24 }, () =>
    unitPoints(own({ mg: "IW", acq: ["mint", "pass", "corpse_kill"], tg: "DUST", killCounts: true, extractedBy: "kite", exitGuildId: "DUST", contested: false }), ctxDust),
  );
  assert.ok(trophies.every((t) => t.source === "trophy"));
  const tsum = sumPoints(trophies).points;
  assert.equal(tsum, 36);
  assert.deepEqual(trophyDailyCredit(tsum, 0), { raw: 36, points: 36, reason: null });
  // Without [DUST]: 150 barrels × 1 × 3 × 0.5.
  const alone = Array.from({ length: 150 }, () => unitPoints(own({ contested: false }), ctxIW));
  assert.ok(alone.every((u) => u.reason === "uncontested"));
  assert.equal(sumPoints(alone).points, 225);
  assert.equal(sumPoints(Array.from({ length: 150 }, () => unitPoints(own(), ctxIW))).points, 450);
});

test("GS §9.5: Rook's session log — 123 raw, 113 counted (no verified bonus since 21.10)", () => {
  const ex = extractPoints({ extracted: true, onMapMs: 31 * MIN, tierMs: [12 * MIN, 9 * MIN, 10 * MIN, 0], lootValue: 1_830, lowStake: false });
  assert.deepEqual(ex, { raw: 38, points: 38, reason: null });
  const kill: PvpKillInput = {
    tier: 3, killerExtracted: true, killerGuildId: "IW", victimGuildId: "DUST", victimGuildAgeMs: 30 * DAY, victimGuildNonPvp7d: 2_595,
    victimLevel: 12, victimAccountAgeMs: 40 * DAY, pairKills24h: 0, teammates: false, victimStakeCents: 1_140, victimOnMapMs: 9 * MIN,
    victimCountedToday: 0, killerCountedToday: 0, pairGuildCountedToday: 0,
  };
  const kite = pvpCounts(kill);
  assert.deepEqual(kite, { raw: 15, points: 15, reason: null });
  const moss = pvpCounts({ ...kill, tier: 2, victimStakeCents: 400, victimCountedToday: 1, killerCountedToday: 1, pairGuildCountedToday: 1 });
  assert.deepEqual(moss, { raw: 10, points: 0, reason: "victim_daily" });
  const donate = sumPoints(Array.from({ length: 20 }, () => unitPoints(own(), ctxIW)));
  assert.equal(donate.points, 60);
  const rows = [ex, kite, moss, donate];
  assert.equal(rows.reduce((s, r) => s + r.raw, 0), 123);
  assert.equal(rows.reduce((s, r) => s + r.points, 0), 113);
});

test("Z-9 sister guilds: any one condition; the lower guild of each pair is marked", () => {
  const z = SEASON_RULES.Z9;
  const none = { mixedSquadShare: 0, handoffPairs: 0, sharedWalletRoots: 0 };
  assert.equal(sisterGuilds(none), false);
  assert.equal(sisterGuilds({ ...none, mixedSquadShare: z.MIXED_SQUAD_SHARE }), true);
  assert.equal(sisterGuilds({ ...none, mixedSquadShare: z.MIXED_SQUAD_SHARE - 0.001 }), false);
  assert.equal(sisterGuilds({ ...none, handoffPairs: z.HANDOFF_PAIRS }), true);
  assert.equal(sisterGuilds({ ...none, handoffPairs: z.HANDOFF_PAIRS - 1 }), false);
  assert.equal(sisterGuilds({ ...none, sharedWalletRoots: 1 }), true);
  // Board A > B > C > D; pairs A–B and B–C: B and C are marked, A and D are not.
  assert.deepEqual([...sisterRemoved(["A", "B", "C", "D"], [["A", "B"], ["C", "B"]])].sort(), ["B", "C"]);
  // A pair only removes its lower guild: with C–B and A > C > B, C keeps it.
  assert.deepEqual([...sisterRemoved(["A", "C", "B"], [["C", "B"]])], ["B"]);
  assert.equal(sisterRemoved(["A"], [["A", "X"], ["A", "A"]]).size, 0);
});

// ---------------------------------------------------------------- formulas and properties

test("P-3 extract: depth, loot cap, short session, free kit, not extracted", () => {
  const base = { extracted: true, onMapMs: 20 * MIN, tierMs: [20 * MIN, 0, 0, 0], lootValue: 0, lowStake: false };
  assert.deepEqual(extractPoints(base), { raw: 5, points: 5, reason: null });
  assert.equal(extractPoints({ ...base, tierMs: [5 * MIN, 5 * MIN, 5 * MIN, 5 * MIN], lootValue: 99_999 }).points, SEASON_RULES.EXTRACT.MAX);
  // Under DEPTH_MIN_MS on T4 the depth is T3's.
  assert.equal(deepestTier([0, 0, SEASON_RULES.DEPTH_MIN_MS, SEASON_RULES.DEPTH_MIN_MS - 1]), 3);
  assert.equal(deepestTier([0, 0, 0, 0]), 1);
  assert.deepEqual(extractPoints({ ...base, onMapMs: 8 * MIN - 1 }), { raw: 5, points: 0, reason: "short_session" });
  assert.deepEqual(extractPoints({ ...base, extracted: false }), { raw: 5, points: 0, reason: "not_extracted" });
  assert.deepEqual(extractPoints({ ...base, tierMs: [0, 0, 4 * MIN, 0], lootValue: 1_830, lowStake: true }), { raw: 38, points: 19, reason: "low_stake" });
});

test("P-2 raid-found loot value: only what this player first picked up in this session", () => {
  const items = [
    { def: "rifle", qty: 1, rarity: 1, durPct: 80, origin: "mint", foundBy: "u", foundEntryId: "e" },
    { def: "rifle", qty: 1, rarity: 1, durPct: 80, origin: "loadout", foundBy: "u", foundEntryId: "e" },
    { def: "rifle", qty: 1, rarity: 1, durPct: 80, origin: "mint", foundBy: "other", foundEntryId: "e" },
    { def: "rifle", qty: 1, rarity: 1, durPct: 80, origin: "mint", foundBy: "u", foundEntryId: "old" },
    { def: "rifle", qty: 1, rarity: 1, durPct: 80, origin: "mint", foundBy: "u", foundEntryId: "e", scoredAt: 5 },
    { def: "rifle", qty: 1, rarity: 1, durPct: 80, origin: "alpha", foundBy: "u", foundEntryId: "e", clean: false },
    { def: "junk_battery", qty: 3, rarity: 1, durPct: 0, foundBy: "u" },
    { def: "junk_gpu", qty: 1, rarity: 3, durPct: 0, foundBy: "other" },
    { def: "junk_dogtag", qty: 1, rarity: 1, durPct: 0, foundBy: "u" },
  ];
  // 500 × 80 % + 3 × 110.
  assert.equal(lootValueOf(items, "u", "e"), 400 + 330);
});

test("P-1: staff, no guild, guild changed, level", () => {
  const ok = { entryGuildId: "G", guildIdNow: "G", level: 9, staff: false };
  assert.equal(p1Reason(ok), null);
  assert.equal(p1Reason({ ...ok, staff: true }), "staff");
  assert.equal(p1Reason({ ...ok, entryGuildId: null }), "no_guild");
  assert.equal(p1Reason({ ...ok, guildIdNow: "H" }), "guild_changed");
  assert.equal(p1Reason({ ...ok, guildIdNow: null }), "guild_changed");
  assert.equal(p1Reason({ ...ok, level: 4 }), "level");
});

test("P-4 / P-5: every donate condition gives its own zero reason", () => {
  assert.deepEqual(unitPoints(own(), ctxIW), { source: "donate", raw: 3, points: 3, reason: null });
  assert.equal(unitPoints(own({ extractedBy: "alt" }), ctxIW).reason, "foreign_resource");
  assert.equal(unitPoints(own({ exitGuildId: "DUST" }), ctxIW).reason, "guild_changed");
  assert.equal(unitPoints(own({ inGuildAtExit: false }), ctxIW).reason, "guild_changed");
  assert.equal(unitPoints(own(), { ...ctxIW, donorInGuild: false }).reason, "guild_changed");
  assert.equal(unitPoints(own({ mg: null }), ctxIW).reason, "foreign_resource");
  assert.equal(unitPoints(own({ acq: ["mint", "ground_gift"] }), ctxIW).reason, "foreign_resource");
  assert.equal(unitPoints(own({ acq: ["mint", "corpse_free", "pass"] }), ctxIW).reason, "foreign_resource");
  assert.equal(unitPoints(own({ acq: ["mint", "pass", "pass"] }), ctxIW).reason, null);
  assert.equal(unitPoints(own(), { ...ctxIW, donatedAt: START + 9 * DAY }).reason, "late_donation");
  assert.equal(unitPoints(own({ mintedThisSeason: false }), ctxIW).reason, "late_donation");
  assert.equal(unitPoints(own({ homeServer: false }), ctxIW).reason, "home_server");
  // GS §4.5: a unit that sat in the guild storage scores 0 even when its extractor takes it back and donates it.
  assert.deepEqual(unitPoints(own({ clean: false }), ctxIW), { source: "donate", raw: 3, points: 0, reason: "foreign_resource" });
  assert.deepEqual(unitPoints(own({ contested: false }), ctxIW), { source: "donate", raw: 3, points: 1.5, reason: "uncontested" });
  // Trophy needs a corpse_kill by G that passes P-7.
  const kill = own({ mg: "DUST", acq: ["mint", "corpse_kill"], tg: "IW", killCounts: true });
  assert.deepEqual(unitPoints(kill, ctxIW), { source: "trophy", raw: 1.5, points: 1.5, reason: null });
  assert.equal(unitPoints({ ...kill, killCounts: false }, ctxIW).reason, "foreign_resource");
  assert.equal(unitPoints({ ...kill, tg: "XYZ" }, ctxIW).reason, "foreign_resource");
  assert.equal(unitPoints({ ...kill, clean: false }, ctxIW).reason, "foreign_resource");
  assert.deepEqual(trophyDailyCredit(30, 80), { raw: 30, points: 20, reason: "trophy_daily" });
  // Full load: 90 points of any resource, 84 of gold.
  for (const w of [1, 2, 3, 5]) assert.equal(unitsForLoad(w, LOAD.MAX) * w * SEASON_RULES.DONATE_PTS_PER_BP, 90);
  assert.equal(unitsForLoad(4, LOAD.MAX) * 4 * SEASON_RULES.DONATE_PTS_PER_BP, 84);
  // P-10: donate ≤ cap × w × 3 of the dearest event of the tier — a T4 Serum Lab 400 × 5 × 3 = 6 000; trophy half.
  assert.equal(rowCap("donate", 4), 6_000);
  assert.equal(rowCap("trophy", 4), 3_000);
  // By kind: the event's own cap × w × 3 — T4 electronics 400 × 3 × 3 = 3 600, oil 400 × 1 × 3 = 1 200.
  assert.equal(rowCap("donate", 4, "crash"), 3_600);
  assert.equal(rowCap("trophy", 4, "crash"), 1_800);
  assert.equal(rowCap("donate", 4, "oil"), 1_200);
  assert.equal(rowCap("donate", 3, "vault"), 3_600);
  assert.equal(rowCap("donate", 4, "lab"), 6_000);
  // An event planned under the other reading ("bp") is bounded by its own cap: T4 electronics 133 × 3 × 3 = 1 197.
  assert.equal(rowCap("donate", 4, "crash", 133), 1_197);
  assert.equal(rowCap("donate", 2, "lab"), 0);
  assert.equal(rowCap("donate", 1, "oil"), 0);
  for (const t of [2, 3, 4] as const) {
    for (const k of RES_EVENT_KINDS) assert.ok(rowCap("donate", t, k) <= rowCap("donate", t), `T${t} ${k} ≤ the tier bound`);
  }
  assert.equal(rowCap("boss"), 240);
  assert.equal(rowCap("pvp"), 200);
  assert.equal(rowCap("extract"), 60);
});

test("P-6 boss (P-8 verified daily is gone, 21.10)", () => {
  assert.deepEqual(bossPoints({ tier: 3, share: 0.5, extracted: true }), { raw: 22.5, points: 22.5, reason: null });
  assert.equal(bossPoints({ tier: 4, share: 0.09, extracted: true }).points, 0);
  assert.equal(bossPoints({ tier: 4, share: 0.09, extracted: true }).reason, "boss_share");
  // P-10: the exit's boss row sums the fractions and rounds down once — 16.65 + 16.65 = 33, not 16 + 16.
  const hit = bossPoints({ tier: 3, share: 0.37, extracted: true });
  assert.deepEqual(sumPoints([hit, hit]), { raw: 33, points: 33 });
  assert.ok(sumPoints([hit, hit, hit, hit]).points <= rowCap("boss"));
  assert.deepEqual(bossPoints({ tier: 2, share: 1, extracted: false }), { raw: 30, points: 0, reason: "not_extracted" });
  assert.equal(bossPoints({ tier: 1, share: 1, extracted: true }).points, 0);
  assert.equal(bossPoints({ tier: 4, share: 1, extracted: true, chemist: true }).points, 0);
});

test("P-7: every PvP condition gives its own zero reason", () => {
  const k: PvpKillInput = {
    tier: 2, killerExtracted: true, killerGuildId: "A", victimGuildId: "B", victimGuildAgeMs: 4 * DAY, victimGuildNonPvp7d: 1_000,
    victimLevel: 5, victimAccountAgeMs: 4 * DAY, pairKills24h: 1, teammates: false, victimStakeCents: 150, victimOnMapMs: 3 * MIN,
    victimCountedToday: 0, killerCountedToday: 9, pairGuildCountedToday: 9,
  };
  assert.deepEqual(pvpCounts(k), { raw: 10, points: 10, reason: null });
  assert.equal(pvpCounts({ ...k, killerExtracted: false }).reason, "not_extracted");
  assert.equal(pvpCounts({ ...k, victimGuildId: null }).reason, "victim_guild");
  assert.equal(pvpCounts({ ...k, victimGuildId: "A" }).reason, "victim_guild");
  assert.equal(pvpCounts({ ...k, victimGuildAgeMs: 71 * 3_600_000 }).reason, "victim_guild");
  assert.equal(pvpCounts({ ...k, victimGuildNonPvp7d: 999 }).reason, "victim_guild");
  assert.equal(pvpCounts({ ...k, victimLevel: 4 }).reason, "victim_unranked");
  assert.equal(pvpCounts({ ...k, victimAccountAgeMs: DAY }).reason, "victim_unranked");
  assert.equal(pvpCounts({ ...k, pairKills24h: 2 }).reason, "victim_unranked");
  assert.equal(pvpCounts({ ...k, teammates: true }).reason, "victim_unranked");
  assert.equal(pvpCounts({ ...k, victimOnMapMs: 3 * MIN - 1 }).reason, "victim_unranked");
  assert.equal(pvpCounts({ ...k, victimStakeCents: 149 }).reason, "victim_no_stake");
  assert.equal(pvpCounts({ ...k, tier: 4, victimStakeCents: 599 }).reason, "victim_no_stake");
  assert.equal(pvpCounts({ ...k, tier: 4, victimStakeCents: 600 }).points, 20);
  assert.equal(pvpCounts({ ...k, victimCountedToday: 1 }).reason, "victim_daily");
  assert.equal(pvpCounts({ ...k, killerCountedToday: 10 }).reason, "killer_daily");
  assert.equal(pvpCounts({ ...k, pairGuildCountedToday: 10 }).reason, "pair_daily");
  assert.deepEqual([1, 2, 3, 4].map((t) => pvpVictimStakeMin(t as 1 | 2 | 3 | 4)), [150, 150, 300, 600]);
});

test("P-11 / P-12: account week limit and PvP cuts spread over rows", () => {
  assert.deepEqual(accountWeekCredit(100, 2_950), { raw: 100, points: 50, reason: "account_week_max" });
  assert.deepEqual(accountWeekCredit(100, 0), { raw: 100, points: 100, reason: null });
  const c = pvpWeekCuts({ nonPvp: 2_000, byVictim: [{ victimGuildId: "B", pvp: 400, victimNonPvp: 1_500 }, { victimGuildId: "C", pvp: 450, victimNonPvp: 9_000 }] });
  // (a) B: 400 > 150 → cut 250; (b) 600 > 500 → cut 100.
  assert.deepEqual(c.victimCuts, [{ victimGuildId: "B", cut: 250 }]);
  assert.equal(c.shareCut, 100);
  assert.equal(c.pvpAfter, 500);
  assert.deepEqual(prorate([10, 10, 5], 10), [4, 4, 2]);
  assert.deepEqual(prorate([1, 1, 1], 2), [1, 1, 0]);
  assert.deepEqual(prorate([3, 0], 9), [3, 0]);
});

test("P-12 review fix: one allowance per victim guild, however its PvP comes in", () => {
  // B's 400 PvP passed as two entries must be cut like one: 10 % of 1 500 = 150 allowed, not 2 × 150.
  const split = pvpWeekCuts({
    nonPvp: 10_000,
    byVictim: [{ victimGuildId: "B", pvp: 200, victimNonPvp: 1_500 }, { victimGuildId: "B", pvp: 200, victimNonPvp: 1_500 }],
  });
  const whole = pvpWeekCuts({ nonPvp: 10_000, byVictim: [{ victimGuildId: "B", pvp: 400, victimNonPvp: 1_500 }] });
  assert.deepEqual(split, whole);
  assert.deepEqual(whole.victimCuts, [{ victimGuildId: "B", cut: 250 }]);
  assert.equal(whole.pvpAfter, 150);
});

test("P-13 / P-14: the knee and the best 10 weeks", () => {
  assert.equal(guildWeek(0), 0);
  assert.equal(guildWeek(8_000), 8_000);
  assert.equal(guildWeek(8_001), 8_000);
  assert.equal(guildWeek(8_004), 8_001);
  assert.equal(guildWeek(-5), 0);
  // W never decreases with S and never runs away above K.
  let prev = -1;
  for (let s = 0; s < 30_000; s += 37) {
    const w = guildWeek(s);
    assert.ok(w >= prev && w <= s);
    prev = w;
  }
  assert.equal(seasonScore([1, 2, 3]), 6);
  assert.equal(seasonScore(Array.from({ length: 15 }, (_, k) => k + 1)), 15 + 14 + 13 + 12 + 11 + 10 + 9 + 8 + 7 + 6);
});

test("P-15: compareGuilds is a strict total order", () => {
  const rng = mulberry32(42);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
  const gs: GuildStanding[] = Array.from({ length: 300 }, (_, k) => ({
    guildId: `g${String(k).padStart(3, "0")}`,
    score: pick([0, 1_000, 5_000, 5_000, 86_300]),
    reachedAt: pick([null, 10, 20, 20]),
    donatePoints: pick([0, 60, 60, 360]),
    foundedAt: pick([1, 2, 2]),
  }));
  for (const a of gs) assert.equal(compareGuilds(a, a), 0);
  for (let n = 0; n < 4_000; n++) {
    const a = pick(gs);
    const b = pick(gs);
    const c = pick(gs);
    if (a !== b) {
      assert.notEqual(compareGuilds(a, b), 0);
      assert.equal(Math.sign(compareGuilds(a, b)), -Math.sign(compareGuilds(b, a)));
    }
    if (compareGuilds(a, b) < 0 && compareGuilds(b, c) < 0) assert.ok(compareGuilds(a, c) < 0);
  }
  const sorted = [...gs].sort(compareGuilds);
  for (let k = 1; k < sorted.length; k++) assert.ok(compareGuilds(sorted[k - 1]!, sorted[k]!) < 0);
  const a: GuildStanding = { guildId: "a", score: 10, reachedAt: 5, donatePoints: 0, foundedAt: 0 };
  assert.equal(tieStep(a, { ...a, guildId: "b", score: 11 }), null);
  assert.equal(tieStep(a, { ...a, guildId: "b", reachedAt: 6 }), "reached_at");
  assert.equal(tieStep(a, { ...a, guildId: "b", donatePoints: 1 }), "donate");
  assert.equal(tieStep(a, { ...a, guildId: "b", foundedAt: 1 }), "founded");
  assert.equal(tieStep(a, { ...a, guildId: "b" }), "guild_id");
  assert.ok(compareGuilds(a, { ...a, guildId: "b", reachedAt: null }) < 0);
});

test("M-8: score holders before and after the roster lock", () => {
  const LOCK = 1_000;
  const spans: MembershipSpan[] = [
    { userId: "stay", guildId: "G", joinedAt: 0, endedAt: null, end: null },
    { userId: "leftEarly", guildId: "G", joinedAt: 0, endedAt: 400, end: "left" },
    { userId: "leftLate", guildId: "G", joinedAt: 0, endedAt: 1_500, end: "left" },
    { userId: "kicked", guildId: "G", joinedAt: 0, endedAt: 400, end: "kicked" },
    { userId: "kickedMoved", guildId: "G", joinedAt: 0, endedAt: 400, end: "kicked" },
    { userId: "kickedMoved", guildId: "H", joinedAt: 600, endedAt: null, end: null },
    { userId: "kickedLate", guildId: "G", joinedAt: 0, endedAt: 1_200, end: "kicked" },
    { userId: "kickedLate", guildId: "H", joinedAt: 1_300, endedAt: null, end: null },
    { userId: "lateJoin", guildId: "G", joinedAt: 1_100, endedAt: null, end: null },
    { userId: "mover", guildId: "H", joinedAt: 0, endedAt: 500, end: "left" },
    { userId: "mover", guildId: "G", joinedAt: 700, endedAt: null, end: null },
  ];
  assert.deepEqual(scoreHolders(spans, "G", 300, LOCK), ["kicked", "kickedLate", "kickedMoved", "leftEarly", "leftLate", "stay"]);
  assert.deepEqual(scoreHolders(spans, "G", 900, LOCK), ["kicked", "kickedLate", "leftLate", "mover", "stay"]);
  // After the lock: the roster at T−21 in full — leavers and the kicked stay, later joiners do not.
  assert.deepEqual(scoreHolders(spans, "G", 2_000, LOCK), ["kicked", "kickedLate", "leftLate", "mover", "stay"]);
  const of = (u: string) => spans.filter((s) => s.userId === u);
  assert.equal(isScoreHolder(of("lateJoin"), "G", 2_000, LOCK), false);
  assert.equal(isScoreHolder(of("kickedMoved"), "G", 500, LOCK), true);
  assert.equal(isScoreHolder(of("kickedMoved"), "G", 600, LOCK), false);
  assert.equal(isScoreHolder(of("mover"), "H", 300, LOCK), true);
  assert.equal(isScoreHolder(of("mover"), "H", 600, LOCK), false);
});

test("M-8 review fix: the latest membership decides — an old kick does not survive a return and a voluntary leave", () => {
  const LOCK = 1_000;
  // Kicked, came back, then left of their own will (and stays guildless): M-4 — the points leave the
  // score; before the fix the old kick kept it.
  const back: MembershipSpan[] = [
    { userId: "u", guildId: "G", joinedAt: 0, endedAt: 100, end: "kicked" },
    { userId: "u", guildId: "G", joinedAt: 200, endedAt: 300, end: "left" },
  ];
  assert.equal(isScoreHolder(back, "G", 150, LOCK), true);
  assert.equal(isScoreHolder(back, "G", 250, LOCK), true);
  assert.equal(isScoreHolder(back, "G", 400, LOCK), false);
  assert.equal(isScoreHolder(back, "G", 2_000, LOCK), false);
  assert.deepEqual(scoreHolders(back, "G", 2_000, LOCK), []);
  // Left, came back, then kicked: the kick is the latest end — a holder until another guild.
  const kickedLast: MembershipSpan[] = [
    { userId: "u", guildId: "G", joinedAt: 0, endedAt: 100, end: "left" },
    { userId: "u", guildId: "G", joinedAt: 200, endedAt: 300, end: "kicked" },
  ];
  assert.equal(isScoreHolder(kickedLast, "G", 400, LOCK), true);
  assert.equal(isScoreHolder(kickedLast, "G", 2_000, LOCK), true);
  // A disband ends it as well, even after an earlier kick.
  const disbanded: MembershipSpan[] = [
    { userId: "u", guildId: "G", joinedAt: 0, endedAt: 100, end: "kicked" },
    { userId: "u", guildId: "G", joinedAt: 200, endedAt: 300, end: "disbanded" },
  ];
  assert.equal(isScoreHolder(disbanded, "G", 400, LOCK), false);
  // Joining another guild at the very instant of the kick counts as joining another guild.
  const sameMs: MembershipSpan[] = [
    { userId: "u", guildId: "G", joinedAt: 0, endedAt: 100, end: "kicked" },
    { userId: "u", guildId: "H", joinedAt: 100, endedAt: null, end: null },
  ];
  assert.equal(isScoreHolder(sameMs, "G", 100, LOCK), false);
  assert.equal(isScoreHolder(sameMs, "G", 99, LOCK), true);
});

const sched = seasonSchedule(START);
test("§1 season time: weeks, schedule, phases, the donate deadline", () => {
  const T = seasonEndsAt(START);
  assert.equal(T - START, 100 * DAY);
  assert.equal(seasonWeekNo(START, START), 1);
  assert.equal(seasonWeekNo(START, START + 7 * DAY - 1), 1);
  assert.equal(seasonWeekNo(START, START + 7 * DAY), 2);
  assert.equal(seasonWeekNo(START, START + 98 * DAY), 15);
  assert.equal(seasonWeekNo(START, T - 1), 15);
  assert.equal(seasonWeekNo(START, T), null);
  assert.equal(seasonWeekNo(START, START - 1), null);
  const w15 = seasonWeekBounds(START, 15);
  assert.equal(w15.end - w15.start, 2 * DAY);
  assert.equal(sched.rosterLockAt, T - 21 * DAY);
  assert.equal(sched.walletLockAt, T - 14 * DAY);
  assert.equal(sched.finalAt, T + 8 * DAY);
  assert.equal(seasonPhaseAt(START, START - 1), "upcoming");
  assert.equal(seasonPhaseAt(START, START + DAY), "live");
  assert.equal(seasonPhaseAt(START, T + 1), "closing");
  assert.equal(seasonPhaseAt(START, T + 2 * DAY), "review");
  assert.equal(seasonPhaseAt(START, T + 6 * DAY), "provisional");
  assert.equal(seasonPhaseAt(START, T + 8 * DAY), "final");
  assert.equal(donateDeadline(START, START + 3 * DAY), START + 7 * DAY + SEASON_RULES.DONATE_GRACE_MS);
  assert.equal(donateDeadline(START, T - MIN), T + SEASON_RULES.DONATE_GRACE_MS);
  // A season row with its own end (WP-11: the web reads seasons.ends_at through these), or an open one (the preseason s0).
  const short = START + 30 * DAY;
  assert.equal(seasonWeekNo(START, short - 1, short), 5);
  assert.equal(seasonWeekNo(START, short, short), null);
  assert.equal(seasonWeekNo(START, T + 70 * DAY, null), 25, "an open end keeps counting weeks");
  assert.deepEqual(seasonWeekBounds(START, 5, short), { start: START + 28 * DAY, end: short });
  assert.deepEqual(seasonWeekBounds(START, 6, short), { start: START + 35 * DAY, end: START + 35 * DAY }, "past the end: empty");
  assert.deepEqual(seasonWeekBounds(START, 16, null), { start: START + 105 * DAY, end: START + 112 * DAY });
  assert.equal(seasonWeekBounds(START, 17).end, seasonWeekBounds(START, 17).start, "past the rule's end: empty, never negative");
  assert.equal(seasonSchedule(START, short).rosterLockAt, short - 21 * DAY);
  assert.equal(seasonPhaseAt(START, short + 1, short), "closing");
  assert.equal(seasonPhaseAt(START, short - 1, short), "live");
  assert.deepEqual(seasonSchedule(START), seasonSchedule(START, T), "the default end is the rule's");
});

test("zero reasons: every code has a label and a rule; the labels read as GS §2.12 and follow the constants", () => {
  for (const k of Object.keys(ZERO_REASON_LABEL)) assert.ok(ZERO_REASON_RULE[k as keyof typeof ZERO_REASON_RULE], k);
  // The GS §2.12 table at the current rules (a changed rule changes the label and this line of the doc).
  const doc: Partial<Record<keyof typeof ZERO_REASON_LABEL, string>> = {
    level: "Below level 5",
    short_session: "Raid under 8 min",
    low_stake: "Free-kit raid ×0.5",
    uncontested: "Uncontested event ×0.5",
    boss_share: "Boss damage under 10%",
    verified_tenure: "Tenure < 24 h",
    pvp_victim_share: "PvP over 10% of victim guild",
    pvp_share: "PvP over 20% of week",
  };
  for (const [k, text] of Object.entries(doc)) assert.equal(ZERO_REASON_LABEL[k as keyof typeof ZERO_REASON_LABEL], text, k);
  // Each number of a label is the constant it repeats.
  const nums = (t: string) => (t.match(/\d+(\.\d+)?/g) ?? []).map(Number);
  assert.deepEqual(nums(ZERO_REASON_LABEL.level), [SEASON_RULES.MIN_LEVEL]);
  assert.deepEqual(nums(ZERO_REASON_LABEL.short_session), [SEASON_RULES.MIN_SESSION_MS / MIN]);
  assert.deepEqual(nums(ZERO_REASON_LABEL.low_stake), [SEASON_RULES.LOW_STAKE_MULT]);
  assert.deepEqual(nums(ZERO_REASON_LABEL.uncontested), [SEASON_RULES.UNCONTESTED_MULT]);
  assert.deepEqual(nums(ZERO_REASON_LABEL.boss_share), [SEASON_RULES.BOSS_MIN_SHARE * 100]);
  assert.deepEqual(nums(ZERO_REASON_LABEL.verified_tenure), [SEASON_RULES.VERIFIED_TENURE_MS / (60 * MIN)]);
  assert.deepEqual(nums(ZERO_REASON_LABEL.pvp_victim_share), [Math.round(SEASON_RULES.PVP_FROM_VICTIM_MAX * 100)]);
  // PVP_SHARE_MAX is of the non-PvP points: PvP ≤ 0.25 × non-PvP is ≤ 20 % of S.
  assert.deepEqual(nums(ZERO_REASON_LABEL.pvp_share), [Math.round((SEASON_RULES.PVP_SHARE_MAX / (1 + SEASON_RULES.PVP_SHARE_MAX)) * 100)]);
  assert.equal(zeroReasonLabel("victim_daily"), "Victim already counted today");
  assert.equal(zeroReasonLabel("brand_new_code"), "Not counted");
  assert.equal(zeroReasonLabel(null), "");
  assert.equal(zeroReasonLabel("constructor"), "Not counted");
});

test("P-4 p. 5: contested — ≥ CONTEST_DMG exchanged with qualified rivals, only from shooters that can contest", () => {
  const H = 3_600_000;
  const rival = (guildId: string, o: Partial<ContestGuild> = {}): ContestGuild => ({ guildId, ageMs: 100 * H, membersAtLevel: 5, linkedGuilds: [], ...o });
  const rivals = [rival("DUST"), rival("NEW", { ageMs: 71 * H }), rival("TINY", { membersAtLevel: 2 }), rival("ALLY", { linkedGuilds: ["IW"] })];
  assert.deepEqual(rivals.map((r) => qualifiedRival(r, "IW")), [true, false, false, false]);
  assert.equal(qualifiedRival(rival("IW"), "IW"), false);
  const hit = (from: string | null, to: string | null, dmg: number, fromCanContest = true): ContestHit => ({ from, to, dmg, fromCanContest });
  // Dealt and taken both count; hits of a shooter who cannot contest, of other pairs and of non-qualified guilds do not.
  const hits = [
    hit("IW", "DUST", 80), hit("DUST", "IW", 70), hit("DUST", "IW", 500, false), hit("IW", "NEW", 500), hit("IW", "ALLY", 500),
    hit("IW", null, 500), hit("DUST", "TINY", 500), hit("IW", "IW", 500),
  ];
  assert.equal(contestDamage("IW", hits, rivals), 150);
  assert.equal(contestedFor("IW", hits, rivals), false);
  assert.equal(contestedFor("IW", [...hits, hit("IW", "DUST", SEASON_RULES.CONTEST_DMG - 150)], rivals), true);
  // The same exchange is contested for DUST only if IW qualifies as DUST's rival.
  assert.equal(contestDamage("DUST", hits, [rival("IW")]), 150);
  assert.equal(contestDamage("DUST", hits, [rival("IW", { linkedGuilds: ["DUST"] })]), 0);
  // The shooter flag is canContest (OIL.CONTEST_MIN): level ≥ 5 and a stake.
  assert.equal(canContest(SEASON_RULES.CONTEST_RIVAL.MEMBER_MIN_LEVEL, 0), false);
});

test("§5: top 10; pivot 21.10 — no prize, Z-1…Z-8, pass or review numbers left in the book", () => {
  assert.equal(SEASON_RULES.TOP_PLACES, 10);
  for (const k of ["PRIZE", "Z", "PASS_SHARE_NOTE", "REVIEW_MEDIAN_TOP", "VERIFIED_DAILY_MAX"]) assert.ok(!(k in SEASON_RULES), k);
});

test("P-7 review fix: ranked victim numbers are the PvP XP rule itself, not a copy", () => {
  assert.equal(SEASON_RULES.PVP.VICTIM_MIN_LEVEL, XP.PVP_VICTIM_MIN_LEVEL);
  assert.equal(SEASON_RULES.PVP.VICTIM_ACCOUNT_MIN_AGE_MS, XP.PVP_VICTIM_MIN_AGE_MS);
  assert.equal(SEASON_RULES.PVP.PAIR_KILLS_24H, XP.PVP_PAIR_PER_DAY);
});

test("P-10: one number per ceiling — the extract row cap is EXTRACT.MAX, the PvP legit guild is PVP.LEGIT_MIN_POINTS", () => {
  assert.equal(rowCap("extract"), SEASON_RULES.EXTRACT.MAX);
  assert.equal(rowCap("boss"), SEASON_RULES.ROW_CAP.BOSS_KILLS_PER_EXIT * SEASON_RULES.BOSS_POINTS[4]);
  assert.ok(!("EXTRACT" in SEASON_RULES.ROW_CAP) && !("PVP_GUILD_LEGIT_MIN" in SEASON_RULES));
  assert.equal(SEASON_RULES.PVP.LEGIT_MIN_POINTS, 1_000);
});
