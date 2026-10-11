/**
 * Zone-aware ambience (immersion, 11.10): what the place around the listener sounds like, layered
 * on the weather beds of ambience.ts. It reads only static map data every client already has — the
 * river centre line, the MapData.ambient emitters the generator places at generators and the
 * sawmill, and the terrain grid — so it costs a few lookups at the director's 4 Hz and nothing on
 * the network:
 *
 *  - river  : water rushing over stones, full on the banks, gone past RIVER_FAR_PX, panned to the water;
 *  - hum    : machinery near generator / sawmill emitters (industrial POIs), panned to the nearest;
 *  - forest : the canopy rustling under the trees, louder in the wind (the open-field wind bed
 *             steps back there);
 *  - meadow : grasshoppers in open grass on bright, dry, calm days — the daytime counterpart of the
 *             night crickets;
 *  - calls  : one-shots by biome — bird trills (dense in the woods, sparse in the open, none next to
 *             machinery), crows over open land, a woodpecker in the forest. No fake gunfire or
 *             footsteps: in an extraction shooter a decoy sound is misinformation, not mood.
 *
 * Everything here is pure and allocation-free (callers pass the output records), tested in
 * soundscape.test.ts; AmbientDirector (ambience.ts) turns it into loop gains and one-shots.
 */
import { TERRAIN, TERRAIN_KIND_MASK, type AmbientEmitter } from "@extract/shared";
import { clamp } from "./spatial";

export const SCAPE = {
  /** Terrain probe: a 3×3 grid of points this far apart around the listener. */
  PROBE_PX: 320,
  /** River bed: full level within NEAR of the centre line, silent past FAR. */
  RIVER_NEAR_PX: 220,
  RIVER_FAR_PX: 1100,
  /** Machinery: full level inside this fraction of an emitter's radius, silent at the radius. */
  HUM_FULL_FRAC: 0.3,
  /** Directional beds pan at most this far, reached PAN_SPAN_PX to the side. */
  PAN_SPAN_PX: 900,
  PAN_WIDTH: 0.6,
  /** Grasshoppers want daylight (light ramp), dry air and little wind. */
  MEADOW_LIGHT: [0.55, 0.85] as const,
  /** No birdsong where the hum is louder than this. */
  BIRD_HUM_MAX: 0.6,
  /** Bird trill interval multiplier: open land (sparse) → deep forest (dense). */
  BIRD_RATE_OPEN: 1.6,
  BIRD_RATE_FOREST: 0.55,
  /** Crows call over open land every 18–40 s; a woodpecker drums in the forest every 25–55 s. */
  CROW_MS: [18_000, 40_000] as const,
  WOODPECKER_MS: [25_000, 55_000] as const,
  /** A call kind is "here" above these biome fractions. */
  CROW_OPEN_MIN: 0.5,
  WOODPECKER_FOREST_MIN: 0.45,
} as const;

/** Biome around the listener (soundscapeAt). */
export interface Soundscape {
  /** 0..1 closeness of the river (1 on the banks or in the water). */
  river: number;
  /** -1..1 pan toward the nearest point of the river. */
  riverPan: number;
  /** 0..1 machinery hum from the loudest generator / sawmill emitter. */
  hum: number;
  /** -1..1 pan toward that emitter. */
  humPan: number;
  /** Fractions of the terrain probe that are forest / open grass (0..1). */
  forest: number;
  grass: number;
}

export function emptySoundscape(): Soundscape {
  return { river: 0, riverPan: 0, hum: 0, humPan: 0, forest: 0, grass: 0 };
}

/** The static map fields the soundscape reads (a full MapData fits). */
export interface ScapeMap {
  river: readonly number[];
  ambient: readonly AmbientEmitter[];
  terrain: Uint8Array;
  terrainCols: number;
  terrainRows: number;
  terrainCell: number;
}

const smoothstep = (a: number, b: number, v: number) => {
  const k = clamp((v - a) / (b - a), 0, 1);
  return k * k * (3 - 2 * k);
};

function terrainKindAt(m: ScapeMap, x: number, y: number): number {
  const c = Math.min(m.terrainCols - 1, Math.max(0, Math.floor(x / m.terrainCell)));
  const r = Math.min(m.terrainRows - 1, Math.max(0, Math.floor(y / m.terrainCell)));
  return (m.terrain[r * m.terrainCols + c] ?? 0) & TERRAIN_KIND_MASK;
}

/** Pan for a source dx px to the side (directional beds: never hard-panned, they are wide). */
export function bedPan(dx: number): number {
  return clamp(dx / SCAPE.PAN_SPAN_PX, -1, 1) * SCAPE.PAN_WIDTH;
}

/** Nearest point of a flat polyline [x0, y0, x1, y1, …]: writes its offset from (x, y), returns the distance (Infinity if empty). */
export function polylineNearest(pts: readonly number[], x: number, y: number, out: { dx: number; dy: number }): number {
  let best = Number.POSITIVE_INFINITY;
  out.dx = 0;
  out.dy = 0;
  if (pts.length === 2) {
    out.dx = pts[0]! - x;
    out.dy = pts[1]! - y;
    return Math.hypot(out.dx, out.dy);
  }
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i]!, ay = pts[i + 1]!, bx = pts[i + 2]!, by = pts[i + 3]!;
    const sx = bx - ax, sy = by - ay;
    const len2 = sx * sx + sy * sy;
    const t = len2 > 0 ? clamp(((x - ax) * sx + (y - ay) * sy) / len2, 0, 1) : 0;
    const dx = ax + sx * t - x, dy = ay + sy * t - y;
    const d = Math.hypot(dx, dy);
    if (d < best) {
      best = d;
      out.dx = dx;
      out.dy = dy;
    }
  }
  return best;
}

const near = { dx: 0, dy: 0 };

/** The biome around (x, y), written into `out`. */
export function soundscapeAt(m: ScapeMap, x: number, y: number, out: Soundscape): Soundscape {
  // River: distance to the centre line; standing in the water (ford, shallows) is "on the river".
  const d = polylineNearest(m.river, x, y, near);
  const underfoot = terrainKindAt(m, x, y);
  const wet = underfoot === TERRAIN.WATER || underfoot === TERRAIN.SHALLOW;
  out.river = wet ? 1 : 1 - smoothstep(SCAPE.RIVER_NEAR_PX, SCAPE.RIVER_FAR_PX, d);
  out.riverPan = wet ? 0 : bedPan(near.dx);

  // Machinery: the loudest generator / sawmill emitter in reach.
  out.hum = 0;
  out.humPan = 0;
  for (let i = 0; i < m.ambient.length; i++) {
    const e = m.ambient[i]!;
    if (e.k !== "generator" && e.k !== "sawmill") continue;
    const dx = e.x - x, dy = e.y - y;
    if (Math.abs(dx) > e.r || Math.abs(dy) > e.r) continue;
    const g = 1 - smoothstep(e.r * SCAPE.HUM_FULL_FRAC, e.r, Math.hypot(dx, dy));
    if (g > out.hum) {
      out.hum = g;
      out.humPan = bedPan(dx);
    }
  }

  // Forest / grass fractions from a 3×3 probe (9 grid reads).
  let forest = 0;
  let grass = 0;
  const P = SCAPE.PROBE_PX;
  for (let j = -1; j <= 1; j++) {
    for (let i = -1; i <= 1; i++) {
      const k = terrainKindAt(m, x + i * P, y + j * P);
      if (k === TERRAIN.FOREST) forest++;
      else if (k === TERRAIN.GRASS) grass++;
    }
  }
  out.forest = forest / 9;
  out.grass = grass / 9;
  return out;
}

/** Loop levels (0..1, relative to each loop's mix level) for a biome and the weather. */
export interface ScapeBeds {
  river: number;
  hum: number;
  forest: number;
  meadow: number;
  /** Multiplies the weather wind bed: under the trees the canopy rustle takes over. */
  windMul: number;
}

export function emptyScapeBeds(): ScapeBeds {
  return { river: 0, hum: 0, forest: 0, meadow: 0, windMul: 1 };
}

export function scapeBeds(
  s: Soundscape,
  env: { light: number; rain: number; fog: number; wind: number },
  indoor: boolean,
  out: ScapeBeds,
): ScapeBeds {
  const wind = clamp(env.wind, 0, 1);
  const rain = clamp(env.rain, 0, 1);
  // Indoors the walls keep out the open-air layers (the bus muffle does the rest); machines carry.
  const outdoor = indoor ? 0.35 : 1;
  out.river = clamp(s.river, 0, 1) * outdoor;
  out.hum = clamp(s.hum, 0, 1);
  out.forest = clamp(s.forest, 0, 1) * (0.45 + 0.55 * wind) * (1 - 0.3 * rain) * outdoor;
  const day = smoothstep(SCAPE.MEADOW_LIGHT[0], SCAPE.MEADOW_LIGHT[1], env.light);
  const dry = 1 - clamp(rain * 3, 0, 1);
  out.meadow = clamp(s.grass, 0, 1) * day * dry * (1 - 0.6 * clamp(env.fog, 0, 1)) * (1 - 0.6 * wind) * (1 - out.hum) * outdoor;
  out.windMul = 1 - 0.4 * clamp(s.forest, 0, 1);
  return out;
}

/** Bird trill interval multiplier for the biome (× nextBirdDelayMs), or Infinity: no birds by machinery. */
export function birdRate(s: Soundscape): number {
  if (s.hum > SCAPE.BIRD_HUM_MAX) return Number.POSITIVE_INFINITY;
  const f = clamp(s.forest, 0, 1);
  return SCAPE.BIRD_RATE_OPEN + (SCAPE.BIRD_RATE_FOREST - SCAPE.BIRD_RATE_OPEN) * f;
}

export type CallKind = "crow" | "woodpecker";

/**
 * Delay before the next call of `kind` here, from one uniform random number, or Infinity when the
 * biome or the weather has none: crows over open land in daylight and at most light rain,
 * woodpeckers in a dry forest.
 */
export function callDelayMs(kind: CallKind, s: Soundscape, env: { light: number; rain: number }, rnd: number): number {
  if (env.light < SCAPE.MEADOW_LIGHT[0] || s.hum > SCAPE.BIRD_HUM_MAX) return Number.POSITIVE_INFINITY;
  const u = clamp(rnd, 0, 1);
  if (kind === "crow") {
    if (env.rain > 0.5 || 1 - s.forest < SCAPE.CROW_OPEN_MIN) return Number.POSITIVE_INFINITY;
    return SCAPE.CROW_MS[0] + u * (SCAPE.CROW_MS[1] - SCAPE.CROW_MS[0]);
  }
  if (env.rain > 0.2 || s.forest < SCAPE.WOODPECKER_FOREST_MIN) return Number.POSITIVE_INFINITY;
  return SCAPE.WOODPECKER_MS[0] + u * (SCAPE.WOODPECKER_MS[1] - SCAPE.WOODPECKER_MS[0]);
}
