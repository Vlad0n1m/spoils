import { describe, it, test } from "node:test";
import assert from "node:assert/strict";
import { FIGHT, RES_EVENTS, RES_WEV_KEY, WEV_KIND, WEV_STATE, bandMid } from "@extract/shared";
import { CRASH_SMOKE, crashSmokeAnchor, crashSmokePuffs, resToast, wevStatusLine, wevToast } from "./world-events";
import { fightPoint, mmss, setHeat, worldEventsView } from "./world-events-marks";

test("world events: toasts for every transition, none for a burnt-out flare", () => {
  assert.equal(wevToast(WEV_KIND.DROP, WEV_STATE.ANNOUNCED, "Fuel Stop", 160_000, 310_000, 100_000)?.title, "SUPPLY DROP INBOUND");
  assert.match(wevToast(WEV_KIND.DROP, WEV_STATE.ANNOUNCED, "Fuel Stop", 160_000, 310_000, 100_000)!.sub, /Fuel Stop · lands in 1:00/);
  assert.equal(wevToast(WEV_KIND.DROP, WEV_STATE.ACTIVE, "Fuel Stop", 0, 0, 0)?.title, "SUPPLY DROP LANDED");
  assert.equal(wevToast(WEV_KIND.DROP, WEV_STATE.DONE, "Fuel Stop", 0, 0, 0), null);
  assert.equal(wevToast(WEV_KIND.HOT, WEV_STATE.ANNOUNCED, "Depot", 60_000, 540_000, 0)?.title, "HOT ZONE SOON");
  assert.equal(wevToast(WEV_KIND.HOT, WEV_STATE.ACTIVE, "Depot", 0, 480_000, 0)?.title, "HOT ZONE ACTIVE");
  assert.equal(wevToast(WEV_KIND.HOT, WEV_STATE.DONE, "Depot", 0, 0, 0, false), null, "an end we never saw active is not announced");
  assert.equal(wevToast(WEV_KIND.HOT, WEV_STATE.DONE, "Depot", 0, 0, 0, true)?.title, "HOT ZONE OVER");
});

test("world events: status lines count down and drop out when done", () => {
  assert.equal(wevStatusLine(WEV_KIND.DROP, WEV_STATE.ANNOUNCED, "Fuel Stop", 90_000, 0, 30_000), "Supply drop · Fuel Stop · 1:00");
  assert.equal(wevStatusLine(WEV_KIND.DROP, WEV_STATE.ACTIVE, "", 0, 0, 0), "Supply drop · open ground · landed");
  assert.equal(wevStatusLine(WEV_KIND.HOT, WEV_STATE.ACTIVE, "Depot", 0, 125_000, 5_000), "Hot zone · Depot · 2:00");
  assert.equal(wevStatusLine(WEV_KIND.HOT, WEV_STATE.DONE, "Depot", 0, 0, 0), null);
  assert.equal(mmss(-5), "0:00");
});

test("world events: a fight marker sits at its band's middle distance along the sector", () => {
  const p = fightPoint({ a: 0, b: 1, fromX: 1000, fromY: 2000 });
  assert.ok(Math.abs(p.x - (1000 + bandMid(1) * FIGHT.RADIUS)) < 1e-6 && Math.abs(p.y - 2000) < 1e-6);
  setHeat("3:1,40:3", 28_672);
  assert.deepEqual(worldEventsView.heat, [{ cell: 3, level: 1 }, { cell: 40, level: 3 }]);
  setHeat("", 28_672);
  assert.deepEqual(worldEventsView.heat, []);
});

test("world events (WP-10): a resource event's toasts — announced, running, over — and the personal notices", () => {
  const oil = RES_EVENTS.KINDS.oil.wevKind;
  assert.deepEqual(wevToast(oil, WEV_STATE.ANNOUNCED, "Pump yard", 190_000, 0, 60_000)?.sub, "OIL PUMP · 2:10");
  assert.equal(wevToast(oil, WEV_STATE.ACTIVE, "Pump yard", 0, 0, 0)?.sub, "Pump yard · barrels up for grabs");
  assert.equal(wevToast(oil, WEV_STATE.DONE, "", 0, 0, 0, false), null);
  assert.equal(wevToast(oil, WEV_STATE.DONE, "", 0, 0, 0, true)?.sub, "Over");
  assert.equal(resToast({ t: "res", def: "res_oil", qty: 3 } as never)?.title, "+3 Oil barrels");
  assert.equal(resToast({ t: "res_full", why: "bag", kind: "oil" } as never)?.title, "Bag full — no barrel");
  assert.equal(resToast({ t: "res_quota", kind: "oil", tag: "ABC" } as never)?.title, "Pump quota reached for [ABC]");
  assert.equal(resToast({ t: "res", def: "pistol_ammo", qty: 3 } as never), null, "not a resource");
  // The resource event's WorldEvent is not a minimap status line (the pills say it).
  assert.equal(wevStatusLine(oil, WEV_STATE.ACTIVE, "Pump yard", 0, 0, 0), null);
  assert.equal(RES_WEV_KEY, "e");
});

test("WP-10 spotlight (OIL.SPOTLIGHT): EventsMsg.spot pairs → marks until a time, bounded; the minimap keeps the live ones", async () => {
  const { OIL } = await import("@extract/shared");
  const { spotMarks, spotDots } = await import("./world-events-marks");
  assert.equal(spotMarks(undefined, 1, OIL.SPOTLIGHT.MAX_PTS), null);
  assert.equal(spotMarks("x", 1, OIL.SPOTLIGHT.MAX_PTS), null);
  assert.deepEqual(spotMarks([10, 20, 30, 40, 50], 900, OIL.SPOTLIGHT.MAX_PTS), [{ x: 10, y: 20, until: 900 }, { x: 30, y: 40, until: 900 }], "an odd tail is dropped");
  assert.deepEqual(spotMarks([1, Number.NaN, 3, 4], 5, 8), [{ x: 3, y: 4, until: 5 }]);
  assert.equal(spotMarks(Array.from({ length: 200 }, (_, i) => i), 1, OIL.SPOTLIGHT.MAX_PTS)!.length, OIL.SPOTLIGHT.MAX_PTS);
  worldEventsView.spot = [{ x: 500, y: 500, until: 2_000 }, { x: 9_000, y: 500, until: 900 }];
  const dots = spotDots({ x: 0, y: 0, w: 1_000, h: 1_000 }, 100, 1_000);
  assert.deepEqual(dots, [{ x: 50, y: 50, edge: false }], "the expired mark is gone");
  assert.equal(worldEventsView.spot.length, 1);
});

describe("WP-10: the Satellite Crash's smoke is seen from the whole tile (HW §9.6)", () => {
  it("rises: each puff climbs to RISE_PX over PERIOD_MS, grows and fades; the column is the same every period", () => {
    const a = crashSmokePuffs(1_000);
    assert.equal(a.length, CRASH_SMOKE.PUFFS);
    assert.deepEqual(crashSmokePuffs(1_000 + CRASH_SMOKE.PERIOD_MS).map((p) => Math.round(p.dy)), a.map((p) => Math.round(p.dy)));
    for (const p of a) {
      assert.ok(p.dy <= 0 && p.dy >= -CRASH_SMOKE.RISE_PX, `${p.dy}`);
      assert.ok(p.a >= 0 && p.a <= 0.75);
      assert.ok(p.r >= CRASH_SMOKE.PUFF_R);
    }
    // Higher puffs are bigger.
    const sorted = [...a].sort((p, q) => q.dy - p.dy);
    assert.ok(sorted.at(-1)!.r > sorted[0]!.r);
    // The edge column is smaller (scale).
    assert.ok(crashSmokePuffs(1_000, 0.5)[0]!.r < a[0]!.r);
  });

  it("stands at the crash when it is on the screen, else at the screen edge toward it, clear of the HUD's rows", () => {
    assert.deepEqual(crashSmokeAnchor({ x: 300, y: 200 }, 800, 600), { x: 300, y: 200, edge: false, angle: Math.atan2(200 - 300, 300 - 400) });
    const E = CRASH_SMOKE.EDGE;
    const right = crashSmokeAnchor({ x: 5_000, y: 300 }, 800, 600);
    assert.equal(right.edge, true);
    assert.equal(right.x, 800 - E.SIDE);
    assert.equal(right.y, 300);
    // Up and to the left (the wipe pill's corner): on the line toward it, below the HUD's top row.
    const corner = crashSmokeAnchor({ x: -4_000, y: -9_000 }, 800, 600);
    assert.ok(corner.edge && corner.y === E.TOP && corner.x > E.SIDE && corner.x < 400, JSON.stringify(corner));
    const down = crashSmokeAnchor({ x: 400, y: 9_000 }, 800, 600);
    assert.equal(down.y, 600 - E.BOTTOM);
    // A tiny screen keeps the column at its centre line rather than past it.
    const tiny = crashSmokeAnchor({ x: 400, y: -500 }, 200, 150);
    assert.ok(tiny.y >= 0 && tiny.y <= 75, JSON.stringify(tiny));
  });
});
