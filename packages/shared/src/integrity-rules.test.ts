import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DETECTORS,
  GUILD_EVIDENCE,
  INTEGRITY,
  guildSanctionAllowed,
  LINK_SIGNALS,
  SANCTION_SCOPE,
  SEASON_SANCTIONS,
  SESSION_BLOCKING_SANCTIONS,
  appealMaxChars,
  isLinked,
  linkPair,
  linkWeight,
  median,
  routeRepeat,
} from "./integrity-rules.js";
import { CHAT } from "./chat.js";
import { REPLAY } from "./replay.js";
import { RULES_BOOK } from "./rules-book.js";
import { SANCTION_KINDS, SEASON_RULES } from "./season-rules.js";

test("integrity: the GS §8.2 weights — strong signals 3, visitor 2, threshold 3", () => {
  assert.equal(INTEGRITY.LINK_MIN_WEIGHT, 3);
  for (const s of ["wallet_root", "pass_payer", "dev_h", "handoff", "merge"] as const) assert.equal(INTEGRITY.SIGNAL_WEIGHT[s], 3);
  assert.equal(INTEGRITY.SIGNAL_WEIGHT.visitor, 2);
  assert.deepEqual([...LINK_SIGNALS].sort(), Object.keys(INTEGRITY.SIGNAL_WEIGHT).sort());
});

test("integrity: a pair is linked by its own direct edges only; a kind counts once", () => {
  const at = 0;
  assert.equal(isLinked([]), false);
  // A shared visitor id alone (2) is a hint, not a link; twice is still one kind.
  assert.equal(isLinked([{ signal: "visitor" }, { signal: "visitor" }]), false);
  assert.equal(linkWeight([{ signal: "visitor" }, { signal: "visitor" }]), 2);
  // Any one strong signal links.
  assert.equal(isLinked([{ signal: "dev_h" }]), true);
  assert.equal(linkWeight([{ signal: "dev_h" }, { signal: "visitor" }, { signal: "handoff" }]), 8);
  // No transitivity: A–B and B–C are two pairs; A–C has no edge of its own (the caller never sums them).
  const ab = [{ signal: "dev_h" as const, detail: "m1", at }];
  const bc = [{ signal: "wallet_root" as const, detail: "root", at }];
  const ac: typeof ab = [];
  assert.equal(isLinked(ab) && isLinked(bc), true);
  assert.equal(isLinked(ac), false);
});

test("integrity: pairs are ordered lower id first, case-insensitive", () => {
  assert.deepEqual(linkPair("B", "a"), ["a", "b"]);
  assert.deepEqual(linkPair("a", "b"), ["a", "b"]);
});

test("integrity: median and the A-11 route repeat", () => {
  assert.equal(median([]), 0);
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(routeRepeat([1, 2, 3, 4], [1, 2, 3, 4]), 1);
  assert.equal(routeRepeat([1, 2, 3, 4], [9, 8]), 0);
  // In order: 1, 3, 4 of [1, 7, 3, 4, 8] were walked → 3 / 5.
  assert.equal(routeRepeat([1, 2, 3, 4], [1, 7, 3, 4, 8]), 0.6);
  assert.equal(routeRepeat([], [1]), 0);
  assert.ok(routeRepeat([1, 2, 3, 4, 5], [1, 2, 3, 4, 6]) >= INTEGRITY.A11.ROUTE_REPEAT);
});

test("integrity: sanctions — every kind has a scope; ban blocks sessions; no_points and the old no_prize are seasonal", () => {
  assert.deepEqual(Object.keys(SANCTION_SCOPE).sort(), [...SANCTION_KINDS].sort());
  for (const k of SEASON_SANCTIONS) assert.ok(SANCTION_KINDS.includes(k));
  for (const k of ["no_points", "no_prize", "ban"] as const) assert.ok(SEASON_SANCTIONS.includes(k));
  assert.deepEqual([...SESSION_BLOCKING_SANCTIONS], ["ban"]);
  assert.equal(appealMaxChars("ban"), SEASON_RULES.BOARD.APPEAL_MAX_CHARS);
  assert.equal(appealMaxChars("chat_mute"), CHAT.APPEAL_MAX_CHARS);
});

test("integrity: GS §8.3 / HW §13 numbers as the spec writes them", () => {
  assert.equal(INTEGRITY.HANDOFF.GAP_MS, 3 * 60_000);
  assert.equal(INTEGRITY.HANDOFF.MIN_DAYS, 5);
  assert.equal(INTEGRITY.MARKS.RETENTION_DAYS, 120);
  assert.equal(INTEGRITY.SESSION_CACHE_MS, 30_000);
  assert.equal(INTEGRITY.A11.DAY_ACTIVE_MS, 14 * 3_600_000);
  assert.equal(INTEGRITY.A9.SESSION_MIN_MS, SEASON_RULES.MIN_SESSION_MS);
  assert.equal(INTEGRITY.REPLAYS.RETENTION_DAYS, 60);
  assert.equal(REPLAY.RETENTION_DAYS, INTEGRITY.REPLAYS.RETENTION_DAYS);
  assert.equal(INTEGRITY.REPLAYS.DISK_PURGE, 0.85);
  assert.ok(INTEGRITY.REPLAYS.DISK_ALERT < INTEGRITY.REPLAYS.DISK_PURGE);
  assert.equal(INTEGRITY.A10.CRASH_RING, 50);
  // Every detector names a rule of §8.3 (or Z-6 for the payout address).
  for (const r of Object.values(DETECTORS)) assert.match(r, /^(A-(1[0-5]|[1-9])|Z-[69])$/);
});

test("integrity: the rules book carries the integrity constants (the Rules hash covers them)", () => {
  assert.equal(RULES_BOOK.season.INTEGRITY, INTEGRITY);
  assert.equal(RULES_BOOK.season.DETECTORS, DETECTORS);
});

test("A-14: a sanction against a guild needs its own side involved AND evidence from its side", () => {
  const none = { leaderOrOfficer: false, confirmedMembers: 0, evidence: [] as const };
  assert.deepEqual(guildSanctionAllowed(none), { ok: false, missing: ["involvement", "evidence"] });
  assert.deepEqual(guildSanctionAllowed({ ...none, leaderOrOfficer: true }), { ok: false, missing: ["evidence"] });
  assert.deepEqual(guildSanctionAllowed({ ...none, confirmedMembers: INTEGRITY.A14.MIN_MEMBERS - 1, evidence: ["reciprocity"] }), { ok: false, missing: ["involvement"] });
  assert.deepEqual(guildSanctionAllowed({ ...none, confirmedMembers: INTEGRITY.A14.MIN_MEMBERS, evidence: ["victim_link"] }), { ok: true, missing: [] });
  assert.deepEqual(guildSanctionAllowed({ ...none, leaderOrOfficer: true, evidence: ["replay_routes"] }), { ok: true, missing: [] });
  assert.deepEqual([...GUILD_EVIDENCE].sort(), ["reciprocity", "replay_routes", "victim_link"]);
});

test("crowds and handoff guards are ordered: review from, edges up to; a schedule bound above the 2–4 accounts of one person", () => {
  assert.ok(INTEGRITY.CROWD.REVIEW_FROM < INTEGRITY.CROWD.EDGE_MAX);
  assert.ok(INTEGRITY.HANDOFF.MAX_PARTNERS >= 3, "GS §8.1: one person on up to 4 accounts has 3 partners");
  assert.ok(INTEGRITY.HANDOFF.FORCED_END_MS < INTEGRITY.HANDOFF.GAP_MS);
  for (const d of ["link_crowd", "crash_after_msg", "sister_guilds"] as const) assert.ok(DETECTORS[d]);
  assert.equal(DETECTORS.sister_guilds, "Z-9");
  assert.equal(DETECTORS.crash_after_msg, "A-10");
});
