import { sql } from "drizzle-orm";
import { REGULATOR, type TileTier } from "@extract/shared";
import type { Db } from "../inventory/db";
import { PARAM, getNumberParam, mintMultParam } from "./params";

/**
 * The public "Economy changes" journal (loot v2, docs/HEX_WORLD.md §10.15; plan decision 29 "mint_mult — automatic,
 * with a public journal"): every automatic step economy-daily made to a public economy parameter
 * (economy_param_log: mint_mult_t<N> by the M/D regulator, the junk autosell multiplier) and an emergency
 * edit by Vlad (reason 'manual'), the guild base's price multiplier (base_cost_scale, by hand, WP-12) and
 * the release of a resource for the base's gates (release_<resource>, reason 'release', WP-12 GS B-1),
 * newest first, with the values in force now. Shown on /season and /economy and
 * served by GET /api/economy/changes. Nothing here is per player.
 */
export interface EconomyChangeDto {
  /** ms epoch of the step. */
  at: number;
  /** economy_param_log.key: mint_mult_t1..t4 | autosell_mult | base_cost_scale | release_<resource> (others pass through). */
  key: string;
  /** The tier of a mint_mult step, else null. */
  tier: TileTier | null;
  /** The resource of a release line (release_<resource>: from / to are release times in ms, null = not released). */
  resource: string | null;
  from: number | null;
  /** null only on a release line: the resource is held back. */
  to: number | null;
  /** regulator | autosell | manual | release */
  reason: string;
  /** The 7-day M/D the regulator stepped on (mint_mult steps), else null. */
  md: number | null;
}

export interface EconomyChangesDto {
  generatedAt: number;
  /** mint_mult in force by tier (REGULATOR.RANGE; 1 until the regulator first moves it). */
  mintMult: Record<TileTier, number>;
  autosellMult: number;
  /** REGULATOR.TARGET and REGULATOR.RANGE, so the page explains the step without its own numbers. */
  target: readonly [number, number];
  range: readonly [number, number];
  windowDays: number;
  /** One step's size in percent (REGULATOR.STEP_UP − 1). */
  stepPct: number;
  /** Destroyed items the window needs before the regulator moves (REGULATOR.MIN_DESTROYED). */
  minDestroyed: number;
  steps: EconomyChangeDto[];
}

const TIERS: readonly TileTier[] = [1, 2, 3, 4];
const MINT_KEY_RE = /^mint_mult_t([1-4])$/;
const RELEASE_KEY_RE = /^release_([a-z_]+)$/;
/** Steps shown by default (the page) and at most (the API). */
export const ECONOMY_CHANGES_LIMIT = 30;
export const ECONOMY_CHANGES_MAX = 200;

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

/** The journal, newest first (`limit` clamped to 1..ECONOMY_CHANGES_MAX), and the values in force now. */
export async function economyChanges(db: Db, opts: { limit?: number; now?: Date } = {}): Promise<EconomyChangesDto> {
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(ECONOMY_CHANGES_MAX, Math.floor(opts.limit ?? ECONOMY_CHANGES_LIMIT)));
  const [rows, autosellMult, ...mults] = await Promise.all([
    db.execute<{ key: string; from_value: unknown; to_value: unknown; reason: string; data: Record<string, unknown> | null; at: Date | string }>(sql`
      select key, from_value, to_value, reason, data, at from economy_param_log
      where at <= ${now}
      order by at desc, id desc limit ${limit}`),
    getNumberParam(db, PARAM.AUTOSELL_MULT),
    ...TIERS.map((t) => getNumberParam(db, mintMultParam(t))),
  ]);
  const steps: EconomyChangeDto[] = [];
  for (const r of rows.rows) {
    const to = num(r.to_value);
    const release = RELEASE_KEY_RE.exec(r.key);
    if (to === null && !release) continue;
    const m = MINT_KEY_RE.exec(r.key);
    steps.push({
      at: new Date(r.at).getTime(),
      key: r.key,
      tier: m ? (Number(m[1]) as TileTier) : null,
      resource: release ? release[1]! : null,
      from: num(r.from_value),
      to,
      reason: r.reason,
      md: m ? num(r.data?.md) : null,
    });
  }
  return {
    generatedAt: now.getTime(),
    mintMult: Object.fromEntries(TIERS.map((t, i) => [t, mults[i]!])) as Record<TileTier, number>,
    autosellMult,
    ...regulatorFacts(),
    steps,
  };
}

function regulatorFacts() {
  return {
    target: REGULATOR.TARGET,
    range: REGULATOR.RANGE,
    windowDays: REGULATOR.WINDOW_DAYS,
    stepPct: Math.round((REGULATOR.STEP_UP - 1) * 100),
    minDestroyed: REGULATOR.MIN_DESTROYED,
  };
}

/** An empty journal (the page renders it when the DB is down). */
export function emptyEconomyChanges(now = Date.now()): EconomyChangesDto {
  return {
    generatedAt: now,
    mintMult: { 1: 1, 2: 1, 3: 1, 4: 1 },
    autosellMult: 1,
    ...regulatorFacts(),
    steps: [],
  };
}
