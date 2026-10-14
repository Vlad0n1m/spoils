/**
 * Raid environment (immersion contract): weather, time of day, lightning. Fully determined by
 * BattleState.envSeed / todStartMin / durationMs / weatherOverride and the map size, so the
 * client computes the same sampleEnv from synced state and nothing per-tick goes over the wire.
 * The server samples it for vision (env.vis) and hearing (env.hear).
 */

import {
  ENV,
  WEATHER_KINDS,
  envConfigOf,
  rollRaidTime,
  sampleEnv,
  type EnvConfig,
  type EnvSample,
  type WeatherKind,
} from "@extract/shared";
import type { Match } from "./match.js";

export interface EnvRuntime {
  cfg: EnvConfig;
  /** One sample per clock value: several systems ask within one tick. */
  at: number;
  sample: EnvSample;
}

/**
 * At match creation: pick the raid time from the env seed and write the env fields into state.
 * `override` forces one weather kind for the whole raid (dev / events); invalid values are ignored.
 */
export function initEnvironment(m: Match, envSeed: number, override: string = "", todStart?: number): EnvRuntime {
  const todStartMin = todStart !== undefined && Number.isFinite(todStart) ? Math.floor(todStart) : rollRaidTime(envSeed).todStartMin;
  m.state.envSeed = envSeed >>> 0;
  m.state.todStartMin = todStartMin;
  m.state.weatherOverride = (WEATHER_KINDS as readonly string[]).includes(override) ? (override as WeatherKind) : "";
  const cfg = envConfigOf(m.state, m.map);
  return { cfg, at: -1, sample: sampleEnv(cfg, 0) };
}

/** Environment at the current match clock (cached per clock value). */
export function envNow(m: Match): EnvSample {
  const env = m.env;
  if (env.at !== m.clock) {
    env.sample = sampleEnv(env.cfg, m.clock);
    env.at = m.clock;
  }
  return env.sample;
}

/**
 * Hex world (WP-7, HW §3.2: weather and time of day are functions of world UTC time, not of a tile's
 * cycle): the in-game minute of the day at wall ms `t` — ENV.TOD_RATE game minutes per real minute
 * since the epoch. A tile room starts its clock there, so both sides of a gate show the same hour.
 */
export function worldTodMin(t: number): number {
  const m = Math.floor((t / 60_000) * ENV.TOD_RATE) % 1440;
  return m < 0 ? m + 1440 : m;
}
