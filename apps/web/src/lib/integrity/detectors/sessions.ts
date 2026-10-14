import { sql } from "drizzle-orm";
import { INTEGRITY, SEASON_RULES, routeRepeat, type ExitTelemetry } from "@extract/shared";
import type { Db } from "../../inventory/db";
import { weekKey, type FlagDraft } from "../flags";
import { DAY_MS, tableColumns, type Detector } from "./types";

/**
 * Detectors over a player's own sessions (raid exits, GS §8.3):
 *  - A-9 ration_min: A9.DAYS UTC days in a row whose only session lasted A9.SESSION_MIN_MS…SESSION_MAX_MS
 *    with nothing extracted and no damage dealt — a dead soul kept alive for the daily verified bonus;
 *  - A-10 void_rate: ≥ A10.VOIDS voided entries in A10.WINDOW_DAYS (the player's own entry voided while
 *    its shard settled — a crashed shard voids everyone and says nothing about one of them), or ≥ A10.DISCONNECTS disconnects
 *    within DISCONNECT_AFTER_HIT_MS of taking damage (telemetry). A crash right after one player's message
 *    is read from the game server's crash log (the room's message ring), not from here;
 *  - A-11 bot_stats: from raid_exits.telemetry — reactions, σ of the interval between input presses (in
 *    the client's own sample clock: no network jitter, sim/telemetry.ts), hours and sessions a day, route
 *    repeats; and the account's week reaching SEASON_RULES.ACCOUNT_WEEK_MAX (P-11) — the week's counted
 *    points in season_points (with WP-11, also the rows it zeroed as `account_week_max`).
 */

export interface ExitRow {
  userId: string;
  at: number;
  onMapMs: number;
  extracted: number;
  dmg: number;
  telemetry: ExitTelemetry | null;
}

const dayNo = (t: number) => Math.floor(t / DAY_MS);
/** Earlier sessions a route is compared with (A-11 route repeat). */
const ROUTE_LOOKBACK = 20;
const isoDay = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** ration_min drafts (pure). */
export function rationMinDrafts(exits: readonly ExitRow[], windowKey: string, seasonId: string): FlagDraft[] {
  const a = INTEGRITY.A9;
  const byUser = new Map<string, Map<number, ExitRow[]>>();
  for (const e of exits) {
    let days = byUser.get(e.userId);
    if (!days) byUser.set(e.userId, (days = new Map()));
    const d = dayNo(e.at);
    const l = days.get(d);
    if (l) l.push(e);
    else days.set(d, [e]);
  }
  const out: FlagDraft[] = [];
  for (const [userId, days] of byUser) {
    const thin = [...days.entries()]
      .filter(([, l]) => l.length === 1 && l[0]!.onMapMs >= a.SESSION_MIN_MS && l[0]!.onMapMs <= a.SESSION_MAX_MS && l[0]!.extracted === 0 && l[0]!.dmg === 0)
      .map(([d]) => d)
      .sort((x, y) => x - y);
    let best = 0;
    let run = 0;
    let end = 0;
    for (let i = 0; i < thin.length; i++) {
      run = i > 0 && thin[i]! === thin[i - 1]! + 1 ? run + 1 : 1;
      if (run > best) {
        best = run;
        end = thin[i]!;
      }
    }
    if (best < a.DAYS) continue;
    out.push({
      detector: "ration_min",
      subjectKind: "user",
      subjectId: userId,
      side: "self",
      windowKey,
      userIds: [userId],
      seasonId,
      evidence: { days: best, from: isoDay(end - best + 1), to: isoDay(end) },
    });
  }
  return out;
}

/** void_rate drafts (pure): voided entries and disconnects after damage of the window. */
export function voidRateDrafts(
  voids: ReadonlyArray<{ userId: string; n: number }>,
  exits: readonly ExitRow[],
  windowKey: string,
  seasonId: string,
): FlagDraft[] {
  const a = INTEGRITY.A10;
  const dc = new Map<string, number>();
  for (const e of exits) if (e.telemetry?.dcAfterHit) dc.set(e.userId, (dc.get(e.userId) ?? 0) + e.telemetry.dcAfterHit);
  const vmap = new Map(voids.map((v) => [v.userId, v.n] as const));
  const users = new Set([...vmap.keys(), ...dc.keys()]);
  const out: FlagDraft[] = [];
  for (const u of users) {
    const v = vmap.get(u) ?? 0;
    const d = dc.get(u) ?? 0;
    if (v < a.VOIDS && d < a.DISCONNECTS) continue;
    out.push({
      detector: "void_rate",
      subjectKind: "user",
      subjectId: u,
      side: "self",
      windowKey,
      userIds: [u],
      seasonId,
      evidence: { voids: v, disconnectsAfterHit: d },
    });
  }
  return out;
}

/**
 * A route ready for the repeat checks: its cells, and each cell's position when every cell is distinct (the
 * game server's routes are, sim/telemetry.ts; a report that breaks it falls back to the plain DP).
 */
export interface PreparedRoute {
  cells: readonly number[];
  pos: Map<number, number> | null;
}

export function prepareRoute(cells: readonly number[]): PreparedRoute {
  const pos = new Map<number, number>();
  for (let i = 0; i < cells.length; i++) pos.set(cells[i]!, i);
  return { cells, pos: pos.size === cells.length ? pos : null };
}

/**
 * routeRepeat(a, b) of the rules book, the same value, in O(n log n): for routes of distinct cells the longest
 * common subsequence is the longest increasing run of b's cells' positions in a. The nightly bot_stats compares
 * every session with up to ROUTE_LOOKBACK earlier ones — with the O(n²) DP that was seconds of a blocked web
 * process for a few thousand players (detectors.test.ts measures it).
 */
export function routeRepeatFast(a: PreparedRoute, b: PreparedRoute): number {
  if (!a.pos || !b.pos) return routeRepeat(a.cells, b.cells);
  if (a.cells.length === 0 || b.cells.length === 0) return 0;
  const tails: number[] = [];
  for (const c of b.cells) {
    const p = a.pos.get(c);
    if (p === undefined) continue;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid]! < p) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = p;
  }
  return tails.length / b.cells.length;
}

/** Median of grouped samples: each exit's median weighted by its reaction count. */
function weightedMedian(xs: ReadonlyArray<{ v: number; w: number }>): number {
  const s = xs.filter((x) => x.w > 0 && Number.isFinite(x.v)).sort((a, b) => a.v - b.v);
  const total = s.reduce((n, x) => n + x.w, 0);
  let acc = 0;
  for (const x of s) {
    acc += x.w;
    if (acc * 2 >= total) return x.v;
  }
  return 0;
}

/** An account's week at the P-11 ceiling (A-11): its counted points, and the rows WP-11 zeroed for it. */
export interface CapWeek {
  userId: string;
  week: string;
  counted: number;
  zeroed: number;
}

/** bot_stats drafts (pure): what of A-11 each account trips in the window. */
export function botStatsDrafts(exits: readonly ExitRow[], windowKey: string, seasonId: string, capWeeks: readonly CapWeek[] = []): FlagDraft[] {
  const a = INTEGRITY.A11;
  const byUser = new Map<string, ExitRow[]>();
  for (const e of exits) {
    const l = byUser.get(e.userId);
    if (l) l.push(e);
    else byUser.set(e.userId, [e]);
  }
  const caps = new Map<string, CapWeek[]>();
  for (const c of capWeeks) {
    if (c.counted < SEASON_RULES.ACCOUNT_WEEK_MAX && c.zeroed === 0) continue;
    const l = caps.get(c.userId);
    if (l) l.push(c);
    else caps.set(c.userId, [c]);
    if (!byUser.has(c.userId)) byUser.set(c.userId, []);
  }
  const out: FlagDraft[] = [];
  for (const [userId, list] of byUser) {
    const why: Record<string, unknown> = {};
    const t = list.map((e) => e.telemetry).filter((x): x is ExitTelemetry => !!x);
    const reactions = t.reduce((n, x) => n + x.reactions, 0);
    if (reactions >= a.REACTION_FIGHTS) {
      const med = weightedMedian(t.map((x) => ({ v: x.reactionMedianMs, w: x.reactions })));
      if (med < a.REACTION_MS) why.reaction = { medianMs: Math.round(med), reactions };
    }
    // σ of the interval between presses, on the client's sample clock (no network jitter); the arrival σ
    // of the messages is evidence only — an honest client on a steady line sends as evenly as a macro.
    const flat = t.filter((x) => (x.pressSpanMs ?? 0) >= a.INPUT_SPAN_MS && (x.pressSigmaMs ?? Infinity) < a.INPUT_SIGMA_MS);
    if (flat.length > 0) {
      why.inputSigma = {
        sessions: flat.length,
        minSigmaMs: Math.min(...flat.map((x) => x.pressSigmaMs!)),
        presses: flat.reduce((n, x) => n + (x.presses ?? 0), 0),
        arrivalSigmaMs: Math.min(...flat.map((x) => x.inputSigmaMs)),
      };
    }
    const perDay = new Map<number, { ms: number; n: number }>();
    for (const e of list) {
      const d = dayNo(e.at);
      const x = perDay.get(d) ?? { ms: 0, n: 0 };
      x.ms += e.onMapMs;
      x.n++;
      perDay.set(d, x);
    }
    const heavy = [...perDay.entries()].filter(([, x]) => x.ms > a.DAY_ACTIVE_MS || x.n >= a.DAY_SESSIONS);
    if (heavy.length > 0) why.days = heavy.map(([d, x]) => ({ day: isoDay(d), onMapMs: x.ms, sessions: x.n }));
    const routes = list
      .filter((e) => (e.telemetry?.route.length ?? 0) >= a.ROUTE_MIN_CELLS)
      .sort((x, y) => x.at - y.at)
      .map((e) => prepareRoute(e.telemetry!.route));
    let repeats = 0;
    for (let i = 1; i < routes.length; i++) {
      // Against the ROUTE_LOOKBACK sessions before it (a guard on the compare, not a rule).
      for (let k = Math.max(0, i - ROUTE_LOOKBACK); k < i; k++) {
        if (routeRepeatFast(routes[k]!, routes[i]!) >= a.ROUTE_REPEAT) {
          repeats++;
          break;
        }
      }
    }
    if (repeats >= a.ROUTE_REPEATS) why.route = { repeats, sessions: routes.length };
    const cap = caps.get(userId);
    if (cap) why.accountWeekMax = cap.sort((x, y) => (x.week < y.week ? -1 : 1)).map((c) => ({ week: c.week, counted: c.counted, zeroed: c.zeroed }));
    if (Object.keys(why).length === 0) continue;
    out.push({ detector: "bot_stats", subjectKind: "user", subjectId: userId, side: "self", windowKey, userIds: [userId], seasonId, evidence: why });
  }
  return out;
}

export async function loadExits(db: Pick<Db, "execute">, since: Date): Promise<ExitRow[]> {
  const r = await db.execute<{ user_id: string; at: Date; on_map_ms: number; extracted: number; dmg: number | null; telemetry: ExitTelemetry | null }>(sql`
    select user_id::text as user_id, at, on_map_ms, jsonb_array_length(coalesce(report->'extracted', '[]'::jsonb)) as extracted,
      (report->'stats'->>'dmgDealt')::numeric as dmg, telemetry
    from raid_exits where not guest and at >= ${since}`);
  return r.rows.map((x) => ({
    userId: x.user_id,
    at: new Date(x.at).getTime(),
    onMapMs: Number(x.on_map_ms),
    extracted: Number(x.extracted),
    dmg: Number(x.dmg ?? 0),
    telemetry: x.telemetry,
  }));
}

export const rationMinDetector: Detector = {
  name: "ration_min",
  async run(ctx) {
    // Twice the streak: a streak that ended within the last A9.DAYS days is still seen whole.
    const since = new Date(ctx.now.getTime() - 2 * INTEGRITY.A9.DAYS * DAY_MS);
    return rationMinDrafts(await loadExits(ctx.db, since), weekKey(ctx.now), ctx.seasonId);
  },
};

export const voidRateDetector: Detector = {
  name: "void_rate",
  async run(ctx) {
    const since = new Date(ctx.now.getTime() - INTEGRITY.A10.WINDOW_DAYS * DAY_MS);
    const v = await ctx.db.execute<{ user_id: string; n: number }>(sql`
      select e.user_id::text as user_id, count(*)::int as n from raid_entries e join raids r on r.match_id = e.match_id
      where e.status = 'voided' and not e.guest and e.created_at >= ${since} and r.status <> 'voided'
      group by e.user_id`);
    return voidRateDrafts(
      v.rows.map((x) => ({ userId: x.user_id, n: Number(x.n) })),
      await loadExits(ctx.db, since),
      weekKey(ctx.now),
      ctx.seasonId,
    );
  },
};

/**
 * The first day (UTC, ISO date) a week of the window may start on: the week holding `t − WEEK_DAYS` starts at most
 * WEEK_DAYS − 1 days before it. Season weeks start on the season's own weekday (WP-11 `seasons.starts_at`, 00:00 UTC),
 * the preseason's on Monday — `week ≥ this` keeps exactly this week and the last for both.
 */
const windowWeeksFrom = (t: number): string => {
  const d = new Date(t);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return new Date(day - (2 * SEASON_RULES.WEEK_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
};

/**
 * P-11 weeks of the window (this week and the last) that reached ACCOUNT_WEEK_MAX: the counted points of
 * the account's week in season_points (compensating rows included), and — once WP-11 adds `zero_reason`
 * — the rows the ceiling zeroed.
 */
export async function loadCapWeeks(db: Pick<Db, "execute">, seasonId: string, now: Date): Promise<CapWeek[]> {
  const from = windowWeeksFrom(now.getTime());
  const zeroCol = (await tableColumns(db, "season_points")).has("zero_reason");
  const r = await db.execute<{ user_id: string; week: string; counted: number; zeroed: number }>(sql`
    select user_id::text as user_id, week::text as week, coalesce(sum(points), 0)::int as counted,
      ${zeroCol ? sql`count(*) filter (where zero_reason = 'account_week_max')::int` : sql`0`} as zeroed
    from season_points where season_id = ${seasonId} and week >= ${from}::date
    group by user_id, week
    having coalesce(sum(points), 0) >= ${SEASON_RULES.ACCOUNT_WEEK_MAX}
      ${zeroCol ? sql`or count(*) filter (where zero_reason = 'account_week_max') > 0` : sql``}`);
  return r.rows.map((x) => ({ userId: x.user_id, week: x.week, counted: Number(x.counted), zeroed: Number(x.zeroed) }));
}

export const botStatsDetector: Detector = {
  name: "bot_stats",
  async run(ctx) {
    const since = new Date(ctx.now.getTime() - INTEGRITY.A10.WINDOW_DAYS * DAY_MS);
    return botStatsDrafts(await loadExits(ctx.db, since), weekKey(ctx.now), ctx.seasonId, await loadCapWeeks(ctx.db, ctx.seasonId, ctx.now));
  },
};
