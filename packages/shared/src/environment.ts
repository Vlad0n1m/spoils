/**
 * Deterministic raid environment (immersion memo §2, verbatim contract). No per-tick weather sync:
 * BattleState carries envSeed, todStartMin and weatherOverride; server, bots and clients all call
 * sampleEnv(envConfigOf(state, map), clockMs). Lightning strikes are known in advance, so every
 * side agrees on the flash. Vision uses visionRangeMult(sample.vis); sound radii × sample.hear.
 *
 * Hex world (WP-7, HW §3.2: «погода и время суток — функции мирового времени UTC… по обе стороны ворот
 * одинаковое небо»): a tile room (BattleState.tile set) samples the world's sky instead of its own seed —
 * envConfigOf puts the room's wall start (BattleState.startedAt) into `worldStartMs`, the weather comes from
 * one world timeline (worldDaySchedule: a chain of segments and strikes per UTC day) and the time of day
 * from worldTodAt (the daylight window of RAID_TIMES, looping). Two rooms of any phases sample the same sky
 * at the same wall instant; the Steppe keeps its per-raid schedule.
 */
import { MATCH, WORLD } from "./constants.js";
import { mulberry32, pickWeighted, randInt, randRange } from "./rng.js";

export type WeatherKind = "clear" | "cloudy" | "rain" | "fog" | "storm";
export const WEATHER_KINDS: readonly WeatherKind[] = ["clear", "cloudy", "rain", "fog", "storm"];
export type RaidTime = "day" | "dusk" | "night" | "dawn";

export const ENV = {
  /** In-game minutes per real minute: a 30-min raid spans 2 in-game hours. */
  TOD_RATE: 4,
  SEGMENT_MIN_MS: 4 * 60_000,
  SEGMENT_MAX_MS: 8 * 60_000,
  /** Cross-fade between two weather kinds. */
  BLEND_MS: 45_000,
  /** Ground wetness lags the rain. */
  WET_BLEND_MS: 120_000,
  LIGHTNING_MEAN_GAP_MS: 12_000,
  LIGHTNING_MIN_GAP_MS: 2_000,
  LIGHTNING_FLASH_MS: 250,
  /** Stylised speed of sound, used only to delay thunder (px/s). */
  THUNDER_SPEED: 3000,
  NEAR_THUNDER_PX: 2500,
  NIGHT_LIGHT: 0.12,
  /**
   * Floor of the weather's light (WEATHER_PARAMS.light). Night is off to keep the game readable (Vlad
   * 11.10), so bad weather must not bring the dusk back: in rain (0.8) the darkness outside the view
   * cone turned toward night and midday read as dusk (E2E 12.10). Rain, storm and fog keep their mood
   * with streaks, mist, lightning and sound; their shorter sight is in `vis`.
   */
  WEATHER_LIGHT_MIN: 0.92,
} as const;

/** The sun's day in in-game minutes (sunLight): night → dawn ramp → full light → dusk ramp → night. */
export const SUN = {
  RISE_FROM_MIN: 270,
  FULL_FROM_MIN: 390,
  DIM_FROM_MIN: 1110,
  DARK_FROM_MIN: 1290,
} as const;

/** In-game minutes the sun moves over the longest raid clock (a world map, else a legacy match). */
export const RAID_SPAN_MIN = (Math.max(WORLD.MAP_MS, MATCH.DURATION_MS) / 60_000) * ENV.TOD_RATE;

/**
 * Raid start times. Night is off for now (Vlad 11.10, FTUE audit: dark maps read worst on phones
 * and most first raids on them ended MIA), and so are dusk and dawn: at TOD_RATE a 55-minute map
 * darkens from either into night-level light. Every map starts in full daylight, early enough that
 * the sun is still fully up at its wipe; the golden-hour grade (weather-fx duskAmount) still warms
 * early mornings and late afternoons. sunLight and raidTimeOf keep the whole day, so old replays
 * draw their night as it was and night can come back as a row here.
 */
export const RAID_TIMES: ReadonlyArray<{ id: RaidTime; weight: number; startMin: readonly [number, number] }> = [
  { id: "day", weight: 100, startMin: [SUN.FULL_FROM_MIN + 30, SUN.DIM_FROM_MIN - RAID_SPAN_MIN] },
];

export interface WeatherParams {
  rain: number; fog: number; wind: number; cloud: number;
  /** Vision range multiplier from weather alone. */ vis: number;
  /** Hearing range multiplier. */ hear: number;
  /** Multiplies sun light (≥ ENV.WEATHER_LIGHT_MIN). */ light: number;
}
/**
 * E2E 12.10: light raised to ENV.WEATHER_LIGHT_MIN or more (cloudy 0.9 → 0.97, rain 0.8 → 0.94, fog
 * 0.85 → 0.95, storm 0.65 → 0.92) and vis lowered with it (cloudy 1 → 0.96, rain 0.85 → 0.78, fog 0.55
 * → 0.52, storm 0.75 → 0.63), so the daylight sight of every weather stays where it was (sampleEnv's
 * vis × (0.45 + 0.55 × light): rain ≈ 755 px, storm ≈ 600 px, fog ≈ 505 px of VISION.RANGE 1000).
 */
export const WEATHER_PARAMS: Record<WeatherKind, WeatherParams> = {
  clear:  { rain: 0,   fog: 0,   wind: 0.2, cloud: 0.1, vis: 1.0,  hear: 1.0,  light: 1.0 },
  cloudy: { rain: 0,   fog: 0.1, wind: 0.4, cloud: 0.6, vis: 0.96, hear: 1.0,  light: 0.97 },
  rain:   { rain: 0.6, fog: 0.2, wind: 0.5, cloud: 0.9, vis: 0.78, hear: 0.8,  light: 0.94 },
  fog:    { rain: 0,   fog: 1.0, wind: 0.1, cloud: 0.5, vis: 0.52, hear: 1.05, light: 0.95 },
  storm:  { rain: 1.0, fog: 0.3, wind: 1.0, cloud: 1.0, vis: 0.63, hear: 0.65, light: 0.92 },
};

type W = ReadonlyArray<{ k: WeatherKind; weight: number }>;
const NEXT: Record<WeatherKind, W> = {
  clear:  [{ k: "clear", weight: 40 }, { k: "cloudy", weight: 45 }, { k: "fog", weight: 15 }],
  cloudy: [{ k: "clear", weight: 30 }, { k: "cloudy", weight: 20 }, { k: "rain", weight: 35 }, { k: "fog", weight: 15 }],
  rain:   [{ k: "cloudy", weight: 40 }, { k: "rain", weight: 25 }, { k: "storm", weight: 35 }],
  storm:  [{ k: "rain", weight: 60 }, { k: "cloudy", weight: 40 }],
  fog:    [{ k: "clear", weight: 35 }, { k: "cloudy", weight: 45 }, { k: "fog", weight: 20 }],
};
const INITIAL: Record<RaidTime, W> = {
  day:   [{ k: "clear", weight: 50 }, { k: "cloudy", weight: 35 }, { k: "rain", weight: 15 }],
  dusk:  [{ k: "clear", weight: 40 }, { k: "cloudy", weight: 35 }, { k: "rain", weight: 20 }, { k: "storm", weight: 5 }],
  night: [{ k: "clear", weight: 40 }, { k: "cloudy", weight: 30 }, { k: "rain", weight: 20 }, { k: "fog", weight: 10 }],
  dawn:  [{ k: "fog", weight: 50 }, { k: "clear", weight: 30 }, { k: "cloudy", weight: 20 }],
};

export interface EnvConfig {
  seed: number;
  todStartMin: number;
  durationMs: number;
  mapW: number;
  mapH: number;
  /** "" = scheduled weather; otherwise force one kind for the whole raid (dev / events). */
  override?: WeatherKind | "";
  /**
   * Hex world (HW §3.2): wall ms of the room's clock 0. Set → the weather is the world timeline's from this
   * instant on and the time of day is worldTodAt(worldStartMs + clock); `seed` and `todStartMin` are unused.
   */
  worldStartMs?: number;
}

/** Server, at match creation: pick raid time + start minute. Put seed/todStartMin in BattleState. */
export function rollRaidTime(seed: number): { raidTime: RaidTime; todStartMin: number } {
  const rng = mulberry32((seed ^ 0x7a11c0de) >>> 0);
  const rt = pickWeighted(rng, RAID_TIMES);
  return { raidTime: rt.id, todStartMin: randInt(rng, rt.startMin[0], rt.startMin[1]) };
}

export function raidTimeOf(todStartMin: number): RaidTime {
  const m = ((todStartMin % 1440) + 1440) % 1440;
  if (m >= 240 && m < 390) return "dawn";
  if (m >= 390 && m < 1080) return "day";
  if (m >= 1080 && m < 1290) return "dusk";
  return "night";
}

export interface WeatherSegment { kind: WeatherKind; startMs: number; endMs: number }
export interface Strike { t: number; x: number; y: number }
export interface EnvSchedule { segments: WeatherSegment[]; strikes: Strike[] }

const scheduleCache = new Map<string, EnvSchedule>();

/** Deterministic weather segments + lightning strikes for the whole raid (memoized). */
export function envSchedule(cfg: EnvConfig): EnvSchedule {
  const world = cfg.worldStartMs !== undefined && Number.isFinite(cfg.worldStartMs) && !cfg.override;
  const key = world
    ? `w|${cfg.worldStartMs}|${cfg.durationMs}|${cfg.mapW}|${cfg.mapH}`
    : `${cfg.seed}|${cfg.todStartMin}|${cfg.durationMs}|${cfg.mapW}|${cfg.mapH}|${cfg.override ?? ""}`;
  const hit = scheduleCache.get(key);
  if (hit) return hit;
  if (world) {
    const out = worldRoomSchedule(cfg.worldStartMs!, cfg.durationMs, cfg.mapW, cfg.mapH);
    if (scheduleCache.size > 32) scheduleCache.clear();
    scheduleCache.set(key, out);
    return out;
  }
  const rng = mulberry32((cfg.seed ^ 0x5eed1234) >>> 0);
  const segments: WeatherSegment[] = [];
  if (cfg.override) {
    segments.push({ kind: cfg.override, startMs: 0, endMs: cfg.durationMs });
  } else {
    let kind = pickWeighted(rng, INITIAL[raidTimeOf(cfg.todStartMin)]).k;
    let t = 0;
    while (t < cfg.durationMs) {
      const len = randInt(rng, ENV.SEGMENT_MIN_MS, ENV.SEGMENT_MAX_MS);
      segments.push({ kind, startMs: t, endMs: Math.min(cfg.durationMs, t + len) });
      t += len;
      kind = pickWeighted(rng, NEXT[kind]).k;
    }
  }
  const strikes: Strike[] = [];
  for (const s of segments) {
    if (s.kind !== "storm") continue;
    let t = s.startMs + ENV.BLEND_MS / 2;
    for (;;) {
      t += -Math.log(1 - rng()) * ENV.LIGHTNING_MEAN_GAP_MS + ENV.LIGHTNING_MIN_GAP_MS;
      if (t >= s.endMs) break;
      strikes.push({ t: Math.round(t), x: randRange(rng, 0, cfg.mapW), y: randRange(rng, 0, cfg.mapH) });
    }
  }
  if (scheduleCache.size > 32) scheduleCache.clear();
  const out = { segments, strikes };
  scheduleCache.set(key, out);
  return out;
}

// ---------------------------------------------------------------- hex world sky (HW §3.2, WP-7)

export const WORLD_ENV = {
  /** The world weather is one chain of segments per UTC day, seeded by the day number (worldDaySchedule). */
  DAY_MS: 86_400_000,
  /**
   * The world's time of day loops over the in-game minutes maps may show (RAID_TIMES): from the earliest
   * start to the latest start + RAID_SPAN_MIN — today 07:00–18:30, full daylight (night is off, Vlad 11.10).
   * At the end it starts a new morning (light stays 1 across the cut: sunLight is 1 on both sides). A night
   * row in RAID_TIMES widens the window up to the whole day.
   */
  TOD_FROM_MIN: Math.min(...RAID_TIMES.map((r) => r.startMin[0])),
  TOD_TO_MIN: Math.min(
    Math.min(...RAID_TIMES.map((r) => r.startMin[0])) + 1440,
    Math.max(...RAID_TIMES.map((r) => r.startMin[1])) + RAID_SPAN_MIN,
  ),
} as const;

/** The world's in-game minute of the day at wall ms `t` (ENV.TOD_RATE game minutes per real minute, looping over the window). */
export function worldTodAt(t: number): number {
  const span = WORLD_ENV.TOD_TO_MIN - WORLD_ENV.TOD_FROM_MIN;
  const g = ((t / 60_000) * ENV.TOD_RATE) % span;
  return WORLD_ENV.TOD_FROM_MIN + (g < 0 ? g + span : g);
}

/** Seed of UTC day `day` of the world weather. */
function worldDaySeed(day: number): number {
  return (Math.imul(day ^ 0x2c1b3c6d, 0x9e3779b1) ^ 0x5eed1234) >>> 0;
}

const dayCache = new Map<string, EnvSchedule>();

/**
 * The world weather of UTC day `day` in wall ms: segments covering [day × DAY_MS, (day + 1) × DAY_MS) (the
 * last one cut at midnight; the next day starts its own chain, sampleEnv blends across the cut) and the
 * lightning of its storms. Same rules as a raid's schedule (INITIAL of the window's time, NEXT, strikes).
 */
export function worldDaySchedule(day: number, mapW: number, mapH: number): EnvSchedule {
  const key = `${day}|${mapW}|${mapH}`;
  const hit = dayCache.get(key);
  if (hit) return hit;
  const rng = mulberry32(worldDaySeed(day));
  const t0 = day * WORLD_ENV.DAY_MS;
  const t1 = t0 + WORLD_ENV.DAY_MS;
  const segments: WeatherSegment[] = [];
  let kind = pickWeighted(rng, INITIAL[raidTimeOf(WORLD_ENV.TOD_FROM_MIN)]).k;
  for (let t = t0; t < t1; ) {
    const len = randInt(rng, ENV.SEGMENT_MIN_MS, ENV.SEGMENT_MAX_MS);
    segments.push({ kind, startMs: t, endMs: Math.min(t1, t + len) });
    t += len;
    kind = pickWeighted(rng, NEXT[kind]).k;
  }
  const strikes: Strike[] = [];
  for (const s of segments) {
    if (s.kind !== "storm") continue;
    let t = s.startMs + ENV.BLEND_MS / 2;
    for (;;) {
      t += -Math.log(1 - rng()) * ENV.LIGHTNING_MEAN_GAP_MS + ENV.LIGHTNING_MIN_GAP_MS;
      if (t >= s.endMs) break;
      strikes.push({ t: Math.round(t), x: randRange(rng, 0, mapW), y: randRange(rng, 0, mapH) });
    }
  }
  if (dayCache.size > 8) dayCache.clear();
  const out = { segments, strikes };
  dayCache.set(key, out);
  return out;
}

/**
 * The world timeline seen from a room whose clock 0 is wall ms `startMs`: segments and strikes shifted to
 * the room's clock, from the segment before clock 0 (so sampleEnv blends from the world's previous kind) to
 * ENV.SEGMENT_MAX_MS past `durationMs` (a room outlives its wipe by the hard stop).
 */
function worldRoomSchedule(startMs: number, durationMs: number, mapW: number, mapH: number): EnvSchedule {
  const from = startMs - ENV.SEGMENT_MAX_MS;
  const to = startMs + durationMs + ENV.SEGMENT_MAX_MS;
  const segments: WeatherSegment[] = [];
  const strikes: Strike[] = [];
  for (let d = Math.floor(from / WORLD_ENV.DAY_MS); d <= Math.floor(to / WORLD_ENV.DAY_MS); d++) {
    const day = worldDaySchedule(d, mapW, mapH);
    for (const g of day.segments) if (g.endMs > from && g.startMs < to) segments.push({ kind: g.kind, startMs: g.startMs - startMs, endMs: g.endMs - startMs });
    for (const k of day.strikes) if (k.t >= from && k.t < to) strikes.push({ t: k.t - startMs, x: k.x, y: k.y });
  }
  return { segments, strikes };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (t: number) => t * t * (3 - 2 * t);

/** Sun light 0.12..1 for a time of day in minutes. */
export function sunLight(todMin: number): number {
  const m = ((todMin % 1440) + 1440) % 1440;
  const N = ENV.NIGHT_LIGHT;
  const { RISE_FROM_MIN: rise, FULL_FROM_MIN: full, DIM_FROM_MIN: dim, DARK_FROM_MIN: dark } = SUN;
  if (m < rise || m >= dark) return N;                                 // before 04:30 / after 21:30
  if (m < full) return N + (1 - N) * smooth((m - rise) / (full - rise)); // 04:30–06:30
  if (m < dim) return 1;                                               // until 18:30
  return 1 - (1 - N) * smooth((m - dim) / (dark - dim));               // 18:30–21:30
}

export interface EnvSample {
  kind: WeatherKind;
  prev: WeatherKind;
  /** 0..1 progress of the cross-fade prev → kind. */
  blend: number;
  rain: number; fog: number; wind: number; cloud: number;
  /** 0 dry .. 1 soaked (lags rain by WET_BLEND_MS). */
  wetness: number;
  /** In-game minutes since midnight. */
  todMin: number;
  /** Final ambient light 0.12..1 (includes lightning flash). */
  light: number;
  /** Lightning flash brightness 0..1 right now. */
  flash: number;
  /** Vision range multiplier (weather × darkness). Flashlight is handled separately. */
  vis: number;
  /** Hearing range multiplier for noise events / gunshots. */
  hear: number;
}

export function sampleEnv(cfg: EnvConfig, clockMs: number): EnvSample {
  const { segments, strikes } = envSchedule(cfg);
  const t = Math.max(0, clockMs);
  let i = segments.length - 1;
  for (let k = 0; k < segments.length; k++) if (t < segments[k]!.endMs) { i = k; break; }
  const seg = segments[i]!;
  const prev = i > 0 ? segments[i - 1]!.kind : seg.kind;
  const into = t - seg.startMs;
  const blend = smooth(clamp01(into / ENV.BLEND_MS));
  const a = WEATHER_PARAMS[prev];
  const b = WEATHER_PARAMS[seg.kind];
  const mix = (key: keyof WeatherParams) => lerp(a[key], b[key], blend);
  const wetness = lerp(a.rain > 0 ? 1 : 0, b.rain > 0 ? 1 : 0, clamp01(into / ENV.WET_BLEND_MS));
  const todMin = cfg.worldStartMs !== undefined && Number.isFinite(cfg.worldStartMs)
    ? worldTodAt(cfg.worldStartMs + t)
    : (cfg.todStartMin + (t / 60_000) * ENV.TOD_RATE) % 1440;
  let flash = 0;
  for (const s of strikes) {
    if (s.t > t) break; // strikes are sorted ascending
    const age = t - s.t;
    if (age < ENV.LIGHTNING_FLASH_MS) flash = Math.max(flash, 1 - age / ENV.LIGHTNING_FLASH_MS);
  }
  const ambient = sunLight(todMin) * mix("light");
  const light = Math.max(ambient, flash);
  // Night hearing bonus (memo: ×1.1 below light 0.3). Ramped over 0.25..0.35 instead of a step so
  // sound radii never jump mid-raid (the memo's own continuity test), and keyed on the pre-flash
  // light so a lightning strike does not make everyone briefly hard of hearing.
  const nightHear = 1 + 0.1 * smooth(clamp01((0.35 - ambient) / 0.1));
  return {
    kind: seg.kind, prev, blend,
    rain: mix("rain"), fog: mix("fog"), wind: mix("wind"), cloud: mix("cloud"),
    wetness, todMin, light, flash,
    // Includes the flash on purpose (memo): lightning briefly reveals the map.
    vis: mix("vis") * (0.45 + 0.55 * light),
    hear: Math.min(1.15, mix("hear") * nightHear),
  };
}

/** Strikes with t in [t0, t1) — clients schedule flash + thunder from this. */
export function strikesBetween(cfg: EnvConfig, t0: number, t1: number): Strike[] {
  return envSchedule(cfg).strikes.filter((s) => s.t >= t0 && s.t < t1);
}

/** BattleState fields the environment reads (envConfigOf; `tile` / `startedAt`: the hex world's sky). */
export interface EnvStateFields {
  envSeed: number;
  todStartMin: number;
  durationMs: number;
  weatherOverride: string;
  /** Hex world: the tile key of the room ("" / absent = the Steppe: the raid's own schedule). */
  tile?: string;
  /** Wall ms of the room's clock 0 (BattleState.startedAt). */
  startedAt?: number;
}

/** Helper both sides use. A tile room (state.tile set, startedAt > 0) samples the world's sky (HW §3.2). */
export function envConfigOf(state: EnvStateFields, map: { width: number; height: number }): EnvConfig {
  const world = !!state.tile && typeof state.startedAt === "number" && Number.isFinite(state.startedAt) && state.startedAt > 0;
  return {
    seed: state.envSeed, todStartMin: state.todStartMin, durationMs: state.durationMs,
    mapW: map.width, mapH: map.height,
    override: (WEATHER_KINDS as readonly string[]).includes(state.weatherOverride) ? (state.weatherOverride as WeatherKind) : "",
    ...(world ? { worldStartMs: state.startedAt } : {}),
  };
}
