import { sql } from "drizzle-orm";
import { scoreHolders, type MemberEnd, type MembershipSpan } from "@extract/shared";
import type { Db } from "../inventory/db";
import { tableColumns } from "./detectors/types";

/**
 * Guild membership over time for the integrity rules (A-7 roster_churn, Z-9 sister guilds), read through
 * ONE adapter so the contract with WP-12 is in one place: `guild_member_history` (migration 038) holds one
 * row per membership span with the columns of the rules book's MembershipSpan (season-rules.ts) —
 *   user_id uuid, guild_id uuid, joined_at timestamptz, ended_at timestamptz null, "end" text null
 *   ('left' | 'kicked' | 'disbanded'; null while open).
 * Open spans (current members) may or may not be in the table: the current guild_members rows are added
 * as open spans whenever the history has no open span for that member and guild.
 *
 * States: `missing` — WP-12 not merged yet: only current members are known (the callers say `partial`);
 * `mismatch` — the table exists without the contract's columns: the callers alert (`schema_mismatch`)
 * instead of silently reading nothing.
 */

export const HISTORY_TABLE = "guild_member_history";
export const HISTORY_COLUMNS = ["user_id", "guild_id", "joined_at", "ended_at", "end"] as const;

export type HistoryState = { state: "ok" } | { state: "missing" } | { state: "mismatch"; missing: string[] };

export async function historyState(db: Pick<Db, "execute">): Promise<HistoryState> {
  const cols = await tableColumns(db, HISTORY_TABLE);
  if (cols.size === 0) return { state: "missing" };
  const missing = HISTORY_COLUMNS.filter((c) => !cols.has(c));
  return missing.length === 0 ? { state: "ok" } : { state: "mismatch", missing };
}

/** The note a detector gives when the history is not usable (null when it is). */
export function historyNote(h: HistoryState): string | null {
  if (h.state === "ok") return null;
  if (h.state === "missing") return `${HISTORY_TABLE} missing (WP-12): only current members are seen`;
  return `${HISTORY_TABLE} lacks ${h.missing.join(", ")} (contract: MembershipSpan, lib/integrity/membership.ts)`;
}

const ms = (d: Date | string | null): number | null => (d === null ? null : new Date(d).getTime());

/**
 * Membership spans that were open at some time since `since` (and current members), optionally of some
 * guilds only. `history` — the state from historyState (read once by the caller).
 */
export async function membershipSpans(
  db: Pick<Db, "execute">,
  since: Date,
  history: HistoryState,
  guildIds: readonly string[] | null = null,
): Promise<MembershipSpan[]> {
  const gids = guildIds ? `{${guildIds.join(",")}}` : null;
  const out: MembershipSpan[] = [];
  const open = new Set<string>();
  if (history.state === "ok") {
    const h = await db.execute<{ user_id: string; guild_id: string; joined_at: Date; ended_at: Date | null; end: MemberEnd | null }>(sql`
      select user_id::text as user_id, guild_id::text as guild_id, joined_at, ended_at, "end" from guild_member_history
      where (ended_at is null or ended_at >= ${since}) ${gids ? sql`and guild_id = any(${gids}::uuid[])` : sql``}`);
    for (const x of h.rows) {
      const s: MembershipSpan = { userId: x.user_id, guildId: x.guild_id, joinedAt: ms(x.joined_at)!, endedAt: ms(x.ended_at), end: x.end };
      out.push(s);
      if (s.endedAt === null) open.add(`${s.userId}|${s.guildId}`);
    }
  }
  const m = await db.execute<{ user_id: string; guild_id: string; joined_at: Date }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id, joined_at from guild_members
    ${gids ? sql`where guild_id = any(${gids}::uuid[])` : sql``}`);
  for (const x of m.rows) {
    if (open.has(`${x.user_id}|${x.guild_id}`)) continue;
    out.push({ userId: x.user_id, guildId: x.guild_id, joinedAt: ms(x.joined_at)!, endedAt: null, end: null });
  }
  return out;
}

/**
 * Members of each guild for a season-level rule (Z-9): from the roster lock on, the T−21 roster (score
 * holders at the lock, GS M-8 — later leavers in, later joiners out); before it, the holders now. Without
 * the history only current members are known (`roster: "current"`).
 */
export function rosterOf(spans: readonly MembershipSpan[], now: number, lockAt: number | null): Map<string, string[]> {
  const guilds = new Set(spans.map((s) => s.guildId));
  const lock = lockAt ?? Number.MAX_SAFE_INTEGER;
  const out = new Map<string, string[]>();
  for (const g of guilds) {
    const holders = scoreHolders(spans, g, now, lock);
    if (holders.length > 0) out.set(g, holders);
  }
  return out;
}
