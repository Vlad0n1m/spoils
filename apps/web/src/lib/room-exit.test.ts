/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/room-exit.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLOSE_CODES, HOP_CROSSING_CLOSED, WORLD_JOIN_ERR } from "@extract/shared";
import { describeJoinFailure, describeRoomExit, errorCodeAndReason, splitJoinError } from "./room-exit";
import { ROOM_ATTACH_TIMEOUT } from "./room-join";

describe("describeRoomExit", () => {
  it("loadout_rejected (with or without the EntryRejectReason detail) explains the released loadout", () => {
    for (const exit of [
      describeRoomExit(409, "loadout_rejected:expired"),
      describeRoomExit(409, "loadout_rejected"),
      describeRoomExit(CLOSE_CODES.LOADOUT_REJECTED),
      describeRoomExit(undefined, "loadout_rejected:weird_reason"),
    ]) {
      assert.ok(exit);
      assert.equal(exit.action, "retry");
      assert.equal(exit.code, "loadout_rejected");
      assert.equal(exit.title, "Loadout not locked");
      assert.doesNotMatch(exit.message, /network/i);
    }
    assert.match(describeRoomExit(409, "loadout_rejected:expired")!.message, /expired/);
  });

  it("maps every world join refusal to its text and action", () => {
    const cases: Array<[number, string, RegExp, "retry" | "back" | "reload"]> = [
      // Overlapping maps: the next map is already open, so Try again lands there.
      [409, WORLD_JOIN_ERR.ENTRY_CLOSED, /stopped taking new raiders\. Try again to drop into the next one/, "retry"],
      [503, WORLD_JOIN_ERR.WORLD_FULL, /The map is full/, "retry"],
      [503, `${WORLD_JOIN_ERR.WORLD_FULL}:party`, /can't fit your whole party/, "retry"],
      [410, WORLD_JOIN_ERR.MAP_GONE, /This map just wiped\. Try again/, "retry"],
      [409, WORLD_JOIN_ERR.EXIT_SETTLING, /Settling your last raid…/, "retry"],
      [409, WORLD_JOIN_ERR.IN_RAID, /still on another map/, "back"],
      [409, WORLD_JOIN_ERR.ENTRY_LIMIT, /You've dropped into this map 4 times/, "back"],
      [503, WORLD_JOIN_ERR.WEB_UNAVAILABLE, /account service/, "retry"],
      [401, WORLD_JOIN_ERR.INVALID_TICKET, /no longer valid/, "retry"],
      [409, `${WORLD_JOIN_ERR.MAP_MISMATCH}:abc123`, /New version out.*Reload to get the new one/, "reload"],
    ];
    for (const [status, reason, text, action] of cases) {
      const exit = describeRoomExit(status, reason);
      assert.ok(exit, reason);
      assert.equal(exit.code, splitJoinError(reason).code, reason);
      assert.match(`${exit.title} ${exit.message}`, text, reason);
      assert.equal(exit.action, action, reason);
    }
  });

  it("the wipe close is benign after an outcome, and explained without one", () => {
    assert.equal(describeRoomExit(CLOSE_CODES.WIPED, "", { hadOutcome: true }), null);
    const exit = describeRoomExit(CLOSE_CODES.WIPED);
    assert.ok(exit);
    assert.equal(exit.title, "The map wiped");
    assert.equal(exit.action, "back");
  });

  it("NOT_IN_WORLD replaces the old roster kick; JOINED_ELSEWHERE still explains the other tab", () => {
    assert.equal(describeRoomExit(CLOSE_CODES.NOT_IN_WORLD)?.code, "not_in_world");
    // Hex hop (plan §5 п. 570): the hop W closed with room B before the arrival.
    const crossing = describeRoomExit(CLOSE_CODES.NOT_IN_WORLD, HOP_CROSSING_CLOSED);
    assert.equal(crossing?.code, "crossing_closed");
    assert.equal(crossing?.action, "back");
    assert.equal(describeRoomExit(CLOSE_CODES.NOT_IN_WORLD, "not_in_world")?.code, "not_in_world");
    assert.equal(describeRoomExit(CLOSE_CODES.NOT_IN_WORLD)?.action, "back");
    assert.equal(describeRoomExit(CLOSE_CODES.JOINED_ELSEWHERE)?.title, "You joined from another tab");
  });

  it("normal closes need no message; unknown codes still read as a lost connection", () => {
    assert.equal(describeRoomExit(undefined), null);
    assert.equal(describeRoomExit(1000), null);
    assert.equal(describeRoomExit(4000), null);
    assert.equal(describeRoomExit(1006)?.title, "Connection lost");
    assert.equal(describeRoomExit(409, "something_new")?.title, "Connection lost");
  });

  it("map_mismatch carries the server's map hash for the one automatic reload", () => {
    assert.equal(describeRoomExit(409, `${WORLD_JOIN_ERR.MAP_MISMATCH}:abc123`)?.detail, "abc123");
  });
});

describe("describeJoinFailure", () => {
  it("a known refusal keeps its own text and action", () => {
    assert.deepEqual(describeJoinFailure(409, WORLD_JOIN_ERR.WORLD_FULL), describeRoomExit(409, WORLD_JOIN_ERR.WORLD_FULL));
    assert.equal(describeJoinFailure(409, `${WORLD_JOIN_ERR.MAP_MISMATCH}:h`).action, "reload");
  });

  it("anything else: player words with Try again, never the raw reason (the screen logs it)", () => {
    const plain = describeJoinFailure(undefined, "");
    for (const [code, reason] of [
      [undefined, "battle_join_failed"],
      [undefined, ""],
      [1006, ""],
      [409, "something_new"],
      [undefined, "weird_failure"],
      [undefined, ROOM_ATTACH_TIMEOUT],
      [undefined, "WebSocket connection to 'wss://game.spoils.gg' failed"],
    ] as const) {
      const exit = describeJoinFailure(code, reason);
      assert.equal(exit.code, "join_failed", String(reason));
      assert.equal(exit.action, "retry");
      assert.equal(exit.title, "Couldn't drop in");
      assert.match(exit.message, /^The game server didn't let this raid start\. Check your connection and try again/);
      assert.doesNotMatch(exit.message, /Lost the connection/);
      assert.deepEqual(exit, plain, `${String(reason)}: the same words whatever the reason`);
      if (reason) assert.ok(!exit.message.includes(reason), "no raw reason");
      assert.doesNotMatch(exit.message, /\(/);
    }
  });
});

describe("splitJoinError / errorCodeAndReason", () => {
  it("splits code and detail", () => {
    assert.deepEqual(splitJoinError("map_mismatch:ABC:def"), { code: "map_mismatch", detail: "ABC:def" });
    assert.deepEqual(splitJoinError("World_Full"), { code: "world_full", detail: "" });
    assert.deepEqual(splitJoinError(undefined), { code: "", detail: "" });
  });
  it("reads colyseus.js errors", () => {
    assert.deepEqual(errorCodeAndReason({ code: 409, message: "entry_closed" }), { code: 409, reason: "entry_closed" });
    assert.deepEqual(errorCodeAndReason("boom"), { code: undefined, reason: "boom" });
    assert.deepEqual(errorCodeAndReason(null), { code: undefined, reason: "" });
  });
});
