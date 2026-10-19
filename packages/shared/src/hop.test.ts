import assert from "node:assert/strict";
import { test } from "node:test";
import {
  abortVerdict,
  arriveVerdict,
  canonicalItemList,
  commitVerdict,
  fnv1aHex,
  HOP_CLOSED_REASONS,
  hopClosedReason,
  hopReserveExpired,
  itemsHashOf,
  rejoinVerdict,
  snapshotHashOk,
  transitRefOf,
  transitTicketFresh,
} from "./hop.js";
import { decodeFirstCrossing, encodeFirstCrossing } from "./quests.js";
import { joinTicketPayload } from "./types.js";
import { HOP, gateDenyLabel, GATE_FLAG_LABEL, GATE_DENY_LABEL } from "./world-rules.js";
import { CLOSE_CODES, C2S, S2C, WORLD_JOIN_ERR } from "./protocol.js";

test("fnv1aHex: the 32-bit FNV-1a reference values", () => {
  assert.equal(fnv1aHex(""), "811c9dc5");
  assert.equal(fnv1aHex("a"), "e40c292c");
  assert.equal(fnv1aHex("foobar"), "bf9cf968");
});

test("itemsHash: canonical — order, case and fungibles do not matter; resources by ev:seq", () => {
  const a = [{ uid: "B" }, { uid: "a" }, {}, { uid: "" }];
  const b = [{ uid: "A" }, { uid: "b" }];
  assert.deepEqual(canonicalItemList(a), ["a", "b"]);
  assert.equal(itemsHashOf(a), itemsHashOf(b));
  assert.notEqual(itemsHashOf(a), itemsHashOf([{ uid: "a" }]));
  const res = [{ ev: "E1", seqs: [3, 1] }, { ev: "e0", seqs: [2] }];
  assert.deepEqual(canonicalItemList([], res), ["e0:2", "e1:1", "e1:3"]);
  assert.notEqual(itemsHashOf(a, res), itemsHashOf(a));
  assert.ok(snapshotHashOk({ items: a, res, itemsHash: itemsHashOf(b, [...res].reverse()) }));
  assert.ok(!snapshotHashOk({ items: a, res, itemsHash: itemsHashOf(b) }));
});

test("commit verdicts: reserved → commit; past RESERVE_TTL_MS → expire; closed → refuse; committed → replay", () => {
  const t0 = 1_000_000;
  assert.equal(commitVerdict({ state: "reserved", reservedAt: t0 }, t0 + HOP.RESERVE_TTL_MS - 1), "commit");
  assert.equal(commitVerdict({ state: "reserved", reservedAt: t0 }, t0 + HOP.RESERVE_TTL_MS), "expire");
  assert.deepEqual(commitVerdict({ state: "aborted", reservedAt: t0 }, t0), { refuse: "aborted" });
  assert.deepEqual(commitVerdict({ state: "expired", reservedAt: t0 }, t0), { refuse: "expired" });
  assert.equal(commitVerdict({ state: "committed", reservedAt: t0 }, t0 + 999_999), "replay");
  assert.equal(commitVerdict({ state: "arrived", reservedAt: t0 }, t0), "replay");
  assert.equal(commitVerdict({ state: "arrived", reservedAt: t0, reason: null }, t0), "replay");
  // Plan §5 п. 570: a hop closed before B placed the session answers `settled`, never a ticket into a room that is gone.
  for (const reason of HOP_CLOSED_REASONS) assert.equal(commitVerdict({ state: "arrived", reservedAt: t0, reason }, t0), "settled");
  assert.deepEqual(commitVerdict(null, t0), { refuse: "unknown_hop" });
  assert.ok(hopReserveExpired(t0, t0 + HOP.RESERVE_TTL_MS));
});

test("abort verdicts: only reserved aborts; committed answers with the commit; unknown leaves a tombstone", () => {
  assert.equal(abortVerdict({ state: "reserved" }), "abort");
  assert.equal(abortVerdict({ state: "aborted" }), "aborted");
  assert.equal(abortVerdict({ state: "expired" }), "aborted");
  assert.equal(abortVerdict({ state: "committed" }), "replay");
  assert.equal(abortVerdict({ state: "arrived" }), "replay");
  for (const reason of HOP_CLOSED_REASONS) assert.equal(abortVerdict({ state: "arrived", reason }), "settled");
  // The reasons of aborted / expired hops never make them `settled`.
  assert.equal(abortVerdict({ state: "expired", reason: "room_void" }), "aborted");
  assert.equal(abortVerdict(null), "tombstone");
});

test("closed hops (plan §5 п. 563, 568): only an `arrived` hop with a closing reason", () => {
  assert.equal(hopClosedReason({ state: "arrived", reason: "room_end" }), "room_end");
  assert.equal(hopClosedReason({ state: "arrived", reason: "corrupt" }), "corrupt");
  assert.equal(hopClosedReason({ state: "arrived", reason: null }), null);
  assert.equal(hopClosedReason({ state: "arrived" }), null);
  assert.equal(hopClosedReason({ state: "expired", reason: "room_end" }), null);
  assert.equal(hopClosedReason({ state: "committed", reason: "mia_unarrived" }), null);
});

test("transit refs (plan WP-8 «От WP-7»): a tile key keeps its <tileKey>@<tileCycle>#<lockId>, nothing else crosses", () => {
  assert.equal(transitRefOf("key_t3", "2,-1@4711#1"), "2,-1@4711#1");
  assert.equal(transitRefOf("key_t2", "1,0@0#0"), "1,0@0#0");
  assert.equal(transitRefOf("key_t4", "-2,2@123#12"), "-2,2@123#12");
  assert.equal(transitRefOf("key_t3", ""), undefined);
  assert.equal(transitRefOf("key_t3", undefined), undefined);
  assert.equal(transitRefOf("key_t3", "2,-1@4711"), undefined, "no lock");
  assert.equal(transitRefOf("key_t3", "2,-1@x#1"), undefined, "the cycle is a number");
  assert.equal(transitRefOf("key_t3", "toolong-key@1#1"), undefined);
  assert.equal(transitRefOf("note_cache", "cache:1:2:3:4"), undefined, "a clue note's ref is room-local");
  assert.equal(transitRefOf("junk_dogtag", "x1"), undefined, "dog tags carry userIds, not refs");
  assert.equal(transitRefOf("key_zarya", "1,0@1#0"), undefined, "a Steppe key has no ref");
});

test("arrive verdicts: committed once, then already_arrived; wrong room and open states refused", () => {
  const m = "11111111-1111-4111-8111-111111111111";
  assert.equal(arriveVerdict({ state: "committed", toMatch: m }, m.toUpperCase()), "arrive");
  assert.equal(arriveVerdict({ state: "arrived", toMatch: m }, m), "already_arrived");
  assert.deepEqual(arriveVerdict({ state: "reserved", toMatch: m }, m), { refuse: "not_committed" });
  assert.deepEqual(arriveVerdict({ state: "committed", toMatch: m }, "22222222-2222-4222-8222-222222222222"), { refuse: "wrong_room" });
  assert.deepEqual(arriveVerdict(null, m), { refuse: "unknown_hop" });
});

test("rejoin verdicts by the last hop (HW §7.6 step 10)", () => {
  const t0 = 5_000;
  assert.equal(rejoinVerdict(null, t0), "normal");
  assert.equal(rejoinVerdict({ state: "reserved", reservedAt: t0 }, t0 + 1), "in_transit");
  assert.equal(rejoinVerdict({ state: "reserved", reservedAt: t0 }, t0 + HOP.RESERVE_TTL_MS), "normal");
  assert.equal(rejoinVerdict({ state: "committed", reservedAt: t0 }, t0), "transit");
  for (const s of ["arrived", "aborted", "expired"] as const) assert.equal(rejoinVerdict({ state: s, reservedAt: t0 }, t0), "normal");
  assert.ok(transitTicketFresh(0, HOP.TICKET_TTL_MS));
  assert.ok(!transitTicketFresh(0, HOP.TICKET_TTL_MS + 1));
});

test("JoinTicket: hopId is signed last and only when present (older tickets keep their payload)", () => {
  const base = { userId: "u", nickname: "n", issuedAt: 1, loadoutId: "", matchId: "m", entryId: "e", worldId: "eu1", tileKey: "1,-1", protoV: 2 };
  const plain = joinTicketPayload(base);
  assert.equal(plain, "u.n.1..m.e|w.eu1.1,-1.2");
  assert.equal(joinTicketPayload({ ...base, hopId: "h" }), `${plain}|h.h`);
  assert.equal(joinTicketPayload({ userId: "u", nickname: "n", issuedAt: 1, loadoutId: "", hopId: "h" }), "u.n.1...|h.h");
});

test("First crossing wire format round-trips and clamps", () => {
  assert.equal(encodeFirstCrossing(0, 0), "fc|0|0");
  assert.equal(encodeFirstCrossing(1, 1, [{ x: 10.4, y: -3, done: true }, { x: 5, y: 6, done: false }, { x: 1, y: 1, done: false }]), "fc|1|1|10,-3,1;5,6,0");
  assert.deepEqual(decodeFirstCrossing("fc|1|1|10,-3,1;5,6,0"), { step: 1, opened: 1, marks: [{ x: 10, y: -3, done: true }, { x: 5, y: 6, done: false }] });
  assert.equal(encodeFirstCrossing(9, -1), "fc|3|0");
  assert.equal(decodeFirstCrossing("2|0|0"), null);
  assert.equal(decodeFirstCrossing(""), null);
});

test("WP-8 refusal labels: the flags read as at the gate, a failed commit says so", () => {
  assert.equal(gateDenyLabel("failed"), "Gate failed — try again");
  assert.equal(GATE_DENY_LABEL.first_raid, GATE_FLAG_LABEL.FIRST_RAID);
  assert.equal(GATE_DENY_LABEL.newbie, GATE_FLAG_LABEL.NEWBIE);
});

test("protocol: the hop messages and the transit close code", () => {
  assert.equal(C2S.GATE, "gate");
  assert.equal(C2S.READY, "ready");
  assert.equal(S2C.TRANSIT, "transit");
  assert.equal(CLOSE_CODES.TRANSIT, 4106);
  assert.equal(WORLD_JOIN_ERR.IN_TRANSIT, "in_transit");
  const codes = Object.values(CLOSE_CODES);
  assert.equal(new Set(codes).size, codes.length, "close codes are unique");
});
