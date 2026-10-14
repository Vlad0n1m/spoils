import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../../inventory/db";

/**
 * `handoff` (GS §8.2, A-1; Z-9 counts such pairs across two guilds): two accounts that are never on at
 * the same time and take turns — one's session ends and the other's starts within HANDOFF.GAP_MS — on
 * at least HANDOFF.MIN_DAYS distinct UTC days. One person passing the device (or the login) between two
 * accounts looks like this; two friends almost never do. A session here is one raid stay (entry →
 * exit); the pure core runs in memory with sorted arrays (no quadratic SQL join). Only a session its
 * player ended hands over (HANDOFF.FORCED_END_MS: the wipe ends everyone's at once), and an account with
 * turns to more than HANDOFF.MAX_PARTNERS accounts gives no edge (a fixed schedule, not one person).
 */

export interface Session {
  userId: string;
  start: number;
  end: number;
  /** The wipe ended it (HANDOFF.FORCED_END_MS of the map's end, a timeout or MIA): it hands over to nobody. */
  forced?: boolean;
}

export interface HandoffPair {
  a: string;
  b: string;
  days: number;
}

const utcDay = (t: number) => Math.floor(t / 86_400_000);

/** First index whose value is ≥ t (sorted ascending). */
function lowerBound(xs: Float64Array, t: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface Stay {
  u: number;
  start: number;
  end: number;
  forced: boolean;
}

/** Do two sorted session lists overlap anywhere? */
function overlaps(x: readonly Stay[], y: readonly Stay[]): boolean {
  let i = 0;
  let j = 0;
  while (i < x.length && j < y.length) {
    const a = x[i]!;
    const b = y[j]!;
    if (a.start < b.end && b.start < a.end) return true;
    if (a.end <= b.end) i++;
    else j++;
  }
  return false;
}

/**
 * Handoff pairs among the sessions (pure). One account at a time: its turns in both directions (it ends
 * and the other starts within gapMs; the other ends within gapMs before it starts), counted by the UTC
 * day of the later session's start; partners with ≥ minDays such days and no overlap anywhere are a pair
 * (reported once, from the account with the smaller id). Memory is the sessions plus one account's
 * partners — synchronized wipes, where every session of a wipe ends within minutes of the next map's
 * starts, never build a table of all account pairs (the scale test in detectors.test.ts measures it).
 */
export function handoffPairs(
  sessions: readonly Session[],
  gapMs: number = INTEGRITY.HANDOFF.GAP_MS,
  minDays: number = INTEGRITY.HANDOFF.MIN_DAYS,
  maxPartners: number = INTEGRITY.HANDOFF.MAX_PARTNERS,
): HandoffPair[] {
  const valid = sessions.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start);
  const ids = [...new Set(valid.map((s) => s.userId))].sort();
  const idx = new Map(ids.map((u, i) => [u, i] as const));
  const byStart: Stay[] = valid.map((s) => ({ u: idx.get(s.userId)!, start: s.start, end: s.end, forced: s.forced === true })).sort((a, b) => a.start - b.start);
  // Only a session its player ended hands over (a wipe's leavers and the next map's joiners are strangers).
  const byEnd = byStart.filter((s) => !s.forced).sort((a, b) => a.end - b.end);
  const starts = Float64Array.from(byStart, (s) => s.start);
  const ends = Float64Array.from(byEnd, (s) => s.end);
  const own: Stay[][] = ids.map(() => []);
  for (const s of byStart) own[s.u]!.push(s);
  const n = byStart.length;
  const ne = byEnd.length;
  const out: HandoffPair[] = [];
  for (let u = 0; u < ids.length; u++) {
    const days = new Map<number, Set<number>>();
    const add = (v: number, day: number) => {
      if (v <= u) return; // the pair is counted from the smaller index's side only
      let set = days.get(v);
      if (!set) days.set(v, (set = new Set()));
      set.add(day);
    };
    for (const s of own[u]!) {
      // u hands over: another account starts within gapMs after this session ends (by u's choice).
      if (!s.forced) for (let k = lowerBound(starts, s.end); k < n && starts[k]! <= s.end + gapMs; k++) add(byStart[k]!.u, utcDay(byStart[k]!.start));
      // u takes over: another account's session ended (by its choice) within gapMs before this one starts.
      const day = utcDay(s.start);
      for (let k = lowerBound(ends, s.start - gapMs); k < ne && ends[k]! <= s.start; k++) add(byEnd[k]!.u, day);
    }
    for (const [v, set] of days) {
      if (set.size < minDays || overlaps(own[u]!, own[v]!)) continue;
      out.push({ a: ids[u]!, b: ids[v]!, days: set.size });
    }
  }
  // An account taking turns with more than maxPartners accounts keeps a schedule, not a set of alts.
  const partners = new Map<string, number>();
  for (const p of out) {
    partners.set(p.a, (partners.get(p.a) ?? 0) + 1);
    partners.set(p.b, (partners.get(p.b) ?? 0) + 1);
  }
  return out
    .filter((p) => partners.get(p.a)! <= maxPartners && partners.get(p.b)! <= maxPartners)
    .sort((x, y) => (x.a === y.a ? (x.b < y.b ? -1 : 1) : x.a < y.a ? -1 : 1));
}

/**
 * Raid stays of registered accounts since `since` (entry → its exit, or its settle time). `forced`: no
 * exit of its own (settled by the wipe or a void), a `timeout` / `mia` exit, or an exit within
 * HANDOFF.FORCED_END_MS of its map's end.
 */
export async function loadSessions(db: Pick<Db, "execute">, since: Date): Promise<Session[]> {
  const r = await db.execute<{ user_id: string; s: string; e: string; forced: boolean }>(sql`
    select e.user_id::text as user_id, (extract(epoch from e.created_at) * 1000)::bigint::text as s,
      (extract(epoch from coalesce(x.at, e.settled_at)) * 1000)::bigint::text as e,
      (x.at is null or coalesce(x.report->>'exit', '') in ('timeout', 'mia')
        or (r.ends_at is not null and x.at >= r.ends_at - ${INTEGRITY.HANDOFF.FORCED_END_MS} * interval '1 millisecond')) as forced
    from raid_entries e left join raid_exits x on x.entry_id = e.entry_id left join raids r on r.match_id = e.match_id
    where not e.guest and e.created_at >= ${since} and coalesce(x.at, e.settled_at) is not null`);
  return r.rows.map((x) => ({ userId: x.user_id, start: Number(x.s), end: Number(x.e), forced: x.forced === true }));
}
