/**
 * WP-9 raid client (docs/HEX_WORLD.md §6.9, §7.2, §12.3, §12.4): the wipe arrow's target (gates, extracts
 * by closeAt, the paid extract with a flare, newbies, first raid, no safe exit), gate labels and their
 * staleness, refusals with numbers, the prefetch band, the tile map LRU (the current map is never
 * evicted), the hex chunk mask (≤ 188 of 256 chunks baked), the raid singletons reset on a room switch,
 * the hex wipe pill / banners, the explicit WebGL context loss and the host path of a hop.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/game/hex-client.test.ts
 */
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import {
  BattleState,
  GATE,
  GATE_FLAG,
  GATE_FLAG_LABEL,
  GATE_STATE,
  GATES_STALE_LABEL,
  GEN,
  HOP,
  NEWBIE,
  TILE,
  WIPE_ARROW,
  EVAC,
  PLAYER,
  Player,
  SelfState,
  encodeGates,
  gateReadyLabel,
  mapHash,
  paidEvacLeftLabel,
  tileCornersPx,
  type GateEntry,
  type MapData,
} from "@extract/shared";
import { arrowVisible, escapeCaption, etaMs, gateBlocked, pickEscape, type EscapeGate, type EscapeInput } from "./wipe-escape";
import {
  GATE_DENY_SHOW_MS,
  channelProgress,
  currentChannel,
  denyText,
  destMapHash,
  firstCrossingLit,
  gateAt,
  gateInteractHint,
  gatePress,
  gateTakesInteract,
  gateViews,
  inGateZone,
  needsNoExtractHint,
  noExtractHintAt,
  prefetchMapIds,
} from "./gates-system";
import { MapCache } from "./map-cache";
import { MAP_WORKER_TIMEOUT_MS, generateTileMap, resetMapWorkerForTests } from "./map-worker";
import { pageHapticGate } from "./haptics";
import { setTouchLook, touchLookNow } from "./camera";
import { ChunkCache, chunkGridOf, chunkKey, hexChunkSkip } from "./ground-chunks";
import { resetRaidSingletons } from "./raid-reset";
import { hudPanelRects, hudPanelsVersion, setHudPanel } from "./hud-panels";
import { bottomLaneBusy, holdBottomLane } from "./notice-lanes";
import { hudSelectSlot, setHudCommands } from "./hud-commands";
import { worldEventsView } from "./world-events-marks";
import { ARRIVAL_SHIELD_LABEL, BAG_FULL_HINT, buildHud, extractPillSlice, hexWipeView, hintActionable, interactHint, paidEvacOf, WIPE_WARN_SHOW_MS } from "./hud";
import { hexWipeWarnLevel } from "./haptics-system";
import { hexRing, rimBoulders, rimStyle } from "./hex-rim";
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

  it("stale gate data: the arrow leads only to extracts (HW §7.2), even with no safe exit", () => {
    const g = gate(1, GATE_STATE.OPEN, 30 * 60_000, 100);
    const e = { id: "E0", x: 9000, y: 0, closeAt: CLOCK + 1000, usable: true, paid: false };
    const p = pickEscape(base({ gates: [g], gatesStale: true, evacs: [e] }));
    assert.equal(p.safe, false);
    assert.equal(p.target?.kind, "evac");
    assert.equal(p.target?.id, "E0");
    assert.deepEqual(pickEscape(base({ gates: [g], gatesStale: true })), { target: null, safe: false });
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

  it("the zone is the half-circle inside the hexagon: the rim side of the edge is not in it", () => {
    for (const v of gateViews(map, str, clock, none)) {
      const inX = v.x + v.nx * (v.r - 5);
      const inY = v.y + v.ny * (v.r - 5);
      assert.ok(inGateZone(v, inX, inY), `slot ${v.slot} inside`);
      assert.equal(gateAt([v], v.x - v.nx * 40, v.y - v.ny * 40), null, `slot ${v.slot}: the rim behind the edge`);
      // The inward normal points at the hexagon's centre.
      assert.ok(Math.hypot(v.x + v.nx * 1000 - TILE.HEX.CX, v.y + v.ny * 1000 - TILE.HEX.CY) < Math.hypot(v.x - TILE.HEX.CX, v.y - TILE.HEX.CY));
    }
  });

  it("First crossing lights the gates of the step: toward a T2 with 20+ min (step 1), back to a T1 (step 3)", () => {
    const v = gateViews(map, str, clock, none);
    const toT2Long = v.filter((x) => x.tier === NEWBIE.FIRST_CROSSING_TIER && x.entry!.destWipeS * 1000 - clock >= NEWBIE.FIRST_CROSSING_MIN_LEFT_MS).map((x) => x.slot);
    assert.deepEqual([...firstCrossingLit(v, "fc|0|0", clock)], toT2Long);
    assert.ok(toT2Long.length > 0 && toT2Long.length < v.length, "the warn gate (6:12 left) is not lit");
    assert.deepEqual([...firstCrossingLit(v, "fc|1|0", clock)], []);
    assert.deepEqual([...firstCrossingLit(v, "0|1,2,0", clock)], [], "the first-raid chain lights nothing");
    const t1 = gateViews(map, str, clock, none).map((x) => ({ ...x, tier: 1 as const }));
    assert.deepEqual([...firstCrossingLit(t1, "fc|2|2", clock)].sort(), t1.filter((x) => x.usable).map((x) => x.slot).sort());
  });

  it("the channel ring: GATE.CHANNEL_MS of progress, held full while the reserve answer is awaited; the server's channel wins", () => {
    const ch = { slot: 1, startedAt: 10_000 };
    assert.equal(channelProgress(ch, 10_000), 0);
    assert.equal(channelProgress(ch, 10_000 + GATE.CHANNEL_MS / 2), 0.5);
    assert.equal(channelProgress(ch, 10_000 + GATE.CHANNEL_MS + 1000), 1);
    assert.equal(channelProgress(ch, 10_000 + GATE.CHANNEL_MS + 60_000), null);
    assert.equal(channelProgress(null, 0), null);
    assert.deepEqual(currentChannel({ gateChannelAt: 0, gateChannelSlot: -1 }, ch, null), ch);
    assert.deepEqual(currentChannel({ gateChannelAt: 12_000, gateChannelSlot: 2 }, ch, 1), { slot: 2, startedAt: 12_000 });
    assert.deepEqual(currentChannel({ gateChannelAt: 12_000, gateChannelSlot: -1 }, null, 4), { slot: 4, startedAt: 12_000 });
    assert.equal(currentChannel({ gateChannelAt: 12_000, gateChannelSlot: -1 }, null, null), null);
  });

  it("E in a gate: a body, container or item in reach takes it (C2S.INTERACT), the channel only when E has nothing else", () => {
    const v = gateViews(map, str, clock, none);
    const g = v.find((x) => x.usable)!;
    // A gate fight left a body 60 px inside the half-circle; the player stands next to it.
    const px = g.x + g.nx * 120;
    const py = g.y + g.ny * 120;
    assert.ok(gateAt(v, px, py), "the player stands in the gate");
    const corpses = new Map([["c1", { x: px + g.nx * 60, y: py + g.ny * 60, empty: false, label: "Rook" }]]);
    const state = { containerState: [], corpses, items: new Map() } as never;
    const hint = interactHint({ state, map, x: px, y: py });
    assert.equal(hint, "F — search Rook's body");
    assert.equal(gateTakesInteract(g, hintActionable(hint)), false, "E loots the body, no 5 s channel");
    // Nothing in reach: E starts the channel and the HUD offers it.
    const empty = { containerState: [], corpses: new Map(), items: new Map() } as never;
    assert.equal(interactHint({ state: empty, map, x: px, y: py }), null);
    assert.equal(gateTakesInteract(g, hintActionable(null)), true);
    assert.equal(gateInteractHint(g), `F — cross to ${g.name} · T${g.tier}`);
    // A hint E cannot act on (bag full) does not hold the gate; an unusable gate never takes E.
    assert.equal(hintActionable(`${BAG_FULL_HINT}Scrap`), false);
    assert.equal(gateTakesInteract({ usable: false }, false), false);
    assert.equal(gateTakesInteract(null, false), false);
    assert.ok(PLAYER.INTERACT_RADIUS < g.r, "a dropped item can lie inside the zone");
  });

  it("E again while this gate's channel runs is taken and sends nothing (a double tap never restarts it)", () => {
    const g = { slot: 2, usable: true };
    const idle = { gateChannelAt: 0, gateChannelSlot: -1 };
    const base = { view: g, otherTarget: false, alive: true, live: true, server: idle, predicted: null, clockMs: 50_000 };
    assert.equal(gatePress(base), "send");
    // Predicted from this client's own C2S.GATE 1 s ago: held until the channel and the reserve wait are over.
    const predicted = { slot: 2, startedAt: 49_000 };
    assert.equal(gatePress({ ...base, predicted }), "hold");
    assert.equal(gatePress({ ...base, predicted, clockMs: 49_000 + GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS + 1 }), "send");
    // Another gate's prediction (the player walked over): this gate starts its own.
    assert.equal(gatePress({ ...base, predicted: { slot: 4, startedAt: 49_000 } }), "send");
    // The server's channel: this slot (or a slot it does not name) holds, another slot's does not.
    assert.equal(gatePress({ ...base, server: { gateChannelAt: 48_000, gateChannelSlot: 2 } }), "hold");
    assert.equal(gatePress({ ...base, server: { gateChannelAt: 48_000, gateChannelSlot: -1 } }), "hold");
    assert.equal(gatePress({ ...base, server: { gateChannelAt: 48_000, gateChannelSlot: 5 } }), "send");
    // Not the gate's press: E has its own target, no usable gate, the raider is down or watching.
    assert.equal(gatePress({ ...base, otherTarget: true }), "pass");
    assert.equal(gatePress({ ...base, view: { slot: 2, usable: false } }), "pass");
    assert.equal(gatePress({ ...base, view: null }), "pass");
    assert.equal(gatePress({ ...base, alive: false }), "pass");
    assert.equal(gatePress({ ...base, live: false }), "pass");
  });

  it("the no-free-extract hint: once, only toward a tier without a free extract", () => {
    const v = gateViews(map, str, clock, none)[0]!;
    assert.equal(needsNoExtractHint(v, false), true);
    assert.equal(needsNoExtractHint(v, true), false);
    assert.equal(needsNoExtractHint({ ...v, tier: 1 }, false), false);
    // Screen space, below the raider and above the bottom HUD, wrapped inside the screen (phone sideways, desktop).
    for (const [w, h] of [[844, 390], [1440, 900]] as const) {
      const at = noExtractHintAt(w, h);
      assert.equal(at.x, w / 2);
      assert.ok(at.y > h / 2 && at.y < h * 0.7, `${w}×${h}: between the raider and the bottom HUD`);
      assert.ok(at.wrap <= w * 0.8 && at.wrap <= 640, `${w}×${h}: wrapped inside the screen`);
    }
  });
});

describe("tile map cache (HW §6.9)", () => {
  const fake = (id: string) => ({ id, width: 1, height: 1, terrain: new Uint8Array(1) }) as unknown as MapData;
  /** A map mapHash can read; `byte` changes its terrain (a drifting generator). */
  const hashable = (id: string, byte: number) =>
    ({ id, genVersion: 1, width: 1, height: 1, rects: [], circles: [], bushes: [], containers: [], lootSpots: [], spawns: [], extracts: [], terrain: new Uint8Array([byte]) }) as unknown as MapData;

  it("join / hop hash: this client's own build, made now when nothing prepared it — never the server's echoed back", async () => {
    let builds = 0;
    const serverMap = hashable("hex/s1a/1/0", 1);
    const serverHash = mapHash(serverMap);
    // Auto / a guest / a newcomer: the lobby built nothing; this client's generator drifts (terrain byte 2).
    const c = new MapCache(async (id) => {
      builds++;
      return hashable(id, 2);
    });
    assert.equal(c.has("hex/s1a/1/0"), false);
    const own = await c.ownHash("hex/s1a/1/0");
    assert.equal(builds, 1, "built at the join");
    assert.equal(own, mapHash(hashable("hex/s1a/1/0", 2)));
    assert.notEqual(own, serverHash, "the room's map_mismatch check sees the drift");
    assert.equal(await c.ownHash("hex/s1a/1/0"), own);
    assert.equal(builds, 1, "a prepared map is not built twice");
    // A tile this page cannot build: the join / hop fails instead of sending any hash.
    const broken = new MapCache(async () => {
      throw new Error("unknown hex map");
    });
    await assert.rejects(broken.ownHash("hex/zz/9/9"));
  });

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

  it("ownHash survives its map being evicted by builds finishing in the same tick (a hop never fails on that)", async () => {
    const gates: Array<() => void> = [];
    // Builds finish only when released: the hop's map and two gate prefetches land together.
    const c = new MapCache(
      (id) =>
        new Promise<MapData>((resolve) => {
          gates.push(() => resolve(hashable(id, id.length)));
        }),
      1,
    );
    const own = c.ownHash("hex/s1a/2/0");
    c.prefetch("hex/s1a/2/-1");
    c.prefetch("hex/s1a/1/1");
    for (const g of gates) g();
    assert.equal(await own, mapHash(hashable("hex/s1a/2/0", "hex/s1a/2/0".length)));
    assert.equal(c.has("hex/s1a/2/0"), false, "it was evicted meanwhile (cap 1)");
  });

  it("a map put again for the same id gets its hash from the new object; a clear drops builds still running", async () => {
    const c = new MapCache(async (id) => hashable(id, 1));
    c.put("hex/s1a/1/0", hashable("hex/s1a/1/0", 1));
    const h1 = c.hashOf("hex/s1a/1/0");
    c.put("hex/s1a/1/0", hashable("hex/s1a/1/0", 7));
    assert.notEqual(c.hashOf("hex/s1a/1/0"), h1);
    assert.equal(c.hashOf("hex/s1a/1/0"), mapHash(hashable("hex/s1a/1/0", 7)));
    let release: () => void = () => {};
    const slow = new MapCache(
      (id) =>
        new Promise<MapData>((resolve) => {
          release = () => resolve(hashable(id, 1));
        }),
    );
    const p = slow.load("hex/s1a/0/1");
    slow.clear();
    release();
    await p;
    assert.equal(slow.has("hex/s1a/0/1"), false, "a build from before clear() does not refill the cache");
  });
});

describe("map worker deadline (HW §6.9, §7.6)", () => {
  it("is under HOP.ARRIVE_GRACE_MS: B places an arrival that has not connected by then", () => {
    assert.ok(MAP_WORKER_TIMEOUT_MS < HOP.ARRIVE_GRACE_MS);
  });

  it("a worker that misses it is dropped for the page: this build and the next run on the main thread", async () => {
    const posted: unknown[] = [];
    class StuckWorker {
      onmessage: unknown = null;
      onerror: unknown = null;
      onmessageerror: unknown = null;
      terminated = false;
      constructor() {
        made++;
      }
      postMessage(m: unknown) {
        posted.push(m);
      }
      terminate() {
        this.terminated = true;
      }
    }
    let made = 0;
    const g = globalThis as unknown as { window?: unknown; Worker?: unknown };
    const prev = { window: g.window, Worker: g.Worker };
    g.window = {};
    g.Worker = StuckWorker;
    mock.timers.enable({ apis: ["setTimeout"] });
    resetMapWorkerForTests();
    try {
      const first = generateTileMap("hex/s1a/1/0");
      assert.equal(posted.length, 1, "asked the worker");
      mock.timers.tick(MAP_WORKER_TIMEOUT_MS);
      const m = await first;
      assert.equal(m.id, "hex/s1a/1/0", "built on the main thread after the deadline");
      const second = await generateTileMap("hex/s1a/-1/1");
      assert.equal(second.id, "hex/s1a/-1/1");
      assert.equal(posted.length, 1, "the stuck worker is not asked again");
      assert.equal(made, 1);
    } finally {
      mock.timers.reset();
      resetMapWorkerForTests();
      g.window = prev.window;
      g.Worker = prev.Worker;
    }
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
  it("raid singletons reset: HUD commands, HUD panels, the bottom lane, world-event marks, haptics, camera look", () => {
    let called = 0;
    setHudCommands({ selectSlot: () => called++ });
    setHudPanel("x", { x0: 0, y0: 0, x1: 10, y1: 10 });
    holdBottomLane(Number.MAX_SAFE_INTEGER);
    worldEventsView.clues = [{} as never];
    // A long buzz just played in A (its gap and priority hold the gate) and the aim stick leans the camera.
    const hg = pageHapticGate();
    assert.equal(hg.fire("lowHp", 1_000), true);
    assert.equal(hg.fire("lowHp", 1_100), false, "lowHp's gap holds before the switch");
    setTouchLook(120, -40);
    assert.deepEqual(touchLookNow(), { x: 120, y: -40 });
    const v = hudPanelsVersion();
    resetRaidSingletons();
    assert.equal(hg.fire("lowHp", 1_100), true, "B starts with fresh haptic gaps");
    assert.equal(touchLookNow(), null, "B's camera follows the pointer until the stick moves again");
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

  it("switchRoom hands the Application, textures and icons to B's renderer; A's stage goes, nothing is destroyed", async () => {
    const { GameRenderer } = await import("./renderer");
    let tickerRemoved = 0;
    let stageChildDestroyed = 0;
    let appDestroyed = 0;
    let iconsDestroyed = 0;
    const app = {
      ticker: { remove: () => tickerRemoved++ },
      stage: { removeChildren: () => [{ destroy: () => stageChildDestroyed++ }, { destroy: () => stageChildDestroyed++ }] },
      destroy: () => appDestroyed++,
      renderer: { gl: { getExtension: () => ({ loseContext: () => assert.fail("no context loss on a hop") }), isContextLost: () => false } },
    };
    const tex = { atlas: "kept" };
    const icons = { destroy: () => iconsDestroyed++ };
    const roomA = { sessionId: "a", state: null };
    const roomB = { sessionId: "b", state: null };
    const a = new GameRenderer({ room: roomA, mountEl: {} } as never);
    Object.assign(a as unknown as Record<string, unknown>, { app, tex, icons, started: true });
    let selected = 0;
    setHudCommands({ selectSlot: () => selected++ });
    const b = a.switchRoom(roomB as never);
    const opts = (b as unknown as { opts: { room: unknown; gpu?: { app: unknown; tex: unknown; icons: unknown } } }).opts;
    assert.equal(opts.room, roomB);
    assert.equal(opts.gpu?.app, app);
    assert.equal(opts.gpu?.tex, tex);
    assert.equal(opts.gpu?.icons, icons);
    assert.deepEqual([appDestroyed, iconsDestroyed], [0, 0], "the Application and the icon cache live on in B");
    assert.equal(tickerRemoved, 1);
    assert.equal(stageChildDestroyed, 2, "A's stage (world, fog, minimap, screen layer) is gone");
    assert.equal((a as unknown as { app: unknown }).app, null);
    hudSelectSlot(0);
    assert.equal(selected, 0, "the raid singletons were reset for B");
    // A stopped renderer has nothing to hand over: B starts its own Application (the reconnect fallback).
    const c = new GameRenderer({ room: roomA, mountEl: {} } as never);
    c.stop();
    assert.equal((c.switchRoom(roomB as never) as unknown as { opts: { gpu?: unknown } }).opts.gpu, undefined);
  });

  it("host path of a hop: one client per URL", () => {
    assert.equal(hostUrl("wss://eu1.spoils.gg", "/h2"), "wss://eu1.spoils.gg/h2");
    assert.equal(hostUrl("wss://eu1.spoils.gg/", "h2b"), "wss://eu1.spoils.gg/h2b");
    assert.equal(hostUrl("ws://localhost:2567", null), "ws://localhost:2567");
    assert.equal(hostUrl("ws://localhost:2567", ""), "ws://localhost:2567");
    // A path the join answer let through but that is not one plain segment fails loudly (never the bare URL).
    for (const bad of ["/../../x", "//evil.example", "/h-1", "/h123456789", "/H1"]) {
      assert.throws(() => hostUrl("ws://localhost:2567", bad), /bad_host_path/, bad);
    }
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

describe("tile wipe haptics and the T3/T4 extract pill (HW §12.4)", () => {
  it("hex tiles buzz on TILE.WARN_AT_S, one level per threshold", () => {
    const [w10, w5, w3, w1, fin] = TILE.WARN_AT_S.map((s) => s * 1000);
    assert.deepEqual([w10 + 1, w10, w5, w3, w1, fin, 0].map(hexWipeWarnLevel), [0, 1, 2, 3, 4, 5, 0]);
  });

  it("no extract on the tile: the pill says so instead of `Extract closed` / `No extract in reach`", () => {
    const snap = { phase: "open", clockMs: 0, extractOpenAtMs: 0, nearestExtract: null, extracts: [], self: null, noExtract: true } as never;
    assert.equal(extractPillSlice(snap).kind, "noextract");
    assert.equal(extractPillSlice({ ...(snap as object), noExtract: false } as never).kind, "open");
    assert.equal(extractPillSlice({ ...(snap as object), phase: "ended" } as never).kind, "none");
  });
});

describe("hex rim (HW §6.9: cliffs or a drop by biome)", () => {
  it("every biome has a look; boulders sit outside the hexagon, the same for every client", () => {
    for (const b of ["farmland", "steppe", "forest", "badlands", "industrial"]) assert.ok(rimStyle(b).kind === "cliff" || rimStyle(b).kind === "drop", b);
    assert.equal(rimStyle("farmland").kind, "drop");
    assert.equal(rimStyle("badlands").kind, "cliff");
    assert.notEqual(rimStyle("forest").base, rimStyle("badlands").base);
    const shape = { kind: "hex" as const, cx: TILE.HEX.CX, cy: TILE.HEX.CY, r: TILE.HEX.R, a: TILE.HEX.A };
    const a = rimBoulders(shape, 42);
    assert.deepEqual(rimBoulders(shape, 42), a);
    assert.notDeepEqual(rimBoulders(shape, 43), a);
    // Outside the hexagon: depth from the nearest edge is negative (beyond the apothem along that normal).
    for (const b of a) {
      const ang = Math.atan2(b.y - shape.cy, b.x - shape.cx);
      const sector = Math.round((ang - Math.PI / 6) / (Math.PI / 3));
      const nAng = Math.PI / 6 + sector * (Math.PI / 3);
      const along = (b.x - shape.cx) * Math.cos(nAng) + (b.y - shape.cy) * Math.sin(nAng);
      assert.ok(along > shape.a, `boulder at ${b.x},${b.y} inside the hexagon`);
    }
    const ring = hexRing(shape, 100);
    assert.equal(ring.length, 6);
    assert.ok(Math.abs(Math.hypot(ring[0]!.x - shape.cx, ring[0]!.y - shape.cy) - (shape.r * (shape.a + 100)) / shape.a) < 1e-6);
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

  it("step 2's marked containers ride in the same field and show as quest marks (Marked crate pins)", async () => {
    const { decodeFirstCrossing, firstCrossingMarks } = await import("./first-crossing");
    const { questMarks } = await import("./quest-marks");
    const raw = "fc|1|1|5200,6100,1;7300,4800,0";
    assert.deepEqual(decodeFirstCrossing(raw)!.marks, [{ x: 5200, y: 6100, done: true }, { x: 7300, y: 4800, done: false }]);
    const q = firstCrossingMarks(raw)!;
    assert.equal(q.step, "crates");
    assert.deepEqual(questMarks(q).map((m) => [m.x, m.y, m.done, m.label]), [[5200, 6100, true, "MARKED CRATE"], [7300, 4800, false, "MARKED CRATE"]]);
    assert.equal(firstCrossingMarks("fc|0|0|5200,6100,0"), null, "marks only on the containers step");
    assert.equal(firstCrossingMarks("fc|1|0"), null);
    assert.equal(decodeFirstCrossing("fc|1|0|x,y,z")!.marks.length, 0, "garbage marks are dropped");
  });
});

describe("arrival shield and paid evac in the raid (HW §7.1, §8.1)", () => {
  it("the HUD shows the shield while SelfState.shieldUntil is ahead of the room clock; Evac x/4 only on a T2 with the field", () => {
    const t2 = { ...hexMap(), tile: { ...hexMap().tile!, tier: 2 } } as MapData;
    assert.equal(paidEvacOf(t2, { evacLeft: 3 }), paidEvacLeftLabel(3));
    assert.equal(paidEvacOf(t2, { evacLeft: 0 }), `Evac 0/${EVAC.PAID_PER_CYCLE}`);
    assert.equal(paidEvacOf(t2, {}), null, "before WP-7's field: nothing, not a false 0/4");
    assert.equal(paidEvacOf(hexMap(), { evacLeft: 3 }), null, "T1: free extracts, no count");
    assert.equal(paidEvacOf(null, { evacLeft: 3 }), null);
    assert.equal(ARRIVAL_SHIELD_LABEL, "Shielded — hidden until you act");
    // Until WP-7 / WP-8 merge, the schema has no evacLeft / shieldUntil: set them as the patches will.
    const state = new BattleState();
    state.phase = "open";
    state.mapId = "hex/s1a/2/0";
    state.durationMs = TILE.CYCLE_MS;
    state.entryCloseMs = 1;
    Object.assign(state, { evacLeft: 2 });
    state.players.set("me", Object.assign(new Player(), { sessionId: "me", x: 8000, y: 8000 }));
    const self = new SelfState();
    state.self.set("p0", self);
    const snap = (shieldUntil: number) => {
      Object.assign(self, { shieldUntil });
      return buildHud({ state, sessionId: "me", selfKey: "p0", selfPos: { x: 8000, y: 8000 }, clockMs: 60_000, killFeed: [], pingMs: null, map: t2 });
    };
    const on = snap(64_000);
    assert.equal(on.hexShield, true);
    assert.equal(snap(59_000).hexShield, false, "the first action ended it (the server moved shieldUntil back)");
    assert.equal(snap(0).hexShield, false);
    assert.equal(on.paidEvac, paidEvacLeftLabel(2));
    assert.equal(extractPillSlice(on).paidEvac, paidEvacLeftLabel(2));
  });
});
