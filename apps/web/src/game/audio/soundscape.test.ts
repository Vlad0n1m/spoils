/**
 * Zone-aware ambience (soundscape.ts) without Web Audio: biome probing, bed levels and the calls
 * each biome allows. Geometry is hand-built so the test does not follow the map generator; one
 * check runs on the generated map to make sure its emitters and river are actually read.
 *
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/audio/soundscape.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TERRAIN, generateMap, type AmbientEmitter } from "@extract/shared";
import {
  SCAPE,
  birdRate,
  callDelayMs,
  emptyScapeBeds,
  emptySoundscape,
  polylineNearest,
  scapeBeds,
  soundscapeAt,
  type ScapeMap,
  type Soundscape,
} from "./soundscape";

const CELL = 64;
const SIZE = 4096;

/** 4096² of grass, a N–S river at x = 1000 with a shallow ford cell, forest over x 2500–3500, a generator. */
function testMap(ambient: AmbientEmitter[] = [{ x: 3000, y: 3800, r: 900, k: "generator" }]): ScapeMap {
  const cols = SIZE / CELL;
  const terrain = new Uint8Array(cols * cols).fill(TERRAIN.GRASS);
  for (let r = 0; r < cols; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * CELL;
      if (x >= 2500 && x < 3500) terrain[r * cols + c] = TERRAIN.FOREST;
    }
  }
  terrain[10 * cols + Math.floor(1000 / CELL)] = TERRAIN.SHALLOW;
  return { river: [1000, 0, 1000, SIZE], ambient, terrain, terrainCols: cols, terrainRows: cols, terrainCell: CELL };
}

const at = (m: ScapeMap, x: number, y: number) => soundscapeAt(m, x, y, emptySoundscape());
const DAY = { light: 1, rain: 0, fog: 0, wind: 0.2 };

describe("polylineNearest", () => {
  it("projects onto the closest segment and clamps at its ends", () => {
    const o = { dx: 0, dy: 0 };
    assert.equal(polylineNearest([0, 0, 100, 0, 100, 100], 50, 30, o), 30);
    assert.deepEqual(o, { dx: 0, dy: -30 });
    assert.equal(polylineNearest([0, 0, 100, 0], -30, -40, o), 50);
    assert.deepEqual(o, { dx: 30, dy: 40 });
    assert.equal(polylineNearest([0, 0, 100, 0, 100, 100], 130, 60, o), 30);
    assert.equal(polylineNearest([5, 5], 5, 9, o), 4);
    assert.equal(polylineNearest([], 5, 9, o), Number.POSITIVE_INFINITY);
  });
});

describe("soundscapeAt", () => {
  const m = testMap();

  it("the river is full on the banks, fades with distance and pans toward the water", () => {
    assert.equal(at(m, 1000 + SCAPE.RIVER_NEAR_PX - 1, 2000).river, 1);
    let prev = 2;
    for (let d = 0; d <= SCAPE.RIVER_FAR_PX + 200; d += 50) {
      const s = at(m, 1000 + d, 2000);
      assert.ok(s.river <= prev + 1e-12 && s.river >= 0 && s.river <= 1, `d ${d}: ${s.river}`);
      prev = s.river;
    }
    assert.equal(at(m, 1000 + SCAPE.RIVER_FAR_PX + 1, 2000).river, 0);
    assert.ok(at(m, 1600, 2000).riverPan < 0, "east of the river: water on the left");
    assert.ok(at(m, 400, 2000).riverPan > 0, "west of the river: water on the right");
    assert.ok(Math.abs(at(m, 400, 2000).riverPan) <= SCAPE.PAN_WIDTH);
  });

  it("standing in the ford is on the river, centred", () => {
    const s = at(m, 1000 + 20, 10 * CELL + 10);
    assert.equal(s.river, 1);
    assert.equal(s.riverPan, 0);
  });

  it("machinery hums near generator and sawmill emitters only, panned toward the loudest", () => {
    assert.equal(at(m, 3000, 3800).hum, 1);
    assert.equal(at(m, 3000 + 900 * SCAPE.HUM_FULL_FRAC - 1, 3800).hum, 1);
    assert.equal(at(m, 3000 + 901, 3800).hum, 0);
    const mid = at(m, 3500, 3800);
    assert.ok(mid.hum > 0 && mid.hum < 1);
    assert.ok(mid.humPan < 0, "emitter to the west");
    const quiet = testMap([
      { x: 3000, y: 3800, r: 2200, k: "forest" },
      { x: 3000, y: 3800, r: 2200, k: "wind" },
      { x: 3000, y: 3800, r: 900, k: "river" },
    ]);
    assert.equal(at(quiet, 3000, 3800).hum, 0, "forest / wind / river emitters are not machines");
    const saw = testMap([{ x: 500, y: 500, r: 1400, k: "sawmill" }]);
    assert.equal(at(saw, 600, 500).hum, 1);
  });

  it("forest and grass fractions follow the terrain probe", () => {
    const deep = at(m, 3000, 2000);
    assert.equal(deep.forest, 1);
    assert.equal(deep.grass, 0);
    const open = at(m, 1800, 2000);
    assert.equal(open.forest, 0);
    assert.equal(open.grass, 1);
    const edge = at(m, 2500, 2000);
    assert.ok(edge.forest > 0 && edge.forest < 1);
    assert.ok(Math.abs(edge.forest + edge.grass - 1) < 1e-12);
  });

  it("allocates nothing: the output record is reused", () => {
    const out = emptySoundscape();
    assert.equal(soundscapeAt(m, 3000, 2000, out), out);
  });
});

describe("scapeBeds", () => {
  const meadow: Soundscape = { river: 0, riverPan: 0, hum: 0, humPan: 0, forest: 0, grass: 1 };
  const woods: Soundscape = { river: 0, riverPan: 0, hum: 0, humPan: 0, forest: 1, grass: 0 };
  const beds = (s: Soundscape, env = DAY, indoor = false) => scapeBeds(s, env, indoor, emptyScapeBeds());

  it("grasshoppers sing in open grass on bright, dry, calm days only", () => {
    assert.ok(beds(meadow).meadow > 0.5);
    assert.equal(beds(woods).meadow, 0);
    assert.equal(beds(meadow, { ...DAY, rain: 0.6 }).meadow, 0, "rain");
    assert.equal(beds(meadow, { ...DAY, light: 0.3 }).meadow, 0, "dark");
    assert.ok(beds(meadow, { ...DAY, wind: 1 }).meadow < beds(meadow).meadow, "wind");
    assert.equal(beds({ ...meadow, hum: 1 }).meadow, 0, "machines drown them");
    assert.ok(beds(meadow, DAY, true).meadow < beds(meadow).meadow, "indoors");
  });

  it("the forest rustles louder in the wind and the open-field wind bed steps back under the trees", () => {
    assert.ok(beds(woods, { ...DAY, wind: 1 }).forest > beds(woods, { ...DAY, wind: 0 }).forest);
    assert.equal(beds(meadow).forest, 0);
    assert.ok(beds(woods).windMul < 1);
    assert.equal(beds(meadow).windMul, 1);
  });

  it("every level stays in 0..1 for any biome and weather", () => {
    for (const s of [meadow, woods, { river: 1, riverPan: -0.6, hum: 1, humPan: 0.6, forest: 0.5, grass: 0.5 }]) {
      for (const light of [0.12, 0.65, 1]) {
        for (const rain of [0, 0.6, 1]) {
          for (const wind of [0, 1]) {
            for (const indoor of [false, true]) {
              const b = beds(s, { light, rain, fog: rain, wind }, indoor);
              for (const v of [b.river, b.hum, b.forest, b.meadow, b.windMul]) assert.ok(v >= 0 && v <= 1, JSON.stringify({ s, light, rain, wind, indoor, b }));
            }
          }
        }
      }
    }
  });
});

describe("calls", () => {
  const open: Soundscape = { river: 0, riverPan: 0, hum: 0, humPan: 0, forest: 0, grass: 1 };
  const woods: Soundscape = { ...open, forest: 1, grass: 0 };
  const factory: Soundscape = { ...open, hum: 1 };

  it("birds trill densely in the woods, sparsely in the open, never by machinery", () => {
    assert.ok(birdRate(woods) < 1 && birdRate(open) > 1);
    assert.equal(birdRate(factory), Number.POSITIVE_INFINITY);
  });

  it("crows call over open land, woodpeckers drum in a dry forest", () => {
    for (const u of [0, 0.5, 1]) {
      const crow = callDelayMs("crow", open, DAY, u);
      assert.ok(crow >= SCAPE.CROW_MS[0] && crow <= SCAPE.CROW_MS[1]);
      const pecker = callDelayMs("woodpecker", woods, DAY, u);
      assert.ok(pecker >= SCAPE.WOODPECKER_MS[0] && pecker <= SCAPE.WOODPECKER_MS[1]);
    }
    assert.equal(callDelayMs("crow", woods, DAY, 0.5), Number.POSITIVE_INFINITY);
    assert.equal(callDelayMs("woodpecker", open, DAY, 0.5), Number.POSITIVE_INFINITY);
    assert.equal(callDelayMs("woodpecker", woods, { light: 1, rain: 0.5 }, 0.5), Number.POSITIVE_INFINITY, "rain");
    assert.ok(Number.isFinite(callDelayMs("crow", open, { light: 1, rain: 0.4 }, 0.5)), "crows don't mind a drizzle");
    assert.equal(callDelayMs("crow", open, { light: 0.2, rain: 0 }, 0.5), Number.POSITIVE_INFINITY, "dark");
    assert.equal(callDelayMs("crow", factory, DAY, 0.5), Number.POSITIVE_INFINITY, "machines");
  });
});

describe("generated map", () => {
  it("reads the generator's emitters and river", () => {
    const map = generateMap("steppe");
    const gen = map.ambient.find((e) => e.k === "generator");
    assert.ok(gen, "the generator places machinery emitters");
    assert.equal(at(map, gen.x, gen.y).hum, 1);
    assert.ok(map.river.length >= 4, "a river centre line");
    const s = at(map, map.river[2]!, map.river[3]!);
    assert.equal(s.river, 1);
  });
});
