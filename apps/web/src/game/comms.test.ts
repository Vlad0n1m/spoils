/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/comms.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COMMS, type PingKind } from "@extract/shared";
import { CommsStore, OWN_PING_COLOR, PINGS_PER_PINGER, parseEmotes, parsePings, pingColor, pingEdgeLabel, snapPing, wheelOptions, wheelPick, WHEEL_DEAD_PX } from "./comms";

const ping = (by: string, x = 10, k: PingKind = "go", name = "Rook") => ({ k, x, y: 20, by, name });

describe("comms (client)", () => {
  it("parsePings / parseEmotes keep well-formed entries only", () => {
    assert.deepEqual(parsePings(null), []);
    const p = parsePings([
      ping("p1"),
      { k: "nuke", x: 1, y: 2, by: "p1", name: "A" },
      { k: "go", x: Number.NaN, y: 2, by: "p1", name: "A" },
      { k: "go", x: 1, y: 2, by: "evil", name: "A" },
      { k: "help", x: 1, y: 2, by: "p2", name: "  " + "N".repeat(40) },
      { k: "loot", x: 1, y: 2, by: "p3" },
    ]);
    assert.deepEqual(p.map((q) => [q.k, q.by, q.name]), [
      ["go", "p1", "Rook"],
      ["help", "p2", "N".repeat(24)],
      ["loot", "p3", "Mate"],
    ]);
    assert.deepEqual(parseEmotes([{ id: "s1", e: "gg" }, { id: "s2", e: "free text" }, { id: "", e: "hi" }, { id: "x".repeat(65), e: "hi" }]), [{ id: "s1", e: "gg" }]);
  });

  it("CommsStore: pings last PING_TTL_MS, at most PINGS_PER_PINGER per pinger (the oldest goes)", () => {
    const s = new CommsStore();
    assert.equal(s.ingest({ pings: [ping("p1", 1), ping("p1", 2), ping("p2", 3)] }, 0), 3);
    s.ingest({ pings: [ping("p1", 4), ping("p1", 5)] }, 100);
    assert.equal(PINGS_PER_PINGER, 3);
    assert.deepEqual(s.pings(200).map((p) => p.x), [2, 3, 4, 5], "p1 keeps its 3 newest (2, 4, 5), p2 its one");
    assert.deepEqual(s.pings(COMMS.PING_TTL_MS + 50).map((p) => p.x), [4, 5], "the first batch expired");
    assert.deepEqual(s.pings(COMMS.PING_TTL_MS + 100).map((p) => p.x), []);
    assert.equal(s.ingest(undefined, 0), 0);
  });

  it("CommsStore: one bubble per player (the newest), gone after EMOTE_TTL_MS", () => {
    const s = new CommsStore();
    s.ingest({ emotes: [{ id: "a", e: "gg" }] }, 0);
    s.ingest({ emotes: [{ id: "a", e: "sorry" }, { id: "b", e: "hi" }] }, 1000);
    assert.deepEqual(s.emotes(1500).map((e) => [e.id, e.e]), [["a", "sorry"], ["b", "hi"]]);
    assert.deepEqual(s.emotes(1000 + COMMS.EMOTE_TTL_MS), []);
  });

  it("snapPing: a quick ping snaps to an enemy first, then loot, else 'Going here' at the point", () => {
    const self = { x: 0, y: 0 };
    const enemy = { x: 140, y: 100, kind: "enemy" as const };
    const crate = { x: 95, y: 100, kind: "loot" as const };
    const point = { x: 100.4, y: 100.6 };
    assert.deepEqual(snapPing(null, point, self, [crate, enemy], [], 64), { k: "enemy", x: 140, y: 100 });
    assert.deepEqual(snapPing(null, point, self, [crate, { ...enemy, x: 400 }], [], 64), { k: "loot", x: 95, y: 100 });
    assert.deepEqual(snapPing(null, point, self, [{ ...enemy, x: 400 }], [], 64), { k: "go", x: 100, y: 101 });
    // Wheel kinds.
    assert.deepEqual(snapPing("loot", point, self, [crate, enemy], [], 64), { k: "loot", x: 95, y: 100 });
    assert.deepEqual(snapPing("enemy", point, self, [crate], [], 64), { k: "enemy", x: 100, y: 101 }, "nothing to snap: the point");
    assert.deepEqual(snapPing("help", point, { x: 7, y: 8 }, [enemy], [], 64), { k: "help", x: 7, y: 8 }, "Need help marks the player");
    assert.deepEqual(snapPing("extract", point, self, [], [{ x: 3000, y: 0 }, { x: 200, y: 900 }], 64), { k: "extract", x: 200, y: 900 }, "the nearest own extract");
    assert.deepEqual(snapPing("go", point, self, [enemy], [], 64), { k: "go", x: 100, y: 101 });
  });

  it("wheelPick: sector 0 straight up, clockwise, a dead zone in the middle", () => {
    assert.equal(wheelPick(0, 0, 5), -1);
    assert.equal(wheelPick(0, -(WHEEL_DEAD_PX - 1), 5), -1);
    assert.equal(wheelPick(0, -40, 5), 0);
    assert.equal(wheelPick(40, -12, 5), 1);
    assert.equal(wheelPick(25, 35, 5), 2);
    assert.equal(wheelPick(-25, 35, 5), 3);
    assert.equal(wheelPick(-40, -12, 5), 4);
    assert.equal(wheelPick(-5, -40, 5), 0, "just left of the top still the top");
    assert.equal(wheelPick(0, 40, 10), 5);
    assert.deepEqual(wheelOptions("all").map((o) => (o.t === "ping" ? o.k : o.e)), ["enemy", "loot", "go", "help", "extract", "gg", "thanks", "sorry", "hi", "follow"]);
  });

  it("ping colours and the edge label", () => {
    const mates = [{ key: "p4", color: 0x4fd1ff }];
    assert.equal(pingColor("p1", "p1", mates), OWN_PING_COLOR);
    assert.equal(pingColor("p4", "p1", mates), 0x4fd1ff);
    assert.equal(pingColor("p9", "p1", mates), 0xffffff);
    assert.equal(pingEdgeLabel("enemy", 33.6), "Enemy · 34 m");
    assert.equal(pingEdgeLabel("go", 0.2), "Going here · 1 m");
  });
});
