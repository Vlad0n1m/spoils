import { test } from "node:test";
import assert from "node:assert/strict";
import { SEAT, sideSeatCap, tileSeatCap } from "./world-rules.js";
import { SERVER_RESTARTED_LABEL, TILE_CLOSES_LABEL, TILE_RESTARTED_LABEL, TILE_SEALED_LABEL, hexTilePlate, parseHostId, seatRefusal, sideKey, worldServerName } from "./world-api.js";
import { PROTOCOL_V } from "./protocol.js";
import { joinTicketPayload } from "./types.js";

test("seatRefusal (HW §7.4): T1 lobby vs gate caps, T2–T4 cap and side quota, the rival extra on an event tile", () => {
  assert.equal(seatRefusal({ tier: 1, via: "lobby", held: SEAT.CAP.T1_LOBBY - 1, sideHeld: 0 }), null);
  assert.equal(seatRefusal({ tier: 1, via: "lobby", held: SEAT.CAP.T1_LOBBY, sideHeld: 0 }), "tile_full");
  assert.equal(seatRefusal({ tier: 1, via: "gate", held: SEAT.CAP.T1_LOBBY, sideHeld: 0 }), null, "gate arrivals until T1_GATE");
  assert.equal(seatRefusal({ tier: 1, via: "gate", held: SEAT.CAP.T1_GATE, sideHeld: 0 }), "tile_full");
  assert.equal(seatRefusal({ tier: 1, via: "lobby", held: SEAT.CAP.T1_LOBBY - 2, sideHeld: 0, need: 4 }), "tile_full", "a party needs room for all");
  for (const tier of [2, 3, 4] as const) {
    const side = sideSeatCap(tier);
    assert.equal(seatRefusal({ tier, via: "gate", held: side - 1, sideHeld: side - 1 }), null);
    assert.equal(seatRefusal({ tier, via: "gate", held: side, sideHeld: side }), "side_full");
    assert.equal(seatRefusal({ tier, via: "gate", held: SEAT.CAP[tier], sideHeld: 0 }), "tile_full");
    // Event tile: a side under RIVAL_EXTRA_BELOW gets the extra seats, a big side does not.
    assert.equal(seatRefusal({ tier, via: "gate", held: SEAT.CAP[tier], sideHeld: 0, eventTile: true }), null);
    assert.equal(seatRefusal({ tier, via: "gate", held: tileSeatCap(tier, true), sideHeld: 0, eventTile: true }), "tile_full");
    assert.equal(seatRefusal({ tier, via: "gate", held: SEAT.CAP[tier], sideHeld: SEAT.RIVAL_EXTRA_BELOW, eventTile: true }), "tile_full");
  }
});

test("host ids (plan §5 p. 113): <world>-h<N>[b] ends with its path segment; side keys; server names", () => {
  assert.deepEqual(parseHostId("eu1-h2"), { worldId: "eu1", index: 2, green: false, path: "/h2" });
  assert.deepEqual(parseHostId("eu1-h12b"), { worldId: "eu1", index: 12, green: true, path: "/h12b" });
  assert.equal(parseHostId("world-1"), null);
  assert.equal(parseHostId("eu1-h0"), null);
  assert.equal(sideKey("g1", "g2", "u"), "g1");
  assert.equal(sideKey(null, "g2", "u"), "g2");
  assert.equal(sideKey(null, null, "u"), "u:u");
  assert.equal(worldServerName("eu1"), "EU-1");
  assert.equal(worldServerName("asia12"), "ASIA-12");
});

test("the join ticket signs the hex fields last and only when present", () => {
  const base = { userId: "u", nickname: "n", issuedAt: 1, loadoutId: "" };
  assert.equal(joinTicketPayload(base), "u.n.1...");
  assert.equal(joinTicketPayload({ ...base, worldId: "eu1", tileKey: "1,0", protoV: PROTOCOL_V }), `u.n.1...|w.eu1.1,0.${PROTOCOL_V}`);
  assert.equal(joinTicketPayload({ ...base, tutorial: true, tileKey: "1,0" }), "u.n.1...|x.1.|w..1,0.");
});

test("tile plates of the world map (HW §4.2, §5.5): sealed, restarted empty, closing at the wipe", () => {
  assert.equal(hexTilePlate({ open: false, closesAfterWipe: false, reopenEmpty: false }), TILE_SEALED_LABEL);
  assert.equal(hexTilePlate({ open: true, closesAfterWipe: true, reopenEmpty: true }), TILE_RESTARTED_LABEL);
  assert.equal(hexTilePlate({ open: true, closesAfterWipe: true, reopenEmpty: false }), TILE_CLOSES_LABEL);
  assert.equal(hexTilePlate({ open: true, closesAfterWipe: false, reopenEmpty: false }), null);
  assert.deepEqual([TILE_RESTARTED_LABEL, SERVER_RESTARTED_LABEL, TILE_CLOSES_LABEL, TILE_SEALED_LABEL], [
    "Restarted · looted",
    "Server restarted — your gear is back in your stash",
    "Closes after this wipe",
    "Sealed",
  ]);
});
