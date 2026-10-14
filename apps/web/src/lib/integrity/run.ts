import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { listSeasons, seasonNow, weekBounds, weekDateOf, weekNoOf, type SeasonInfo } from "../season/config";
import { sendAlert } from "./alert";
import { crowdDrafts } from "./crowds";
import { DETECTOR_LIST } from "./detectors";
import { asResult, type Detector, type DetectorStatus } from "./detectors/types";
import { raiseFlags, type FlagDraft } from "./flags";
import { rebuildGraph } from "./graph";
import { flagPinUntil, pinFlagReplays, pinWeeklyTop, seasonEndOf } from "./replay-pins";
import { MAX_ATTEMPTS } from "./roots";
import { seasonLocks } from "./season-clock";
import { purgeOldMarks } from "./signals";

/**
 * The nightly integrity run (cron `integrity`, 03:00 UTC, GS §8.3): expired session marks out, the account
 * graph and its crowds (A-1 `link_crowd`), every detector, the flags (idempotent), the replays of new flags
 * pinned, and the last full season week's top sessions pinned (weeklyPinTargets: the season's own weeks). Wallet funding roots are NOT read here — the hourly
 * cron `integrity-roots` and the wallet link do that, so this run never waits on the RPC. The run keeps to
 * a time budget (`budgetMs`, under the route's 120 s): a step that would start past it is skipped and
 * reported, never cut in the middle. One step failing is logged and reported; the others still run. No
 * automatic sanction: an alert lists the new flags and every detector that needs a look (a table without
 * its loader, a table that does not match its contract, a skipped step).
 */

export interface DetectorRunRow {
  name: string;
  drafts: number;
  created: number;
  status: DetectorStatus | "skipped" | "error";
  note?: string;
  ms: number;
}

export interface IntegrityRunSummary {
  ok: boolean;
  marksPurged: number;
  graph: { pairs: number; linked: number; newlyLinked: number; evidence: number; crowds: number; ms: number } | null;
  detectors: DetectorRunRow[];
  pins: { flags: number; weekly: number };
  /** Wallets whose funding root is still due (the hourly cron works them off). */
  rootsDue: number | null;
  errors: string[];
  durationMs: number;
}

export interface IntegrityRunDeps {
  now?: Date;
  season?: SeasonInfo;
  detectors?: readonly Detector[];
  alert?: (text: string) => Promise<void>;
  /** Wall-ms budget of the whole run (default RUN_BUDGET_MS). */
  budgetMs?: number;
  /** Wall clock (tests). */
  clock?: () => number;
}

const DAY = 86_400_000;
/** The run's budget: the route's maxDuration (120 s) less a margin for the pins and the answer. */
export const RUN_BUDGET_MS = 100_000;
/** Statuses the admin is alerted of even without a new flag. */
const ALERT_STATUSES: ReadonlySet<DetectorRunRow["status"]> = new Set(["loader_missing", "schema_mismatch", "skipped", "error"]);

/** Monday (UTC) of the last full week before `now` (the env fallback's calendar: a season without starts_at). */
export function lastFullWeek(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - (dow + 7) * DAY).toISOString().slice(0, 10);
}

/**
 * The season week the nightly run pins for one season (GS §8.5): the last of its weeks that ended by `now`, as the
 * `week` date the board writes (weekDateOf — weeks count from starts_at, so a season started on a Thursday has Thursday
 * weeks; the last week ends with the season). null — no week of it has ended yet. A season without starts_at (the env
 * fallback) keeps the Monday calendar.
 */
export function lastFullSeasonWeek(s: Pick<SeasonInfo, "startsAt" | "endsAt">, now: number): string | null {
  if (s.startsAt === null) return lastFullWeek(new Date(now));
  if (now < s.startsAt) return null;
  if (s.endsAt !== null && now >= s.endsAt) return weekDateOf(s, Math.max(s.startsAt, s.endsAt - 1));
  const no = weekNoOf(s, now);
  return no < 2 ? null : weekDateOf(s, weekBounds(s, no - 1).start);
}

/**
 * Whose weeks the nightly run pins: the season running now and every season that ended and is not final yet (its last
 * week — the run after T pins it even when the next season has started; the Final then releases the pins of guilds
 * outside its top 10, and a final season is never pinned again, so the release stays). One target per season.
 */
export function weeklyPinTargets(current: SeasonInfo, all: readonly SeasonInfo[], now: number): Array<{ season: SeasonInfo; week: string }> {
  const out: Array<{ season: SeasonInfo; week: string }> = [];
  const seen = new Set<string>();
  const ended = all.filter((s) => !s.preseason && s.endsAt !== null && s.endsAt <= now);
  for (const s of [current, ...ended]) {
    if (seen.has(s.pointsId) || s.status === "final") continue;
    seen.add(s.pointsId);
    const week = lastFullSeasonWeek(s, now);
    if (week) out.push({ season: s, week });
  }
  return out;
}

export async function runIntegrity(db: Db, deps: IntegrityRunDeps = {}): Promise<IntegrityRunSummary> {
  const clock = deps.clock ?? Date.now;
  const t0 = clock();
  const deadline = t0 + (deps.budgetMs ?? RUN_BUDGET_MS);
  const now = deps.now ?? new Date();
  const season = deps.season ?? (await seasonNow(db));
  const seasonId = season.pointsId;
  const locks = seasonLocks(season);
  const errors: string[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    if (clock() >= deadline) {
      errors.push(`${name}: skipped (time budget)`);
      return null;
    }
    try {
      return await fn();
    } catch (e) {
      const msg = `${name}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
      console.error(`[integrity] ${msg}`);
      errors.push(msg);
      return null;
    }
  };
  const created: Array<{ id: number; userIds: readonly string[]; windowKey: string; detector: string }> = [];
  /** Flags an admin had closed that this run opened again (new accounts in them, flags.ts): alerted, their replays pinned. */
  const reopened: typeof created = [];
  const raise = async (drafts: readonly FlagDraft[]) => {
    const raised = await raiseFlags(db, drafts, now);
    raised.forEach((r, i) => {
      const row = { id: r.id, userIds: drafts[i]!.userIds, windowKey: drafts[i]!.windowKey, detector: drafts[i]!.detector };
      if (r.created) created.push(row);
      else if (r.reopened) reopened.push(row);
    });
    return raised.filter((r) => r.created).length;
  };

  const marksPurged = (await step("marks", () => purgeOldMarks(db, now))) ?? 0;
  const tg = clock();
  const g = await step("graph", async () => {
    const r = await rebuildGraph(db, now);
    await raise(crowdDrafts(r.crowds, seasonId));
    return r;
  });
  const graph = g ? { pairs: g.pairs, linked: g.linked, newlyLinked: g.newlyLinked.length, evidence: g.evidence, crowds: g.crowds.length, ms: clock() - tg } : null;

  const detectors: DetectorRunRow[] = [];
  const ctx = { db, now, seasonId, seasonEndsAt: season.endsAt, rosterLockAt: locks?.rosterLockAt ?? null };
  for (const d of deps.detectors ?? DETECTOR_LIST) {
    const td = clock();
    if (td >= deadline) {
      detectors.push({ name: d.name, drafts: 0, created: 0, status: "skipped", note: "time budget", ms: 0 });
      continue;
    }
    try {
      const r = asResult(await d.run(ctx));
      const n = await raise(r.drafts);
      detectors.push({ name: d.name, drafts: r.drafts.length, created: n, status: r.status, ...(r.note ? { note: r.note } : {}), ms: clock() - td });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[integrity] detector ${d.name} failed: ${msg}`);
      errors.push(`detector ${d.name}: ${msg}`.slice(0, 300));
      detectors.push({ name: d.name, drafts: 0, created: 0, status: "error", note: msg.slice(0, 200), ms: clock() - td });
    }
  }

  const until = flagPinUntil(seasonEndOf(season), now.getTime());
  const flagPins = (await step("flag pins", () => pinFlagReplays(db, [...created, ...reopened], until, now))) ?? 0;
  const weekly =
    (await step("weekly pins", async () => {
      let n = 0;
      for (const t of weeklyPinTargets(season, season.fallback ? [] : await listSeasons(db), now.getTime())) {
        n += await pinWeeklyTop(db, t.season.pointsId, t.week, flagPinUntil(seasonEndOf(t.season), now.getTime()), now);
      }
      return n;
    })) ?? 0;
  const rootsDue = await step("roots queue", async () => {
    const r = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from wallet_roots where status = 'pending' or (status = 'failed' and attempts < ${MAX_ATTEMPTS})`);
    return Number(r.rows[0]?.n ?? 0);
  });

  const attention = detectors.filter((d) => ALERT_STATUSES.has(d.status));
  if (created.length > 0 || reopened.length > 0 || attention.length > 0 || errors.length > 0) {
    const byDetector = new Map<string, number>();
    for (const c of created) byDetector.set(c.detector, (byDetector.get(c.detector) ?? 0) + 1);
    const parts = [
      created.length > 0 ? `${created.length} new flag(s) — ${[...byDetector].map(([k, v]) => `${k} ${v}`).join(", ")}` : null,
      reopened.length > 0 ? `${reopened.length} closed flag(s) reopened with new accounts — ${reopened.map((r) => `#${r.id} ${r.detector}`).slice(0, 10).join(", ")}` : null,
      attention.length > 0 ? `needs a look: ${attention.map((d) => `${d.name} ${d.status}${d.note ? ` (${d.note})` : ""}`).join("; ")}` : null,
      errors.length > 0 ? `errors: ${errors.length}` : null,
    ].filter(Boolean);
    await (deps.alert ?? sendAlert)(`[SPOILS] integrity: ${parts.join(". ")}. Review: /admin/integrity`.slice(0, 1500));
  }
  return {
    ok: errors.length === 0 && attention.every((d) => d.status !== "error"),
    marksPurged,
    graph,
    detectors,
    pins: { flags: flagPins, weekly },
    rootsDue,
    errors,
    durationMs: clock() - t0,
  };
}

/** Open flags count (admin overview). */
export async function openFlagsTotal(db: Pick<Db, "execute">): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`select count(*)::int as n from integrity_flags where status = 'open'`);
  return Number(r.rows[0]?.n ?? 0);
}
