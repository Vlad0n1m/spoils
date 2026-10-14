import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../../inventory/db";

/**
 * `handoff` (GS §8.2, A-1; Z-9 counts such pairs across two guilds): two accounts that are never on at
 * the same time and take turns — one's session ends and the other's starts within HANDOFF.GAP_MS — on
 * at least HANDOFF.MIN_DAYS distinct UTC days. One person passing the device (or the login) between two
 * accounts looks like this; two friends almost never do. A session here is one raid stay (entry →
 * exit); the pure core runs in memory with sorted arrays (no quadratic SQL join).
 */

export interface Session {
  userId: string;
  start: number;
  end: number;
}

export interface HandoffPair {
  a: string;
  b: string;
  days: number;
}

const utcDay = (t: number) => Math.floor(t / 86_400_000);

function lowerBound(xs: readonly Session[], t: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]!.start < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Do two sorted session lists overlap anywhere? */
function overlaps(x: readonly Session[], y: readonly Session[]): boolean {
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

/** Handoff pairs among the sessions (pure). */
export function handoffPairs(sessions: readonly Session[], gapMs = INTEGRITY.HANDOFF.GAP_MS, minDays = INTEGRITY.HANDOFF.MIN_DAYS): HandoffPair[] {
  const valid = sessions.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start);
  const byStart = [...valid].sort((a, b) => a.start - b.start);
  const days = new Map<string, Set<number>>();
  for (const s of valid) {
    for (let k = lowerBound(byStart, s.end); k < byStart.length; k++) {
      const n = byStart[k]!;
      if (n.start > s.end + gapMs) break;
      if (n.userId === s.userId) continue;
      const key = s.userId < n.userId ? `${s.userId}|${n.userId}` : `${n.userId}|${s.userId}`;
      let set = days.get(key);
      if (!set) days.set(key, (set = new Set()));
      set.add(utcDay(n.start));
    }
  }
  const byUser = new Map<string, Session[]>();
  for (const s of byStart) {
    let l = byUser.get(s.userId);
    if (!l) byUser.set(s.userId, (l = []));
    l.push(s);
  }
  const out: HandoffPair[] = [];
  for (const [key, set] of days) {
    if (set.size < minDays) continue;
    const [a, b] = key.split("|") as [string, string];
    if (overlaps(byUser.get(a)!, byUser.get(b)!)) continue;
    out.push({ a, b, days: set.size });
  }
  return out.sort((x, y) => (x.a === y.a ? (x.b < y.b ? -1 : 1) : x.a < y.a ? -1 : 1));
}

/** Raid stays of registered accounts since `since` (entry → its exit, or its settle time). */
export async function loadSessions(db: Pick<Db, "execute">, since: Date): Promise<Session[]> {
  const r = await db.execute<{ user_id: string; s: string; e: string }>(sql`
    select e.user_id::text as user_id, (extract(epoch from e.created_at) * 1000)::bigint::text as s,
      (extract(epoch from coalesce(x.at, e.settled_at)) * 1000)::bigint::text as e
    from raid_entries e left join raid_exits x on x.entry_id = e.entry_id
    where not e.guest and e.created_at >= ${since} and coalesce(x.at, e.settled_at) is not null`);
  return r.rows.map((x) => ({ userId: x.user_id, start: Number(x.s), end: Number(x.e) }));
}
