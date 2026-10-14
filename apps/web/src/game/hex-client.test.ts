/**
 * WP-9 raid client (docs/HEX_WORLD.md §6.9, §7.2, §12.3, §12.4): the wipe arrow's target (gates, extracts
 * by closeAt, the paid extract with a flare, newbies, first raid, no safe exit), gate labels and their
 * staleness, refusals with numbers, the prefetch band, the tile map LRU (the current map is never
 * evicted), the hex chunk mask (≤ 188 of 256 chunks baked), the raid singletons reset on a room switch,
 * the hex wipe pill / banners, the explicit WebGL context loss and the host path of a hop.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/game/hex-client.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  GATE,
  GATE_FLAG,
  GATE_FLAG_LABEL,
  GATE_STATE,
  GATES_STALE_LABEL,
  GEN,
  NEWBIE,
  TILE,
  WIPE_ARROW,
  encodeGates,
  gateReadyLabel,
  tileCornersPx,
  type GateEntry,
  type MapData,
} from "@extract/shared";
import { arrowVisible, escapeCaption, etaMs, gateBlocked, pickEscape, type EscapeGate, type EscapeInput } from "./wipe-escape";
import { GATE_DENY_SHOW_MS, denyText, destMapHash, gateAt, gateViews, needsNoExtractHint, prefetchMapIds } from "./gates-system";
import { MapCache } from "./map-cache";
import { ChunkCache, chunkGridOf, chunkKey, hexChunkSkip } from "./ground-chunks";
import { resetRaidSingletons } from "./raid-reset";
import { hudPanelRects, hudPanelsVersion, setHudPanel } from "./hud-panels";
import { bottomLaneBusy, holdBottomLane } from "./notice-lanes";
import { hudSelectSlot, setHudCommands } from "./hud-commands";
import { worldEventsView } from "./world-events-marks";
import { hexWipeView, WIPE_WARN_SHOW_MS } from "./hud";
import { destroyAppAndContext } from "./renderer";
import { hostUrl } from "../lib/colyseus";

const CLOCK = 20 * 60_000;
const gate = (slot: number, st: GateEntry["st"], destLeftMs: number, x: number, y = 0): EscapeGate => ({
  slot,
  x,
  y,
  entry: { slot: slot as GateEntry["slot"], st, destWipeS: (CLOCK + destLeftMs) / 1000, load: 1 },
  name: `T${slot}`,
  tier: 2,
});
const base = (over: Partial<EscapeInput> = {}): EscapeInput => ({
  x: 0,
  y: 0,
  clockMs: CLOCK,
  wipeClockMs: TILE.CYCLE_MS,
  gates: [],
  gatesStale: false,
  evacs: [],
  hasFlare: false,
  gateFlags: 0,
  ...over,
});

describe("wipe arrow target (HW §12.4)", () => {
  it("the smallest ETA wins between a gate and an extract", () => {
    const p = pickEscape(base({ gates: [gate(1, GATE_STATE.OPEN, 30 * 60_000, 3000)], evacs: [{ id: "E0", x: 1000, y: 0, closeAt: 0, usable: true, paid: false }] }));
    assert.equal(p.safe, true);
    assert.equal(p.target?.id, "E0");
    assert.equal(p.target?.etaMs, etaMs(1000));
  });

  it("a gate qualifies only with destWipe − now − ETA ≥ GATE.CLOSE_MS + margin, live data, open / warn", () => {
    const d = 4000;
    const need = GATE.CLOSE_MS + WIPE_ARROW.GATE_MARGIN_MS + etaMs(d);
    assert.equal(pickEscape(base({ gates: [gate(1, GATE_STATE.OPEN, need, d)] })).safe, true);
    assert.equal(pickEscape(base({ gates: [gate(1, GATE_STATE.OPEN, need - 1, d)] })).safe, false);
    assert.equal(pickEscape(base({ gates: [gate(1, GATE_STATE.WARN, need, d)] })).safe, true);
    assert.equal(pickEscape(base({ gates: [gate(1, GATE_STATE.FULL, need * 2, d)] })).safe, false);
    assert.equal(pickEscape(base({ gates: [gate(1, GATE_STATE.OPEN, need * 2, d)], gatesStale: true })).safe, false);
  });

  it("an extract qualifies while closeAt − clock ≥ ETA + margin (0 = open until the wipe); not when unusable", () => {
    const dist = 2000;
    const closeAt = CLOCK + Math.ceil(etaMs(dist)) + WIPE_ARROW.EVAC_MARGIN_MS;
    assert.equal(pickEscape(base({ evacs: [{ id: "E1", x: dist, y: 0, closeAt, usable: true, paid: false }] })).safe, true);
    assert.equal(pickEscape(base({ evacs: [{ id: "E1", x: dist, y: 0, closeAt: closeAt - 1, usable: true, paid: false }] })).safe, false);
    assert.equal(pickEscape(base({ evacs: [{ id: "E0", x: dist, y: 0, closeAt: 0, usable: true, paid: false }] })).safe, true);
    assert.equal(pickEscape(base({ evacs: [{ id: "E0", x: dist, y: 0, closeAt: 0, usable: false, paid: false }] })).safe, false);
  });

  it("the paid T2 extract needs an Evac flare", () => {
    const evacs = [{ id: "P1", x: 1500, y: 0, closeAt: 0, usable: true, paid: true }];
    assert.equal(pickEscape(base({ evacs })).safe, false);
    const p = pickEscape(base({ evacs, hasFlare: true }));
    assert.equal(p.target?.kind, "paid");
  });

  it("first raid blocks every gate; a newbie skips gates into tiles with < NEWBIE.GATE_MIN_LEFT_MS", () => {
    const far = gate(1, GATE_STATE.OPEN, 40 * 60_000, 1000);
    const near = gate(2, GATE_STATE.OPEN, NEWBIE.GATE_MIN_LEFT_MS - 60_000, 500);
    assert.equal(pickEscape(base({ gates: [far], gateFlags: GATE_FLAG.FIRST_RAID })).safe, false);
    assert.equal(pickEscape(base({ gates: [far, near], gateFlags: GATE_FLAG.NEWBIE })).target?.id, "g1");
    assert.equal(pickEscape(base({ gates: [far, near] })).target?.id, "g2");
    assert.equal(gateBlocked(GATE_FLAG.NEWBIE, NEWBIE.GATE_MIN_LEFT_MS), null);
  });

  it("no safe exit: red, toward the gate with the most time left; nothing at all → null", () => {
    const a = gate(1, GATE_STATE.CLOSED_WIPE, 60_000, 500);
    const b = gate(2, GATE_STATE.FULL, 90_000, 9000);
    const p = pickEscape(base({ gates: [a, b, gate(3, GATE_STATE.SEALED, 99 * 60_000, 10)] }));
    assert.equal(p.safe, false);
    assert.equal(p.target?.id, "g2");
    assert.equal(escapeCaption(p, (x) => x).startsWith(WIPE_ARROW.NO_SAFE_EXIT_LABEL), true);
    assert.deepEqual(pickEscape(base()), { target: null, safe: false });
  });

  it("the arrow shows from warn5; a newbie from NEWBIE.ARROW_FROM_S; never after the wipe", () => {
    const w5 = TILE.WARN_AT_S[1]! * 1000;
    assert.equal(arrowVisible(w5, false), true);
    assert.equal(arrowVisible(w5 + 1, false), false);
    assert.equal(arrowVisible(NEWBIE.ARROW_FROM_S * 1000, true), true);
    assert.equal(arrowVisible(0, true), false);
  });
});

/** A minimal hex MapData with two gates (Mill Creek 1,0: slots 1 and 2 lead to 2,-1 and 2,0). */
function hexMap(): MapData {
  return {
    id: "hex/s1a/1/0",
    width: TILE.SIZE,
    height: TILE.SIZE,
    shape: { kind: "hex", cx: TILE.HEX.CX, cy: TILE.HEX.CY, r: TILE.HEX.R, a: TILE.HEX.A },
    tile: { layoutId: "s1a", key: "1,0", q: 1, r: 0, tier: 1, biome: "farmland", name: "Mill Creek" },
    gates: [
      { slot: 1, to: "2,-1", x: TILE.EDGES[1].gateX, y: TILE.EDGES[1].gateY, r: GATE.R, arrivals: [], covers: [] },
      { slot: 2, to: "2,0", x: TILE.EDGES[2].gateX, y: TILE.EDGES[2].gateY, r: GATE.R, arrivals: [], covers: [] },
    ],
  } as unknown as MapData;
}

describe("gates (HW §7.2)", () => {
  const map = hexMap();
  const clock = 600_000;
  const str = encodeGates(clock / 1000, [
    { slot: 1, st: GATE_STATE.OPEN, destWipeS: clock / 1000 + 1872, load: 2 },
    { slot: 2, st: GATE_STATE.WARN, destWipeS: clock / 1000 + 372, load: 1 },
  ]);
  const none = { gateFlags: 0, gateReadyAt: 0 };

  it("labels from the rules book: open, warn; destination name and tier from the layout", () => {
    const v = gateViews(map, str, clock, none);
    assert.equal(v[0]!.label, "→ Dustbowl · T2 · 31:12");
    assert.equal(v[1]!.label, "→ Saltmarsh · T2 · wipes in 6:12");
    assert.deepEqual(v.map((x) => x.tone), ["open", "warn"]);
    assert.ok(v.every((x) => x.usable));
    assert.equal(v[0]!.mapId, "hex/s1a/2/-1");
  });

  it("stale gate data (older than GATE.STALE_MS) reads No live gate data and nothing is usable", () => {
    const v = gateViews(map, str, clock + GATE.STALE_MS + 1000, none);
    assert.ok(v.every((x) => x.label === GATES_STALE_LABEL && !x.usable && x.tone === "off"));
    assert.ok(gateViews(map, "", clock, none).every((x) => x.label === GATES_STALE_LABEL));
  });

  it("personal state: first raid, newbie near the wipe, cooldown, a refusal for a few seconds", () => {
    assert.equal(gateViews(map, str, clock, { gateFlags: GATE_FLAG.FIRST_RAID, gateReadyAt: 0 })[0]!.personal, GATE_FLAG_LABEL.FIRST_RAID);
    const nb = gateViews(map, str, clock, { gateFlags: GATE_FLAG.NEWBIE, gateReadyAt: 0 });
    assert.equal(nb[0]!.personal, null);
    assert.equal(nb[1]!.personal, GATE_FLAG_LABEL.NEWBIE);
    assert.equal(nb[1]!.usable, false);
    const cd = gateViews(map, str, clock, { gateFlags: 0, gateReadyAt: clock + 14_000 });
    assert.equal(cd[0]!.personal, gateReadyLabel(14_000));
    assert.equal(cd[0]!.usable, false);
    const shown = [{ slot: 1, text: "Tile full", until: 5_000 }];
    assert.equal(gateViews(map, str, clock, none, shown, 4_999)[0]!.personal, "Tile full");
    assert.equal(gateViews(map, str, clock, none, shown, 5_000)[0]!.personal, null);
    assert.ok(GATE_DENY_SHOW_MS > 0);
  });

  it("refusals carry their numbers; without them the fallback has no digits", () => {
    assert.equal(denyText({ t: "gate", slot: 1, deny: "kit_light", have: 240 }, 3), "Kit too light for T3 · 240/300");
    assert.equal(denyText({ t: "gate", slot: 1, deny: "guild_limit", have: 8, need: 8 }, 3), "Guild limit on this tile 8/8");
    assert.equal(denyText({ t: "gate", slot: 1, deny: "reserve_cooldown", waitMs: 30_000 }, 2), "Gate busy — try again in 0:30");
    assert.ok(!/\d/.test(denyText({ t: "gate", slot: 1, deny: "kit_light" }, 3).replace("T3", "")) || denyText({ t: "gate", slot: 1, deny: "kit_light" }, 3) === "Kit too light for this tile");
  });

  it("the half-circle holds the gate's player; prefetch within GATE.PREFETCH_PX of open gates only", () => {
    const v = gateViews(map, str, clock, none);
    const g = v[0]!;
    assert.equal(gateAt(v, g.x, g.y + g.r - 1)?.slot, 1);
    assert.equal(gateAt(v, g.x, g.y + g.r + 50), null);
    assert.deepEqual(prefetchMapIds(v, g.x, g.y + GATE.PREFETCH_PX - 10), ["hex/s1a/2/-1"]);
    assert.deepEqual(prefetchMapIds(v, TILE.HEX.CX, TILE.HEX.CY), []);
    const closed = gateViews(map, encodeGates(clock / 1000, [{ slot: 1, st: GATE_STATE.CLOSED_WIPE, destWipeS: 9999, load: 0 }]), clock, none);
    assert.deepEqual(prefetchMapIds(closed, g.x, g.y), []);
  });

  it("C2S.GATE hash: the client's own map first, the world meta's before it is built", () => {
    assert.equal(destMapHash("hex/s1a/2/-1", "abcd1234"), "abcd1234");
    assert.match(destMapHash("hex/s1a/2/-1", null), /^[0-9a-f]{8}$/);
    assert.equal(destMapHash("hex/zz/9/9", null), "");
  });

  it("the no-free-extract hint: once, only toward a tier without a free extract", () => {
    const v = gateViews(map, str, clock, none)[0]!;
    assert.equal(needsNoExtractHint(v, false), true);
    assert.equal(needsNoExtractHint(v, true), false);
    assert.equal(needsNoExtractHint({ ...v, tier: 1 }, false), false);
  });
});

describe("tile map cache (HW §6.9)", () => {
  const fake = (id: string) => ({ id, width: 1, height: 1, terrain: new Uint8Array(1) }) as unknown as MapData;

  it("LRU of three; the current map is never evicted", async () => {
    const built: string[] = [];
    const c = new MapCache(async (id) => {
      built.push(id);
      return fake(id);
    });
    await c.load("a");
    c.setCurrent("a");
    await c.load("b");
    await c.load("c");
    await c.load("d");
    assert.deepEqual(c.keys().sort(), ["a", "c", "d"]);
    assert.equal(c.has("a"), true, "current survives");
    c.setCurrent("d");
    await c.load("e");
    await c.load("f");
    assert.ok(c.has("d"));
    assert.equal(c.keys().length, 3);
    assert.deepEqual(built, ["a", "b", "c", "d", "e", "f"]);
  });

  it("concurrent loads share one build; a failed build is retried by the next load", async () => {
    let n = 0;
    let fail = true;
    const c = new MapCache(async (id) => {
      n++;
      if (fail) throw new Error("boom");
      return fake(id);
    });
    await assert.rejects(c.load("x"));
    fail = false;
    const [a, b] = await Promise.all([c.load("y"), c.load("y")]);
    assert.equal(a, b);
    assert.equal(n, 2);
    c.prefetch("y");
    assert.equal(n, 2);
  });
});

describe("hex ground chunks (HW §6.9)", () => {
  it("chunks wholly outside the hexagon are never baked: ≤ 188 of 256 (GEN.RIM_CHUNKS = 68 skipped)", () => {
    const map = hexMap();
    const g = chunkGridOf(map);
    assert.equal(g.cols * g.rows, 256);
    const skip = hexChunkSkip(map, g)!;
    let skipped = 0;
    for (let cy = 0; cy < g.rows; cy++) for (let cx = 0; cx < g.cols; cx++) if (skip(chunkKey(g, cx, cy))) skipped++;
    assert.equal(skipped, GEN.RIM_CHUNKS);
    // Sweep the whole tile with a big view: every chunk the cache asks to bake is inside the hexagon.
    const cache = new ChunkCache<number>(g, 1024, 0, skip);
    const baked = new Set<number>();
    for (let y = 0; y < map.height; y += 2048) {
      for (let x = 0; x < map.width; x += 2048) {
        cache.plan({ x0: x, y0: y, x1: x + 2048, y1: y + 2048 }, x + 1024, y + 1024);
        for (let k = cache.next(); k >= 0; k = cache.next()) {
          baked.add(k);
          cache.put(k, k);
        }
      }
    }
    assert.ok(baked.size <= 256 - GEN.RIM_CHUNKS, `baked ${baked.size}`);
    assert.equal(baked.size, 256 - GEN.RIM_CHUNKS);
    assert.equal(hexChunkSkip({ shape: undefined }, g), null);
  });

  it("the corners of the hexagon (tileCornersPx frame) stay inside baked chunks", () => {
    const map = hexMap();
    const g = chunkGridOf(map);
    const skip = hexChunkSkip(map, g)!;
    const { CX, CY, R } = TILE.HEX;
    for (const p of tileCornersPx({ q: 0, r: 0 })) {
      const x = Math.min(map.width - 1, Math.max(0, CX + Math.sign(p.x) * Math.min(Math.abs(p.x), R - 1)));
      const y = Math.min(map.height - 1, Math.max(0, CY + p.y));
      assert.equal(skip(chunkKey(g, Math.floor(x / g.chunk), Math.floor(y / g.chunk))), false);
    }
  });
});

describe("room switch (HW §12.3)", () => {
  it("raid singletons reset: HUD commands, HUD panels, the bottom lane, world-event marks", () => {
    let called = 0;
    setHudCommands({ selectSlot: () => called++ });
    setHudPanel("x", { x0: 0, y0: 0, x1: 10, y1: 10 });
    holdBottomLane(Number.MAX_SAFE_INTEGER);
    worldEventsView.clues = [{} as never];
    const v = hudPanelsVersion();
    resetRaidSingletons();
    hudSelectSlot(0);
    assert.equal(called, 0);
    assert.deepEqual(hudPanelRects(), []);
    assert.ok(hudPanelsVersion() > v);
    assert.equal(bottomLaneBusy(1), false);
    assert.deepEqual(worldEventsView.clues, []);
  });

  it("the final destroy loses the WebGL context explicitly (taken before destroy, only if still alive)", () => {
    let lost = 0;
    let isLost = false;
    const gl = { getExtension: () => ({ loseContext: () => lost++ }), isContextLost: () => isLost };
    let destroyed = 0;
    destroyAppAndContext({ destroy: () => destroyed++, renderer: { gl } });
    assert.equal(destroyed, 1);
    assert.equal(lost, 1);
    isLost = true;
    destroyAppAndContext({ destroy: () => destroyed++, renderer: { gl } });
    assert.equal(lost, 1);
    destroyAppAndContext({ destroy: () => destroyed++ });
    assert.equal(destroyed, 3);
  });

  it("host path of a hop: one client per URL", () => {
    assert.equal(hostUrl("wss://eu1.spoils.gg", "/h2"), "wss://eu1.spoils.gg/h2");
    assert.equal(hostUrl("wss://eu1.spoils.gg/", "h2b"), "wss://eu1.spoils.gg/h2b");
    assert.equal(hostUrl("ws://localhost:2567", null), "ws://localhost:2567");
    assert.equal(hostUrl("ws://localhost:2567", "/../../x"), "ws://localhost:2567");
  });
});

describe("hex wipe warnings (HW §12.4)", () => {
  it("toasts at warn10 / warn5 only for WIPE_WARN_SHOW_MS; banners at warn3 / warn1; edge pulse; 10…1", () => {
    const [w10, w5, w3, w1] = TILE.WARN_AT_S.map((s) => s * 1000);
    assert.equal(hexWipeView(w10 + 1000).state, "calm");
    assert.equal(hexWipeView(w10 + 1000).banner, null);
    assert.equal(hexWipeView(w10).banner, "Wipe in 10 min");
    assert.equal(hexWipeView(w10 - WIPE_WARN_SHOW_MS).banner, null);
    assert.equal(hexWipeView(w5).banner, "Wipe in 5 min — reach a gate or an extract");
    assert.equal(hexWipeView(w5).tone, "amber");
    assert.equal(hexWipeView(w3 - 1000).banner, "Wipe in 2:59 — get out");
    assert.equal(hexWipeView(w3 - 100_000).banner, "Wipe in 1:20 — get out");
    assert.equal(hexWipeView(w1).banner, "WIPE IN 1:00 — EVERYTHING ON YOU WILL BE LOST");
    assert.equal(hexWipeView(w1).edgePulse, true);
    assert.equal(hexWipeView(w3).edgePulse, false);
    assert.equal(hexWipeView(7_200).final, 8);
    assert.equal(hexWipeView(7_200).pill, "8");
    assert.equal(hexWipeView(0).banner, "Wiped — MIA");
  });
});

describe("crossing card (HW §12.3)", () => {
  it("a gate arrival reads CROSSING with the tile name and tier; the mark is taken once", async () => {
    const { titleCardText, hexTileName, hexExtractKind } = await import("./intro");
    const { markCrossing, takeCrossing } = await import("./crossing");
    const c = titleCardText({ mapId: "hex/s1a/0/-2", place: "Ridge Camp", todMin: null, weather: null, clockMs: 0, enteredAtMs: 0, crossing: true });
    assert.equal(c.kicker, "CROSSING");
    assert.equal(c.sub, "RIDGEBACK · T2");
    assert.equal(titleCardText({ mapId: "hex/s1a/0/-2", place: "x", todMin: null, weather: null, clockMs: 0, enteredAtMs: 0 }).kicker, "DEPLOYING");
    assert.equal(hexTileName("steppe"), null);
    assert.equal(hexExtractKind({ tile: { tier: 3 } as never }), "none");
    assert.equal(hexExtractKind({}), null);
    markCrossing();
    assert.equal(takeCrossing(), true);
    assert.equal(takeCrossing(), false);
  });
});

describe("First crossing (HW §8.5)", () => {
  it("decodes only its own wire format; lines from firstCrossingSteps with the containers count", async () => {
    const { decodeFirstCrossing, firstCrossingView } = await import("./first-crossing");
    const { firstCrossingSteps } = await import("@extract/shared");
    assert.equal(decodeFirstCrossing("0|1,2,0,a"), null, "the first-raid chain is not First crossing");
    assert.equal(decodeFirstCrossing(""), null);
    assert.equal(decodeFirstCrossing("fc|4|0"), null);
    const v = firstCrossingView("fc|1|1")!;
    assert.deepEqual(v.lines.map((l) => l.text), firstCrossingSteps());
    assert.deepEqual(v.lines.map((l) => l.state), ["done", "active", "todo"]);
    assert.equal(v.lines[1]!.count, `1/${NEWBIE.FIRST_CROSSING_CONTAINERS}`);
    assert.equal(firstCrossingView("fc|2|9")!.lines[1]!.count, `${NEWBIE.FIRST_CROSSING_CONTAINERS}/${NEWBIE.FIRST_CROSSING_CONTAINERS}`);
  });
});
