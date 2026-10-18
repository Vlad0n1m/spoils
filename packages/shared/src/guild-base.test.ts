import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE, baseLevel, gateMinBp, gateReplacedLabel, gateResourceLive, rationOilBp, releasedDays } from "./guild-base.js";
import { GUILD } from "./guild.js";

test("guild base: levels, totals and gates never above the step's BP (GS §4.2, B-1)", () => {
  assert.equal(BASE.LEVELS.length, BASE.MAX_LEVEL);
  let total = 0;
  for (const l of BASE.LEVELS) {
    total += l.stepBp;
    assert.equal(l.totalBp, total, `L${l.level} total`);
    assert.ok(gateMinBp(l.gate) <= l.stepBp, `L${l.level}: gate ${gateMinBp(l.gate)} > step ${l.stepBp}`);
  }
  // Vlad's first two steps and the cheaper levels 4–8 (§5 p. 55).
  assert.deepEqual(BASE.LEVELS.map((l) => l.totalBp), [0, 1_500, 3_000, 6_000, 11_000, 17_000, 24_000, 34_000]);
  assert.deepEqual(BASE.LEVELS.map((l) => gateMinBp(l.gate)), [0, 0, 600, 600, 2_300, 4_800, 6_300, 9_800]);
  assert.equal(baseLevel(0).level, 1);
  assert.equal(baseLevel(99).level, 8);
});

test("guild base: ration fuel, seats and the release grace", () => {
  // L8 with 24 claimants: ≤ 24 BP of oil a day.
  assert.equal(rationOilBp(8, 24, 1), 24);
  assert.equal(rationOilBp(1, 20, BASE.UPGRADE_KEEP_OIL_DAYS), 35);
  assert.equal(BASE.SEATS, GUILD.MAX_MEMBERS);
  assert.equal(BASE.SEATS + BASE.RECRUIT_SLOTS, 24);
  const day = 86_400_000;
  assert.equal(gateResourceLive(null, 0), false);
  assert.equal(gateResourceLive(0, 13 * day), false);
  assert.equal(gateResourceLive(0, 14 * day), true);
});

test("guild base: days since release and the B-1 label of a replaced gate", () => {
  const day = 86_400_000;
  assert.equal(releasedDays(null, 5 * day), null);
  assert.equal(releasedDays(undefined, 5 * day), null);
  assert.equal(releasedDays(0, 0), 0);
  assert.equal(releasedDays(0, day - 1), 0);
  assert.equal(releasedDays(day, 15 * day), 14);
  // L6 gate: gold ≥ 1 200 BP; until gold is live it reads as any released BP.
  const l6 = baseLevel(6).gate!;
  assert.equal(gateReplacedLabel("gold", l6.min!.gold!), "Gold not released — any 1,200 BP");
  assert.equal(gateReplacedLabel("electronics", 600), "Electronics not released — any 600 BP");
});

test("guild base review fix: a broken level or count never yields undefined or NaN", () => {
  assert.equal(baseLevel(Number.NaN).level, 1);
  assert.equal(baseLevel(Number.POSITIVE_INFINITY).level, 1);
  assert.equal(baseLevel(99).level, BASE.MAX_LEVEL);
  assert.equal(rationOilBp(8, Number.NaN, 7), 0);
  assert.equal(rationOilBp(Number.NaN, 4, 7), 4 * 7 * BASE.LEVELS[0]!.oilPerRationBp);
  assert.ok(Number.isFinite(rationOilBp(8, 24, Number.NaN)));
});

// ---------------------------------------------------------------- WP-12: gates, upgrade, ration, storage, seats

import {
  bigKick,
  gateCheck,
  gateRowLabel,
  openUnlocks,
  pendingDelayMs,
  poweredLabel,
  rationCrEq,
  rationDecision,
  rationDenyLabel,
  rationKit,
  releasedList,
  releasedResourcesAt,
  scheduledReleaseAt,
  seasonTagHoldUntil,
  seatFor,
  stepCostBp,
  storageDepositDecision,
  storageSlotsFor,
  storageTakeDecision,
  tenureMs,
  upgradePlan,
  baseAsleep,
  rationsOfOil,
  recruitTermEndsAt,
  type BaseStore,
  type ReleasedAt,
} from "./guild-base.js";
import { RESOURCE_KEYS, type ResourceKey } from "./resource-events.js";
import { SEASON_RULES } from "./season-rules.js";
import { itemDef, rationBaseOf } from "./item-defs.js";

const DAY = 86_400_000;
const START = Date.UTC(2026, 9, 20);
const all = (bp: number): BaseStore => Object.fromEntries(RESOURCE_KEYS.map((r) => [r, bp])) as BaseStore;
/** Every resource released long ago (all gates live). */
const LIVE: ReleasedAt = Object.fromEntries(RESOURCE_KEYS.map((r) => [r, 0])) as ReleasedAt;
const NOW = 400 * DAY;

test("WP-12 B-1: a gate never exceeds its step's price, at any base_cost_scale", () => {
  for (const scale of [1, 0.5, 0.37, 0.1, 1.6]) {
    for (const l of BASE.LEVELS.slice(1)) {
      // A store that holds exactly the gate's minimum passes it; the price is the step × scale.
      const g = gateCheck(l.level, all(1_000_000), LIVE, NOW, scale);
      const gateBp = g.rows.reduce((s, r) => s + (r.kind === "distinct" ? r.bp * (r.count ?? 0) : r.bp), 0);
      assert.ok(g.ok, `L${l.level} ×${scale}`);
      assert.ok(gateBp <= stepCostBp(l.level, scale), `L${l.level} ×${scale}: gate ${gateBp} > step ${stepCostBp(l.level, scale)}`);
    }
  }
  assert.equal(stepCostBp(4), 3_000);
  assert.equal(stepCostBp(4, 0.5), 1_500);
  assert.equal(stepCostBp(4, Number.NaN), 3_000, "a broken scale reads as the default");
});

test("WP-12 B-1: gates on resources not released (or < 14 days) read as any released BP", () => {
  // Day 1 of the season: only phase 1 (oil, water, provisions) is out, and not 14 days yet.
  const released = scheduledReleaseAt(START);
  assert.deepEqual(releasedList(released, START), ["oil", "water", "provisions"]);
  assert.deepEqual(releasedList(released, START + 14 * DAY), ["oil", "water", "provisions", "scrap", "electronics"]);
  // L4: electronics ≥ 600 → "Electronics not released — any 600 BP", met by 600 BP of oil.
  const g4 = gateCheck(4, { oil: 600 }, released, START);
  assert.equal(g4.ok, true);
  assert.deepEqual(g4.rows.map(gateRowLabel), ["Electronics not released — any 600 BP"]);
  assert.equal(gateCheck(4, { oil: 599 }, released, START).ok, false);
  // An unreleased resource in the store does not count toward the pool.
  assert.equal(gateCheck(4, { electronics: 600 }, released, START).ok, false);
  // L6 on day 40 (all released, gold only 4 days): gold ≥ 1 200 replaced, each of the rest ≥ 600 live?
  const day40 = START + 39 * DAY;
  const g6 = gateCheck(6, { ...all(600), gold: 0, serum: 0, oil: 2_400 }, released, day40);
  const labels = g6.rows.map(gateRowLabel);
  assert.ok(labels.includes("Gold not released — any 1,200 BP"), labels.join(" | "));
  assert.ok(labels.includes("Serum not released — any 600 BP"));
  assert.ok(labels.includes("Oil ≥ 600 BP"));
  assert.equal(g6.ok, true, "2 400 oil: 600 for its own row + 1 200 for gold + 600 for serum");
  assert.equal(gateCheck(6, { ...all(600), gold: 0, serum: 0, oil: 2_399 }, released, day40).ok, false);
  // Released (not yet live) gold and serum in the store count toward the pool.
  assert.equal(gateCheck(6, { ...all(600), oil: 1_200 }, released, day40).ok, true);
  // L3 distinct 2 × 300 before anything is live: any 600 BP.
  const g3 = gateCheck(3, { oil: 300, water: 300 }, released, START);
  assert.deepEqual(g3.rows.map(gateRowLabel), ["2 more resources not released — any 600 BP"]);
  assert.equal(g3.ok, true);
  // Live: two different resources ≥ 300 each.
  assert.equal(gateCheck(3, { oil: 300, water: 300 }, LIVE, NOW).ok, true);
  assert.equal(gateCheck(3, { oil: 600 }, LIVE, NOW).ok, false);
  assert.deepEqual(gateCheck(3, { oil: 600 }, LIVE, NOW).rows.map(gateRowLabel), ["2 resources ≥ 300 BP each"]);
  // L5 live: serum ≥ 800 and water + provisions ≥ 1 500.
  assert.deepEqual(gateCheck(5, {}, LIVE, NOW).rows.map(gateRowLabel), ["Serum ≥ 800 BP", "Water + Provisions ≥ 1,500 BP"]);
});

test("WP-12 released_resources: schedule by default, an explicit map, a list, junk ignored", () => {
  const sched = releasedResourcesAt(null, START);
  assert.equal(sched.gold, START + 35 * DAY);
  assert.deepEqual(releasedResourcesAt(undefined, null), {}, "no season start: nothing released");
  const held = releasedResourcesAt({ oil: "2026-10-20T00:00:00Z", gold: START + DAY, nope: 1, water: "soon" }, START);
  assert.deepEqual(held, { oil: START, gold: START + DAY });
  assert.deepEqual(releasedResourcesAt(["oil", "serum", 7], START), { oil: START, serum: START + 35 * DAY });
  assert.deepEqual(releasedResourcesAt(["oil"], null), { oil: 0 });
});

test("WP-12 B-3: the upgrade spends the gate's resources first and keeps 7 days of ration oil", () => {
  // L3 → L4 (3 000 BP, electronics ≥ 600), 10 claimants at L4 (0.5 oil per ration): keep 35 oil.
  const store: BaseStore = { electronics: 700, scrap: 2_000, oil: 500, water: 100 };
  const p = upgradePlan({ level: 3, store, released: LIVE, now: NOW, claimants: 10 });
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.equal(p.to, 4);
  assert.equal(p.costBp, 3_000);
  assert.equal(p.keepOilBp, 35);
  assert.equal(p.spend.electronics, 700, "the gate's 600 first, then the fullest");
  const total = Object.values(p.spend).reduce((s, v) => s + (v ?? 0), 0);
  assert.equal(total, 3_000);
  assert.ok((p.spend.oil ?? 0) <= 500 - 35, "oil never below the reserve");
  // Oil is spent last: with enough of the rest, none of it.
  const q = upgradePlan({ level: 3, store: { electronics: 600, scrap: 3_000, oil: 500 }, released: LIVE, now: NOW, claimants: 10 });
  assert.ok(q.ok && (q.spend.oil ?? 0) === 0);
  // Exactly the price but the oil reserve would break: refused, nothing spent.
  const r = upgradePlan({ level: 3, store: { electronics: 600, scrap: 2_400 - 10, oil: 10 }, released: LIVE, now: NOW, claimants: 10 });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, "oil_reserve");
  assert.equal(upgradePlan({ level: 3, store: { electronics: 599, scrap: 9_000 }, released: LIVE, now: NOW, claimants: 1 }).ok, false);
  const noBp = upgradePlan({ level: 3, store: { electronics: 600, scrap: 100 }, released: LIVE, now: NOW, claimants: 1 });
  assert.equal(!noBp.ok && noBp.code, "bp");
  const top = upgradePlan({ level: 8, store: all(99_999), released: LIVE, now: NOW, claimants: 1 });
  assert.equal(!top.ok && top.code, "max_level");
  // L1 → L2 has no gate: 1 500 of anything.
  const l2 = upgradePlan({ level: 1, store: { water: 1_500, oil: 10 }, released: LIVE, now: NOW, claimants: 4 });
  assert.ok(l2.ok && l2.spend.water === 1_500 && l2.keepOilBp === 7);
  // A replaced gate is paid from released resources (day 1: L4's electronics → any 600 BP).
  const early = upgradePlan({ level: 3, store: { oil: 1_000, water: 2_100 }, released: scheduledReleaseAt(START), now: START, claimants: 1 });
  assert.ok(early.ok && early.spend.water === 2_100 && early.spend.oil === 900, JSON.stringify(early));
});

test("WP-12 B-4/B-5: the ration — ≤ 150 CR-eq for every gun, the conditions one by one, fuel and sleep", () => {
  for (const ammo of BASE.RATION.AMMO) {
    const kit = rationKit(ammo);
    assert.ok(rationCrEq(kit) <= BASE.RATION.CR_EQ_MAX, `${ammo}: ${rationCrEq(kit)}`);
    assert.ok(kit.every((k) => k.qty > 0 && itemDef(k.def)?.ration), ammo);
    assert.equal(rationBaseOf(kit[1]!.def), "bandage");
  }
  assert.deepEqual(rationKit("light"), [{ def: "ration_ammo_light", qty: 60 }, { def: "ration_bandage", qty: 1 }]);
  const ok = { asleep: false, claimedToday: false, tenureMs: BASE.RATION.TENURE_MS, accountAgeMs: BASE.RATION.ACCOUNT_AGE_MS, level: BASE.RATION.MIN_LEVEL, recentSession: true };
  assert.equal(rationDecision(ok), null);
  assert.equal(rationDecision({ ...ok, asleep: true }), "asleep");
  assert.equal(rationDecision({ ...ok, claimedToday: true }), "claimed");
  assert.equal(rationDecision({ ...ok, tenureMs: BASE.RATION.TENURE_MS - 1 }), "tenure");
  assert.equal(rationDecision({ ...ok, accountAgeMs: BASE.RATION.ACCOUNT_AGE_MS - 1 }), "account_age");
  assert.equal(rationDecision({ ...ok, level: BASE.RATION.MIN_LEVEL - 1 }), "level");
  assert.equal(rationDecision({ ...ok, recentSession: false }), "no_session");
  assert.equal(rationDecision({ ...ok, tenureMs: Number.NaN }), "tenure");
  // L1 already gives rations: a couple of barrels of oil power it.
  assert.equal(baseAsleep(0.25, 1), false);
  assert.equal(baseAsleep(0.24, 1), true);
  assert.equal(rationsOfOil(10.25, 1), 41);
  assert.equal(poweredLabel(10.25, 1), "Powered · 41 rations of oil");
  assert.equal(poweredLabel(0.1, 4), "Asleep — donate oil");
  assert.equal(rationDenyLabel("asleep"), BASE.RATION.ASLEEP_LABEL);
  assert.equal(rationDenyLabel("no_session"), "Play a raid of 8 min first (last 24 h)");
});

test("WP-12 B-6: storage — tenure, bound, slots by level, the members' daily take", () => {
  const ok = { tenureMs: BASE.STORAGE.DEPOSIT_TENURE_MS, bound: false, usedSlots: 19, addSlots: 1, level: 1 };
  assert.equal(storageDepositDecision(ok), null);
  assert.equal(storageDepositDecision({ ...ok, addSlots: 2 }), "full");
  assert.equal(storageDepositDecision({ ...ok, addSlots: 2, level: 2 }), null);
  assert.equal(storageDepositDecision({ ...ok, bound: true }), "bound");
  assert.equal(storageDepositDecision({ ...ok, tenureMs: 0 }), "tenure");
  assert.equal(storageSlotsFor(60, false, 61), 2);
  assert.equal(storageSlotsFor(1, true, 1), 1);
  assert.equal(storageTakeDecision({ officer: true, takenToday: 99 }), null);
  assert.equal(storageTakeDecision({ officer: false, takenToday: BASE.STORAGE.MEMBER_TAKE_PER_DAY - 1 }), null);
  assert.equal(storageTakeDecision({ officer: false, takenToday: BASE.STORAGE.MEMBER_TAKE_PER_DAY }), "take_limit");
});

test("WP-12 M-1/M-2: main seats, recruit seats below level 10, the 21-day term", () => {
  assert.equal(seatFor({ main: 5, recruits: 0, level: 3 }), "main", "a free main seat is taken at once");
  assert.equal(seatFor({ main: BASE.SEATS, recruits: 0, level: 9 }), "recruit");
  assert.equal(seatFor({ main: BASE.SEATS, recruits: BASE.RECRUIT_SLOTS, level: 9 }), null);
  assert.equal(seatFor({ main: BASE.SEATS, recruits: 0, level: BASE.RECRUIT_BELOW_LEVEL }), null);
  assert.equal(recruitTermEndsAt(0), BASE.RECRUIT_TERM_DAYS * DAY);
});

test("WP-12 M-5/M-6/M-7: delays, the big kick, the tag hold", () => {
  assert.equal(bigKick(20, 1_000), true);
  assert.equal(bigKick(19, 1_000), false);
  assert.equal(bigKick(5, 0), false);
  assert.equal(pendingDelayMs({ kind: "kick" }), 0);
  assert.equal(pendingDelayMs({ kind: "kick", bigKick: true }), BASE.BIG_KICK_DELAY_MS);
  assert.equal(pendingDelayMs({ kind: "kick", top10Locked: true }), BASE.TOP10_ACTION_DELAY_MS);
  assert.equal(pendingDelayMs({ kind: "transfer" }), 0);
  assert.equal(pendingDelayMs({ kind: "transfer", top10Locked: true }), BASE.TOP10_ACTION_DELAY_MS);
  assert.equal(pendingDelayMs({ kind: "disband" }), 0);
  assert.equal(pendingDelayMs({ kind: "disband", seasonPoints: true }), BASE.DISBAND_DELAY_MS);
  assert.equal(seasonTagHoldUntil(START), START + (SEASON_RULES.FINAL_DAYS + BASE.TAG_HOLD_AFTER_FINAL_DAYS) * DAY);
  assert.deepEqual(openUnlocks(2), ["tag", "ration", "tag_color_slot"]);
});

test("WP-12 §5.5: tenure is the sum of spans in the guild (a kick and a return do not reset it)", () => {
  const spans = [
    { userId: "u", guildId: "g", joinedAt: 0, endedAt: 5 * DAY, end: "kicked" as const },
    { userId: "u", guildId: "h", joinedAt: 5 * DAY, endedAt: 6 * DAY, end: "left" as const },
    { userId: "u", guildId: "g", joinedAt: 7 * DAY, endedAt: null, end: null },
    { userId: "u", guildId: "g", joinedAt: 8 * DAY, endedAt: 9 * DAY, end: "left" as const },
  ];
  assert.equal(tenureMs(spans, "g", 0, 10 * DAY), 8 * DAY, "overlaps count once");
  assert.equal(tenureMs(spans, "g", 4 * DAY, 10 * DAY), 4 * DAY);
  assert.equal(tenureMs(spans, "h", 0, 10 * DAY), DAY);
  assert.equal(tenureMs([], "g", 0, DAY), 0);
  const r: ResourceKey = "oil";
  assert.ok(r);
});

test("guild base: the admin edits of B-1 / B-3 — released_resources parsed strictly, base_cost_scale only down after the start", async () => {
  const { costScaleChangeDeny, parseReleasedParam, releaseChanges } = await import("./guild-base.js");
  // released_resources: null = the schedule, a list, or resource → time; anything unreadable refuses the edit.
  assert.deepEqual(parseReleasedParam(null), { value: null });
  assert.deepEqual(parseReleasedParam(["water", "oil"]), { value: ["oil", "water"] }, "book order");
  assert.equal(parseReleasedParam(["oil", "plutonium"]), null);
  assert.deepEqual(parseReleasedParam({ gold: "2026-12-01T00:00:00Z", oil: 0 }), { value: { gold: "2026-12-01T00:00:00.000Z", oil: "1970-01-01T00:00:00.000Z" } });
  assert.equal(parseReleasedParam({ gold: "soon" }), null);
  assert.equal(parseReleasedParam({ unobtainium: 0 }), null);
  assert.equal(parseReleasedParam("oil"), null);
  assert.equal(parseReleasedParam(7), null);
  // What changed, per resource (absent = not released).
  assert.deepEqual(releaseChanges({ oil: 1, water: 2 }, { oil: 1, water: 3, gold: 4 }), [
    { resource: "water", from: 2, to: 3 },
    { resource: "gold", from: null, to: 4 },
  ]);
  assert.deepEqual(releaseChanges({ oil: 1 }, {}), [{ resource: "oil", from: 1, to: null }]);
  assert.deepEqual(releaseChanges({ oil: 1 }, { oil: 1 }), []);
  // base_cost_scale: both ways before the start (and in the preseason), only down from the start.
  const start = 1_000_000;
  assert.equal(costScaleChangeDeny({ from: 1, to: 1.2, seasonStartsAt: start, now: start - 1 }), null);
  assert.equal(costScaleChangeDeny({ from: 1, to: 1.2, seasonStartsAt: null, now: start }), null);
  assert.equal(costScaleChangeDeny({ from: 1, to: 1.2, seasonStartsAt: start, now: start }), "only_down");
  assert.equal(costScaleChangeDeny({ from: 1, to: 0.8, seasonStartsAt: start, now: start }), null);
  assert.equal(costScaleChangeDeny({ from: 1, to: 1, seasonStartsAt: start, now: start }), null);
  assert.equal(costScaleChangeDeny({ from: 1, to: 0, seasonStartsAt: null, now: start }), "range");
  assert.equal(costScaleChangeDeny({ from: 1, to: Number.NaN, seasonStartsAt: null, now: start }), "range");
  assert.equal(costScaleChangeDeny({ from: 1, to: BASE.COST_SCALE_EDIT_RANGE[1] + 1, seasonStartsAt: null, now: start }), "range");
});

test("guild base: the last member's leave texts", async () => {
  const { lastMemberLabel } = await import("./guild-base.js");
  assert.equal(lastMemberLabel(false), "You are the last member of a guild with season points: disband it instead (it runs in 72 h).");
  assert.equal(lastMemberLabel(true), "You are the last member. Disband is locked until the season is final.");
});

test("guild base: cosmetic slots open by level, one per BaseLevel unlock key (B-7)", async () => {
  const { guildSlots, isGuildSlot, slotLevel, slotOpen, slotOpensLabel } = await import("./guild-base.js");
  assert.deepEqual(guildSlots(), ["tag_color", "emblem", "flag", "extract_anim", "tag_frame", "banner", "base_look"]);
  assert.deepEqual(guildSlots().map(slotLevel), [2, 3, 4, 5, 6, 7, 8]);
  for (const s of guildSlots()) {
    assert.ok(BASE.LEVELS[slotLevel(s) - 1]!.unlocks.includes(BASE.SLOT_UNLOCK[s]), s);
    assert.equal(slotOpen(s, slotLevel(s) - 1), false);
    assert.equal(slotOpen(s, slotLevel(s)), true);
    assert.equal(slotOpen(s, BASE.MAX_LEVEL), true);
  }
  assert.equal(isGuildSlot("flag"), true);
  assert.equal(isGuildSlot("toString"), false);
  assert.equal(slotOpensLabel("flag"), "Opens at Lv 4 · Depot");
});

test("guild base: the workshop — tiers by level, print BP × scale, the spend keeps the oil reserve (GS §4.6)", async () => {
  const { printBp, printCostLabel, printDenyLabel, printPlan, workshopLabel, workshopLevel, workshopTier } = await import("./guild-base.js");
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(workshopTier), [0, 0, 0, 1, 1, 2, 2, 2]);
  assert.deepEqual([workshopLevel(1), workshopLevel(2)], [4, 6]);
  assert.equal(printBp(1), BASE.WORKSHOP.PRINT_BP[0]);
  assert.equal(printBp(2, 0.5), Math.ceil(BASE.WORKSHOP.PRINT_BP[1] * 0.5));
  assert.equal(printBp(1, Number.NaN), BASE.WORKSHOP.PRINT_BP[0], "a broken scale reads as 1");
  assert.equal(printCostLabel(1), "250 BP from the base store + the print fee in SPOILS");
  assert.equal(workshopLabel(0), "Workshop opens at Lv 4 · Depot");
  assert.deepEqual([workshopLabel(1), workshopLabel(2)], ["Workshop I", "Workshop II"]);
  assert.equal(printDenyLabel("workshop", 2), "This skin needs Workshop II (Lv 6 · Stronghold)");
  assert.equal(printDenyLabel("fee"), "The print fee is not set yet");
  // Fullest first, oil last and never below the reserve.
  assert.deepEqual(printPlan({ store: { scrap: 200, water: 100, oil: 300 }, bp: 250, keepOilBp: 100 }), { ok: true, spend: { scrap: 200, water: 50 } });
  assert.deepEqual(printPlan({ store: { scrap: 100, oil: 300 }, bp: 250, keepOilBp: 100 }), { ok: true, spend: { scrap: 100, oil: 150 } });
  assert.deepEqual(printPlan({ store: { scrap: 100, oil: 200 }, bp: 250, keepOilBp: 100 }), { ok: false, code: "oil_reserve" });
  assert.deepEqual(printPlan({ store: { scrap: 100 }, bp: 250, keepOilBp: 0 }), { ok: false, code: "bp" });
});

test("guild designs: one catalog per slot, stable ids, looks without art except the base looks; prices are Vlad's", async () => {
  const { GUILD_DESIGNS, GUILD_PRINT_FEE_USD_CENTS, designOffLabel, designOnSale, guildDesign, slotDesigns } = await import("./guild-designs.js");
  const { guildSlots } = await import("./guild-base.js");
  assert.equal(new Set(GUILD_DESIGNS.map((d) => d.id)).size, GUILD_DESIGNS.length);
  for (const d of GUILD_DESIGNS) {
    assert.match(d.id, /^[a-z0-9_]{1,40}$/);
    assert.match(d.hex, /^#[0-9a-f]{6}$/i);
    if (d.slot === "emblem") assert.ok(d.glyph, d.id);
    if (d.slot === "flag" || d.slot === "banner") assert.ok(d.pattern && d.hex2, d.id);
    if (d.slot === "tag_frame") assert.ok(d.style, d.id);
    // ART-WIRE: every design is drawn; a base look is a picture under apps/web/public (its file: web lib/hex-art.test.ts).
    assert.notEqual(d.art, false, d.id);
    if (d.slot === "base_look") assert.match(d.icon ?? "", /^\/sprites\/guild\/[a-z0-9_]+\.webp$/, d.id);
    // No price typed here: B-7 «цены — Влада».
    assert.equal(d.usdCents, null, d.id);
    assert.equal(designOnSale(d), false);
    assert.equal(designOffLabel(d), d.art === false ? "Coming soon" : "Price not set yet");
  }
  for (const s of guildSlots()) assert.ok(slotDesigns(s).length > 0, s);
  assert.equal(guildDesign("gd_tag_sky")?.slot, "tag_color");
  assert.equal(guildDesign("nope"), null);
  assert.equal(GUILD_PRINT_FEE_USD_CENTS, null);
  const priced = { ...guildDesign("gd_tag_sky")!, usdCents: 100 };
  assert.equal(designOnSale(priced), true);
  assert.equal(designOffLabel(priced), null);
  assert.equal(designOnSale({ ...guildDesign("gd_base_oasis")!, usdCents: 100 }), true, "drawn and priced: on sale");
  const undrawn = { ...guildDesign("gd_base_oasis")!, usdCents: 100, art: false as const };
  assert.equal(designOnSale(undrawn), false, "no art, no sale");
  assert.equal(designOffLabel(undrawn), "Coming soon");
});

test("workshop skins: grant workshop, a tier each, a Player.skin code and a raid tint each", async () => {
  const { workshopSkins } = await import("./economy.js");
  const { SKIN_CODES, skinCode, skinTint } = await import("./pass.js");
  const skins = workshopSkins();
  assert.ok(skins.some((s) => s.workshop === 1) && skins.some((s) => s.workshop === 2));
  const codes = skins.map((s) => skinCode(s.id));
  assert.equal(new Set(codes).size, skins.length);
  assert.ok(codes.every((c) => c >= 3), "codes 0–2 are the default, Alpha Veteran and Seeker looks");
  assert.equal(new Set(Object.values(SKIN_CODES)).size, Object.keys(SKIN_CODES).length);
  for (const s of skins) {
    const t = skinTint(skinCode(s.id));
    assert.ok(t !== null && t >= 0 && t <= 0xffffff, s.id);
    // Halfway to white: every channel at least half.
    assert.ok(((t! >> 16) & 255) >= 127 && ((t! >> 8) & 255) >= 127 && (t! & 255) >= 127, s.id);
  }
  assert.equal(skinTint(skinCode("s-ws-rust")), 0xf0bda2);
  assert.deepEqual([skinTint(0), skinTint(1), skinTint(2), skinTint(99)], [null, null, null, null]);
});
