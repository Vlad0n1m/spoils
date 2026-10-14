/**
 * Score and prize holders of the guilds for the season engine (GS §5.5, M-8; WP-11). One adapter:
 * - before the roster lock (T−21) — the rules book's scoreHolders / prizeHolders over the membership spans
 *   (lib/integrity/membership.ts membershipSpans: WP-12's guild_member_history when the table exists, plus
 *   the current members). Without the history — the stub of the plan, «текущие участники»: only current
 *   members are holders (a kicked member's points leave the score until 038 brings the history);
 * - from the lock on — the T−21 roster (season_rosters, cron season-roster-lock); before the cron wrote it,
 *   the same rule evaluated at the lock time.
 * WP-12's lib/guild/holders.ts gives the same answers over the same rule (season-rules.ts) — the board can
 * switch to it with one line when the two are merged.
 * Members who left before migration 038 have no span (a leave and a kick cannot be told apart): with the history,
 * a pair (guild, account) whose rows of the season are under the guild but which has no membership at all — no
 * history row, not a member — stays a score holder (their points stay in the score, WP-12 decision 134, GS §5.9),
 * never a prize holder (`ghosts`). The T−21 roster keeps them as score holders too, without a claim.
 */
import { sql } from "drizzle-orm";
import { isPrizeHolder, isScoreHolder, type MembershipSpan } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { historyState, membershipSpans, type HistoryState } from "../integrity/membership";
import type { SeasonInfo } from "./config";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const NEVER = Number.MAX_SAFE_INTEGER;

/** The roster lock of a season in wall ms (never in the preseason or without an end). */
export function lockOf(season: Pick<SeasonInfo, "rosterLockAt" | "preseason">): number {
  return season.preseason || season.rosterLockAt === null ? NEVER : season.rosterLockAt;
}

export interface HolderView {
  /** guild id → score holders (lower-case user ids). */
  score: Map<string, Set<string>>;
  /** guild id → prize holders (score holders who did not leave of their own will). */
  prize: Map<string, Set<string>>;
  /** Where the answer came from: the roster snapshot, the membership history, or current members only (stub). */
  source: "roster" | "history" | "current";
  /** Spans read (empty for the roster): tenure for the prize checklist. */
  spans: MembershipSpan[];
  /** Score holders without any membership of the guild (`<user>|<guild>`): left before 038 — no prize right. */
  ghosts: Set<string>;
}

function add(m: Map<string, Set<string>>, g: string, u: string): void {
  const s = m.get(g);
  if (s) s.add(u);
  else m.set(g, new Set([u]));
}

/** Membership spans of the season (lower-case ids). */
export async function seasonSpans(q: Q, season: Pick<SeasonInfo, "startsAt">, history?: HistoryState): Promise<{ spans: MembershipSpan[]; history: HistoryState }> {
  const h = history ?? (await historyState(q as Pick<Db, "execute">));
  const spans = await membershipSpans(q as Pick<Db, "execute">, new Date(season.startsAt ?? 0), h);
  return {
    history: h,
    spans: spans.map((s) => ({ ...s, userId: s.userId.toLowerCase(), guildId: s.guildId.toLowerCase() })),
  };
}

/**
 * Pairs (guild, account) with rows of the season under the guild and no membership of it at all — no
 * guild_member_history row, not a current member (module doc). The account is the rows' holder key (board.ts
 * HOLDER_KEY: a merge after the lock keeps the roster's account). Empty without the history table.
 */
export async function ghostPairs(q: Q, season: Pick<SeasonInfo, "pointsId">, history: HistoryState): Promise<Set<string>> {
  if (history.state !== "ok") return new Set();
  const r = await q.execute<{ guild_id: string; user_id: string }>(sql`
    select distinct p.guild_id::text as guild_id, coalesce(p.lock_user_id, p.user_id)::text as user_id from season_points p
    where p.season_id = ${season.pointsId} and p.guild_id is not null
      and not exists (select 1 from guild_member_history h where h.guild_id = p.guild_id and h.user_id = coalesce(p.lock_user_id, p.user_id))
      and not exists (select 1 from guild_members m where m.guild_id = p.guild_id and m.user_id = coalesce(p.lock_user_id, p.user_id))`);
  return new Set(r.rows.map((x) => `${x.user_id.toLowerCase()}|${x.guild_id.toLowerCase()}`));
}

/** Holders of every guild at `at` (module doc). */
export async function holdersAt(q: Q, season: Pick<SeasonInfo, "pointsId" | "startsAt" | "rosterLockAt" | "preseason">, at: number): Promise<HolderView> {
  const lockAt = lockOf(season);
  if (at >= lockAt) {
    const r = await q.execute<{ guild_id: string; user_id: string; kind: string }>(sql`
      select guild_id::text as guild_id, user_id::text as user_id, kind from season_rosters where season_id = ${season.pointsId}`);
    if (r.rows.length > 0) {
      const { spans, history } = await seasonSpans(q, season);
      const ghosts = await ghostPairs(q, season, history);
      const score = new Map<string, Set<string>>();
      const prize = new Map<string, Set<string>>();
      const byUser = new Map<string, MembershipSpan[]>();
      for (const s of spans) byUser.set(s.userId, [...(byUser.get(s.userId) ?? []), s]);
      for (const x of r.rows) {
        const g = x.guild_id.toLowerCase();
        const u = x.user_id.toLowerCase();
        add(score, g, u);
        // A roster member who left of their own will after the lock keeps the score but not the right (M-4).
        const left = (byUser.get(u) ?? []).some((s) => s.guildId === g && s.end === "left" && s.endedAt !== null && s.endedAt >= lockAt && s.endedAt <= at);
        if (!left && !ghosts.has(`${u}|${g}`)) add(prize, g, u);
      }
      return { score, prize, source: "roster", spans, ghosts };
    }
  }
  const { spans, history } = await seasonSpans(q, season);
  const byUser = new Map<string, MembershipSpan[]>();
  for (const s of spans) byUser.set(s.userId, [...(byUser.get(s.userId) ?? []), s]);
  const score = new Map<string, Set<string>>();
  const prize = new Map<string, Set<string>>();
  for (const [u, us] of byUser) {
    for (const g of new Set(us.map((s) => s.guildId))) {
      if (isScoreHolder(us, g, at, lockAt)) add(score, g, u);
      if (isPrizeHolder(us, g, at, lockAt)) add(prize, g, u);
    }
  }
  const ghosts = await ghostPairs(q, season, history);
  for (const key of ghosts) {
    const [u, g] = key.split("|") as [string, string];
    add(score, g, u);
  }
  return { score, prize, source: history.state === "ok" ? "history" : "current", spans, ghosts };
}

/** Days user `u` spent in guild g over [from, to] (GS §5.5 tenure: the sum of spans; a kick and a return do not reset it). */
export function tenureDays(spans: readonly MembershipSpan[], u: string, g: string, from: number, to: number): number {
  let ms = 0;
  for (const s of spans) {
    if (s.userId !== u || s.guildId !== g) continue;
    const a = Math.max(from, s.joinedAt);
    const b = Math.min(to, s.endedAt ?? to);
    if (b > a) ms += b - a;
  }
  return ms / 86_400_000;
}
