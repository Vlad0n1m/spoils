/** Pure tests (no DB): tsx --test src/lib/economy/economy.test.ts (from apps/web) */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ARMOR, BUDGET, LOOT_V2, rvCents } from "@extract/shared";
import { fromRaidDur, itemRvValue, toRaidDur } from "./value";
import { matchEndReportSchema, playerExitReportSchema } from "../inventory/report-schemas";
import { checkGameServerSignature, signGameServerBody } from "../game-server-hmac";

const UID = "8f1c2b9e-8a1d-4b7a-9c3e-2f5d6a7b8c9d";
const MATCH = "6f1c2b9e-8a1d-4b7a-9c3e-2f5d6a7b8c9d";

test("v5 report schemas: npcKills and npcSummary survive parsing", () => {
  const start = { matchId: "6f1c2b9e-8a1d-4b7a-9c3e-2f5d6a7b8c9d" };

  const exit = playerExitReportSchema.safeParse({
    matchId: start.matchId,
    userId: "8f1c2b9e-8a1d-4b7a-9c3e-2f5d6a7b8c9d",
    exit: "extract",
    atMs: 1,
    kills: 0,
    level: 1,
    extracted: [],
    lost: [],
    destroyed: [],
    stats: { shotsFired: 1, dmgDealt: 1, containersSearched: 0, corpsesSearched: 0, bossKills: 0, npcKills: 4 },
  });
  assert.ok(exit.success);
  assert.equal(exit.data.stats.npcKills, 4, "npcKills is not stripped");

  const npcSummary = { spawned: { boss: 2, guard: 5, marauder: 31 }, killedByHumans: { boss: 1, guard: 2, marauder: 9 } };
  const end = matchEndReportSchema.safeParse({
    matchId: start.matchId,
    mapId: "steppe",
    matchSeed: 7,
    startedAt: 0,
    endedAt: 1,
    participants: [{ userId: "8f1c2b9e-8a1d-4b7a-9c3e-2f5d6a7b8c9d", nickname: "a", isBot: false, exitType: "extract", kills: 0 }],
    leftOnMap: [],
    npcSummary,
  });
  assert.ok(end.success);
  assert.deepEqual(end.data.npcSummary, npcSummary);
  assert.equal(end.data.botLost, undefined, "v5 reports carry no bot fields");
});

test("loot v2 report schemas: finds, fired, wornOut and the room's mint account survive parsing; bad finds are refused", () => {
  const find = { uid: UID, src: "mint", cls: "tradable", tier: 2, by: UID, entry: MATCH, atMs: 5 };
  const exit = playerExitReportSchema.safeParse({
    matchId: MATCH, userId: UID, exit: "extract", atMs: 1, kills: 0, level: 1,
    extracted: [{ uid: UID, def: "rifle", qty: 1, rarity: 2, dur: 97 }], lost: [], destroyed: [],
    finds: [find], fired: [UID], wornOut: [],
  });
  assert.ok(exit.success);
  assert.deepEqual(exit.data.finds, [find]);
  assert.deepEqual(exit.data.fired, [UID]);
  for (const bad of [{ ...find, src: "pool" }, { ...find, cls: "shiny" }, { ...find, tier: 5 }, { ...find, uid: "nope" }]) {
    assert.equal(playerExitReportSchema.safeParse({ matchId: MATCH, userId: UID, exit: "extract", atMs: 1, kills: 0, level: 1, extracted: [], lost: [], destroyed: [], finds: [bad] }).success, false);
  }
  const tooMany = Array.from({ length: LOOT_V2.MAX_PER_EXIT + 1 }, () => find);
  assert.equal(playerExitReportSchema.safeParse({ matchId: MATCH, userId: UID, exit: "extract", atMs: 1, kills: 0, level: 1, extracted: [], lost: [], destroyed: [], finds: tooMany }).success, false);
  const base = { matchId: MATCH, mapId: "steppe", matchSeed: 7, startedAt: 0, endedAt: 1, participants: [], leftOnMap: [] };
  const end = matchEndReportSchema.safeParse({ ...base, mint: { budget: 5.4, spent: 5, minted: 3, legendary: 0 } });
  assert.ok(end.success);
  assert.deepEqual(end.data.mint, { budget: 5.4, spent: 5, minted: 3, legendary: 0 });
  assert.equal(matchEndReportSchema.safeParse({ ...base, mint: { budget: 5, spent: 5, minted: BUDGET.HARD_CAP_PER_ROOM + 1, legendary: 0 } }).success, false);
});

test("durability conversion: armor % ↔ points, weapons stay %; the reference value is RV cents × durability", () => {
  assert.equal(toRaidDur("armor_3", 50), ARMOR[3].durability / 2);
  assert.equal(fromRaidDur("armor_3", ARMOR[3].durability / 2), 50);
  assert.equal(toRaidDur("rifle", 73), 73);
  assert.equal(fromRaidDur("rifle", 140), 100);
  assert.equal(fromRaidDur("rifle", Number.NaN), 0);
  assert.equal(itemRvValue({ def: "rifle", rarity: 3, dur: 50 }), rvCents("rifle", 3) / 2);
  assert.equal(itemRvValue({ def: "junk_gpu", rarity: 3, dur: 100 }), 0);
  assert.equal(itemRvValue({ def: "armor_2", rarity: 1, dur: Number.NaN }), 0);
});

test("HMAC: accepts the game server's signature, rejects tampering and stale timestamps", () => {
  const secret = "s".repeat(32);
  const now = 1_700_000_000_000;
  const ts = String(now);
  const body = '{"a":1}';
  const sig = signGameServerBody(secret, ts, body);
  assert.equal(checkGameServerSignature(secret, ts, sig, body, now), "ok");
  assert.equal(checkGameServerSignature(secret, ts, sig, '{"a":2}', now), "bad_signature");
  assert.equal(checkGameServerSignature(secret, ts, sig.slice(2), body, now), "bad_signature");
  assert.equal(checkGameServerSignature(secret, ts, sig, body, now + 61_000), "stale_timestamp");
  assert.equal(checkGameServerSignature(secret, null, sig, body, now), "missing_signature");
});


test("GS P-2/P-3 junk: settled lines carry foundQty ≤ qty; the season loot value counts only the found units (older servers: all) at the base price", async () => {
  const { settledItemSchema } = await import("../inventory/report-schemas");
  const { foundJunkValue } = await import("../season/session-summary");
  const { itemDef } = await import("@extract/shared");
  const line = { uid: "", def: "junk_bolts", qty: 4, rarity: 0, dur: 0 };
  assert.ok(settledItemSchema.safeParse({ ...line, foundQty: 4 }).success);
  assert.ok(settledItemSchema.safeParse(line).success, "absent: an older server");
  assert.ok(!settledItemSchema.safeParse({ ...line, foundQty: 5 }).success, "never above qty");
  assert.ok(!settledItemSchema.safeParse({ ...line, foundQty: -1 }).success);
  const junk = [
    { ...line, foundQty: 1 },
    { uid: "", def: "junk_dogtag", qty: 1, rarity: 0, dur: 0, lvl: 9 },
    { uid: "", def: "junk_gpu", qty: 2, rarity: 0, dur: 0, foundQty: 0 },
    { uid: "", def: "junk_wires", qty: 3, rarity: 0, dur: 0 },
  ];
  const v = (def: string) => itemDef(def)!.value ?? 0;
  // 1 of 4 bolts, no tag, none of the gpus, the wires without a mark in full — ITEM_DEFS.value, no sale multiplier.
  assert.equal(foundJunkValue(junk, "u1", "e1"), v("junk_bolts") + 3 * v("junk_wires"));
  assert.ok(v("junk_bolts") > 0 && v("junk_wires") > 0);
});
