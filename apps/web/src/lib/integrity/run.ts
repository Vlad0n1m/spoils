import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";
import { currentSeason, type SeasonInfo } from "../season/config";
import type { RootRpc } from "../spoils-pay/rpc";
import { sendAlert } from "./alert";
import { DETECTOR_LIST } from "./detectors";
import type { Detector } from "./detectors/types";
import { raiseFlags } from "./flags";
import { rebuildGraph } from "./graph";
import { flagPinUntil, pinFlagReplays, pinWeeklyTop } from "./replay-pins";
import { resolvePendingRoots } from "./roots";
import { purgeOldMarks } from "./signals";

/**
 * The nightly integrity run (cron `integrity`, 03:00 UTC, GS §8.3): expired session marks out, a batch of
 * wallet funding roots, the account graph, every detector, the flags (idempotent), the replays of new
 * flags pinned, and the last full week's top sessions pinned. One step failing is logged and reported;
 * the others still run. No automatic sanction: an alert says how many new flags wait for a look.
 */

export interface IntegrityRunSummary {
  ok: boolean;
  marksPurged: number;
  roots: { resolved: number; failed: number } | null;
  graph: { pairs: number; linked: number; newlyLinked: number; evidence: number } | null;
  detectors: Array<{ name: string; drafts: number; created: number; waitingFor?: string; error?: string }>;
  pins: { flags: number; weekly: number };
  errors: string[];
  durationMs: number;
}

export interface IntegrityRunDeps {
  now?: Date;
  season?: SeasonInfo;
  /** Mainnet RPC for wallet roots; null skips the roots step (tests, RPC down). */
  rpc?: RootRpc | null;
  rootsBatch?: number;
  detectors?: readonly Detector[];
  alert?: (text: string) => Promise<void>;
}

const DAY = 86_400_000;

/** Monday (UTC) of the last full week before `now`. */
export function lastFullWeek(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - (dow + 7) * DAY).toISOString().slice(0, 10);
}

export async function runIntegrity(db: Db, deps: IntegrityRunDeps = {}): Promise<IntegrityRunSummary> {
  const t0 = Date.now();
  const now = deps.now ?? new Date();
  const season = deps.season ?? currentSeason();
  const seasonId = season.pointsId;
  const errors: string[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (e) {
      const msg = `${name}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300);
      console.error(`[integrity] ${msg}`);
      errors.push(msg);
      return null;
    }
  };

  const marksPurged = (await step("marks", () => purgeOldMarks(db, now))) ?? 0;
  const roots = deps.rpc ? await step("roots", () => resolvePendingRoots(db, deps.rpc!, { limit: deps.rootsBatch ?? 20, now })) : null;
  const g = await step("graph", () => rebuildGraph(db, now));
  const graph = g ? { pairs: g.pairs, linked: g.linked, newlyLinked: g.newlyLinked.length, evidence: g.evidence } : null;

  const detectors: IntegrityRunSummary["detectors"] = [];
  const created: Array<{ id: number; userIds: readonly string[]; windowKey: string }> = [];
  for (const d of deps.detectors ?? DETECTOR_LIST) {
    try {
      const drafts = await d.run({ db, now, seasonId });
      const raised = await raiseFlags(db, drafts, now);
      raised.forEach((r, i) => {
        if (r.created) created.push({ id: r.id, userIds: drafts[i]!.userIds, windowKey: drafts[i]!.windowKey });
      });
      detectors.push({ name: d.name, drafts: drafts.length, created: raised.filter((r) => r.created).length, ...(d.dataFrom ? { waitingFor: d.dataFrom } : {}) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[integrity] detector ${d.name} failed: ${msg}`);
      errors.push(`detector ${d.name}: ${msg}`.slice(0, 300));
      detectors.push({ name: d.name, drafts: 0, created: 0, error: msg.slice(0, 200) });
    }
  }

  const until = flagPinUntil(season.preseason ? null : season.endsAt, now.getTime());
  const flagPins = (await step("flag pins", () => pinFlagReplays(db, created, until, now))) ?? 0;
  const weekly = (await step("weekly pins", () => pinWeeklyTop(db, seasonId, lastFullWeek(now), until, now))) ?? 0;

  if (created.length > 0) {
    const byDetector = new Map<string, number>();
    for (const d of detectors) if (d.created > 0) byDetector.set(d.name, d.created);
    await (deps.alert ?? sendAlert)(
      `[SPOILS] integrity: ${created.length} new flag(s) — ${[...byDetector].map(([k, v]) => `${k} ${v}`).join(", ")}. Review: /admin/integrity`,
    );
  }
  return {
    ok: errors.length === 0,
    marksPurged,
    roots,
    graph,
    detectors,
    pins: { flags: flagPins, weekly },
    errors,
    durationMs: Date.now() - t0,
  };
}

/** Open flags count (admin overview). */
export async function openFlagsTotal(db: Pick<Db, "execute">): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`select count(*)::int as n from integrity_flags where status = 'open'`);
  return Number(r.rows[0]?.n ?? 0);
}
