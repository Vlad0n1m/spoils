import { FUNNEL_STEPS, PLATFORMS, type FunnelStep, type Platform } from "../analytics/types";
import { DAY_MS, dayKeyOf } from "./period";
import type { CohortRow, CurvePoint, FunnelStepRow, OverviewKpi, RetentionMode } from "./player-types";

/**
 * Pure math of the player pages (unit-tested without a DB, lib/admin/player-metrics.test.ts): UTC day keys,
 * cohort tables and the retention curve, the funnel, the overview KPIs. The SQL (lib/admin/player-metrics.ts)
 * only counts; every share and every "not observable yet" rule lives here.
 */

export { DAY_MS };

/** ms → "YYYY-MM-DD" (UTC). */
export const dayKey = dayKeyOf;
export const dayMs = (key: string): number => Date.parse(`${key}T00:00:00Z`);
export const addDays = (key: string, n: number): string => dayKey(dayMs(key) + n * DAY_MS);
/** Whole days from `a` to `b`. */
export const dayDiff = (a: string, b: string): number => Math.round((dayMs(b) - dayMs(a)) / DAY_MS);
/** The Monday (UTC) of the week of `key` (Postgres date_trunc('week') is Monday-based too). */
export function mondayOf(key: string): string {
  const dow = (new Date(dayMs(key)).getUTCDay() + 6) % 7;
  return addDays(key, -dow);
}

/** n / d, or null for an empty base. */
export const rate = (n: number, d: number): number | null => (d > 0 ? n / d : null);

// ------------------------------------------------------------------------------------- cohorts

export interface CohortInput {
  mode: RetentionMode;
  /** Today, YYYY-MM-DD (UTC). */
  today: string;
  maxOffset: number;
  /** Cohort sizes (people first seen that day / week). */
  cohorts: Array<{ cohort: string; size: number }>;
  /** People of a cohort active at an offset (days, or weeks in week mode). */
  cells: Array<{ cohort: string; offset: number; n: number }>;
}

/**
 * Whether offset k of a cohort can be observed yet: its day (week start) is not after today. Today
 * and the current week are still running, so their cells only grow.
 */
export function observable(mode: RetentionMode, cohort: string, k: number, today: string): boolean {
  return addDays(cohort, mode === "week" ? 7 * k : k) <= today;
}

function cellCounts(i: CohortInput): Map<string, number[]> {
  const m = new Map<string, number[]>();
  for (const c of i.cohorts) m.set(c.cohort, new Array<number>(i.maxOffset + 1).fill(0));
  for (const c of i.cells) {
    const row = m.get(c.cohort);
    if (row && c.offset >= 0 && c.offset <= i.maxOffset) row[c.offset]! += c.n;
  }
  return m;
}

/** Cohort rows, newest first; each cell = share of the cohort active at that offset, null if not observable. */
export function buildCohortRows(i: CohortInput): CohortRow[] {
  const counts = cellCounts(i);
  return [...i.cohorts]
    .filter((c) => c.size > 0)
    .sort((a, b) => (a.cohort < b.cohort ? 1 : a.cohort > b.cohort ? -1 : 0))
    .map((c) => ({
      cohort: c.cohort,
      size: c.size,
      cells: counts.get(c.cohort)!.map((n, k) => (observable(i.mode, c.cohort, k, i.today) ? n / c.size : null)),
    }));
}

/**
 * Retention curve: at each offset, the people back over the people of every cohort that can be
 * observed there (so young cohorts do not drag the late offsets to zero).
 */
export function retentionCurve(i: CohortInput): CurvePoint[] {
  const counts = cellCounts(i);
  const out: CurvePoint[] = [];
  for (let k = 0; k <= i.maxOffset; k++) {
    let base = 0;
    let back = 0;
    for (const c of i.cohorts) {
      if (c.size <= 0 || !observable(i.mode, c.cohort, k, i.today)) continue;
      base += c.size;
      back += counts.get(c.cohort)![k]!;
    }
    out.push({ offset: k, rate: rate(back, base), base });
  }
  return out;
}

/**
 * Classic Dn retention of one person list (the backfill report and tests): of the people first seen
 * on a day whose day + n is complete (≤ lastDay), the share active exactly on day + n.
 */
export function dnRetention(
  people: Array<{ firstDay: string; days: ReadonlySet<string> }>,
  n: number,
  lastDay: string,
): { cohort: number; back: number; rate: number | null } {
  let cohort = 0;
  let back = 0;
  for (const p of people) {
    const target = addDays(p.firstDay, n);
    if (target > lastDay) continue;
    cohort++;
    if (p.days.has(target)) back++;
  }
  return { cohort, back, rate: rate(back, cohort) };
}

// --------------------------------------------------------------------------------------- funnel

export const FUNNEL_LABEL: Record<FunnelStep, string> = {
  landing_view: "Открыли лендинг",
  play_click: "Нажали PLAY на лендинге",
  session: "Начали сессию (гость или вход)",
  map_join: "Вошли на карту",
  first_raid_end: "Закончили первый рейд",
  first_extract: "Первый выход с картой",
  second_raid: "Второй рейд",
  registered: "Зарегистрировались",
  returned_d1: "Вернулись на следующий день",
};

export interface FunnelEventRow {
  person: string;
  platform: Platform;
  step: FunnelStep;
  /** ms */
  at: number;
}

const zeroBy = <T>(v: T): Record<Platform, T> => Object.fromEntries(PLATFORMS.map((p) => [p, v])) as Record<Platform, T>;

/**
 * Funnel of the people whose first step (any step) falls in [fromMs, toMs): per step, the people who
 * reached it (each once, whenever), split by platform (the person's own), and the conversion from the
 * previous step. Steps are not forced to nest: the apps and iDos start at `session` (no landing), so
 * a step can exceed the one before it.
 */
export function buildFunnel(rows: readonly FunnelEventRow[], fromMs: number, toMs: number): { people: number; steps: FunnelStepRow[] } {
  const start = new Map<string, number>();
  for (const r of rows) start.set(r.person, Math.min(start.get(r.person) ?? Infinity, r.at));
  const inPeriod = new Set([...start].filter(([, at]) => at >= fromMs && at < toMs).map(([p]) => p));
  const reached = new Map<FunnelStep, Map<string, Platform>>(FUNNEL_STEPS.map((s) => [s, new Map()]));
  for (const r of rows) {
    if (!inPeriod.has(r.person)) continue;
    reached.get(r.step)?.set(r.person, r.platform);
  }
  const steps: FunnelStepRow[] = [];
  let prev: FunnelStepRow | null = null;
  for (const step of FUNNEL_STEPS) {
    const byPlatform = zeroBy(0);
    for (const p of reached.get(step)!.values()) byPlatform[p]++;
    const total = reached.get(step)!.size;
    const convByPlatform = zeroBy<number | null>(null);
    for (const p of PLATFORMS) convByPlatform[p] = prev ? rate(byPlatform[p], prev.byPlatform[p]) : null;
    const row: FunnelStepRow = { step, label: FUNNEL_LABEL[step], total, byPlatform, conv: prev ? rate(total, prev.total) : null, convByPlatform };
    steps.push(row);
    prev = row;
  }
  return { people: inPeriod.size, steps };
}

// ------------------------------------------------------------------------------------- overview

/** One period's aggregates (lib/admin/player-metrics.ts overview queries). */
export interface PeriodAggregates {
  /** Σ over the days of the period of the people active that day (person-days). */
  dauSum: number;
  /** Days in the period (today counts). */
  days: number;
  /** Distinct people active in the period, of them accounts. */
  active: number;
  activeAccounts: number;
  /** Distinct people in the 7 / 30 days ending on the period's last day. */
  wau: number;
  mau: number;
  /** People first seen in the period, of them accounts now. */
  newPeople: number;
  newAccounts: number;
  /** New people who played as a guest, of them with an account now. */
  newGuests: number;
  newGuestsConverted: number;
  d1: { cohort: number; back: number };
  d7: { cohort: number; back: number };
  d30: { cohort: number; back: number };
  /** World entries (raid_entries) and settled exits with their on-map time. */
  raids: number;
  exits: number;
  onMapMs: number;
}

/** The overview KPI rows (value = current period, prev = the previous one of the same length). */
export function overviewKpis(cur: PeriodAggregates, prev: PeriodAggregates, periodDays: number): OverviewKpi[] {
  const both = (f: (a: PeriodAggregates) => number | null) => ({ value: f(cur), prev: f(prev) });
  const P = `${periodDays} дней`; // 7, 30, 90: always «дней»
  return [
    { id: "dau", label: "DAU (среднее)", fmt: "dec", ...both((a) => rate(a.dauSum, a.days)), note: `Людей в день в среднем за ${P} (сегодня неполный день).` },
    { id: "wau", label: "WAU", fmt: "int", ...both((a) => a.wau), note: "Разных людей за 7 дней до конца периода." },
    { id: "mau", label: "MAU", fmt: "int", ...both((a) => a.mau), note: "Разных людей за 30 дней до конца периода." },
    { id: "active", label: "Активных за период", fmt: "int", ...both((a) => a.active), note: `Разных людей за ${P}.` },
    { id: "accounts_share", label: "С аккаунтом", fmt: "pct", ...both((a) => rate(a.activeAccounts, a.active)), note: "Доля активных за период с аккаунтом (остальные — гости)." },
    { id: "new", label: "Новые игроки", fmt: "int", ...both((a) => a.newPeople), note: "Впервые замечены в периоде (лобби или рейд)." },
    { id: "d1", label: "D1", fmt: "pct", ...both((a) => rate(a.d1.back, a.d1.cohort)), note: "Новые за период, у кого прошёл следующий день: доля вернувшихся ровно на 1-й день." },
    { id: "d7", label: "D7", fmt: "pct", ...both((a) => rate(a.d7.back, a.d7.cohort)), note: "То же на 7-й день (только когорты, у которых 7-й день уже прошёл)." },
    { id: "d30", label: "D30", fmt: "pct", ...both((a) => rate(a.d30.back, a.d30.cohort)), note: "То же на 30-й день." },
    { id: "conversion", label: "Гость → аккаунт", fmt: "pct", ...both((a) => rate(a.newGuestsConverted, a.newGuests)), note: "Новые за период, игравшие гостем: доля, у кого сейчас есть аккаунт." },
    { id: "raids_per_dau", label: "Рейдов на DAU", fmt: "dec", ...both((a) => rate(a.raids, a.dauSum)), note: "Входов на карту за период / сумма DAU по дням." },
    { id: "on_map_raid", label: "На карте за рейд", fmt: "ms", ...both((a) => rate(a.onMapMs, a.exits)), note: "Среднее raid_exits.on_map_ms по выходам периода." },
    { id: "on_map_day", label: "На карте в день", fmt: "ms", ...both((a) => rate(a.onMapMs, a.dauSum)), note: "Время на карте за период / сумма DAU: сколько активный человек в среднем проводит на карте за день." },
  ];
}

/** Relative change, null when there is nothing to compare. */
export function deltaOf(value: number | null, prev: number | null): number | null {
  if (value === null || prev === null || prev === 0) return null;
  return value / prev - 1;
}
