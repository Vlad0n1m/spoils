/**
 * Seasons (GS §1, WP-11): rows of the `seasons` table (migration 037), written once and shown publicly. A
 * point belongs to the season whose [starts_at, ends_at) holds its time (`seasonAt`); the preseason `s0`
 * (status `preseason`) is open-ended until the Season 1 row is inserted (apps/web/scripts/season-start.ts
 * on the hex world launch day: that insert IS the points reset — `s0` stays in the journal).
 *
 *   SeasonInfo.pointsId  the season id points are journaled and ranked under (seasons.id);
 *   SeasonInfo.id        the pass and prize-pool season: the row's own id, except in the preseason, whose pass
 *                        and pool are Season 1's (SPOILS_SEASON_ID, `s1` unless set — lib/spoils-pay/config.ts):
 *                        a pass bought in the preseason stays valid for Season 1.
 *
 * `seasonNow(db)` reads the table (cached SEASON_CACHE_MS per process): every route, cron and library default uses
 * it (`await seasonNow(db)`). `currentSeason()` is only the last resort when that read itself failed (the season
 * page's error path): the last season `seasonNow` loaded in this process, else the env fallback below — on a cold
 * process that is env, which has no S1 dates (no T−21 merge lock, no season end), so nothing else may read it
 * (season-v1.test.ts scans the sources for it).
 *
 * Env fallback (a database without `seasons` rows only; production has `s0` from migration 037):
 *   SPOILS_SEASON_ID    pass and pool id (default "s1"); SPOILS_SEASON_END an ISO end; SPOILS_SEASON_NAME;
 *   SPOILS_PRESEASON    on unless "0" / "false" / "off": points under `s0`.
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES, preseasonBannerLabel, seasonSchedule, seasonWeek, seasonWeekBounds, seasonWeekNo } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { currentSeasonId } from "../spoils-pay/config";

type EnvSource = Readonly<Record<string, string | undefined>>;
type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY_MS = 86_400_000;
/** The preseason's season id (GS §1): the `s0` row of migration 037. */
export const PRESEASON_ID = "s0";
/** How long a process keeps the seasons it read (a new season row or a changed date shows within this). */
export const SEASON_CACHE_MS = 30_000;

const DEFAULT_NAMES: Readonly<Record<string, string>> = { s1: "Season 1 — Founders", [PRESEASON_ID]: "Preseason" };

export type SeasonStatus = "preseason" | "live" | "final";

export interface SeasonInfo {
  /** The pass and prize pool season (preseason: Season 1's, SPOILS_SEASON_ID). */
  id: string;
  /** The season id points are journaled and ranked under (seasons.id). */
  pointsId: string;
  name: string;
  /** Wall ms of the start (00:00 UTC); null only for the env fallback. */
  startsAt: number | null;
  /** Wall ms of the end, or null while not set. */
  endsAt: number | null;
  /** GS §1: the preseason `s0` (no prizes; points reset at the hex world launch). */
  preseason: boolean;
  /** T−21 (season-roster-lock); null in the preseason or without an end. */
  rosterLockAt: number | null;
  status: SeasonStatus;
  rulesVersion: string;
  rulesSha256: string | null;
  /** The info comes from env (no `seasons` row), not from the table. */
  fallback?: boolean;
}

/** SPOILS_PRESEASON (env fallback only): on unless explicitly "0" / "false" / "off". */
export function preseasonOn(env: EnvSource = process.env): boolean {
  const raw = env.SPOILS_PRESEASON?.trim().toLowerCase();
  return !(raw === "0" || raw === "false" || raw === "off");
}

/** SPOILS_SEASON_END (env fallback only). */
export function seasonEnd(env: EnvSource = process.env): number | null {
  const raw = env.SPOILS_SEASON_END?.trim();
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

/** The env fallback (a database without `seasons` rows). */
export function envSeason(env: EnvSource = process.env): SeasonInfo {
  const id = currentSeasonId(env);
  const custom = env.SPOILS_SEASON_NAME?.trim();
  const preseason = preseasonOn(env);
  const endsAt = seasonEnd(env);
  return {
    id,
    pointsId: preseason ? PRESEASON_ID : id,
    name: custom ? custom.slice(0, 60) : (DEFAULT_NAMES[id] ?? `Season ${id.toUpperCase()}`),
    startsAt: null,
    endsAt,
    preseason,
    rosterLockAt: preseason ? null : lockAtOf(null, endsAt),
    status: preseason ? "preseason" : "live",
    rulesVersion: "",
    rulesSha256: null,
    fallback: true,
  };
}

type SeasonRowRaw = {
  id: string;
  name: string;
  starts_at: Date | string;
  ends_at: Date | string | null;
  rules_version: string;
  rules_sha256: string | null;
  roster_lock_at: Date | string | null;
  status: SeasonStatus;
};

const ms = (d: Date | string | null): number | null => (d === null ? null : new Date(d).getTime());

/** T−21 of a season ending at `endsAt` — the rules book's seasonSchedule (null without an end). */
export function lockAtOf(startsAt: number | null, endsAt: number | null): number | null {
  return endsAt === null ? null : seasonSchedule(startsAt ?? endsAt, endsAt).rosterLockAt;
}

/** SeasonInfo of a `seasons` row (the pass season of the preseason is Season 1's). */
export function infoOf(r: SeasonRowRaw, env: EnvSource = process.env): SeasonInfo {
  const preseason = r.status === "preseason";
  const endsAt = ms(r.ends_at);
  return {
    id: preseason ? currentSeasonId(env) : r.id,
    pointsId: r.id,
    name: r.name,
    startsAt: ms(r.starts_at),
    endsAt,
    preseason,
    rosterLockAt: preseason ? null : (ms(r.roster_lock_at) ?? lockAtOf(ms(r.starts_at), endsAt)),
    status: r.status,
    rulesVersion: r.rules_version,
    rulesSha256: r.rules_sha256,
  };
}

/** Every season row, oldest first ([] when the table is empty or missing). */
export async function listSeasons(q: Q): Promise<SeasonInfo[]> {
  try {
    const r = await q.execute<SeasonRowRaw>(sql`
      select id, name, starts_at, ends_at, rules_version, rules_sha256, roster_lock_at, status from seasons order by starts_at, id`);
    return r.rows.map((x) => infoOf(x));
  } catch (e) {
    if (/relation "seasons" does not exist/.test(String((e as Error)?.message ?? e))) return [];
    throw e;
  }
}

/**
 * The season holding `at`: the latest-starting row with starts_at ≤ at < ends_at (an open end holds until a
 * later row starts). Before the first row's start, or after a season ended with no next row: the row whose
 * window is nearest in the past (its `seasonOpen` is false). null when there are no rows.
 */
export function pickSeason(rows: readonly SeasonInfo[], at: number): SeasonInfo | null {
  let best: SeasonInfo | null = null;
  for (const s of rows) {
    if (s.startsAt === null || s.startsAt > at) continue;
    if (!best || s.startsAt >= best.startsAt!) best = s;
  }
  return best ?? rows[0] ?? null;
}

let cache: { at: number; rows: SeasonInfo[] } | null = null;
let last: SeasonInfo | null = null;

/** Drop the process cache (tests, after writing a seasons row). */
export function resetSeasonCache(): void {
  cache = null;
  last = null;
}

async function cachedRows(q: Q, now: number): Promise<SeasonInfo[]> {
  if (cache && now - cache.at >= 0 && now - cache.at < SEASON_CACHE_MS) return cache.rows;
  const rows = await listSeasons(q);
  cache = { at: now, rows };
  return rows;
}

/** The season holding `at` (cached rows); the env fallback without any row. */
export async function seasonAt(q: Q, at: number, opts: { fresh?: boolean } = {}): Promise<SeasonInfo> {
  const rows = opts.fresh ? await listSeasons(q) : await cachedRows(q, Date.now());
  return pickSeason(rows, at) ?? envSeason();
}

/** The season now (routes, crons): remembered for currentSeason(). */
export async function seasonNow(q: Q, now: number = Date.now()): Promise<SeasonInfo> {
  const s = await seasonAt(q, now);
  if (!s.fallback) last = s;
  return s;
}

/**
 * @deprecated Use `await seasonNow(db)`. The last season seasonNow loaded in this process, else the env fallback —
 * only for an error path where the database read failed (module doc).
 */
export function currentSeason(env: EnvSource = process.env): SeasonInfo {
  return last ?? envSeason(env);
}

/** Which season a points read uses: `pointsId` for the rows, `id` for the pass (verified marks). */
export type SeasonKeys = Pick<SeasonInfo, "id" | "pointsId">;

/** The season is still running at `now` (no end set = running; before its start = not yet). */
export function seasonOpen(s: Pick<SeasonInfo, "endsAt"> & Partial<Pick<SeasonInfo, "startsAt">>, now: number): boolean {
  if (s.startsAt !== undefined && s.startsAt !== null && now < s.startsAt) return false;
  return s.endsAt === null || now < s.endsAt;
}

/**
 * Season week number of `at` (1-based): the rules book's seasonWeekNo from the row's start with an open end — weeks
 * of an open-ended preseason keep counting, a time after the end gets the next (empty, weekBounds) week, a time
 * before the start is week 1.
 */
export function weekNoOf(s: Pick<SeasonInfo, "startsAt">, at: number): number {
  const start = s.startsAt ?? 0;
  return seasonWeekNo(start, Math.max(at, start), null)!;
}

/** [start, end) of season week `no`: the rules book's seasonWeekBounds with the row's end (the last week ends with the season). */
export function weekBounds(s: Pick<SeasonInfo, "startsAt" | "endsAt">, no: number): { start: number; end: number } {
  return seasonWeekBounds(s.startsAt ?? 0, no, s.endsAt);
}

/** The `week` date (YYYY-MM-DD, the week's first day) of `at` in the season. */
export function weekDateOf(s: Pick<SeasonInfo, "startsAt">, at: number): string {
  if (s.startsAt === null) {
    // Env fallback: Monday weeks (the v0 calendar).
    return seasonWeek(at);
  }
  return new Date(seasonWeekBounds(s.startsAt, weekNoOf(s, at), null).start).toISOString().slice(0, 10);
}

/** Season week number of a `week` date (the inverse of weekDateOf). */
export function weekNoOfDate(s: Pick<SeasonInfo, "startsAt">, week: string): number {
  return weekNoOf(s, Date.parse(`${week}T00:00:00Z`));
}

/** The preseason plate (GS §1) for this season, or null outside the preseason. */
export function seasonBanner(s: Pick<SeasonInfo, "preseason">, s1Name = "Season 1"): string | null {
  return s.preseason ? preseasonBannerLabel(s1Name) : null;
}

/** Season length in days (preseason: Season 1's rule, SEASON_RULES.LENGTH_DAYS). */
export function seasonDays(s: Pick<SeasonInfo, "startsAt" | "endsAt" | "preseason">): number {
  if (s.preseason || s.startsAt === null || s.endsAt === null) return SEASON_RULES.LENGTH_DAYS;
  return Math.round((s.endsAt - s.startsAt) / DAY_MS);
}
