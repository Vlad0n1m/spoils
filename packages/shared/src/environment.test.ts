import assert from "node:assert/strict";
import { test } from "node:test";
import { MATCH, WORLD } from "./constants.js";
import {
  ENV,
  RAID_SPAN_MIN,
  RAID_TIMES,
  SUN,
  WEATHER_PARAMS,
  WEATHER_KINDS,
  WORLD_ENV,
  envConfigOf,
  envSchedule,
  raidTimeOf,
  rollRaidTime,
  sampleEnv,
  strikesBetween,
  sunLight,
  worldDaySchedule,
  worldTodAt,
  type EnvConfig,
  type RaidTime,
} from "./environment.js";

// Immersion memo test list (server plan, packages/shared).
const DURATION = 30 * 60_000;
const cfg = (seed: number, todStartMin = 720, override: EnvConfig["override"] = ""): EnvConfig => ({
  seed, todStartMin, durationMs: DURATION, mapW: 24_576, mapH: 24_576, override,
});

test("same seed → identical schedule, recomputed after the memo cache is flushed", () => {
  const a = JSON.stringify(envSchedule(cfg(42)));
  for (let s = 1000; s < 1040; s++) envSchedule(cfg(s)); // overflow the 32-entry cache
  assert.equal(JSON.stringify(envSchedule(cfg(42))), a);
  assert.notEqual(JSON.stringify(envSchedule(cfg(43))), a);
});

test("segments cover [0, duration] without gaps, 4–8 min each (last may be shorter)", () => {
  for (let seed = 0; seed < 300; seed++) {
    const { segments } = envSchedule(cfg(seed, [720, 1120, 1380, 250][seed % 4]!));
    assert.equal(segments[0]!.startMs, 0);
    assert.equal(segments.at(-1)!.endMs, DURATION);
    segments.forEach((s, i) => {
      if (i > 0) assert.equal(s.startMs, segments[i - 1]!.endMs);
      assert.ok(WEATHER_KINDS.includes(s.kind));
      const len = s.endMs - s.startMs;
      assert.ok(len > 0 && len <= ENV.SEGMENT_MAX_MS);
      if (i < segments.length - 1) assert.ok(len >= ENV.SEGMENT_MIN_MS, `seed ${seed} segment ${i}: ${len}`);
    });
  }
});

test("lightning: sorted, only inside storm segments after the blend, inside the map", () => {
  let total = 0;
  for (let seed = 0; seed < 400; seed++) {
    const c = cfg(seed, 1120);
    const { segments, strikes } = envSchedule(c);
    total += strikes.length;
    for (let i = 0; i < strikes.length; i++) {
      const s = strikes[i]!;
      if (i > 0) assert.ok(s.t >= strikes[i - 1]!.t);
      const seg = segments.find((g) => s.t >= g.startMs && s.t < g.endMs)!;
      assert.equal(seg.kind, "storm");
      assert.ok(s.t >= seg.startMs + ENV.BLEND_MS / 2);
      assert.ok(s.x >= 0 && s.x <= c.mapW && s.y >= 0 && s.y <= c.mapH);
    }
    // strikesBetween is a half-open window over the same list.
    if (strikes.length > 1) {
      const t0 = strikes[0]!.t, t1 = strikes[1]!.t;
      assert.deepEqual(strikesBetween(c, t0, t1), [strikes[0]]);
    }
  }
  assert.ok(total > 0, "some storms happen");
});

test("sunLight stays in [NIGHT_LIGHT, 1] and is continuous", () => {
  let prev = sunLight(0);
  for (let m = 0; m <= 2 * 1440; m += 0.25) {
    const l = sunLight(m);
    assert.ok(l >= ENV.NIGHT_LIGHT - 1e-12 && l <= 1 + 1e-12);
    assert.ok(Math.abs(l - prev) < 0.02 * 0.25 + 1e-12, `jump at ${m}`);
    prev = l;
  }
  assert.equal(sunLight(720), 1);
  assert.equal(sunLight(0), ENV.NIGHT_LIGHT);
  assert.equal(sunLight(-60), sunLight(1380), "negative minutes wrap");
});

test("sampleEnv is continuous second to second (except the lightning flash)", () => {
  const keys = ["rain", "fog", "wind", "cloud", "wetness", "light", "vis", "hear"] as const;
  for (const [seed, tod] of [[1, 720], [7, 1110], [9, 1380], [12, 250], [33, 1250]] as const) {
    const c = cfg(seed, tod);
    let prev = sampleEnv(c, 0);
    for (let t = 1000; t <= DURATION; t += 1000) {
      const s = sampleEnv(c, t);
      const flashy = s.flash > 0 || prev.flash > 0 ||
        strikesBetween(c, t - 1000 - ENV.LIGHTNING_FLASH_MS, t + 1).length > 0;
      for (const k of keys) {
        if (flashy && (k === "light" || k === "vis")) continue;
        assert.ok(Math.abs(s[k] - prev[k]) <= 0.05, `seed ${seed} t ${t} ${k}: ${prev[k]} → ${s[k]}`);
      }
      assert.ok(s.vis > 0 && s.vis <= 1 && s.hear > 0 && s.hear <= 1.15);
      assert.ok(s.light >= ENV.NIGHT_LIGHT * 0.65 - 1e-9 && s.light <= 1);
      prev = s;
    }
  }
});

test("sampleEnv: time of day advances at TOD_RATE and night lowers vis", () => {
  const day = sampleEnv(cfg(5, 720, "clear"), 0);
  assert.equal(day.todMin, 720);
  assert.equal(sampleEnv(cfg(5, 720, "clear"), 15 * 60_000).todMin, 720 + 15 * ENV.TOD_RATE);
  assert.equal(day.vis, 1);
  const night = sampleEnv(cfg(5, 1380, "clear"), 0);
  assert.ok(night.vis < 0.6 && night.hear > day.hear, "night: shorter sight, sharper hearing");
  assert.equal(sampleEnv(cfg(5, 1430, "clear"), 10 * 60_000).todMin, (1430 + 40) % 1440, "wraps past midnight");
  assert.equal(sampleEnv(cfg(5, 720), -500).todMin, 720, "negative clock clamps to 0");
});

test("override gives a single segment for the whole raid", () => {
  for (const k of WEATHER_KINDS) {
    const { segments } = envSchedule(cfg(3, 720, k));
    assert.deepEqual(segments, [{ kind: k, startMs: 0, endMs: DURATION }]);
    assert.equal(sampleEnv(cfg(3, 720, k), 600_000).kind, k);
  }
  const s = sampleEnv(cfg(3, 720, "fog"), 600_000);
  assert.ok(s.fog === 1 && s.vis < 0.6);
});

test("raid-time distribution over 1000 seeds is within ±5% of the weights", () => {
  const counts: Record<RaidTime, number> = { day: 0, dusk: 0, night: 0, dawn: 0 };
  const total = RAID_TIMES.reduce((a, r) => a + r.weight, 0);
  for (let seed = 0; seed < 1000; seed++) {
    const r = rollRaidTime(seed);
    counts[r.raidTime]++;
    const def = RAID_TIMES.find((x) => x.id === r.raidTime)!;
    assert.ok(r.todStartMin >= def.startMin[0] && r.todStartMin <= def.startMin[1]);
    assert.equal(raidTimeOf(r.todStartMin), r.raidTime, "start minute maps back to its raid time");
    assert.deepEqual(rollRaidTime(seed), r, "deterministic");
  }
  for (const r of RAID_TIMES) {
    assert.ok(Math.abs(counts[r.id] / 1000 - r.weight / total) <= 0.05, `${r.id}: ${counts[r.id]}`);
  }
});

test("night is off: every raid starts in full daylight and the sun stays up until its wipe", () => {
  assert.deepEqual(RAID_TIMES.map((r) => r.id), ["day"]);
  assert.equal(RAID_SPAN_MIN, (Math.max(WORLD.MAP_MS, MATCH.DURATION_MS) / 60_000) * ENV.TOD_RATE);
  const darkestWeather = Math.min(...Object.values(WEATHER_PARAMS).map((w) => w.light));
  const keenestWeather = Math.max(...Object.values(WEATHER_PARAMS).map((w) => w.hear));
  for (let seed = 0; seed < 2000; seed++) {
    const { raidTime, todStartMin } = rollRaidTime(seed);
    assert.equal(raidTime, "day");
    assert.ok(todStartMin >= SUN.FULL_FROM_MIN && todStartMin + RAID_SPAN_MIN <= SUN.DIM_FROM_MIN, `seed ${seed}: ${todStartMin}`);
    assert.equal(sunLight(todStartMin), 1);
    assert.equal(sunLight(todStartMin + RAID_SPAN_MIN), 1, `seed ${seed}: the sun dims before the wipe`);
  }
  // The latest start through a whole world map: light only ever dips by the weather, never by the
  // sun, and no hearing bonus for darkness kicks in.
  const c: EnvConfig = { seed: 77, todStartMin: RAID_TIMES[0]!.startMin[1], durationMs: WORLD.MAP_MS, mapW: 24_576, mapH: 24_576 };
  for (let t = 0; t <= WORLD.MAP_MS; t += 15_000) {
    const s = sampleEnv(c, t);
    assert.ok(s.light >= darkestWeather - 1e-9, `t ${t}: light ${s.light}`);
    assert.ok(s.hear <= keenestWeather + 1e-9, `t ${t}: night hearing ${s.hear}`);
  }
  assert.equal(sampleEnv({ ...c, override: "clear" }, WORLD.MAP_MS).light, 1);
});

test("bad weather never reads dark: the weather's light stays at the floor or above, its sight stays as it was", () => {
  // The daylight sight of each weather before the light floor (E2E 12.10): the floor only lightens the look.
  const sightBefore: Record<string, number> = { clear: 1, cloudy: 0.945, rain: 0.7565, fog: 0.5046, storm: 0.6056 };
  for (const k of WEATHER_KINDS) {
    assert.ok(WEATHER_PARAMS[k].light >= ENV.WEATHER_LIGHT_MIN, `${k}: light ${WEATHER_PARAMS[k].light}`);
    const noon = sampleEnv(cfg(5, 720, k), ENV.BLEND_MS);
    assert.ok(noon.light >= ENV.WEATHER_LIGHT_MIN, `${k} at noon: light ${noon.light}`);
    assert.ok(Math.abs(noon.vis - sightBefore[k]!) <= 0.005, `${k}: sight ${noon.vis.toFixed(4)}, was ${sightBefore[k]}`);
  }
  // A whole scheduled raid (no override) through storms: never below the floor, except that the
  // lightning flash only ever adds light.
  for (let seed = 0; seed < 40; seed++) {
    const c = cfg(seed, RAID_TIMES[0]!.startMin[0]);
    for (let t = 0; t <= DURATION; t += 20_000) assert.ok(sampleEnv(c, t).light >= ENV.WEATHER_LIGHT_MIN - 1e-9, `seed ${seed} t ${t}`);
  }
});

test("envConfigOf reads the state fields and ignores unknown overrides", () => {
  const st = { envSeed: 9, todStartMin: 800, durationMs: DURATION, weatherOverride: "storm" };
  assert.deepEqual(envConfigOf(st, { width: 100, height: 200 }), {
    seed: 9, todStartMin: 800, durationMs: DURATION, mapW: 100, mapH: 200, override: "storm",
  });
  assert.equal(envConfigOf({ ...st, weatherOverride: "hail" }, { width: 1, height: 1 }).override, "");
  assert.equal(envConfigOf({ ...st, weatherOverride: "" }, { width: 1, height: 1 }).override, "");
});

// ---------------------------------------------------------------- hex world sky (HW §3.2, WP-7)

test("world sky (HW §3.2): two tile rooms of different phases sample the same weather, light and hour at the same wall instant", () => {
  const map = { width: 16_384, height: 16_384 };
  const day = WORLD_ENV.DAY_MS;
  // Rooms 5, 20 and 35 min apart, the last one across a UTC midnight; clock 0 = their startedAt.
  const t0 = 20_000 * day + day - 30 * 60_000;
  const rooms = [0, 5, 20, 35].map((min) => envConfigOf({ envSeed: 7 + min, todStartMin: 600, durationMs: 45 * 60_000, weatherOverride: "", tile: "1,0", startedAt: t0 + min * 60_000 }, map));
  for (const c of rooms) assert.ok(c.worldStartMs !== undefined);
  const kinds = new Set<string>();
  for (let wall = t0 + 35 * 60_000; wall < t0 + 45 * 60_000 + 1; wall += 7_000) {
    const s = rooms.map((c) => sampleEnv(c, wall - c.worldStartMs!));
    for (const x of s.slice(1)) {
      assert.equal(x.kind, s[0]!.kind);
      assert.equal(x.prev, s[0]!.prev);
      assert.ok(Math.abs(x.blend - s[0]!.blend) < 1e-9 && Math.abs(x.rain - s[0]!.rain) < 1e-9 && Math.abs(x.light - s[0]!.light) < 1e-9);
      assert.ok(Math.abs(x.todMin - s[0]!.todMin) < 1e-6 && Math.abs(x.wetness - s[0]!.wetness) < 1e-9);
    }
    kinds.add(s[0]!.kind);
  }
  assert.ok(kinds.size >= 1);
  // The same strikes at the same wall instants (only the clock offset differs).
  const a = envSchedule(rooms[0]!).strikes.map((k) => k.t + rooms[0]!.worldStartMs!);
  const b = envSchedule(rooms[3]!).strikes.map((k) => k.t + rooms[3]!.worldStartMs!);
  const overlap = (t: number) => t >= t0 + 35 * 60_000 && t < t0 + 45 * 60_000;
  assert.deepEqual(a.filter(overlap), b.filter(overlap));
  // The Steppe (no tile) keeps its own per-raid schedule.
  assert.equal(envConfigOf({ envSeed: 7, todStartMin: 600, durationMs: 1, weatherOverride: "", tile: "", startedAt: t0 }, map).worldStartMs, undefined);
  assert.equal(envConfigOf({ envSeed: 7, todStartMin: 600, durationMs: 1, weatherOverride: "" }, map).worldStartMs, undefined);
});

test("world sky: the day chain covers each UTC day without gaps, is deterministic, storms carry the strikes; a room's slice starts with the world's previous kind", () => {
  for (let d = 20_000; d < 20_040; d++) {
    const s = worldDaySchedule(d, 16_384, 16_384);
    assert.equal(s.segments[0]!.startMs, d * WORLD_ENV.DAY_MS);
    assert.equal(s.segments.at(-1)!.endMs, (d + 1) * WORLD_ENV.DAY_MS);
    s.segments.forEach((g, i) => {
      if (i > 0) assert.equal(g.startMs, s.segments[i - 1]!.endMs);
      assert.ok(g.endMs - g.startMs <= ENV.SEGMENT_MAX_MS);
    });
    for (const k of s.strikes) assert.equal(s.segments.find((g) => k.t >= g.startMs && k.t < g.endMs)!.kind, "storm");
    assert.equal(JSON.stringify(worldDaySchedule(d, 16_384, 16_384)), JSON.stringify(s));
  }
  // A room starting inside a segment: the slice's first segment ends at or before clock 0 (the previous kind).
  const start = 20_001 * WORLD_ENV.DAY_MS + 3 * 3_600_000 + 12_345;
  const c = envConfigOf({ envSeed: 1, todStartMin: 600, durationMs: 45 * 60_000, weatherOverride: "", tile: "2,0", startedAt: start }, { width: 16_384, height: 16_384 });
  const segs = envSchedule(c).segments;
  assert.ok(segs[0]!.endMs <= 0 && segs[1]!.startMs <= 0 && segs[1]!.endMs > 0);
  assert.ok(segs.at(-1)!.endMs >= 45 * 60_000);
  // A forced kind (dev / events) still forces it; the hour stays the world's.
  const forced = { ...c, override: "fog" as const };
  assert.equal(sampleEnv(forced, 60_000).kind, "fog");
  assert.ok(Math.abs(sampleEnv(forced, 60_000).todMin - worldTodAt(start + 60_000)) < 1e-9);
});

test("world hour: loops over the daylight window of RAID_TIMES (night off), ENV.TOD_RATE game minutes per real minute, full sun everywhere", () => {
  assert.equal(WORLD_ENV.TOD_FROM_MIN, RAID_TIMES[0]!.startMin[0]);
  assert.equal(WORLD_ENV.TOD_TO_MIN, RAID_TIMES[0]!.startMin[1] + RAID_SPAN_MIN);
  const span = WORLD_ENV.TOD_TO_MIN - WORLD_ENV.TOD_FROM_MIN;
  let cuts = 0;
  let prev = worldTodAt(0);
  for (let t = 60_000; t < 2 * WORLD_ENV.DAY_MS; t += 60_000) {
    const m = worldTodAt(t);
    assert.ok(m >= WORLD_ENV.TOD_FROM_MIN && m < WORLD_ENV.TOD_TO_MIN, `${m}`);
    assert.equal(sunLight(m), 1, `full daylight at ${m}`);
    const step = m - prev;
    if (Math.abs(step - ENV.TOD_RATE) > 1e-6) {
      cuts++;
      assert.ok(Math.abs(step + span - ENV.TOD_RATE) < 1e-6, "the only jump is the loop back to the morning");
    }
    prev = m;
  }
  assert.equal(cuts, Math.floor((2 * WORLD_ENV.DAY_MS / 60_000) * ENV.TOD_RATE / span));
  assert.ok(worldTodAt(-1) >= WORLD_ENV.TOD_FROM_MIN && worldTodAt(-1) < WORLD_ENV.TOD_TO_MIN);
});
